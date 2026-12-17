/* =========================================================
 * POST /internal/save-script
 * ---------------------------------------------------------
 * 生成バッチ（GitHub Actions）専用。Bearer 認証必須。
 * 生成した「台本」を 3 か所へ保存する（何度呼んでも同じ結果）。
 *
 *   1. D1  slot_scripts           … 正規化した台本（検索・監査・再配信の元データ）
 *   2. R2  meta/{slot}.json       … フロントが読む配信契約（/api/current が参照）
 *   3. R2  logs/{date}/{slot}.txt … 人が読むテキストアーカイブ（永久保存）
 *
 * 音声（mp3）はサイズが大きいためこの API では扱わない（Actions が wrangler で配置）。
 * 秘匿プロンプトは受け取らない・保存しない（台本本文のみ）。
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
import {
  FALLBACK_DURATION_SEC,
  MAX_SCENARIO_DURATION_SEC,
  MIN_SCENARIO_DURATION_SEC,
} from '../_lib/playhead';
import { isSfxKey, sfxCaption } from '../_lib/sfx';
import { isValidSlot, jstDateKey, slotStartMs } from '../_lib/time';
import type { Env, SlotMetaFile } from '../_lib/types';

const MAX_CAST = 8;
const MAX_PRESENT = 4;
const MAX_LINES = 2000;
const MAX_SFX = 400;
const MAX_TEXT = 400;
const MAX_CUE = 12;
const MAX_LABEL = 60;
const MAX_ATTRIBUTE = 40;
const MAX_SCENE_NOTE = 120;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const CAST_PATTERN = /^[a-z0-9_]{1,40}$/;

interface SaveScriptRequest {
  slot?: unknown;
  /** meta/{slot}.json と同じ形（sceneNote / cast / attributes / lines / se） */
  meta?: unknown;
  /** 生成元の識別子（既定 'llm'）。ログ・監査用 */
  source?: unknown;
  /** R2 への書き込みを行うか（既定 true）。ローカル検証で DB だけ確認したいとき false */
  saveToStorage?: unknown;
}

interface NormalizedLine {
  t: number;
  speaker_id: string;
  text: string;
  attribute?: string;
  /** 字幕に添える調子・動き（例「小声で」）。TTS には渡さない */
  cue?: string;
  /** その行の時点で席に居る cast の id（最大 4 名） */
  present?: string[];
}

interface NormalizedSfx {
  t: number;
  sound: string;
  label?: string;
}

interface NormalizedScript {
  slot: string;
  durationSec: number;
  sceneNote: string | null;
  cast: string[];
  attributes: Record<string, string>;
  lines: NormalizedLine[];
  se: NormalizedSfx[];
}

type ParseResult = { ok: true; script: NormalizedScript } | { ok: false; code: string };

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = await parseJsonBody<SaveScriptRequest>(request);
  if (!body) return errorResponse(400, 'invalid_json');

  const parsed = parseRequest(body);
  if (!parsed.ok) return errorResponse(400, parsed.code);
  const script = parsed.script;

  const source = normalizeSource(body.source);
  const saveToStorage = body.saveToStorage !== false;

  // characters に存在する話者だけを受け付ける（LLM の ID ゆれをここで止める）
  const names = await loadCharacterNames(env);
  if (names && names.size > 0) {
    const unknownCast = script.cast.filter((id) => !names.has(id));
    if (unknownCast.length > 0) return errorResponse(400, 'unknown_cast');
    fillMissingAttributes(script, names);
  }

  const metaJson = JSON.stringify(buildMetaFile(script));
  if (metaJson.length > MAX_PAYLOAD_BYTES) return errorResponse(413, 'payload_too_large');

  const metaKey = `meta/${script.slot}.json`;
  const logKey = logKeyFor(script.slot);

  let metaStored = false;
  let logStored = false;
  if (saveToStorage) {
    metaStored = await putSafely(env, metaKey, metaJson, 'application/json; charset=utf-8');
    logStored = await putSafely(env, logKey, formatTextLog(script), 'text/plain; charset=utf-8');
  }

  try {
    await env.DB.prepare(
      'INSERT INTO slot_scripts ' +
        '(slot, cast_ids, scene_note, attributes_json, lines_json, se_json, meta_json, ' +
        'line_count, sfx_count, duration_sec, source, created_at, updated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) " +
        'ON CONFLICT(slot) DO UPDATE SET ' +
        'cast_ids = excluded.cast_ids, ' +
        'scene_note = excluded.scene_note, ' +
        'attributes_json = excluded.attributes_json, ' +
        'lines_json = excluded.lines_json, ' +
        'se_json = excluded.se_json, ' +
        'meta_json = excluded.meta_json, ' +
        'line_count = excluded.line_count, ' +
        'sfx_count = excluded.sfx_count, ' +
        'duration_sec = excluded.duration_sec, ' +
        'source = excluded.source, ' +
        "updated_at = datetime('now')"
    )
      .bind(
        script.slot,
        JSON.stringify(script.cast),
        script.sceneNote,
        JSON.stringify(script.attributes),
        JSON.stringify(script.lines),
        JSON.stringify(script.se),
        metaJson,
        script.lines.length,
        script.se.length,
        script.durationSec,
        source
      )
      .run();

    // 生成の進捗（broadcast_logs）にも保存先キーを反映しておく（行が無ければ何もしない）
    if (metaStored || logStored) {
      await env.DB.prepare(
        'UPDATE broadcast_logs SET ' +
          'r2_meta_key = COALESCE(?, r2_meta_key), ' +
          'r2_log_key = COALESCE(?, r2_log_key) ' +
          'WHERE slot = ?'
      )
        .bind(metaStored ? metaKey : null, logStored ? logKey : null, script.slot)
        .run();
    }
  } catch {
    return errorResponse(500, 'internal_error');
  }

  return jsonResponse(
    {
      ok: true,
      slot: script.slot,
      cast: script.cast,
      lineCount: script.lines.length,
      sfxCount: script.se.length,
      durationSec: script.durationSec,
      stored: { db: true, meta: metaStored, log: logStored },
      metaKey: metaStored ? metaKey : null,
      logKey: logStored ? logKey : null,
    },
    200,
    { 'cache-control': NO_STORE }
  );
};

/* ---------------------------------------------------------
 * 入力の検証・正規化
 * ------------------------------------------------------- */

function parseRequest(body: SaveScriptRequest): ParseResult {
  const slotValue = body.slot;
  if (!isValidSlot(slotValue)) return { ok: false, code: 'invalid_slot' };
  const slot = slotValue;

  const meta = isRecord(body.meta) ? body.meta : null;
  if (!meta) return { ok: false, code: 'invalid_meta' };

  const rawLines = Array.isArray(meta.lines) ? meta.lines : [];
  if (rawLines.length === 0) return { ok: false, code: 'missing_lines' };
  if (rawLines.length > MAX_LINES) return { ok: false, code: 'too_many_lines' };

  // cast: meta.cast を優先し、無ければ lines の発話者から組み立てる
  const cast: string[] = [];
  const pushCast = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (CAST_PATTERN.test(id) && !cast.includes(id)) cast.push(id);
  };
  if (Array.isArray(meta.cast)) {
    for (const id of meta.cast) pushCast(id);
  }
  for (const item of rawLines) {
    if (isRecord(item)) pushCast(item.speaker_id);
  }
  if (cast.length === 0 || cast.length > MAX_CAST) return { ok: false, code: 'invalid_cast' };

  // attributes: cast に含まれる話者だけを採用（枠内で統一する前提）
  const rawAttributes = isRecord(meta.attributes) ? meta.attributes : {};
  const attributes: Record<string, string> = {};
  for (const id of cast) {
    const value = rawAttributes[id];
    if (typeof value !== 'string') continue;
    const label = value.replace(/\s+/g, ' ').trim().slice(0, MAX_ATTRIBUTE);
    if (label) attributes[id] = label;
  }

  const lines: NormalizedLine[] = [];
  for (const item of rawLines) {
    if (!isRecord(item)) return { ok: false, code: 'invalid_line' };
    const t = toSeconds(item.t);
    if (t === null) return { ok: false, code: 'invalid_line_time' };
    const speaker = typeof item.speaker_id === 'string' ? item.speaker_id.trim() : '';
    if (!cast.includes(speaker)) return { ok: false, code: 'unknown_speaker' };
    const text = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > MAX_TEXT) return { ok: false, code: 'invalid_text' };

    const line: NormalizedLine = { t, speaker_id: speaker, text };
    if (typeof item.attribute === 'string') {
      const attribute = item.attribute.replace(/\s+/g, ' ').trim().slice(0, MAX_ATTRIBUTE);
      if (attribute) line.attribute = attribute;
    }
    if (typeof item.cue === 'string') {
      // 調子・動き（読み上げない字幕）。長すぎると字幕枠を潰すので 12 文字で切る。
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

  const rawSe = Array.isArray(meta.se) ? meta.se : [];
  if (rawSe.length > MAX_SFX) return { ok: false, code: 'too_many_sfx' };
  const se: NormalizedSfx[] = [];
  for (const item of rawSe) {
    if (!isRecord(item)) return { ok: false, code: 'invalid_sfx' };
    const t = toSeconds(item.t);
    if (t === null) return { ok: false, code: 'invalid_sfx_time' };
    if (!isSfxKey(item.sound)) return { ok: false, code: 'unknown_sound' };

    const entry: NormalizedSfx = { t, sound: item.sound };
    if (typeof item.label === 'string') {
      // 字幕に出る説明。「背景音」「環境音」はキーの既定文へ置き換える。
      const label = sfxCaption(item.sound, item.label)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_LABEL);
      if (label) entry.label = label;
    }
    se.push(entry);
  }
  se.sort(byTime);

  const sceneNoteRaw =
    typeof meta.sceneNote === 'string' ? meta.sceneNote.replace(/\s+/g, ' ').trim() : '';
  const sceneNote = sceneNoteRaw ? sceneNoteRaw.slice(0, MAX_SCENE_NOTE) : null;
  // 尺はシナリオ次第（完全キュー型）。30 分に丸めない。下限 60 秒・上限は安全装置の
  // MAX_SCENARIO_DURATION_SEC（3 時間）。未指定の古い入力だけ枠の長さ（30 分）で補う。
  const durationSec = clampInt(
    meta.durationSec,
    MIN_SCENARIO_DURATION_SEC,
    MAX_SCENARIO_DURATION_SEC,
    FALLBACK_DURATION_SEC
  );

  return {
    ok: true,
    script: { slot, durationSec, sceneNote, cast, attributes, lines, se },
  };
}

/** R2 に置く meta/{slot}.json（フロントの配信契約） */
function buildMetaFile(
  script: NormalizedScript
): SlotMetaFile & { version: number; generatedAt: string } {
  const meta: SlotMetaFile & { version: number; generatedAt: string } = {
    version: 1,
    slot: script.slot,
    generatedAt: new Date().toISOString(),
    durationSec: script.durationSec,
    cast: script.cast,
    attributes: script.attributes,
    lines: script.lines,
    se: script.se,
  };
  if (script.sceneNote) meta.sceneNote = script.sceneNote;
  return meta;
}

/* ---------------------------------------------------------
 * 小物（整形の補助）
 * ------------------------------------------------------- */

function normalizeSource(value: unknown): string {
  if (typeof value !== 'string') return 'llm';
  const source = value.trim().slice(0, 40);
  return /^[A-Za-z0-9_.-]+$/.test(source) ? source : 'llm';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 枠内の絶対秒（0〜MAX_SCENARIO_DURATION_SEC＝3 時間）。
 * 尺はシナリオ次第なので 30 分（1800 秒）では切らない。範囲外・NaN は null。
 */
function toSeconds(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_SCENARIO_DURATION_SEC) return null;
  return Math.round(num * 100) / 100;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function byTime(a: { t: number }, b: { t: number }): number {
  return a.t - b.t;
}

function stamp(seconds: number): string {
  const mm = Math.floor(seconds / 60);
  const ss = Math.floor(seconds % 60);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}


/* ---------------------------------------------------------
 * 保存まわり（D1 / R2）
 * ------------------------------------------------------- */

/** characters の id → display_name（取得できなければ null＝検証はスキップ） */
async function loadCharacterNames(env: Env): Promise<Map<string, string> | null> {
  try {
    const rows = await env.DB.prepare('SELECT id, display_name FROM characters').all<{
      id: string;
      display_name: string;
    }>();
    return new Map((rows.results ?? []).map((row) => [row.id, row.display_name]));
  } catch {
    return null;
  }
}

/** 属性名が無いキャストは characters.display_name で補完する */
function fillMissingAttributes(script: NormalizedScript, names: Map<string, string>): void {
  for (const id of script.cast) {
    if (script.attributes[id]) continue;
    const name = names.get(id);
    if (name) script.attributes[id] = name.slice(0, MAX_ATTRIBUTE);
  }
}

/** R2 への書き込み。失敗しても DB 保存は続けるため boolean を返す */
async function putSafely(env: Env, key: string, body: string, contentType: string): Promise<boolean> {
  if (!env.BUCKET) return false;
  try {
    await env.BUCKET.put(key, body, {
      httpMetadata: { contentType, cacheControl: 'no-store, max-age=0' },
    });
    return true;
  } catch {
    return false;
  }
}

function logKeyFor(slot: string): string {
  return `logs/${jstDateKey(slotStartMs(slot))}/${slot}.txt`;
}

/** 人が読むテキストアーカイブ（logs/{date}/{slot}.txt・永久保存） */
function formatTextLog(script: NormalizedScript): string {
  const castLine = script.cast.map((id) => `${script.attributes[id] ?? id}(${id})`).join(', ');

  const header = [`# ${script.slot}`, `cast: ${castLine}`];
  if (script.sceneNote) header.push(`sceneNote: ${script.sceneNote}`);

  const items = [
    ...script.lines.map((line) => ({
      t: line.t,
      text: `[${stamp(line.t)}] ${
        line.attribute ?? script.attributes[line.speaker_id] ?? line.speaker_id
      }: ${line.text}`,
    })),
    ...script.se.map((entry) => ({
      t: entry.t,
      text: `[${stamp(entry.t)}] SE: ${entry.label ?? entry.sound}（${entry.sound}）`,
    })),
  ].sort(byTime);

  return [...header, '', ...items.map((item) => item.text), ''].join('\n');
}
