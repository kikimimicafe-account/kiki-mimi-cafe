#!/usr/bin/env node
/* =========================================================
 * 読みの先読み（reading prepass）API のセルフテスト（check_reading_prep.mjs）
 * ---------------------------------------------------------
 * `GET/POST /internal/reading-prep` は「TTS の直前に Gemini へ聞いた読み」の
 * 記録をためる台帳で、**クォータ消費（calls / tokens）と修正の効き具合
 * （accepted / applied / linesChanged）を同じ 1 行に残す**唯一の置き場。
 * ここが壊れると、
 *   - 認証が抜ける → 誰でも枠の記録を書き換えられる
 *   - UPSERT が「追記」になる → 同じ枠の作り直しで行が増え、日次レポートが重複する
 *   - 入力の検証が抜ける → 巨大な値・架空の判定・カナでない読みが台帳に入る
 * のいずれかが起きる。D1 の代わりに記録だけ取る偽の DB を渡して確かめる。
 *
 *   npm run check:readings:prep
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'reading-prep');

execSync(
  `npx tsc functions/internal/reading-prep.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequest } = require(path.join(OUT, 'internal', 'reading-prep.js'));

let failed = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`[OK] ${label} = ${JSON.stringify(actual)}`);
  } else {
    failed += 1;
    console.log(
      `[NG] ${label} actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
    );
  }
};
const checkTrue = (label, actual) => check(label, Boolean(actual), true);

const TOKEN = 'test-token';
const SLOT = '2026-12-15T08:00';

/** `env.DB` の代役。SQL と bind の値を記録し、GET には `rows` を返す。 */
function makeDb(rows = []) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      const record = { sql, args: [] };
      statements.push(record);
      return {
        bind(...args) {
          record.args = args;
          return this;
        },
        async all() {
          return { results: rows };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
  };
}

const base = 'https://example.test/internal/reading-prep';
const auth = { authorization: `Bearer ${TOKEN}` };

async function call(request, env) {
  const response = await onRequest({ request, env });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

/** POST の本文を投げる（既定は DB とトークンを用意した env） */
const post = (body, env = { DB: makeDb(), INTERNAL_TOKEN: TOKEN }) =>
  call(
    new Request(base, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env
  );

/* --- 1. 認証（fail-closed） --- */
{
  const env = { DB: makeDb(), INTERNAL_TOKEN: TOKEN };
  check('トークン無しは 401', (await call(new Request(base), env)).status, 401);
  check(
    '違うトークンは 401',
    (
      await call(new Request(base, { headers: { authorization: 'Bearer nope' } }), env)
    ).status,
    401
  );
  check(
    'Secret 未設定は 401（fail-closed）',
    (await call(new Request(base, { headers: auth }), { DB: makeDb() })).status,
    401
  );
  check(
    'DB 未設定は 503',
    (await call(new Request(base, { headers: auth }), { INTERNAL_TOKEN: TOKEN })).status,
    503
  );
}

/* --- 2. POST（1 枠 1 行の UPSERT） --- */
{
  const db = makeDb();
  const env = { DB: db, INTERNAL_TOKEN: TOKEN };
  const payload = {
    slot: SLOT,
    mode: 'record',
    model: 'gemini-3.5-flash-lite',
    candidates: 2,
    occurrences: 5,
    sent: 2,
    returned: 2,
    accepted: 1,
    contextDependent: 1,
    rejected: 0,
    applied: 0,
    linesChanged: 0,
    calls: 1,
    promptTokens: 320,
    outputTokens: 48,
    skipReason: null,
    reference: 'sudachi',
    words: [
      { word: '焙煎', reading: 'バイセン', reference: 'バイセン', decision: 'accepted', confidence: 0.95, count: 3, line: 4 },
      { word: '明日', reading: 'アシタ', reference: 'アス', decision: 'context_dependent', confidence: 0.7, count: 2, line: 9 },
    ],
  };
  const res = await post(payload, env);
  check('POST は 200', res.status, 200);
  check('POST は保存した語数を返す', res.body.words, 2);
  check('POST はモードを返す', res.body.mode, 'record');
  check('POST は 1 文だけ書く', db.statements.length, 1);
  checkTrue(
    'POST は ON CONFLICT (slot) で上書きする',
    /ON CONFLICT \(slot\) DO UPDATE SET/.test(db.statements[0].sql)
  );
  checkTrue(
    'POST は created_at を作り直さない',
    /updated_at = datetime\('now'\)/.test(db.statements[0].sql) &&
      !/UPDATE SET[\s\S]*created_at = excluded/.test(db.statements[0].sql)
  );
  check('POST は枠を渡す', db.statements[0].args[0], SLOT);
  check('POST は消費した呼び出しを渡す', db.statements[0].args[12], 1);
  check('POST はプロンプトのトークンを渡す', db.statements[0].args[13], 320);
  check('POST は出力のトークンを渡す', db.statements[0].args[14], 48);
  check('POST は skip_reason を null で渡す', db.statements[0].args[15], null);
  check('POST は参照辞書の名前を渡す', db.statements[0].args[16], 'sudachi');
  const stored = JSON.parse(db.statements[0].args[17]);
  check('POST は語ごとの判定を残す', stored[0].decision, 'accepted');
  check('POST は語の出現回数を残す', stored[0].count, 3);
  check('POST は no-store', res.headers.get('cache-control'), 'no-store, max-age=0');
}

/* --- 3. POST の入力検証（台帳を汚させない） --- */
{
  const bad = async (label, body, error) => {
    const res = await post(body);
    check(label, res.body.error, error);
  };
  await bad('枠の形式違いは 400', { slot: '2026-12-15T08:60' }, 'invalid_slot');
  await bad('枠が無いと 400', { mode: 'record' }, 'invalid_slot');
  await bad('未知のモードは 400', { slot: SLOT, mode: 'auto' }, 'invalid_mode');
  await bad('架空のモデル名は 400', { slot: SLOT, model: 'Gemini 3.5' }, 'invalid_model');
  await bad('理由の形違いは 400', { slot: SLOT, skipReason: 'NO CANDIDATES' }, 'invalid_skip_reason');
  await bad('参照辞書の形違いは 400', { slot: SLOT, reference: 'Sudachi Py' }, 'invalid_reference');
  await bad(
    '未知の判定は 400',
    { slot: SLOT, words: [{ word: '焙煎', reading: 'バイセン', decision: 'guessed' }] },
    'invalid_words'
  );
  await bad(
    'カナでない読みは 400',
    { slot: SLOT, words: [{ word: '焙煎', reading: 'baisen', decision: 'accepted' }] },
    'invalid_words'
  );
  await bad(
    '空白を含む語は 400',
    { slot: SLOT, words: [{ word: '焙 煎', reading: 'バイセン', decision: 'accepted' }] },
    'invalid_words'
  );
  await bad(
    '語が多すぎると 400',
    {
      slot: SLOT,
      words: Array.from({ length: 201 }, (_, i) => ({
        word: `語${i}`,
        reading: 'ゴ',
        decision: 'accepted',
      })),
    },
    'invalid_words'
  );
  await bad('words が配列でないと 400', { slot: SLOT, words: '焙煎' }, 'invalid_words');

  // 巨大な値は上限で頭打ち・負値は 0 として捨てる
  const db = makeDb();
  const clamped = await post(
    {
      slot: SLOT,
      mode: 'record',
      candidates: 999999999,
      occurrences: -5,
      calls: 999999,
      promptTokens: 999999999,
      words: [
        { word: '焙煎', reading: 'バイセン', decision: 'low_confidence', confidence: 3.7, count: -1 },
      ],
    },
    { DB: db, INTERNAL_TOKEN: TOKEN }
  );
  check('巨大な値でも保存する', clamped.body.ok, true);
  check('件数は 100000 で頭打ち', db.statements[0].args[3], 100000);
  check('負の出現数は 0', db.statements[0].args[4], 0);
  check('巨大な呼び出しは 100000 で頭打ち', db.statements[0].args[12], 100000);
  check('巨大なトークンは 10000000 で頭打ち', db.statements[0].args[13], 10000000);
  const clampedWords = JSON.parse(db.statements[0].args[17]);
  check('確信度は 1 で頭打ち', clampedWords[0].confidence, 1);
  check('負の出現回数は 0', clampedWords[0].count, 0);

  const notAllowed = await call(
    new Request(base, { method: 'DELETE', headers: auth }),
    { DB: makeDb(), INTERNAL_TOKEN: TOKEN }
  );
  check('DELETE は 405', notAllowed.status, 405);
  check('405 は allow を返す', notAllowed.headers.get('allow'), 'GET, POST');
}

/* --- 4. GET（日次レポート用の範囲読み出し） --- */
{
  const row = {
    slot: SLOT,
    mode: 'record',
    model: 'gemini-3.5-flash-lite',
    candidates: 2,
    occurrences: 5,
    sent: 2,
    returned: 2,
    accepted: 1,
    context_dep: 1,
    rejected: 0,
    applied: 0,
    lines_changed: 0,
    calls: 1,
    prompt_tokens: 320,
    output_tokens: 48,
    skip_reason: null,
    reference: 'sudachi',
    words_json: '[{"word":"焙煎","reading":"バイセン","decision":"accepted"}]',
    created_at: '2026-12-15 08:00:00',
    updated_at: '2026-12-15 08:00:00',
  };
  const db = makeDb([row]);
  const env = { DB: db, INTERNAL_TOKEN: TOKEN };
  const res = await call(
    new Request(`${base}?from=2026-12-15T00:00&to=2026-12-15T23:30&limit=48`, { headers: auth }),
    env
  );
  check('GET は 200', res.status, 200);
  check('GET は件数を返す', res.body.count, 1);
  check('GET は camelCase で返す', res.body.rows[0].contextDependent, 1);
  check('GET は消費した呼び出しを返す', res.body.rows[0].calls, 1);
  check('GET は語の判定を配列へ戻す', res.body.rows[0].words[0].decision, 'accepted');
  check('GET は skip_reason を空文字で返す', res.body.rows[0].skipReason, '');
  check('GET は古い順', db.statements[0].sql.includes('ORDER BY slot ASC'), true);
  check('GET は from から読む', db.statements[0].args[0], '2026-12-15T00:00');
  check('GET は to まで読む', db.statements[0].args[1], '2026-12-15T23:30');
  check('GET は limit を使う', db.statements[0].args[2], 48);
  check('GET は no-store', res.headers.get('cache-control'), 'no-store, max-age=0');

  const slotDb = makeDb([row]);
  const one = await call(new Request(`${base}?slot=${SLOT}`, { headers: auth }), {
    DB: slotDb,
    INTERNAL_TOKEN: TOKEN,
  });
  check('GET は slot で 1 件', one.body.count, 1);
  checkTrue('GET は slot で絞る', /WHERE slot = \?/.test(slotDb.statements[0].sql));
  check('GET は slot を渡す', slotDb.statements[0].args[0], SLOT);

  const limitDb = makeDb([]);
  await call(new Request(`${base}?limit=9999`, { headers: auth }), {
    DB: limitDb,
    INTERNAL_TOKEN: TOKEN,
  });
  check('GET は limit を 500 で頭打ち', limitDb.statements[0].args[0], 500);

  for (const [query, error] of [
    ['slot=2026-12-15T08:60', 'invalid_slot'],
    ['from=2026-13-01T00:00', 'invalid_from'],
    ['to=yesterday', 'invalid_to'],
    ['from=2026-12-16T00:00&to=2026-12-15T00:00', 'invalid_range'],
  ]) {
    const bad = await call(new Request(`${base}?${query}`, { headers: auth }), {
      DB: makeDb([]),
      INTERNAL_TOKEN: TOKEN,
    });
    check(`GET は ${query} を 400（${error}）`, bad.body.error, error);
    check(`GET は ${query} を 400`, bad.status, 400);
  }
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nreading prepass checks passed');
