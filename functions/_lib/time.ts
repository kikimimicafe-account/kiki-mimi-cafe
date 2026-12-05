/* =========================================================
 * 枠（slot）と JST 時刻のユーティリティ
 * ---------------------------------------------------------
 * slot 形式: `YYYY-MM-DDTHH:00`（JST 固定・分は常に 00）
 * 例: 2026-12-04T15:00 → UTC では 2026-12-04T06:00Z
 * ========================================================= */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const SLOT_DURATION_MS = 60 * 60 * 1000;

const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):00$/;

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** 任意の時刻（ms）を JST の枠文字列へ丸める */
export function slotFromMs(ms: number): string {
  const jst = new Date(ms + JST_OFFSET_MS);
  return [
    jst.getUTCFullYear(),
    '-',
    pad2(jst.getUTCMonth() + 1),
    '-',
    pad2(jst.getUTCDate()),
    'T',
    pad2(jst.getUTCHours()),
    ':00',
  ].join('');
}

/** 枠文字列 → 枠開始時刻（Unix ms） */
export function slotStartMs(slot: string): number {
  const matched = SLOT_PATTERN.exec(slot);
  if (!matched) throw new Error('invalid slot');
  const [, year, month, day, hour] = matched;
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour)) - JST_OFFSET_MS;
}

/** 枠文字列として妥当か（実在日付かどうかまで検証する） */
export function isValidSlot(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 16) return false;
  if (!SLOT_PATTERN.test(value)) return false;
  try {
    return slotFromMs(slotStartMs(value)) === value;
  } catch {
    return false;
  }
}

export function slotEndMs(slot: string): number {
  return slotStartMs(slot) + SLOT_DURATION_MS;
}

export function nextSlot(slot: string): string {
  return slotFromMs(slotStartMs(slot) + SLOT_DURATION_MS);
}

export function previousSlot(slot: string): string {
  return slotFromMs(slotStartMs(slot) - SLOT_DURATION_MS);
}

/** 枠内の経過秒（0 以上 slot 長未満にクランプ） */
export function elapsedSeconds(slot: string, nowMs: number): number {
  const elapsed = Math.floor((nowMs - slotStartMs(slot)) / 1000);
  return Math.min(Math.max(elapsed, 0), SLOT_DURATION_MS / 1000 - 1);
}

/** JST の日付キー（logs/{YYYY-MM-DD}/ 用） */
export function jstDateKey(ms: number): string {
  return slotFromMs(ms).slice(0, 10);
}

/** 時間帯（プロンプトの場面設定・scene_note 用） */
export type TimeOfDay = 'morning' | 'daytime' | 'evening' | 'night';

/**
 * 枠の開始時刻から時間帯を返す（JST）。
 *   朝 05:00〜10:59 / 昼 11:00〜16:59 / 夕方 17:00〜20:59 / 深夜 21:00〜04:59
 * 生成側はこの値で「窓の外の明るさ」「店内の混み具合」を切り替える。
 */
export function timeOfDay(slot: string): TimeOfDay {
  const hour = Number(slot.slice(11, 13));
  if (!Number.isFinite(hour)) return 'daytime';
  if (hour >= 5 && hour <= 10) return 'morning';
  if (hour >= 11 && hour <= 16) return 'daytime';
  if (hour >= 17 && hour <= 20) return 'evening';
  return 'night';
}
