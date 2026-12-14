/* =========================================================
 * 在庫（ストック）の読み取り
 * ---------------------------------------------------------
 * 「窓のうち、どれが用意済みか」を D1 から読む部分だけを持つ。
 * 判定そのものは `stock.ts` の純粋関数（`summarizeStock` /
 * `pickStockSlot`）に任せる（単体テストはそちら）。
 *
 * 読み取り専用。broadcast_logs の attempts も status も書かない
 * （生成を始めるのは `/internal/next-slot-config` の役目）。
 * ========================================================= */

import {
  isQualityRetryBlocked,
  parseStockDepth,
  STOCK_DEPTH_DEFAULT,
  type StockCandidate,
} from './stock';
import { slotStartMs } from './time';
import type { Env } from './types';

/**
 * 先読みする枠数（`system_configs.generation_stock_slots`。未設定は既定 6＝3 時間先）。
 * 読めないときも既定値で続行する（設定の不備で生成を止めない）。
 */
export async function readStockDepth(env: Env): Promise<number> {
  try {
    const row = await env.DB.prepare(
      "SELECT config_value FROM system_configs WHERE config_key = 'generation_stock_slots'"
    ).first<{ config_value: string }>();
    return parseStockDepth(row?.config_value);
  } catch {
    return STOCK_DEPTH_DEFAULT;
  }
}

/**
 * 窓の各枠について「台帳の status」「枠プランの kind」「作り直しの待ち時間」を読む。
 * 窓が空なら空配列。読み取りに失敗したときは null を返す
 * （呼び出し側は「判定できない」として扱い、勝手に生成を始めない）。
 *
 * `retryBlocked` は「status = 'failed' かつ error_code = 'quality_blocked' で、
 * その枠の待ち時間（放送開始までの残り時間に応じて 15〜60 分）が経っていない、
 * または試行回数が上限（3 回）に達した」枠。判定は D1 の時計
 * （`strftime('%s','now')`）で行う（Worker と D1 の時計を混ぜない）。
 * 待ち時間が明けた枠は false に戻るので、窓に残っていれば作り直される。
 */
export async function loadStockCandidates(
  env: Env,
  window: readonly string[]
): Promise<StockCandidate[] | null> {
  if (!window.length) return [];
  const placeholders = window.map(() => '?').join(',');
  try {
    const logs = await env.DB.prepare(
      'SELECT slot, status, error_code, attempts, ' +
        "CAST(strftime('%s', completed_at) AS INTEGER) AS failed_at_s, " +
        "CAST(strftime('%s', 'now') AS INTEGER) AS now_s " +
        `FROM broadcast_logs WHERE slot IN (${placeholders})`
    )
      .bind(...window)
      .all<{
        slot: string;
        status: string | null;
        error_code: string | null;
        attempts: number | null;
        failed_at_s: number | null;
        now_s: number | null;
      }>();
    const plans = await env.DB.prepare(
      'SELECT target_slot, kind FROM slot_plans WHERE is_active = 1 ' +
        `AND target_slot IN (${placeholders})`
    )
      .bind(...window)
      .all<{ target_slot: string; kind: string | null }>();
    const logRows = logs.results ?? [];
    const logBySlot = new Map(logRows.map((row) => [row.slot, row]));
    const kindBySlot = new Map((plans.results ?? []).map((row) => [row.target_slot, row.kind]));
    const d1NowMs = Number(logRows.find((row) => row.now_s != null)?.now_s ?? 0) * 1000;
    return window.map((slot) => {
      const log = logBySlot.get(slot);
      const isQualityFailed =
        log?.status === 'failed' && log?.error_code === 'quality_blocked';
      let retryBlocked = false;
      if (isQualityFailed) {
        let slotStart = 0;
        try {
          slotStart = slotStartMs(slot);
        } catch {
          slotStart = 0;
        }
        retryBlocked = isQualityRetryBlocked({
          attempts: log?.attempts,
          failedAtMs: log?.failed_at_s != null ? Number(log.failed_at_s) * 1000 : null,
          slotStartMs: slotStart || null,
          nowMs: d1NowMs,
        });
      }
      return {
        slot,
        status: log?.status ?? null,
        planKind: kindBySlot.get(slot) ?? null,
        retryBlocked,
      };
    });
  } catch {
    return null;
  }
}
