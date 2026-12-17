/* =========================================================
 * 配信の再生位置（プレイヘッド・完全キュー型）
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らず、台本の尺（再生時間）のぶんだけ再生して
 * 次の枠へ進む（完全キュー型）。いま何をどの位置で流しているかは
 * 「どの枠を・いつ始めたか」だけを D1（system_configs.broadcast_playhead）に
 * 保存し、そこへ各枠の尺を積み上げて求める。
 *
 *   broadcast_playhead = {"slot":"2026-12-16T14:00","startedAtMs":1797480000000}
 *
 * 次の枠は、その枠が用意できた時刻（completed_at）より前には始めない
 * （遅れて届いた回を途中から流さない）。用意が間に合っていれば前の回の
 * 終わりに続けて始める（枠の頭ではなく尺でつながる）。
 *
 * このファイルは DOM / D1 に触れない純粋関数だけを置く（D1 の読み書きは
 * `playhead-store.ts`）。`scripts/check_playhead.mjs` が node から読み込む。
 * ========================================================= */

import { isValidSlot } from './time';

/** system_configs に保存するキー（D1 の 1 行） */
export const PLAYHEAD_CONFIG_KEY = 'broadcast_playhead';

/** 台本 1 本の尺の下限（秒）。これ未満は 1 本として扱わない */
export const MIN_SCENARIO_DURATION_SEC = 60;
/**
 * 台本 1 本の尺の上限（秒）。
 * 尺はシナリオ次第（固定の枠長に丸めない）だが、TTS と R2 を守る安全装置として
 * 3 時間で止める（`save-script` / `complete-slot` も同じ値で丸める）。
 */
export const MAX_SCENARIO_DURATION_SEC = 3 * 60 * 60;
/**
 * 尺が記録されていない古い行に使う最小の尺（秒）。
 * 配信を止めないための下限で、30 分のような固定の枠長は使わない。
 */
export const FALLBACK_DURATION_SEC = MIN_SCENARIO_DURATION_SEC;

export interface PlayheadState {
  /** 再生中の枠（YYYY-MM-DDTHH:00 / :30） */
  slot: string;
  /** その枠を流し始めた時刻（epoch ms）。枠の頭ではなく「実際に始めた時刻」 */
  startedAtMs: number;
}

export interface PlayheadCandidate {
  slot: string;
  /** 再生尺（ms） */
  durationMs: number;
  /**
   * 再生できるようになった時刻（epoch ms）。0 は「いつでも可」。
   * 台本は `broadcast_logs.completed_at`（mp3 の完成時刻）。
   * 用意が前の回の終わりに間に合っていれば前の回の終わりに続けて始め、
   * 遅れて届いた回は届いた時刻から始める（冒頭を飛ばさない）。
   */
  readyAtMs: number;
}

export interface PlayheadResolution<T extends PlayheadCandidate> {
  /** いま流している枠の基準（待機中は最後に消化した基準。無ければ null） */
  anchor: PlayheadState | null;
  /** 保存し直す基準（変わっていなければ null ＝ D1 に書かない） */
  next: PlayheadState | null;
  /** いま流している枠（待機中なら null） */
  item: T | null;
  /** 次に流せる枠がまだ無い（準備中） */
  waiting: boolean;
}

/** 尺（秒）→ ms。未設定・壊れた値は最小の尺（`FALLBACK_DURATION_SEC`）で補う（配信を止めない） */
export function durationMsOf(seconds: unknown): number {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return FALLBACK_DURATION_SEC * 1000;
  return Math.round(num * 1000);
}

/** broadcast_playhead の JSON を読む。壊れていれば null（作り直す） */
export function parsePlayhead(raw: string | null | undefined): PlayheadState | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const slot = typeof record.slot === 'string' ? record.slot.trim() : '';
    const startedAtMs = Number(record.startedAtMs);
    if (!isValidSlot(slot)) return null;
    if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
    return { slot, startedAtMs: Math.round(startedAtMs) };
  } catch {
    return null;
  }
}

/** D1 の datetime('now')（UTC・`YYYY-MM-DD HH:MM:SS`）→ epoch ms。読めなければ 0 */
export function parseD1UtcMs(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const text = value.trim();
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** 次に始めてよい時刻。用意できた時刻（readyAtMs）より前には始めない */
function nextStartMs(endAtMs: number, readyAtMs: number): number {
  if (!Number.isFinite(readyAtMs) || readyAtMs <= 0) return endAtMs;
  return Math.max(endAtMs, readyAtMs);
}

function sameState(a: PlayheadState, b: PlayheadState): boolean {
  return a.slot === b.slot && a.startedAtMs === b.startedAtMs;
}

/**
 * いま何を流しているかを決める（純粋関数）。
 *
 * @param nowMs      現在時刻（epoch ms）
 * @param anchor     保存されている基準（無ければ null＝初回・メンテナンス明け）
 * @param candidates 再生できる回（基準の回を含む。並びは不問）
 * @param baseSlot   基準が無いときに最初に選ぶ回の下限（この slot 以上を対象にする）
 * @param afterSlot  基準が無いときに読み飛ばす上限（この slot より後を対象にする。
 *                   メンテナンス停止で「最後まで流し終わった回」を記録したとき用）
 *
 * 動き:
 *   - 基準があれば、その回の尺を足した終わりまで流す。越えていたら次の回へ
 *     尺の積み上げで進む（`nextStart = max(前の終わり, 用意できた時刻)`）。
 *   - 用意できた回をすべて消化しきったら `waiting`（次の回ができるまで待つ）。
 *     このとき `anchor` は最後に消化した回＝次の回が来たらその続きから進む。
 *   - 基準の回が消えた（discard 等）・基準が無いときは、`baseSlot` 以降
 *     （`afterSlot` があればそれより後）で最初の回を「いま」から始める。
 */
export function resolvePlayhead<T extends PlayheadCandidate>(params: {
  nowMs: number;
  anchor: PlayheadState | null;
  candidates: readonly T[];
  baseSlot: string;
  afterSlot?: string | null;
}): PlayheadResolution<T> {
  const { nowMs, anchor, baseSlot } = params;
  const afterSlot = typeof params.afterSlot === 'string' && params.afterSlot ? params.afterSlot : null;
  const items = [...params.candidates].sort((a, b) =>
    a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0
  );

  const startIndex = anchor ? items.findIndex((item) => item.slot === anchor.slot) : -1;

  if (anchor && startIndex >= 0) {
    let cursor: PlayheadState = { slot: anchor.slot, startedAtMs: anchor.startedAtMs };
    let endAtMs = anchor.startedAtMs + items[startIndex].durationMs;
    let index = startIndex;
    while (nowMs >= endAtMs) {
      const next = items[index + 1];
      if (!next) {
        // 消化しきった: 基準だけ進めておき、次の枠が用意できたら続きから進む
        return {
          anchor: cursor,
          next: sameState(cursor, anchor) ? null : cursor,
          item: null,
          waiting: true,
        };
      }
      const startedAtMs = nextStartMs(endAtMs, next.readyAtMs);
      cursor = { slot: next.slot, startedAtMs };
      endAtMs = startedAtMs + next.durationMs;
      index += 1;
    }
    return {
      anchor: cursor,
      next: sameState(cursor, anchor) ? null : cursor,
      item: items[index],
      waiting: false,
    };
  }

  // 基準が無い（初回・メンテナンス明け）／基準の回が消えた:
  // キューの先頭（baseSlot 以降・afterSlot より後）で最初に再生できる回を
  // 「いま」から始める。予想配信開始時刻（slot）は識別子なので、
  // 壁時計を過ぎていてもキューに残っていれば頭から流す。
  const firstIndex = items.findIndex(
    (item) => item.slot >= baseSlot && (!afterSlot || item.slot > afterSlot)
  );
  if (firstIndex < 0) return { anchor: null, next: null, item: null, waiting: true };

  let cursor: PlayheadState = { slot: items[firstIndex].slot, startedAtMs: nowMs };
  let endAtMs = nowMs + items[firstIndex].durationMs;
  let index = firstIndex;
  while (nowMs >= endAtMs) {
    const next = items[index + 1];
    if (!next) return { anchor: cursor, next: cursor, item: null, waiting: true };
    const startedAtMs = nextStartMs(endAtMs, next.readyAtMs);
    cursor = { slot: next.slot, startedAtMs };
    endAtMs = startedAtMs + next.durationMs;
    index += 1;
  }
  return { anchor: cursor, next: cursor, item: items[index], waiting: false };
}

/** 再生予定 1 件（いま流している回と、その後に用意済みの回の並び） */
export interface PlayheadTimelineEntry<T extends PlayheadCandidate> {
  slot: string;
  item: T;
  /** その回を流し始める（流し始めた）時刻（epoch ms）。枠の頭ではない */
  startMs: number;
  /** 尺のぶん先の終わり（epoch ms） */
  endMs: number;
  /** いま再生中（startMs <= nowMs < endMs） */
  live: boolean;
  /** すでに流し終わっている（endMs <= nowMs） */
  aired: boolean;
}

/**
 * 再生予定（プレイヘッドの投影・純粋関数）。
 *
 * いま流している回（`item` / `anchor`）から先へ、**用意済みの回**を尺の積み上げで
 * つなぐ（`resolvePlayhead` と同じ規則: 次の回は「前の回の終わり」と「用意できた
 * 時刻（readyAtMs）」の遅い方から始める）。枠の頭には揃えない。
 * 用意がまだの回は候補に入らないので、この並びにも入らない（管理画面は
 * 「再生予定は未定」として別に出す）。待機中（`item` が無い）は空配列。
 */
export function projectPlayheadTimeline<T extends PlayheadCandidate>(params: {
  nowMs: number;
  anchor: PlayheadState | null;
  item: T | null;
  candidates: readonly T[];
}): PlayheadTimelineEntry<T>[] {
  const { nowMs, anchor, item } = params;
  if (!item || !anchor) return [];
  const items = [...params.candidates].sort((a, b) =>
    a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0
  );
  const startIndex = items.findIndex((entry) => entry.slot === item.slot);
  if (startIndex < 0) return [];

  const timeline: PlayheadTimelineEntry<T>[] = [];
  let startMs = anchor.startedAtMs;
  for (let index = startIndex; index < items.length; index += 1) {
    const entry = items[index];
    if (index > startIndex) {
      startMs = nextStartMs(timeline[timeline.length - 1].endMs, entry.readyAtMs);
    }
    const endMs = startMs + entry.durationMs;
    timeline.push({
      slot: entry.slot,
      item: entry,
      startMs,
      endMs,
      live: nowMs >= startMs && nowMs < endMs,
      aired: nowMs >= endMs,
    });
  }
  return timeline;
}

/** 再生中の枠の経過秒（0〜尺-1 に丸める） */
export function elapsedSecInItem(anchor: PlayheadState, durationMs: number, nowMs: number): number {
  const elapsed = Math.floor((nowMs - anchor.startedAtMs) / 1000);
  const maxSec = Math.max(0, Math.ceil(durationMs / 1000) - 1);
  return Math.min(Math.max(elapsed, 0), maxSec);
}
