/* =========================================================
 * POST /internal/system-config
 * ---------------------------------------------------------
 * GitHub Actions（音声生成バッチ）専用。Bearer 認証必須。
 * system_configs の「運用キー」だけを書き換える。
 *
 * 主な用途はクォータ枯渇時の自動停止:
 *   maintenance_mode    = 'true'   公開ページを停止（/api/current が status: "maintenance"）。
 *                                  **生成は止めない**（止めている間も台本と音声を用意する）
 *   maintenance_message = '...'    プレイヤー・入店前画面に出す一文
 *   maintenance_until   = ISO8601  再開予定。過ぎれば自動で復旧する（止めっぱなし防止）
 *   generation_paused   = 'true'   台本の自動生成を止める（公開・配信はそのまま）
 *   generation_hold_until = ISO8601 クォータ枯渇の自動停止の解除予定。過ぎれば自動で生成を再開
 *   test_mode           = 'true'   テストモード。公開ページだけ入店不可にし、
 *                                  台本の生成・作り置き・配信は通常どおり続ける
 *                                  （停止の maintenance_mode とは別。停止が優先）
 *   topic_history       = JSON     直近の本題（種の id）。生成側が書き戻し、
 *                                  次の枠の `pick_for_slot()` のクールダウンに使う
 *
 * 秘匿キー（base_prompt / ng_words 等）は allowlist に無いので**書き換えできない**。
 * 値に null（または空文字）を渡すとそのキーを削除する（＝既定へ戻す）。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import {
  GENERATION_KEYS,
  MAINTENANCE_KEYS,
  readMaintenance,
  TEST_MODE_KEYS,
} from '../_lib/config';
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  NO_STORE,
  parseJsonBody,
  unauthorizedResponse,
} from '../_lib/http';
import type { Env } from '../_lib/types';

/** 書き換えを許可するキー（この一覧以外は 400 invalid_key） */
const ALLOWED_KEYS: readonly string[] = [
  ...MAINTENANCE_KEYS,
  ...GENERATION_KEYS,
  ...TEST_MODE_KEYS,
  'tts_readings',
  // 生成側（scripts/generate.py）が生成成功後に書き戻す本題の履歴。
  // 読み出し（GET）は next-slot-config が使うため、ここでも許可する。
  'topic_history',
];

/** 一度に更新できるキーの上限 */
const MAX_UPDATES = 5;

/** `tts_readings`（`{"語":"ヨミ"}`）の上限。読み辞書が壊れると配信全体に効く */
const MAX_READINGS = 500;
const MAX_READINGS_JSON_LEN = 32 * 1024;
const MAX_READING_WORD_LEN = 24;
const MAX_READING_KANA_LEN = 30;
/** カタカナ・長音・中黒のみ（`apply_readings` と同じ制約） */
const READING_KANA_RE = /^[ァ-ヶーヴ・]+$/;

/** maintenance_message の最大長（normalizeMessage の 120 文字より少し広く取る） */
const MAX_MESSAGE_LEN = 200;

/** 本題の履歴の上限（`scripts/pick_topic.py` の `HISTORY_LIMIT` = 24 件と揃える） */
const MAX_TOPIC_HISTORY = 24;
/** 履歴 JSON の最大長。24 件 × 種の文面（60 文字程度）でも余裕がある大きさ */
const MAX_TOPIC_HISTORY_JSON_LEN = 8 * 1024;
/** 種の id（`topic_seeds.json` の id。英小文字・数字・_ のみ） */
const TOPIC_ID_RE = /^[a-z0-9_]{1,40}$/;
/** 枠（2026-12-12T14:00）。`_lib/time.ts` の slot 形式と同じ */
const TOPIC_SLOT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const MAX_TOPIC_TEXT_LEN = 200;
const MAX_TOPIC_DOMAIN_LEN = 40;

/** maintenance_until の最大先取り（誤操作で数年先にしないための保険） */
const MAX_UNTIL_DAYS = 31;

const TRUE_TOKENS = ['true', '1', 'on', 'yes'];
const FALSE_TOKENS = ['false', '0', 'off', 'no'];

interface SystemConfigRequest {
  updates?: unknown;
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method === 'GET') return await read(env, request);
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = (await parseJsonBody<SystemConfigRequest>(request)) ?? {};
  const updates = body.updates;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return errorResponse(400, 'invalid_updates');
  }

  const entries = Object.entries(updates as Record<string, unknown>);
  if (!entries.length) return errorResponse(400, 'empty_updates');
  if (entries.length > MAX_UPDATES) return errorResponse(400, 'too_many_updates');

  const nowMs = Date.now();
  const statements: ReturnType<typeof env.DB.prepare>[] = [];
  const updated: string[] = [];

  for (const [key, raw] of entries) {
    if (!ALLOWED_KEYS.includes(key)) return errorResponse(400, 'invalid_key');
    const value = normalizeValue(key, raw, nowMs);
    if (value === false) return errorResponse(400, 'invalid_value');
    if (value === null) {
      statements.push(env.DB.prepare('DELETE FROM system_configs WHERE config_key = ?').bind(key));
    } else {
      statements.push(
        env.DB.prepare(
          'INSERT INTO system_configs (config_key, config_value, updated_at) ' +
            "VALUES (?, ?, datetime('now')) " +
            'ON CONFLICT(config_key) DO UPDATE SET ' +
            'config_value = excluded.config_value, updated_at = datetime(\'now\')'
        ).bind(key, value)
      );
    }
    updated.push(key);
  }

  try {
    await env.DB.batch(statements);
    const maintenance = await readMaintenance(env);
    return jsonResponse({ ok: true, updated, maintenance }, 200, { 'cache-control': NO_STORE });
  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/* ---------------------------------------------------------
 * 読み取り（GET /internal/system-config?keys=tts_readings）
 * ---------------------------------------------------------
 * `readings:fix` が「いまの D1 の読み辞書」を読んでから追記するために使う
 * （POST は値を丸ごと置き換えるので、先に現状を知る必要がある）。
 * 秘匿キーは allowlist 外なので返さない。
 * ------------------------------------------------------- */

async function read(env: Env, request: Request): Promise<Response> {
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const url = new URL(request.url);
  const requested = (url.searchParams.get('keys') || 'tts_readings')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (!requested.length) return errorResponse(400, 'invalid_keys');
  if (requested.some((key) => !ALLOWED_KEYS.includes(key))) {
    return errorResponse(400, 'invalid_key');
  }

  try {
    const placeholders = requested.map(() => '?').join(', ');
    const result = await env.DB.prepare(
      `SELECT config_key, config_value FROM system_configs WHERE config_key IN (${placeholders})`
    )
      .bind(...requested)
      .all<{ config_key: string; config_value: string }>();
    const values: Record<string, string | null> = {};
    for (const key of requested) values[key] = null;
    for (const row of result.results ?? []) values[row.config_key] = row.config_value;
    return jsonResponse({ ok: true, values }, 200, { 'cache-control': NO_STORE });
  } catch {
    return errorResponse(500, 'internal_error');
  }
}

/* ---------------------------------------------------------
 * 入力の正規化
 * ------------------------------------------------------- */
/**
 * 有効な値なら保存する文字列、削除なら null、不正なら false。
 * 制御文字は落とし、キーごとに形式を検証する。
 */
function normalizeValue(key: string, raw: unknown, nowMs: number): string | null | false {
  if (key === 'tts_readings') return normalizeReadings(raw);
  if (key === 'topic_history') return normalizeTopicHistory(raw);
  if (raw === undefined || raw === null) return null;
  const text =
    typeof raw === 'boolean'
      ? String(raw)
      : typeof raw === 'number'
        ? String(raw)
        : typeof raw === 'string'
          ? raw
          : null;
  if (text === null) return false;

  const value = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!value) return null;

  switch (key) {
    case 'maintenance_mode': {
      const flag = value.toLowerCase();
      if (TRUE_TOKENS.includes(flag)) return 'true';
      if (FALSE_TOKENS.includes(flag)) return 'false';
      return false;
    }
    // 台本の自動生成を止める（公開・配信は止めない）。maintenance_mode と同じ真偽値だけを受ける。
    case 'generation_paused': {
      const flag = value.toLowerCase();
      if (TRUE_TOKENS.includes(flag)) return 'true';
      if (FALSE_TOKENS.includes(flag)) return 'false';
      return false;
    }
    // テストモード（公開ページだけ入店不可。生成・配信は通常どおり）。真偽値だけを受ける。
    case 'test_mode': {
      const flag = value.toLowerCase();
      if (TRUE_TOKENS.includes(flag)) return 'true';
      if (FALSE_TOKENS.includes(flag)) return 'false';
      return false;
    }
    case 'maintenance_message':
      return value.slice(0, MAX_MESSAGE_LEN);
    // 再開予定（公開の解除予定 / 生成の自動停止の解除予定）は同じ形で受ける
    case 'maintenance_until':
    case 'generation_hold_until': {
      const ms = Date.parse(value);
      if (!Number.isFinite(ms)) return false;
      if (ms - nowMs > MAX_UNTIL_DAYS * 24 * 60 * 60 * 1000) return false;
      return new Date(ms).toISOString();
    }
    default:
      return false;
  }
}

/* ---------------------------------------------------------
 * 読み辞書（tts_readings）の正規化
 * ---------------------------------------------------------
 * `scripts/readings_fix.py` が承認済みの誤読修正をまとめて書く。壊れた辞書が
 * 配信全体に効いてしまうため、**語は 2 文字以上・読みはカタカナのみ**に限り、
 * 1 つでも不正な項目があれば全体を拒否する（黙って捨てない）。
 * ------------------------------------------------------- */

function normalizeReadings(raw: unknown): string | null | false {
  if (raw === undefined || raw === null || raw === '') return null;
  let data: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    try {
      data = JSON.parse(text);
    } catch {
      return false;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;

  const entries = Object.entries(data as Record<string, unknown>);
  if (!entries.length) return null;
  if (entries.length > MAX_READINGS) return false;

  const readings: Record<string, string> = {};
  for (const [key, value] of entries) {
    const word = String(key ?? '').trim();
    // 字幕側の表記を壊さないよう、1 文字の置換は受け付けない（parse_readings と同じ）
    if (word.length < 2 || word.length > MAX_READING_WORD_LEN) return false;
    const reading = toKatakana(String(value ?? '').trim());
    if (!reading || reading.length > MAX_READING_KANA_LEN) return false;
    if (!READING_KANA_RE.test(reading)) return false;
    readings[word] = reading;
  }

  const text = JSON.stringify(readings);
  if (text.length > MAX_READINGS_JSON_LEN) return false;
  return text;
}

/* ---------------------------------------------------------
 * 本題の履歴（topic_history）の正規化
 * ---------------------------------------------------------
 * `scripts/generate.py` が生成成功後に `pick_topic.append_history()` の結果を
 * そのまま送ってくる。次の枠の `pick_for_slot()` がここを読んで「同じ種を
 * 24 グループのあいだ選ばない」を判定するため、**形が崩れたまま保存すると
 * クールダウンが静かに効かなくなる**。1 件でも不正なら全体を拒否する。
 * ------------------------------------------------------- */

function normalizeTopicHistory(raw: unknown): string | null | false {
  if (raw === undefined || raw === null || raw === '') return null;
  let data: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    try {
      data = JSON.parse(text);
    } catch {
      return false;
    }
  }
  if (!Array.isArray(data)) return false;
  if (data.length > MAX_TOPIC_HISTORY) return false;

  const entries: Array<{ slot: string; id: string; text: string; domain: string }> = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const row = item as Record<string, unknown>;
    const slot = String(row.slot ?? '').trim();
    const id = String(row.id ?? '').trim();
    const text = String(row.text ?? '').trim();
    const domain = String(row.domain ?? '').trim();
    if (slot && !TOPIC_SLOT_RE.test(slot)) return false;
    if (id && !TOPIC_ID_RE.test(id)) return false;
    // id も text も無い行は履歴として意味が無い（重複判定に使えない）
    if (!id && !text) return false;
    if (text.length > MAX_TOPIC_TEXT_LEN) return false;
    if (domain.length > MAX_TOPIC_DOMAIN_LEN) return false;
    entries.push({ slot, id, text, domain });
  }
  // 空配列は「履歴なし」と同じなのでキーごと消す（既定へ戻す）
  if (!entries.length) return null;

  const json = JSON.stringify(entries);
  if (json.length > MAX_TOPIC_HISTORY_JSON_LEN) return false;
  return json;
}

/** ひらがなをカタカナへ（`scenario_quality.to_katakana` と同じ範囲） */
function toKatakana(text: string): string {
  return text.replace(/[\u3041-\u3096]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 0x60)
  );
}
