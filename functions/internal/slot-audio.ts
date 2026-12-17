/* =========================================================
 * POST /internal/slot-audio
 * ---------------------------------------------------------
 * 生成バッチ（GitHub Actions）専用。Bearer 認証必須。
 *
 * `slot_audio` に「その枠の音声の実体」と「合成時に TTS へ渡した文字」を残す。
 * 目的は**字幕と音声の整合情報**（誤読フィードバックの突き合わせ）で、
 * 外部の比較ツールは GET /internal/audit-manifest から
 *   ・字幕 text（人が読む文字）
 *   ・tts（読み辞書を当てたあとの文字＝実際に読まれた文字）
 *   ・mp3（キー・サイズ・sha256）
 * を同じ行番号で引ける。
 *
 * この API は「記録するだけ」で、台本・音声・配信状態（slot_scripts /
 * broadcast_logs）は書き換えない（責務を分けて衝突を避ける）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import {
  errorResponse,
  isSafeStorageKey,
  jsonResponse,
  methodNotAllowed,
  NO_STORE,
  parseJsonBody,
  unauthorizedResponse,
} from '../_lib/http';
import { isValidSlot } from '../_lib/time';
import { MAX_SCENARIO_DURATION_SEC } from '../_lib/playhead';
import type { Env } from '../_lib/types';

interface SlotAudioRequest {
  slot?: unknown;
  mp3Key?: unknown;
  sizeBytes?: unknown;
  sha256?: unknown;
  durationMs?: unknown;
  /** [{i, tts}] か ["…"]（i は lines_json の 1 始まりの行番号） */
  tts?: unknown;
  /** 合成時の読み辞書（word → カナ） */
  readings?: unknown;
}

interface TtsEntry {
  i: number;
  tts: string;
}

const MAX_LINES = 2000;
const MAX_TTS_LEN = 400;
/** 1 時間 64kbps モノラル ≒ 29MB。余裕を見て 200MB を上限にする */
const MAX_MP3_BYTES = 200 * 1024 * 1024;
const MAX_READING_ENTRIES = 4000;
const MAX_READING_LEN = 60;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SLOT_MS = MAX_SCENARIO_DURATION_SEC * 1000;

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = (await parseJsonBody<SlotAudioRequest>(request)) ?? {};
  if (!isValidSlot(body.slot)) return errorResponse(400, 'invalid_slot');
  const slot = body.slot;

  const mp3Key = normalizeKey(body.mp3Key);
  if (!mp3Key) return errorResponse(400, 'invalid_mp3_key');

  const tts = normalizeTts(body.tts);
  if (!tts) return errorResponse(400, 'invalid_tts');

  const readings = normalizeReadings(body.readings);
  if (readings === false) return errorResponse(400, 'invalid_readings');

  const sizeBytes = toInt(body.sizeBytes, 1, MAX_MP3_BYTES);
  const durationMs = toInt(body.durationMs, 1, SLOT_MS + 10 * 60 * 1000);
  const sha256 = normalizeSha256(body.sha256);

  try {
    // 台本が無い枠に音声だけ記録すると、突き合わせ先（行番号）が無くなる。
    const script = await env.DB.prepare('SELECT 1 AS ok FROM slot_scripts WHERE slot = ?')
      .bind(slot)
      .first<{ ok: number }>();
    if (!script) {
      return jsonResponse({ ok: false, slot, error: 'unknown_slot' }, 404, {
        'cache-control': NO_STORE,
      });
    }

    await env.DB.prepare(
      'INSERT INTO slot_audio ' +
        '(slot, mp3_key, size_bytes, sha256, duration_ms, line_count, tts_json, readings_json, ' +
        'created_at, updated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) " +
        'ON CONFLICT(slot) DO UPDATE SET ' +
        'mp3_key = excluded.mp3_key, ' +
        'size_bytes = COALESCE(excluded.size_bytes, slot_audio.size_bytes), ' +
        'sha256 = COALESCE(excluded.sha256, slot_audio.sha256), ' +
        'duration_ms = COALESCE(excluded.duration_ms, slot_audio.duration_ms), ' +
        'line_count = CASE WHEN excluded.line_count > 0 THEN excluded.line_count ' +
        'ELSE slot_audio.line_count END, ' +
        "tts_json = CASE WHEN excluded.tts_json <> '[]' THEN excluded.tts_json " +
        'ELSE slot_audio.tts_json END, ' +
        'readings_json = COALESCE(excluded.readings_json, slot_audio.readings_json), ' +
        "updated_at = datetime('now')"
    )
      .bind(
        slot,
        mp3Key,
        sizeBytes,
        sha256,
        durationMs,
        tts.length,
        JSON.stringify(tts),
        readings === null ? null : JSON.stringify(readings)
      )
      .run();

    return jsonResponse(
      {
        ok: true,
        slot,
        mp3Key,
        lineCount: tts.length,
        readings: readings === null ? 0 : Object.keys(readings).length,
        hasAudioMeta: Boolean(sizeBytes || sha256 || durationMs),
      },
      200,
      { 'cache-control': NO_STORE }
    );
  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/* ---------------------------------------------------------
 * 入力の正規化
 * ------------------------------------------------------- */

/** audio/ か sponsors/ の安全なキーだけ受け付ける（mp3 以外は記録しない） */
function normalizeKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!isSafeStorageKey(key)) return null;
  if (!/^(audio|sponsors)\/.+\.mp3$/.test(key)) return null;
  return key;
}

function normalizeSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hash = value.trim().toLowerCase();
  return SHA256_PATTERN.test(hash) ? hash : null;
}

/**
 * `[{i, tts}]` / `["…"]` を `[{i, tts}]` に揃える。
 * 行番号は lines_json の並び（1 始まり）。文字列だけの配列は「全行ぶん」とみなす。
 * 不正な要素は捨て、形が壊れていれば null（呼び出し側が 400 にする）。
 */
function normalizeTts(value: unknown): TtsEntry[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_LINES) return null;

  const entries: TtsEntry[] = [];
  const seen = new Set<number>();
  value.forEach((item, index) => {
    const obj =
      typeof item === 'object' && item !== null
        ? (item as { i?: unknown; tts?: unknown })
        : null;
    const rawIndex = obj ? (obj.i ?? index + 1) : index + 1;
    const rawText = obj ? obj.tts : item;
    const lineNo = Number(rawIndex);
    if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > MAX_LINES) return;
    if (seen.has(lineNo)) return;
    const text = typeof rawText === 'string' ? rawText.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > MAX_TTS_LEN) return;
    seen.add(lineNo);
    entries.push({ i: lineNo, tts: text });
  });

  entries.sort((a, b) => a.i - b.i);
  return entries;
}

/** 読み辞書（word → カナ）。文字列以外・長すぎる語は捨てる。不正な形なら false */
function normalizeReadings(value: unknown): Record<string, string> | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const readings: Record<string, string> = {};
  for (const [word, reading] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(readings).length >= MAX_READING_ENTRIES) break;
    if (typeof reading !== 'string') continue;
    const key = word.trim();
    const kana = reading.trim();
    if (!key || key.length > MAX_READING_LEN || !kana || kana.length > MAX_READING_LEN) continue;
    readings[key] = kana;
  }
  return readings;
}

function toInt(value: unknown, min: number, max: number): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(Math.max(Math.round(num), min), max);
}

