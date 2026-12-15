/* =========================================================
 * 枠（slot）と JST 時刻のユーティリティ
 * ---------------------------------------------------------
 * slot 形式: `YYYY-MM-DDTHH:00` または `YYYY-MM-DDTHH:30`（JST 固定・30 分枠）
 * 例: 2026-12-04T15:30 → UTC では 2026-12-04T06:30Z
 * ========================================================= */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
/** 1 枠の長さ（分）。配信・生成・管理画面のすべてがこの値から導かれる */
export const SLOT_MINUTES = 30;
export const SLOT_DURATION_MS = SLOT_MINUTES * 60 * 1000;

const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):(00|30)$/;

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** 任意の時刻（ms）を JST の枠文字列へ丸める（30 分単位へ切り下げ） */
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
    ':',
    jst.getUTCMinutes() >= SLOT_MINUTES ? '30' : '00',
  ].join('');
}

/** 枠文字列 → 枠開始時刻（Unix ms） */
export function slotStartMs(slot: string): number {
  const matched = SLOT_PATTERN.exec(slot);
  if (!matched) throw new Error('invalid slot');
  const [, year, month, day, hour, minute] = matched;
  return (
    Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) -
    JST_OFFSET_MS
  );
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

/* ---------------------------------------------------------
 * Gemini の日次クォータ日（太平洋時間 = America/Los_Angeles）
 * ---------------------------------------------------------
 * Gemini の日次クォータは PT 深夜（PST 08:00 UTC / PDT 07:00 UTC）に
 * リセットされる。JST で日付を数えると 17:00 JST のリセットをまたいで
 * 別の日として記録してしまうため、D1 の日次台帳は PT の日付で数える。
 * 米国の夏時間ルール（2007 年以降）を直接計算し、Workers の ICU
 * データ有無に依存させない。`scripts/generate.py` の `pacific_date_key`
 * と同じ計算式に保つ。
 * ------------------------------------------------------- */

const DAY_MS = 24 * 60 * 60 * 1000;
const PT_STANDARD_OFFSET_MS = -8 * 60 * 60 * 1000;
const PT_DAYLIGHT_OFFSET_MS = -7 * 60 * 60 * 1000;

/** その UTC 年における太平洋時間の夏時間期間（開始・終了とも UTC の ms）。 */
function pacificDstBoundsMs(year: number): { start: number; end: number } {
  // 3 月の第 2 日曜 02:00 PST = 10:00 UTC / 11 月の第 1 日曜 02:00 PDT = 09:00 UTC
  const nthSundayUtc = (month: number, nth: number, hour: number): number => {
    const first = Date.UTC(year, month - 1, 1, hour);
    const weekday = new Date(first).getUTCDay(); // 0 = Sunday
    const offsetDays = (7 - weekday) % 7;
    return first + (offsetDays + (nth - 1) * 7) * DAY_MS;
  };
  return {
    start: nthSundayUtc(3, 2, 10),
    end: nthSundayUtc(11, 1, 9),
  };
}

/** その時刻の太平洋時間オフセット（ms）。PST=-8h / PDT=-7h。 */
function pacificOffsetMs(ms: number): number {
  const year = new Date(ms).getUTCFullYear();
  const { start, end } = pacificDstBoundsMs(year);
  return ms >= start && ms < end ? PT_DAYLIGHT_OFFSET_MS : PT_STANDARD_OFFSET_MS;
}

/**
 * Gemini の日次クォータ日（PT の `YYYY-MM-DD`）。
 * 日次リセットは PT 深夜なので、JST の日付ではなくこちらで数える。
 */
export function pacificDateKey(ms: number): string {
  const local = new Date(ms + pacificOffsetMs(ms));
  return [
    local.getUTCFullYear(),
    '-',
    pad2(local.getUTCMonth() + 1),
    '-',
    pad2(local.getUTCDate()),
  ].join('');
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

/* ---------------------------------------------------------
 * 季節感（プロンプト差し込み・再開告知の日本語表記）
 * ------------------------------------------------------- */

export type SeasonKey = 'spring' | 'summer' | 'autumn' | 'winter';

export interface SeasonInfo {
  key: SeasonKey;
  /** 短い呼び名（例: 冬） */
  label: string;
  /** 何月か（1〜12） */
  month: number;
  /** 季節の手がかり（窓の外・服装・飲み物など。プロンプトに 1 行で差し込む） */
  note: string;
  /** その時期の行事名（無ければ null） */
  event: string | null;
  /** 行事の補足（プロンプト用・1 行） */
  eventNote: string | null;
}

const SEASON_LABEL: Record<SeasonKey, string> = {
  spring: '春',
  summer: '夏',
  autumn: '秋',
  winter: '冬',
};

/** 月ごとの季節の手がかり（説明的な季節の解説ではなく、五感の手がかりにする） */
const MONTH_NOTES: Record<number, string> = {
  1: '乾いた冷気、息が白くなる朝、厚手のコート、湯気の立つコーヒー、鏡餅や初詣の名残',
  2: 'まだ冷える手元、豆を挽く音が軽く響く、バレンタインの包み紙、梅のつぼみ',
  3: '柔らかい日差し、花粉の気配、コートを脱ぐ肩、卒業や別れの話題、桜の開花',
  4: '窓の外の桜、夜桜の帰り道、新しい年度の落ち着かなさ、冷たいアイスコーヒーの誘惑',
  5: '若葉の匂い、半袖の人が増える、アイスコーヒーとミルクレープ、連休の疲れ',
  6: '雨の匂い、傘のしずく、湿った空気、梅雨の合間の薄日、紫陽花',
  7: '強い日差し、冷房の効いた店内、氷の音、夏の夜の熱気、花火の遠い音',
  8: '蝉の声、汗を拭うハンカチ、帰省の土産話、かき氷、夕立の予感',
  9: '残暑と夜風、虫の声、月が近い、秋物の支度、台風の気配',
  10: '金木犀の香り、温かいラテ、落ち葉を踏む音、衣替え、読書の秋',
  11: '冷たい雨、マフラーの出番、木枯らし、温かいスープ、年末の足音',
  12: '乾いた冷気、イルミネーション、手袋とマフラー、忘年会や帰省の話題、冬至の長い夜',
};

interface EventWindow {
  month: number;
  fromDay: number;
  toDay: number;
  event: string;
  note: string;
}

/** 行事の時期（月をまたぐものは 12 月側と 1 月側の両方に書く） */
const EVENT_WINDOWS: EventWindow[] = [
  { month: 1, fromDay: 1, toDay: 3, event: '正月', note: '初詣・おせち・新年の挨拶。華やかさより、少し落ち着いた年明けの空気' },
  { month: 1, fromDay: 4, toDay: 10, event: '松の内', note: '正月の名残。鏡開き前後の、日常へ戻っていく時期' },
  { month: 2, fromDay: 3, toDay: 4, event: '節分', note: '豆まき・恵方巻。季節の変わり目の、少し気の早い春の話' },
  { month: 2, fromDay: 14, toDay: 14, event: 'バレンタイン', note: '包み紙や手渡す照れ。恋の話に寄りすぎず、控えめに' },
  { month: 3, fromDay: 20, toDay: 31, event: '桜', note: '開花・夜桜・花見。別れと出会いの季節' },
  { month: 4, fromDay: 1, toDay: 15, event: '桜', note: '満開から葉桜へ。新年度の落ち着かなさ' },
  { month: 5, fromDay: 3, toDay: 6, event: '連休', note: '行楽の土産話、混雑の疲れ、普段より静かな店' },
  { month: 6, fromDay: 1, toDay: 30, event: '梅雨', note: '雨音・傘・湿気。窓の外の雨を会話のきっかけに' },
  { month: 7, fromDay: 7, toDay: 7, event: '七夕', note: '短冊・願いごと。幼い頃の記憶の話' },
  { month: 8, fromDay: 13, toDay: 16, event: 'お盆', note: '帰省・墓参り・親戚の話。少ししんみりした余韻' },
  { month: 9, fromDay: 15, toDay: 30, event: 'お月見', note: '月・団子・虫の声。夜の枠では月を話題の手がかりに' },
  { month: 10, fromDay: 1, toDay: 31, event: '秋の深まり', note: '金木犀・読書・衣替え。温かい飲み物が似合う' },
  { month: 11, fromDay: 1, toDay: 30, event: '紅葉', note: '落ち葉・木枯らし・年末の支度' },
  { month: 12, fromDay: 1, toDay: 20, event: 'イルミネーション', note: '街の灯り・忘年会・年の瀬の慌ただしさ' },
  { month: 12, fromDay: 21, toDay: 25, event: 'クリスマス', note: '冬至の長い夜とクリスマス。浮かれすぎず、静かな温かさで' },
  { month: 12, fromDay: 26, toDay: 31, event: '年末', note: '仕事の締め・帰省・大掃除。年越しの気配' },
];

/** 枠の月から季節を判定する（JST 固定・枠文字列だけで決まる） */
export function seasonKeyOfMonth(month: number): SeasonKey {
  if (month >= 3 && month <= 5) return 'spring';
  if (month >= 6 && month <= 8) return 'summer';
  if (month >= 9 && month <= 11) return 'autumn';
  return 'winter';
}

/**
 * 枠の季節（月・行事）を返す。生成側はこの値で「窓の外の景色」「飲み物」
 * 「話題の手がかり」を季節に寄せる。日付が読めない枠は 1 月扱いにする。
 */
export function seasonOf(slot: string): SeasonInfo {
  const month = Number(slot.slice(5, 7));
  const day = Number(slot.slice(8, 10));
  const safeMonth = Number.isFinite(month) && month >= 1 && month <= 12 ? month : 1;
  const safeDay = Number.isFinite(day) && day >= 1 && day <= 31 ? day : 1;
  const window = EVENT_WINDOWS.find(
    (entry) => entry.month === safeMonth && safeDay >= entry.fromDay && safeDay <= entry.toDay
  );
  return {
    key: seasonKeyOfMonth(safeMonth),
    label: SEASON_LABEL[seasonKeyOfMonth(safeMonth)],
    month: safeMonth,
    note: MONTH_NOTES[safeMonth] ?? '',
    event: window?.event ?? null,
    eventNote: window?.note ?? null,
  };
}

/**
 * 枠を「2026年12月6日 21時00分」形式（JST）にする。
 * メンテナンス明けの告知など、利用者に見せる日本語表記に使う。
 */
export function jstSlotLabel(slot: string): string {
  const year = Number(slot.slice(0, 4));
  const month = Number(slot.slice(5, 7));
  const day = Number(slot.slice(8, 10));
  const hour = Number(slot.slice(11, 13));
  const minute = Number(slot.slice(14, 16));
  if (![year, month, day, hour, minute].every((value) => Number.isFinite(value))) return slot;
  return `${year}年${month}月${day}日 ${String(hour).padStart(2, '0')}時${String(minute).padStart(2, '0')}分`;
}

/**
 * 任意の時刻（ms）を「2026年12月6日 21時05分」形式（JST）にする。
 * 分まで出したい告知（メンテナンス解除の予定時刻など）に使う。
 */
export function jstDateTimeLabel(ms: number): string {
  const jst = new Date(ms + JST_OFFSET_MS);
  return [
    jst.getUTCFullYear(),
    '年',
    jst.getUTCMonth() + 1,
    '月',
    jst.getUTCDate(),
    '日 ',
    pad2(jst.getUTCHours()),
    '時',
    pad2(jst.getUTCMinutes()),
    '分',
  ].join('');
}

/**
 * 停止中の告知に使う「再開できる枠」を選ぶ（純粋関数・単体テスト対象）。
 *
 * @param candidates 台本と音声が用意済み（done）の枠。順序は不問
 * @param nowMs 現在時刻
 * @param notBeforeMs これより前の枠は選ばない（`maintenance_until`）
 * @returns 再開に使う枠、無ければ null
 *
 * 現在時刻（と解除予定）より**後**に始まる枠だけを対象にする。
 * すでに始まっている枠は「再開」ではなく「復帰」なので告知に使わない。
 */
export function pickResumeSlot(
  candidates: readonly string[],
  nowMs: number,
  notBeforeMs = 0
): string | null {
  const threshold = Math.max(nowMs, Number.isFinite(notBeforeMs) ? notBeforeMs : 0);
  const upcoming = candidates
    .filter((candidate) => isValidSlot(candidate))
    .map((candidate) => ({ slot: candidate, startMs: slotStartMs(candidate) }))
    .sort((a, b) => a.startMs - b.startMs);

  for (const entry of upcoming) {
    if (entry.startMs > threshold) return entry.slot;
  }
  return null;
}
