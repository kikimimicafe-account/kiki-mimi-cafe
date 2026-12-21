/* =========================================================
 * GET /internal/audit-manifest
 * ---------------------------------------------------------
 * 誤読・字幕ズレの比較ツール（別プロジェクト）専用。Bearer 認証必須。
 *
 * 2 つの使い方がある。
 *   1. `?slot=2026-12-09T15:00` … 1 枠の「字幕 × 音声」の対応表
 *   2. パラメータ無し（または `?days=3&limit=20`）… 直近の枠の一覧
 *      （まだ比較していない枠を拾うため。mp3 が残っている枠だけに絞れる）
 *
 * 返す行には必ず `lineNo`（1 始まり）と `key`（`{slot}#L{n}`）を付ける。
 * 指摘はこの 2 つで一意に紐づけられる（台本を作り直すと `lineKey` は同じでも
 * `script.hash` が変わるので、古い指摘かどうかを判定できる）。
 *
 * 読み取り専用。D1 の台本（slot_scripts）・音声の記録（slot_audio）・R2 の
 * mp3 を突き合わせるだけで、何も書き換えない（書き込みは
 * POST /internal/slot-audio と本体の生成バッチに限る）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import { errorResponse, jsonResponse, methodNotAllowed, NO_STORE, unauthorizedResponse } from '../_lib/http';
import { isValidSlot, slotFromMs } from '../_lib/time';
import type { Env } from '../_lib/types';

interface ScriptRow {
  slot: string;
  cast_ids: string;
  attributes_json: string;
  lines_json: string;
  se_json: string;
  line_count: number;
  duration_sec: number | null;
  source: string;
  updated_at: string;
}

interface BroadcastRow {
  slot: string;
  r2_mp3_key: string | null;
  r2_meta_key: string | null;
  status: string;
  completed_at: string | null;
}

interface AudioRow {
  slot: string;
  mp3_key: string;
  size_bytes: number | null;
  sha256: string | null;
  duration_ms: number | null;
  line_count: number;
  tts_json: string;
  readings_json: string | null;
  updated_at: string;
}

interface ListRow {
  slot: string;
  line_count: number;
  duration_sec: number | null;
  updated_at: string;
  r2_mp3_key: string | null;
  status: string | null;
  sha256: string | null;
  size_bytes: number | null;
}

interface RawLine {
  t?: number;
  speaker_id?: string;
  text?: string;
  attribute?: string;
  present?: string[];
}

interface RawSfx {
  t?: number;
  sound?: string;
  label?: string;
}

interface TtsEntry {
  i: number;
  tts: string;
}

/** 一覧の既定・上限（1 回の head 呼び出しを増やしすぎない） */
const DEFAULT_DAYS = 3;
const MAX_DAYS = 30;
const DEFAULT_LIMIT = 20;
// レポート（scripts/scenario_report.py）が 1 週間ぶん（最大 168 時間）を
// 1 回の一覧で読めるようにする（`withAudio=0` のときは HEAD をしない）。
const MAX_LIMIT = 500;
const DEFAULT_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const url = new URL(request.url);
  const retentionDays = retentionDaysOf(env);
  const slot = url.searchParams.get('slot');

  try {
    if (slot) {
      if (!isValidSlot(slot)) return errorResponse(400, 'invalid_slot');
      return await detail(env, slot, retentionDays);
    }
    return await list(env, url, retentionDays);

/* ---------------------------------------------------------
 * 1 枠の対応表（字幕の行 × 実際に読まれた文字 × mp3）
 * ------------------------------------------------------- */

async function detail(env: Env, slot: string, retentionDays: number): Promise<Response> {
  const script = await env.DB.prepare(
    'SELECT slot, cast_ids, attributes_json, lines_json, se_json, line_count, duration_sec, source, ' +
      'updated_at FROM slot_scripts WHERE slot = ?'
  )
    .bind(slot)
    .first<ScriptRow>();
  if (!script) {
    return jsonResponse({ ok: false, slot, error: 'not_found' }, 404, { 'cache-control': NO_STORE });
  }

  const broadcast = await env.DB.prepare(
    'SELECT slot, r2_mp3_key, r2_meta_key, status, completed_at FROM broadcast_logs WHERE slot = ?'
  )
    .bind(slot)
    .first<BroadcastRow>();
  const audio = await env.DB.prepare(
    'SELECT slot, mp3_key, size_bytes, sha256, duration_ms, line_count, tts_json, readings_json, ' +
      'updated_at FROM slot_audio WHERE slot = ?'
  )
    .bind(slot)
    .first<AudioRow>();

  const lines = parseJson<RawLine[]>(script.lines_json) ?? [];
  const se = parseJson<RawSfx[]>(script.se_json) ?? [];
  const tts = new Map<number, string>();
  for (const entry of parseJson<TtsEntry[]>(audio?.tts_json ?? null) ?? []) {
    if (Number.isInteger(entry?.i) && typeof entry?.tts === 'string') tts.set(Number(entry.i), entry.tts);
  }

  const mp3Key = audio?.mp3_key || broadcast?.r2_mp3_key || `audio/${slot}.mp3`;
  const head = await headOf(env, mp3Key);
  const durationSec = Number.isFinite(script.duration_sec) ? Number(script.duration_sec) : null;

  return jsonResponse(
    {
      ok: true,
      slot,
      version: 1,
      lineCount: lines.length,
      durationSec,
      script: {
        source: script.source,
        updatedAt: script.updated_at,
        /** 台本の内容ハッシュ（作り直したら変わる＝古い指摘の検出に使う） */
        hash: await sha256Hex(script.lines_json),
        castIds: parseJson<string[]>(script.cast_ids) ?? [],
        seCount: se.length,
      },
      audio: {
        key: mp3Key,
        url: `/api/media/${mp3Key}`,
        exists: head !== null,
        size: head?.size ?? audio?.size_bytes ?? null,
        etag: head?.httpEtag ?? null,
        uploadedAt: head?.uploaded ? head.uploaded.toISOString() : null,
        /** R2 のライフサイクル（scripts/r2_lifecycle.py）と同じ日数 */
        retentionDays,
        expiresAt: expiresAtOf(head?.uploaded ?? null, retentionDays),
        registeredAt: audio?.updated_at ?? null,
        registeredSha256: audio?.sha256 ?? null,
        registeredSize: audio?.size_bytes ?? null,
        registeredDurationMs: audio?.duration_ms ?? null,
      },
      /** 合成時の読み辞書（無ければ null）。tts が無い行は置換なし */
      readings: parseJson<Record<string, string>>(audio?.readings_json ?? null),
      lines: lines.map((line, index) => {
        const lineNo = index + 1;
        const next = lines[index + 1];
        const item: Record<string, unknown> = {
          key: `${slot}#L${lineNo}`,
          lineNo,
          t: typeof line.t === 'number' ? line.t : null,
          nextT: typeof next?.t === 'number' ? next.t : null,
          speakerId: line.speaker_id ?? null,
          attribute: line.attribute ?? null,
          text: line.text ?? '',
        };
        if (Array.isArray(line.present) && line.present.length) item.present = line.present;
        const read = tts.get(lineNo);
        if (read) item.tts = read;
        return item;
      }),
      se: se.map((entry, index) => ({
        key: `${slot}#S${index + 1}`,
        no: index + 1,
        t: typeof entry.t === 'number' ? entry.t : null,
        sound: entry.sound ?? null,
        label: entry.label ?? null,
      })),
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/* ---------------------------------------------------------
 * 直近の枠の一覧（まだ比較していない枠を拾う）
 * ------------------------------------------------------- */

async function list(env: Env, url: URL, retentionDays: number): Promise<Response> {
  const days = clampInt(url.searchParams.get('days'), 1, MAX_DAYS, DEFAULT_DAYS);
  const limit = clampInt(url.searchParams.get('limit'), 1, MAX_LIMIT, DEFAULT_LIMIT);
  const withAudio = url.searchParams.get('withAudio') !== '0';
  const cutoff = slotFromMs(Date.now() - days * DAY_MS);

  const rows = await env.DB.prepare(
    'SELECT s.slot, s.line_count, s.duration_sec, s.updated_at, ' +
      'b.r2_mp3_key, b.status, a.sha256, a.size_bytes ' +
      'FROM slot_scripts s ' +
      'LEFT JOIN broadcast_logs b ON b.slot = s.slot ' +
      'LEFT JOIN slot_audio a ON a.slot = s.slot ' +
      'WHERE s.slot >= ? ORDER BY s.slot DESC LIMIT ?'
  )
    .bind(cutoff, limit)
    .all<ListRow>();

  const slots = [];
  for (const row of rows.results ?? []) {
    const mp3Key = row.r2_mp3_key || `audio/${row.slot}.mp3`;
    // `withAudio=0` は「mp3 の有無」で絞らないので R2 を HEAD しない。
    // 30 日 × 上限 500 件を直列に HEAD すると 30 秒を超え、日次レポート
    // （scripts/scenario_report.py・タイムアウト 60 秒）が api_timeout で落ちる
    // （2026-12-22 の Daily scenario report #17）。
    // HEAD しないぶん、mp3 の実体に依存する値は DB の記録だけを返し、
    // 確認できなかった `hasAudio` は null にする（false と区別する）。
    const head = withAudio ? await headOf(env, mp3Key) : null;
    if (withAudio && head === null) continue;
    slots.push({
      slot: row.slot,
      /** この枠の指摘は `{slot}#L{n}`（n は 1 始まり）で書く */
      lineKeyPrefix: `${row.slot}#L`,
      lineCount: Number(row.line_count) || 0,
      durationSec: Number.isFinite(row.duration_sec) ? Number(row.duration_sec) : null,
      status: row.status ?? null,
      scriptUpdatedAt: row.updated_at,
      mp3Key,
      hasAudio: withAudio ? head !== null : null,
      size: head?.size ?? row.size_bytes ?? null,
      uploadedAt: head?.uploaded ? head.uploaded.toISOString() : null,
      retentionDays,
      expiresAt: expiresAtOf(head?.uploaded ?? null, retentionDays),
      registered: row.sha256 !== null,
    });
  }

  return jsonResponse(
    {
      ok: true,
      version: 1,
      days,
      cutoff,
      limit,
      withAudio,
      count: slots.length,
      slots,
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/* ---------------------------------------------------------
 * 小物
 * ------------------------------------------------------- */

/** mp3 の実体（無ければ null）。R2 未設定・エラーも null に寄せる */
async function headOf(env: Env, key: string): Promise<R2Object | null> {
  if (!env.BUCKET) return null;
  try {
    return await env.BUCKET.head(key);
  } catch {
    return null;
  }
}

/** アップロード時刻 + 保存日数 = mp3 が消える時刻（0 日以下は消さない＝null） */
function expiresAtOf(uploaded: Date | null, days: number): string | null {
  if (!uploaded || days <= 0) return null;
  return new Date(uploaded.getTime() + days * DAY_MS).toISOString();
}

/** 台本の内容ハッシュ（同じ台本なら同じ値＝指摘の古さ判定に使う） */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

/** 環境変数の保存日数（未設定・不正は 7 日） */
function retentionDaysOf(env: Env): number {
  const raw = String(env.AUDIO_RETENTION_DAYS ?? '').trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  if (!Number.isFinite(days)) return DEFAULT_RETENTION_DAYS;
  return Math.min(Math.max(Math.round(days), 0), MAX_DAYS);
}

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

