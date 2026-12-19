/* =========================================================
 * GET /api/debug-track?id=dbg_…
 * ---------------------------------------------------------
 * デバッグ（収録）用の台本を、`/api/current` と**同じ形**で返す公開 API。
 *
 * 本番の枠（D1 broadcast_logs）は読まない。R2 の
 * `debug/{id}/track.json` と `debug/{id}/voice.mp3` だけを見る
 * （＝本番の台本・音声とは別系統。`/internal/debug-track` が置いたもの）。
 *
 *   status は常に 'live'（用意できている台本しか置かれない）
 *   elapsedSec / startOffsetSec は 0（台本の頭から）
 *   slot は `debug-<id>`（本番の枠と取り違えないための識別子）
 *
 * id は推測できない capability（`dbg_` + 12 桁の 16 進）。無い・壊れて
 * いる id は 404 にする（存在する id を総当たりで探せないようにする）。
 * ========================================================= */

import { buildPublicEvents } from '../_lib/events';
import { errorResponse, jsonResponse } from '../_lib/http';
import type { Env, SlotMetaFile } from '../_lib/types';

const ID_PATTERN = /^dbg_[a-z0-9]{8,32}$/;
const UNKNOWN_SPEAKER = '誰か';

interface DebugTrackFile extends SlotMetaFile {
  id?: string;
  label?: string | null;
  createdAt?: string;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env || !env.BUCKET) return errorResponse(503, 'storage_not_configured');

  const url = new URL(request.url);
  const id = (url.searchParams.get('id') || '').trim().toLowerCase();
  if (!ID_PATTERN.test(id)) return errorResponse(404, 'not_found');

  const trackKey = `debug/${id}/track.json`;
  const object = await env.BUCKET.get(trackKey);
  if (!object) return errorResponse(404, 'not_found');

  let track: DebugTrackFile | null = null;
  try {
    const parsed = JSON.parse(await object.text()) as unknown;
    track = parsed && typeof parsed === 'object' ? (parsed as DebugTrackFile) : null;
  } catch {
    track = null;
  }
  if (!track) return errorResponse(500, 'invalid_track');

  const nowMs = Date.now();
  const durationSec = clampDuration(track.durationSec);
  const castIds = Array.isArray(track.cast)
    ? track.cast.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  const attributes = resolveAttributes(track);
  // 名前は attributes（枠の表記）→ 無ければ id（本番の /api/current と同じ順）
  const cast = castIds.map((castId) => ({
    id: castId,
    name: attributes.get(castId) ?? castId ?? UNKNOWN_SPEAKER,
  }));
  const nameById = new Map(cast.map((member) => [member.id, member.name]));

  // 音声が置かれているかだけ見る（無ければプレイヤーは字幕だけになる）
  const audio = await env.BUCKET.head(`debug/${id}/voice.mp3`);
  const mediaBase = resolveMediaBase(env, request);

  return jsonResponse(
    {
      status: 'live',
      channel: 'cafe-mary',
      // 本番の枠（YYYY-MM-DDTHH:00）と混ざらない識別子
      slot: `debug-${id}`,
      serverNowMs: nowMs,
      slotStartMs: nowMs,
      slotEndMs: nowMs + durationSec * 1000,
      nextSlot: null,
      elapsedSec: 0,
      startOffsetSec: 0,
      audioUrl: audio ? `${mediaBase}/debug/${id}/voice.mp3` : null,
      metaUrl: null,
      ambienceUrl: null,
      isSponsor: false,
      prLabel: null,
      cast,
      credits: [],
      sceneNote: resolveSceneNote(track),
      message: null,
      resumeAt: null,
      resumeLabel: null,
      maintenanceUntil: null,
      retryAfterSec: 60,
      // 本番と同じ組み立て（`_lib/events.ts`）で字幕と効果音を出す。
      // デバッグの台本は場面転換（door_bell / exit_sequence）をシステムで足さず、
      // 台本の `se` をそのまま返す（収録した内容をそのまま確かめられるように）。
      events: buildPublicEvents(track, nameById, attributes, 0, { systemTransitions: false }),
      // プレイヤーのログ用（余分なキーはフロントが捨てる）
      debugTrack: { id, label: track.label ?? null, durationSec },
    },
    200,
    {
      // 台本は使い捨て（1 日で消える）。端末・CDN に残さない
      'cache-control': 'no-store, max-age=0',
    }
  );
};

/* ---------------------------------------------------------
 * 内部処理
 * ------------------------------------------------------- */

function clampDuration(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 900;
  // 上限は `/internal/next-slot-config` の dryRun・`/internal/debug-track` と揃える（3 時間）
  return Math.min(3 * 60 * 60, Math.max(60, Math.round(num)));
}

/** track.attributes（speaker_id → 属性名）を安全に取り出す */
function resolveAttributes(track: DebugTrackFile): Map<string, string> {
  const map = new Map<string, string>();
  const raw = track.attributes;
  if (!raw || typeof raw !== 'object') return map;
  for (const [id, label] of Object.entries(raw)) {
    if (typeof label !== 'string') continue;
    const trimmed = label.trim();
    if (id && trimmed) map.set(id, trimmed.slice(0, 40));
  }
  return map;
}

/** 入店時の脚注に出す「その台本の空気感」1 行 */
function resolveSceneNote(track: DebugTrackFile): string | null {
  const raw = typeof track.sceneNote === 'string' ? track.sceneNote.trim() : '';
  return raw ? raw.slice(0, 120) : null;
}

function resolveMediaBase(env: Env, request: Request): string {
  const configured = (env.MEDIA_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${new URL(request.url).origin}/api/media`;
}
