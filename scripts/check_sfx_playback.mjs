#!/usr/bin/env node
/* =========================================================
 * 効果音の再生（合成キー・旧キー・音量・アンロック競合）の検証
 * ---------------------------------------------------------
 * 「一部の効果音が鳴らない」の原因になりやすい経路を、DOM の Audio と
 * タイマーをスタブして確かめる。
 *
 *   ・coffee_brew（ミル → エスプレッソ）が 6.2 秒あけて順に鳴る
 *   ・席を立つ／一時停止／環境音OFF で、あとから鳴る分の予約が破棄される
 *   ・廃止した cup_clink は espresso_machine として鳴る（配信済みの枠のため）
 *   ・unlock()（自動再生の解除）の後片付けが、始まったばかりの効果音を止めない
 *   ・音源の読み込み失敗はコンソールに警告する（無音で見逃さない）
 *   ・再入店・休止明けで、同じ枠の音声を新しい「枠内の経過秒」へシークし直す
 *     （字幕の基準 startOffsetSec と再生位置がずれたまま戻らなくなるのを防ぐ）
 *
 *   npm run check:sfx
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
    this.playCalls = 0;
    this._pending = [];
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
    return new Promise((resolve) => this._pending.push(resolve));
  }

  pause() {
    this.paused = true;
  }

  load() {}

  /** 再生開始（play() の Promise）を解決する */
  resolvePlay() {
    const pending = this._pending;
    this._pending = [];
    pending.forEach((resolve) => resolve());
  }
}

// タイマーは仮想時計。6.2 秒待たずに合成キーの 2 音目を確かめる。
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
    const due = timers.filter((timer) => !timer.cancelled && timer.at <= now).sort((a, b) => a.at - b.at)[0];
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

const warnings = [];
const win = {
  Audio: FakeAudio,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  requestAnimationFrame: () => {}, // フェードは検証対象外（音量は直接見る）
  console: { warn: (...args) => warnings.push(args.join(' ')) },
};
globalThis.window = win;
globalThis.Audio = FakeAudio;
const realWarn = console.warn;
console.warn = (...args) => warnings.push(args.join(' '));

await import('../public/js/audio-engine.js');
const engine = win.cafeAudio;

// 着席・環境音ON・音量 30%（既定）の状態にする
engine.state.seated = true;
engine.state.paused = false;
engine.state.ambienceEnabled = true;
engine.state.ambienceLevel = 0.3;
engine._unlocked = true; // アンロック競合の検証だけ、あとで false に戻す

const near = (a, b) => Math.abs(a - b) < 0.001;
const grinder = engine.sfx.coffee_grinder;
const espresso = engine.sfx.espresso_machine;

// 1. 合成キー（coffee_brew = ミル → エスプレッソ）
let grinderBefore = grinder.playCalls;
let espressoBefore = espresso.playCalls;
check('coffee_brew は再生したことを返す', engine.playSfx('coffee_brew') === true);
check('coffee_brew でミルがすぐ鳴る', grinder.playCalls === grinderBefore + 1, `playCalls=${grinder.playCalls}`);
check('coffee_brew の抽出はまだ鳴らない', espresso.playCalls === espressoBefore, `playCalls=${espresso.playCalls}`);
advance(6200);
check('6.2 秒後にエスプレッソの抽出が鳴る', espresso.playCalls === espressoBefore + 1, `playCalls=${espresso.playCalls}`);

// 2. 席を立つと、あとから鳴る分の予約は破棄される
grinderBefore = grinder.playCalls;
espressoBefore = espresso.playCalls;
engine.playSfx('coffee_brew');
engine.leave();
advance(20000);
check('席を立つと抽出の予約は破棄される', espresso.playCalls === espressoBefore, `playCalls=${espresso.playCalls}`);

// 3. 一時停止でも予約は破棄される
engine.state.seated = true;
engine.state.paused = false;
espressoBefore = espresso.playCalls;
engine.playSfx('coffee_brew');
engine.setPaused(true);
advance(20000);
check('一時停止で抽出の予約は破棄される', espresso.playCalls === espressoBefore, `playCalls=${espresso.playCalls}`);
engine.setPaused(false);

// 4. 廃止キーの読み替え・未定義キー
const espBefore = espresso.playCalls;
check('旧キー cup_clink は espresso_machine として鳴る', engine.playSfx('cup_clink') === true && espresso.playCalls === espBefore + 1, `playCalls=${espresso.playCalls}`);
check('未定義キーは false を返す（例外にしない）', engine.playSfx('chair_scrape') === false);

// 4.5 別テイク（SFX_TAKES）。同じ動作の素材が複数あるキーは、鳴らすたびに切り替わる
//     （毎回同じ「置く音」が続くと機械的に聞こえるため）。
const cupPut = engine.sfx.cup_put;
const takeSrc = () => cupPut.getAttribute('src');
const firstTake = takeSrc();
const playsBeforeTakes = cupPut.playCalls;
engine.playSfx('cup_put');
check('別テイクの 1 回目は第 1 テイク', takeSrc() === firstTake, takeSrc());
engine.playSfx('cup_put');
check('別テイクの 2 回目は別テイクへ切り替わる', takeSrc() !== firstTake && takeSrc().includes('cup-put-2.m4a'), takeSrc());
engine.playSfx('cup_put');
check('別テイクは 3 回目で第 1 テイクへ戻る', takeSrc() === firstTake, takeSrc());
check('別テイクでも毎回鳴る', cupPut.playCalls === playsBeforeTakes + 3, `playCalls=${cupPut.playCalls}`);
// ペンの筆記は 3 秒近く続くので、同じ音の繰り返しが目立つ（署名 → メモ → また署名）。
// 素材 2 本を交互に鳴らす。
const penWrite = engine.sfx.pen_write;
const penSrc = () => penWrite.getAttribute('src');
const firstPenTake = penSrc();
const penPlaysBefore = penWrite.playCalls;
engine.playSfx('pen_write');
check('筆記の 1 回目は第 1 テイク', penSrc() === firstPenTake, penSrc());
engine.playSfx('pen_write');
check('筆記の 2 回目は別テイクへ切り替わる', penSrc() !== firstPenTake && penSrc().includes('pen-write-2.m4a'), penSrc());
engine.playSfx('pen_write');
check('筆記の別テイクは 3 回目で第 1 テイクへ戻る', penSrc() === firstPenTake, penSrc());
check('筆記の別テイクでも毎回鳴る', penWrite.playCalls === penPlaysBefore + 3, `playCalls=${penWrite.playCalls}`);
const chair = engine.sfx.chair_pull;
const chairSrc = chair.getAttribute('src');
engine.playSfx('chair_pull');
check('別テイクの無いキーは音源を差し替えない', chair.getAttribute('src') === chairSrc, chair.getAttribute('src'));

// 5. 音量（SFX_GAIN × SFX_MASTER_GAIN）。0.5〜0.9 秒の短い音は会話に埋もれないよう
//    素材ごとに持ち上げつつ、既定 30% では最大でも実音量 0.28 前後に収める（イヤホン基準）。
const SFX_MASTER_GAIN = 0.72;
engine.playSfx('espresso_machine');
check(
  'espresso_machine は控えめ（1.4 倍）',
  near(espresso.volume, 0.3 * 0.4 * SFX_MASTER_GAIN * 1.4),
  `volume=${espresso.volume}`
);
engine.playSfx('cup_put');
check(
  'cup_put は聞こえる音量（3.0 倍）',
  near(engine.sfx.cup_put.volume, 0.3 * 0.4 * SFX_MASTER_GAIN * 3.0),
  `volume=${engine.sfx.cup_put.volume}`
);
const maxSfxVolume = 0.3 * 0.4 * SFX_MASTER_GAIN * 3.2; // cup_put_table
check(
  '既定30%の最大効果音は25〜30%帯',
  maxSfxVolume >= 0.25 && maxSfxVolume <= 0.3,
  `max=${maxSfxVolume.toFixed(3)}`
);

// 5.5 カウンター席の距離感（SFX_NEARBY_GAIN）。視聴者はカウンターに座っている前提で、
//     ドア・食器・コーヒー以外（椅子・鞄・服・紙・キーボード・スマホ・足音・ペン・レジ）は
//     「隣の席の音」として 65% に抑える（試聴で「耳元で鳴っている」との指摘）。
const SFX_NEARBY_GAIN = 0.65;
const baseVolume = (gain) => 0.3 * 0.4 * SFX_MASTER_GAIN * gain;
engine.playSfx('page_turn');
check(
  'その他の効果音は 65%（page_turn 2.2 倍）',
  near(engine.sfx.page_turn.volume, baseVolume(2.2 * SFX_NEARBY_GAIN)),
  `volume=${engine.sfx.page_turn.volume.toFixed(4)} / 期待 ${baseVolume(2.2 * SFX_NEARBY_GAIN).toFixed(4)}`
);
engine.playSfx('bag_put');
check(
  'いちばん大きい「その他」も 65%（bag_put 3.4 倍）',
  near(engine.sfx.bag_put.volume, baseVolume(3.4 * SFX_NEARBY_GAIN)),
  `volume=${engine.sfx.bag_put.volume.toFixed(4)}`
);
engine.playSfx('door_open');
check(
  'ドアの音は下げない（door_open 2.0 倍）',
  near(engine.sfx.door_open.volume, baseVolume(2.0)),
  `volume=${engine.sfx.door_open.volume.toFixed(4)}`
);
engine.playSfx('coffee_grinder');
check(
  'コーヒーの音は下げない（coffee_grinder 1.9 倍）',
  near(engine.sfx.coffee_grinder.volume, baseVolume(1.9)),
  `volume=${engine.sfx.coffee_grinder.volume.toFixed(4)}`
);
const loudestNearby = baseVolume(3.4 * SFX_NEARBY_GAIN);
check(
  '抑えた音は食器の最大より必ず小さい',
  loudestNearby < maxSfxVolume,
  `${loudestNearby.toFixed(3)} < ${maxSfxVolume.toFixed(3)}`
);
// 2026-12 追加（ペン・レジ）。ペンの筆記は紙（paper_rustle 2.6）と同じ擦れ系、
// クリックは短い 1 打なので bag_put と同じ上限まで持ち上げる。レジは金属音が残るので控えめ。
engine.playSfx('pen_write');
check(
  'ペンで書く音は紙と同じ（pen_write 2.6 倍）',
  near(engine.sfx.pen_write.volume, baseVolume(2.6 * SFX_NEARBY_GAIN)),
  `volume=${engine.sfx.pen_write.volume.toFixed(4)}`
);
engine.playSfx('pen_click');
check(
  'ペンのクリックは抑えた音の上限（pen_click 3.4 倍）',
  near(engine.sfx.pen_click.volume, baseVolume(3.4 * SFX_NEARBY_GAIN)),
  `volume=${engine.sfx.pen_click.volume.toFixed(4)}`
);
check(
  'ペンのクリックは食器の最大を超えない',
  baseVolume(3.4 * SFX_NEARBY_GAIN) < maxSfxVolume,
  `${baseVolume(3.4 * SFX_NEARBY_GAIN).toFixed(3)} < ${maxSfxVolume.toFixed(3)}`
);
engine.playSfx('register_open');
check(
  'レジは控えめ（register_open 2.0 倍）',
  near(engine.sfx.register_open.volume, baseVolume(2.0 * SFX_NEARBY_GAIN)),
  `volume=${engine.sfx.register_open.volume.toFixed(4)}`
);

// 6. アンロック（自動再生の解除）と入店のドア音の競合
engine._unlocked = false;
const doorOpen = engine.sfx.door_open;
const pageTurn = engine.sfx.page_turn;
engine.unlock(); // 全音源を 0 音量で再生開始（Promise は保留のまま）
engine.playSfx('door_open'); // 同じタップの直後に本物の再生が始まる
const doorVolume = doorOpen.volume;
Object.keys(engine.sfx).forEach((key) => engine.sfx[key].resolvePlay());
engine.ambience.resolvePlay();
// Promise の then（アンロックの後片付け）が走るのを待つ
await new Promise((resolve) => setImmediate(resolve));
check('アンロックの後片付けでドア音が止まらない', doorOpen.paused === false, `paused=${doorOpen.paused}`);
check('アンロックの後片付けでドア音の音量が戻らない', near(doorOpen.volume, doorVolume), `volume=${doorOpen.volume} / 期待 ${doorVolume}`);
check('触っていない音源はアンロックで停止する', pageTurn.paused === true, `paused=${pageTurn.paused}`);

// 7. 音源の読み込み失敗はコンソールに警告する
engine.sfx.typing.dispatchEvent(new Event('error'));
check(
  '読み込み失敗を警告する',
  warnings.some((line) => line.includes('効果音を読み込めませんでした') && line.includes('typing.m4a')),
  warnings.join(' / ')
);

// 9. 途中入店・休止明け・再入店: 同じ枠の音声でも「枠内の経過秒」が進んでいれば合わせ直す。
//    ここを省くと、字幕の基準（startOffsetSec）と会話音声の位置がその差だけずれたまま
//    最後まで戻らない（＝字幕だけが先に進む）。
{
  const dialogue = engine.dialogue;
  const url = '/audio/2026-12-07T09:00.mp3';

  engine._dialogueUrl = null;
  dialogue.currentTime = 0;
  engine.setDialogueSource(url, 120);
  dialogue.dispatchEvent(new Event('loadedmetadata')); // メタデータ到着（シーク実行）
  dialogue.readyState = 1; // 以降は読み込み済みとして扱う
  check('初回は枠の経過秒へシークする', near(dialogue.currentTime, 120), `currentTime=${dialogue.currentTime}`);

  dialogue.currentTime = 420; // 5 分ほど聴いてから席を立つ
  engine.leave();
  engine.setDialogueSource(url, 600); // 再入店（枠内の経過秒は 600 秒）
  check('再入店では新しい経過秒へシークし直す', near(dialogue.currentTime, 600), `currentTime=${dialogue.currentTime}`);

  dialogue.currentTime = 601.2;
  engine.setDialogueSource(url, 600.6); // 誤差 1 秒未満（/api/current の再取得など）
  check('わずかな差ではシークし直さない', near(dialogue.currentTime, 601.2), `currentTime=${dialogue.currentTime}`);
}

// 10. 環境音・効果音OFF のときは鳴らさない
engine.state.ambienceEnabled = false;
const callsWhenOff = espresso.playCalls;
check('環境音OFFでは効果音を鳴らさない', engine.playSfx('coffee_grinder') === false && espresso.playCalls === callsWhenOff);
engine.state.ambienceEnabled = true;

// 10. 枠の切り替え・長い停止の再開: URL 差し替え後に鳴らし直す
{
  engine.state.seated = true;
  engine.state.paused = false;
  engine.state.voiceEnabled = true;
  engine.state.ambienceEnabled = true;

  const dialogue = engine.dialogue;
  const ambience = engine.ambience;
  engine.setDialogueSource('/audio/2026-12-07T10:00.mp3', 10);
  dialogue.readyState = 1;
  dialogue.paused = true;
  ambience.paused = true;

  const dialogueBefore = dialogue.playCalls;
  const ambienceBefore = ambience.playCalls;
  engine.resumeTracks(600);
  check('resumeTracks は会話を鳴らし直す', dialogue.playCalls === dialogueBefore + 1, `playCalls=${dialogue.playCalls}`);
  check('resumeTracks は環境音も鳴らし直す', ambience.playCalls === ambienceBefore + 1, `playCalls=${ambience.playCalls}`);

  engine.setPaused(true);
  const dialoguePaused = dialogue.playCalls;
  engine.resumeTracks(600);
  check('一時停止中は resumeTracks で鳴らさない', dialogue.playCalls === dialoguePaused, `playCalls=${dialogue.playCalls}`);
  engine.setPaused(false);
}

// 15. 背景音（Track 2）の既定は cafe-ambience（店内のざわめき）
//     2026-12 に一度 chatter-ambience（他の客の話し声）へ差し替えたが、店内の
//     ざわめきへ戻した（違和感のため）。配信は AAC の `.m4a`（mp3 のループ継ぎ目で
//     プツッと鳴っていたのを、素材側のフェードで消したため）。`ambience_key` が
//     空のとき＝`null` を渡したときに必ず既定へ戻ることを、実際の src と音量補正で
//     確かめる（定数だけ直して参照が残っていると、既定が鳴らないまま気づけない）。
//     以降の検証は環境音の src を書き換えるので、先に済ませる。
{
  const src = engine.ambience.getAttribute('src');
  check('既定の環境音は cafe-ambience（店内のざわめき／AAC）', /cafe-ambience\.m4a(\?v=[0-9a-f]{8})?$/.test(src), src);
  check('既定の環境音はループする', engine.ambience.loop === true);
  check('既定の環境音の音量補正は 1.0 倍（基準）', near(engine.ambienceBoost, 1.0), `boost=${engine.ambienceBoost}`);

  engine.setAmbienceSource('chatter-ambience.mp3');
  check('chatter-ambience へ切り替えると補正は 2.7', near(engine.ambienceBoost, 2.7), `boost=${engine.ambienceBoost}`);

  engine.setAmbienceSource(null);
  const back = engine.ambience.getAttribute('src');
  check(
    'ambience_key が空なら既定（cafe-ambience）へ戻る',
    /cafe-ambience\.m4a(\?v=[0-9a-f]{8})?$/.test(back) && near(engine.ambienceBoost, 1.0),
    `${back} / boost=${engine.ambienceBoost}`
  );

  // 旧名（`ambience_key = cafe-ambience.mp3`）は今の配信ファイルへ読み替える。
  engine.setAmbienceSource('cafe-ambience.mp3');
  check(
    '旧名 cafe-ambience.mp3 は .m4a へ読み替える',
    /cafe-ambience\.m4a(\?v=[0-9a-f]{8})?$/.test(engine.ambience.getAttribute('src')) &&
      near(engine.ambienceBoost, 1.0),
    `${engine.ambience.getAttribute('src')} / boost=${engine.ambienceBoost}`
  );
}

// 16. 効果音・環境音の URL には内容ハッシュ（SOUND_VERSION）が付く（2026-12）
//     `/sounds/*` は `_headers` で `max-age=86400`。URL が同じままだと、差し替えた
//     音源が edge のキャッシュに阻まれて届かない（ドアベルの修正が反映されなかった）。
{
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8');
  const version = source.match(/const SOUND_VERSION = '([0-9a-f]{8})';/)?.[1] || '';
  check('音源バージョン（SOUND_VERSION）が焼き込まれている', version && version !== '00000000', version);
  check(
    '効果音の URL に ?v= が付く',
    engine.sfx.door_bell.src === `sounds/door-bell.m4a?v=${version}`,
    engine.sfx.door_bell.src
  );

  engine.setAmbienceSource('rain-ambience.mp3');
  check(
    '環境音（ファイル名だけ渡した場合）にも ?v= が付く',
    engine.ambience.getAttribute('src') === `sounds/rain-ambience.mp3?v=${version}`,
    engine.ambience.getAttribute('src')
  );
  check(
    '?v= が付いても音量補正（AMBIENCE_GAIN）は引ける',
    near(engine.ambienceBoost, 1.7),
    `boost=${engine.ambienceBoost}`
  );

  engine.setAmbienceSource('https://cdn.example.com/rain-ambience.mp3');
  check(
    '外部 URL（R2 など）はそのまま使う',
    engine.ambience.getAttribute('src') === 'https://cdn.example.com/rain-ambience.mp3',
    engine.ambience.getAttribute('src')
  );
}

// 17. 場面転換（枠の切り替わり）は「ドアが開く → ベル → ドアが閉まる」を控えめな音量で鳴らす（2026-12）
//     枠の終わりにドアを閉める音を置くと「閉まる → 環境音だけ → ベル単体」と分断されるため、
//     新しい枠の頭で 3 音をひと続きにする。並びは入店演出（TIMELINE）と同じで、音量だけ
//     TRANSITION_GAIN（0.7 倍）を掛け、環境音（既定 30% で 0.12）と同じ帯に収める。
{
  engine.state.seated = true;
  engine.state.paused = false;
  engine.state.muted = false;
  engine.state.ambienceEnabled = true;
  engine.state.ambienceLevel = 0.3;
  engine._entranceDone = true;

  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8');
  const transitionGain = Number(source.match(/const TRANSITION_GAIN = ([0-9.]+);/)?.[1] || 0);
  check('場面転換の音量係数（TRANSITION_GAIN）は 0.7', near(transitionGain, 0.7), `gain=${transitionGain}`);

  const open = engine.sfx.door_open;
  const bell = engine.sfx.door_bell;
  const close = engine.sfx.door_close;
  const before = { open: open.playCalls, bell: bell.playCalls, close: close.playCalls };

  check('playSlotTransition は再生したことを返す', engine.playSlotTransition() === true);
  advance(0); // 0ms の予約（開く音）を仮想時計で進める
  check(
    '0.0秒: ドアが開く（ベルと閉まる音はまだ）',
    open.playCalls === before.open + 1 && bell.playCalls === before.bell && close.playCalls === before.close,
    `${open.playCalls - before.open}/${bell.playCalls - before.bell}/${close.playCalls - before.close}`
  );
  advance(400);
  check(
    '0.4秒: ベルが鳴る（閉まる音はまだ）',
    bell.playCalls === before.bell + 1 && close.playCalls === before.close,
    `${bell.playCalls - before.bell}/${close.playCalls - before.close}`
  );
  advance(1400); // 1.8 秒
  check(
    '1.8秒: ドアが閉まる',
    close.playCalls === before.close + 1,
    `close=${close.playCalls - before.close}`
  );
  check(
    '開く音は控えめ（door_open 2.0 × 0.7）',
    near(open.volume, baseVolume(2.0 * transitionGain)),
    `volume=${open.volume.toFixed(4)} / 期待 ${baseVolume(2.0 * transitionGain).toFixed(4)}`
  );
  check(
    'ベルは控えめ（door_bell 1.6 × 0.7）',
    near(bell.volume, baseVolume(1.6 * transitionGain)),
    `volume=${bell.volume.toFixed(4)} / 期待 ${baseVolume(1.6 * transitionGain).toFixed(4)}`
  );
  check(
    '閉まる音は控えめ（door_close 1.8 × 0.7）',
    near(close.volume, baseVolume(1.8 * transitionGain)),
    `volume=${close.volume.toFixed(4)} / 期待 ${baseVolume(1.8 * transitionGain).toFixed(4)}`
  );
  const ambienceVolume = 0.3 * 0.4; // 既定 30% の環境音（cafe-ambience は補正 1.0）
  check(
    '場面転換の 3 音は環境音と同じ帯（0.09〜0.13）に収まる',
    [open.volume, bell.volume, close.volume].every((volume) => volume > 0.09 && volume < 0.13),
    `${open.volume.toFixed(3)}/${bell.volume.toFixed(3)}/${close.volume.toFixed(3)}（環境音 ${ambienceVolume.toFixed(2)}）`
  );

  // 環境音・効果音 OFF（またはミュート）では鳴らさない
  engine.state.ambienceEnabled = false;
  check('環境音・効果音OFFでは鳴らさない', engine.playSlotTransition() === false);
  engine.state.ambienceEnabled = true;
  engine.state.muted = true;
  check('ミュート中は鳴らさない', engine.playSlotTransition() === false);
  engine.state.muted = false;

  // 入店演出（playEntrance）のドア音は通常音量のまま（TRANSITION_GAIN は掛からない）
  engine.playEntrance();
  advance(0);
  check(
    '入店演出のドア音は通常音量（door_open 2.0 倍のまま）',
    near(open.volume, baseVolume(2.0)),
    `volume=${open.volume.toFixed(4)} / 期待 ${baseVolume(2.0).toFixed(4)}`
  );
  engine.leave();
}

console.warn = realWarn;
console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);

