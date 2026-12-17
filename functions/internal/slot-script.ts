/* =========================================================
 * POST /internal/slot-script
 * ---------------------------------------------------------
 * 生成バッチ（GitHub Actions）専用。Bearer 認証必須。
 *
 * R2 の音声（audio/{slot}.mp3）は容量対策で 1 日ほどで自動削除する。
 * 台本そのものは D1 `slot_scripts`（＋R2 `logs/` のテキスト）に残るため、
 * この API から台本と声の割当を読み直せば **Gemini を使わずに音声だけ
 * 作り直せる**（`python scripts/generate.py --rebuild 2026-12-06T18:00`）。
 *
 * 返すのは台本本文と VOICEVOX の話者パラメータのみ。
 * 人格プロンプト・NG ワードなどの秘匿設定は返さない。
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
import { isValidSlot } from '../_lib/time';
import { FALLBACK_DURATION_SEC } from '../_lib/playhead';
import type { Env } from '../_lib/types';

interface SlotScriptRequest {
  slot?: unknown;
}

interface SlotScriptRow {
  slot: string;
  cast_ids: string;
  attributes_json: string;
  lines_json: string;
  se_json: string;
  meta_json: string;
  duration_sec: number | null;
  source: string;
}

interface VoiceRow {
  id: string;
  voicevox_speaker_id: number;
  voicevox_style_id: number | null;
  speed_scale: number;
  intonation_scale: number;
  volume_scale: number;
}

const MAX_CAST = 8;

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = (await parseJsonBody<SlotScriptRequest>(request)) ?? {};
  if (!isValidSlot(body.slot)) return errorResponse(400, 'invalid_slot');
  const slot = body.slot;

  try {
    const row = await env.DB.prepare(
      'SELECT slot, cast_ids, attributes_json, lines_json, se_json, meta_json, duration_sec, source ' +
        'FROM slot_scripts WHERE slot = ?'
    )
      .bind(slot)
      .first<SlotScriptRow>();

    if (!row) {
      return jsonResponse({ ok: false, slot, error: 'not_found' }, 404, { 'cache-control': NO_STORE });
    }

    const castIds = parseIdList(row.cast_ids).slice(0, MAX_CAST);
    const voices = await loadVoices(env, castIds);
    const meta = parseJson<Record<string, unknown>>(row.meta_json) ?? {};
    // 読みの上書き（D1 tts_readings）。--rebuild でも元の音声と同じ読みにする。
    const readingsRow = await env.DB.prepare(
      "SELECT config_value FROM system_configs WHERE config_key = 'tts_readings'"
    ).first<{ config_value: string }>();
    const readings = parseJson<Record<string, string>>(readingsRow?.config_value ?? null);

    return jsonResponse(
      {
        ok: true,
        slot: row.slot,
        source: row.source,
        durationSec: Number.isFinite(row.duration_sec) ? row.duration_sec : FALLBACK_DURATION_SEC,
        castIds,
        attributes: parseJson<Record<string, string>>(row.attributes_json) ?? {},
        lines: parseJson<unknown[]>(row.lines_json) ?? [],
        se: parseJson<unknown[]>(row.se_json) ?? [],
        // 正規化済み meta（そのまま台本として再利用できる）
        meta,
        // speaker_id → VOICEVOX パラメータ（再合成用）
        voices,
        // TTS の読みの上書き（未設定なら null）
        readings,
      },
      200,
      { 'cache-control': NO_STORE }
    );
  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/* ---------------------------------------------------------
 * 内部処理
 * ------------------------------------------------------- */

/** characters から再合成に必要な話者パラメータだけを引く */
async function loadVoices(env: Env, castIds: string[]): Promise<Record<string, unknown>> {
  const voices: Record<string, unknown> = {};
  if (!castIds.length) return voices;

  const placeholders = castIds.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    'SELECT id, voicevox_speaker_id, voicevox_style_id, speed_scale, intonation_scale, volume_scale ' +
      `FROM characters WHERE id IN (${placeholders})`
  )
    .bind(...castIds)
    .all<VoiceRow>();

  for (const row of rows.results ?? []) {
    voices[row.id] = {
      speakerId: row.voicevox_speaker_id,
      styleId: row.voicevox_style_id,
      speedScale: row.speed_scale,
      intonationScale: row.intonation_scale,
      volumeScale: row.volume_scale,
    };
  }
  return voices;
}

function parseIdList(raw: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(raw);
  return Array.isArray(parsed)
    ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
