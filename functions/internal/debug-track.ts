/* =========================================================
 * POST /internal/debug-track                     （台本・JSON）
 * POST /internal/debug-track?id=…                （声・content-type: audio/*）
 * ---------------------------------------------------------
 * デバッグ（収録）用の台本とボイスオーバーを、**本番の枠とは別系統**で置く。
 *
 *    R2  debug/{id}/track.json … 台本（`/api/debug-track` が読む）
 *    R2  debug/{id}/voice.mp3  … ボイスオーバー（`/api/media` 経由で配信）
 *
 * D1 には**一切書かない**（broadcast_logs / slot_scripts / slot_plans を汚さない）。
 * `debug/` は scripts/r2_lifecycle.py が 1 日で消す（枠の音声と同じ扱い）。
 *
 * 認証は他の /internal/* と同じ Bearer（`_lib/auth.ts`）。
 * 受け付ける形は `meta/{slot}.json` と同じ（lines / se / cast / attributes）。
 * 音声は JSON にせず、生のバイト列で受ける（mp3 は数 MB になるため base64 にしない）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  NO_STORE,
  parseJsonBody,
  unauthorizedResponse,
} from '../_lib/http';
import { isSfxKey, sfxCaption } from '../_lib/sfx';
import type { Env } from '../_lib/types';

/** 台本 1 本の上限（30 分の台本でも数百行。壊れた入力を保存しない） */
const MAX_LINES = 900;
const MAX_SFX = 300;
const MAX_TEXT = 400;
const MAX_CUE = 12;
const MAX_CAST = 8;
const MAX_PRESENT = 4;
const MAX_ATTRIBUTE = 40;
const MAX_SCENE_NOTE = 120;
const MAX_LABEL = 60;
/** 台本 JSON の上限（64KB を超える台本は異常） */
const MAX_JSON_BYTES = 256 * 1024;
/** 音声（mp3）の上限。30 分・64kbps モノラル ≒ 14.4MB なので 24MB で足りる */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
/**
 * デバッグの尺の範囲（`/internal/next-slot-config` の dryRun と揃える）。
 * 上限 1800 秒（30 分）は「30 分枠の目安（310〜340 行・1 行 5.5〜8.5 秒＝平均 7.5 秒）」を試すため。
 */
const MIN_DURATION_SEC = 60;
const MAX_DURATION_SEC = 1800;
/** 台本 id（URL に載る capability。推測できない長さにする） */
const ID_PATTERN = /^dbg_[a-z0-9]{8,32}$/;
const CAST_PATTERN = /^[a-z0-9_]{1,40}$/;
const SOURCE_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;

interface DebugTrackRequest {
  id?: unknown;
  label?: unknown;
  durationSec?: unknown;
  sceneNote?: unknown;
  cast?: unknown;
  attributes?: unknown;
  lines?: unknown;
  se?: unknown;
  source?: unknown;
}

/** R2 に置く台本（`SlotMetaFile` として `/api/current` と同じ手順で読める形） */
export interface DebugTrackFile {
  version: 1;
  label: string | null;
  createdAt: string;
  durationSec: number;
  sceneNote: string | null;
  cast: string[];
  attributes: Record<string, string>;
  lines: Array<{
    t: number;
    speaker_id: string;
    text: string;
    attribute?: string;
    /** 字幕に添える調子・動き（例「小声で」）。読み上げない */
    cue?: string;
    present?: string[];
  }>;
  se: Array<{ t: number; sound: string; label?: string }>;
  source: string;
}

type ParseResult =
  | { ok: true; track: DebugTrackFile }
  | { ok: false; code: string };

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.BUCKET) return errorResponse(503, 'storage_not_configured');

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  // 音声（mp3）は生のバイト列で受ける（同じ経路でも扱いが違うので分ける）
  if (contentType.startsWith('audio/')) return storeVoice(request, env);
  return storeTrack(request, env);
};

/* ---------------------------------------------------------
 * 台本（JSON）
 * ------------------------------------------------------- */

async function storeTrack(request: Request, env: Env): Promise<Response> {
  const body = await parseJsonBody<DebugTrackRequest>(request);
  if (!body) return errorResponse(400, 'invalid_json');

  const parsed = normalizeTrack(body);
  if (!parsed.ok) return errorResponse(400, parsed.code);
  const track = parsed.track;

  const id = normalizeId(body.id) || randomId();
  const trackKey = `debug/${id}/track.json`;
  const json = JSON.stringify({ ...track, id });
  if (json.length > MAX_JSON_BYTES) return errorResponse(413, 'payload_too_large');

  try {
    await env.BUCKET.put(trackKey, json, {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        // デバッグの台本は使い捨て。CDN にも端末にも残さない
        cacheControl: 'no-store, max-age=0',
      },
    });
  } catch {
    return errorResponse(500, 'storage_error');
  }

  return jsonResponse(
    {
      ok: true,
      id,
      trackKey,
      trackUrl: `/api/debug-track?id=${id}`,
      audioKey: `debug/${id}/voice.mp3`,
      audioUrl: `/api/media/debug/${id}/voice.mp3`,
      durationSec: track.durationSec,
      lineCount: track.lines.length,
      sfxCount: track.se.length,
      cast: track.cast,
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/* ---------------------------------------------------------
 * ボイスオーバー（生の audio/*）
 * ------------------------------------------------------- */

async function storeVoice(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const id = normalizeId(url.searchParams.get('id'));
  if (!id) return errorResponse(400, 'invalid_id');

  const trackKey = `debug/${id}/track.json`;
  const known = await env.BUCKET.head(trackKey);
  // 台本の無い id へ音声だけ置かない（孤児オブジェクトを作らない）
  if (!known) return errorResponse(404, 'track_missing');

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
    return errorResponse(413, 'payload_too_large');
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await request.arrayBuffer();
  } catch {
    return errorResponse(400, 'invalid_body');
  }
  if (buffer.byteLength === 0) return errorResponse(400, 'empty_audio');
  if (buffer.byteLength > MAX_AUDIO_BYTES) return errorResponse(413, 'payload_too_large');

  const audioKey = `debug/${id}/voice.mp3`;
  try {
    await env.BUCKET.put(audioKey, buffer, {
      httpMetadata: {
        contentType: 'audio/mpeg',
        // 台本と同じく使い捨て（1 日で消える）。immutable で `<audio>` の再検証を避ける
        cacheControl: 'public, max-age=3600, immutable',
      },
    });
  } catch {
    return errorResponse(500, 'storage_error');
  }

  return jsonResponse(
    {
      ok: true,
      id,
      audioKey,
      audioUrl: `/api/media/debug/${id}/voice.mp3`,
      bytes: buffer.byteLength,
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/* ---------------------------------------------------------
 * 入力の検証・正規化（`/internal/save-script` と同じ規約）
 * ------------------------------------------------------- */

function normalizeTrack(body: DebugTrackRequest): ParseResult {
  const durationSec = clampInt(body.durationSec, MIN_DURATION_SEC, MAX_DURATION_SEC, 900);

  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  if (rawLines.length === 0) return { ok: false, code: 'missing_lines' };
  if (rawLines.length > MAX_LINES) return { ok: false, code: 'too_many_lines' };

  // cast: 明示があればそれを、無ければ lines の発話者から組み立てる
  const cast: string[] = [];
  const pushCast = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (CAST_PATTERN.test(id) && !cast.includes(id)) cast.push(id);
  };
  if (Array.isArray(body.cast)) for (const id of body.cast) pushCast(id);
  for (const item of rawLines) {
    if (isRecord(item)) pushCast(item.speaker_id);
  }
  if (cast.length === 0 || cast.length > MAX_CAST) return { ok: false, code: 'invalid_cast' };

  // attributes: cast に含まれる話者だけを採用（台本内で表記を統一する前提）
  const rawAttributes = isRecord(body.attributes) ? body.attributes : {};
  const attributes: Record<string, string> = {};
  for (const id of cast) {
    const value = rawAttributes[id];
    if (typeof value !== 'string') continue;
    const label = value.replace(/\s+/g, ' ').trim().slice(0, MAX_ATTRIBUTE);
    if (label) attributes[id] = label;
  }

  const lines: DebugTrackFile['lines'] = [];
  for (const item of rawLines) {
    if (!isRecord(item)) return { ok: false, code: 'invalid_line' };
    const speaker = typeof item.speaker_id === 'string' ? item.speaker_id.trim() : '';
    if (!cast.includes(speaker)) return { ok: false, code: 'unknown_speaker' };
    const text = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > MAX_TEXT) return { ok: false, code: 'invalid_text' };

    const line: DebugTrackFile['lines'][number] = {
      t: clampTime(item.t, durationSec),
      speaker_id: speaker,
      text,
    };
    if (typeof item.attribute === 'string') {
      const attribute = item.attribute.replace(/\s+/g, ' ').trim().slice(0, MAX_ATTRIBUTE);
      if (attribute) line.attribute = attribute;
    }
    if (typeof item.cue === 'string') {
      const cue = item.cue.replace(/\s+/g, ' ').trim().slice(0, MAX_CUE);
      if (cue) line.cue = cue;
    }
    if (Array.isArray(item.present)) {
      const present = item.present.filter(
        (id): id is string => typeof id === 'string' && cast.includes(id)
      );
      const unique = Array.from(new Set(present)).slice(0, MAX_PRESENT);
      if (unique.length) line.present = unique;
    }
    lines.push(line);
  }
  lines.sort(byTime);

  const rawSe = Array.isArray(body.se) ? body.se : [];
  if (rawSe.length > MAX_SFX) return { ok: false, code: 'too_many_sfx' };
  const se: DebugTrackFile['se'] = [];
  for (const item of rawSe) {
    if (!isRecord(item)) return { ok: false, code: 'invalid_sfx' };
    if (!isSfxKey(item.sound)) return { ok: false, code: 'unknown_sound' };
    const entry: DebugTrackFile['se'][number] = {
      t: clampTime(item.t, durationSec),
      sound: item.sound,
    };
    if (typeof item.label === 'string') {
      // 字幕に出る説明。「背景音」「環境音」はキーの既定文へ置き換える（本番と同じ）
      const label = sfxCaption(item.sound, item.label)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_LABEL);
      if (label) entry.label = label;
    }
    se.push(entry);
  }
  se.sort(byTime);

  const source =
    typeof body.source === 'string' && SOURCE_PATTERN.test(body.source.trim())
      ? body.source.trim()
      : 'debug';

  return {
    ok: true,
    track: {
      version: 1,
      label: normalizeText(body.label, MAX_LABEL),
      createdAt: new Date().toISOString(),
      durationSec,
      sceneNote: normalizeText(body.sceneNote, MAX_SCENE_NOTE),
      cast,
      attributes,
      lines,
      se,
      source,
    },
  };
}

/* ---------------------------------------------------------
 * 小物
 * ------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 台本内の絶対秒（0〜尺）。範囲外・NaN は 0 に寄せる（保存は止めない） */
function clampTime(value: unknown, durationSec: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(Math.min(num, durationSec) * 100) / 100;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function normalizeText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, max);
  return text || null;
}

function byTime(a: { t: number }, b: { t: number }): number {
  return a.t - b.t;
}

function normalizeId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const id = value.trim().toLowerCase();
  return ID_PATTERN.test(id) ? id : '';
}

/** `dbg_` + 12 桁の 16 進（推測できない id を URL の capability にする） */
function randomId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `dbg_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
