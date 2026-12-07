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

  load() {}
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

console.warn = realWarn;
console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
