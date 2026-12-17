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
 * 選び方は「窓（いまの枠＝再生中の枠から depth 枠）のうち、まだ用意できていない
 * 一番早い枠」。窓は**再生中の枠を含む**（＝配信キューの上限と同じ数え方:
 * 再生中＋再生できる回で depth 件。既定 6 件＝再生中＋5 枠先）。再生中の枠は
 * done なので 1 枠ぶんを使い、先読みは実質 depth-1 枠になる。
 * 用意済みとみなすのは次の 2 つだけ。
 *   - broadcast_logs.status = 'done' … 台本と音声がそろっている
 *   - slot_plans.kind = 'rest'       … 休止枠（生成しないのが正解）
 * 窓が全部そろっていれば null（＝その回は何も作らない）。
 * ========================================================= */

import { nextSlot } from './time';

/**
 * 先読みする枠数の既定値（6 = 再生中の枠＋5 枠先＝配信キューの上限 6 件）。
 * 窓は「いまの枠（再生中の枠）」から数え、再生中の枠を 1 件として含む
 * （配信キューの行数＝再生中＋再生できる回が 6 件を超えない）。
 * 在庫が薄いときは、生成完了後の `workflow_run` 連鎖と 5 分ごとの見張りで、
 * 埋まるまで 30 分に 2 本以上を積む。一度満ちれば、枠が進んで 1 枠欠けるたびに
 * 1 本だけ作る（消費量と同じ）。
 */
export const STOCK_DEPTH_DEFAULT = 6;

/**
 * system_configs で指定できる上限。
 * 6 件＝再生中の回＋5 枠先（約 2.5 時間）。これ以上深くすると、生成した台本が
 * 放送されるまでの時間が長くなり、枠プラン（テーマ予約）の差し込み締切も早まる。
 */
export const STOCK_DEPTH_MAX = 6;

export interface StockCandidate {
  slot: string;
  /** broadcast_logs.status（台帳に行が無ければ null） */
  status: string | null;
  /** slot_plans.kind（is_active = 1 の行だけ。無ければ null） */
  planKind: string | null;
  /**
   * 自動リトライを止めている枠。次のどちらか:
   *   - 直近の失敗（`quality_blocked`）から、その枠の待ち時間が経っていない
   *   - 試行回数が `QUALITY_RETRY_MAX_ATTEMPTS` に達した（上限）
   * 同じ台本をもう一度作っても同じ検査で落ちるので、いまは作り直さず別の枠を
   * 埋める（2026-12-14 の 20:00 は 1 時間に 3 回続けて同じ枠で落ち、その間
   * ほかの枠が空いたままだった）。
   * 台帳を読めないとき（未指定）は false と同じ扱い。
   */
  retryBlocked?: boolean;
}

/**
 * `quality_blocked` で落ちた枠を作り直すまでの**最大**待ち時間（分）。
 * 放送開始が遠い枠はこの値まで待ち、「一時的な崩れ」だけを拾い直す。
 * 管理画面の「作成」は枠を明示するので、この待ち時間は効かない（手で押せる）。
 */
export const QUALITY_RETRY_COOLDOWN_MIN = 60;

/**
 * 放送直前の失敗でも自動で拾い直せるよう、待ち時間を残り時間に応じて
 * 短くするときの下限（分）。残り時間が短くても、これ未満の間隔では
 * 再試行しない（生成 1 本は 3〜12 分かかるため）。
 */
export const QUALITY_RETRY_MIN_COOLDOWN_MIN = 15;

/**
 * 待ち時間を「放送開始までの残り時間 ÷ この値」に縮める。
 * 例: 残り 180 分 → 60 分（上限）、残り 90 分 → 30 分、残り 45 分 → 15 分（下限）。
 */
export const QUALITY_RETRY_COOLDOWN_DIVISOR = 3;

/**
 * 同じ枠を自動で作り直す最大試行回数（初回を含む）。
 * 3 回続けて同じ検査で落ちる枠は、自動では諦めて手動編集に委ねる
 * （Gemini の無料枠を同じ失敗に使い続けない）。
 */
export const QUALITY_RETRY_MAX_ATTEMPTS = 3;

/**
 * 放送開始までの残り時間（分）から、その枠の作り直し待ち時間（分）を返す。
 * 残り時間の 1/3 を目安にし、`QUALITY_RETRY_MIN_COOLDOWN_MIN`〜
 * `QUALITY_RETRY_COOLDOWN_MIN` に収める。
 */
export function qualityRetryCooldownMin(remainingMin: number): number {
  if (!Number.isFinite(remainingMin)) return QUALITY_RETRY_COOLDOWN_MIN;
  const scaled = Math.round(remainingMin / QUALITY_RETRY_COOLDOWN_DIVISOR);
  return Math.min(
    QUALITY_RETRY_COOLDOWN_MIN,
    Math.max(QUALITY_RETRY_MIN_COOLDOWN_MIN, scaled)
  );
}

/** 試行回数が自動リトライの上限に達しているか */
export function isQualityRetryExhausted(attempts: unknown): boolean {
  const value = Number(attempts);
  return Number.isFinite(value) && value >= QUALITY_RETRY_MAX_ATTEMPTS;
}

/**
 * `quality_blocked` の枠の自動リトライを止めるか（待ち時間中または回数上限）。
 *
 * 待ち時間は**失敗時点**の残り時間から決める（判定時点の残り時間で毎回計算すると、
 * 時間が経つほど待ち時間が縮んで遠い枠まで早く再試行されてしまう）。
 * `failedAtMs` / `slotStartMs` / `nowMs` はすべて同じ時計（D1 の
 * `strftime('%s','now')` を ms にしたもの）で渡す。時刻が読めないときは
 * 待ち時間なし（false）として扱う（生成を止めすぎない）。
 */
export function isQualityRetryBlocked(input: {
  attempts?: unknown;
  failedAtMs?: number | null;
  slotStartMs?: number | null;
  nowMs: number;
}): boolean {
  if (isQualityRetryExhausted(input.attempts)) return true;
  const failedAtMs = input.failedAtMs;
  if (typeof failedAtMs !== 'number' || !Number.isFinite(failedAtMs)) return false;
  if (!Number.isFinite(input.nowMs) || input.nowMs <= 0) return false;
  const slotStart = Number.isFinite(input.slotStartMs)
    ? (input.slotStartMs as number)
    : Number.NaN;
  const remainingAtFailureMin = (slotStart - failedAtMs) / 60000;
  const cooldownMin = qualityRetryCooldownMin(remainingAtFailureMin);
  return input.nowMs - failedAtMs < cooldownMin * 60000;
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

/** 枠 `fromSlot` から count 枠ぶんを、古い順に並べて返す（fromSlot を含む・丸めなし） */
function slotSequence(fromSlot: string, count: number): string[] {
  const slots: string[] = [];
  let cursor = fromSlot;
  for (let index = 0; index < count; index += 1) {
    slots.push(cursor);
    cursor = nextSlot(cursor);
  }
  return slots;
}

/**
 * 枠 `fromSlot`（再生中の枠・いまの枠）から depth 枠ぶんを、古い順に並べて返す。
 * 窓は **fromSlot を含む**（＝配信キューの上限と同じ数え方: 再生中＋先読みで depth 件）。
 */
export function stockWindow(fromSlot: string, depth: number = STOCK_DEPTH_DEFAULT): string[] {
  return slotSequence(fromSlot, parseStockDepth(depth));
}

/**
 * 窓を読むときに余分に先まで見る枠数。
 *
 * `summarizeStock` は自動リトライを止めている枠（`retryBlocked`。quality_blocked の
 * 待ち時間中・試行回数上限）を窓の数に入れず、その先の枠で depth 枠ぶんを数える。
 * 待ち時間中の枠が重なっても depth 枠ぶんを数えられるように、D1 からはこの枠数だけ
 * 余分に読む（最大 STOCK_DEPTH_MAX 枠ぶん重なっても足りる）。
 */
export const STOCK_SCAN_EXTRA_SLOTS = STOCK_DEPTH_MAX;

/**
 * 窓を読むときに D1 から読む枠（`stockWindow` ＋ `STOCK_SCAN_EXTRA_SLOTS` の余白）。
 * 数え方は `summarizeStock` が決めるので、呼び出し側はこちらで読んで渡す。
 */
export function stockScanWindow(fromSlot: string, depth: number = STOCK_DEPTH_DEFAULT): string[] {
  return slotSequence(fromSlot, parseStockDepth(depth) + STOCK_SCAN_EXTRA_SLOTS);
}

/** その枠が「もう用意できている（生成しなくてよい）」か */
export function isStockSlotReady(candidate: StockCandidate): boolean {
  if (candidate.status === 'done') return true;
  return candidate.planKind === 'rest';
}

/** 窓の状態（「あと何枠そろっているか」を外から見るための集計） */
export interface StockSummary {
  /** 窓（再生中の枠を含む depth 枠。自動リトライ待ちの枠を除いて数えたもの）のうち用意できている枠の数 */
  readyCount: number;
  /** 窓のうち、まだ用意できていない枠（古い順） */
  missingSlots: string[];
  /**
   * 窓を数えるときに飛ばした枠（自動リトライを止めている枠＝`retryBlocked`。
   * 待ち時間中または試行回数上限）。窓の数には数えない（`missingSlots` にも入らない）
   */
  blockedSlots: string[];
  /**
   * 次に作るべき枠（＝`missingSlots` の先頭）。
   * 窓がそろっている（または飛ばした枠の先まで読み切れていない）なら null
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
 * 窓は**再生中の枠（いまの枠）を含む** depth 枠（＝配信キューの上限と同じ数え方:
 * 再生中＋再生できる回で depth 件）。再生中の枠は done なので 1 枠ぶんを使い、
 * 先読みは実質 depth-1 枠になる。再生中の枠が未生成（壁時計の枠から始め直すとき等）
 * なら、それを `missingSlots` の先頭に出す（まずそこを作る）。
 *
 * 数を数えるのは**埋められる枠で depth 枠ぶん**。自動リトライを止めている枠
 * （`retryBlocked`＝quality_blocked の待ち時間中・試行回数上限）は「いまは
 * 埋められない枠」なので窓の数に入れず、飛ばしたうえでその先の枠で数える
 * （2026-12-17 の本番: 待ち時間中の 2 枠が窓 6 枠を埋めて `nextSlotToBuild` が
 * null になり、キューが残っているのに生成が `skip_blocked` で止まった）。
 * 飛ばした枠は `blockedSlots` に残す（何を飛ばしたかは外から見えるように）。
 *
 * @param candidates 読んだ枠（順序は不問。slot の昇順に直してから見る。
 *   `retryBlocked` の枠を飛ばすぶん先まで読むので `stockScanWindow` で読んだ枠を渡す）
 * @param depth 見る枠数（`parseStockDepth` と同じ丸め）
 */
export function summarizeStock(
  candidates: readonly StockCandidate[],
  depth: number = STOCK_DEPTH_DEFAULT
): StockSummary {
  const safeDepth = parseStockDepth(depth);
  const ordered = [...candidates].sort((a, b) =>
    a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0
  );

  const counted: StockCandidate[] = [];
  const blockedSlots: string[] = [];
  for (const candidate of ordered) {
    if (counted.length >= safeDepth) break;
    if (!isStockSlotReady(candidate) && candidate.retryBlocked) {
      blockedSlots.push(candidate.slot);
      continue;
    }
    counted.push(candidate);
  }
  const missing = counted.filter((candidate) => !isStockSlotReady(candidate));
  return {
    readyCount: counted.length - missing.length,
    missingSlots: missing.map((c) => c.slot),
    blockedSlots,
    nextSlotToBuild: missing[0]?.slot ?? null,
  };
}

/**
 * 窓のうち、生成が要る一番早い枠を返す（純粋関数・単体テスト対象）。
 *
 * `retryBlocked`（直近の `quality_blocked`）の枠は飛ばし、その先の枠で窓を
 * 数える（飛ばした枠は `blockedSlots` に入り、窓の数には入らない）。
 *
 * @param candidates 読んだ枠（順序は不問。slot の昇順に直してから見る）
 * @param depth 見る枠数（`parseStockDepth` と同じ丸め）
 * @returns 生成する枠。作る枠が無ければ null
 */
export function pickStockSlot(
  candidates: readonly StockCandidate[],
  depth: number = STOCK_DEPTH_DEFAULT
): string | null {
  return summarizeStock(candidates, depth).nextSlotToBuild;
}
