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
  parseStockDepth,
  QUALITY_RETRY_COOLDOWN_MIN,
  STOCK_DEPTH_DEFAULT,
  type StockCandidate,
} from './stock';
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
 * 最後の失敗から QUALITY_RETRY_COOLDOWN_MIN 分（既定 60 分）が経っていない」枠。
 * 判定は D1 の時計（datetime('now')）で行う（Worker と D1 の時計を混ぜない）。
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
      'SELECT slot, status, ' +
        "CASE WHEN status = 'failed' AND error_code = 'quality_blocked' " +
        'AND completed_at IS NOT NULL AND completed_at > datetime(?, ?) ' +
        'THEN 1 ELSE 0 END AS retry_blocked ' +
        `FROM broadcast_logs WHERE slot IN (${placeholders})`
    )
      .bind('now', `-${QUALITY_RETRY_COOLDOWN_MIN} minutes`, ...window)
      .all<{ slot: string; status: string | null; retry_blocked: number | null }>();
    const plans = await env.DB.prepare(
      'SELECT target_slot, kind FROM slot_plans WHERE is_active = 1 ' +
        `AND target_slot IN (${placeholders})`
    )
      .bind(...window)
      .all<{ target_slot: string; kind: string | null }>();
    const logBySlot = new Map((logs.results ?? []).map((row) => [row.slot, row]));
    const kindBySlot = new Map((plans.results ?? []).map((row) => [row.target_slot, row.kind]));
    return window.map((slot) => {
      const log = logBySlot.get(slot);
      return {
        slot,
        status: log?.status ?? null,
        planKind: kindBySlot.get(slot) ?? null,
        retryBlocked: Number(log?.retry_blocked ?? 0) === 1,
      };
    });
  } catch {
    return null;
  }
}
