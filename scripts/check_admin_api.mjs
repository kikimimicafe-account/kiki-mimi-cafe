#!/usr/bin/env node
/* =========================================================
 * 運用コンソール API（/internal/admin）のセルフテスト
 * ---------------------------------------------------------
 * コンソールの操作は **本番の D1 を書き換える** ので、画面より先に
 * API を通しで確かめる。ここでは偽の D1（メモリ上のテーブル）を
 * 噛ませて、実際のハンドラを呼ぶ。
 *
 *   - Bearer 認証・メソッド制限・no-store
 *   - 停止（解除予定つき）→ 解除 → メッセージは残す
 *   - 自動生成の停止（generation）→ 再開（キーを消す・配信の停止は変えない）
 *   - 再開予定の検証（過去・解除予定なしは 400）
 *   - 枠のテーマ予約／休止／取消（過去の枠・31 日より先は 400）
 *   - 書き込み先が system_configs と slot_plans だけ
 *
 * functions/internal/admin.ts は Pages Functions の型（PagesFunction）を
 * 使うので、CI と同じやり方で一度 JS に落としてから読み込む
 * （commonjs + createRequire。package.json が "type": "module" のため、
 *   出力先に package.json を置いて CJS として扱わせる）。
 *
 *   npm run check:admin:api
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'admin-api');

execSync(
  `npx tsc functions/internal/admin.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequest } = require(path.join(OUT, 'internal', 'admin.js'));

/* ---------------------------------------------------------
 * 偽の D1（メモリ上のテーブル）
 * ------------------------------------------------------- */
const JST = 9 * 60 * 60 * 1000;
const nowMs = Date.now();
/** epoch ms → 枠（`YYYY-MM-DDTHH:00` / JST） */
const slotOf = (ms) => `${new Date(ms + JST).toISOString().slice(0, 13)}:00`;
const currentSlot = slotOf(nowMs);
const soonSlot = slotOf(nowMs + 2 * 60 * 60 * 1000);

const store = { configs: new Map(), plans: new Map(), logs: [], sponsors: [], writes: [] };

function query(sql, params) {
  if (sql.includes('FROM broadcast_logs')) return store.logs;
  if (sql.includes('FROM slot_plans')) {
    return [...store.plans.values()]
      .filter((row) => row.is_active === 1)
      .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1));
  }
  if (sql.includes('FROM sponsor_schedules')) return store.sponsors;
  if (sql.includes('FROM system_configs')) {
    const keys = params.length ? params : [...store.configs.keys()];
    return keys
      .filter((key) => store.configs.has(key))
      .map((key) => ({ config_key: key, config_value: store.configs.get(key) }));
  }
  throw new Error(`想定外の SELECT: ${sql}`);
}

function applyWrite(sql, params) {
  store.writes.push({ sql, params });
  if (sql.startsWith('INSERT INTO system_configs')) store.configs.set(params[0], params[1]);
  else if (sql.startsWith('DELETE FROM system_configs')) store.configs.delete(params[0]);
  else if (sql.startsWith('INSERT INTO slot_plans')) {
    store.plans.set(params[0], {
      target_slot: params[0],
      kind: params[1],
      theme: params[2],
      brief: params[3],
      script_text: null,
      message: params[4],
      pr_label: params[5],
      is_active: 1,
      note: params[6],
      updated_at: '2026-12-07 00:00:00',
    });
  } else if (sql.startsWith('UPDATE slot_plans')) {
    const row = store.plans.get(params[0]);
    if (row) row.is_active = 0;
  } else {
    throw new Error(`想定外の書き込み: ${sql}`);
  }
}

/** D1Database の最小互換（prepare / bind / all / first / run / batch） */
function makeEnv() {
  const db = {
    prepare(sql) {
      const stmt = { sql, params: [] };
      const api = {
        bind(...params) {
          stmt.params = params;
          return api;
        },
        async all() {
          return { results: query(stmt.sql, stmt.params) };
        },
        async first() {
          return query(stmt.sql, stmt.params)[0] ?? null;
        },
        async run() {
          applyWrite(stmt.sql, stmt.params);
          return { meta: { changes: 1 } };
        },
      };
      return api;
    },
    async batch(list) {
      for (const item of list) await item.run();
      return [];
    },
  };
  return { DB: db, INTERNAL_TOKEN: 'secret-token' };
}

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

async function call(method, body, token = 'secret-token') {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const request = new Request('https://example.com/internal/admin', {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const response = await onRequest({ request, env: makeEnv() });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, headers: response.headers };
}


/* --- 1. 認証・メソッド --- */
check('トークン無しは 401', (await call('GET', null, '')).status === 401);
check('違うトークンは 401', (await call('GET', null, 'wrong')).status === 401);
check('PUT は 405', (await call('PUT', {})).status === 405);

/* --- 2. 状態の読み取り --- */
const initial = await call('GET');
check('GET は 200', initial.status === 200, JSON.stringify(initial.json));
check('現在の枠を返す', initial.json.currentSlot === currentSlot, initial.json.currentSlot);
check('24 枠を返す', initial.json.slots.length === 24, String(initial.json.slots.length));
check('停止していない', initial.json.maintenance.active === false);
check(
  'no-store',
  initial.headers.get('cache-control') === 'no-store, max-age=0',
  initial.headers.get('cache-control')
);

/* --- 3. 停止（解除予定つき） --- */
const untilIso = new Date(Date.parse(`${soonSlot}:00Z`) - JST).toISOString();
const stop = await call('POST', {
  action: 'maintenance',
  mode: 'on',
  message: '  * 調整中です  * ',
  until: untilIso,
});
check('停止は 200', stop.status === 200, JSON.stringify(stop.json));
check('停止が反映される', stop.json.maintenance.active === true);
check('解除予定が入る', stop.json.maintenance.until === untilIso, stop.json.maintenance.until);
check('メッセージを保存する（空白は潰す）', store.configs.get('maintenance_message') === '* 調整中です *');
check(
  '音声が無い枠の解除予定には注意を返す',
  (stop.json.warnings || []).length >= 1,
  JSON.stringify(stop.json.warnings)
);

/* --- 4. 停止の解除 --- */
const resume = await call('POST', { action: 'maintenance', mode: 'off' });
check('解除は 200', resume.status === 200);
check('解除が反映される', resume.json.maintenance.active === false);
check('解除予定が消える', store.configs.get('maintenance_until') === undefined);
check('メッセージは残す（次回の停止で再利用）', store.configs.get('maintenance_message') === '* 調整中です *');

/* --- 4b. 自動生成の停止（配信は止めない） --- */
check('自動生成は止まっていない', initial.json.generation.paused === false);
const genOn = await call('POST', { action: 'generation', mode: 'on' });
check('自動生成の停止は 200', genOn.status === 200, JSON.stringify(genOn.json));
check('generation_paused = true を書く', store.configs.get('generation_paused') === 'true');
check('状態に反映される', genOn.json.generation.paused === true);
check('配信（停止）は変わらない', genOn.json.maintenance.active === false);
check(
  '止めている間は音声が無い枠が出ることを注意で返す',
  (genOn.json.warnings || []).some((line) => line.includes('準備中')),
  JSON.stringify(genOn.json.warnings)
);
check(
  '未知のモード（schedule）は 400',
  (await call('POST', { action: 'generation', mode: 'schedule' })).status === 400
);
const genOff = await call('POST', { action: 'generation', mode: 'off' });
check('自動生成の再開は 200', genOff.status === 200);
check('キーを消して既定へ戻す', store.configs.get('generation_paused') === undefined);
check('状態に反映される（再開）', genOff.json.generation.paused === false);

/* --- 5. 再開予定の検証 --- */
check(
  '解除予定なしの「再開予定だけ更新」は 400',
  (await call('POST', { action: 'maintenance', mode: 'schedule' })).status === 400
);
check(
  '過去の解除予定は 400',
  (await call('POST', { action: 'maintenance', mode: 'on', until: '2020-01-01T00:00:00.000Z' })).status === 400
);
check(
  '未知のモードは 400',
  (await call('POST', { action: 'maintenance', mode: 'stop' })).status === 400
);

/* --- 6. 会話テーマの予約 --- */
const plan = await call('POST', {
  action: 'plan',
  slot: soonSlot,
  kind: 'theme',
  theme: '雨の日の珈琲豆',
  brief: '軽く触れる',
});
check('テーマ予約は 200', plan.status === 200, JSON.stringify(plan.json));
check('テーマが保存される', store.plans.get(soonSlot)?.theme === '雨の日の珈琲豆');
check(
  '枠に plan が付いて返る',
  (plan.json.slots || []).some((row) => row.slot === soonSlot && row.plan?.kind === 'theme')
);
check('予約一覧に出る', (plan.json.plans || []).some((row) => row.slot === soonSlot));
check(
  'お題なしは 400',
  (await call('POST', { action: 'plan', slot: soonSlot, kind: 'theme' })).status === 400
);
check(
  '過去の枠は 400',
  (await call('POST', { action: 'plan', slot: '2020-01-01T09:00', kind: 'theme', theme: 'x' })).status === 400
);
check(
  '31 日より先は 400',
  (
    await call('POST', {
      action: 'plan',
      slot: slotOf(nowMs + 40 * 24 * 3600 * 1000),
      kind: 'theme',
      theme: 'x',
    })
  ).status === 400
);
check('未知の action は 400', (await call('POST', { action: 'nope' })).status === 400);

/* --- 7. 休止 → 取消 --- */
const rest = await call('POST', {
  action: 'plan',
  slot: soonSlot,
  kind: 'rest',
  message: '静かにしています',
  theme: '無視される',
});
check('休止に切り替わる', rest.status === 200 && store.plans.get(soonSlot)?.kind === 'rest');
check('休止はお題を持たない', store.plans.get(soonSlot)?.theme === null);
const cancel = await call('POST', { action: 'cancel-plan', slot: soonSlot });
check('取消は 200', cancel.status === 200);
check('取消で is_active = 0', store.plans.get(soonSlot)?.is_active === 0);
check('取消後は一覧から消える', !(cancel.json.plans || []).some((row) => row.slot === soonSlot));

/* --- 8. 書き込み先は system_configs と slot_plans だけ --- */
const tables = new Set(
  store.writes.map((write) => {
    const matched = /(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/.exec(write.sql);
    return matched ? matched[1] : 'unknown';
  })
);
check(
  '書き込み先は 2 テーブルだけ',
  [...tables].every((table) => table === 'system_configs' || table === 'slot_plans'),
  [...tables].join(',')
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nadmin API checks passed');

