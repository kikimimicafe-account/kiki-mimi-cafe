/* =========================================================
 * GET / POST /internal/gemini-usage
 * ---------------------------------------------------------
 * 生成バッチ（GitHub Actions）専用。Bearer 認証必須。
 *
 * Gemini の無料枠は「プロジェクト × モデル」ごとに 1 日 500 回（lite 系）。
 * 生成スクリプトは 1 実行ぶんの使用量しか数えられない（プロセスが毎回
 * 終わる）ため、**実行をまたいだ当日の合計**をここで持つ。
 *
 *   GET  ?date=YYYY-MM-DD  当日（省略時は PT = America/Los_Angeles の今日）の内訳を返す
 *   POST { date, slot, usage: { model: { calls, promptTokens, outputTokens } } }
 *        加算（UPSERT）。同じモデルへ何度でも足せる。
 *
 * Gemini の日次クォータは **PT 深夜**（PST 08:00 UTC / PDT 07:00 UTC）に
 * リセットされるため、日付キーも JST ではなく PT で数える。
 * D1 には旧 JST キーの行が残っているので、衝突を避けるため保存時だけ
 * `pt:YYYY-MM-DD` の接頭辞を付ける（API の date は `YYYY-MM-DD` のまま）。
 *
 * `scripts/generate.py` は GET で残りを見て、日次上限の
 * `GEMINI_DAY_RATIO`（既定 0.9）に達したモデルを候補から外す。
 * つまり「3.5 が 90% を超えたら 3.1 だけで回す」が自動になる。
 *
 * プロンプト本文・応答本文は保存しない（回数とトークン数だけ）。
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
import { isValidSlot, pacificDateKey } from '../_lib/time';
import type { Env } from '../_lib/types';

/** 1 回の POST で扱うモデルの上限（プール + フォールバックで足りる） */
const MAX_MODELS = 12;
/** 1 回の POST で加算できる回数の上限（暴走した値を書き込ませない） */
const MAX_CALLS = 2000;
/** トークン数の上限（1 実行で 100 万を超えることはない） */
const MAX_TOKENS = 10_000_000;
/** モデル名（`gemini-3.5-flash-lite` / `gemini-flash-lite-latest-001` など） */
const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 日付のずれを許す範囲（PT と UTC の境目・日付をまたぐ再送のため） */
const MAX_DATE_SKEW_DAYS = 2;
/**
 * D1 の `usage_date` に付ける接頭辞。
 * 旧実装は JST の `YYYY-MM-DD` を保存していたため、その行と衝突させない。
 */
const PT_USAGE_KEY_PREFIX = 'pt:';

interface UsageEntry {
  calls?: unknown;
  promptTokens?: unknown;
  outputTokens?: unknown;
}

interface UsageRequest {
  date?: unknown;
  slot?: unknown;
  usage?: unknown;
}

interface UsageRow {
  model: string;
  calls: number;
  prompt_tokens: number;
  output_tokens: number;
}

interface ModelUsage {
  calls: number;
  promptTokens: number;
  outputTokens: number;
}

function pacificToday(): string {
  return pacificDateKey(Date.now());
}

/** API の日付（PT の `YYYY-MM-DD`）→ D1 の `usage_date`（旧 JST 行と分けるキー） */
function usageStorageKey(date: string): string {
  return `${PT_USAGE_KEY_PREFIX}${date}`;
}

/** 日付キーとして妥当か（形式・実在する日付・今日から ±MAX_DATE_SKEW_DAYS 日） */
function isValidDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const target = Date.parse(`${date}T00:00:00Z`);
  const today = Date.parse(`${pacificToday()}T00:00:00Z`);
  if (!Number.isFinite(target) || !Number.isFinite(today)) return false;
  // 2026-02-31 のような「実在しない日付」を弾く（Date.parse は繰り上げる）
  if (new Date(target).toISOString().slice(0, 10) !== date) return false;
  return Math.abs(target - today) <= MAX_DATE_SKEW_DAYS * 86_400_000;
}

/** 0〜max の整数へ丸める（数値でない・負値は 0） */
function clampCount(value: unknown, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.round(num));
}

function toModels(rows: UsageRow[]): Record<string, ModelUsage> {
  const models: Record<string, ModelUsage> = {};
  for (const row of rows) {
    models[row.model] = {
      calls: Number(row.calls) || 0,
      promptTokens: Number(row.prompt_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
    };
  }
  return models;
}

/** 当日の内訳（`scripts/generate.py fetch_gemini_day_usage` が読む） */
async function readUsage(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const date = (url.searchParams.get('date') || '').trim() || pacificToday();
  if (!isValidDate(date)) return errorResponse(400, 'invalid_date');

  const { results } = await env.DB.prepare(
    'SELECT model, calls, prompt_tokens, output_tokens FROM gemini_usage_daily ' +
      'WHERE usage_date = ? ORDER BY model'
  )
    .bind(usageStorageKey(date))
    .all<UsageRow>();

  const models = toModels(results || []);
  const totalCalls = Object.values(models).reduce((sum, item) => sum + item.calls, 0);
  return jsonResponse({ ok: true, date, models, totalCalls }, 200, {
    'cache-control': NO_STORE,
  });
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  if (request.method === 'GET') return await readUsage(env, request);
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');

  const body = (await parseJsonBody<UsageRequest>(request)) ?? {};
  const date = (typeof body.date === 'string' ? body.date.trim() : '') || pacificToday();
  if (!isValidDate(date)) return errorResponse(400, 'invalid_date');

  const slot = typeof body.slot === 'string' ? body.slot.trim() : '';
  if (slot && !isValidSlot(slot)) return errorResponse(400, 'invalid_slot');

  const usage = body.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return errorResponse(400, 'invalid_usage');
  }

  const entries = Object.entries(usage as Record<string, unknown>);
  if (!entries.length) return errorResponse(400, 'empty_usage');
  if (entries.length > MAX_MODELS) return errorResponse(400, 'too_many_models');

  const added: Record<string, ModelUsage> = {};
  const statements: ReturnType<typeof env.DB.prepare>[] = [];
  for (const [rawName, rawValue] of entries) {
    const model = rawName.trim();
    if (!MODEL_RE.test(model)) return errorResponse(400, 'invalid_model');
    if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
      return errorResponse(400, 'invalid_usage');
    }
    const entry = rawValue as UsageEntry;
    const calls = clampCount(entry.calls, MAX_CALLS);
    const promptTokens = clampCount(entry.promptTokens, MAX_TOKENS);
    const outputTokens = clampCount(entry.outputTokens, MAX_TOKENS);
    if (!calls && !promptTokens && !outputTokens) continue;
    added[model] = { calls, promptTokens, outputTokens };
    statements.push(
      env.DB.prepare(
        'INSERT INTO gemini_usage_daily ' +
          '(usage_date, model, calls, prompt_tokens, output_tokens, last_slot, updated_at) ' +
          "VALUES (?, ?, ?, ?, ?, ?, datetime('now')) " +
          'ON CONFLICT (usage_date, model) DO UPDATE SET ' +
          'calls = gemini_usage_daily.calls + excluded.calls, ' +
          'prompt_tokens = gemini_usage_daily.prompt_tokens + excluded.prompt_tokens, ' +
          'output_tokens = gemini_usage_daily.output_tokens + excluded.output_tokens, ' +
          'last_slot = excluded.last_slot, ' +
          "updated_at = datetime('now')"
      ).bind(usageStorageKey(date), model, calls, promptTokens, outputTokens, slot || null)
    );
  }
  if (!statements.length) return errorResponse(400, 'empty_usage');

  await env.DB.batch(statements);
  return jsonResponse({ ok: true, date, added }, 200, { 'cache-control': NO_STORE });
};

