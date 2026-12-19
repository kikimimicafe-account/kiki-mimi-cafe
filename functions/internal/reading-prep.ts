/* =========================================================
 * GET / POST /internal/reading-prep
 * ---------------------------------------------------------
 * 生成バッチ（GitHub Actions）専用。Bearer 認証必須。
 *
 * TTS の直前に「読みが辞書で固定されていない語」を Gemini へ 1 回だけ
 * 聞く先読み（`READING_PREPASS`）の記録。1 枠 1 行を D1 `reading_prepass`
 * に UPSERT する。
 *
 *   目的は「クォータの消費」と「修正の効き具合」を同じ行に残し、
 *   段階（record → apply → 辞書）を上げ下げする判断材料にすること。
 *   - 消費: calls / promptTokens / outputTokens（失敗した試行も含む）
 *   - 効き具合: candidates / sent / returned / accepted /
 *     contextDependent / rejected / applied / linesChanged
 *   - 語ごとの判定は words（[{"word","reading","reference","decision",…}]）
 *
 *   POST { slot, mode, model, candidates, occurrences, sent, returned,
 *          accepted, contextDependent, rejected, applied, linesChanged,
 *          calls, promptTokens, outputTokens, skipReason, reference, words }
 *        slot をキーに上書き（UPSERT）。同じ枠の作り直しは後勝ち。
 *   GET  ?slot= / ?from=&to=&limit=  記録を古い順に返す（日次レポート用）。
 *
 * 台詞・プロンプト本文は保存しない（語・読み・判定だけ）。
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
import type { Env } from '../_lib/types';

/** 1 枠で保存できる語の上限（候補は既定 40 語・上限を超えたら弾く） */
const MAX_WORDS = 200;
/** 件数の上限（暴走した値を書き込ませない） */
const MAX_COUNT = 100_000;
/** トークン数の上限（1 呼び出しで 100 万を超えることはない） */
const MAX_TOKENS = 10_000_000;
/** モデル名（`gemini-3.5-flash-lite` など） */
const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** スキップ理由（`no_candidates` / `quota_tight` / `failed` など） */
const REASON_RE = /^[a-z_]{1,32}$/;
/** 参照辞書の名前（`sudachi` / 空） */
const REFERENCE_RE = /^[a-z0-9_-]{1,32}$/;
/** 語の読み（カタカナ・長音・中点。空も可＝未回答や不採用） */
const KANA_RE = /^[ァ-ヶーヴ・]{0,60}$/;
/** 語（漢字＋送り仮名。空白・制御文字は不可） */
const WORD_RE = /^[^\s\u0000-\u001f\u007f]{1,60}$/;
/** 語ごとの判定。`accepted` だけが段階 1 で TTS に当ててよい */
const DECISIONS = new Set([
  'accepted',
  'context_dependent',
  'low_confidence',
  'reference_mismatch',
  'invalid',
  'missing',
]);
const MODES = new Set(['record', 'apply']);
/** GET の既定件数と上限（日次レポートは 24 時間ぶんを 1 回で読む） */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

interface PrepassWordInput {
  word?: unknown;
  reading?: unknown;
  reference?: unknown;
  decision?: unknown;
  confidence?: unknown;
  count?: unknown;
  line?: unknown;
}

interface PrepassRequest {
  slot?: unknown;
  mode?: unknown;
  model?: unknown;
  candidates?: unknown;
  occurrences?: unknown;
  sent?: unknown;
  returned?: unknown;
  accepted?: unknown;
  contextDependent?: unknown;
  rejected?: unknown;
  applied?: unknown;
  linesChanged?: unknown;
  calls?: unknown;
  promptTokens?: unknown;
  outputTokens?: unknown;
  skipReason?: unknown;
  reference?: unknown;
  words?: unknown;
}

interface PrepassRow {
  slot: string;
  mode: string;
  model: string | null;
  candidates: number;
  occurrences: number;
  sent: number;
  returned: number;
  accepted: number;
  context_dep: number;
  rejected: number;
  applied: number;
  lines_changed: number;
  calls: number;
  prompt_tokens: number;
  output_tokens: number;
  skip_reason: string | null;
  reference: string | null;
  words_json: string | null;
  created_at: string;
  updated_at: string;
}

/** 0〜max の整数へ丸める（数値でない・負値は 0） */
function clampCount(value: unknown, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.round(num));
}

/** 0〜1 の実数へ丸める（数値でない・範囲外は 0） */
function clampConfidence(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(1, Math.round(num * 1000) / 1000);
}

/** 文字列の項目を整える（空は null、形が違うと undefined＝400） */
function optionalToken(value: unknown, pattern: RegExp): string | null | undefined {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return pattern.test(trimmed) ? trimmed : undefined;
}

/** words を保存できる形へ整える（不正な要素は undefined＝400） */
function normalizeWords(value: unknown): Record<string, unknown>[] | undefined {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  if (value.length > MAX_WORDS) return undefined;
  const words: Record<string, unknown>[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const entry = raw as PrepassWordInput;
    const word = typeof entry.word === 'string' ? entry.word.trim() : '';
    if (!WORD_RE.test(word)) return undefined;
    const decision = typeof entry.decision === 'string' ? entry.decision.trim() : '';
    if (!DECISIONS.has(decision)) return undefined;
    const reading = typeof entry.reading === 'string' ? entry.reading.trim() : '';
    if (!KANA_RE.test(reading)) return undefined;
    const reference = typeof entry.reference === 'string' ? entry.reference.trim() : '';
    if (!KANA_RE.test(reference)) return undefined;
    words.push({
      word,
      reading,
      reference,
      decision,
      confidence: clampConfidence(entry.confidence),
      count: clampCount(entry.count, MAX_COUNT),
      line: clampCount(entry.line, MAX_COUNT),
    });
  }
  return words;
}

/** 1 枠ぶんの記録を上書き保存する */
async function saveRecord(env: Env, request: Request): Promise<Response> {
  const body = (await parseJsonBody<PrepassRequest>(request)) ?? {};
  const slot = typeof body.slot === 'string' ? body.slot.trim() : '';
  if (!isValidSlot(slot)) return errorResponse(400, 'invalid_slot');

  const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'record';
  if (!MODES.has(mode)) return errorResponse(400, 'invalid_mode');

  const model = optionalToken(body.model, MODEL_RE);
  if (model === undefined) return errorResponse(400, 'invalid_model');
  const skipReason = optionalToken(body.skipReason, REASON_RE);
  if (skipReason === undefined) return errorResponse(400, 'invalid_skip_reason');
  const reference = optionalToken(body.reference, REFERENCE_RE);
  if (reference === undefined) return errorResponse(400, 'invalid_reference');

  const words = normalizeWords(body.words);
  if (words === undefined) return errorResponse(400, 'invalid_words');

  const counts = {
    candidates: clampCount(body.candidates, MAX_COUNT),
    occurrences: clampCount(body.occurrences, MAX_COUNT),
    sent: clampCount(body.sent, MAX_COUNT),
    returned: clampCount(body.returned, MAX_COUNT),
    accepted: clampCount(body.accepted, MAX_COUNT),
    contextDependent: clampCount(body.contextDependent, MAX_COUNT),
    rejected: clampCount(body.rejected, MAX_COUNT),
    applied: clampCount(body.applied, MAX_COUNT),
    linesChanged: clampCount(body.linesChanged, MAX_COUNT),
    calls: clampCount(body.calls, MAX_COUNT),
    promptTokens: clampCount(body.promptTokens, MAX_TOKENS),
    outputTokens: clampCount(body.outputTokens, MAX_TOKENS),
  };

  await env.DB.prepare(
    'INSERT INTO reading_prepass ' +
      '(slot, mode, model, candidates, occurrences, sent, returned, accepted, context_dep, ' +
      'rejected, applied, lines_changed, calls, prompt_tokens, output_tokens, ' +
      'skip_reason, reference, words_json, created_at, updated_at) ' +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) " +
      'ON CONFLICT (slot) DO UPDATE SET ' +
      'mode = excluded.mode, model = excluded.model, candidates = excluded.candidates, ' +
      'occurrences = excluded.occurrences, sent = excluded.sent, returned = excluded.returned, ' +
      'accepted = excluded.accepted, context_dep = excluded.context_dep, ' +
      'rejected = excluded.rejected, applied = excluded.applied, ' +
      'lines_changed = excluded.lines_changed, calls = excluded.calls, ' +
      'prompt_tokens = excluded.prompt_tokens, output_tokens = excluded.output_tokens, ' +
      'skip_reason = excluded.skip_reason, reference = excluded.reference, ' +
      'words_json = excluded.words_json, ' +
      "updated_at = datetime('now')"
  )
    .bind(
      slot,
      mode,
      model,
      counts.candidates,
      counts.occurrences,
      counts.sent,
      counts.returned,
      counts.accepted,
      counts.contextDependent,
      counts.rejected,
      counts.applied,
      counts.linesChanged,
      counts.calls,
      counts.promptTokens,
      counts.outputTokens,
      skipReason,
      reference,
      JSON.stringify(words)
    )
    .run();

  return jsonResponse({ ok: true, slot, mode, words: words.length }, 200, {
    'cache-control': NO_STORE,
  });
}

/** D1 の行 → API の形（words_json は配列へ戻す） */
function toRecord(row: PrepassRow): Record<string, unknown> {
  let words: unknown[] = [];
  try {
    const parsed = row.words_json ? JSON.parse(row.words_json) : [];
    if (Array.isArray(parsed)) words = parsed;
  } catch {
    words = [];
  }
  return {
    slot: row.slot,
    mode: row.mode,
    model: row.model || '',
    candidates: Number(row.candidates) || 0,
    occurrences: Number(row.occurrences) || 0,
    sent: Number(row.sent) || 0,
    returned: Number(row.returned) || 0,
    accepted: Number(row.accepted) || 0,
    contextDependent: Number(row.context_dep) || 0,
    rejected: Number(row.rejected) || 0,
    applied: Number(row.applied) || 0,
    linesChanged: Number(row.lines_changed) || 0,
    calls: Number(row.calls) || 0,
    promptTokens: Number(row.prompt_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    skipReason: row.skip_reason || '',
    reference: row.reference || '',
    words,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 記録の一覧（古い順。`?slot=` なら 1 件） */
async function readRecords(env: Env, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const slot = (params.get('slot') || '').trim();
  const from = (params.get('from') || '').trim();
  const to = (params.get('to') || '').trim();
  const limitRaw = Number(params.get('limit') || '');
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(MAX_LIMIT, Math.round(limitRaw))
      : DEFAULT_LIMIT;

  if (slot && !isValidSlot(slot)) return errorResponse(400, 'invalid_slot');
  if (from && !isValidSlot(from)) return errorResponse(400, 'invalid_from');
  if (to && !isValidSlot(to)) return errorResponse(400, 'invalid_to');
  if (from && to && from > to) return errorResponse(400, 'invalid_range');

  const columns =
    'slot, mode, model, candidates, occurrences, sent, returned, accepted, context_dep, ' +
    'rejected, applied, lines_changed, calls, prompt_tokens, output_tokens, ' +
    'skip_reason, reference, words_json, created_at, updated_at';

  const where: string[] = [];
  const binds: unknown[] = [];
  if (slot) {
    where.push('slot = ?');
    binds.push(slot);
  } else {
    if (from) {
      where.push('slot >= ?');
      binds.push(from);
    }
    if (to) {
      where.push('slot <= ?');
      binds.push(to);
    }
  }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const { results } = await env.DB.prepare(
    `SELECT ${columns} FROM reading_prepass${clause} ORDER BY slot ASC LIMIT ?`
  )
    .bind(...binds, limit)
    .all<PrepassRow>();

  const rows = (results || []).map(toRecord);
  return jsonResponse({ ok: true, count: rows.length, rows }, 200, {
    'cache-control': NO_STORE,
  });
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  if (request.method === 'GET') return await readRecords(env, request);
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');
  return await saveRecord(env, request);
};
