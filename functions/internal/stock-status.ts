/* =========================================================
 * GET /internal/stock-status
 * ---------------------------------------------------------
 * 読み取り専用。Bearer 認証必須。**D1 へは書かない**
 * （broadcast_logs の attempts も status も汚さない）。
 *
 * 目的は「いま配信キューが足りているか」を外から確認できるようにすること。
 * GitHub Actions の schedule は混雑時に発火そのものが落ちる（実測で
 * 予定の約半分）ため、Cloudflare Cron（`workers/cron-dispatch`）や
 * 監視から**必要なときだけ**生成を起こすための判定材料を返す。
 *
 * 配信は 30 分の枠で区切らない（完全キュー型）。キューの行数
 * ＝「再生中の回＋再生できる回」を `stockDepth` 件（既定 12 行）まで保つ。
 * 次の 1 本の slot は、キューに実尺を積み上げた**予想配信開始時刻**
 * （`_lib/queue.ts`）。予約（テーマ／台本／休止／案件）は予約時刻を
 * 過ぎた最初に作る回に適用する。
 *
 * 返す `action` は 4 種類:
 *   - dispatch     … キューに行きがある。次の 1 本を作るべき（nextSlotToBuild）。
 *                    自動リトライ待ちの枠は飛ばして先の枠を作るので、
 *                    待ち時間中でも `skip_blocked` で止めない（昔の 5 値版の
 *                    クライアントは `skip_blocked` を互換のため解釈してよい）
 *   - skip_full    … キューの行数が stockDepth に達している
 *   - skip_running … 別の 1 本（台本＋音声）を生成中（1 本の音声作成中は次の
 *                    シナリオの台本を作らない。`_lib/generation-claim.ts`）
 *   - skip_paused  … 自動生成の停止中（generation_paused / hold の期限内）
 *
 * 生成を始める（attempts を増やす・予約を確定する）のは
 * `/internal/next-slot-config` だけ。ここは「見る」だけなので、
 * 何度呼んでもキューを消費しない。
 *
 * `?slot=2026-12-13T15:07` を付けると、その回をキューの先頭とみなして
 * 見る（過去の状態を後から確認する・復旧の見通しを立てるとき用）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import { readGeneration } from '../_lib/config';
import { errorResponse, jsonResponse, methodNotAllowed, NO_STORE, unauthorizedResponse } from '../_lib/http';
import { readActiveGeneration } from '../_lib/generation-claim';
import { loadQueueSnapshot } from '../_lib/stock-store';
import { isValidSlot, slotStartMs } from '../_lib/time';
import type { Env } from '../_lib/types';

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const nowMs = Date.now();
  // `?slot=` で任意の回をキューの先頭とみなせる（読み取り専用）
  const asked = (new URL(request.url).searchParams.get('slot') || '').trim();
  if (asked && !isValidSlot(asked)) return errorResponse(400, 'invalid_slot');

  try {
    const snapshot = await loadQueueSnapshot(env, { nowMs, fromSlot: asked || null });
    // 読めなかったときに「全部欠けている」と答えると、外から生成を
    // 起こされてしまう。判定できないことは 503 で明示する。
    if (!snapshot) return errorResponse(503, 'stock_unavailable');

    const generation = await readGeneration(env);
    // 進行中の生成 1 本（台本＋音声）。1 本の音声作成中は次のシナリオを作らない
    const active = await readActiveGeneration(env);
    const currentSlot = snapshot.item ? snapshot.item.slot : snapshot.head.slot;
    const action = generation.blocked
      ? 'skip_paused'
      : active
        ? 'skip_running'
        : snapshot.action === 'dispatch'
          ? 'dispatch'
          : 'skip_full';
    const nextSlotToBuild = action === 'dispatch' ? snapshot.nextSlot : null;

    return jsonResponse(
      {
        ok: true,
        now: new Date(nowMs).toISOString(),
        currentSlot,
        currentSlotStartMs: slotStartMs(currentSlot),
        stockDepth: snapshot.depth,
        // 自動生成の停止（公開停止＝maintenance_mode は生成を止めない）
        generationPaused: generation.blocked,
        generationHoldUntil: generation.holdUntil,
        // 別の 1 本（台本＋音声）を生成中。true の間は次のシナリオを作らない
        generationInProgress: active !== null,
        activeSlot: active ? active.slot : null,
        // 配信キューの行（先頭がいま流している回。尺の積み上げ順）
        queue: snapshot.timeline.map((entry) => ({
          slot: entry.slot,
          kind: entry.item.kind,
          durationSec: Math.round(entry.item.durationMs / 1000),
          airStartMs: entry.startMs,
          airEndMs: entry.endMs,
          airing: entry.live,
          ready: true,
        })),
        readyCount: snapshot.readyCount,
        // テールの未確定行（生成中の pending / 失敗した failed）
        tailSlot: snapshot.tailRow ? snapshot.tailRow.slot : null,
        tailStatus: snapshot.tailRow ? snapshot.tailRow.status : null,
        // 次に作る回の予想配信開始時刻（エポック ms）と、適用する予約の種類
        nextScheduleMs: snapshot.nextStartMs,
        nextPlanKind: snapshot.plan ? snapshot.plan.kind : null,
        nextIsSponsor: Boolean(snapshot.sponsor),
        blockedSlots: snapshot.blockedSlot ? [snapshot.blockedSlot] : [],
        nextSlotToBuild,
        action,
      },
      200,
      { 'cache-control': NO_STORE }
    );
  } catch {
    return errorResponse(500, 'internal_error');
  }
};
