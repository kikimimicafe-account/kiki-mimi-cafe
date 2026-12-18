/* =========================================================
 * 配信キューの深さ（先読みする行数）と、自動リトライの待ち時間
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らない（完全キュー型）。「何枠先まで作るか」は
 * 時刻窓ではなく**キューの行数**で数える。
 *
 *   - 配信キューの行数 = 再生中の回＋再生できる回（`decideQueueAction`）
 *   - 既定の深さ 6 行（再生中 1 行＋先読み 5 行）。満ちていれば何も作らない
 *   - 1 本作るのに実測 6〜12 分。通常実行は 1 回の run の中で行数が埋まるまで
 *     連続生成し（`hourly-generate.yml` のループ・`--loop-check`）、時間予算・
 *     最大本数で打ち切った続きは連鎖ステップと 5 分ごとの見張りが積む
 *
 * 選び方（どの時刻の回を作るか）は `_lib/queue.ts`（キューに実尺を
 * 積み上げた予想配信開始時刻）が決める。ここは深さと品質リトライの
 * 待ち時間だけを持つ。
 * ========================================================= */

/**
 * 先読みする行数の既定値（12 = 再生中 1 行＋先読み 11 行＝配信キューの上限 12 行）。
 * 行数は「再生中の回＋再生できる回」を数える（時刻の窓ではない）。
 *
 * 2026-12-18: 1 ブロックが約 100 行・11〜12 分の短いシナリオになったため、
 * 12 行で約 2.5 時間ぶん（旧 6 行 × 25〜30 分ぶんと同じ長さ）を確保する。
 * 短いシナリオを短時間に連続生成して在庫を積む。
 */
export const STOCK_DEPTH_DEFAULT = 12;

/**
 * system_configs で指定できる上限。
 * 12 行＝再生中＋11 行先（1 本 11〜12 分なら約 2.2〜2.4 時間ぶん）。これ以上深くすると、
 * 生成した台本が放送されるまでの時間が長くなり、予約（テーマ等）の差し込みも
 * 早く確定しすぎる。
 */
export const STOCK_DEPTH_MAX = 12;

/**
 * `quality_blocked` で落ちた回を作り直すまでの**最大**待ち時間（分）。
 * 放送開始が遠い回はこの値まで待ち、「一時的な崩れ」だけを拾い直す。
 * 管理画面の「作成」は slot を明示するので、この待ち時間は効かない（手で押せる）。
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

