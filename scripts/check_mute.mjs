#!/usr/bin/env node
/* =========================================================
 * ミュート／解除のセルフテスト
 * ---------------------------------------------------------
 * 24/7 のライブ配信では「一時停止」がユーザーの期待とズレる。止めている間も
 * 店内の会話は進むため、再開すると話が飛び、字幕ともズレる。そこで画面の
 * ボタンは「ミュート」に差し替え、**音量だけ 0 にして再生は止めない**。
 *
 * ここでは次を固定する。
 *   - 画面に一時停止ボタンが残っていない（app.js も paused で進行を止めない）
 *   - setMuted(true) は pause せず、会話・環境音の音量を 0 にする
 *   - ミュート中は効果音を鳴らさない（解除すれば鳴る）
 *   - ミュートは端末内に保存され、入店時にエンジンへ反映される
 *
 *   npm run check:mute
 * ========================================================= */

import fs from 'node:fs';

// --- DOM の Audio とタイマーをスタブする（check_sfx_playback と同じ方法） ---
class FakeAudio extends EventTarget {
  constructor(src) {
    super();
    this._src = src || '';
    this.paused = true;
    this.currentTime = 0;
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
  console: { warn: () => {} },
};
globalThis.window = win;
globalThis.Audio = FakeAudio;
console.warn = () => {};

await import('../public/js/audio-engine.js');
const engine = win.cafeAudio;

const near = (a, b) => Math.abs(a - b) < 0.001;

// --- 1. 文言・ボタンの差し替え（画面に一時停止を残さない） ---
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const app = fs
  .readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

check('画面に一時停止ボタンが無い', !/id="btn-pause-stream"/.test(html));
check('画面にミュートボタンがある', /id="btn-mute-stream"/.test(html) && /aria-pressed="false"/.test(html));
check('app.js に一時停止の実装が残っていない', !/btnPauseStream|setPaused\(|updatePauseButton\(/.test(app));
check(
  'app.js の進行はミュートで止まらない',
  /function tick\(\) \{\s*\n\s*if \(!state\.seated \|\| state\.suspended\) return;/.test(app)
);
check(
  'ミュートは端末内に保存される',
  /muted: state\.muted,/.test(app) && /saved\.muted/.test(app)
);
check(
  '入店時にエンジンへミュートを反映する',
  /audio\.setMuted\(state\.muted\)/.test(app)
);
check(
  'ミュートボタンは文言とアイコンを切り替える',
  /muted \? 'volume_off' : 'volume_up'/.test(app) && /muted \? 'ミュート中' : 'ミュート'/.test(app)
);
// 2026-12: クラス名の付け替えだけだと Tailwind CDN の生成順に左右されて
// 「押しても色が変わらない」ことがあった。状態は aria-pressed に持たせ、
// 色は index.html の <style> が #btn-mute-stream[aria-pressed="…"] で固定する。
check(
  '状態の切り替えは aria-pressed で行う（色はクラス名に頼らない）',
  /btnMuteStream\.setAttribute\('aria-pressed', String\(muted\)\)/.test(app) &&
    !/btnMuteStream\.classList\.toggle\('bg-primary'/.test(app)
);
check(
  '消音中はボタンをブランド色で塗りつぶす（CSS で固定）',
  /#btn-mute-stream\[aria-pressed="true"\]\s*\{[^}]*background-color:\s*#FFB778/.test(html)
);
check(
  '音が出ているときは地の色（CSS で固定）',
  /#btn-mute-stream\[aria-pressed="false"\]\s*\{[^}]*background-color:\s*#302923/.test(html)
);
check(
  'ボタンに小型スイッチを出す（左＝音が出る / 右＝消音中）',
  /id="mute-switch"/.test(html) &&
    /id="mute-knob"/.test(html) &&
    /#btn-mute-stream\[aria-pressed="true"\] #mute-knob\s*\{[^}]*translateX\(12px\)/.test(html)
);
check(
  '消音中は字幕の帯を出す',
  /id="mute-banner"[\s\S]{0,1500}消音中です/.test(html)
);
// 最新のセリフは字幕の一番上に出るので、帯は下端に置く（上に重ねると最新行が隠れる）
check(
  '帯は字幕の下（最新のセリフを隠さない）',
  /id="mute-banner" class="[^"]*\bbottom-0\b/.test(html) && !/id="mute-banner" class="[^"]*\btop-0\b/.test(html)
);
check(
  '帯は着席中・音が出せるときだけ出す',
  /const show = Boolean\(state\.muted\) && state\.seated && available;/.test(app) &&
    /muteBanner\.classList\.toggle\('hidden', !show\)/.test(app)
);
check(
  '帯を押しても音が戻る',
  /muteBannerBtn\.addEventListener\('click', \(\) => setMuted\(false\)\)/.test(app)
);
check(
  '音量の要約にも「消音中」を出す',
  /'消音中 ・ 音が出ません'/.test(app)
);
check(
  'ボタンの読み上げ名も状態で変える',
  /'音を出す（現在は消音中）' : 'ミュートする（音を消す）'/.test(app)
);
// 入店前でも押せる（押しても何も起きないボタンにしない。入店時に反映される）
check(
  '入店前でもミュートを切り替えられる',
  /function setMuted\(muted\) \{\s*\n\s*if \(state\.suspended\) return;/.test(app) &&
    !/if \(!state\.seated \|\| state\.suspended\) return;\s*\n\s*state\.muted/.test(app)
);

// --- 1.5 PC のメディアキー（再生／一時停止・ミュート） ---
check(
  'MediaSession に再生／一時停止の操作を割り当てる',
  /navigator\.mediaSession/.test(app) &&
    /session\.setActionHandler\(action, \(\) => runMediaAction\(action\)\)/.test(app)
);
check(
  '一時停止・停止キーは「席を立つ」',
  /if \(name === 'pause' \|\| name === 'stop'\) \{\s*\n\s*if \(state\.seated\) leaveSeat\(\);/.test(app)
);
check(
  '再生キーは「席に着く」',
  /if \(name === 'play' && !state\.seated\) void seatNow\(\);/.test(app) &&
    /function seatNow\(\) \{[\s\S]{0,120}takeSeat\(\)/.test(app)
);
check(
  'ミュートキー（AudioVolumeMute）はミュート',
  /event\.key === 'AudioVolumeMute'/.test(app) && /runMediaAction\('mute'\)/.test(app)
);
check(
  'キーと MediaSession の二重発火を捨てる',
  /MEDIA_ACTION_GUARD_MS = 300/.test(app) && /mediaActionAt\.get\(name\)/.test(app)
);
check(
  '外側から止められた再生は「席を立つ」に読み替える',
  /audio\.onExternalPause = \(\) => \{/.test(app) &&
    /audio\.addEventListener\('pause', \(\) => this\._handlePauseEvent\(audio\)\)/.test(
      fs.readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    )
);

// --- 2. エンジン：ミュートしても再生を止めない ---
engine.state.seated = true;
engine.state.paused = false;
engine.state.voiceEnabled = true;
engine.state.ambienceEnabled = true;
engine.state.voiceLevel = 0.8;
engine.state.ambienceLevel = 0.3;
engine.dialogue.volume = engine.voiceGain;
engine.ambience.volume = engine.ambienceGain;
engine.dialogue.paused = false;
engine.ambience.paused = false;

const voiceBefore = engine.dialogue.volume;
const ambienceBefore = engine.ambience.volume;
engine.setMuted(true);
advance(500);

check('ミュートで会話の音量が 0 になる', near(engine.dialogue.volume, 0), `volume=${engine.dialogue.volume}`);
check('ミュートで環境音の音量が 0 になる', near(engine.ambience.volume, 0), `volume=${engine.ambience.volume}`);
check('ミュートしても会話は止まらない（ライブ位置を保つ）', engine.dialogue.paused === false);
check('ミュートしても環境音は止まらない', engine.ambience.paused === false);
check('ミュートは paused を変えない', engine.state.paused === false);
check('ミュート中の効果音は鳴らない', engine.playSfx('cup_put') === false);
check('ミュート中の効果音の基準音量は 0', near(engine.sfxGain, 0), `gain=${engine.sfxGain}`);

// --- 3. 解除で元の音量へ戻る ---
engine.setMuted(false);
advance(500);
check('解除で会話の音量が戻る', near(engine.dialogue.volume, voiceBefore), `volume=${engine.dialogue.volume}`);
check(
  '解除で環境音の音量が戻る',
  near(engine.ambience.volume, ambienceBefore),
  `volume=${engine.ambience.volume}`
);
check('解除後は効果音が鳴る', engine.playSfx('cup_put') === true);

// --- 4. 入店前（seated=false）でも状態だけは変わる（入店時に反映される） ---
engine.state.seated = false;
engine.setMuted(true);
check('入店前でもミュート状態は保持される', engine.state.muted === true);
engine.setMuted(false);
check('入店前でも解除できる', engine.state.muted === false);

// --- 5. 外側から止められた再生（OS のメディアキー等）を「席を立つ」に繋ぐ ---
// 自分で止めた pause（席を立つ・休止・フェードの後片付け）と区別できないと、
// 枠の終わりや休止のたびに退席してしまうため、印（_pauseMarks）で見分ける。
const engineSrc = fs.readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8');
check('エンジンは外側からの pause を受け取る', /onExternalPause = null;/.test(engineSrc));

engine.state.seated = true;
engine.state.paused = false;
const external = [];
engine.onExternalPause = (audio) => external.push(audio);

// こちらから止めた pause（_resetTrack）は外部扱いしない
engine.dialogue.currentTime = 12;
engine.dialogue.paused = false;
engine._resetTrack(engine.dialogue);
engine.dialogue.dispatchEvent(new Event('pause'));
check('自分の pause は外部扱いしない', external.length === 0, `count=${external.length}`);

// 音源を差し替えた直後の暗黙の pause は外部扱いしない（席を立たせない）
engine.dialogue.paused = true;
engine.dialogue.currentTime = 12;
engine._sourceChangeUntil = Date.now() + 1000;
engine.dialogue.dispatchEvent(new Event('pause'));
check('差し替え直後の pause では呼ばない', external.length === 0, `count=${external.length}`);
engine._sourceChangeUntil = 0;

// まだ鳴り始めていない（位置 0）pause は外部扱いしない
// （src を入れた直後にブラウザが投げる pause で退席してしまうため）
engine.dialogue.currentTime = 0;
engine.dialogue.dispatchEvent(new Event('pause'));
check('再生位置 0 の pause では呼ばない', external.length === 0, `count=${external.length}`);

// 印の無い pause（メディアキー・再生パネル・イヤホン操作）は外部扱い
engine.dialogue.currentTime = 12.4;
engine.dialogue.dispatchEvent(new Event('pause'));
check('外側から止められたら onExternalPause を呼ぶ', external.length === 1, `count=${external.length}`);

// 終端まで鳴り切った pause は正常（枠の終わりに退席させない）
engine.dialogue.ended = true;
engine.dialogue.dispatchEvent(new Event('pause'));
check('終端の pause では呼ばない', external.length === 1, `count=${external.length}`);
engine.dialogue.ended = false;

// 入店前（席を立っている間）は呼ばない
engine.state.seated = false;
engine.dialogue.dispatchEvent(new Event('pause'));
check('入店前の pause では呼ばない', external.length === 1, `count=${external.length}`);

// 環境音も同じ扱い（会話だけ止められた場合も退席する）
engine.state.seated = true;
engine.ambience.currentTime = 30;
engine.ambience.paused = true;
engine.ambience.dispatchEvent(new Event('pause'));
check('環境音が外側から止められても呼ぶ', external.length === 2, `count=${external.length}`);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nmute checks passed');
