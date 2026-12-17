#!/usr/bin/env node
/* =========================================================
 * Gemini の日次使用量 API のセルフテスト（check_gemini_usage.mjs）
 * ---------------------------------------------------------
 * `GET/POST /internal/gemini-usage` は「実行をまたいだ当日の使用量」を持つ
 * 唯一の置き場で、生成側はこれを見て **日次上限の 90%（GEMINI_DAY_RATIO）に
 * 達したモデルを候補から外す**。ここが壊れると、
 *   - 認証が抜ける → 誰でも無料枠の残りを読み書きできる
 *   - 加算が「上書き」になる → 実行ごとに回数が消え、90% の判定が起きない
 *   - 入力の検証が抜ける → 巨大な値・架空のモデル名が台帳に入る
 * のいずれかが起きる。D1 の代わりに記録だけ取る偽の DB を渡して確かめる。
 *
 *   npm run check:usage
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'gemini-usage');

execSync(
  `npx tsc functions/internal/gemini-usage.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { pacificDateKey } = require(path.join(OUT, '_lib', 'time.js'));
const { onRequest } = require(path.join(OUT, 'internal', 'gemini-usage.js'));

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
    async batch(items) {
      return items.map(() => ({ success: true }));
    },
  };
}

const base = 'https://example.test/internal/gemini-usage';
const auth = { authorization: `Bearer ${TOKEN}` };
// テストの日付は実行日（PT = America/Los_Angeles）に追従させる。固定日にすると API の
// 許容範囲（PT の今日から ±MAX_DATE_SKEW_DAYS 日）を超えた日に 400 になり、CI が日付で落ちる。
const todayKey = pacificDateKey(Date.now());

/* --- 0. PT（America/Los_Angeles）の日付キー --- */
{
  // Intl のタイムゾーンデータと突き合わせ、DST の境界（PT 深夜 = 07:00/08:00 UTC）を固定する。
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date())
      .map((part) => [part.type, part.value])
  );
  check(
    'pacificDateKey は Intl の今日と一致',
    todayKey,
    `${parts.year}-${parts.month}-${parts.day}`
  );
  const cases = [
    // JST 2026-12-15 05:26（PT 2026-12-14 21:26）はまだ 12-14
    ['2026-12-15T05:26:00Z', '2026-12-14'],
    // PST の日付境界は 08:00 UTC
    ['2026-12-15T07:59:59Z', '2026-12-14'],
    ['2026-12-15T08:00:00Z', '2026-12-15'],
    // JST 17:00（= PT 深夜）をまたいでも同じ PT 日付になる
    ['2026-12-15T08:30:00Z', '2026-12-15'],
    // PDT の日付境界は 07:00 UTC
    ['2026-07-15T06:59:59Z', '2026-07-14'],
    ['2026-07-15T07:00:00Z', '2026-07-15'],
    // 春の DST 入り（2026-03-08 10:00 UTC）後は 07:00 UTC が深夜
    ['2026-03-09T06:59:59Z', '2026-03-08'],
    ['2026-03-09T07:00:00Z', '2026-03-09'],
    // 秋の DST 明け（2026-11-01 09:00 UTC）後は 08:00 UTC が深夜
    ['2026-11-01T08:59:59Z', '2026-11-01'],
    ['2026-11-02T07:59:59Z', '2026-11-01'],
    ['2026-11-02T08:00:00Z', '2026-11-02'],
  ];
  for (const [iso, expected] of cases) {
    check(`pacificDateKey ${iso}`, pacificDateKey(Date.parse(iso)), expected);
  }
}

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

/* --- 1. 認証（fail-closed） --- */
{
  const env = { DB: makeDb(), INTERNAL_TOKEN: TOKEN };
  const noToken = await call(new Request(base), env);
  check('トークン無しは 401', noToken.status, 401);

  const wrong = await call(
    new Request(base, { headers: { authorization: 'Bearer nope' } }),
    env
  );
  check('違うトークンは 401', wrong.status, 401);

  const noSecret = await call(new Request(base, { headers: auth }), { DB: makeDb() });
  check('Secret 未設定は 401（fail-closed）', noSecret.status, 401);

  const noDb = await call(new Request(base, { headers: auth }), { INTERNAL_TOKEN: TOKEN });
  check('DB 未設定は 503', noDb.status, 503);
}

/* --- 2. GET（当日の内訳） --- */
{
  const db = makeDb([
    { model: 'gemini-3.1-flash-lite', calls: 95, prompt_tokens: 33140, output_tokens: 1200 },
    { model: 'gemini-3.5-flash-lite', calls: 167, prompt_tokens: 55590, output_tokens: 2100 },
  ]);
  const env = { DB: db, INTERNAL_TOKEN: TOKEN };
  const res = await call(new Request(base, { headers: auth }), env);
  check('GET は 200', res.status, 200);
  check('GET はモデル別に返す', res.body.models['gemini-3.5-flash-lite'].calls, 167);
  check('GET はトークン数も返す', res.body.models['gemini-3.5-flash-lite'].promptTokens, 55590);
  check('GET は合計を返す', res.body.totalCalls, 262);
  check('GET は PT の日付を返す', res.body.date, todayKey);
  check('GET は usage_date を 1 つ渡す', db.statements[0].args.length, 1);
  check('GET は usage_date を渡す', db.statements[0].args[0], `pt:${res.body.date}`);
  check('GET は no-store', res.headers.get('cache-control'), 'no-store, max-age=0');

  const datedDb = makeDb([]);
  const dated = await call(
    new Request(`${base}?date=${todayKey}`, { headers: auth }),
    { DB: datedDb, INTERNAL_TOKEN: TOKEN }
  );
  check('GET は date を受け付ける', dated.body.date, todayKey);
  check('GET は旧 JST 行と別キーで読む', datedDb.statements[0].args[0], `pt:${todayKey}`);

  for (const bad of ['2026-12-99', '2020-01-01', 'yesterday', '2026-12-11T00:00']) {
    const res2 = await call(
      new Request(`${base}?date=${encodeURIComponent(bad)}`, { headers: auth }),
      { DB: makeDb([]), INTERNAL_TOKEN: TOKEN }
    );
    check(`GET は日付 ${bad} を 400`, res2.status, 400);
    check(`GET は日付 ${bad} の理由`, res2.body.error, 'invalid_date');
  }
}


/* --- 3. POST（加算） --- */
{
  const db = makeDb();
  const env = { DB: db, INTERNAL_TOKEN: TOKEN };
  const payload = {
    date: todayKey,
    slot: `${todayKey}T08:00`,
    usage: {
      'gemini-3.5-flash-lite': { calls: 5, promptTokens: 12000, outputTokens: 3000 },
      'gemini-3.1-flash-lite': { calls: 3, promptTokens: 9000, outputTokens: 2000 },
    },
  };
  const res = await call(
    new Request(base, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    env
  );
  check('POST は 200', res.status, 200);
  check('POST は加算ぶんを返す', res.body.added['gemini-3.5-flash-lite'].calls, 5);
  check('POST は 2 本ぶん書く', db.statements.length, 2);
  checkTrue(
    'POST は ON CONFLICT で足す',
    /ON CONFLICT \(usage_date, model\) DO UPDATE/.test(db.statements[0].sql)
  );
  checkTrue(
    'POST は calls を加算する',
    /calls = gemini_usage_daily\.calls \+ excluded\.calls/.test(db.statements[0].sql)
  );
  check('POST は日付を渡す', db.statements[0].args[0], `pt:${todayKey}`);
  check('POST はモデル名を渡す', db.statements[0].args[1], 'gemini-3.5-flash-lite');
  check('POST は回数を渡す', db.statements[0].args[2], 5);
  check('POST は枠を渡す', db.statements[0].args[5], `${todayKey}T08:00`);
}

/* --- 4. POST の入力検証（台帳を汚させない） --- */
{
  const post = (body, method = 'POST') =>
    call(
      new Request(base, {
        method,
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { DB: makeDb(), INTERNAL_TOKEN: TOKEN }
    );

  check('usage が無いと 400', (await post({ date: todayKey })).body.error, 'invalid_usage');
  check(
    'usage が空だと 400',
    (await post({ date: todayKey, usage: {} })).body.error,
    'empty_usage'
  );
  check(
    '架空のモデル名は 400',
    (await post({ date: todayKey, usage: { 'Gemini 3.5': { calls: 1 } } })).body.error,
    'invalid_model'
  );
  check(
    '枠の形式違いは 400',
    (
      await post({
        date: todayKey,
        slot: `${todayKey}T08:60`,
        usage: { 'gemini-3.5-flash-lite': { calls: 1 } },
      })
    ).body.error,
    'invalid_slot'
  );
  check(
    '古い日付は 400',
    (
      await post({ date: '2020-01-01', usage: { 'gemini-3.5-flash-lite': { calls: 1 } } })
    ).body.error,
    'invalid_date'
  );
  check(
    'モデルが多すぎると 400',
    (
      await post({
        date: todayKey,
        usage: Object.fromEntries(
          Array.from({ length: 13 }, (_, i) => [`gemini-3.${i}-flash-lite`, { calls: 1 }])
        ),
      })
    ).body.error,
    'too_many_models'
  );

  // 巨大な値は上限で頭打ち・負値は 0 として捨てる
  const clamped = await post({
    date: todayKey,
    usage: { 'gemini-3.5-flash-lite': { calls: 999999, promptTokens: -5, outputTokens: 0 } },
  });
  check('巨大な回数は上限で丸める', clamped.body.added['gemini-3.5-flash-lite'].calls, 2000);
  check('負のトークンは 0', clamped.body.added['gemini-3.5-flash-lite'].promptTokens, 0);

  check(
    '全部 0 は書かない',
    (
      await post({
        date: todayKey,
        usage: { 'gemini-3.5-flash-lite': { calls: 0, promptTokens: 0, outputTokens: 0 } },
      })
    ).body.error,
    'empty_usage'
  );

  const notAllowed = await call(
    new Request(base, { method: 'DELETE', headers: auth }),
    { DB: makeDb(), INTERNAL_TOKEN: TOKEN }
  );
  check('DELETE は 405', notAllowed.status, 405);
  check('405 は allow を返す', notAllowed.headers.get('allow'), 'GET, POST');
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\ngemini usage checks passed');

