#!/usr/bin/env node
/* =========================================================
 * 一時停止／再開のセルフテスト
 * ---------------------------------------------------------
 * 音声は R2 で 1 日ほどで削除され、枠は 1 時間で切り替わる。長い一時停止のあとに
 * 「止めた位置」から鳴らすと、消えた音声・前の枠に戻ってしまう。そのため
 *   - 60 秒以上の停止、または停止した枠と違う枠になっていたら取り直す
 *   - 停止中は枠の切り替え・メンテナンスの見直しを止める
 *   - 再開時は resumeAtLiveEdge → startStream でライブ位置へ戻す
 * を固定する。純粋関数 shouldResyncAfterPause は app.js からそのまま評価する。
 *
 *   npm run check:pause
 * ========================================================= */

import fs from 'node:fs';

const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const engine = fs
  .readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

let failed = 0;
const ok = (label, extra = '') => console.log(`[OK] ${label}${extra ? ' = ' + extra : ''}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};

const constMatch = app.match(/const PAUSE_RESYNC_AFTER_MS = (\d+) \* (\d+);/);
const fnMatch = app.match(/function shouldResyncAfterPause\([\s\S]*?\n {2}\}\n/);

if (!constMatch || !fnMatch) {
  ng('実装が見つからない', 'PAUSE_RESYNC_AFTER_MS / shouldResyncAfterPause が必要');
  process.exit(1);
}
const PAUSE_RESYNC_AFTER_MS = Number(constMatch[1]) * Number(constMatch[2]);
const shouldResyncAfterPause = new Function(
  [`const PAUSE_RESYNC_AFTER_MS = ${PAUSE_RESYNC_AFTER_MS};`, fnMatch[0], 'return shouldResyncAfterPause;'].join('\n')
)();

const cases = [
  ['30 秒・同じ枠は続きから', 30 * 1000, '2026-12-07T10:00', '2026-12-07T10:00', false],
  ['60 秒・同じ枠は取り直す', 60 * 1000, '2026-12-07T10:00', '2026-12-07T10:00', true],
  ['30 秒でも枠が変わったら取り直す', 30 * 1000, '2026-12-07T10:00', '2026-12-07T11:00', true],
  ['枠が無いとき（mock）は時間だけで判定', 30 * 1000, null, null, false],
  ['枠が無くても 60 秒なら取り直す', 60 * 1000, null, null, true],
];
for (const [label, ms, pausedSlot, liveSlot, expected] of cases) {
  const actual = shouldResyncAfterPause(ms, pausedSlot, liveSlot);
  if (actual === expected) ok(label);
  else ng(label, `actual=${actual} expected=${expected}`);
}

// 停止中は枠の見直しを止める
const recheck = app.match(/async function recheckNow\(\) \{[\s\S]*?\n {2}\}/);
if (recheck && /if \(state\.paused\) return;/.test(recheck[0])) ok('recheckNow は停止中に何もしない');
else ng('recheckNow の停止ガード', 'state.paused の早期 return が無い');

// 再開は取り直してから startStream へ
const resume = app.match(/async function resumeAtLiveEdge\(\) \{[\s\S]*?\n {2}\}/);
if (!resume) {
  ng('resumeAtLiveEdge が無い', '長い停止からライブ位置へ戻す関数が必要');
} else {
  if (/fetchCurrentStream\(\)/.test(resume[0]) && /startStream\(payload\)/.test(resume[0])) {
    ok('resumeAtLiveEdge は取り直して startStream へ戻す');
  } else {
    ng('resumeAtLiveEdge の中身', 'fetchCurrentStream → startStream が必要');
  }
  if (/audio\.silence\(/.test(resume[0])) ok('再開時に止めた位置の音を消す');
  else ng('再開時の無音化', 'audio.silence() が無い');
}

// setPaused(false) が長い停止で resumeAtLiveEdge を呼ぶ
const setPaused = app.match(/function setPaused\(paused\) \{[\s\S]*?\n {2}\}/);
if (setPaused && /resumeAtLiveEdge\(\)/.test(setPaused[0]) && /shouldResyncAfterPause\(/.test(setPaused[0])) {
  ok('setPaused は長い停止で取り直す');
} else {
  ng('setPaused の分岐', 'shouldResyncAfterPause → resumeAtLiveEdge が無い');
}

// 枠切り替えで音声 URL を差し替えたあとに鳴らし直す
if (/audio\.resumeTracks\(600\)/.test(app)) ok('startStream は音声を鳴らし直す');
else ng('startStream の再開', 'audio.resumeTracks(600) が無い（URL 差し替え後に音が止まる）');

if (/resumeTracks\(fadeMs\) \{/.test(engine)) ok('audio-engine に resumeTracks がある');
else ng('resumeTracks の実装', 'audio-engine.js に resumeTracks(fadeMs) が必要');

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\npause checks passed');
