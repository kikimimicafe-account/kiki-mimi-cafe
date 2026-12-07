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
  /muted \? 'volume_off' : 'volume_up'/.test(app) && /muted \? '音を出す' : 'ミュート'/.test(app)
);
// 消音中は「なぜ音が出ないか」が分かるように、ボタンの色・字幕上の帯・音量の要約で示す
check(
  '消音中はボタンを塗りつぶす',
  /btnMuteStream\.classList\.toggle\('bg-primary', muted\)/.test(app) &&
    /btnMuteStream\.classList\.toggle\('text-on-primary', muted\)/.test(app)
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

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nmute checks passed');
