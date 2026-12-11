/* =========================================================
 * /internal/reading-issues
 * ---------------------------------------------------------
 * 誤読データベース。**検出は外部の比較プロジェクト**（mp3 の文字起こし ×
 * 字幕）が行い、ここへ指摘を書き込む。本体は検出をせず、受け取った指摘を
 * 人が承認して辞書（`DEFAULT_READINGS` と D1 `tts_readings`）へ反映する
 * （`scripts/readings_fix.py` = `npm run readings:fix`）。
 *
 *   POST { op: "report",  issues: [...] } … 外部の指摘を検証して UPSERT（既定）
 *   POST { op: "report", dryRun: true, issues: [...] } … 検証だけ（書き込みなし）
 *   POST { op: "review",  updates: [...] } … 人が承認 / 却下 / 差し戻し
 *   POST { op: "applied", ids: [...] }     … 辞書へ反映済みにする
 *   GET  ?status=open&slot=&limit=         … レビュー用の一覧
 *   GET  ?summary=1                        … 状態ごとの件数
 *
 * 行の同一性は `{slot}#L{n}`（1 始まり）。`scriptHash`（指摘した時点の
 * `slot_scripts.lines_json` のハッシュ）と現在のハッシュが食い違う指摘は
 * `stale` で入れる＝台本を作り直した古い指摘で辞書を汚さない。
 *
 * **受け取る側でも意味を検証する**（`functions/_lib/reading-rules.ts`）。
 * 辞書のキーとして成立しない指摘（字幕に無い語・カナのみ・1 文字・
 * `expected` が無い / 語と同じ・`heard` が語と同じ・再現せず `confidence`
 * も低い）は**保存せず** `rejected[]` で理由を返す。行番号が台本の範囲外
 * （`line_out_of_range`）も落とす。`dryRun` は同じ検証だけを行う。
 *
 * この API は `reading_issues` だけを読み書きする（台本・音声・配信状態には
 * 触れない）。Bearer 認証必須。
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
import {
  MIN_CONFIDENCE,
  REASON_LINE_OUT_OF_RANGE,
  reviewIssue,
  wordInText,
} from '../_lib/reading-rules';

interface ReadingIssuesRequest {
  op?: unknown;
  issues?: unknown;
  updates?: unknown;
  ids?: unknown;
  dryRun?: unknown;
}

interface IssueInput {
  slot: string;
  lineKey: string;
  /** `lineKey` から取った行番号（1 始まり） */
  lineNo: number;
  kind: string;
  word: string;
  expected: string | null;
  heard: string | null;
  confidence: number | null;
  scriptHash: string | null;
  note: string | null;
  evidence: string | null;
}

/** 受け付けなかった指摘（`index` はリクエストの `issues` の位置・0 始まり） */
interface RejectedIssue {
  index: number;
  slot: string;
  lineKey: string;
  word: string;
  reason: string;
  detail: string;
}

interface IssueRow {
  id: number;
  slot: string;
  line_key: string;
  line_no: number;
  script_hash: string | null;
  kind: string;
  word: string;
  expected: string | null;
  heard: string | null;
  confidence: number | null;
  source: string;
  status: string;
  note: string | null;
  evidence_json: string | null;
  created_at: string;
  updated_at: string;
}

/** 1 リクエストで受け付ける指摘の数（ASR の 1 枠ぶんをまとめて送れる程度） */
const MAX_ISSUES = 200;
const MAX_WORD_LEN = 60;
const MAX_KANA_LEN = 60;
const MAX_NOTE_LEN = 500;
const MAX_EVIDENCE_LEN = 4000;
const ALLOWED_KINDS = ['misread', 'skip', 'extra', 'noise'];
const REVIEW_STATUSES = ['open', 'approved', 'rejected', 'stale'];
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;
const LINE_KEY_RE = /^(.+)#L([1-9][0-9]{0,4})$/;
const KANA_RE = /^[ァ-ヶーヴ・\s]+$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  try {
    if (request.method === 'GET') return await read(request, env);

    const body = (await parseJsonBody<ReadingIssuesRequest>(request)) ?? {};
    const op = typeof body.op === 'string' ? body.op : 'report';
    if (op === 'report') return await report(env, body.issues, body.dryRun === true);
    if (op === 'review') return await review(env, body.updates);
    if (op === 'applied') return await markApplied(env, body.ids);
    return errorResponse(400, 'invalid_op');
  } catch {
    return errorResponse(500, 'internal_error');
  }
};


/* ---------------------------------------------------------
 * 外部の指摘（UPSERT）
 * ------------------------------------------------------- */

async function report(env: Env, raw: unknown, dryRun: boolean): Promise<Response> {
  if (!Array.isArray(raw) || !raw.length) return errorResponse(400, 'invalid_issues');
  if (raw.length > MAX_ISSUES) return errorResponse(400, 'too_many_issues');

  const issues: IssueInput[] = [];
  for (const item of raw) {
    const parsed = normalizeIssue(item);
    if (!parsed) return errorResponse(400, 'invalid_issue');
    issues.push(parsed);
  }

  const slots = [...new Set(issues.map((issue) => issue.slot))];
  const hashes = new Map<string, string | null>();
  const lines = new Map<string, string[]>();
  for (const slot of slots) {
    const row = await env.DB.prepare('SELECT lines_json FROM slot_scripts WHERE slot = ?')
      .bind(slot)
      .first<{ lines_json: string }>();
    if (!row) return errorResponse(404, 'slot_not_found');
    hashes.set(slot, await sha256Hex(row.lines_json));
    lines.set(slot, lineTextsOf(row.lines_json));
  }

  // 辞書のキーとして成立しない指摘は保存しない（理由つきで返す）
  const accepted: IssueInput[] = [];
  const rejected: RejectedIssue[] = [];
  issues.forEach((issue, index) => {
    const texts = lines.get(issue.slot) ?? [];
    if (issue.lineNo < 1 || issue.lineNo > texts.length) {
      rejected.push({
        index,
        slot: issue.slot,
        lineKey: issue.lineKey,
        word: issue.word,
        reason: REASON_LINE_OUT_OF_RANGE,
        detail: `行番号が台本の範囲外（1〜${texts.length}）`,
      });
      return;
    }
    const review = reviewIssue(
      {
        word: issue.word,
        expected: issue.expected,
        heard: issue.heard,
        kind: issue.kind,
        lineText: texts[issue.lineNo - 1] ?? '',
        confidence: issue.confidence,
      },
      { reproduced: reproducedIn(texts, issue.word), minConfidence: MIN_CONFIDENCE }
    );
    if (!review.ok) {
      rejected.push({
        index,
        slot: issue.slot,
        lineKey: issue.lineKey,
        word: issue.word,
        reason: review.reason,
        detail: review.detail,
      });
      return;
    }
    accepted.push(issue);
  });

  if (dryRun) {
    return jsonResponse(
      {
        ok: true,
        dryRun: true,
        total: issues.length,
        received: accepted.length,
        stale: 0,
        rejected,
        scriptHashes: Object.fromEntries(hashes),
      },
      200,
      { 'cache-control': NO_STORE }
    );
  }

  const statements: ReturnType<typeof env.DB.prepare>[] = [];
  let stale = 0;
  for (const issue of accepted) {
    const current = hashes.get(issue.slot) ?? null;
    const isStale = Boolean(issue.scriptHash && current && issue.scriptHash !== current);
    if (isStale) stale += 1;
    statements.push(
      env.DB.prepare(
        'INSERT INTO reading_issues (slot, line_key, line_no, script_hash, kind, word, expected, ' +
          'heard, confidence, source, status, note, evidence_json) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(slot, line_key, kind, word) DO UPDATE SET ' +
          'expected = COALESCE(excluded.expected, reading_issues.expected), ' +
          'heard = COALESCE(excluded.heard, reading_issues.heard), ' +
          'confidence = COALESCE(excluded.confidence, reading_issues.confidence), ' +
          'evidence_json = COALESCE(excluded.evidence_json, reading_issues.evidence_json), ' +
          'script_hash = excluded.script_hash, ' +
          // 承認・却下・反映は人がした判断なので、外からの再送で戻さない。
          "status = CASE WHEN reading_issues.status IN ('approved', 'rejected', 'applied') " +
          'THEN reading_issues.status ELSE excluded.status END, ' +
          "updated_at = datetime('now')"
      ).bind(
        issue.slot,
        issue.lineKey,
        issue.lineNo,
        issue.scriptHash ?? current,
        issue.kind,
        issue.word,
        issue.expected,
        issue.heard,
        issue.confidence,
        'external',
        isStale ? 'stale' : 'open',
        issue.note,
        issue.evidence
      )
    );
  }

  if (statements.length) await env.DB.batch(statements);
  return jsonResponse(
    {
      ok: true,
      total: issues.length,
      received: accepted.length,
      stale,
      rejected,
      scriptHashes: Object.fromEntries(hashes),
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/** 台本の行本文（`lines[].text`）。読めない台本は空配列（＝全件 `line_out_of_range`） */
function lineTextsOf(linesJson: string): string[] {
  const lines = parseJson<Array<{ text?: unknown }>>(linesJson);
  if (!Array.isArray(lines)) return [];
  return lines.map((line) => (typeof line?.text === 'string' ? line.text : ''));
}

/** 同じ語が同じ枠の複数行に出ているか（規則 7 の「再現した」） */
function reproducedIn(texts: string[], word: string): boolean {
  let hits = 0;
  for (const text of texts) {
    if (wordInText(word, text)) hits += 1;
    if (hits > 1) return true;
  }
  return false;
}


/* ---------------------------------------------------------
 * 人の判断（承認 / 却下 / 差し戻し）と、反映済みの記録
 * ------------------------------------------------------- */

async function review(env: Env, raw: unknown): Promise<Response> {
  if (!Array.isArray(raw) || !raw.length) return errorResponse(400, 'invalid_updates');
  if (raw.length > MAX_ISSUES) return errorResponse(400, 'too_many_updates');

  const statements: ReturnType<typeof env.DB.prepare>[] = [];
  const ids: number[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return errorResponse(400, 'invalid_update');
    const entry = item as { id?: unknown; status?: unknown; note?: unknown };
    const id = toId(entry.id);
    const status = typeof entry.status === 'string' ? entry.status.trim() : '';
    if (id === null) return errorResponse(400, 'invalid_id');
    if (!REVIEW_STATUSES.includes(status)) return errorResponse(400, 'invalid_status');
    const note = optionalText(entry.note, MAX_NOTE_LEN);
    if (note === false) return errorResponse(400, 'invalid_note');
    ids.push(id);
    statements.push(
      env.DB.prepare(
        "UPDATE reading_issues SET status = ?, note = COALESCE(?, note), updated_at = datetime('now') " +
          "WHERE id = ? AND status != 'applied'"
      ).bind(status, note, id)
    );
  }

  await env.DB.batch(statements);
  const rows = await selectByIds(env, ids);
  const updated = rows.map((row) => ({ id: row.id, status: row.status }));
  return jsonResponse({ ok: true, updated }, 200, { 'cache-control': NO_STORE });
}

async function markApplied(env: Env, raw: unknown): Promise<Response> {
  if (!Array.isArray(raw) || !raw.length) return errorResponse(400, 'invalid_ids');
  if (raw.length > MAX_ISSUES) return errorResponse(400, 'too_many_ids');

  const ids: number[] = [];
  for (const item of raw) {
    const id = toId(item);
    if (id === null) return errorResponse(400, 'invalid_id');
    ids.push(id);
  }

  await env.DB.batch(
    ids.map((id) =>
      env.DB.prepare(
        "UPDATE reading_issues SET status = 'applied', updated_at = datetime('now') " +
          "WHERE id = ? AND status = 'approved'"
      ).bind(id)
    )
  );
  const rows = await selectByIds(env, ids);
  const applied = rows.filter((row) => row.status === 'applied').map((row) => row.id);
  return jsonResponse(
    { ok: true, applied, skipped: ids.filter((id) => !applied.includes(id)) },
    200,
    { 'cache-control': NO_STORE }
  );
}

async function selectByIds(env: Env, ids: number[]): Promise<IssueRow[]> {
  const placeholders = ids.map(() => '?').join(', ');
  const result = await env.DB.prepare(
    `${ISSUE_COLUMNS} FROM reading_issues WHERE id IN (${placeholders})`
  )
    .bind(...ids)
    .all<IssueRow>();
  return result.results ?? [];
}


/* ---------------------------------------------------------
 * 読み取り（レビュー用の一覧・集計）
 * ------------------------------------------------------- */

async function read(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get('summary')) return summary(env);

  const slot = url.searchParams.get('slot') || null;
  if (slot && !isValidSlot(slot)) return errorResponse(400, 'invalid_slot');

  const statusParam = (url.searchParams.get('status') || '').trim();
  const statuses = statusParam
    ? statusParam
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    : [];
  const allowed = ['open', 'approved', 'rejected', 'applied', 'stale'];
  if (statuses.some((value) => !allowed.includes(value))) {
    return errorResponse(400, 'invalid_status');
  }

  const limit = toLimit(url.searchParams.get('limit'));
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (slot) {
    conditions.push('slot = ?');
    binds.push(slot);
  }
  if (statuses.length) {
    conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    binds.push(...statuses);
  }
  const clause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await env.DB.prepare(
    `${ISSUE_COLUMNS} FROM reading_issues ${clause} ORDER BY updated_at DESC, id DESC LIMIT ?`
  )
    .bind(...binds, limit)
    .all<IssueRow>();

  const issues = (result.results ?? []).map(toJson);
  const payload: Record<string, unknown> = { ok: true, count: issues.length, issues };
  if (slot) {
    const row = await env.DB.prepare('SELECT lines_json FROM slot_scripts WHERE slot = ?')
      .bind(slot)
      .first<{ lines_json: string }>();
    // 一覧を取った時点の台本ハッシュ（これと scriptHash が違う指摘は当てない）
    payload.scriptHash = row ? await sha256Hex(row.lines_json) : null;
  }
  return jsonResponse(payload, 200, { 'cache-control': NO_STORE });
}

async function summary(env: Env): Promise<Response> {
  const result = await env.DB.prepare(
    'SELECT status, COUNT(*) AS count FROM reading_issues GROUP BY status'
  ).all<{ status: string; count: number }>();
  const counts: Record<string, number> = {};
  let total = 0;
  for (const row of result.results ?? []) {
    counts[row.status] = Number(row.count) || 0;
    total += Number(row.count) || 0;
  }
  return jsonResponse({ ok: true, total, counts }, 200, { 'cache-control': NO_STORE });
}


/* ---------------------------------------------------------
 * 入力の正規化と出力の形
 * ------------------------------------------------------- */

/** 一覧・単体取得で共通の列（形をそろえる） */
const ISSUE_COLUMNS =
  'SELECT id, slot, line_key, line_no, script_hash, kind, word, expected, heard, confidence, ' +
  'source, status, note, evidence_json, created_at, updated_at';

function normalizeIssue(raw: unknown): IssueInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (!isValidSlot(item.slot)) return null;
  const slot = item.slot;

  const lineKey = typeof item.lineKey === 'string' ? item.lineKey.trim() : '';
  const matched = LINE_KEY_RE.exec(lineKey);
  if (!matched || matched[1] !== slot) return null;

  const kind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : 'misread';
  if (!ALLOWED_KINDS.includes(kind)) return null;

  const word = cleanText(item.word, MAX_WORD_LEN);
  if (!word) return null;

  const expected = optionalKana(item.expected);
  if (expected === false) return null;
  const heard = optionalText(item.heard, MAX_KANA_LEN * 2);
  if (heard === false) return null;
  const scriptHash = optionalHash(item.scriptHash);
  if (scriptHash === false) return null;
  const note = optionalText(item.note, MAX_NOTE_LEN);
  if (note === false) return null;
  const evidence = optionalEvidence(item.evidence);
  if (evidence === false) return null;

  return {
    slot,
    lineKey,
    lineNo: Number(matched[2]),
    kind,
    word,
    expected,
    heard,
    confidence: toConfidence(item.confidence),
    scriptHash,
    note,
    evidence,
  };
}

/** 制御文字を落として前後の空白を除く。空・長すぎる値は null。 */
function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!text || text.length > max) return null;
  return text;
}

/** 任意の文字列。未指定は null、形式が不正なら false（呼び出し側で 400）。 */
function optionalText(value: unknown, max: number): string | null | false {
  if (value === undefined || value === null || value === '') return null;
  const text = cleanText(value, max);
  return text === null ? false : text;
}

/** 正しい読み（カナ）。カタカナ・長音・中黒・空白だけを受ける。 */
function optionalKana(value: unknown): string | null | false {
  const text = optionalText(value, MAX_KANA_LEN);
  if (text === null || text === false) return text;
  if (!KANA_RE.test(text)) return false;
  return text;
}

function optionalHash(value: unknown): string | null | false {
  const text = optionalText(value, 80);
  if (text === null || text === false) return text;
  if (!HASH_RE.test(text)) return false;
  return text;
}

function optionalEvidence(value: unknown): string | null | false {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'object') return false;
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return false;
  }
  if (!text || text.length > MAX_EVIDENCE_LEN) return false;
  return text;
}

function toConfidence(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  if (num < 0 || num > 1) return null;
  return Math.round(num * 1000) / 1000;
}

function toId(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function toLimit(value: string | null): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return LIST_DEFAULT_LIMIT;
  return Math.min(LIST_MAX_LIMIT, Math.floor(num));
}

function toJson(row: IssueRow): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: row.id,
    slot: row.slot,
    lineKey: row.line_key,
    lineNo: row.line_no,
    scriptHash: row.script_hash,
    kind: row.kind,
    word: row.word,
    expected: row.expected,
    heard: row.heard,
    confidence: row.confidence,
    source: row.source,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.evidence_json) {
    try {
      payload.evidence = JSON.parse(row.evidence_json);
    } catch {
      payload.evidence = row.evidence_json;
    }
  }
  return payload;
}

/** 台本の内容ハッシュ（audit-manifest と同じ `sha256:…` の形） */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

/** D1 の TEXT 列（JSON）を読む。壊れていれば null（例外にしない） */
function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}




