/* =========================================================
 * 先読み（ストック）する枠の選び方
 * ---------------------------------------------------------
 * 生成バッチは 1 回で 1 枠しか作れない（台本＋TTS で 30〜40 分）。
 * 「次の正時枠」だけを作ると、生成が正時をまたいだ時点でその枠が
 * 「準備中」のまま**まる 1 時間**止まる。本番の台帳（broadcast_logs）の
 * 実測では 76 枠中 10 枠（13%）が放送開始後に完成していた（最大 38 分遅れ）。
 *
 * そこで常に `STOCK_DEPTH_DEFAULT` 枠だけ先まで作っておき、生成が 1 時間
 * 遅れても放送が止まらないようにする。1 時間あたりに作る枠数は増えない
 * （毎時 1 枠のまま。位相が 1 時間ぶん前へずれるだけ）。
 *
 * 選び方は「窓（次の正時から depth 枠）のうち、まだ用意できていない
 * 一番早い枠」。用意済みとみなすのは次の 2 つだけ。
 *   - broadcast_logs.status = 'done' … 台本と音声がそろっている
 *   - slot_plans.kind = 'rest'       … 休止枠（生成しないのが正解）
 * 窓が全部そろっていれば null（＝その回は何も作らない）。
 * ========================================================= */

import { nextSlot } from './time';

/** 先読みする枠数の既定値（2 = 次の正時とその次） */
export const STOCK_DEPTH_DEFAULT = 2;

/**
 * system_configs で指定できる上限。
 * 生成は 1 時間に 1 枠（直列）なので、これ以上深くしても
 * 追いつくのに時間がかかるだけで、止まりにくさは変わらない。
 */
export const STOCK_DEPTH_MAX = 6;

export interface StockCandidate {
  slot: string;
  /** broadcast_logs.status（台帳に行が無ければ null） */
  status: string | null;
  /** slot_plans.kind（is_active = 1 の行だけ。無ければ null） */
  planKind: string | null;
}

/**
 * `system_configs.generation_stock_slots` の値を深さに変換する。
 * 未設定・数値でない値は既定値、範囲外は 1〜STOCK_DEPTH_MAX に丸める
 * （D1 の 1 行で運用中に変えられるようにするため、壊れた値でも生成は止めない）。
 */
export function parseStockDepth(raw: unknown): number {
  const text =
    typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!text) return STOCK_DEPTH_DEFAULT;
  const value = Number.parseInt(text, 10);
  if (!Number.isFinite(value)) return STOCK_DEPTH_DEFAULT;
  return Math.min(Math.max(value, 1), STOCK_DEPTH_MAX);
}

/** 枠 `fromSlot` の次から depth 枠ぶんを、古い順に並べて返す */
export function stockWindow(fromSlot: string, depth: number = STOCK_DEPTH_DEFAULT): string[] {
  const safeDepth = parseStockDepth(depth);
  const slots: string[] = [];
  let cursor = nextSlot(fromSlot);
  for (let index = 0; index < safeDepth; index += 1) {
    slots.push(cursor);
    cursor = nextSlot(cursor);
  }
  return slots;
}

/** その枠が「もう用意できている（生成しなくてよい）」か */
export function isStockSlotReady(candidate: StockCandidate): boolean {
  if (candidate.status === 'done') return true;
  return candidate.planKind === 'rest';
}

/**
 * 窓のうち、生成が要る一番早い枠を返す（純粋関数・単体テスト対象）。
 *
 * @param candidates 窓の枠（順序は不問。slot の昇順に直してから見る）
 * @param depth 見る枠数（`parseStockDepth` と同じ丸め）
 * @returns 生成する枠。窓が全部そろっていれば null
 */
export function pickStockSlot(
  candidates: readonly StockCandidate[],
  depth: number = STOCK_DEPTH_DEFAULT
): string | null {
  const safeDepth = parseStockDepth(depth);
  const ordered = [...candidates].sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  for (const candidate of ordered.slice(0, safeDepth)) {
    if (!isStockSlotReady(candidate)) return candidate.slot;
  }
  return null;
}
