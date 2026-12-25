#!/usr/bin/env node
/* =========================================================
 * 画面オフ（スマホのロック中・背面タブ）でも枠の変わり目を越えて続ける仕組みのセルフテスト
 * ---------------------------------------------------------
 * 2026-12 の試聴: スマホの画面を消していると、**枠（シーン）の変わり目で再生が止まる**。
 * 原因は 2 つあった。
 *
 *   1. 枠の切り替えは `setTimeout` で次の枠を取りに行っていた。画面が消えている間は
 *      タイマーが凍結される（iOS は JS の実行ごと止まる）ため、次の枠を取りに行けない。
 *   2. 会話の音量フェードは `requestAnimationFrame` で動かしている。画面が消えると
 *      rAF が止まり、前の枠の終わりに 0 まで絞った会話が次の枠でも 0 のまま鳴る。
 *
 * ここでは次を固定する。
 *   ・画面が隠れている間は、フェードを待たずに目標音量へ合わせる（`_fade`）
 *   ・会話が最後まで鳴り切った（`ended`）ら app.js へ知らせる（`onDialogueEnded`）
 *   ・鳴っている音源の `timeupdate` を 1 秒に 1 回へ間引いて心拍にする（`onMediaTick`）
 *   ・app.js は画面が隠れている間、その心拍で枠を越えたかを確かめ、次の枠へ繋ぐ
 *   ・「画面オフでも続ける」（`state.backgroundPlay`・既定オン）がオフなら進めない
 *   ・次の枠がまだ無い（生成待ち）ときは間隔を空けて叩き直す（通信を増やさない）
 *   ・取得できない（mock）ときは本番の状態を上書きせず、告知にもしない
 *   ・画面を戻したとき（visibilitychange）にいまの枠へ追いつく
 *   ・音量パネルのスイッチ（#seated-toggle-background）と設定の保存が配線されている
 *
 *   npm run check:background
 * ========================================================= */

import fs from 'node:fs';

// =========================================================
// A. エンジン（audio-engine.js）
// =========================================================

// --- DOM の Audio とタイマーをスタブする（check_slot_end_fade と同じ方法） ---
class FakeAudio extends EventTarget {
  constructor(src) {
    super();
    this._src = src || '';
    this.paused = true;
    this.currentTime = 0;
    this.duration = 180;
    this.volume = 1;
    this.loop = false;
    this.preload = 'auto';
    this.readyState = 2;
  }

  get src() {
    return this._src;
  }

  set src(value) {
    this._src = value;
  }

  getAttribute(name) {
    return name === 'src' ? this._src : null;
  }

  play() {
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }

  load() {}
}

let now = 0;
const timers = [];
const fakeSetTimeout = (fn, ms) => {
  const timer = { at: now + Math.max(0, Number(ms) || 0), fn, cancelled: false };
  timers.push(timer);
  return timer;
};
const fakeClearTimeout = (timer) => {
  if (timer) timer.cancelled = true;
};
const advance = (ms) => {
  now += ms;
  for (;;) {
    const due = timers
      .filter((timer) => !timer.cancelled && timer.at <= now)
      .sort((a, b) => a.at - b.at)[0];
    if (!due) return;
    due.cancelled = true;
    due.fn();
  }
};

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

const win = {
  Audio: FakeAudio,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  requestAnimationFrame: () => {}, // フェードの最終値は setTimeout 側で確定する
  document: { hidden: false }, // 画面が見えている状態から始める
  console: { warn: () => {} },
};
globalThis.window = win;
globalThis.Audio = FakeAudio;
console.warn = () => {};

await import('../public/js/audio-engine.js');
const engine = win.cafeAudio;

const near = (a, b) => Math.abs(a - b) < 0.001;
// 枠の終わりのフェードの長さ（audio-engine.js の SLOT_FADE_OUT_MS = 1.5 秒）
const FADE_MS = 1500;

/** 着席中・会話と環境音が鳴っている状態にする（前のテストの予約は捨てる） */
function seatWithTracks(dialogueUrl) {
  timers.length = 0;
  engine._slotFadeOut = false;
  engine.state.seated = true;
  engine.state.paused = false;
  engine.state.muted = false;
  engine.state.voiceEnabled = true;
  engine.state.ambienceEnabled = true;
  engine.state.voiceLevel = 0.8;
  engine.state.ambienceLevel = 0.3;
  engine._entranceDone = true;
  engine._unlocked = true;
  engine.setAmbienceSource(null);
  engine.setDialogueSource(dialogueUrl || 'audio/slot-a.mp3', 0);
  engine.dialogue.currentTime = 10;
  engine.dialogue.ended = false;
  engine.dialogue.paused = false;
  engine.ambience.paused = false;
  engine.dialogue.volume = engine.voiceGain;
  engine.ambience.volume = engine.ambienceGain;
}

// --- A1. 会話が鳴り切ったら（ended）app.js へ知らせる ---
seatWithTracks();
engine.dialogue.currentTime = engine.dialogue.duration; // 最後まで鳴り切った
let endedCalls = 0;
engine.onDialogueEnded = () => {
  endedCalls += 1;
};
engine.dialogue.dispatchEvent(new Event('ended'));
check('会話の ended で onDialogueEnded が呼ばれる', endedCalls === 1, `calls=${endedCalls}`);
check('鳴り切ったあとは会話が終端（残り 0）', engine.dialogueRemainingMs() === 0, `left=${engine.dialogueRemainingMs()}`);
engine.onDialogueEnded = null;
engine.dialogue.dispatchEvent(new Event('ended'));
check('受け皿が無いときは何も起きない（例外にしない）', true);

// --- A2. メディアの心拍（timeupdate → onMediaTick を 1 秒に 1 回へ間引く） ---
seatWithTracks();
const realDateNow = Date.now;
let fakeNow = 5000000;
Date.now = () => fakeNow;
const tickTimes = [];
engine.onMediaTick = (at) => tickTimes.push(at);
engine._mediaTickAt = 0;

engine.dialogue.dispatchEvent(new Event('timeupdate'));
engine.ambience.dispatchEvent(new Event('timeupdate'));
engine.dialogue.dispatchEvent(new Event('timeupdate'));
check('同じ秒の中の timeupdate はまとめる（1 秒に 1 回）', tickTimes.length === 1, `calls=${tickTimes.length}`);
check('心拍には時刻が付く', tickTimes[0] === fakeNow, `at=${tickTimes[0]}`);
fakeNow += 999;
engine.ambience.dispatchEvent(new Event('timeupdate'));
check('1 秒に満たないうちは渡さない', tickTimes.length === 1, `calls=${tickTimes.length}`);
fakeNow += 1;
engine.ambience.dispatchEvent(new Event('timeupdate'));
check('1 秒経ったら次を渡す', tickTimes.length === 2, `calls=${tickTimes.length}`);
engine.onMediaTick = null;
engine.ambience.dispatchEvent(new Event('timeupdate'));
check('受け皿が無いときは何も起きない（例外にしない）', true);
Date.now = realDateNow;

// --- A3. 画面が隠れている間はフェードを待たずに目標音量へ合わせる ---
win.document.hidden = true;
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
check(
  '画面オフでは枠の終わりのフェードを待たずに 0 になる（rAF が止まっても絞れる）',
  near(engine.dialogue.volume, 0),
  `volume=${engine.dialogue.volume}`
);
check(
  '環境音は絞らない（そのまま）',
  near(engine.ambience.volume, engine.ambienceGain),
  `volume=${engine.ambience.volume} expect=${engine.ambienceGain}`
);
advance(FADE_MS + 500);
check('タイマーが来ても同じ（二重に絞らない）', near(engine.dialogue.volume, 0), `volume=${engine.dialogue.volume}`);

// 次の枠へ差し替えたとき、画面オフのままでも会話の音量が戻る
// （rAF が止まっていると 0 のまま鳴り、次の枠が聞こえない＝ロック中に止まったように聞こえる）
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
engine.setDialogueSource('audio/slot-b.mp3', 0);
engine.dialogue.paused = true;
engine.dialogue.currentTime = 0;
timers.length = 0;
engine.resumeTracks(600);
check(
  '画面オフのまま次の枠の会話が元の音量になる（待たずに）',
  near(engine.dialogue.volume, engine.voiceGain),
  `volume=${engine.dialogue.volume} expect=${engine.voiceGain}`
);
check(
  '環境音も元の音量（待たずに）',
  near(engine.ambience.volume, engine.ambienceGain),
  `volume=${engine.ambience.volume} expect=${engine.ambienceGain}`
);
check('タイマーを待たずに確定している（予約が残らない）', timers.length === 0, `timers=${timers.length}`);

// 画面が見えているときは従来どおり rAF / setTimeout で滑らかに動かす
win.document.hidden = false;
seatWithTracks();
engine.dialogue.volume = 1;
timers.length = 0;
engine.fadeOutSlotEnd(FADE_MS);
check('（前提）画面が見えているときはフェード中（すぐには 0 にしない）', engine.dialogue.volume > 0.5, `volume=${engine.dialogue.volume}`);
check('（前提）フェードの確定用タイマーが積まれる', timers.length > 0, `timers=${timers.length}`);
advance(FADE_MS + 200);
check('タイマーで最終音量になる（従来どおり）', near(engine.dialogue.volume, 0), `volume=${engine.dialogue.volume}`);

// =========================================================
// B. app.js の配線（呼び忘れ・止め忘れの防止）
// =========================================================
const appSource = fs
  .readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const engineSource = fs
  .readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const guide = fs.readFileSync(new URL('../public/guide.html', import.meta.url), 'utf8');

check(
  'エンジン: 会話に ended の受け口がある',
  /this\.dialogue\.addEventListener\('ended', \(\) => \{[\s\S]{0,120}onDialogueEnded/.test(engineSource)
);
check(
  'エンジン: 会話と環境音の timeupdate が心拍になる',
  /this\.dialogue\.addEventListener\('timeupdate'[\s\S]{0,200}_emitMediaTick\(\);/.test(engineSource) &&
    /this\.ambience\.addEventListener\('timeupdate', \(\) => this\._emitMediaTick\(\)\)/.test(engineSource)
);
check('エンジン: 心拍の間隔は 1 秒（MEDIA_TICK_MIN_MS）', /const MEDIA_TICK_MIN_MS = 1000;/.test(engineSource));
check(
  'エンジン: 画面が隠れているかでフェードを分ける',
  /_isPageHidden\(\) \{[\s\S]{0,160}doc && doc\.hidden/.test(engineSource) &&
    /if \(duration === 0 \|\| this\._isPageHidden\(\)/.test(engineSource)
);

check(
  'app.js: 会話の ended で次の枠を取りに行く',
  /audio\.onDialogueEnded = \(\) => \{[\s\S]{0,400}advanceSlotToCurrent\('dialogue_ended'\)/.test(appSource)
);
check(
  'app.js: 「画面オフでも続ける」がオフなら ended で進まない',
  /audio\.onDialogueEnded = \(\) => \{[\s\S]{0,200}if \(document\.hidden && !state\.backgroundPlay\) return;/.test(appSource)
);
check(
  'app.js: 心拍（onMediaTick）を枠の見張りへ繋ぐ',
  /audio\.onMediaTick = \(\) => \{[\s\S]{0,60}backgroundSlotTick\(\);/.test(appSource)
);
check(
  'app.js: 見張りは「画面オフでも続ける」がオフなら止まる',
  /function backgroundSlotTick\(\) \{[\s\S]{0,80}if \(!state\.backgroundPlay\) return;/.test(appSource)
);
check(
  'app.js: 見張りは画面が隠れているときだけ動く（見えている間はタイマー側）',
  /function backgroundSlotTick\(\) \{[\s\S]{0,300}if \(!document\.hidden\) return;/.test(appSource)
);
check(
  'app.js: 枠の変わり目から猶予（BG_CHECK_GRACE_MS）を置いてから取りに行く',
  /const BG_CHECK_GRACE_MS = (\d+);/.test(appSource) &&
    /if \(!boundary \|\| at < boundary \+ BG_CHECK_GRACE_MS\) return;/.test(appSource)
);
check(
  'app.js: 同時実行しない（slotAdvanceBusy）',
  /state\.slotAdvanceBusy = true;[\s\S]{0,1200}finally \{[\s\S]{0,80}state\.slotAdvanceBusy = false;/.test(appSource)
);
check(
  'app.js: 取得できない（mock）ときは上書きも告知もしない',
  /if \(!payload \|\| payload\.status === 'mock'\) return;/.test(appSource)
);
check(
  'app.js: 新しい枠では画面オフの見張りの待ちを解除する',
  /state\.bgSlotNextAt = 0;[\s\S]{0,200}trackListenStart/.test(appSource)
);
check(
  'app.js: 画面を戻したら（visibilitychange）いまの枠へ追いつく',
  /document\.addEventListener\('visibilitychange', \(\) => \{[\s\S]{0,340}state\.bgSlotNextAt = 0;[\s\S]{0,200}void recheckNow\(\);/.test(appSource)
);

check(
  'index.html: 「画面オフでも続ける」のスイッチがある',
  /id="seated-toggle-background"[^>]*role="switch"[^>]*aria-checked="true"/.test(html)
);
check(
  'index.html: 何が起きるかの 1 行（aria-describedby で結ぶ）',
  /aria-describedby="seated-background-hint"/.test(html) && /id="seated-background-hint"/.test(html)
);
check(
  'index.html: スイッチは既定でオン（つまみが右）',
  /id="seated-toggle-background"[\s\S]{0,900}translate-x-5/.test(html)
);
check('app.js: スイッチの要素を取る', /getElementById\('seated-toggle-background'\)/.test(appSource));
check(
  'app.js: スイッチの見た目を設定に合わせる',
  /applyToggleVisual\(seatedToggleBackground, state\.backgroundPlay\)/.test(appSource)
);
check(
  'app.js: スイッチの操作を配線する',
  /seatedToggleBackground\.addEventListener\('click', toggleBackgroundPlay\)/.test(appSource)
);
check('app.js: 設定を保存する', /backgroundPlay: state\.backgroundPlay,/.test(appSource));
check(
  'app.js: 設定を読み戻す',
  /if \(typeof saved\.backgroundPlay === 'boolean'\) state\.backgroundPlay = saved\.backgroundPlay;/.test(appSource)
);
check('app.js: 既定はオン', /backgroundPlay: true,/.test(appSource));
check('guide.html: 「画面オフでも続ける」を案内する', guide.includes('画面オフでも続ける'));

// =========================================================
// C. 画面オフの見張り（app.js の関数を抜き出して動かす）
// =========================================================
const graceConst = appSource.match(/const BG_CHECK_GRACE_MS = (\d+);/);
const retryConst = appSource.match(/const BG_RETRY_MS = (\d+);/);
const tickFn = appSource.match(/  function backgroundSlotTick\(\) \{[\s\S]*?\n  \}\n/);
const advanceFn = appSource.match(/  async function advanceSlotToCurrent\(reason\) \{[\s\S]*?\n  \}\n/);
if (!graceConst || !retryConst || !tickFn || !advanceFn) {
  console.log('[NG] app.js に BG_CHECK_GRACE_MS / BG_RETRY_MS / backgroundSlotTick / advanceSlotToCurrent が見つからない');
  process.exit(1);
}
const graceMs = Number(graceConst[1]);
const retryMs = Number(retryConst[1]);
check('BG_CHECK_GRACE_MS は数秒（サーバ側の切り替えを待つ）', graceMs > 0 && graceMs <= 10000, `graceMs=${graceMs}`);
check('BG_RETRY_MS は生成待ちの間隔（数秒〜十数秒）', retryMs >= 3000 && retryMs <= 30000, `retryMs=${retryMs}`);

globalThis.document = { hidden: true };
let clock = 3000000;
let boundaryMs = clock; // いま流している枠の終わり（テストごとに reset で決める）
let fetcher = null; // 取得の仕方の差し替え（null なら env.fetched を返す）
const PLAYABLE = ['live', 'debug'];
const env = {
  payload: { slot: '2026-12-25T14:16' },
  fetched: null,
  fetches: 0,
  started: [],
  suspended: [],
  logs: [],
  state: {
    seated: true,
    suspended: false,
    backgroundPlay: true,
    scheduleSlot: '2026-12-25T14:16',
    slotAdvanceBusy: false,
    bgSlotNextAt: 0,
    bgSlotSwitches: 0,
  },
  nowMs: () => clock,
  debugLog: (tag, message) => env.logs.push(`${tag}:${message}`),
  // 取得の仕方をテストごとに差し替えられるよう、モジュール側の関数を呼ぶだけにする
  fetchCurrentStream: () => {
    env.fetches += 1;
    return fetcher ? fetcher() : Promise.resolve(env.fetched);
  },
  isPlayable: (payload) => Boolean(payload) && PLAYABLE.includes(payload.status),
  suspendForNotice: (payload) => env.suspended.push(payload),
  startStream: (payload) => env.started.push(payload),
  nextSlotStartMs: () => boundaryMs,
};
const harness = new Function(
  'env',
  `
  const { state, nowMs, debugLog, fetchCurrentStream, isPlayable, suspendForNotice, startStream, nextSlotStartMs } = env;
  let currentPayload = env.payload;
  const BG_CHECK_GRACE_MS = ${graceMs};
  const BG_RETRY_MS = ${retryMs};
  ${tickFn[0]}
  ${advanceFn[0]}
  return { backgroundSlotTick, advanceSlotToCurrent, setPayload: (p) => { currentPayload = p; } };
  `
)(env);

const drain = () => new Promise((resolve) => setTimeout(resolve, 0));
const NEXT_SLOT = { slot: '2026-12-25T15:16', status: 'live', events: [] };
const SAME_SLOT = { slot: '2026-12-25T14:16', status: 'live', events: [] };
const MOCK = { slot: 'mock-cafe-mary', status: 'mock', events: [] };
const PENDING = { slot: '2026-12-25T15:16', status: 'pending', events: [] };

/** 画面の状態と「枠の終わり」を決めて、テスト前の状態に戻す */
function reset(hidden, boundaryOffsetMs) {
  document.hidden = hidden;
  env.payload = { slot: '2026-12-25T14:16' };
  harness.setPayload(env.payload);
  env.fetched = NEXT_SLOT;
  env.fetches = 0;
  env.started.length = 0;
  env.suspended.length = 0;
  env.state.seated = true;
  env.state.suspended = false;
  env.state.backgroundPlay = true;
  env.state.scheduleSlot = '2026-12-25T14:16';
  env.state.slotAdvanceBusy = false;
  env.state.bgSlotNextAt = 0;
  env.state.bgSlotSwitches = 0;
  boundaryMs = clock + boundaryOffsetMs;
  fetcher = null;
}

// C1. 画面オフのまま枠の終わりを越えたら、次の枠へ繋ぐ
reset(true, -10000); // 10 秒前に越えている
harness.backgroundSlotTick();
await drain();
check('画面オフで枠を越えたら次の枠を取りに行く', env.fetches === 1, `fetches=${env.fetches}`);
check('次の枠へ切り替える（startStream）', env.started.length === 1 && env.started[0] === NEXT_SLOT, `started=${env.started.length}`);
check('画面オフの切り替えを数える', env.state.bgSlotSwitches === 1, `switches=${env.state.bgSlotSwitches}`);

// C2. 「画面オフでも続ける」がオフなら進まない（ロック中は枠の変わり目で止まる）
reset(true, -10000);
env.state.backgroundPlay = false;
harness.backgroundSlotTick();
await drain();
check('オフのときは取りに行かない', env.fetches === 0 && env.started.length === 0, `fetches=${env.fetches}`);

// C3. 画面が見えているときはタイマー側（scheduleSlotWait）が追う
reset(false, -10000);
harness.backgroundSlotTick();
await drain();
check('画面が見えているときは何もしない', env.fetches === 0, `fetches=${env.fetches}`);

// C4. まだ枠の終わりに達していない
reset(true, 60000);
harness.backgroundSlotTick();
await drain();
check('枠の終わり前は取りに行かない', env.fetches === 0, `fetches=${env.fetches}`);

// C5. 越えた直後（猶予の内側）は待つ
reset(true, -(graceMs - 500));
harness.backgroundSlotTick();
await drain();
check('枠の変わり目から猶予の内側では待つ', env.fetches === 0, `fetches=${env.fetches}`);

// C6. 次の枠がまだ無い（生成待ち）: 同じ枠が返るので何もせず、すぐには叩き直さない
reset(true, -10000);
env.fetched = SAME_SLOT;
harness.backgroundSlotTick();
await drain();
check('同じ枠が返ったら切り替えない', env.started.length === 0, `started=${env.started.length}`);
check('同じ枠なら告知にもしない', env.suspended.length === 0, `suspended=${env.suspended.length}`);
check('待ちを入れる（BG_RETRY_MS）', env.state.bgSlotNextAt === clock + retryMs, `next=${env.state.bgSlotNextAt - clock}`);
harness.backgroundSlotTick();
await drain();
check('待ちの間は叩き直さない', env.fetches === 1, `fetches=${env.fetches}`);
clock += retryMs;
harness.backgroundSlotTick();
await drain();
check('待ちが過ぎたら叩き直す', env.fetches === 2, `fetches=${env.fetches}`);

// C7. 取得できない（mock）: 本番の状態を上書きせず、告知にもしない
reset(true, -10000);
env.fetched = MOCK;
harness.backgroundSlotTick();
await drain();
check('取得できないときは切り替えない', env.started.length === 0, `started=${env.started.length}`);
check('取得できないときは告知にしない（席を立たせない）', env.suspended.length === 0, `suspended=${env.suspended.length}`);

// C8. 枠は変わったが音声がまだ無い（pending）: 告知へ戻す（通常の経路と同じ）
reset(true, -10000);
env.fetched = PENDING;
harness.backgroundSlotTick();
await drain();
check('枠が変わって音を出せないときは告知へ戻す', env.suspended.length === 1 && env.suspended[0] === PENDING, `suspended=${env.suspended.length}`);

// C9. 席を立っている・告知中・枠を始める前は見張らない
reset(true, -10000);
env.state.seated = false;
harness.backgroundSlotTick();
await drain();
check('席を立っているときは見張らない', env.fetches === 0, `fetches=${env.fetches}`);
reset(true, -10000);
env.state.suspended = true;
harness.backgroundSlotTick();
await drain();
check('告知中は見張らない', env.fetches === 0, `fetches=${env.fetches}`);
reset(true, -10000);
env.state.scheduleSlot = null;
harness.backgroundSlotTick();
await drain();
check('枠を始める前は見張らない', env.fetches === 0, `fetches=${env.fetches}`);

// C10. 会話が鳴り切った（ended）ときの入口: 同じ枠なら何も起きず、次の枠があれば繋ぐ
reset(true, -10000);
env.fetched = SAME_SLOT;
await harness.advanceSlotToCurrent('dialogue_ended');
check('ended 起点でも同じ枠なら切り替えない', env.started.length === 0, `started=${env.started.length}`);
env.fetched = NEXT_SLOT;
await harness.advanceSlotToCurrent('dialogue_ended');
check('ended 起点で次の枠があれば繋ぐ', env.started.length === 1 && env.started[0] === NEXT_SLOT, `started=${env.started.length}`);
check('画面オフの切り替えとして数える', env.state.bgSlotSwitches === 1, `switches=${env.state.bgSlotSwitches}`);

// C11. 見えている画面からの ended（枠の終わりに届いた）も同じ入口を通る
reset(false, -200);
env.fetched = NEXT_SLOT;
await harness.advanceSlotToCurrent('dialogue_ended');
check('画面が見えていても ended で次の枠へ繋ぐ', env.started.length === 1, `started=${env.started.length}`);
check('見えているときは画面オフの切り替えに数えない', env.state.bgSlotSwitches === 0, `switches=${env.state.bgSlotSwitches}`);

// C12. 同時実行しない（心拍と ended が重なっても取りに行くのは 1 回）
reset(true, -10000);
let release = null;
fetcher = () =>
  new Promise((resolve) => {
    release = () => resolve(env.fetched);
  });
harness.backgroundSlotTick();
const pendingCall = harness.advanceSlotToCurrent('dialogue_ended');
await drain();
check('実行中は重ねて取りに行かない', env.fetches === 1, `fetches=${env.fetches}`);
release();
await pendingCall;
await drain();
check('終わったら解放される', env.state.slotAdvanceBusy === false);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nbackground (screen off) checks passed');
