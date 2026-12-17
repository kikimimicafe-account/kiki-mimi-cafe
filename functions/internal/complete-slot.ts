/* =========================================================
 * POST /internal/complete-slot
 * ---------------------------------------------------------
 * GitHub Actions（音声生成バッチ）専用。Bearer 認証必須。
 * 生成完了・失敗を broadcast_logs に記録する（冪等）。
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
import { MAX_SCENARIO_DURATION_SEC, MIN_SCENARIO_DURATION_SEC } from '../_lib/playhead';
import { isValidSlot } from '../_lib/time';
import type { Env } from '../_lib/types';

interface CompleteSlotRequest {
  slot?: string;
  status?: string;
  mp3Key?: string;
  metaKey?: string;
  logKey?: string;
  castIds?: unknown;
  isSponsor?: unknown;
  durationSec?: unknown;
  errorCode?: unknown;
  /** 失敗の理由（どの検査で落ちたか）。台本本文は含めない。最大 300 文字 */
  errorDetail?: unknown;
}

const CAST_ID_PATTERN = /^[a-z0-9_]{1,40}$/;

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = (await parseJsonBody<CompleteSlotRequest>(request)) ?? {};

  if (!isValidSlot(body.slot)) return errorResponse(400, 'invalid_slot');
  const status = body.status === 'done' || body.status === 'failed' ? body.status : null;
  if (!status) return errorResponse(400, 'invalid_status');

  const mp3Key = normalizeKey(body.mp3Key);
  const metaKey = normalizeKey(body.metaKey);
  const logKey = normalizeKey(body.logKey);
  if (mp3Key === false || metaKey === false || logKey === false) {
    return errorResponse(400, 'invalid_key');
  }
  if (status === 'done' && !mp3Key) return errorResponse(400, 'missing_mp3_key');

  const castIds = normalizeCastIds(body.castIds);
  const isSponsor = body.isSponsor === true ? 1 : 0;


  // 尺はシナリオ次第（完全キュー型）。30 分に丸めない。下限 60 秒・上限は安全装置の
  // MAX_SCENARIO_DURATION_SEC（3 時間。TTS と R2 を守る）。
  const durationSec = toBoundedInt(
    body.durationSec,
    MIN_SCENARIO_DURATION_SEC,
    MAX_SCENARIO_DURATION_SEC
  );
  const errorCode = normalizeErrorCode(body.errorCode);
  // 失敗の理由（quality_blocked のときの検査名など）。本文は生成側で入れないが、
  // 念のため 1 行に潰して長さを切る（通知・D1・管理画面の表示を壊さない）。
  const errorDetail = normalizeErrorDetail(body.errorDetail);

  try {
    await env.DB.prepare(
      'INSERT INTO broadcast_logs ' +
        '(slot, cast_ids, r2_mp3_key, r2_meta_key, r2_log_key, is_sponsor, status, duration_sec, error_code, error_detail, completed_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')) " +
        'ON CONFLICT(slot) DO UPDATE SET ' +
        'cast_ids = CASE WHEN excluded.cast_ids <> \'[]\' THEN excluded.cast_ids ELSE broadcast_logs.cast_ids END, ' +
        'is_sponsor = CASE WHEN excluded.is_sponsor = 1 THEN 1 ELSE broadcast_logs.is_sponsor END, ' +
        'status = excluded.status, ' +
        'r2_mp3_key = COALESCE(excluded.r2_mp3_key, broadcast_logs.r2_mp3_key), ' +
        'r2_meta_key = COALESCE(excluded.r2_meta_key, broadcast_logs.r2_meta_key), ' +
        'r2_log_key = COALESCE(excluded.r2_log_key, broadcast_logs.r2_log_key), ' +
        'duration_sec = COALESCE(excluded.duration_sec, broadcast_logs.duration_sec), ' +
        'error_code = excluded.error_code, ' +
        'error_detail = excluded.error_detail, ' +
        "completed_at = datetime('now')"
    )
      .bind(
        body.slot,
        JSON.stringify(castIds),
        mp3Key || null,
        metaKey || null,
        logKey || null,
        isSponsor,
        status,
        durationSec,
        errorCode,
        errorDetail
      )
      .run();

    // 失敗の理由は履歴にも 1 行残す（同じ枠をあとで作り直して done になると
    // broadcast_logs の error_code / error_detail は上書きされて消えるため）。
    if (status === 'failed') {
      await recordFailure(env, body.slot, errorCode, errorDetail);
    }

    return jsonResponse(
      { ok: true, slot: body.slot, status },
      200,
      { 'cache-control': NO_STORE }
    );
  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/** 失敗の履歴を残す日数（これより古い行は追記時に掃除する） */
const FAILURE_HISTORY_KEEP_DAYS = 90;

/**
 * 失敗の履歴（generation_failures）へ 1 行足す。
 * テーブルがまだ無い古い DB でも complete-slot（failed の確定）は成功させる
 * （履歴は「あとで見返す」ためのもので、記録の成否で生成の後始末を止めない）。
 */
async function recordFailure(
  env: Env,
  slot: string,
  errorCode: string | null,
  errorDetail: string | null
): Promise<void> {
  try {
    const row = await env.DB.prepare('SELECT attempts FROM broadcast_logs WHERE slot = ?')
      .bind(slot)
      .first<{ attempts?: number | null }>();
    const attempts = Number.isFinite(Number(row?.attempts)) ? Number(row?.attempts) : null;
    await env.DB.prepare(
      'INSERT INTO generation_failures (slot, error_code, error_detail, attempts) VALUES (?, ?, ?, ?)'
    )
      .bind(slot, errorCode, errorDetail, attempts)
      .run();
    await env.DB.prepare(
      "DELETE FROM generation_failures WHERE created_at < datetime('now', ?)"
    )
      .bind(`-${FAILURE_HISTORY_KEEP_DAYS} days`)
      .run();
  } catch {
    // 履歴が残せなくても failed の確定（broadcast_logs）は済んでいる
  }
}

/* ---------------------------------------------------------
 * 入力の正規化
 * ------------------------------------------------------- */

/** 有効なキーなら文字列、未指定なら null、不正なら false */
function normalizeKey(value: unknown): string | null | false {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return false;
  return isSafeStorageKey(value) ? value : false;
}

function normalizeCastIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .filter((id): id is string => typeof id === 'string' && CAST_ID_PATTERN.test(id))
    .slice(0, 8);
  return Array.from(new Set(ids));
}

function toBoundedInt(value: unknown, min: number, max: number): number | null {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(Math.max(Math.round(num), min), max);
}

function normalizeErrorCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 64);
  return /^[a-z0-9_.-]*$/i.test(trimmed) && trimmed ? trimmed : null;
}

/**
 * 失敗の理由（1 行・最大 300 文字）。
 * 改行を潰して 1 行にするのは、Discord 通知・管理画面の表・D1 のどれでも
 * 途中で切れずに読めるようにするため（本文は生成側が入れない）。
 */
function normalizeErrorDetail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 300);
  return text || null;
}
