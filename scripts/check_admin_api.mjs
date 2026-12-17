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
 *   - 自動生成の停止（generation）→ 再開（キーを消す・公開の停止は変えない）
 *   - クォータ枯渇の自動停止（generation_hold_until）: 期限内は止まり、過ぎれば解除扱い
 *   - 再開予定の検証（過去・解除予定なしは 400）
 *   - 枠のテーマ予約／休止／取消（過去の枠・31 日より先は 400）
 *   - アーカイブ（過去の台本）: GET ?archive=<日数> の一覧と GET ?script=<枠> の本文
 *     （枠の形が違えば 400、無ければ 404。読むだけで 1 件も書き込まない）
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
/** epoch ms → 枠（`YYYY-MM-DDTHH:00` / `HH:30` / JST。30 分枠） */
const slotOf = (ms) => {
  const jst = new Date(ms + JST);
  const minute = jst.getUTCMinutes() >= 30 ? '30' : '00';
  return `${jst.toISOString().slice(0, 13)}:${minute}`;
};
const currentSlot = slotOf(nowMs);
const soonSlot = slotOf(nowMs + 2 * 60 * 60 * 1000);

const store = {
  configs: new Map(),
  plans: new Map(),
  logs: [],
  sponsors: [],
  scripts: [],
  audio: [],
  writes: [],
  deletedFiles: [],
};

function query(sql, params) {
  if (sql.includes('FROM broadcast_logs')) {
    // 1 枠だけ見る（WHERE slot = ?）か、期間で絞る（slot >= ? AND slot <= ?）
    if (/WHERE slot = \?/.test(sql)) return store.logs.filter((row) => row.slot === params[0]);
    const [from, to] = params;
    return store.logs.filter((row) => row.slot >= from && row.slot <= to);
  }
  if (sql.includes('FROM slot_audio')) {
    return store.audio.filter((row) => row.slot === params[0]);
  }
  if (sql.includes('FROM slot_scripts')) {
    if (/WHERE slot = \?/.test(sql)) return store.scripts.filter((row) => row.slot === params[0]);
    const [from, to] = params;
    return store.scripts.filter((row) => row.slot >= from && row.slot <= to);
  }
  if (sql.includes('FROM slot_plans')) {
    return [...store.plans.values()]
      .filter((row) => row.is_active === 1)
      .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1));
  }
  if (sql.includes('FROM sponsor_schedules')) {
    // 1 枠だけ見る（WHERE target_slot = ?）か、期間で絞る（target_slot >= ? AND <= ?）
    if (/WHERE target_slot = \?/.test(sql)) {
      return store.sponsors.filter(
        (row) => row.target_slot === params[0] && row.is_active !== 0
      );
    }
    const [from, to] = params;
    return store.sponsors.filter((row) => row.target_slot >= from && row.target_slot <= to);
  }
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
      script_text: params[4],
      message: params[5],
      pr_label: params[6],
      is_active: 1,
      note: params[7],
      updated_at: '2026-12-07 00:00:00',
    });
  } else if (sql.startsWith('UPDATE slot_plans')) {
    const row = store.plans.get(params[0]);
    if (row) row.is_active = 0;
  } else if (sql.startsWith('DELETE FROM slot_scripts')) {
    store.scripts = store.scripts.filter((row) => row.slot !== params[0]);
  } else if (sql.startsWith('DELETE FROM slot_audio')) {
    store.audio = store.audio.filter((row) => row.slot !== params[0]);
  } else if (sql.startsWith('DELETE FROM broadcast_logs')) {
    store.logs = store.logs.filter((row) => row.slot !== params[0]);
  } else {
    throw new Error(`想定外の書き込み: ${sql}`);
  }
}

/** D1Database の最小互換（prepare / bind / all / first / run / batch）＋ R2 の削除だけ */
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
  const bucket = {
    async delete(key) {
      store.deletedFiles.push(key);
      return undefined;
    },
  };
  return { DB: db, INTERNAL_TOKEN: 'secret-token', BUCKET: bucket };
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

async function call(method, body, token = 'secret-token', search = '') {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const request = new Request(`https://example.com/internal/admin${search}`, {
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

/* --- 1b. 完全キュー型の材料（再生尺 durationSec・予約の設定時刻 startMs） --- */
const durationScriptSlot = slotOf(nowMs + 9 * 60 * 60 * 1000);
const durationLogSlot = slotOf(nowMs + 10 * 60 * 60 * 1000);
const durationBothSlot = slotOf(nowMs + 11 * 60 * 60 * 1000);
store.scripts.push({ slot: durationScriptSlot, duration_sec: 1234 });
store.scripts.push({ slot: durationBothSlot, duration_sec: 1800 });
store.logs.push({
  slot: durationLogSlot,
  status: 'done',
  is_sponsor: 0,
  r2_mp3_key: `audio/${durationLogSlot}.mp3`,
  duration_sec: 1450,
});
store.logs.push({
  slot: durationBothSlot,
  status: 'done',
  is_sponsor: 0,
  r2_mp3_key: `audio/${durationBothSlot}.mp3`,
  duration_sec: 1845, // 30 分（1800）を超えても丸めない（mp3 の実測）
});

/* --- 2. 状態の読み取り --- */
const initial = await call('GET');
check('GET は 200', initial.status === 200, JSON.stringify(initial.json));
check('現在の枠を返す', initial.json.currentSlot === currentSlot, initial.json.currentSlot);
check('24 時間（48 枠）を返す', initial.json.slots.length === 48, String(initial.json.slots.length));
check(
  '枠の長さ（slotMinutes）は 30',
  initial.json.slotMinutes === 30,
  String(initial.json.slotMinutes)
);
check('停止していない', initial.json.maintenance.active === false);
check(
  'no-store',
  initial.headers.get('cache-control') === 'no-store, max-age=0',
  initial.headers.get('cache-control')
);
const initialSlot = (slot) => (initial.json.slots || []).find((row) => row.slot === slot) || {};
check(
  '台本しか無い枠は台本の尺（durationSec）を返す',
  initialSlot(durationScriptSlot).durationSec === 1234,
  String(initialSlot(durationScriptSlot).durationSec)
);
check(
  '音声がある枠は mp3 の実測（配信ログの尺）を返す',
  initialSlot(durationLogSlot).durationSec === 1450,
  String(initialSlot(durationLogSlot).durationSec)
);
check(
  '台本と音声の両方がある枠は実測を優先（30 分を超えても丸めない）',
  initialSlot(durationBothSlot).durationSec === 1845,
  String(initialSlot(durationBothSlot).durationSec)
);
check(
  '尺が無い枠は durationSec = null',
  initialSlot(currentSlot).durationSec === null,
  JSON.stringify(initialSlot(currentSlot).durationSec)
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
check('解除予定（holdUntil）も空', genOff.json.generation.holdUntil === null);
check('止まっていない（blocked=false）', genOff.json.generation.blocked === false);

/* --- 4c. クォータ枯渇の自動停止（generation_hold_until） --- */
// 生成バッチが日次クォータを使い切ったときの状態を直接つくる
// （generate.py は generation_hold_until だけを書く。generation_paused は人が押すキー）。
const holdIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
store.configs.set('generation_hold_until', holdIso);
const held = await call('GET');
check('期限つきの自動停止でも「止まっている」', held.json.generation.blocked === true);
check('自動停止は paused（人の停止）とは区別する', held.json.generation.paused === false);
check('解除予定（holdUntil）を返す', held.json.generation.holdUntil === holdIso, held.json.generation.holdUntil);
check(
  '解除予定の表示用ラベル（holdLabel）を返す',
  typeof held.json.generation.holdLabel === 'string' && held.json.generation.holdLabel !== '',
  held.json.generation.holdLabel
);

// 期限を過ぎたら「もう明けた」とみなす（止めっぱなし防止）。holdUntil は記録として残る。
store.configs.set('generation_hold_until', new Date(Date.now() - 60 * 1000).toISOString());
const holdExpired = await call('GET');
check('期限を過ぎた自動停止は解除扱い', holdExpired.json.generation.blocked === false);
check('期限切れでも holdUntil は読める（記録として）', typeof holdExpired.json.generation.holdUntil === 'string');
store.configs.delete('generation_hold_until');

// 人が「再開する」を押したら、期限つきの自動停止も一緒に消える（待つ理由が無い）。
store.configs.set('generation_hold_until', holdIso);
const clearHold = await call('POST', { action: 'generation', mode: 'off' });
check('再開で期限つきの自動停止も消える', store.configs.get('generation_hold_until') === undefined);
check('状態も再開になる', clearHold.json.generation.blocked === false);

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
  '予約に設定時刻（startMs）を付ける',
  typeof ((plan.json.plans || []).find((row) => row.slot === soonSlot) || {}).startMs === 'number',
  JSON.stringify((plan.json.plans || []).find((row) => row.slot === soonSlot))
);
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

/* --- 9. 過去の台本（アーカイブ）は読むだけ --- */
// 1 時間前（台本あり・配信済み）/ 3 時間前（台本なし・生成失敗）/ 5 日前（3 日より古い）
const scriptSlot = slotOf(nowMs - 60 * 60 * 1000);
const failSlot = slotOf(nowMs - 3 * 60 * 60 * 1000);
const restSlot = slotOf(nowMs - 2 * 60 * 60 * 1000);
const oldSlot = slotOf(nowMs - 5 * 24 * 60 * 60 * 1000);

const scriptLines = [0, 1, 2, 3].map((index) => ({
  t: index * 12,
  speaker_id: index % 2 ? 'mina' : 'koharu',
  text: `${index + 1} 行目のセリフ`,
}));
const scriptSe = [{ t: 3, sound: 'cup', label: 'カップを置く音' }];

store.scripts.push({
  slot: scriptSlot,
  cast_ids: JSON.stringify(['koharu', 'mina']),
  attributes_json: JSON.stringify({ koharu: 'こはる', mina: 'みなみ' }),
  scene_note: '窓際の席で雨の話',
  line_count: scriptLines.length,
  sfx_count: scriptSe.length,
  duration_sec: null, // 長さが無ければ配信ログ（mp3 の実測）で補う
  source: 'llm',
  created_at: '2026-12-10 01:00:00',
  updated_at: '2026-12-10 01:00:00',
  lines_json: JSON.stringify(scriptLines),
  se_json: JSON.stringify(scriptSe),
});
store.scripts.push({
  slot: oldSlot,
  cast_ids: JSON.stringify([]),
  attributes_json: null,
  scene_note: null,
  line_count: 1,
  sfx_count: 0,
  duration_sec: 120,
  source: 'llm',
  created_at: '2026-12-05 01:00:00',
  updated_at: '2026-12-05 01:00:00',
  lines_json: JSON.stringify([{ t: 0, speaker_id: 'koharu', text: '古い枠' }]),
  se_json: JSON.stringify([]),
});
store.logs.push({ slot: scriptSlot, status: 'done', is_sponsor: 0, duration_sec: 3512 });
store.logs.push({ slot: failSlot, status: 'failed', is_sponsor: 0, duration_sec: null });
store.plans.set(restSlot, {
  target_slot: restSlot,
  kind: 'rest',
  theme: null,
  brief: null,
  script_text: null,
  message: '静かにしています',
  pr_label: null,
  is_active: 1,
  note: null,
  updated_at: '2026-12-10 00:00:00',
});

const writesBefore = store.writes.length;
const archive = await call('GET', null, 'secret-token', '?archive=3');
check('アーカイブ一覧は 200', archive.status === 200, JSON.stringify(archive.json));
const list = (archive.json && archive.json.archive) || {};
const rows = list.slots || [];
check('日数をそのまま返す', list.days === 3, String(list.days));
check('一覧に読み込み時刻を付ける', typeof list.nowLabel === 'string' && list.nowLabel.length > 0, list.nowLabel);
check(
  '期間の端（from / to）を返す',
  typeof list.fromSlot === 'string' && typeof list.toSlot === 'string',
  `${list.fromSlot} - ${list.toSlot}`
);
check(
  'no-store（一覧）',
  archive.headers.get('cache-control') === 'no-store, max-age=0',
  archive.headers.get('cache-control')
);
check(
  '新しい順に返す',
  rows.length > 1 && rows.every((row, index) => index === 0 || rows[index - 1].slot > row.slot),
  rows.map((row) => row.slot).join(',')
);
const scriptRow = rows.find((row) => row.slot === scriptSlot) || {};
check('台本のある枠は hasScript', scriptRow.hasScript === true);
check('行数・効果音の数を返す', scriptRow.lineCount === 4 && scriptRow.sfxCount === 1);
check('長さは配信ログで補う', scriptRow.durationSec === 3512, String(scriptRow.durationSec));
check(
  '出演（属性名）と場面を返す',
  (scriptRow.cast || []).join('・') === 'こはる・みなみ' && scriptRow.sceneNote === '窓際の席で雨の話',
  `${(scriptRow.cast || []).join('・')} / ${scriptRow.sceneNote}`
);
check('配信済みが分かる', scriptRow.logStatus === 'done');
const failRow = rows.find((row) => row.slot === failSlot) || {};
check('生成失敗も状態で分かる', failRow.logStatus === 'failed' && failRow.hasScript === false);
const restRow = rows.find((row) => row.slot === restSlot) || {};
check('休止は planKind = rest', restRow.planKind === 'rest');
check(
  '一覧に本文を載せない',
  !('lines' in scriptRow) && !('attributes' in scriptRow) && !('se' in scriptRow)
);
check('日数より古い枠は出ない', !rows.some((row) => row.slot === oldSlot));
check(
  '日数は 30 日で頭打ち',
  (await call('GET', null, 'secret-token', '?archive=999')).json.archive.days === 30
);
check(
  '読めない日数は既定の 3 日',
  (await call('GET', null, 'secret-token', '?archive=abc')).json.archive.days === 3
);

const one = await call('GET', null, 'secret-token', `?script=${encodeURIComponent(scriptSlot)}`);
check('台本 1 本は 200', one.status === 200, JSON.stringify(one.json));
const script = (one.json && one.json.script) || {};
check('本文（lines）を返す', Array.isArray(script.lines) && script.lines.length === 4);
check('効果音（se）を返す', Array.isArray(script.se) && script.se.length === 1);
check('話者名の対応（attributes）を返す', script.attributes && script.attributes.koharu === 'こはる');
check('出演を属性名で返す', JSON.stringify(script.cast) === JSON.stringify(['こはる', 'みなみ']));
check('行数・長さを返す', script.lineCount === 4 && script.durationSec === 1800, String(script.durationSec));
check('秘匿設定（プロンプト等）は返さない', !('prompt' in script) && !('base_prompt' in script));
check(
  'no-store（本文）',
  one.headers.get('cache-control') === 'no-store, max-age=0',
  one.headers.get('cache-control')
);
const noScript = await call('GET', null, 'secret-token', '?script=2020-01-01T09:00');
check(
  '無い枠は 404 not_found',
  noScript.status === 404 && noScript.json && noScript.json.error === 'not_found',
  `status=${noScript.status} / ${JSON.stringify(noScript.json)}`
);
const badSlot = await call('GET', null, 'secret-token', '?script=2026-12-10T9:00');
check(
  '枠の形が違えば 400 invalid_slot',
  badSlot.status === 400 && badSlot.json && badSlot.json.error === 'invalid_slot',
  `status=${badSlot.status} / ${JSON.stringify(badSlot.json)}`
);
check('アーカイブは 1 件も書き込まない', store.writes.length === writesBefore, String(store.writes.length - writesBefore));

/* --- 10. 一字一句の台本（kind='script'）の予約 --- */
const scriptPlanSlot = slotOf(nowMs + 3 * 60 * 60 * 1000);
const scriptPlan = await call('POST', {
  action: 'plan',
  slot: scriptPlanSlot,
  kind: 'script',
  scriptText: '  こんばんは。\r\n\r\n\r\n  今日は雨ですね。  ',
  theme: '無視される',
  brief: '無視される',
  message: '無視される',
});
check('台本の予約は 200', scriptPlan.status === 200, JSON.stringify(scriptPlan.json));
const savedPlan = store.plans.get(scriptPlanSlot) || {};
check(
  '台本の本文を script_text に保存する（改行は残す）',
  savedPlan.script_text === 'こんばんは。\n\n今日は雨ですね。',
  String(savedPlan.script_text)
);
check(
  '台本の予約はお題・ねらい・休止文を持たない',
  savedPlan.theme === null && savedPlan.brief === null && savedPlan.message === null,
  JSON.stringify(savedPlan)
);
check(
  '枠に台本の予約が付いて返る（本文つき）',
  (scriptPlan.json.slots || []).some(
    (row) =>
      row.slot === scriptPlanSlot &&
      row.plan &&
      row.plan.kind === 'script' &&
      row.plan.scriptText === 'こんばんは。\n\n今日は雨ですね。'
  )
);
check(
  '台本なしは 400',
  (await call('POST', { action: 'plan', slot: scriptPlanSlot, kind: 'script', scriptText: ' \n ' }))
    .status === 400
);
// 台本 → テーマに切り替えると、古い本文は残さない（取り違え防止）
await call('POST', { action: 'plan', slot: scriptPlanSlot, kind: 'theme', theme: '雨の日の珈琲豆' });
check(
  'テーマに切り替えると台本の本文は消える',
  store.plans.get(scriptPlanSlot).script_text === null,
  String(store.plans.get(scriptPlanSlot).script_text)
);

/* --- 11. 台本の消去（discard-script） --- */
const discardSlot = slotOf(nowMs + 5 * 60 * 60 * 1000);
store.scripts.push({ slot: discardSlot });
store.audio.push({ slot: discardSlot });
store.logs.push({
  slot: discardSlot,
  status: 'done',
  is_sponsor: 0,
  r2_mp3_key: `audio/${discardSlot}.mp3`,
  r2_meta_key: `meta/${discardSlot}.json`,
});

// 消す前は「台本あり・用意済み」で見えている
const beforeDiscard = await call('GET');
const beforeRow = (beforeDiscard.json.slots || []).find((row) => row.slot === discardSlot) || {};
check('消す前は hasGenerated = true', beforeRow.hasGenerated === true);
check('消す前は音声あり（ready）', beforeRow.ready === true);

check(
  '枠の形が違えば 400（消去）',
  (await call('POST', { action: 'discard-script', slot: '2026-12-10T9:00' })).json?.error ===
    'invalid_slot'
);
check(
  '始まった枠は 400（消去）',
  (await call('POST', { action: 'discard-script', slot: scriptSlot })).json?.error === 'slot_started'
);
check(
  '何も無い枠は 404（消去）',
  (await call('POST', { action: 'discard-script', slot: slotOf(nowMs + 7 * 60 * 60 * 1000) }))
    .json?.error === 'not_found'
);
const sponsorSlot = slotOf(nowMs + 6 * 60 * 60 * 1000);
store.sponsors.push({ target_slot: sponsorSlot });
store.scripts.push({ slot: sponsorSlot });
check(
  '案件枠は 400（消去）',
  (await call('POST', { action: 'discard-script', slot: sponsorSlot })).json?.error === 'sponsor_slot'
);
check('案件枠の台本は残す', store.scripts.some((row) => row.slot === sponsorSlot));

const discarded = await call('POST', { action: 'discard-script', slot: discardSlot });
check('消去は 200', discarded.status === 200, JSON.stringify(discarded.json));
const removed = (discarded.json.applied && discarded.json.applied.removed) || {};
check(
  '台本・音声・配信ログの行を消す',
  removed.script === true && removed.audio === true && removed.log === true,
  JSON.stringify(removed)
);
check(
  'R2 の音声と配信契約も消す',
  JSON.stringify(removed.files) ===
    JSON.stringify([`audio/${discardSlot}.mp3`, `meta/${discardSlot}.json`]),
  JSON.stringify(removed.files)
);
check(
  'R2 の削除が呼ばれている',
  store.deletedFiles.includes(`audio/${discardSlot}.mp3`) &&
    store.deletedFiles.includes(`meta/${discardSlot}.json`)
);
check(
  'D1 からも消えている',
  !store.scripts.some((row) => row.slot === discardSlot) &&
    !store.audio.some((row) => row.slot === discardSlot) &&
    !store.logs.some((row) => row.slot === discardSlot)
);
const afterDiscard = (discarded.json.slots || []).find((row) => row.slot === discardSlot) || {};
check(
  '消した後は「準備中」に戻る（hasGenerated / ready）',
  afterDiscard.hasGenerated === false && afterDiscard.ready === false,
  JSON.stringify(afterDiscard)
);
check(
  '消去の注意は枠プランの有無で変わる',
  (discarded.json.warnings || []).some((line) => line.includes('予約はありません')),
  JSON.stringify(discarded.json.warnings)
);

// 配信ログの行が無くても、slot_audio の mp3_key と meta/{slot}.json は消す
const audioOnlySlot = slotOf(nowMs + 8 * 60 * 60 * 1000);
store.audio.push({ slot: audioOnlySlot, mp3_key: `audio/${audioOnlySlot}.mp3` });
const audioOnly = await call('POST', { action: 'discard-script', slot: audioOnlySlot });
check('配信ログが無くても消せる（200）', audioOnly.status === 200, JSON.stringify(audioOnly.json));
check(
  'slot_audio の mp3_key から音声を消す',
  store.deletedFiles.includes(`audio/${audioOnlySlot}.mp3`)
);
check(
  '配信契約 meta/{slot}.json も消す',
  store.deletedFiles.includes(`meta/${audioOnlySlot}.json`)
);
check(
  '台本だけの枠でも removed が何を消したか返す',
  audioOnly.json?.applied?.removed?.audio === true &&
    audioOnly.json?.applied?.removed?.script === false &&
    audioOnly.json?.applied?.removed?.log === false,
  JSON.stringify(audioOnly.json?.applied)
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nadmin API checks passed');

