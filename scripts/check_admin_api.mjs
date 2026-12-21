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
 *   - テストモード（test-mode）: 公開は入店不可（/api/current は maintenance）だが、
 *     生成・配信は通常どおり（再生位置を消さず進める）。停止を押すと停止が優先
 *   - 再開予定の検証（過去・解除予定なしは 400）
 *   - 枠のテーマ予約／休止／取消（過去の枠・31 日より先は 400）
 *   - アーカイブ（過去の台本）: GET ?archive=<日数> の一覧（台本がある回だけ・配信時間の
 *     新しい順）と GET ?script=<ID> の本文（形が違えば 400、無ければ 404。読むだけで書き込まない）
 *   - GET ?scripts=<ID>,<ID>,…（まとめ読み）: 要求した順・無い枠は落とす・重複は 1 回・
 *     上限 24 枠（超えれば 400 too_many_slots）。1 日分の書き出しで 429 にしないため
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
  `npx tsc functions/internal/admin.ts functions/api/current.ts --outDir "${OUT}" --target es2022 ` +
    '--lib es2022 --module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequest } = require(path.join(OUT, 'internal', 'admin.js'));
const { onRequestGet: currentOnRequestGet } = require(path.join(OUT, 'api', 'current.js'));

/* ---------------------------------------------------------
 * 偽の D1（メモリ上のテーブル）
 * ------------------------------------------------------- */
const JST = 9 * 60 * 60 * 1000;
const nowMs = Date.now();
/** epoch ms → slot（`YYYY-MM-DDTHH:MM` / JST。分単位） */
const slotOf = (ms) => {
  const jst = new Date(ms + JST);
  const pad = (value) => String(value).padStart(2, '0');
  return `${jst.toISOString().slice(0, 13)}:${pad(jst.getUTCMinutes())}`;
};
const currentSlot = slotOf(nowMs);
// 予約テスト用の枠。再生位置（プレイヘッド）より前の枠は流し終わりなので未定に出ないため、
// 偽 D1 に用意した用意済みの枠（+10h）より後ろに置く。
const soonSlot = slotOf(nowMs + 18 * 60 * 60 * 1000);
/** 予想配信開始時刻の 1 分後（キュー末尾の次に作る回） */
const nextSlotOf = (slot) => slotOf(Date.parse(`${slot}:00Z`) - JST + 60 * 1000);

const store = {
  configs: new Map(),
  plans: new Map(),
  logs: [],
  sponsors: [],
  scripts: [],
  audio: [],
  failures: [],
  writes: [],
  deletedFiles: [],
};
/** true の間、air_started_at 列が無い古い DB を模す（アーカイブの読み直し確認用） */
let oldDbWithoutAirStartedAt = false;

function query(sql, params) {
  // 古い DB（air_started_at 列が無い）を模す
  if (oldDbWithoutAirStartedAt && sql.includes('air_started_at')) {
    throw new Error('no such column: air_started_at');
  }
  // 公開 API（/api/current）が読むキャスト
  if (sql.includes('FROM characters')) {
    return [{ id: 'char-1', display_name: 'マリィ', voicevox_credit_name: 'マリィ' }];
  }
  // 再生できる枠（playhead-store の loadAirCandidates）。JOIN あり／なしの 2 形
  if (sql.includes('FROM broadcast_logs b') && sql.includes("b.status = 'done'")) {
    const [from] = params;
    const limit = Number(params[params.length - 1]) || 400;
    const scriptBySlot = new Map(store.scripts.map((row) => [row.slot, row]));
    return store.logs
      .filter((row) => row.slot >= from && row.status === 'done' && row.r2_mp3_key)
      .sort((a, b) => (a.slot < b.slot ? -1 : 1))
      .slice(0, limit)
      .map((row) => ({
        slot: row.slot,
        cast_ids: row.cast_ids ?? null,
        is_sponsor: row.is_sponsor ?? 0,
        r2_mp3_key: row.r2_mp3_key,
        r2_meta_key: row.r2_meta_key ?? null,
        log_duration_sec: row.duration_sec ?? null,
        completed_at: row.completed_at ?? null,
        script_duration_sec: scriptBySlot.get(row.slot)?.duration_sec ?? null,
      }));
  }
  if (sql.includes('FROM broadcast_logs')) {
    // テールの未確定行（stock-store の readTailRow）
    if (sql.includes("WHERE status IN ('pending', 'failed')")) {
      const [from] = params;
      const limit = Number(params[params.length - 1]) || 40;
      return store.logs
        .filter((row) => (row.status === 'pending' || row.status === 'failed') && row.slot >= from)
        .sort((a, b) => (a.slot < b.slot ? -1 : 1))
        .slice(0, limit)
        .map((row) => ({
          slot: row.slot,
          status: row.status,
          error_code: row.error_code ?? null,
          attempts: row.attempts ?? null,
          failed_at_s: row.completed_at ? Math.floor(Date.parse(row.completed_at) / 1000) : null,
          now_s: Math.floor(Date.now() / 1000),
        }));
    }
    // 1 枠だけ見る（WHERE slot = ?）
    if (/WHERE slot = \?/.test(sql)) return store.logs.filter((row) => row.slot === params[0]);
    // 期間で絞る（slot >= ? AND slot <= ?）
    if (/slot >= \? AND slot <= \?/.test(sql)) {
      const [from, to] = params;
      const rows = store.logs.filter((row) => row.slot >= from && row.slot <= to);
      // 古い DB を模すときは、列が無いので air_started_at を落として返す
      return oldDbWithoutAirStartedAt
        ? rows.map(({ air_started_at: _airStartedAt, ...row }) => row)
        : rows;
    }
    // 先頭から読む（admin の readLogRows: slot >= ? ORDER BY slot ASC LIMIT 400）
    const [from] = params;
    const limit = Number(params[params.length - 1]) || 400;
    return store.logs
      .filter((row) => row.slot >= from)
      .sort((a, b) => (a.slot < b.slot ? -1 : 1))
      .slice(0, limit);
  }
  if (sql.includes('FROM slot_audio')) {
    return store.audio.filter((row) => row.slot === params[0]);
  }
  if (sql.includes('FROM slot_scripts')) {
    if (/WHERE slot = \?/.test(sql)) return store.scripts.filter((row) => row.slot === params[0]);
    // 複数本まとめて（admin）: WHERE slot IN (?, ?, …)
    if (/WHERE slot IN \(/.test(sql)) {
      const wanted = new Set(params);
      return store.scripts.filter((row) => wanted.has(row.slot));
    }
    // アーカイブの件数（admin）: COUNT(*) AS count WHERE slot >= ? AND slot <= ?
    if (/SELECT COUNT\(\*\) AS count/.test(sql)) {
      const [from, to] = params;
      return [{ count: store.scripts.filter((row) => row.slot >= from && row.slot <= to).length }];
    }
    if (/slot >= \? AND slot <= \?/.test(sql)) {
      const [from, to, limit] = params;
      const rows = store.scripts
        .filter((row) => row.slot >= from && row.slot <= to)
        .sort((a, b) => (a.slot < b.slot ? 1 : -1));
      // アーカイブの一覧（admin）: ORDER BY slot DESC LIMIT ?
      return /ORDER BY slot DESC LIMIT/.test(sql) ? rows.slice(0, Number(limit) || rows.length) : rows;
    }
    // admin: slot >= ? LIMIT 400
    const [from] = params;
    const limit = Number(params[params.length - 1]) || 400;
    return store.scripts
      .filter((row) => row.slot >= from)
      .sort((a, b) => (a.slot < b.slot ? -1 : 1))
      .slice(0, limit);
  }
  if (sql.includes('FROM slot_plans')) {
    const active = [...store.plans.values()]
      .filter((row) => row.is_active === 1)
      .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1));
    // 予約の適用（stock-store）: target_slot <= ?
    if (/target_slot <= \?/.test(sql)) {
      const [to] = params;
      const limit = Number(params[params.length - 1]) || 200;
      return active.filter((row) => row.target_slot <= to).slice(0, limit);
    }
    // 一覧（admin）: target_slot >= ? ORDER BY target_slot ASC LIMIT ?
    if (/target_slot >= \?/.test(sql)) {
      const [from] = params;
      const limit = Number(params[params.length - 1]) || 200;
      return active.filter((row) => row.target_slot >= from).slice(0, limit);
    }
    return active;
  }
  if (sql.includes('FROM sponsor_schedules')) {
    const sponsors = store.sponsors.filter((row) => row.is_active !== 0);
    const toRow = (row) => ({
      target_slot: row.target_slot,
      r2_mp3_key: row.r2_mp3_key ?? null,
      r2_json_key: row.r2_json_key ?? null,
      pr_label: row.pr_label ?? null,
      is_active: row.is_active ?? 1,
    });
    // 再生できる案件枠（playhead-store）: target_slot >= ? ORDER BY target_slot ASC LIMIT ?
    if (/WHERE target_slot >= \? ORDER BY target_slot ASC LIMIT/.test(sql)) {
      const [from] = params;
      const limit = Number(params[params.length - 1]) || 400;
      return sponsors
        .filter((row) => row.target_slot >= from)
        .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1))
        .slice(0, limit)
        .map(toRow);
    }
    // 予約の適用（stock-store）: is_active = 1 AND target_slot <= ? ORDER BY target_slot ASC LIMIT ?
    if (/target_slot <= \?/.test(sql)) {
      const [to] = params;
      const limit = Number(params[params.length - 1]) || 200;
      return sponsors
        .filter((row) => row.target_slot <= to)
        .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1))
        .slice(0, limit)
        .map(toRow);
    }
    // 1 枠だけ見る（WHERE target_slot = ? AND is_active = 1）
    if (/WHERE target_slot = \?/.test(sql)) {
      return sponsors.filter((row) => row.target_slot === params[0]).map(toRow);
    }
    // 一覧（admin）: is_active = 1 AND target_slot >= ? ORDER BY target_slot ASC
    if (/target_slot >= \?/.test(sql)) {
      const [from] = params;
      return sponsors
        .filter((row) => row.target_slot >= from)
        .sort((a, b) => (a.target_slot < b.target_slot ? -1 : 1))
        .map(toRow);
    }
    return sponsors.map(toRow);
  }
  if (sql.includes('FROM generation_failures')) {
    // 新しい順（created_at DESC, id DESC）で LIMIT 件
    const limit = Number(params[0]) || store.failures.length;
    return [...store.failures]
      .sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
        return (b.id || 0) - (a.id || 0);
      })
      .slice(0, limit);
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
  } else if (sql.startsWith('UPDATE broadcast_logs SET air_started_at = ?')) {
    // recordAirStarted: 最初に記録された実配信開始だけを残す
    const row = store.logs.find((item) => item.slot === params[1]);
    if (row && row.air_started_at == null) row.air_started_at = params[0];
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

/* --- 1c. 生成失敗の履歴（generation_failures） --- */
const failureSlot = slotOf(nowMs + 12 * 60 * 60 * 1000);
store.failures.push({
  id: 1,
  slot: failureSlot,
  error_code: 'quality_blocked',
  error_detail: '別れの挨拶が合計 6 回（一番多い「お気をつけて」が 4 回）',
  attempts: 2,
  created_at: '2026-12-10 05:30:00', // UTC → JST は 12/10 14:30
});
store.failures.push({
  id: 2,
  slot: failureSlot,
  error_code: 'gemini_quota_day',
  error_detail: null,
  attempts: null,
  created_at: '2026-12-10 06:00:00', // 新しい順で先頭に来る
});

/* --- 1d. 生成失敗だけの枠は配信キューに出さない（2026-12-17） --- */
// 失敗枠は再生されずスキップされるので、配信キューに積み上げない（理由は
// `failures` の履歴）。台本がある失敗枠（TTS で落ちた等、キューから操作できる）は残す。
const failedOnlySlot = slotOf(nowMs + 13 * 60 * 60 * 1000);
store.logs.push({
  slot: failedOnlySlot,
  status: 'failed',
  is_sponsor: 0,
  r2_mp3_key: null,
  duration_sec: null,
  error_code: 'quality_blocked',
  error_detail: '別れの挨拶「お気をつけて」を 1 回使っている（締めの挨拶で尺を増やしている）',
});
const failedScriptSlot = slotOf(nowMs + 14 * 60 * 60 * 1000);
store.scripts.push({ slot: failedScriptSlot, duration_sec: 600 });
store.logs.push({
  slot: failedScriptSlot,
  status: 'failed',
  is_sponsor: 0,
  r2_mp3_key: null,
  duration_sec: null,
  error_code: 'tts_failed',
  error_detail: '音声の合成に失敗しました',
});

// 台本だけの枠（壁時計より先・再生位置より手前）: 未定に残る側の枠
const scriptOnlySlot = slotOf(nowMs + 16 * 60 * 60 * 1000);
store.scripts.push({ slot: scriptOnlySlot, duration_sec: 900 });

/* --- 2. 状態の読み取り --- */
const initial = await call('GET');
check('GET は 200', initial.status === 200, JSON.stringify(initial.json));
check('現在の枠（再生中の回）を返す', initial.json.currentSlot === durationLogSlot, initial.json.currentSlot);
check(
  'スロットの候補は中身のある回と予約から作る（固定の 48 枠ではない）',
  Array.isArray(initial.json.slots) && initial.json.slots.length > 0,
  String((initial.json.slots || []).length)
);
check(
  '枠の長さ（slotMinutes）は返さない（30 分の格子をやめた）',
  initial.json.slotMinutes === undefined,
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
  await (async () => {
    await call('POST', { action: 'plan', slot: durationScriptSlot, kind: 'theme', theme: '尺の確認' });
    const withPlan = await call('GET');
    const row = (withPlan.json.slots || []).find((item) => item.slot === durationScriptSlot) || {};
    await call('POST', { action: 'cancel-plan', slot: durationScriptSlot });
    return row.durationSec === 1234;
  })(),
  '台本の duration_sec = 1234'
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
  initialSlot(failedOnlySlot).durationSec === null,
  JSON.stringify(initialSlot(failedOnlySlot).durationSec)
);
const failures = initial.json.failures || [];
check(
  '生成失敗の履歴を新しい順で返す',
  failures.length === 2 && failures[0].errorCode === 'gemini_quota_day',
  JSON.stringify(failures)
);
check(
  '生成失敗の履歴に枠・理由・試行回数・JST の記録時刻を返す',
  failures[1] &&
    failures[1].slot === failureSlot &&
    failures[1].errorCode === 'quality_blocked' &&
    failures[1].errorDetail.startsWith('別れの挨拶が合計 6 回') &&
    failures[1].attempts === 2 &&
    failures[1].createdAtLabel === '12/10 14:30' &&
    typeof failures[1].label === 'string' &&
    failures[1].label.length > 0,
  JSON.stringify(failures[1])
);
check(
  '生成失敗の履歴が無いときも failures は空配列（旧い DB でも 500 にしない）',
  Array.isArray(initial.json.failures),
  JSON.stringify(initial.json.failures)
);

/* --- 2b. いま流している回（プレイヘッド）と再生予定 --- */
// 保存された基準が無ければ「いまの枠以降で最初に用意できた回」が「いま」始まる
// （用意済みは durationLogSlot（+10h・1450 秒）と durationBothSlot（+11h・1845 秒））
const air0 = initial.json.air || {};
check(
  'いま流している回を返す（air.status = live）',
  air0.status === 'live' && air0.kind === 'program' && air0.slot === durationLogSlot,
  JSON.stringify(air0)
);
check(
  '再生は枠の頭ではなく「流し始めた時刻」から（尺は mp3 の実測）',
  typeof air0.startMs === 'number' &&
    air0.endMs === air0.startMs + 1450 * 1000 &&
    air0.durationSec === 1450 &&
    typeof air0.elapsedSec === 'number',
  JSON.stringify(air0)
);
check(
  '再生中の枠は airing = true・再生予定＝実開始時刻',
  initialSlot(durationLogSlot).airing === true &&
    initialSlot(durationLogSlot).airStartMs === air0.startMs &&
    initialSlot(durationLogSlot).airEndMs === air0.endMs,
  JSON.stringify(initialSlot(durationLogSlot))
);
check(
  '次の回は前の回の終わりから始まる（枠の頭に揃えない）',
  initialSlot(durationBothSlot).airing === false &&
    initialSlot(durationBothSlot).airStartMs === air0.endMs &&
    initialSlot(durationBothSlot).airEndMs === air0.endMs + 1845 * 1000,
  JSON.stringify(initialSlot(durationBothSlot))
);
check(
  '用意がまだの枠は再生予定を返さない（airStartMs = null）',
  initialSlot(failedOnlySlot).airStartMs === null && initialSlot(failedOnlySlot).airEndMs === null,
  JSON.stringify(initialSlot(failedOnlySlot))
);

/* --- 2c. 配信キューの表示リスト（30 分の空枠は入れない） --- */
const initialQueue = initial.json.queue || [];
check(
  'キューは「開始予定あり（再生中→次）→未定（テールの未確定）」の順で返す',
  initialQueue.length === 3 &&
    initialQueue[0].slot === durationLogSlot &&
    initialQueue[0].scheduled === true &&
    initialQueue[0].airing === true &&
    initialQueue[0].airStartMs === air0.startMs &&
    initialQueue[1].slot === durationBothSlot &&
    initialQueue[1].scheduled === true &&
    initialQueue[1].airStartMs === air0.endMs &&
    initialQueue[2].slot === failedOnlySlot &&
    initialQueue[2].scheduled === false &&
    initialQueue[2].airStartMs === null &&
    initialQueue[2].logStatus === 'failed',
  JSON.stringify(
    initialQueue.map((row) => ({
      slot: row.slot,
      scheduled: row.scheduled,
      airing: row.airing,
      airStartMs: row.airStartMs,
    }))
  )
);
check(
  '再生位置より前の枠・台本だけの枠は未定に出さない',
  !initialQueue.some((row) => row.slot === durationScriptSlot) &&
    !initialQueue.some((row) => row.slot === scriptOnlySlot),
  JSON.stringify(initialQueue.map((row) => row.slot))
);
check(
  '空の枠はキューに入れない（中身のある回と未確定の行だけ）',
  !initialQueue.some((row) => row.slot === currentSlot) &&
    initialQueue.every(
      (row) =>
        row.scheduled === true ||
        Boolean(row.plan) ||
        row.logStatus === 'pending' ||
        row.logStatus === 'failed'
    ),
  JSON.stringify(initialQueue.map((row) => row.slot))
);
check(
  '生成失敗のテール行は未定に残し、理由を返す（画面側で落とせる）',
  initialSlot(failedOnlySlot).logStatus === 'failed' &&
    initialSlot(failedOnlySlot).errorCode === 'quality_blocked' &&
    typeof initialSlot(failedOnlySlot).errorDetail === 'string' &&
    initialSlot(failedOnlySlot).errorDetail.includes('別れの挨拶'),
  JSON.stringify(initialSlot(failedOnlySlot))
);
check(
  'テールは最初の未確定行だけ（2 件目の失敗枠はキューに積まない）',
  !initialQueue.some((row) => row.slot === failedScriptSlot),
  JSON.stringify(initialQueue.map((row) => row.slot))
);
check(
  '並びの区分（scheduled / beyondHorizon）はキューの行だけに付ける',
  initialSlot(durationLogSlot).scheduled === undefined &&
    initialQueue[0].beyondHorizon === false &&
    initialQueue[2].beyondHorizon === false,
  JSON.stringify({
    slotScheduled: initialSlot(durationLogSlot).scheduled,
    queueBeyond: initialQueue.map((row) => row.beyondHorizon),
  })
);

// 保存された基準（broadcast_playhead）があるとき: 経過はその時刻から数える
const playheadStartedAtMs = nowMs - 5 * 60 * 1000; // 5 分前に流し始めた
store.configs.set(
  'broadcast_playhead',
  JSON.stringify({ slot: durationLogSlot, startedAtMs: playheadStartedAtMs })
);
const writesBeforeAir = store.writes.length;
const aired = await call('GET');
const air1 = aired.json.air || {};
const airedRow = (aired.json.slots || []).find((row) => row.slot === durationLogSlot) || {};
check(
  '保存された基準の時刻をそのまま使う（枠の頭ではない）',
  air1.status === 'live' &&
    air1.startMs === playheadStartedAtMs &&
    airedRow.airing === true &&
    airedRow.airStartMs === playheadStartedAtMs,
  JSON.stringify({ air1, airedRow })
);
check(
  '経過秒は流し始めた時刻から数える（5 分 = 300 秒）',
  air1.elapsedSec >= 300 && air1.elapsedSec <= 302,
  String(air1.elapsedSec)
);
check(
  '次の回は再生中の回の終わりから（180 秒後の遅れも尺でつながる）',
  (aired.json.slots || []).find((row) => row.slot === durationBothSlot).airStartMs ===
    playheadStartedAtMs + 1450 * 1000,
  JSON.stringify((aired.json.slots || []).find((row) => row.slot === durationBothSlot))
);
check(
  '再生位置は D1 に書き戻さない（読むだけ）',
  !store.writes
    .slice(writesBeforeAir)
    .some((write) => String(write.params?.[0] ?? '').includes('broadcast_playhead')),
  JSON.stringify(store.writes.slice(writesBeforeAir).map((write) => write.params))
);

// 公開 API は再生中の枠の実配信開始（air_started_at）を残す。
// すでに保存済みの基準（列を足す前に始まっていた枠）も、初回アクセスで 1 回だけ補完する。
const liveCurrent = await callCurrent(0);
const liveLog = store.logs.find((row) => row.slot === durationLogSlot) || {};
check(
  '/api/current は再生中の枠の実配信開始を air_started_at に記録する',
  liveCurrent.status === 200 &&
    liveCurrent.json?.status === 'live' &&
    liveLog.air_started_at === new Date(playheadStartedAtMs).toISOString(),
  JSON.stringify({ status: liveCurrent.json?.status, air_started_at: liveLog.air_started_at })
);

// 用意済みの回をすべて消化したら準備中（次に開く枠を返す）
store.configs.set(
  'broadcast_playhead',
  JSON.stringify({ slot: durationBothSlot, startedAtMs: nowMs - 2000 * 1000 })
);
const waitingAir = await call('GET');
const air2 = waitingAir.json.air || {};
check(
  '消化しきったら準備中（次に作る回＝テールの未確定行を返す）',
  air2.status === 'pending' &&
    air2.slot === null &&
    air2.startMs === null &&
    air2.elapsedSec === null &&
    air2.waitingSlot === failedOnlySlot,
  JSON.stringify({ air2, expectedWaiting: failedOnlySlot })
);
check(
  '準備中はどの枠も airing にしない',
  (waitingAir.json.slots || []).every((row) => row.airing !== true),
  JSON.stringify((waitingAir.json.slots || []).filter((row) => row.airing === true))
);
check(
  '準備中（流せる回が無い）のときは、キューに開始予定ありの行が無い',
  Array.isArray(waitingAir.json.queue) &&
    waitingAir.json.queue.length > 0 &&
    waitingAir.json.queue.every((row) => row.scheduled === false && row.airStartMs === null),
  JSON.stringify((waitingAir.json.queue || []).map((row) => `${row.slot}:${row.scheduled}`))
);
check(
  '再生位置より前の枠は未定に出さない（流し終わった音声ありの枠を残さない）',
  !(waitingAir.json.queue || []).some(
    (row) => row.slot === durationLogSlot || row.slot === durationScriptSlot
  ),
  JSON.stringify(
    (waitingAir.json.queue || []).map((row) => `${row.slot}:${row.scheduled}:${row.ready}`)
  )
);
check(
  'テールの未確定行は未定に残る（scheduled=false）',
  (waitingAir.json.queue || []).some((row) => row.slot === failedOnlySlot && !row.scheduled),
  JSON.stringify((waitingAir.json.queue || []).map((row) => row.slot))
);

// 基準が消えた（discard 等）ときは、いまの枠以降の最初の用意済みから始め直す
store.configs.delete('broadcast_playhead');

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
check(
  '停止中はキューに開始予定ありの行が無い（すべて未定にまとめる）',
  Array.isArray(stop.json.queue) &&
    stop.json.queue.every((row) => row.scheduled === false && row.airStartMs === null),
  JSON.stringify((stop.json.queue || []).map((row) => `${row.slot}:${row.scheduled}`))
);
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

/* --- 4d. テストモード（表は入店不可・裏は生成も配信も通常どおり） --- */
check('テストモードは通常は切っている', initial.json.testMode.active === false);
const testPlayhead = JSON.stringify({
  slot: durationLogSlot,
  startedAtMs: nowMs - 5 * 60 * 1000,
});
store.configs.set('broadcast_playhead', testPlayhead);
const writesBeforeTestMode = store.writes.length;
const testModeOn = await call('POST', { action: 'test-mode', mode: 'on' });
check('テストモード開始は 200', testModeOn.status === 200, JSON.stringify(testModeOn.json));
check('test_mode = true を書く', store.configs.get('test_mode') === 'true');
check('状態に反映される', testModeOn.json.testMode.active === true);
check('公開の停止（maintenance）は変わらない', testModeOn.json.maintenance.active === false);
check(
  'テストモード中も裏の配信は止めない（air は live・キューに開始予定あり）',
  testModeOn.json.air.status === 'live' &&
    testModeOn.json.air.slot === durationLogSlot &&
    testModeOn.json.air.startMs === nowMs - 5 * 60 * 1000 &&
    (testModeOn.json.queue || []).some((row) => row.scheduled === true && row.airing === true),
  JSON.stringify({
    air: testModeOn.json.air,
    queue: (testModeOn.json.queue || []).map((row) => [row.slot, row.scheduled]),
  })
);
check(
  'テストモードは再生位置（broadcast_playhead）を消さない・変えない',
  store.configs.get('broadcast_playhead') === testPlayhead &&
    !store.writes
      .slice(writesBeforeTestMode)
      .some((write) => String(write.params?.[0] ?? '').includes('broadcast_playhead')),
  JSON.stringify(store.writes.slice(writesBeforeTestMode).map((write) => write.params))
);
const testModeGet = await call('GET');
check(
  'GET（読み取り）でもテストモード中は配信の状態をそのまま返す',
  testModeGet.json.testMode.active === true &&
    testModeGet.json.air.status === 'live' &&
    testModeGet.json.air.startMs === nowMs - 5 * 60 * 1000,
  JSON.stringify({ testMode: testModeGet.json.testMode, air: testModeGet.json.air })
);

// 停止（公開ページの停止）を押したら停止が優先（配信も止まる）。解除するとテストモードに戻る
const stopDuringTest = await call('POST', { action: 'maintenance', mode: 'on' });
check(
  'テストモード中に停止すると停止が優先（air は maintenance・開始予定なし）',
  stopDuringTest.json.maintenance.active === true &&
    stopDuringTest.json.air.status === 'maintenance' &&
    Array.isArray(stopDuringTest.json.queue) &&
    stopDuringTest.json.queue.every((row) => row.scheduled === false),
  JSON.stringify({
    air: stopDuringTest.json.air,
    queue: (stopDuringTest.json.queue || []).map((row) => row.scheduled),
  })
);
check('停止を押してもテストモードの設定は残る', store.configs.get('test_mode') === 'true');
check(
  'テストモード中に停止したことを注意で返す',
  (stopDuringTest.json.warnings || []).some((line) => line.includes('テストモード')),
  JSON.stringify(stopDuringTest.json.warnings)
);
const stopOffDuringTest = await call('POST', { action: 'maintenance', mode: 'off' });
check(
  '停止を解除するとテストモードに戻る（maintenance=false・testMode=true・配信は live）',
  stopOffDuringTest.json.maintenance.active === false &&
    stopOffDuringTest.json.testMode.active === true &&
    stopOffDuringTest.json.air.status === 'live',
  JSON.stringify({
    maintenance: stopOffDuringTest.json.maintenance,
    testMode: stopOffDuringTest.json.testMode,
    air: stopOffDuringTest.json.air,
  })
);
check(
  'テストモードの未知のモードは 400',
  (await call('POST', { action: 'test-mode', mode: 'toggle' })).status === 400
);
const testModeOff = await call('POST', { action: 'test-mode', mode: 'off' });
check('テストモード終了は 200', testModeOff.status === 200, JSON.stringify(testModeOff.json));
check('キーを消して既定へ戻す', store.configs.get('test_mode') === undefined);
check('状態に反映される（終了）', testModeOff.json.testMode.active === false);
check(
  '終了の注意を返す',
  (testModeOff.json.warnings || []).some((line) => line.includes('テストモードを終えました')),
  JSON.stringify(testModeOff.json.warnings)
);

// 停止中に「テストモードを始める」を押したら、停止を解除してテストモードへ切り替える
const stopForSwitch = await call('POST', {
  action: 'maintenance',
  mode: 'on',
  message: '* 停止中 *',
  until: new Date(nowMs + 60 * 60 * 1000).toISOString(),
});
check(
  '切り替え確認用に停止した（再開予定つき）',
  stopForSwitch.status === 200 &&
    stopForSwitch.json.maintenance.active === true &&
    store.configs.get('maintenance_mode') === 'true' &&
    store.configs.has('maintenance_until'),
  JSON.stringify(stopForSwitch.json.maintenance)
);
const switchToTest = await call('POST', { action: 'test-mode', mode: 'on' });
check(
  '停止中にテストモードを始めると停止を解除して切り替える（maintenance=false・testMode=true・再開予定も消える）',
  switchToTest.status === 200 &&
    switchToTest.json.maintenance.active === false &&
    switchToTest.json.testMode.active === true &&
    store.configs.get('test_mode') === 'true' &&
    !store.configs.has('maintenance_mode') &&
    !store.configs.has('maintenance_until') &&
    switchToTest.json.air.status === 'live',
  JSON.stringify({
    maintenance: switchToTest.json.maintenance,
    testMode: switchToTest.json.testMode,
    air: switchToTest.json.air,
    warnings: switchToTest.json.warnings,
  })
);
check(
  '店内アナウンスは残す（公開ページの文面はそのまま使える）',
  store.configs.get('maintenance_message') === '* 停止中 *',
  store.configs.get('maintenance_message')
);
check(
  '停止を解除して切り替えたことを注意で返す',
  (switchToTest.json.warnings || []).some((line) =>
    line.includes('停止を解除してテストモードに切り替えました')
  ),
  JSON.stringify(switchToTest.json.warnings)
);
const switchOff = await call('POST', { action: 'test-mode', mode: 'off' });
check(
  '切り替え確認のあと片付け（終了）',
  switchOff.status === 200 && store.configs.get('test_mode') === undefined
);
store.configs.delete('maintenance_message');
store.configs.delete('broadcast_playhead');

/* --- 4e. 公開 API（/api/current）: テストモードは表だけ閉じて配信は進める --- */
// 保存済みの店内アナウンスと、次の枠へ進む再生位置を用意する
store.configs.set('test_mode', 'true');
store.configs.set('maintenance_message', '* テスト中のお知らせ *');
store.configs.delete('maintenance_mode');
store.configs.delete('maintenance_until');
const currentStartAtMs = nowMs - 1500 * 1000; // durationLogSlot（1450 秒）を越えて次へ進む位置
store.configs.set(
  'broadcast_playhead',
  JSON.stringify({ slot: durationLogSlot, startedAtMs: currentStartAtMs })
);

/**
 * /api/current を呼ぶ。snapshot は 5 秒メモ化されるので、Date.now をずらして
 * 別のスナップショットを読む（shift は呼ぶたびに増やす）。
 */
async function callCurrent(shiftMs) {
  const realNow = Date.now;
  Date.now = () => realNow() + shiftMs;
  try {
    const request = new Request('https://example.com/api/current', { method: 'GET' });
    const response = await currentOnRequestGet({ request, env: makeEnv() });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, headers: response.headers };
  } finally {
    Date.now = realNow;
  }
}

const currentTest = await callCurrent(6000);
check('/api/current のテストモードは 200', currentTest.status === 200, JSON.stringify(currentTest.json));
check(
  'テストモード中は公開に maintenance（入店不可）を返し、音声・イベントを渡さない',
  currentTest.json?.status === 'maintenance' &&
    currentTest.json.audioUrl === null &&
    Array.isArray(currentTest.json.events) &&
    currentTest.json.events.length === 0 &&
    currentTest.json.resumeLabel === null,
  JSON.stringify(currentTest.json)
);
check(
  '店内アナウンスは停止と同じもの（設定した一文）を出す',
  currentTest.json?.message === '* テスト中のお知らせ *',
  JSON.stringify(currentTest.json?.message)
);
check(
  '公開向けの応答は no-store（テストモードの切り替えを残さない）',
  currentTest.headers.get('cache-control') === 'no-store',
  currentTest.headers.get('cache-control')
);
check(
  '裏では配信が進む（再生位置が次の枠へ書き戻される）',
  store.configs.get('broadcast_playhead') ===
    JSON.stringify({ slot: durationBothSlot, startedAtMs: currentStartAtMs + 1450 * 1000 }),
  store.configs.get('broadcast_playhead')
);
const nextAirLog = store.logs.find((row) => row.slot === durationBothSlot) || {};
check(
  '次の枠へ進んだときも実配信開始（air_started_at）を記録する',
  nextAirLog.air_started_at === new Date(currentStartAtMs + 1450 * 1000).toISOString(),
  String(nextAirLog.air_started_at)
);
check('テストモードは再生位置を消さない（次も続きから）', store.configs.has('broadcast_playhead'));

// 停止（maintenance_mode）を押している間は停止が優先（再生位置を消して止める）
store.configs.set('maintenance_mode', 'true');
const currentStopped = await callCurrent(12000);
check(
  '停止中はテストモードでも停止が優先（再生位置を消す）',
  currentStopped.json?.status === 'maintenance' &&
    currentStopped.json.audioUrl === null &&
    store.configs.get('broadcast_playhead') === undefined,
  JSON.stringify({
    status: currentStopped.json?.status,
    playhead: store.configs.get('broadcast_playhead'),
  })
);

// テストモードを終えると通常の配信に戻る（入店できる）
store.configs.delete('maintenance_mode');
store.configs.delete('test_mode');
const currentNormal = await callCurrent(18000);
check(
  'テストモードを終えると通常の配信に戻る（live・音声 URL あり）',
  currentNormal.json?.status === 'live' &&
    typeof currentNormal.json.audioUrl === 'string' &&
    currentNormal.json.audioUrl.includes(`audio/${durationBothSlot}.mp3`),
  JSON.stringify({ status: currentNormal.json?.status, audioUrl: currentNormal.json?.audioUrl })
);
store.configs.delete('broadcast_playhead');
store.configs.delete('maintenance_message');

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
  '音声がまだ無い予約はキューの末尾に「未定」で入る（scheduled=false・airStartMs=null）',
  (() => {
    const queue = plan.json.queue || [];
    const row = queue.find((item) => item.slot === soonSlot) || {};
    const scheduledCount = queue.filter((item) => item.scheduled === true).length;
    const index = queue.findIndex((item) => item.slot === soonSlot);
    return (
      row.scheduled === false &&
      row.beyondHorizon === false &&
      row.airStartMs === null &&
      row.plan?.kind === 'theme' &&
      index >= scheduledCount &&
      index >= 0 &&
      queue.slice(scheduledCount).every((item) => item.scheduled === false)
    );
  })(),
  JSON.stringify((plan.json.queue || []).map((row) => `${row.slot}:${row.scheduled}`))
);

// 24 時間より先の予約も、同じ末尾のまとまりに「24時間より先」として入る
const farSlot = slotOf(nowMs + 30 * 60 * 60 * 1000);
const farPlan = await call('POST', {
  action: 'plan',
  slot: farSlot,
  kind: 'theme',
  theme: '先の予約',
});
const farQueue = farPlan.json.queue || [];
const farRow = farQueue.find((row) => row.slot === farSlot) || {};
check(
  '24 時間より先の予約は末尾に「24時間より先」（scheduled=false・beyondHorizon=true）で入る',
  farPlan.status === 200 &&
    farRow.scheduled === false &&
    farRow.beyondHorizon === true &&
    farRow.ready === false &&
    farRow.airStartMs === null &&
    farRow.plan?.kind === 'theme' &&
    farQueue.length > 0 &&
    farQueue[farQueue.length - 1].slot === farSlot,
  JSON.stringify(farQueue.map((row) => `${row.slot}:${row.scheduled}:${row.beyondHorizon}`))
);
await call('POST', { action: 'cancel-plan', slot: farSlot });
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
// `/api/current` が書く実配信開始（air_started_at）は管理 API の書き込みではないので除く
const adminWrites = store.writes.filter(
  (write) => !write.sql.startsWith('UPDATE broadcast_logs SET air_started_at = ?')
);
const tables = new Set(
  adminWrites.map((write) => {
    const matched = /(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/.exec(write.sql);
    return matched ? matched[1] : 'unknown';
  })
);
check(
  '書き込み先は 2 テーブルだけ',
  [...tables].every((table) => table === 'system_configs' || table === 'slot_plans'),
  [...tables].join(',')
);

/* --- 9. 過去の台本（アーカイブ）は配信時間順の一覧・読むだけ --- */
// 1 時間前（台本あり・配信済み）/ 3 時間前（台本あり・生成失敗）/ 2 時間前（休止のみ・台本なし）/ 5 日前（3 日より古い）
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
store.logs.push({
  slot: scriptSlot,
  status: 'done',
  is_sponsor: 0,
  duration_sec: 3512,
  air_started_at: '2026-12-10T01:05:30.000Z',
});
store.logs.push({ slot: failSlot, status: 'failed', is_sponsor: 0, duration_sec: null });
// 台本はできたが音声で失敗した回（一覧には「生成失敗」で出る）
store.scripts.push({
  slot: failSlot,
  cast_ids: JSON.stringify([]),
  attributes_json: null,
  scene_note: null,
  line_count: 2,
  sfx_count: 0,
  duration_sec: 90,
  source: 'llm',
  created_at: '2026-12-10 00:30:00',
  updated_at: '2026-12-10 00:30:00',
  lines_json: '[]',
  se_json: '[]',
});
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
const archiveReadStartMs = Date.now();
const archive = await call('GET', null, 'secret-token', '?archive=3');
const archiveReadEndMs = Date.now();
check('アーカイブ一覧は 200', archive.status === 200, JSON.stringify(archive.json));
const list = (archive.json && archive.json.archive) || {};
const rows = list.scripts || [];
check('日数をそのまま返す', list.days === 3, String(list.days));
check('一覧に読み込み時刻を付ける', typeof list.nowLabel === 'string' && list.nowLabel.length > 0, list.nowLabel);
check('期間の起点（fromSlot）を返す', typeof list.fromSlot === 'string', String(list.fromSlot));
check(
  'no-store（一覧）',
  archive.headers.get('cache-control') === 'no-store, max-age=0',
  archive.headers.get('cache-control')
);
check(
  '配信時間の新しい順に返す',
  rows.length > 1 && rows.every((row, index) => index === 0 || rows[index - 1].slot > row.slot),
  rows.map((row) => row.slot).join(',')
);
const scriptRow = rows.find((row) => row.slot === scriptSlot) || {};
check('行数・効果音の数を返す', scriptRow.lineCount === 4 && scriptRow.sfxCount === 1);
check('長さは配信ログで補う', scriptRow.durationSec === 3512, String(scriptRow.durationSec));
check(
  '出演（属性名）と場面を返す',
  (scriptRow.cast || []).join('・') === 'こはる・みなみ' && scriptRow.sceneNote === '窓際の席で雨の話',
  `${(scriptRow.cast || []).join('・')} / ${scriptRow.sceneNote}`
);
check('配信済みが分かる', scriptRow.logStatus === 'done' && scriptRow.isSponsor === false);
check(
  '配信時間のラベルを返す',
  typeof scriptRow.label === 'string' && scriptRow.label.includes('時') && scriptRow.startMs > 0,
  `${scriptRow.label} / ${scriptRow.startMs}`
);
check(
  '実配信開始（記録済み）を時刻とラベルで返す',
  scriptRow.airStartedAtRecorded === true &&
    scriptRow.airStartedAtMs === Date.parse('2026-12-10T01:05:30.000Z') &&
    scriptRow.airStartedAtLabel === '2026年12月10日 10時05分',
  `${scriptRow.airStartedAtRecorded} / ${scriptRow.airStartedAtMs} / ${scriptRow.airStartedAtLabel}`
);
const failRow = rows.find((row) => row.slot === failSlot) || {};
check('生成失敗も状態で分かる', failRow.logStatus === 'failed' && failRow.lineCount === 2);
check(
  '実配信開始の記録が無い回は読み込み時刻を暫定値として返す',
  failRow.airStartedAtRecorded === false &&
    failRow.airStartedAtMs >= archiveReadStartMs &&
    failRow.airStartedAtMs <= archiveReadEndMs &&
    typeof failRow.airStartedAtLabel === 'string' &&
    failRow.airStartedAtLabel.includes('時'),
  `${failRow.airStartedAtRecorded} / ${failRow.airStartedAtMs} / ${failRow.airStartedAtLabel}`
);
check(
  '休止・台本なしの回は一覧に出さない（枠の格子を数えない）',
  !rows.some((row) => row.slot === restSlot) && rows.length === 2,
  rows.map((row) => row.slot).join(',')
);
check(
  '件数と打ち切りを返す',
  list.total === rows.length && list.truncated === false,
  `total=${list.total} / truncated=${list.truncated}`
);
check(
  '一覧に本文を載せない',
  !('lines' in scriptRow) && !('attributes' in scriptRow) && !('se' in scriptRow)
);
check('日数より古い台本は出ない', !rows.some((row) => row.slot === oldSlot));
check(
  '日数は 30 日で頭打ち',
  (await call('GET', null, 'secret-token', '?archive=999')).json.archive.days === 30
);
check(
  '読めない日数は既定の 3 日',
  (await call('GET', null, 'secret-token', '?archive=abc')).json.archive.days === 3
);

// air_started_at 列が無い古い DB でも、従来の列だけで読んで暫定表示にする（500 にしない）
oldDbWithoutAirStartedAt = true;
let archiveOldDb;
try {
  archiveOldDb = await call('GET', null, 'secret-token', '?archive=3');
} finally {
  oldDbWithoutAirStartedAt = false;
}
const oldDbScriptRow =
  ((archiveOldDb.json && archiveOldDb.json.archive && archiveOldDb.json.archive.scripts) || []).find(
    (row) => row.slot === scriptSlot
  ) || {};
check(
  'air_started_at 列が無い古い DB でもアーカイブを読める（読み込み時刻で暫定）',
  archiveOldDb.status === 200 &&
    oldDbScriptRow.airStartedAtRecorded === false &&
    oldDbScriptRow.airStartedAtMs > 0,
  `status=${archiveOldDb.status} / ${JSON.stringify(oldDbScriptRow.airStartedAtMs)}`
);

const one = await call('GET', null, 'secret-token', `?script=${encodeURIComponent(scriptSlot)}`);
check('台本 1 本は 200', one.status === 200, JSON.stringify(one.json));
const script = (one.json && one.json.script) || {};
check('本文（lines）を返す', Array.isArray(script.lines) && script.lines.length === 4);
check('効果音（se）を返す', Array.isArray(script.se) && script.se.length === 1);
check('話者名の対応（attributes）を返す', script.attributes && script.attributes.koharu === 'こはる');
check('出演を属性名で返す', JSON.stringify(script.cast) === JSON.stringify(['こはる', 'みなみ']));
check(
  '行数・長さを返す（尺が無い台本は下限 60 秒で補う）',
  script.lineCount === 4 && script.durationSec === 60,
  String(script.durationSec)
);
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

// まとめて取得（?scripts=<枠>,<枠>…）: 1 日分の書き出しで 1 本ずつ取ると 429 になるため
const batchSlots = [scriptSlot, '2020-01-01T09:00'];
const many = await call('GET', null, 'secret-token', `?scripts=${encodeURIComponent(batchSlots.join(','))}`);
const manyScripts = (many.json && many.json.scripts) || [];
check(
  'まとめて取得は 200 で、ある枠だけ返す（無い枠は落とす）',
  many.status === 200 &&
    many.json &&
    many.json.ok === true &&
    manyScripts.length === 1 &&
    manyScripts[0].slot === scriptSlot,
  `status=${many.status} / ${JSON.stringify((many.json && many.json.scripts || []).map((row) => row.slot))}`
);
check(
  'まとめて取得も 1 本ずつと同じ形（行・効果音・出演・話者名）',
  Array.isArray(manyScripts[0] && manyScripts[0].lines) &&
    manyScripts[0].lines.length === 4 &&
    Array.isArray(manyScripts[0].se) &&
    manyScripts[0].se.length === 1 &&
    JSON.stringify(manyScripts[0].cast) === JSON.stringify(['こはる', 'みなみ']) &&
    manyScripts[0].attributes.koharu === 'こはる',
  JSON.stringify(manyScripts[0] && manyScripts[0].cast)
);
const ordered = await call(
  'GET',
  null,
  'secret-token',
  `?scripts=${encodeURIComponent([oldSlot, scriptSlot].join(','))}`
);
check(
  'まとめて取得は要求した順に返す（重複は 1 回）',
  ordered.status === 200 &&
    JSON.stringify(((ordered.json && ordered.json.scripts) || []).map((row) => row.slot)) ===
      JSON.stringify([oldSlot, scriptSlot]),
  JSON.stringify(((ordered.json && ordered.json.scripts) || []).map((row) => row.slot))
);
const dupBatch = await call(
  'GET',
  null,
  'secret-token',
  `?scripts=${encodeURIComponent([scriptSlot, scriptSlot].join(','))}`
);
check(
  '同じ枠を並べても 1 本だけ返す',
  dupBatch.status === 200 && ((dupBatch.json && dupBatch.json.scripts) || []).length === 1,
  JSON.stringify(((dupBatch.json && dupBatch.json.scripts) || []).length)
);
const badBatch = await call(
  'GET',
  null,
  'secret-token',
  `?scripts=${encodeURIComponent([scriptSlot, '2026-12-10T9:00'].join(','))}`
);
check(
  'まとめて取得でも形が違う枠があれば 400 invalid_slot',
  badBatch.status === 400 && badBatch.json && badBatch.json.error === 'invalid_slot',
  `status=${badBatch.status} / ${JSON.stringify(badBatch.json)}`
);
const emptyBatch = await call('GET', null, 'secret-token', '?scripts=');
check(
  '空の ?scripts= は 400 invalid_slot',
  emptyBatch.status === 400 && emptyBatch.json && emptyBatch.json.error === 'invalid_slot',
  `status=${emptyBatch.status} / ${JSON.stringify(emptyBatch.json)}`
);
// 上限は 48 枠（1 日分 ≈ 120 本をまとめて取り切れる大きさ。画面は 24 本ずつ呼ぶ）
const tooManySlots = Array.from({ length: 49 }, (_, index) =>
  slotOf(nowMs - (index + 1) * 30 * 60 * 1000)
);
const tooManyBatch = await call(
  'GET',
  null,
  'secret-token',
  `?scripts=${encodeURIComponent(tooManySlots.join(','))}`
);
check(
  '上限を超えた ?scripts= は 400 too_many_slots',
  tooManyBatch.status === 400 && tooManyBatch.json && tooManyBatch.json.error === 'too_many_slots',
  `status=${tooManyBatch.status} / ${JSON.stringify(tooManyBatch.json)}`
);
// 上限ちょうどの 48 枠に台本を置いて、まとめて取り切れることを見る
for (const slot of tooManySlots.slice(0, 48)) store.scripts.push({ slot });
const maxBatch = await call(
  'GET',
  null,
  'secret-token',
  `?scripts=${encodeURIComponent(tooManySlots.slice(0, 48).join(','))}`
);
check(
  '上限ちょうど（48 枠）の ?scripts= は 200',
  maxBatch.status === 200 && maxBatch.json && maxBatch.json.ok === true,
  `status=${maxBatch.status} / ${JSON.stringify(maxBatch.json && maxBatch.json.error)}`
);
check(
  '上限ちょうどでも 48 枠ぶんの配列を返す（要求した順）',
  Array.isArray(maxBatch.json && maxBatch.json.scripts) &&
    maxBatch.json.scripts.length === 48 &&
    maxBatch.json.scripts[0].slot === tooManySlots[0] &&
    maxBatch.json.scripts[47].slot === tooManySlots[47],
  JSON.stringify(((maxBatch.json && maxBatch.json.scripts) || []).length)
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
  '消した後は候補から消える（hasGenerated / ready が付かない）',
  !afterDiscard.hasGenerated && !afterDiscard.ready,
  JSON.stringify(afterDiscard)
);
check(
  '消去の応答は 200 で warnings を配列で返す',
  Array.isArray(discarded.json.warnings),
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

