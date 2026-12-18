/* =========================================================
 * 配信キューの積み上げ（予想配信開始時刻）
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らない。キューは
 *   「いま流している回 → 再生できる回（尺の積み上げ順）」
 * の 1 本のスタックで、新しいシナリオの slot は**そのスタックの末尾に
 * 積んだときに配信が始まる予想時刻**（`predictNextStartMs`）を分へ
 * 切り下げたもの（＝予想配信開始時刻）にする。時刻窓（30 分刻みの
 * 何枠先、のようなもの）は使わない。
 *
 * 予約（slot_plans / sponsor_schedules）は壁時計の時刻ではなく
 * 「予約時刻を過ぎた最初に作る回（予想配信開始時刻が予約時刻以降になる
 * 最初の 1 行）」に 1 回だけ適用する（`pickDueReservation`）。
 *
 * ここは DOM / D1 に触れない純粋関数だけを置く。
 * ========================================================= */

import {
  projectPlayheadTimeline,
  type PlayheadCandidate,
  type PlayheadState,
  type PlayheadTimelineEntry,
} from './playhead';
import { isValidSlot, slotFromMs, slotStartMs, shiftSlotMinutes } from './time';

/**
 * 休止（slot_plans.kind = 'rest'）1 回の長さ（分）。
 * 休止は音声を持たないので固定長にする。30 分枠の刻みではなく、
 * 「休止 1 回ぶんの長さ」としてここだけで決める。
 */
export const REST_DURATION_MINUTES = 30;
export const REST_DURATION_MS = REST_DURATION_MINUTES * 60 * 1000;

/** 案件枠（sponsor）の MP3 の長さが読めないときに使う控え（秒） */
export const SPONSOR_FALLBACK_DURATION_SEC = 60;
export const SPONSOR_FALLBACK_DURATION_MS = SPONSOR_FALLBACK_DURATION_SEC * 1000;

/** メンテナンス停止で「どこから再開するか」を保存する system_configs のキー */
export const QUEUE_HEAD_CONFIG_KEY = 'broadcast_queue_head';

/** キューの先頭の境界（`inclusive=false` なら `slot` より後から） */
export interface QueueHead {
  slot: string;
  inclusive: boolean;
}

/** 予約（slot_plans / sponsor_schedules）の最小形 */
export interface ReservationLike {
  target_slot: string;
}

/**
 * 新しく作る回の予想配信開始時刻（epoch ms）。
 *
 * 再生中の回から、再生できる回を尺の積み上げ順につないだ**末尾の終わり**。
 * キューが空（待機中・開始前）なら「いま」。過去には戻さない。
 */
export function predictNextStartMs<T extends PlayheadCandidate>(params: {
  nowMs: number;
  anchor: PlayheadState | null;
  item: T | null;
  candidates: readonly T[];
}): number {
  const timeline: PlayheadTimelineEntry<T>[] = projectPlayheadTimeline({
    nowMs: params.nowMs,
    anchor: params.anchor,
    item: params.item,
    candidates: params.candidates,
  });
  if (timeline.length) {
    return Math.max(params.nowMs, timeline[timeline.length - 1].endMs);
  }
  return params.nowMs;
}

/**
 * 新しく作る回の slot（予想配信開始時刻を分へ切り下げたもの）。
 *
 * `lastSlot`（いまキューにある最後の回の slot）以下にはしない
 * （尺が 1 分未満の回や、待機明けに同じ分へ重なるのを防ぐ）。
 */
export function queueNextSlot<T extends PlayheadCandidate>(params: {
  nowMs: number;
  anchor: PlayheadState | null;
  item: T | null;
  candidates: readonly T[];
  lastSlot?: string | null;
}): string {
  const raw = slotFromMs(
    predictNextStartMs({
      nowMs: params.nowMs,
      anchor: params.anchor,
      item: params.item,
      candidates: params.candidates,
    })
  );
  const last = typeof params.lastSlot === 'string' && params.lastSlot ? params.lastSlot : null;
  if (last && raw <= last) return shiftSlotMinutes(last, 1);
  return raw;
}

/**
 * 予約のうち、いま作る回に適用するもの（1 件・最も早い予約時刻）。
 *
 * 条件: `lastReadySlot < target_slot <= nextSlot`。
 *   - `target_slot <= nextSlot` … 予想配信開始時刻が予約時刻以降になった
 *   - `target_slot > lastReadySlot` … まだキューの末尾より先（適用済みの
 *     予約は、生成した回の slot へ `target_slot` を移すので末尾以下になる）
 */
export function pickDueReservation<T extends ReservationLike>(
  reservations: readonly T[],
  nextSlot: string,
  lastReadySlot: string | null
): T | null {
  const due = reservations
    .filter((row) => {
      const target = row.target_slot;
      if (!isValidSlot(target)) return false;
      if (target > nextSlot) return false;
      if (lastReadySlot && target <= lastReadySlot) return false;
      return true;
    })
    .sort((a, b) =>
      a.target_slot < b.target_slot ? -1 : a.target_slot > b.target_slot ? 1 : 0
    );
  return due[0] ?? null;
}

/** テールの未確定行（生成中の pending / 失敗した failed） */
export interface QueueTailRow {
  slot: string;
  status: 'pending' | 'failed';
  /** quality_blocked の待ち時間中、または試行回数上限 */
  retryBlocked: boolean;
}

export type QueueAction = 'dispatch' | 'full';

export interface QueueDecision {
  action: QueueAction;
  /** 次に作る回の slot。`full` のときは null */
  nextSlot: string | null;
  /**
   * 自動リトライ待ち（待ち時間中・試行回数上限）で飛ばした回の slot。
   * 飛ばしていなければ null（`blockedSlots` として外へ知らせる）
   */
  blockedSlot: string | null;
}

/**
 * キューを見て「次に何をするか」を決める（純粋関数）。
 *
 *   - `full`     … 再生中＋再生できる回が `depth` 件（配信キューの上限）に
 *                  達している。新しい回は作らない
 *   - `dispatch` … 次に作る回がある
 *                  - テールの未確定行（pending / failed）があればその回の retry
 *                  - ただしテールの失敗が自動リトライ待ち（待ち時間中・回数上限）
 *                    ならその枠は作らず**飛ばして**、その先の枠を作る
 *                    （同じ枠を作り直しても同じ検査で落ちるため。飛ばした枠は
 *                    `blockedSlot` に残す）
 *                  - テールが無ければ予想配信開始時刻の slot
 *
 * 在庫が `depth` 未満なら必ず `dispatch` を返す（作る枠が無いからといって
 * 生成を止めない。6 件に達したときだけ止める）。
 */
export function decideQueueAction(input: {
  depth: number;
  readyCount: number;
  tailRow: QueueTailRow | null;
  predictedSlot: string;
}): QueueDecision {
  const depth = Math.max(1, Math.round(Number(input.depth) || 1));
  const readyCount = Math.max(0, Math.round(Number(input.readyCount) || 0));
  if (readyCount >= depth) {
    return { action: 'full', nextSlot: null, blockedSlot: null };
  }
  if (input.tailRow) {
    if (input.tailRow.retryBlocked) {
      // 作り直しを止めている枠は飛ばす。予想配信開始時刻がその枠より先なら
      // 予想時刻、そうでなければその枠の 1 分後（同じ枠へ重ねない）。
      const nextSlot =
        input.predictedSlot > input.tailRow.slot
          ? input.predictedSlot
          : shiftSlotMinutes(input.tailRow.slot, 1);
      return { action: 'dispatch', nextSlot, blockedSlot: input.tailRow.slot };
    }
    return { action: 'dispatch', nextSlot: input.tailRow.slot, blockedSlot: null };
  }
  return { action: 'dispatch', nextSlot: input.predictedSlot, blockedSlot: null };
}

/**
 * テール行（pending / failed）の実効 slot。
 * 予想配信開始時刻が既に過去なら、作り直す回の予想開始時刻は「いま」（分へ切り下げ）。
 * 呼び出し側（next-slot-config）はこの結果へ行を移し替える（rebase）。
 */
export function effectiveTailSlot(tailSlot: string, nowMs: number): string {
  const nowSlot = slotFromMs(nowMs);
  return tailSlot < nowSlot ? nowSlot : tailSlot;
}

/** slot の開始時刻（読めない値は 0） */
export function slotStartOrZero(slot: string): number {
  try {
    return slotStartMs(slot);
  } catch {
    return 0;
  }
}
