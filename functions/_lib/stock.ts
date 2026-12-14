/* =========================================================
 * 先読み（ストック）する枠の選び方
 * ---------------------------------------------------------
 * 生成バッチは 1 回で 1 枠しか作れない（台本＋TTS で 10 分前後。30 分枠・
 * 310〜340 行へ移ってからは実測 8〜12 分）。
 * 「次の枠」だけを作ると、生成が枠の頭をまたいだ時点でその枠が
 * 「準備中」のまま 30 分止まる。本番の台帳（broadcast_logs）の実測でも、
 * 60 分枠だった頃は 76 枠中 10 枠（13%）が放送開始後に完成していた。
 *
 * そこで常に `STOCK_DEPTH_DEFAULT` 枠だけ先まで作っておき、生成が遅れても
 * 放送が止まらないようにする。生成の入口は毎時 :10 / :25 / :40 / :55 の
 * 4 回（＝30 分枠あたり 2 回）に加え、`.github/workflows/generate-dispatch.yml`
 * が在庫の欠けを見て 1 本ずつ起こす。生成 1 本は実測 6〜12 分なので、
 * 在庫が欠けている間は 30 分に 2 本以上を積める。窓が満ちていれば
 * `alreadyGenerated` で終わるため、1 時間あたりに作る枠数は消費量（2 枠）まで戻る
 * （増えるのは在庫だけ）。
 *
 * 選び方は「窓（いまの枠の次の枠から depth 枠）のうち、まだ用意できていない
 * 一番早い枠」。窓の先頭は必ず「次の枠」（1 枠ずらさない）。用意済みと
 * みなすのは次の 2 つだけ。
 *   - broadcast_logs.status = 'done' … 台本と音声がそろっている
 *   - slot_plans.kind = 'rest'       … 休止枠（生成しないのが正解）
 * 窓が全部そろっていれば null（＝その回は何も作らない）。
 * ========================================================= */

import { nextSlot } from './time';

/**
 * 先読みする枠数の既定値（6 = 次の枠から 6 枠＝3 時間先まで）。
 * 窓は「いまの枠の次の枠」から数える。在庫が薄いときは、生成完了後の
 * `workflow_run` 連鎖と 5 分ごとの見張りで、埋まるまで 30 分に 2 本以上を積む。
 * 一度満ちれば、枠が進んで 1 枠欠けるたびに 1 本だけ作る（消費量と同じ）。
 */
export const STOCK_DEPTH_DEFAULT = 6;

/**
 * system_configs で指定できる上限。
 * 6 枠＝3 時間先。これ以上深くすると、生成した台本が放送されるまでの
 * 時間が長くなり、枠プラン（テーマ予約）の差し込み締切も早まる。
 */
export const STOCK_DEPTH_MAX = 6;

export interface StockCandidate {
  slot: string;
  /** broadcast_logs.status（台帳に行が無ければ null） */
  status: string | null;
  /** slot_plans.kind（is_active = 1 の行だけ。無ければ null） */
  planKind: string | null;
  /**
   * 直近の失敗（`quality_blocked`）から `QUALITY_RETRY_COOLDOWN_MIN` 分が
   * 経っていない枠。同じ台本をもう一度作っても同じ検査で落ちるので、いまは
   * 作り直さず別の枠を埋める（2026-12-14 の 20:00 は 1 時間に 3 回続けて
   * 同じ枠で落ち、その間ほかの枠が空いたままだった）。
   * 台帳を読めないとき（未指定）は false と同じ扱い。
   */
  retryBlocked?: boolean;
}

/**
 * `quality_blocked` で落ちた枠を作り直すまでの間隔（分）。
 * 生成 1 本は 6〜12 分・入口は 30 分に 2 回なので、1 時間あければ
 * 「一時的な崩れ」は拾い直せて、「毎回同じ所で落ちる枠」で埋まらない。
 * 管理画面の「作成」は枠を明示するので、この待ち時間は効かない（手で押せる）。
 */
export const QUALITY_RETRY_COOLDOWN_MIN = 60;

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

/** 窓の状態（「あと何枠そろっているか」を外から見るための集計） */
export interface StockSummary {
  /** 窓のうち、もう用意できている枠の数 */
  readyCount: number;
  /** 窓のうち、まだ用意できていない枠（古い順） */
  missingSlots: string[];
  /** 欠けているうち、直近の失敗で作り直しを待っている枠（`retryBlocked`） */
  blockedSlots: string[];
  /**
   * 次に作るべき枠（＝missingSlots のうち retryBlocked でない先頭）。
   * 全部そろっている／欠けはすべて待ち時間中なら null
   */
  nextSlotToBuild: string | null;
}

/**
 * 窓の状態を集計する（純粋関数・単体テスト対象）。
 *
 * 生成バッチは `pickStockSlot` の戻り値だけを見ればよいが、**外から「在庫が
 * 足りているか」を確認したい**用途（監視・Cloudflare Cron からの発火判定）では
 * 「用意できている数」と「欠けている枠」が要る。判定基準は `pickStockSlot` と
 * 同じ（done と休止枠だけを用意済みとみなす）。
 *
 * @param candidates 窓の枠（順序は不問。slot の昇順に直してから見る）
 * @param depth 見る枠数（`parseStockDepth` と同じ丸め）
 */
export function summarizeStock(
  candidates: readonly StockCandidate[],
  depth: number = STOCK_DEPTH_DEFAULT
): StockSummary {
  const safeDepth = parseStockDepth(depth);
  const ordered = [...candidates]
    .sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0))
    .slice(0, safeDepth);
  const missing = ordered.filter((candidate) => !isStockSlotReady(candidate));
  const blockedSlots = missing.filter((candidate) => candidate.retryBlocked).map((c) => c.slot);
  return {
    readyCount: ordered.length - missing.length,
    missingSlots: missing.map((c) => c.slot),
    blockedSlots,
    nextSlotToBuild: missing.find((candidate) => !candidate.retryBlocked)?.slot ?? null,
  };
}

/**
 * 窓のうち、生成が要る一番早い枠を返す（純粋関数・単体テスト対象）。
 *
 * `retryBlocked`（直近の `quality_blocked`）の枠は飛ばす。飛ばした枠は
 * `missingSlots` に残るので、在庫の数え方は変わらない。
 *
 * @param candidates 窓の枠（順序は不問。slot の昇順に直してから見る）
 * @param depth 見る枠数（`parseStockDepth` と同じ丸め）
 * @returns 生成する枠。作る枠が無ければ null
 */
export function pickStockSlot(
  candidates: readonly StockCandidate[],
  depth: number = STOCK_DEPTH_DEFAULT
): string | null {
  return summarizeStock(candidates, depth).nextSlotToBuild;
}
