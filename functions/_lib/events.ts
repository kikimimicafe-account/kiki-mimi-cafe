/* =========================================================
 * 字幕イベント（公開 API の共通部品）
 * ---------------------------------------------------------
 * `/api/current`（本番の枠）と `/api/debug-track`（デバッグの台本）は
 * プレイヤーに同じ形の `events` を返す。組み立てをここに 1 つだけ置き、
 * 「本番と別系統の台本でも、字幕の出し方は同じ」を保証する。
 *
 * meta（`lines` / `se` の絶対秒）を受け取り、取得した時点からの
 * 相対 `delayMs` へ直す。入店時点で過ぎたイベントは返さない。
 * ========================================================= */

import { sfxCaption } from './sfx';
import type { SlotMetaFile } from './types';

const MAX_LINES = 2000;
const MAX_SFX = 500;
const UNKNOWN_SPEAKER = '誰か';
const FALLBACK_SFX_LABEL = '物音';
/**
 * 効果音どうしの最小間隔（秒）。scripts/generate.py の RETIME_SE_MIN_GAP_SEC と同じ値
 * （check_timeline.py が一致を検証する）。生成時に間隔を空けるが、修正前に保存された
 * 台本（同じ秒に効果音が並ぶ）でも、ここで後ろをずらして同時に鳴らさない。
 */
const SFX_MIN_GAP_SEC = 0.8;

export interface PublicEvent {
  type: 'dialogue' | 'sfx';
  text: string;
  delayMs: number;
  speaker?: string;
  speakerId?: string;
  sound?: string;
  /** 字幕に添える調子・動き（例「小声で」）。音声では読まない */
  cue?: string;
  /** その行の時点で席に居る cast（UI の人数表示を途中で更新する） */
  presentIds?: string[];
}

/** meta の lines / se を絶対秒 → 相対 delayMs のイベント列へ変換する */
export function buildPublicEvents(
  meta: SlotMetaFile | null,
  nameById: Map<string, string>,
  attributeById: Map<string, string>,
  fromSec: number
): PublicEvent[] {
  if (!meta) return [];

  const lines = Array.isArray(meta.lines) ? meta.lines.slice(0, MAX_LINES) : [];
  const sfx = Array.isArray(meta.se) ? meta.se.slice(0, MAX_SFX) : [];
  // 効果音だけは間隔を空ける（セリフは音声と合わせる基準なので動かさない）
  const sfxTimes = spreadSfxTimes(sfx.map((se) => toSeconds(se.t)));

  const items: Array<{ t: number; type: 'dialogue' | 'sfx'; raw: unknown }> = [
    ...lines.map((line) => ({ t: toSeconds(line.t), type: 'dialogue' as const, raw: line })),
    ...sfx.map((se, index) => ({ t: sfxTimes[index], type: 'sfx' as const, raw: se })),
  ].sort((a, b) => a.t - b.t);

  const events: PublicEvent[] = [];
  let previousT = fromSec;

  for (const item of items) {
    // 入店時点で既に過ぎたイベントは配信しない
    if (item.t + 0.25 < fromSec) continue;

    const delayMs = Math.max(0, Math.round((item.t - previousT) * 1000));
    previousT = item.t;

    if (item.type === 'dialogue') {
      const line = item.raw as {
        speaker_id?: unknown;
        text?: unknown;
        attribute?: unknown;
        cue?: unknown;
        present?: unknown;
      };
      const text = typeof line.text === 'string' ? line.text.trim() : '';
      if (!text) continue;
      const speakerId = typeof line.speaker_id === 'string' ? line.speaker_id : '';
      // 行単位の attribute があれば最優先（無ければ枠の attributes → display_name）
      const lineAttribute = typeof line.attribute === 'string' ? line.attribute.trim() : '';
      // 調子・動き（読み上げない字幕）。長すぎると字幕枠を潰すので 12 文字で切る。
      const cue = typeof line.cue === 'string' ? line.cue.replace(/\s+/g, ' ').trim().slice(0, 12) : '';
      const presentIds = Array.isArray(line.present)
        ? line.present.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      events.push({
        type: 'dialogue',
        speakerId,
        speaker: lineAttribute || attributeById.get(speakerId) || nameById.get(speakerId) || UNKNOWN_SPEAKER,
        text,
        delayMs,
        ...(cue ? { cue } : {}),
        ...(presentIds.length ? { presentIds } : {}),
      });
      continue;
    }

    const se = item.raw as { sound?: unknown; label?: unknown };
    const sound = typeof se.sound === 'string' ? se.sound : '';
    if (!sound) continue;
    const label = typeof se.label === 'string' ? se.label.trim() : '';
    // 字幕は `* … *` でそのまま出る。「背景音」「環境音」のような制作側の
    // 言葉はキーの既定文（「コーヒーを淹れる音」など）へ置き換える。
    events.push({ type: 'sfx', sound, text: sfxCaption(sound, label) || FALLBACK_SFX_LABEL, delayMs });
  }

  return events;
}

function toSeconds(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * 効果音どうしが SFX_MIN_GAP_SEC より近いとき、後ろの方を間隔が空くまで遅らせる。
 *
 * 鳴る順番は元の時刻順のまま（前の音より前に戻さない）。セリフの時刻は音声と
 * 合わせる基準なので動かさない。効果音だけをずらすため、字幕との対応が変わるのは
 * 1 秒未満で、同時に鳴って聞き分けられないよりは自然に聞こえる。
 */
function spreadSfxTimes(times: number[]): number[] {
  const spaced = new Array<number>(times.length).fill(0);
  const order = times
    .map((t, index) => ({ t, index }))
    .sort((a, b) => a.t - b.t || a.index - b.index);
  let previous: number | null = null;
  for (const item of order) {
    const t: number = previous === null ? item.t : Math.max(item.t, previous + SFX_MIN_GAP_SEC);
    // delayMs はミリ秒なので、秒は 3 桁で丸めておく（丸め誤差を鳴る時刻に持ち込まない）
    const rounded: number = Math.round(t * 1000) / 1000;
    spaced[item.index] = rounded;
    previous = rounded;
  }
  return spaced;
}
