/* =========================================================
 * GET /internal/stock-status
 * ---------------------------------------------------------
 * 読み取り専用。Bearer 認証必須。**D1 へは書かない**
 * （broadcast_logs の attempts も status も汚さない）。
 *
 * 目的は「いま在庫が足りているか」を外から確認できるようにすること。
 * GitHub Actions の schedule は混雑時に発火そのものが落ちる（実測で
 * 予定の約半分）ため、Cloudflare Cron（`workers/cron-dispatch`）や
 * 監視から**必要なときだけ**生成を起こすための判定材料を返す。
 *
 * 返す `action` は 5 種類:
 *   - dispatch     … 窓に欠けがある。次の枠を作るべき（nextSlotToBuild）
 *   - skip_full    … 窓が満ちている（在庫 stockDepth 枠そろっている）
 *   - skip_blocked … 窓を埋められる枠が無い（先の枠まで quality_blocked の自動
 *                    リトライ待ち＝待ち時間中または試行回数上限で埋まっている）
 *   - skip_running … 別の 1 本（台本＋音声）を生成中（1 本の音声作成中は次の
 *                    シナリオの台本を作らない。`_lib/generation-claim.ts`）
 *   - skip_paused  … 自動生成の停止中（generation_paused / hold の期限内）
 *
 * 窓は「いまの枠（再生中の枠）」から stockDepth 枠（＝配信キューの上限と同じ数え方:
 * 再生中＋再生できる回で stockDepth 件）。再生中の枠は done なので 1 件ぶんを使い、
 * 先読みは実質 stockDepth-1 枠になる。
 *
 * 自動リトライ待ちの枠（`retryBlocked`）は窓の数に入れない（飛ばしてその先の枠で
 * 数える）。キューが残っているのに待ち時間中の 2 枠が窓を埋めて `skip_blocked` で
 * 止まったのが 2026-12-17 の不具合なので、飛ばせる限り飛ばす。
 *
 * 生成を始める（attempts を増やす）のは `/internal/next-slot-config` だけ。
 * ここは「見る」だけなので、何度呼んでも枠を消費しない。
 *
 * `?slot=2026-12-13T15:00` を付けると、その枠を「いまの枠」とみなして
 * 窓を見る（過去の欠けを後から確認する・復旧の見通しを立てるとき用）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import { readGeneration } from '../_lib/config';
import { errorResponse, jsonResponse, methodNotAllowed, NO_STORE, unauthorizedResponse } from '../_lib/http';
import { parsePlayhead } from '../_lib/playhead';
import { readPlayheadRow } from '../_lib/playhead-store';
import { readActiveGeneration } from '../_lib/generation-claim';
import { isStockSlotReady, stockScanWindow, summarizeStock } from '../_lib/stock';
import { loadStockCandidates, readStockDepth } from '../_lib/stock-store';
import { isValidSlot, slotFromMs, slotStartMs } from '../_lib/time';
import type { Env } from '../_lib/types';

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const nowMs = Date.now();
  // 「いまの枠」。?slot= で任意の枠を「いま」とみなせる（読み取り専用）
  const asked = (new URL(request.url).searchParams.get('slot') || '').trim();
  if (asked && !isValidSlot(asked)) return errorResponse(400, 'invalid_slot');
  // 完全キュー型: 再生位置（broadcast_playhead）が壁時計の枠より先へ進んでいるときは、
  // その枠を「いまの枠」として窓を見る（尺の短い回を続けて消化しても在庫が尽きないように）。
  let currentSlot = asked || slotFromMs(nowMs);
  if (!asked) {
    const playhead = parsePlayhead(await readPlayheadRow(env));
    if (playhead && playhead.slot > currentSlot) currentSlot = playhead.slot;
  }

  try {
    const stockDepth = await readStockDepth(env);
    // 窓（再生中の枠を含む stockDepth 枠）＋自動リトライ待ちの枠を飛ばすぶんの余白を読む。
    // 飛ばした枠は窓の数に入れない（数え方は summarizeStock が決める）。
    const window = stockScanWindow(currentSlot, stockDepth);
    const candidates = await loadStockCandidates(env, window);
    // 読めなかったときに「全部欠けている」と答えると、外から生成を
    // 起こされてしまう。判定できないことは 503 で明示する。
    if (!candidates) return errorResponse(503, 'stock_unavailable');

    const summary = summarizeStock(candidates, stockDepth);
    const generation = await readGeneration(env);
    // 進行中の生成 1 本（台本＋音声）。1 本の音声作成中は次のシナリオを作らない
    const active = await readActiveGeneration(env);
    // 窓（埋められる枠で stockDepth 枠）がそろっていれば、待ち時間中の枠を飛ばしていても
    // 在庫は足りている（＝skip_full。飛ばした枠は blockedSlots に残る）。
    const windowFull = summary.missingSlots.length === 0 && summary.readyCount >= stockDepth;
    const action = generation.blocked
      ? 'skip_paused'
      : active
        ? 'skip_running'
        : summary.nextSlotToBuild
          ? 'dispatch'
          : windowFull
            ? 'skip_full'
            : summary.blockedSlots.length
              ? 'skip_blocked'
              : 'skip_full';

    return jsonResponse(
      {
        ok: true,
        now: new Date(nowMs).toISOString(),
        currentSlot,
        currentSlotStartMs: slotStartMs(currentSlot),
        stockDepth,
        // 自動生成の停止（公開停止＝maintenance_mode は生成を止めない）
        generationPaused: generation.blocked,
        generationHoldUntil: generation.holdUntil,
        // 別の 1 本（台本＋音声）を生成中。true の間は次のシナリオを作らない
        generationInProgress: active !== null,
        activeSlot: active ? active.slot : null,
        // 読んだ枠（再生中の枠から stockDepth 枠＋自動リトライ待ちを飛ばす余白）。
        // 窓の数（readyCount / missingSlots）は retryBlocked の枠を除いて数える
        window: candidates.map((candidate) => ({
          slot: candidate.slot,
          status: candidate.status,
          planKind: candidate.planKind,
          ready: isStockSlotReady(candidate),
          retryBlocked: candidate.retryBlocked === true,
        })),
        readyCount: summary.readyCount,
        missingSlots: summary.missingSlots,
        blockedSlots: summary.blockedSlots,
        nextSlotToBuild: summary.nextSlotToBuild,
        action,
      },
      200,
      { 'cache-control': NO_STORE }
    );
  } catch {
    return errorResponse(500, 'internal_error');
  }
};
