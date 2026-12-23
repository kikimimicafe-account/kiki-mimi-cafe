#!/usr/bin/env node
/* =========================================================
 * 枠の終わりのフェードアウト（その回の最後の会話を絞る）のセルフテスト
 * ---------------------------------------------------------
 * 公開 API は台本の退店音（exit_sequence）を配信せず、台本は最後のセリフのあとに
 * 短い余韻（1.5 秒）だけを残して枠を閉じる（2026-12-22 に末尾の 25〜40 秒の無音を
 * なくした）。そのため最後の会話がプツッと切れ、「この回はここで終わった」と
 * 耳で分からなかった。
 *
 * ここでは次を固定する。
 *   ・枠の終わりの SLOT_END_FADE_MS 前から、会話だけを 0 へ絞る
 *   ・環境音・効果音は絞らない（音量も再生もそのまま。フェード中も効果音は鳴らせる）
 *   ・音量は再生を止めずに絞る（paused は変えない＝ライブ位置を保つ）
 *   ・ミュート解除・音量スライダー・同じ枠の再受信で会話の音量が戻らない
 *   ・新しい枠の会話を組み直したとき（setDialogueSource）と
 *     入店・退席・無音化・場面転換で解除される
 *   ・app.js の予約は slotEndMs と nowMs() から「終わる SLOT_END_FADE_MS 前」を出す
 *     （途中入店で残りが短いときは残り時間いっぱい、遅れて来たら残りに合わせ直す）
 *   ・ただし絞り始めは**会話トラックの残り時間**に合わせる（`dialogueRemainingMs()`）。
 *     会話は枠内の経過秒へシークして鳴らし始めるので壁時計より遅れて終わるため、
 *     壁時計だけで絞ると最後のセリフの途中から消える（2026-12-23 の試聴: 16:54 枠の
 *     最後のセリフが「グレーやネイビーなら、」で切れた）。残りがまだ多いときは
 *     「残りが SLOT_END_FADE_MS になる時点」へ張り直し、掛ける長さも残りの会話で
 *     頭打ちにする。残りが分からない（読み込み前）ときは壁時計に従う
 *
 *   npm run check:fade
 * ========================================================= */

import fs from 'node:fs';

// --- DOM の Audio とタイマーをスタブする（check_mute と同じ方法） ---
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
// 枠の終わりのフェードの長さ（audio-engine.js の SLOT_FADE_OUT_MS = 1.5 秒）。
// 末尾の余韻（generate.py の RAW_END_TAIL_SEC = 1.5 秒）に揃えてある。
const FADE_MS = 1500;
const waitFade = () => advance(FADE_MS + 200);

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

// --- 1. 枠の終わりで最後の会話が 0 になる（環境音・効果音はそのまま） ---
seatWithTracks();
const voiceBefore = engine.voiceGain;
const ambienceBefore = engine.ambienceGain;
check('fadeOutSlotEnd は始めたことを返す', engine.fadeOutSlotEnd(FADE_MS) === true);
waitFade();
check('会話が 0 になる', near(engine.dialogue.volume, 0), `volume=${engine.dialogue.volume}`);
check(
  '環境音は元の音量のまま（絞らない）',
  near(engine.ambience.volume, ambienceBefore),
  `volume=${engine.ambience.volume} expect=${ambienceBefore}`
);
check('会話は止めない（ライブ位置を保つ）', engine.dialogue.paused === false);
check('環境音は止めない', engine.ambience.paused === false);
check(
  '音量の設定値は変えない（スライダーは元のまま）',
  near(engine.voiceGain, voiceBefore) && near(engine.ambienceGain, ambienceBefore)
);

// --- 2. 長さは上限（SLOT_FADE_OUT_MS）で頭打ち ---
seatWithTracks();
engine.fadeOutSlotEnd(60000);
waitFade();
check('長すぎる指定は上限で頭打ち', near(engine.dialogue.volume, 0), `volume=${engine.dialogue.volume}`);

// --- 2b. 会話トラックの残り時間（音源の長さ − 再生位置） ---
// 枠の終わりのフェードを壁時計ではなく「会話の残り」に合わせるための材料。
seatWithTracks();
// 読み込み前（duration が未確定）は分からない → null（app.js は壁時計に従う）
engine.dialogue.duration = NaN;
check('残りが分からないときは null', engine.dialogueRemainingMs() === null, `got=${engine.dialogueRemainingMs()}`);
engine.dialogue.duration = 826.47;
engine.dialogue.currentTime = 824.97;
check(
  '残りは音源の長さ − 再生位置（秒 → ミリ秒）',
  near(engine.dialogueRemainingMs(), 1500),
  `got=${engine.dialogueRemainingMs()}`
);
// 16:54 枠の実測（最後のセリフ 820.25 秒・発話の終わり 824.56 秒・MP3 は 826.47 秒）。
// 壁時計で 1.5 秒前（音声では 824.5 秒）に絞り始めると、3 秒遅れて鳴っている端末では
// 821.5 秒＝「グレーやネイビーなら、」の直後から絞ってしまう。残りで測れば
// 821.5 秒でもまだ 4970ms 残っていると分かる（824.5 秒時点でも 1970ms）。
engine.dialogue.currentTime = 821.5;
check(
  '遅れて鳴っている端末では残りがまだ 2 秒近くある（＝絞り始めを遅らせる根拠）',
  near(engine.dialogueRemainingMs(), 4970),
  `got=${engine.dialogueRemainingMs()}`
);
engine.dialogue.currentTime = 826.47;
engine.dialogue.ended = true;
check('終端では残り 0', engine.dialogueRemainingMs() === 0, `got=${engine.dialogueRemainingMs()}`);
engine.dialogue.ended = false;

// --- 3. 鳴っている効果音・予約済みの効果音はそのまま ---
seatWithTracks();
engine.playSfx('coffee_brew'); // 6.2 秒後に後半（espresso_machine）を予約する合成キー
const grinder = engine.sfx.coffee_grinder;
const grinderVolume = grinder.volume;
check(
  '先に効果音が鳴っている（後半の予約つき）',
  grinder.paused === false && grinder.volume > 0 && engine._seqTimers.length === 1,
  `paused=${grinder.paused} volume=${grinder.volume} seq=${engine._seqTimers.length}`
);
engine.fadeOutSlotEnd(FADE_MS);
advance(1000);
check(
  '鳴っている効果音は絞らない（音量そのまま・止めない）',
  near(grinder.volume, grinderVolume) && grinder.paused === false,
  `volume=${grinder.volume} expect=${grinderVolume} paused=${grinder.paused}`
);
check(
  '予約済みの効果音は残る（合成キーの後半を捨てない）',
  engine._seqTimers.length === 1,
  `seq=${engine._seqTimers.length}`
);
check('フェードアウト中も効果音は鳴らせる', engine.playSfx('cup_put') === true);
advance(5600); // 後半（6.2 秒後）の予約を過ぎる
check(
  '後半の効果音も鳴る',
  engine.sfx.espresso_machine.paused === false,
  `paused=${engine.sfx.espresso_machine.paused}`
);

// --- 4. ミュート解除・音量スライダー・同じ枠の再受信で会話の音量が戻らない ---
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
waitFade();
engine.setMuted(true);
engine.setMuted(false);
advance(600);
check(
  '解除しても会話が戻らない（環境音は元の音量に戻る）',
  near(engine.dialogue.volume, 0) && near(engine.ambience.volume, engine.ambienceGain),
  `dialogue=${engine.dialogue.volume} ambience=${engine.ambience.volume}`
);
engine.setVoiceVolume(100);
engine.setAmbienceVolume(100);
advance(400);
check(
  '音量スライダーでも会話は戻らない（環境音はスライダーどおり）',
  near(engine.dialogue.volume, 0) && near(engine.ambience.volume, engine.ambienceGain),
  `dialogue=${engine.dialogue.volume} ambience=${engine.ambience.volume}`
);
engine.state.voiceLevel = 0.8;
engine.state.ambienceLevel = 0.3;
engine.resumeTracks(600);
advance(800);
check(
  '同じ枠の再受信（resumeTracks）でも会話は戻らない',
  near(engine.dialogue.volume, 0) && near(engine.ambience.volume, engine.ambienceGain),
  `dialogue=${engine.dialogue.volume} ambience=${engine.ambience.volume}`
);

// --- 5. 新しい枠の会話を組み直すと解除される ---
engine.setDialogueSource('audio/slot-a.mp3', 12);
check('同じ URL の再受信では解除しない', engine._slotFadeOut === true);
engine.setAmbienceSource(null);
check('環境音の差し替えでは解除しない（絞るのは会話だけ）', engine._slotFadeOut === true);
engine.setDialogueSource('audio/slot-b.mp3', 0);
check('別の URL（次の枠）で解除する', engine._slotFadeOut === false);
engine.dialogue.paused = true;
engine.dialogue.currentTime = 0;
engine.resumeTracks(600);
advance(800);
check(
  '新しい枠では元の音量へ戻る（会話）',
  near(engine.dialogue.volume, engine.voiceGain),
  `volume=${engine.dialogue.volume}`
);
check(
  '新しい枠では元の音量へ戻る（環境音）',
  near(engine.ambience.volume, engine.ambienceGain),
  `volume=${engine.ambience.volume}`
);

// 場面転換（新しい枠の頭）でも解除する
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
waitFade();
engine.playSlotTransition();
check('playSlotTransition で解除する', engine._slotFadeOut === false);

// 入店・退席・無音化でも解除する
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
waitFade();
engine.playEntrance();
check('playEntrance で解除する', engine._slotFadeOut === false);
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
waitFade();
engine.leave();
check('leave で解除する', engine._slotFadeOut === false);
seatWithTracks();
engine.fadeOutSlotEnd(FADE_MS);
waitFade();
engine.silence();
check('silence で解除する', engine._slotFadeOut === false);

// --- 6. 始めない条件（着席前・一時停止・ミュート） ---
seatWithTracks();
engine.state.seated = false;
check('着席前は始めない', engine.fadeOutSlotEnd(FADE_MS) === false && engine._slotFadeOut === false);
seatWithTracks();
engine.state.paused = true;
check('一時停止中は始めない', engine.fadeOutSlotEnd(FADE_MS) === false && engine._slotFadeOut === false);
seatWithTracks();
engine.state.muted = true;
check('ミュート中は始めない（すでに無音）', engine.fadeOutSlotEnd(FADE_MS) === false && engine._slotFadeOut === false);
engine.state.muted = false;

// --- 7. app.js の予約（slotEndMs から「終わる SLOT_END_FADE_MS 前」を出す） ---
const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const engineSource = fs
  .readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const fadeConst = source.match(/const SLOT_END_FADE_MS = (\d+);/);
const slackConst = source.match(/const SLOT_END_FADE_SLACK_MS = (\d+);/);
const stopFn = source.match(/function stopSlotFadeOut\(\) \{[\s\S]*?\n {2}\}\n/);
const schedFn = source.match(/function scheduleSlotFadeOut\(payload\) \{[\s\S]*?\n {2}\}\n/);
if (!fadeConst || !slackConst || !stopFn || !schedFn) {
  console.log(
    '[NG] app.js に SLOT_END_FADE_MS / SLOT_END_FADE_SLACK_MS / stopSlotFadeOut / scheduleSlotFadeOut が見つからない'
  );
  process.exit(1);
}
const fadeMs = Number(fadeConst[1]);
const slackMs = Number(slackConst[1]);
check('SLOT_END_FADE_MS は末尾の余韻（1.5 秒）に合わせる', fadeMs === FADE_MS, `fadeMs=${fadeMs}`);
check('SLOT_END_FADE_SLACK_MS は timeupdate の刻み程度（1 秒未満）', slackMs > 0 && slackMs <= 500, `slackMs=${slackMs}`);

let clock = 1000000;
const appTimers = [];
const appSet = (fn, ms) => {
  const timer = { at: clock + Math.max(0, Number(ms) || 0), fn, cancelled: false };
  appTimers.push(timer);
  return timer;
};
const appClear = (timer) => {
  if (timer) timer.cancelled = true;
};
const runAppTimers = () => {
  for (;;) {
    const due = appTimers.filter((timer) => !timer.cancelled && timer.at <= clock).sort((a, b) => a.at - b.at)[0];
    if (!due) return;
    due.cancelled = true;
    due.fn();
  }
};
const pendingDelays = () => appTimers.filter((timer) => !timer.cancelled && timer.at >= clock).map((timer) => timer.at - clock);
const appState = { seated: true, suspended: false, slotFadeId: null };
const fadeCalls = [];
// `remaining` は会話トラックの残り時間（audio-engine の dialogueRemainingMs() の戻り）。
// null の間は「残りが分からない」（読み込み前・旧エンジン）＝壁時計に従う。
// `remainingFn` を入れると、時計に連動した残り（7-12 の実測シミュレーション）を返す。
const appAudio = { remaining: null, fadeOutSlotEnd: (ms) => fadeCalls.push(ms) };
let remainingFn = null;
appAudio.dialogueRemainingMs = () => (remainingFn ? remainingFn() : appAudio.remaining);
const harness = new Function(
  'state',
  'audio',
  'nowMs',
  'debugLog',
  'setTimeout',
  'clearTimeout',
  'SLOT_END_FADE_MS',
  'SLOT_END_FADE_SLACK_MS',
  [stopFn[0], schedFn[0], 'return { stopSlotFadeOut, scheduleSlotFadeOut };'].join('\n')
);
const app = harness(appState, appAudio, () => clock, () => {}, appSet, appClear, fadeMs, slackMs);

// 7-1. 残り 60 秒 → (60 秒 - SLOT_END_FADE_MS) 後に予約され、SLOT_END_FADE_MS かけて絞る
app.scheduleSlotFadeOut({ slotEndMs: clock + 60000 });
const firstDelay = pendingDelays().pop();
check('終わる SLOT_END_FADE_MS 前に予約する', firstDelay === 60000 - fadeMs, `delay=${firstDelay}`);
clock += 60000 - fadeMs;
runAppTimers();
check(
  '時刻が来たら SLOT_END_FADE_MS かけて絞る',
  fadeCalls.length === 1 && fadeCalls[0] === fadeMs,
  `calls=${JSON.stringify(fadeCalls)}`
);

// 7-2. 途中入店で残りが短い → すぐに残り時間いっぱいで絞る
fadeCalls.length = 0;
appTimers.length = 0;
app.scheduleSlotFadeOut({ slotEndMs: clock + 500 });
runAppTimers();
check('残りが短い枠は残り時間で絞る', fadeCalls.length === 1 && fadeCalls[0] === 500, `calls=${JSON.stringify(fadeCalls)}`);

// 7-3. 背面タブでタイマーが遅れて来たら、残り時間に合わせ直す
fadeCalls.length = 0;
appTimers.length = 0;
app.scheduleSlotFadeOut({ slotEndMs: clock + 3000 });
clock += 2000; // 2 秒遅れて発火
runAppTimers();
check('遅れて来た予約は残り時間に合わせる', fadeCalls.length === 1 && fadeCalls[0] === 1000, `calls=${JSON.stringify(fadeCalls)}`);

// 7-4. 枠を越えている・終わる時刻が無い枠では予約しない
fadeCalls.length = 0;
appTimers.length = 0;
app.scheduleSlotFadeOut({ slotEndMs: clock - 1 });
app.scheduleSlotFadeOut({ slotEndMs: 0 });
app.scheduleSlotFadeOut({});
check('枠を越えている／時刻が無いときは予約しない', appTimers.length === 0, `timers=${appTimers.length}`);

// 7-5. 着席前・告知中は予約しない
appState.seated = false;
app.scheduleSlotFadeOut({ slotEndMs: clock + 60000 });
check('着席前は予約しない', appTimers.length === 0);
appState.seated = true;
appState.suspended = true;
app.scheduleSlotFadeOut({ slotEndMs: clock + 60000 });
check('告知中は予約しない', appTimers.length === 0);
appState.suspended = false;

// 7-6. 取り消し（枠が変わった・席を立った）
fadeCalls.length = 0;
appTimers.length = 0;
app.scheduleSlotFadeOut({ slotEndMs: clock + 60000 });
app.stopSlotFadeOut();
clock += 60000;
runAppTimers();
check('停止した予約は鳴らない', fadeCalls.length === 0, `calls=${JSON.stringify(fadeCalls)}`);

// 7-7. 予約を張り直すと前の予約は残らない（同じ枠の取り直し）
fadeCalls.length = 0;
appTimers.length = 0;
const base7 = clock;
app.scheduleSlotFadeOut({ slotEndMs: base7 + 10000 }); // 10 秒 - SLOT_END_FADE_MS 後に予約
app.scheduleSlotFadeOut({ slotEndMs: base7 + 8000 }); // 8 秒 - SLOT_END_FADE_MS に張り直し
clock = base7 + 8000 - fadeMs;
runAppTimers();
clock = base7 + 10000; // 前の予約が残っていたら、ここでもう一度鳴る
runAppTimers();
check(
  '張り直すと前の予約は残らない',
  fadeCalls.length === 1 && fadeCalls[0] === fadeMs,
  `calls=${JSON.stringify(fadeCalls)}`
);

// 7-8. 会話が壁時計より遅れている（残りがまだ多い）ときは、残りが SLOT_END_FADE_MS に
// なるまで絞り始めない。16:54 枠で最後のセリフが「グレーやネイビーなら、」で切れた件の
// 再発防止（会話は枠内の経過秒へシークして鳴らし始めるので壁時計より遅れて終わる）。
fadeCalls.length = 0;
appTimers.length = 0;
appAudio.remaining = 4500; // 壁時計の「枠の終わり 1.5 秒前」でも会話はまだ 4.5 秒残っている
app.scheduleSlotFadeOut({ slotEndMs: clock + 30000 });
clock += 30000 - fadeMs;
runAppTimers();
check(
  '会話がまだ残っているうちは絞り始めない',
  fadeCalls.length === 0,
  `calls=${JSON.stringify(fadeCalls)}`
);
const rearmDelay = pendingDelays().pop();
check(
  '残りが SLOT_END_FADE_MS になる時刻へ張り直す',
  rearmDelay === 4500 - fadeMs,
  `delay=${rearmDelay} expect=${4500 - fadeMs}`
);
appAudio.remaining = 1500; // 会話が進んで残りが SLOT_END_FADE_MS になった
clock += 4500 - fadeMs;
runAppTimers();
check(
  '残りが SLOT_END_FADE_MS になったら（枠の終わりを越えていても）絞る',
  fadeCalls.length === 1 && fadeCalls[0] === fadeMs,
  `calls=${JSON.stringify(fadeCalls)}`
);

// 7-9. 残りがフェードより短い（末尾に近い）ときは、残りの会話に合わせて絞る
fadeCalls.length = 0;
appTimers.length = 0;
appAudio.remaining = 900;
app.scheduleSlotFadeOut({ slotEndMs: clock + 50000 });
clock += 50000 - fadeMs;
runAppTimers();
check(
  '残りが短い会話は残りいっぱいで絞る',
  fadeCalls.length === 1 && fadeCalls[0] === 900,
  `calls=${JSON.stringify(fadeCalls)}`
);

// 7-10. 会話が終端（残り 0）なら絞らない（鳴っているものが無い）
fadeCalls.length = 0;
appTimers.length = 0;
appAudio.remaining = 0;
app.scheduleSlotFadeOut({ slotEndMs: clock + 50000 });
clock += 50000 - fadeMs;
runAppTimers();
check('会話が終わっていれば絞らない', fadeCalls.length === 0, `calls=${JSON.stringify(fadeCalls)}`);

// 7-11. 会話が止まったまま残りが減らないときは、絞らずに終わる（張り直しは続く）
fadeCalls.length = 0;
appTimers.length = 0;
appAudio.remaining = 6000;
app.scheduleSlotFadeOut({ slotEndMs: clock + 50000 });
clock += 50000 - fadeMs;
runAppTimers(); // 残り 6000 → 4500ms 後に張り直し
clock += 4500;
runAppTimers();
check('止まったままの会話では絞らない', fadeCalls.length === 0, `calls=${JSON.stringify(fadeCalls)}`);
check(
  '止まったままなら同じ残りで張り直す（枠の切り替えまで続く）',
  pendingDelays().pop() === 6000 - fadeMs,
  `delay=${pendingDelays().pop()}`
);
app.stopSlotFadeOut();
appTimers.length = 0;
appAudio.remaining = null; // 以降のテストは「残りが分からない」状態＝壁時計に従う

// 7-12. 16:54 枠（2026-12-23）の実測をそのまま置いた通し確認。
//   ・枠の尺 826 秒（`slotEndMs`）／MP3 は 826.47 秒
//   ・最後のセリフは 820.25 秒に始まり、発話は 824.56 秒で終わる（間に 0.5 秒の間）
//   ・端末の会話は壁時計より 3 秒遅れて鳴っていた（シークと読み込み待ち・入店演出）
// 壁時計どおりなら 826 - 1.5 = 824.5 秒（音声では 821.5 秒＝「グレーやネイビーなら、」の
// 直後）から絞り始めてしまう。残り時間に合わせれば 824.97 秒（発話の終わり 824.56 秒の
// あと）から絞り、MP3 の終わり 826.47 秒で 0 になる。
fadeCalls.length = 0;
appTimers.length = 0;
const LAG_MS = 3000;
const AUDIO_LEN_MS = 826470;
const SPEECH_END_MS = 824560;
const slotStart = clock;
const audioPosMs = () => clock - slotStart - LAG_MS; // 音声内の位置（ミリ秒）
remainingFn = () => Math.max(0, AUDIO_LEN_MS - audioPosMs());
let fadeStartAudioMs = null;
const fadeOutSlotEnd = appAudio.fadeOutSlotEnd;
appAudio.fadeOutSlotEnd = (ms) => {
  fadeStartAudioMs = audioPosMs();
  fadeOutSlotEnd(ms);
};
app.scheduleSlotFadeOut({ slotEndMs: slotStart + 826000 });
let guard = 0;
while (fadeCalls.length === 0 && guard < 20) {
  const delay = pendingDelays().pop();
  if (delay === undefined) break;
  clock += delay;
  runAppTimers();
  guard += 1;
}
check(
  '（前提）壁時計どおりなら最後のセリフの途中から絞っていた',
  826000 - fadeMs - LAG_MS < SPEECH_END_MS,
  `audio=${826000 - fadeMs - LAG_MS}ms speechEnd=${SPEECH_END_MS}ms`
);
check(
  '16:54 枠: 絞り始めは最後のセリフが終わったあと（音声内 824.97 秒）',
  fadeStartAudioMs === AUDIO_LEN_MS - fadeMs && fadeStartAudioMs > SPEECH_END_MS,
  `audio=${fadeStartAudioMs}ms speechEnd=${SPEECH_END_MS}ms`
);
check(
  '16:54 枠: 1.5 秒かけて MP3 の終わりちょうどで 0 になる',
  fadeCalls.length === 1 && fadeCalls[0] === fadeMs,
  `calls=${JSON.stringify(fadeCalls)}`
);
appAudio.fadeOutSlotEnd = fadeOutSlotEnd;
remainingFn = null;
app.stopSlotFadeOut();
appTimers.length = 0;

// --- 8. 画面側の配線（呼び忘れ・止め忘れの防止） ---
check('startStream が枠の頭で予約する', /confirmDialogueAudio\(payload\);\s*\n\s*\/\/[^\n]*\n\s*scheduleSlotFadeOut\(payload\);/.test(source));
check('同じ枠の再受信でも予約を張り直す', /scheduleSlotFadeOut\(payload\);\s*\n\s*return;/.test(source));
check('stopSchedule（席を立つ・告知・準備中）で予約を取り消す', /function stopSchedule\(\) \{[\s\S]{0,80}stopSlotFadeOut\(\);/.test(source));
check('停止・休止の告知へ移るときも取り消す', /stopSlotFadeOut\(\);\s*\n\s*audio\.silence\(\);/.test(source));
check('予約は会話トラックの残り時間で絞り始めを決める', /audio\.dialogueRemainingMs\(\)/.test(schedFn[0]));
check(
  'audio-engine.js に会話の残り時間（dialogueRemainingMs）がある',
  /dialogueRemainingMs\(\) \{/.test(engineSource)
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nslot end fade checks passed');
