#!/usr/bin/env node
/* =========================================================
 * デバッグの台本 API（本番と別系統）のセルフテスト
 * ---------------------------------------------------------
 * `POST /internal/debug-track`（台本・声）と `GET /api/debug-track?id=…` を、
 * 偽の R2（メモリ上のオブジェクト）で通しで呼ぶ。
 *
 *   - Bearer 認証・メソッド制限・no-store
 *   - 台本は `debug/{id}/track.json`、声は `debug/{id}/voice.mp3` に置く
 *   - D1（env.DB）が無くても動く＝本番の台帳を読まない・書かない
 *   - 公開 API は `/api/current` と同じ形（status / audioUrl / events / cast）
 *   - 壊れた id・知らない id は 404、台本の無い id への音声は 404
 *
 * Pages Functions の型（PagesFunction）を使うので、CI と同じやり方で
 * 一度 JS に落としてから読み込む（package.json が "type": "module" のため、
 * 出力先に package.json を置いて CJS として扱わせる）。
 *
 *   npm run check:debug:api
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'debug-api');
const TOKEN = 'test-token';

execSync(
  'npx tsc functions/internal/debug-track.ts functions/api/debug-track.ts ' +
    'functions/internal/next-slot-config.ts ' +
    `--outDir "${OUT}" --target es2022 --module commonjs --moduleResolution node10 ` +
    '--skipLibCheck --strict --types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequest } = require(path.join(OUT, 'internal', 'debug-track.js'));
const { onRequestGet } = require(path.join(OUT, 'api', 'debug-track.js'));
// dryRun（デバッグの台本づくり）のキャスト選択と、本番（dryRun なし）の読み出し
const {
  debugCast,
  onRequest: onNextSlotConfig,
} = require(path.join(OUT, 'internal', 'next-slot-config.js'));

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}
const eq = (label, actual, expected) =>
  check(
    label,
    actual === expected,
    `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
  );

/* ---------------------------------------------------------
 * 偽の R2（put / get / head だけ）
 * ------------------------------------------------------- */
function makeBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options = {}) {
      const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
      objects.set(key, { body, httpMetadata: options.httpMetadata || {} });
    },
    async get(key) {
      const found = objects.get(key);
      if (!found) return null;
      return { text: async () => found.body.toString('utf8'), body: found.body };
    },
    async head(key) {
      const found = objects.get(key);
      if (!found) return null;
      return { size: found.body.length, httpMetadata: found.httpMetadata || {} };
    },
  };
}

const bucket = makeBucket();
// D1（env.DB）は**渡さない**。無くても動くことが「本番の台帳を読まない」証拠になる
const env = { BUCKET: bucket, INTERNAL_TOKEN: TOKEN };

function postJson(payload, { token = TOKEN } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return onRequest({
    request: new Request('https://example.test/internal/debug-track', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }),
    env,
  });
}

function postAudio(id, bytes, { token = TOKEN, contentType = 'audio/mpeg' } = {}) {
  const headers = { 'content-type': contentType };
  if (token) headers.authorization = `Bearer ${token}`;
  return onRequest({
    request: new Request(`https://example.test/internal/debug-track?id=${id}`, {
      method: 'POST',
      headers,
      body: bytes,
    }),
    env,
  });
}

const getTrack = (id) =>
  onRequestGet({
    request: new Request(`https://example.test/api/debug-track?id=${id}`),
    env,
  });

const TRACK = {
  label: '収録テスト',
  durationSec: 900,
  sceneNote: '夕方の窓際で話しています',
  cast: ['young_man', 'schoolgirl'],
  attributes: { young_man: '店員', schoolgirl: '女子高生' },
  lines: [
    { t: 12.5, speaker_id: 'young_man', text: '……ここ、静かでいいですね。' },
    { t: 16, speaker_id: 'schoolgirl', text: 'そうですね。' },
  ],
  se: [{ t: 30.2, sound: 'cup_put', label: 'カップを置く音' }],
};

/* ---------------------------------------------------------
 * 1. 認証・メソッド
 * ------------------------------------------------------- */
{
  const method = await onRequest({
    request: new Request('https://example.test/internal/debug-track'),
    env,
  });
  eq('GET は 405', method.status, 405);

  const anonymous = await postJson(TRACK, { token: '' });
  eq('トークン無しは 401', anonymous.status, 401);
  eq('トークン無しで保存しない', bucket.objects.size, 0);

  const badJson = await onRequest({
    request: new Request('https://example.test/internal/debug-track', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{',
    }),
    env,
  });
  eq('壊れた JSON は 400', badJson.status, 400);

  const noBucket = await onRequest({
    request: new Request('https://example.test/internal/debug-track', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{}',
    }),
    env: { INTERNAL_TOKEN: TOKEN },
  });
  eq('R2 が無ければ 503', noBucket.status, 503);
}

/* ---------------------------------------------------------
 * 2. 台本を保存する（D1 は使わない）
 * ------------------------------------------------------- */
let trackId = '';
{
  const empty = await postJson({ ...TRACK, lines: [] });
  eq('セリフが無ければ 400', empty.status, 400);

  const unknownSpeaker = await postJson({
    ...TRACK,
    lines: [{ t: 1, speaker_id: 'BAD ID', text: 'x' }],
  });
  eq('cast に無い話者は 400', unknownSpeaker.status, 400);

  // 話者 ID の形が正しければ cast は lines から補える（台本を手で書いたとき用）
  const derived = await postJson({
    ...TRACK,
    cast: [],
    lines: [{ t: 1, speaker_id: 'extra_guest', text: 'こんにちは' }],
    se: [],
  });
  eq('cast は lines から補える', derived.status, 200);
  eq('補った cast', (await derived.json()).cast.join(','), 'extra_guest');

  const unknownSound = await postJson({ ...TRACK, se: [{ t: 1, sound: 'nope' }] });
  eq('知らない効果音は 400', unknownSound.status, 400);

  const saved = await postJson(TRACK);
  eq('台本は 200', saved.status, 200);
  const body = await saved.json();
  check('id は dbg_…', /^dbg_[a-z0-9]{12}$/.test(String(body.id)), body.id);
  eq('台本のキーは debug/{id}/track.json', body.trackKey, `debug/${body.id}/track.json`);
  eq('台本の行数', body.lineCount, 2);
  check('no-store で返す', (saved.headers.get('cache-control') || '').includes('no-store'));
  trackId = String(body.id);

  const stored = bucket.objects.get(`debug/${trackId}/track.json`);
  check('R2 に台本が入る', Boolean(stored));
  const meta = JSON.parse(stored.body.toString('utf8'));
  eq('保存した version', meta.version, 1);
  eq('保存した尺', meta.durationSec, 900);
  eq('保存した cast', meta.cast.join(','), 'young_man,schoolgirl');
  eq('保存した効果音', meta.se.length, 1);
}

/* ---------------------------------------------------------
 * 3. 声（生の audio/*）を置く
 * ------------------------------------------------------- */
{
  const badId = await postAudio('dbg_short', 'x');
  eq('形の違う id は 400', badId.status, 400);

  const missing = await postAudio('dbg_000000000000', 'audio-bytes');
  eq('台本の無い id は 404', missing.status, 404);

  const empty = await postAudio(trackId, Buffer.alloc(0));
  eq('空の音声は 400', empty.status, 400);

  const saved = await postAudio(trackId, Buffer.from('fake-mp3-bytes'));
  eq('声は 200', saved.status, 200);
  const body = await saved.json();
  eq('声のキーは debug/{id}/voice.mp3', body.audioKey, `debug/${trackId}/voice.mp3`);
  eq('保存したバイト数', body.bytes, 'fake-mp3-bytes'.length);
  const stored = bucket.objects.get(`debug/${trackId}/voice.mp3`);
  check('R2 に声が入る', Boolean(stored));
  eq('声の content-type', stored.httpMetadata.contentType, 'audio/mpeg');
}

/* ---------------------------------------------------------
 * 4. 公開 API（/api/current と同じ形）
 * ------------------------------------------------------- */
{
  const notFound = await getTrack('dbg_000000000000');
  eq('知らない id は 404', notFound.status, 404);

  const broken = await getTrack('../../secret');
  eq('壊れた id は 404', broken.status, 404);

  bucket.objects.set('debug/dbg_999999999999/track.json', {
    body: Buffer.from('{', 'utf8'),
    httpMetadata: {},
  });
  const invalid = await getTrack('dbg_999999999999');
  eq('壊れた台本は 500', invalid.status, 500);

  const response = await getTrack(trackId);
  eq('台本は 200', response.status, 200);
  check('no-store で返す', (response.headers.get('cache-control') || '').includes('no-store'));
  const payload = await response.json();
  eq('status は live', payload.status, 'live');
  eq('slot は debug-<id>', payload.slot, `debug-${trackId}`);
  eq('startOffsetSec は 0', payload.startOffsetSec, 0);
  eq(
    '音声は /api/media 経由',
    payload.audioUrl.endsWith(`/api/media/debug/${trackId}/voice.mp3`),
    true
  );
  check(
    'audioUrl は絶対 URL',
    String(payload.audioUrl).startsWith('https://example.test/'),
    payload.audioUrl
  );
  eq('cast の名前は属性名', payload.cast.map((member) => member.name).join(','), '店員,女子高生');
  eq('sceneNote', payload.sceneNote, '夕方の窓際で話しています');
  eq('イベント数（セリフ 2 + 効果音 1）', payload.events.length, 3);
  eq('1 行目の話者', payload.events[0].speaker, '店員');
  eq('1 行目の遅延（先頭から 12.5 秒）', payload.events[0].delayMs, 12500);
  eq('効果音の種類', payload.events[2].type, 'sfx');
  eq('効果音の字幕', payload.events[2].text.includes('カップ'), true);
  eq('本番の PR 表記は無し', payload.prLabel, null);

  // 声が無い台本は audioUrl を返さない（プレイヤーは字幕だけになる）
  const withoutAudio = await postJson({ ...TRACK, label: 'no-audio' });
  const noAudioId = String((await withoutAudio.json()).id);
  const silent = await (await getTrack(noAudioId)).json();
  eq('声が無ければ audioUrl は null', silent.audioUrl, null);

  // 効果音どうしが近い台本（修正前に保存された台本）でも、同時に鳴らさない。
  // 後ろの効果音だけをずらし、セリフの時刻（音声の基準）は動かさない。
  // 間隔は generate.py の RETIME_SE_MIN_GAP_SEC と同じ 0.8 秒（check_timeline.py が一致を検証）。
  const closeSfx = await postJson({
    ...TRACK,
    label: 'close-sfx',
    lines: [{ t: 1, speaker_id: 'young_man', text: '……ここ、静かでいいですね。' }],
    se: [
      { t: 5.0, sound: 'cup_put', label: 'カップを置く音' },
      { t: 5.1, sound: 'page_turn', label: 'ページをめくる音' },
    ],
  });
  const closeSfxId = String((await closeSfx.json()).id);
  const closePayload = await (await getTrack(closeSfxId)).json();
  eq('近い効果音も 3 件そろう', closePayload.events.length, 3);
  eq('1 行目は動かさない（1.0 秒）', closePayload.events[0].delayMs, 1000);
  eq('1 つ目の効果音はそのまま（5.0 秒）', closePayload.events[1].delayMs, 4000);
  eq('2 つ目の効果音は 0.8 秒後へずらす', closePayload.events[2].delayMs, 800);
}

/* ---------------------------------------------------------
 * dryRun のキャスト指定（デバッグの台本づくり）
 * ------------------------------------------------------- */
{
  const pool = ['young_man', 'office_man', 'plain_woman', 'calm_woman', 'elder_man'].map((id) => ({
    id,
  }));
  const ids = (rows) => (rows === null ? 'null' : rows.map((row) => row.id).join(','));
  eq('キャスト指定はその人だけ（並び順も指定どおり）', ids(debugCast(pool, undefined, ['calm_woman', 'plain_woman'])), 'calm_woman,plain_woman');
  eq('キャスト指定は人数より優先', ids(debugCast(pool, 2, ['plain_woman'])), 'plain_woman');
  eq('キャストの重複は 1 人にまとめる', ids(debugCast(pool, undefined, ['plain_woman', 'plain_woman'])), 'plain_woman');
  eq('人数だけの指定は先頭から N 人', ids(debugCast(pool, 2)), 'young_man,office_man');
  eq('どちらも無ければ全員', ids(debugCast(pool, undefined)), 'young_man,office_man,plain_woman,calm_woman,elder_man');
  eq('知らない id は null（400 にする）', ids(debugCast(pool, undefined, ['nobody'])), 'null');
  eq('形の違う id は null', ids(debugCast(pool, undefined, ['Plain Woman'])), 'null');
  eq('5 人は null', ids(debugCast(pool, undefined, ['young_man', 'office_man', 'plain_woman', 'calm_woman', 'elder_man'])), 'null');
  eq('空の配列は人数の指定に戻す', ids(debugCast(pool, 3, [])), 'young_man,office_man,plain_woman');
}

/* ---------------------------------------------------------
 * dryRun のキャスト指定が本番（dryRun なし）を巻き込まない
 * ---------------------------------------------------------
 * 2026-12-24 の「キャストの指定」で、`dryRun` でない本番の要求も
 * `dryRunCast` が null になるため 400 `invalid_cast` で返っていた
 * （本番の生成が丸ごと止まる）。ここでは偽の D1 でエンドポイントを
 * 実際に呼び、本番は 200 で返ること・400 になるのは dryRun の
 * 壊れた指定だけであることを固定する。
 */
{
  const character = (id, name) => ({
    id,
    display_name: name,
    gender: 'other',
    age_group: 'adult',
    role_hint: null,
    attribute_hint: null,
    voicevox_speaker_id: 11,
    voicevox_style_id: 0,
    voicevox_credit_name: null,
    speed_scale: 1,
    intonation_scale: 1,
    volume_scale: 1,
    persona_prompt: null,
  });
  const CHARACTERS = [character('young_man', '若い男性'), character('plain_woman', '親しみやすい女性')];

  /** 偽の D1（読みは空・書きは記録だけ。characters だけ返す） */
  function makeDb() {
    const writes = [];
    const prepare = (sql) => {
      const statement = {
        bind() {
          return statement;
        },
        async first() {
          return null;
        },
        async all() {
          if (/FROM characters/i.test(sql)) return { results: CHARACTERS };
          return { results: [] };
        },
        async run() {
          writes.push(sql.replace(/\s+/g, ' ').trim());
          return { success: true };
        },
      };
      return statement;
    };
    return { db: { prepare }, writes };
  }

  async function callConfig(body) {
    const made = makeDb();
    const response = await onNextSlotConfig({
      request: new Request('https://example.test/internal/next-slot-config', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env: { INTERNAL_TOKEN: TOKEN, DB: made.db },
    });
    return { status: response.status, payload: await response.json(), writes: made.writes };
  }

  const live = await callConfig({ slot: '2026-12-25T10:00' });
  eq('本番（dryRun なし）は 200（invalid_cast にしない）', live.status, 200);
  eq('本番の応答は ok', live.payload.ok, true);
  eq('本番は dryRun: false', live.payload.dryRun, false);
  eq('本番の durationMode は scenario', live.payload.durationMode, 'scenario');
  check(
    '本番は台帳を確保する（broadcast_logs へ書く）',
    live.writes.some((sql) => /INSERT INTO broadcast_logs/i.test(sql)),
    JSON.stringify(live.writes)
  );
  check(
    '本番もキャストが返る',
    Array.isArray(live.payload.cast) && live.payload.cast.length >= 1,
    JSON.stringify(live.payload.cast)
  );

  const broken = await callConfig({ dryRun: true, slot: '2026-12-25T10:00', cast: ['nobody'] });
  eq('dryRun の知らないキャストは 400', broken.status, 400);
  eq('dryRun の知らないキャストは invalid_cast', broken.payload.error, 'invalid_cast');
  eq('dryRun は台帳を書かない', broken.writes.length, 0);

  const chosen = await callConfig({ dryRun: true, slot: '2026-12-25T10:00', cast: ['plain_woman'] });
  eq('dryRun のキャスト指定は 200', chosen.status, 200);
  eq('dryRun は指定した人だけ', chosen.payload.cast.map((row) => row.id).join(','), 'plain_woman');
  eq('dryRun は dryRun: true', chosen.payload.dryRun, true);
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\ndebug track api checks passed');
