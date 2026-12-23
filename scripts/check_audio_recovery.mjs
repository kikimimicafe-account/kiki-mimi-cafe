#!/usr/bin/env node
/* =========================================================
 * 会話音声の復旧（メディアエラーからの立て直し）の検証
 * ---------------------------------------------------------
 * `<audio>` が読み込みに失敗したとき（CDN の 304 / 通信断など）、
 * audio-engine.js は
 *   ・クエリを変えてキャッシュを避け、読み直す
 *   ・エラー時点の位置から鳴らし直す
 *   ・同じ URL で 2 回まで（無限に読み直さない）
 * という動きをする。DOM の Audio をスタブして確かめる。
 *
 *   npm run check:audio
 * ========================================================= */
class FakeAudio extends EventTarget {
  constructor(src) {
    super();
    this._src = src || '';
    this.paused = true;
    this.currentTime = 0;
    this.volume = 1;
    this.loop = false;
    this.preload = 'auto';
    this.readyState = 0;
    // 実機の <audio> と同じく、終端では ended になり duration が入る
    this.duration = NaN;
    this.ended = false;
    this.playCalls = 0;
  }

  get src() {
    return this._src;
  }

  set src(value) {
    this._src = value;
    this.readyState = 0;
  }

  getAttribute(name) {
    return name === 'src' ? this._src : null;
  }

  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }

  load() {
    this.loadCalls = (this.loadCalls || 0) + 1;
  }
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

// audio-engine.js は window を引数に取る古典的な IIFE（ESM として読み込んでも動く）
const warnings = [];
const win = {
  Audio: FakeAudio,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  requestAnimationFrame: (fn) => setTimeout(() => fn(performance.now()), 0),
  console: { warn: (...args) => warnings.push(args.join(' ')) },
};
globalThis.window = win;
globalThis.Audio = FakeAudio;
const realWarn = console.warn;
console.warn = (...args) => warnings.push(args.join(' '));

await import('../public/js/audio-engine.js');

const engine = win.cafeAudio;
const URL_AUDIO = 'https://kikimimi.lifewarelab.com/api/media/audio/2026-12-07T07:00.mp3';

check('エンジンが公開されている', !!engine && typeof engine.setDialogueSource === 'function');

// 着席して会話を再生中、という状態にする
engine.state.seated = true;
engine.state.voiceEnabled = true;
engine.state.paused = false;
engine._entranceDone = true;
engine.setDialogueSource(URL_AUDIO, 100);
check('setDialogueSource で src が入る', engine.dialogue.src === URL_AUDIO, engine.dialogue.src);

// 途中まで再生できていた状態でメディアエラーが起きる
engine.dialogue.currentTime = 1234;
const firstPlayCalls = engine.dialogue.playCalls;
engine.dialogue.dispatchEvent(new Event('error'));
check('1 回目のエラーでキャッシュを避けて読み直す', engine.dialogue.src === `${URL_AUDIO}?r=1`, engine.dialogue.src);
check('1 回目のエラーで再生を再開する', engine.dialogue.playCalls === firstPlayCalls + 1, `playCalls=${engine.dialogue.playCalls}`);

// 読み込みが進んだら位置を戻す
engine.dialogue.dispatchEvent(new Event('loadedmetadata'));
check('エラー時点の位置へ戻す', Math.abs(engine.dialogue.currentTime - 1234) < 0.001, engine.dialogue.currentTime);

// 2 回目のエラーでもう一度だけ試す
engine.dialogue.dispatchEvent(new Event('error'));
check('2 回目のエラーで別クエリを試す', engine.dialogue.src === `${URL_AUDIO}?r=2`, engine.dialogue.src);

// 3 回目は諦めて、同じ URL を読み直し続けない
const srcBeforeGiveUp = engine.dialogue.src;
engine.dialogue.dispatchEvent(new Event('error'));
check('3 回目は読み直さない（無限ループ防止）', engine.dialogue.src === srcBeforeGiveUp, engine.dialogue.src);
check('諦めたことを 1 度だけ警告する', warnings.filter((line) => line.includes('会話音声')).length === 1, warnings.join(' / '));

// 枠が変わればリセットされ、また復旧できる
engine.setDialogueSource('https://kikimimi.lifewarelab.com/api/media/audio/2026-12-07T08:00.mp3', 0);
engine.dialogue.dispatchEvent(new Event('error'));
check(
  '枠が変わるとリトライ回数が戻る',
  engine.dialogue.src.endsWith('2026-12-07T08:00.mp3?r=1'),
  engine.dialogue.src
);

// 一時停止中は勝手に鳴らし直さない
engine.state.paused = true;
const pausedPlayCalls = engine.dialogue.playCalls;
engine.setDialogueSource('https://kikimimi.lifewarelab.com/api/media/audio/2026-12-07T09:00.mp3', 0);
engine.dialogue.dispatchEvent(new Event('error'));
check('停止中は読み直すが再生はしない', engine.dialogue.playCalls === pausedPlayCalls, `playCalls=${engine.dialogue.playCalls}`);

// ---- 枠の終わり際のループ対策（2026-12） -------------------------------
// 1) 同じ枠の音声を、古い startOffsetSec で「大きく巻き戻す」シークは無視する
//    （そのまま実行すると同じ会話がもう一度流れる）
engine.state.paused = false;
const URL_LATE = 'https://kikimimi.lifewarelab.com/api/media/audio/2026-12-07T10:00.mp3';
engine.setDialogueSource(URL_LATE, 300); // 途中入店（前方シーク）
engine.dialogue.readyState = 4; // 読み込み完了・シーク可能
engine.dialogue.duration = 3600;
engine.dialogue.currentTime = 300;
engine.dialogue.paused = false;

engine.setDialogueSource(URL_LATE, 120); // 古い情報（2 分前）で上書きされた
check(
  '大きく巻き戻すシークは無視する（会話のループ防止）',
  Math.abs(engine.dialogue.currentTime - 300) < 0.001,
  engine.dialogue.currentTime
);

engine.setDialogueSource(URL_LATE, 900); // 前方（＝時間が進んだ）は合わせ直す
check(
  '前方へのシークは合わせ直す',
  Math.abs(engine.dialogue.currentTime - 900) < 0.001,
  engine.dialogue.currentTime
);

// 2) 終端では play() しない（ブラウザは ended の要素を先頭から鳴らし直す）
engine.dialogue.currentTime = 3599.9;
engine.dialogue.ended = true;
engine.dialogue.paused = true;
const beforeEndPlayCalls = engine.dialogue.playCalls;
engine.resumeTracks(600);
check(
  '終端では鳴らし直さない（会話のループ防止）',
  engine.dialogue.playCalls === beforeEndPlayCalls,
  `playCalls=${engine.dialogue.playCalls}`
);

// ---- 音声がまだ置かれていない枠の検出（2026-12 の継続観察） -------------
// `/api/current` は live を返すのに mp3 が 404、という枠がある。そのまま始めると
// 「音声が無いまま字幕だけ進む」（入店の演出＝ドアの音だけ鳴る）ため、プレイヤーは
// 読み込みを確かめて告知（準備中）へ戻す。ここでは判定側（エンジン）を確かめる。
const URL_MISSING = 'https://kikimimi.lifewarelab.com/api/media/audio/2026-12-07T11:00.mp3';
engine.dialogue.ended = false;
engine.dialogue.duration = NaN;
engine.dialogue.currentTime = 0;

// 1) 読み込み済み（メタデータあり）なら true
engine.setDialogueSource(URL_MISSING, 0);
engine.dialogue.readyState = 1;
check('probeDialogue は読み込めたら true', (await engine.probeDialogue(300)) === true);

// 2) 読み込みが進まないまま時間切れなら true（遅い回線を「音声なし」と誤判定しない）
engine.setDialogueSource(URL_MISSING, 0); // 同じ URL のまま（readyState は 0 に戻る）
engine.dialogue.readyState = 0;
check('probeDialogue は時間切れなら再生を止めない（true）', (await engine.probeDialogue(120)) === true);

// 3) 読み直しても駄目（404）なら、諦めた時点で false 側に倒す
let unavailableCalls = 0;
engine.onDialogueUnavailable = () => {
  unavailableCalls += 1;
};
engine.dialogue.dispatchEvent(new Event('error'));
engine.dialogue.dispatchEvent(new Event('error'));
engine.dialogue.dispatchEvent(new Event('error'));
check('読み直しても駄目なら onDialogueUnavailable を 1 回だけ呼ぶ', unavailableCalls === 1, `calls=${unavailableCalls}`);
check('probeDialogue は諦めたら false', (await engine.probeDialogue(1000)) === false);

// 4) 同じ URL でも、諦めたあとに取り直せば読み直す（音声が後から置かれた枠）
const loadCallsBefore = engine.dialogue.loadCalls || 0;
engine.setDialogueSource(URL_MISSING, 0);
check(
  '諦めた同じ URL は setDialogueSource で読み直す',
  (engine.dialogue.loadCalls || 0) === loadCallsBefore + 1,
  `loadCalls=${engine.dialogue.loadCalls}`
);
engine.dialogue.readyState = 1;
check('読み直しで読み込めたら probeDialogue は true', (await engine.probeDialogue(300)) === true);

// 5) 読めている間は onDialogueUnavailable を呼ばない（誤って告知へ戻さない）
const callsBeforeReady = unavailableCalls;
engine.dialogue.dispatchEvent(new Event('loadedmetadata'));
check('読めている間は告知へ戻さない', unavailableCalls === callsBeforeReady, `calls=${unavailableCalls}`);

// ---- 音声が止まったまま進まないときの立て直し（2026-12-23 の試聴）--------
// `<audio>` は error を出さずに読み込み待ちのまま止まることがあり、その間も
// 字幕は壁時計で進む（音だけが消え、リロードで戻る）。話し中かどうかを
// dialogueStallMs()（timeupdate からの経過）で測り、recoverDialogue() で
// 本来の位置へ立て直す。
const URL_STALL = 'https://kikimimi.lifewarelab.com/api/media/audio/2026-12-10T12:00.mp3';
engine.state.seated = true;
engine.state.paused = false;
engine.state.voiceEnabled = true;
engine.state.muted = false;
engine._entranceDone = true;
engine.onDialogueUnavailable = () => {};
engine.setDialogueSource(URL_STALL, 300);
engine.dialogue.readyState = 4;
engine.dialogue.error = null;
engine.dialogue.ended = false;
engine.dialogue.duration = 900;
engine.dialogue.currentTime = 300;
engine.dialogue.paused = false;

const stallNow = Date.now();
engine._dialogueProgressAt = stallNow - 12000;
check('止まってからの経過を返す（timeupdate から）', engine.dialogueStallMs(stallNow) >= 11000, engine.dialogueStallMs(stallNow));
engine._dialogueProgressAt = stallNow;
check('進んでいれば経過は 0 に近い', engine.dialogueStallMs(stallNow) < 100, engine.dialogueStallMs(stallNow));
engine.state.paused = true;
check('一時停止中は止まったとみなさない', engine.dialogueStallMs(stallNow) === 0, engine.dialogueStallMs(stallNow));
engine.state.paused = false;
engine.state.voiceEnabled = false;
check('音声OFFなら止まったとみなさない', engine.dialogueStallMs(stallNow) === 0, engine.dialogueStallMs(stallNow));
engine.state.voiceEnabled = true;
engine._entranceDone = false;
check('入店演出の途中は止まったとみなさない', engine.dialogueStallMs(stallNow) === 0, engine.dialogueStallMs(stallNow));
engine._entranceDone = true;

// 1) 読み込めていて一時停止しているだけ → 期待位置へ合わせて鳴らし直す
engine.dialogue.readyState = 4;
engine.dialogue.paused = true;
engine.dialogue.currentTime = 300;
const playsBeforeResume = engine.dialogue.playCalls;
const resumed = engine.recoverDialogue(345);
check(
  '一時停止なら期待位置へ合わせて鳴らし直す',
  resumed === true &&
    engine.dialogue.paused === false &&
    engine.dialogue.playCalls === playsBeforeResume + 1 &&
    Math.abs(engine.dialogue.currentTime - 345) < 0.01,
  `resumed=${resumed} paused=${engine.dialogue.paused} t=${engine.dialogue.currentTime}`
);

// 2) 読み込み待ちのまま（readyState 0）→ キャッシュを避けて期待位置から読み直す
const URL_STALL2 = 'https://kikimimi.lifewarelab.com/api/media/audio/2026-12-10T13:00.mp3';
engine.setDialogueSource(URL_STALL2, 60);
engine.dialogue.readyState = 0;
engine.dialogue.error = null;
engine.dialogue.ended = false;
engine.dialogue.duration = NaN;
engine.dialogue.currentTime = 0;
engine.dialogue.paused = true;
const playsBeforeReload = engine.dialogue.playCalls;
const reloaded = engine.recoverDialogue(120);
check(
  '読み込み待ちはキャッシュを避けて読み直す',
  reloaded === true && engine.dialogue.src === `${URL_STALL2}?r=1`,
  engine.dialogue.src
);
engine.dialogue.dispatchEvent(new Event('loadedmetadata'));
check(
  '立て直しは期待位置から鳴らし直す',
  Math.abs(engine.dialogue.currentTime - 120) < 0.01 && engine.dialogue.playCalls === playsBeforeReload + 1,
  `t=${engine.dialogue.currentTime} playCalls=${engine.dialogue.playCalls}`
);

// 2b) 期待位置が音源の終端を越えていたら鳴らし直さない（先頭へ戻るループ防止）
engine.dialogue.readyState = 4;
engine.dialogue.error = null;
engine.dialogue.ended = false;
engine.dialogue.duration = 600;
engine.dialogue.paused = true;
engine.dialogue.currentTime = 590;
const playsBeforeOverrun = engine.dialogue.playCalls;
check(
  '終端を越える期待位置では立て直さない',
  engine.recoverDialogue(600) === false && engine.dialogue.playCalls === playsBeforeOverrun,
  `playCalls=${engine.dialogue.playCalls}`
);
engine.dialogue.duration = NaN;

// 3) 終端では鳴らし直さない（先頭へ戻るループ防止）
engine.dialogue.ended = true;
const playsBeforeEnd = engine.dialogue.playCalls;
check(
  '終端では立て直さない',
  engine.recoverDialogue(0) === false && engine.dialogue.playCalls === playsBeforeEnd,
  `playCalls=${engine.dialogue.playCalls}`
);
engine.dialogue.ended = false;

// 4) 席を立っている・音声OFFなら触らない
engine.state.seated = false;
check('席を立っていたら立て直さない', engine.recoverDialogue(120) === false);
engine.state.seated = true;
engine.state.voiceEnabled = false;
check('音声OFFなら立て直さない', engine.recoverDialogue(120) === false);
engine.state.voiceEnabled = true;

console.warn = realWarn;
console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
