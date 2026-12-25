/* =========================================================
 * KIKI-MIMI — カフェ音響エンジン（audio-engine.js）
 * ---------------------------------------------------------
 * 「席に着く」タップからの入店演出（ドア開閉・ベル・環境音・会話）を
 * すべてこのモジュールで管理する。
 *
 * 素材（public/sounds/）
 *   door-open.m4a      … 入口のノブを回してドアを開ける音（ステレオ AAC）
 *   door-bell.m4a      … 入店ベル（カランコロン）
 *   cafe-ambience.m4a  … 店内のざわめき（ループ／既定。AAC の .m4a）
 *   chatter-ambience.mp3 … 他の客の話し声（ループ／`ambience_key` で切り替え可）
 *   rain-ambience.mp3  … 雨の環境音（ループ／APIの ambienceUrl で差し替え可）
 *   door-close.m4a     … 背後でドアがパタンと閉まる音（ステレオ AAC）
 *   chair-pull.m4a / cup-put.m4a / cup-put-table.m4a
 *   pour-water.m4a / page-turn.m4a / typing.m4a / phone-tap.m4a / phone-vibrate.m4a
 *   ice-glass.m4a / footsteps.m4a
 *   put-item.m4a / bag-open.m4a / bag-put.m4a / zipper.m4a / cup-stir.m4a / paper-rustle.m4a
 *     … 2026-12 に足した動作音（物を置く・鞄・ファスナー・混ぜる・紙）
 *   cup-put-2.m4a / cup-put-table-2.m4a / mug-put.m4a / zipper-2.m4a
 *     … 同じ動作の別テイク（`SFX_TAKES`。1 つのキーで順番に鳴らす）
 *   coffee-grinder.m4a / espresso-machine.m4a … マスターの淹れる音（背景）
 *   … 店内SE。meta/{slot}.json の se[].sound（アンダースコア名）で指定する。
 *   `coffee_brew` は合成キーで、ミル → エスプレッソの 2 音を続けて鳴らす
 *   （「背景でマスターがコーヒーを淹れている」＝1 杯ぶんの音）。
 *
 * 2026-12: 店内SE は MP3 96kbps → **AAC-LC 64kbps（`.m4a`）** へ移した。ラウドネスは
 * 生成時に揃えているので `SFX_GAIN` は据え置き（実測差は 1.2dB 以内）。同じ音量で
 * 1 ファイル 3 割ほど小さくなる（合計 839KB → 567KB）。環境音のうち代替の 2 本
 * （chatter / rain）は MP3 64kbps のまま。
 *
 * 入店シーケンス（タップ＝0.0秒）
 *   0.0s ドアが開く
 *   0.4s ドアベル
 *   0.6s 環境音フェードイン開始（2.5秒かけて）
 *   1.8s ドアが閉まる
 *   2.8s 会話（VOICEVOX）フェードイン開始（1.5秒かけて）
 *
 * 枠切替シーケンス（場面転換＝新しい枠の開始が 0.0 秒。playSlotTransition()）
 *   0.0s ドアが開く
 *   0.4s ドアベル
 *   1.8s ドアが閉まる
 *   並びは入店シーケンスと同じで、音量だけ TRANSITION_GAIN（0.7 倍）で控えめにする。
 *   枠の終わりにドアを閉める音は置かない（開く→ベル→閉まるを枠の頭にまとめる）。
 *
 * 枠の終わりのフェードアウト（fadeOutSlotEnd()）
 *   旧 exit_sequence（椅子→足音→ドア）は公開イベントから外し、台本も最後のセリフの
 *   あとに短い余韻（1.5 秒）だけを残して枠を閉じるため、最後の会話がプツッと切れて
 *   「この回はここで終わり」という手掛かりが無かった。
 *   そこで枠の終わりの直前（app.js が slotEndMs から計算した 1.5 秒）で**会話だけ**を 0 まで絞り、
 *   店内の環境音と効果音はそのまま流したまま次の枠の場面転換へ繋ぐ（環境音・効果音を
 *   絞ると、そこだけ配信が落ちたように聞こえるため絞らない）。
 *   フェード中は `_slotFadeTarget()` が会話の目標音量として 0 を返すので、ミュート解除・
 *   音量スライダー・同じ枠の再受信で音量が戻らない。解除するのは新しい枠の会話を
 *   組み直すとき（setDialogueSource）と入店・場面転換・退席・無音化。
 *
 * 「店内の環境音・効果音」OFF のときは入店用の効果音を鳴らさず、
 * 会話も 0.0 秒から合流させる。
 *
 * 画面の「ミュート／解除」は setMuted(true/false)。音量を 0 にするだけで
 * 再生は止めない（24/7 のライブ配信で、戻ったときに会話が飛ばないように）。
 * 全トラックを止める setPaused(true/false) も内部向けに残している。
 *
 * メンテナンス・休止中は silence() を呼ぶ。着席状態は保ったまま
 * 環境音・会話・効果音を止める（閉店中の店内にざわめきを残さない）。
 * ========================================================= */
(function (global) {
  'use strict';

  var SOUND_BASE = 'sounds/';

  // 効果音・環境音の URL に付ける内容ハッシュ（`npm run assets:stamp` が書き換える）。
  // `/sounds/*` は `public/_headers` で `max-age=86400` を付けているため、ファイルを
  // 差し替えても URL が同じままだと、**最大 1 日ぶん古い音が鳴る**（2026-12 に
  // ドアベルの高音を直した版が edge のキャッシュに阻まれて届かなかった）。
  // 音源が 1 つでも変わればこの値が変わり、URL ごと変わる＝取り直される。
  const SOUND_VERSION = '1c7eb844';

  /** 音源 URL（内容ハッシュ付き）。未 stamp（00000000）のときは付けない */
  function soundUrl(file) {
    if (!file) return '';
    const versioned = SOUND_VERSION && SOUND_VERSION !== '00000000';
    return versioned ? `${SOUND_BASE}${file}?v=${SOUND_VERSION}` : SOUND_BASE + file;
  }

  /**
   * 店の背景音（Track 2）の既定。
   *
   * 2026-12 に一度「他の客の話し声」(`chatter-ambience`) へ差し替えたが、店内の
   * ざわめきの方が落ち着くと判断して **`cafe-ambience` に戻した**。話し声は
   * `system_configs.ambience_key` で切り替えられるので、そちらは残してある。
   *
   * 既定のファイルは `.m4a`（AAC）。以前の `cafe-ambience.mp3` は素材の末尾が
   * 振幅 3000 のまま切れており、ループの継ぎ目で毎分「プツッ」と鳴っていた。
   * 素材側で前後に 30〜40ms のフェードを入れた AAC を配信し、継ぎ目の段差を
   * 2/32768（＝ほぼ無音）まで落としてある。容器は MP4（`.m4a`）にすること:
   * 生の ADTS（`.aac`）だとブラウザは長さを 61.08 秒として扱い（プリロール／
   * パディングを含むため）、ループのたびに約 0.39 秒の余分が入る。MP4 なら
   * 編集リストで 60.697 秒＝素材どおりに切れる（2026-12 にヘッドレス Chrome で実測）。
   */
  const DEFAULT_AMBIENCE_FILE = 'cafe-ambience.m4a';

  /**
   * 旧ファイル名の読み替え（`system_configs.ambience_key` に残っている値用）。
   * `cafe-ambience` を `.m4a` へ移したので、mp3 を指していても 404 にせず
   * 同じ音へ寄せる。音量補正（`AMBIENCE_GAIN`）は旧名でも引けるようにしてある。
   */
  const AMBIENCE_ALIASES = {
    'cafe-ambience.mp3': 'cafe-ambience.m4a',
  };

  /** 環境音のファイル名を今の配信ファイルへ読み替える */
  function resolveAmbienceFile(file) {
    return AMBIENCE_ALIASES[file] || file;
  }

  // meta/{slot}.json の sound 名 → 実ファイル名
  const SFX_FILES = {
    door_open: 'door-open.m4a',
    door_bell: 'door-bell.m4a',
    door_close: 'door-close.m4a',
    chair_pull: 'chair-pull.m4a',
    cup_put: 'cup-put.m4a',
    cup_put_table: 'cup-put-table.m4a',
    pour_water: 'pour-water.m4a',
    page_turn: 'page-turn.m4a',
    typing: 'typing.m4a',
    phone_tap: 'phone-tap.m4a',
    phone_vibrate: 'phone-vibrate.m4a',
    ice_glass: 'ice-glass.m4a',
    cloth_rustle: 'cloth-rustle.m4a',
    cloth_fall: 'cloth-fall.m4a',
    footsteps: 'footsteps.m4a',
    coffee_grinder: 'coffee-grinder.m4a',
    espresso_machine: 'espresso-machine.m4a',
    // 2026-12 追加。音源の無かった店内の動作（物を置く・鞄・ファスナー・紙・混ぜる）
    put_item: 'put-item.m4a',
    bag_open: 'bag-open.m4a',
    bag_put: 'bag-put.m4a',
    zipper: 'zipper.m4a',
    cup_stir: 'cup-stir.m4a',
    paper_rustle: 'paper-rustle.m4a',
    // 2026-12 追加。ペン（手書き・サイン）とレジ。手書きは「音源が無い」として
    // 無音にしていた動作で、字幕だけ動いて手元が静かだった。
    pen_write: 'pen-write.m4a',
    pen_click: 'pen-click.m4a',
    register_open: 'register-open.m4a',
    // 2026-12 追加。退店の一連の音（椅子 → 足音 → ドア開け → ドア閉め、約 8 秒）。
    // シナリオの末尾に自動で置かれる専用キー（scripts/generate.py の
    // repair_exit_sequence）で、個別の 4 キーを 2 秒間隔で鳴らす代わりに
    // この 1 本で境目を締める。椅子・足音は SFX_NEARBY_GAIN（0.65）を事前に
    // 掛けてミックス済み（ドア 2 音はステレオ素材をモノラルへ落として連結）。
    exit_sequence: 'exit-sequence.m4a',
  };

  // 同じ動作の「別テイク」。1 つのキーで素材を順番に鳴らし、毎回同じ音が
  // 鳴る機械的な印象を避ける（`SFX_FILES` の音源が第 1 テイク）。
  // シナリオ側のキーは増やさないので、プロンプト・生成契約はそのまま。
  const SFX_TAKES = {
    cup_put: ['cup-put-2.m4a'],
    cup_put_table: ['cup-put-table-2.m4a', 'mug-put.m4a'],
    zipper: ['zipper-2.m4a'],
    // ペンの筆記は 3 秒近く続くので、同じ音の繰り返しが目立つ（署名 → メモ →
    // また署名）。2 つの素材を交互に鳴らす。
    pen_write: ['pen-write-2.m4a'],
  };

  // 合成キー（1 つの sound 名で複数素材を決まった順番に鳴らす）。
  //   coffee_brew … 「背景でマスターがコーヒーを淹れている」。
  //                 ミル（7.0 秒）→ 抽出（3.1 秒）で 1 杯ぶんになり、
  //                 単発の食器音として鳴らすより店内の空気に馴染む。
  const SFX_SEQUENCES = {
    coffee_brew: [
      { sound: 'coffee_grinder', delayMs: 0 },
      { sound: 'espresso_machine', delayMs: 6200 },
    ],
  };

  // 旧キーの読み替え（配信済みの meta/{slot}.json は 3 日残るため、
  // キーを差し替えたあとも古い枠が無音にならないようにする）。
  //   cup_clink … 2026-12 に廃止（素材の Empty Cup が不快だった）。
  //               espresso_machine（エスプレッソの抽出音）として鳴らす。
  const SFX_ALIASES = {
    cup_clink: 'espresso_machine',
  };

  // 会話トラックの再生位置を合わせ直す許容差（秒）。
  // 同じ枠の音声でも、途中入店・休止明け・再入店では「枠内の経過秒」が進む。
  // シークし直さないと、字幕の基準（startOffsetSec）と実際の再生位置が
  // その差だけずれたまま最後まで戻らない（字幕だけ先に進む）。
  const DIALOGUE_RESYNC_TOLERANCE_SEC = 1;

  // 同じ枠の音声で「後ろへ巻き戻す」シークを許す上限（秒）。
  // 枠の終わり際に `/api/current` の取得が前後すると、古い `startOffsetSec` で
  // 数分前へ巻き戻り、**同じ会話がもう一度流れる**（ループして聞こえる）。
  // 前方へのシーク（途中入店・休止明け・再入店）は常に許す。
  const DIALOGUE_REWIND_GUARD_SEC = 30;

  // 効果音の音量倍率（環境音スライダーの実音量に対する掛け率）
  // 素材ごとの実測ラウドネス差（-20〜-30 LUFS）を打ち消して体感音量を揃えている。
  // 0.5〜0.9 秒の「置く・めくる」系は、会話（voiceGain 0.8）に埋もれないよう
  // 少し持ち上げてある（2026-12 の試聴で「鳴っているのに気づかない」との指摘）。
  const SFX_GAIN = {
    door_open: 2.0,
    door_bell: 1.6,
    door_close: 1.8,
    chair_pull: 2.3,
    cup_put: 3.0,
    cup_put_table: 3.2,
    pour_water: 2.6,
    page_turn: 2.2,
    typing: 2.4,
    phone_tap: 2.0,
    phone_vibrate: 2.3,
    ice_glass: 2.2,
    // 布は「鳴っていると気づかない」帯なので、短い page_turn と同じくらい持ち上げる
    // （cloth-rustle は素材が小さいまま -24 LUFS で書き出しているため少し高め）
    cloth_rustle: 3.0,
    cloth_fall: 2.4,
    footsteps: 2.4,
    coffee_grinder: 1.9,
    // 蒸気音は耳に残りやすいので他より控えめ（背景として鳴らす前提）
    espresso_machine: 1.4,
    // 2026-12 追加分。実測 LUFS は put_item -25.5 / bag_open -22.1 / bag_put -27.5 /
    // zipper -23.0 / cup_stir -21.8 / paper_rustle -22.4。短く乾いた音ほど、
    // 会話に埋もれないよう持ち上げる（bag_put は低い音で聞こえにくいので高め）。
    // zipper / paper_rustle は擦れ系の高域が耳に残るため、控えめにする。
    put_item: 3.0,
    bag_open: 2.6,
    bag_put: 3.4,
    zipper: 2.8,
    cup_stir: 2.6,
    paper_rustle: 2.6,
    // 2026-12 追加（ペン・レジ）。実測 pen_write -23.1 / pen_write-2 -22.9 /
    // pen_click -30.6（0.5 秒の 1 打）/ register_open -20.7 LUFS。
    // ペンは紙と同じ擦れ系なので同じ 2.6。クリックは短い 1 打で LUFS が低く出る
    // ため、ピーク基準で他の短い音（cup_put_table 3.2）に近づける。レジは金属音が
    // 耳に残るので控えめ。
    pen_write: 2.6,
    pen_click: 3.4,
    register_open: 2.0,
    // 退店シーケンス（椅子・足音を 0.65 倍で事前ミックス、ドア 2 音は等倍）。
    // 個別キー（chair_pull 2.3 / footsteps 2.4 / door_open 2.0 / door_close 1.8）の
    // 平均に近い値。4 音が 1 本なので、距離感の掛け率（SFX_NEARBY_KEYS）は使わない。
    exit_sequence: 2.0,
  };

  // カウンター席に座って聞いている前提の距離感（2026-12）。
  // ドア・食器・コーヒーは自分の席の周りで鳴る音なのでそのまま鳴らし、
  // それ以外（椅子・鞄・服・紙・キーボード・スマホ・足音・物を置く音）は
  // 隣の席の音として `SFX_NEARBY_GAIN` だけ下げる。
  // 試聴で「他の音がまだはっきり聞こえすぎて、耳元で鳴っているように感じる」
  // との指摘があり、60〜70% に抑えた（`SFX_GAIN` の実測補正に対する追加の
  // 掛け率なので、素材を差し替えてもラウドネスの揃え方は変わらない）。
  // 手元の音（`page_turn` / `typing` / `phone_*`）も、実際には客席の少し先で
  // 鳴っている想定にして同じ帯へ含める。
  const SFX_NEARBY_GAIN = 0.65;
  const SFX_NEARBY_KEYS = new Set([
    'chair_pull',
    'page_turn',
    'typing',
    'phone_tap',
    'phone_vibrate',
    'cloth_rustle',
    'cloth_fall',
    'footsteps',
    'put_item',
    'bag_open',
    'bag_put',
    'zipper',
    'paper_rustle',
    // ペンの筆記とクリック、レジは「隣の席の音」の帯（手元でも少し先で鳴る想定）。
    'pen_write',
    'pen_click',
    'register_open',
  ]);

  // イヤホン視聴の基準。既定の「環境音・効果音」30% のとき、いちばん大きい
  // cup_put_table が 0.3 × 0.4 × 0.72 × 3.2 ≒ 0.276（システム音量の約 28%）に
  // 収まるよう、効果音だけを追加で抑える。環境音（0.12）より少し前に出るが、
  // 耳元で急に鳴る感じを避けつつ、会話の邪魔をしない帯にしている。
  const SFX_MASTER_GAIN = 0.72;

  // 環境音ファイルごとの音量補正（-27.5 LUFS の cafe-ambience を 1.0 の基準に揃える）
  // chatter-ambience は素材の時点で -36 LUFS と小さい（人の声が遠い）ため、
  // 同じ体感音量になるまで持ち上げる（既定 30% では 0.3 × 0.4 × 2.7 ≒ 0.32）。
  // 既定は cafe-ambience（§ DEFAULT_AMBIENCE_FILE）。AAC へ移しても素材の
  // ラウドネスは変えていないので、基準値（1.0）はそのまま使える
  // （実測: 旧 mp3 -27.5 LUFS → 新 .m4a -27.7 LUFS）。旧 mp3 の名前も残すのは、
  // `system_configs.ambience_key` に古い値が入っていても補正が外れないようにするため。
  const AMBIENCE_GAIN = {
    'cafe-ambience.m4a': 1.0,
    'cafe-ambience.mp3': 1.0,
    'rain-ambience.mp3': 1.7,
    'chatter-ambience.mp3': 2.7,
  };

  // 入店シーケンスのタイムライン（ミリ秒）
  const TIMELINE = {
    doorOpenAt: 0,
    doorBellAt: 400,
    ambienceAt: 600,
    ambienceFadeMs: 2500,
    doorCloseAt: 1800,
    voiceAt: 2800,
    voiceFadeMs: 1500,
  };

  // 場面転換（枠の切り替わり）の 3 音（開く→ベル→閉まる）に掛ける音量係数（2026-12）。
  // 入店演出と同じ並び（TIMELINE の 0.0 / 0.4 / 1.8 秒）だが、聞き手は既に席に着いて
  // 会話を聞いているので控えめにする。既定の環境音・効果音 30% の基準は
  // 0.3 × 0.4 × 0.72 = 0.0864 で、掛けると door_open 2.0 → 0.121 / door_bell 1.6 → 0.097 /
  // door_close 1.8 → 0.109（環境音 0.12 と同じ帯。掛けないと 0.173 / 0.138 / 0.156 で
  // 環境音より前に出る）。SFX_GAIN は変えないので入店演出の音量はそのまま。
  const TRANSITION_GAIN = 0.7;

  // 枠の終わりのフェードアウト（最後の会話を絞る）の既定・上限の長さ（ミリ秒）。
  // 台本は最後のセリフのあとに短い余韻（generate.py の RAW_END_TAIL_SEC = 1.5 秒）
  // だけを残して枠を閉じるので、絞るのも最後の 1.5 秒だけにする（以前は末尾が
  // 12〜25 秒空いていたため 5 秒かけていた）。実測では最後のセリフは推定より
  // 0.5 秒ほど手前で終わるので、その声に被らず「この回はここで終わり」が耳で分かり、
  // 次の枠の頭の場面転換（ドア・ベル）へ自然に繋がる。
  // 環境音・効果音は絞らない（店内の音は枠をまたいで流れ続ける）。
  const SLOT_FADE_OUT_MS = 1500;

  // スライダー100%時の実音量（既定30%は 0.12。イヤホンで環境音が前に出すぎず、
  // 効果音（SFX_MASTER_GAIN 込み）が会話を埋もれさせない帯に収める）
  const AMBIENCE_MAX_GAIN = 0.4;
  const VOICE_MAX_GAIN = 1.0;

  /**
   * 外側から止められた `pause` とみなすのに必要な再生位置（秒）。
   *
   * 音源を差し替えた直後（`src` を入れて `load()` した瞬間）にもブラウザは `pause` を
   * 投げてくることがある。位置が 0 のままの `pause` は「まだ鳴っていない」ので、
   * メディアキーによる停止ではないと判断する（誤って席を立たせない）。
   */
  const EXTERNAL_PAUSE_MIN_SEC = 0.25;

  /**
   * 音源の差し替え中は、`pause` を外側からの操作とみなさない猶予（ミリ秒）。
   * `_resetTrack()` の印（`_pauseMarks`）が届く前の暗黙の停止もここで吸収する。
   */
  const SOURCE_CHANGE_GUARD_MS = 1500;

  /**
   * 会話音声（audio/{slot}.mp3）が実際に読み込めるかを確かめる猶予（ミリ秒）。
   *
   * `/api/current` が `live` を返しても、生成や R2 への反映が終わっていない枠がある。
   * そのまま字幕を始めると **音声が無いまま字幕だけが進み**、入店の演出（ドアの音）だけが
   * 鳴って会話が聞こえない状態になる（2026-12 の継続観察）。読み込みの成否を
   * この時間だけ待ち、駄目ならプレイヤーは告知（準備中）へ戻して取り直す。
   */
  const DIALOGUE_PROBE_TIMEOUT_MS = 8000;

  /** 会話音声の読み込み確認の polling 間隔（ミリ秒） */
  const DIALOGUE_PROBE_POLL_MS = 200;

  /**
   * メディアの心拍（`timeupdate`）を app.js へ渡す最小間隔（ミリ秒）。
   *
   * 画面オフ（スマホのロック中）では `setTimeout` / `setInterval` が凍結され、
   * 枠の切り替えを取りに行けない。一方で**鳴っている音源の `timeupdate` は届く**ので、
   * これを心拍にして「枠を越えたか」を確かめる。`timeupdate` 自体は 1 秒に 4 回ほど
   * 来るため、ここで 1 秒に 1 回へ間引く。
   */
  const MEDIA_TICK_MIN_MS = 1000;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  /** 環境音の指定を URL へ解決する（`rain-ambience.mp3` のようなファイル名も許容） */
  function normalizeAmbienceUrl(value) {
    if (!value) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) return raw;
    // ファイル名だけのときは効果音と同じく内容ハッシュを付ける（`/sounds/*` の
    // キャッシュで差し替えが届かないのを防ぐ）。旧名（cafe-ambience.mp3）は
    // 今の配信ファイル（.m4a）へ読み替える。
    return soundUrl(resolveAmbienceFile(raw.replace(/^sounds\//, '')));
  }

  function createTrack(file, options) {
    const opts = options || {};
    const audio = new Audio(soundUrl(file));
    audio.loop = !!opts.loop;
    audio.preload = opts.preload || 'auto';
    // 読み込み失敗（404・デプロイ漏れ・文字化けしたファイル名）を無音で見逃さない。
    // 「一部の効果音が鳴らない」の原因をコンソールから特定できるようにする。
    audio.addEventListener('error', () => {
      global.console.warn(`[kiki-mimi] 効果音を読み込めませんでした: ${soundUrl(file)}`);
    });
    return audio;
  }

  class CafeAudioEngine {
    constructor() {
      // 単発効果音（ドア開閉・ベル）
      this.sfx = {};
      Object.keys(SFX_FILES).forEach((key) => {
        this.sfx[key] = createTrack(SFX_FILES[key]);
      });

      // 常時環境音（ループ）
      this.ambience = createTrack(DEFAULT_AMBIENCE_FILE, { loop: true });
      this.ambienceBoost = AMBIENCE_GAIN[DEFAULT_AMBIENCE_FILE];

      // 隣の席の会話（VOICEVOX / R2 の audio/{slot}.mp3 を後から差し込む）
      this.dialogue = new Audio();
      this.dialogue.preload = 'none';

      this.state = {
        seated: false,
        paused: false,
        // 画面の「ミュート」。音量だけ 0 にし、再生位置は進めたままにする
        muted: false,
        voiceEnabled: true,
        ambienceEnabled: true,
        voiceLevel: 0.8, // スライダー値 0.0〜1.0
        ambienceLevel: 0.3, // スライダー値 0.0〜1.0（イヤホン基準の既定 30%）
      };

      this._unlocked = false;
      /**
       * 直近の `play()` が**自動再生の制限**で拒まれたか（`NotAllowedError`）。
       * タップ起点でない再生（停止からの自動入店）で音を出せたかを、app.js が
       * これで確かめる。制限以外の失敗（404・中断）は「音が出せない」判定に使わない。
       */
      this._playBlocked = false;
      this._entranceDone = true;
      /**
       * 枠の終わりのフェードアウト中か（fadeOutSlotEnd）。
       * true の間、会話トラックの目標音量は `_slotFadeTarget()` が 0 を返す。
       * 環境音と効果音は絞らない（そのまま流す）。
       * 新しい枠の会話を組み直すとき（setDialogueSource）と
       * 入店・場面転換・退席・無音化で false に戻す。
       */
      this._slotFadeOut = false;
      this._timers = { sfx: [], voice: [], entrance: [] };
      this._fades = new WeakMap();
      // 合成キー（coffee_brew 等）の「あとから鳴らす分」のタイマー
      this._seqTimers = [];
      // 別テイク（SFX_TAKES）の次に鳴らす素材の位置（キーごと）
      this._takeCursor = {};
      // unlock() の後片付けから「本物の再生」を守るための世代番号（音源ごと）
      this._playTokens = new WeakMap();

      // 会話トラックの復旧用（§ setDialogueSource / _recoverDialogue）
      this._dialogueUrl = null;
      this._dialogueOffset = 0;
      this._dialogueRetry = 0;
      this._dialogueGaveUp = false;
      /** 同じ URL での再試行の上限（無線が切れた等で無限に読み直さないため） */
      this._dialogueMaxRetry = 2;
      /**
       * 会話トラックが最後に「実際に進んだ」時刻（ms）。`timeupdate` で更新する。
       * `<audio>` は `error` を出さずに読み込み待ちのまま止まることがあり、
       * その間も字幕は壁時計で進むため、止まったままの時間をこれで測る
       * （`dialogueStallMs()` / `recoverDialogue()`）。
       */
      this._dialogueProgressAt = 0;
      this.dialogue.addEventListener('error', () => this._recoverDialogue());
      this.dialogue.addEventListener('timeupdate', () => {
        this._dialogueProgressAt = Date.now();
        this._emitMediaTick();
      });
      /**
       * 会話トラックが最後まで鳴り切った（`ended`）ときに呼ばれる。
       * 画面オフ（スマホのロック中）では `setTimeout` / `setInterval` が凍結されて
       * 枠の切り替えを取りに行けないが、**鳴っている音源のメディアイベントは届く**。
       * app.js はこれを起点に次の枠を取りに行く（枠の変わり目で音が止まらない）。
       * @type {null | (() => void)}
       */
      this.onDialogueEnded = null;
      /**
       * 鳴っている音源の心拍（`timeupdate` を 1 秒に 1 回へ間引いたもの）。
       * 画面オフでも届くので、app.js はこれで「枠を越えたか」を確かめる。
       * @type {null | ((atMs: number) => void)}
       */
      this.onMediaTick = null;
      this._mediaTickAt = 0;
      this._mediaTickMinMs = MEDIA_TICK_MIN_MS;
      this.dialogue.addEventListener('ended', () => {
        if (typeof this.onDialogueEnded === 'function') this.onDialogueEnded();
      });

      /**
       * こちらから止めた `pause` を見分けるための印（音源ごとの回数）。
       * `pause` イベントは非同期に届くので、止めた瞬間に 1 つ積み、イベント側で消費する。
       * 印が無い `pause` は**外側から止められた**（OS のメディアキー・ブラウザの再生パネル・
       * 端末のイヤホン操作など）とみなす。
       * @type {WeakMap<HTMLAudioElement, number>}
       */
      this._pauseMarks = new WeakMap();
      /**
       * 音源を差し替えた直後の猶予（この時刻までは `pause` を外側扱いしない）。
       * ブラウザは `src` の入れ替えに伴って `pause` を投げることがあるため。
       */
      this._sourceChangeUntil = 0;
      /**
       * 外側から止められたときに呼ばれる（app.js が「席を立つ」に繋ぐ）。
       * 音だけ止まって字幕が進む状態を残さないための入口。
       * @type {null | ((audio: HTMLAudioElement) => void)}
       */
      this.onExternalPause = null;
      /**
       * 会話音声を読み直しても駄目だったとき（枠が変わるまで音が戻らない）に呼ばれる。
       * app.js はこれを受けて **告知（準備中）へ戻す**（字幕だけ進む状態を残さない）。
       * @type {null | ((url: string) => void)}
       */
      this.onDialogueUnavailable = null;

      [this.dialogue, this.ambience].forEach((audio) => {
        audio.addEventListener('play', () => this._pauseMarks.delete(audio));
        audio.addEventListener('pause', () => this._handlePauseEvent(audio));
      });
      // 環境音はループで鳴り続けるので、会話が尽きたあとの心拍もここから届く
      // （画面オフでも `timeupdate` は来る。`_emitMediaTick` が 1 秒に 1 回へ間引く）
      this.ambience.addEventListener('timeupdate', () => this._emitMediaTick());
    }

    /* ---------------------------------------------------------
     * 公開 API
     * ------------------------------------------------------- */

    get voiceGain() {
      // ミュート中は 0（再生は止めない。解除したら同じ位置から聞こえる）
      if (this.state.muted) return 0;
      return this.state.voiceLevel * VOICE_MAX_GAIN;
    }

    get ambienceGain() {
      if (this.state.muted) return 0;
      return this.state.ambienceLevel * AMBIENCE_MAX_GAIN * this.ambienceBoost;
    }

    /** 単発SEの基準音量（環境音のブースト補正は含めない） */
    get sfxGain() {
      if (this.state.muted) return 0;
      return this.state.ambienceLevel * AMBIENCE_MAX_GAIN * SFX_MASTER_GAIN;
    }

    /**
     * iOS Safari 等の自動再生制限対策。
     * タップハンドラ内で同期的に呼び、全音源を 0 音量で一度再生→停止してアンロックする。
     *
     * 注意: アンロックの play() は「再生開始」を待ってから止める。入店のドア音
     * （0.0 秒）のように**同じタップの直後**に鳴る効果音があると、その待機中に
     * 本物の再生が始まり、あとから来た後片付けがそれを止めてしまう
     * （ドアの音が鳴らない／一瞬で切れる）。音源ごとの世代番号を見て、
     * 本物の再生が始まっていたら後片付けはしない。
     */
    unlock() {
      if (this._unlocked) return;
      this._unlocked = true;

      const tracks = Object.keys(this.sfx)
        .map((key) => this.sfx[key])
        .concat([this.ambience]);

      tracks.forEach((audio) => {
        const token = this._bumpPlayToken(audio);
        const previousVolume = audio.volume;
        audio.volume = 0;

        const restore = () => {
          if (this._playTokens.get(audio) !== token) return; // 本物の再生が始まっている
          this._pause(audio);
          audio.currentTime = 0;
          audio.volume = previousVolume;
        };

        const started = audio.play();
        if (started && typeof started.then === 'function') {
          started.then(restore).catch((err) => {
            this._notePlayError(err);
            if (this._playTokens.get(audio) === token) audio.volume = previousVolume;
          });
        } else {
          restore();
        }
      });
    }


    /**
     * 直近の再生が**自動再生の制限**で止められたか（`NotAllowedError`）。
     *
     * タップ起点でない再生（停止からの自動入店）は、ブラウザに拒まれると
     * 何も鳴らないまま「席に着いた」状態になり得る。app.js はこれを見て、
     * 音が出せなかったときは入店前画面へ戻す（無音の席に通さない）。
     */
    get playBlocked() {
      return this._playBlocked;
    }

    /**
     * `play()` の結果を控える（制限で拒まれたか / 鳴り始めたか）。
     * @param {Promise<void>|undefined} started `HTMLMediaElement.play()` の戻り値
     */
    _notePlay(started) {
      if (!started || typeof started.then !== 'function') return;
      started.then(
        () => {
          this._playBlocked = false;
        },
        (err) => this._notePlayError(err)
      );
    }

    /** `play()` の失敗を控える（自動再生の制限だけを拾う） */
    _notePlayError(err) {
      if (err && err.name === 'NotAllowedError') this._playBlocked = true;
    }

    /** 会話音声の ON / OFF */
    setVoiceEnabled(enabled) {
      const next = !!enabled;
      if (this.state.voiceEnabled === next) return;
      this.state.voiceEnabled = next;

      if (!next) {
        this._clearTimers('voice');
        this._fade(this.dialogue, 0, 200, { pauseOnEnd: true });
        return;
      }
      if (this.state.seated && this._entranceDone) {
        this._startDialogue(600);
      }
    }

    /** 環境音・効果音の ON / OFF */
    setAmbienceEnabled(enabled) {
      const next = !!enabled;
      if (this.state.ambienceEnabled === next) return;
      this.state.ambienceEnabled = next;

      if (!next) {
        this._clearTimers('sfx');
        this._clearSequenceTimers();
        Object.keys(this.sfx).forEach((key) => this._resetTrack(this.sfx[key]));
        this._fade(this.ambience, 0, 600, { pauseOnEnd: true });
        return;
      }
      if (this.state.seated) {
        this._startAmbience(600);
      }
    }

    /** 会話音量（0〜100） */
    setVoiceVolume(percent) {
      this.state.voiceLevel = clamp(Number(percent) / 100, 0, 1);
      if (this.state.seated && this.state.voiceEnabled && !this.dialogue.paused) {
        // 枠の終わりのフェードアウト中は 0 のまま（スライダーで音量が戻らない）
        this._fade(this.dialogue, this._slotFadeTarget(this.voiceGain), 150);
      }
    }

    /** 環境音・効果音の音量（0〜100） */
    setAmbienceVolume(percent) {
      this.state.ambienceLevel = clamp(Number(percent) / 100, 0, 1);
      if (this.state.seated && this.state.ambienceEnabled && !this.ambience.paused) {
        // 環境音は枠の終わりのフェードアウトで絞らない（会話だけを絞る）
        this._fade(this.ambience, this.ambienceGain, 150);
      }
    }

    /**
     * 会話トラック（audio/{slot}.mp3）を差し込む。
     *
     * 同じ枠の音声でも `offsetSeconds` が進んでいればシークし直す。
     * 途中入店（開店待ち画面にいた時間）・休止明け・再入店では「枠内の経過秒」が
     * 進むため、ここで合わせ直さないと **字幕だけが先に進み、会話音声は
     * 前の位置のまま** になる（`app.js` は `currentTime - startOffsetSec` を
     * 字幕の基準にするので、その差がそのまま最後まで残る）。
     *
     * @param {string} url
     * @param {number} [offsetSeconds] 疑似ライブ同期用のシーク位置
     */
    setDialogueSource(url, offsetSeconds) {
      if (!url) return;

      // `src` の差し替えに伴う暗黙の pause を外側扱いしない（§ _handlePauseEvent）
      this._sourceChangeUntil = Date.now() + SOURCE_CHANGE_GUARD_MS;

      const offset = typeof offsetSeconds === 'number' && offsetSeconds > 0 ? offsetSeconds : 0;
      const sameUrl = this._dialogueUrl === url;
      // 別の音声ファイル＝次の枠。前の枠の終わりに掛けたフェードアウトを解く
      // （同じ URL の再受信では解かない。枠の終わり際に音量が戻ってしまうため）
      if (!sameUrl) this._slotFadeOut = false;
      // 同じ URL でも、前回は読み込めずに諦めている（`_dialogueGaveUp`）なら読み直す。
      // 生成・R2 への反映が遅れていただけの枠は、ここで拾い直せる。
      const retryAfterGiveUp = sameUrl && this._dialogueGaveUp;

      this._dialogueUrl = url;
      this._dialogueOffset = offset;
      this._dialogueRetry = 0;
      this._dialogueGaveUp = false;
      // 差し替えた直後は「止まったまま」とみなさない猶予を置く（`dialogueStallMs()`）
      this._dialogueProgressAt = Date.now();

      if (sameUrl && !retryAfterGiveUp) {
        // 準備済みの音声。基準が進んでいる（＝途中入店・休止明け・再入店）ときだけ合わせ直す
        const current = this.dialogue.currentTime || 0;
        const drift = Math.abs(current - offset);
        // 大きく後ろへ戻すシークは、古い枠の情報で上書きされた可能性が高いので無視する
        // （そのまま実行すると同じ会話がもう一度流れ、ループして聞こえる）
        const rewinding = offset < current - DIALOGUE_REWIND_GUARD_SEC;
        if (offset > 0 && drift > DIALOGUE_RESYNC_TOLERANCE_SEC && !rewinding) {
          this._seekDialogue(offset);
        }
        return;
      }

      this.dialogue.preload = 'auto';
      this.dialogue.src = url;
      if (retryAfterGiveUp) {
        // 同じ src を入れ直しても読み込みが始まらない環境があるため、明示的に読み直す
        try {
          this.dialogue.load();
        } catch (err) {
          /* 読み込みを始められない場合は次の確認で再試行する */
        }
      }

      if (offset > 0) this._seekDialogue(offset);
    }

    /** 会話トラックを指定秒へシークする（メタデータ待ちの場合は読み込み後に実行） */
    _seekDialogue(offset) {
      const seek = () => {
        try {
          this.dialogue.currentTime = offset;
        } catch (err) {
          /* シーク不可の場合は先頭から再生 */
        }
      };
      if (this.dialogue.readyState >= 1) seek();
      else this.dialogue.addEventListener('loadedmetadata', seek, { once: true });
    }

    /**
     * 会話トラックが読めなくなったときの復旧。
     *
     * CDN が Range 付きの条件付き GET に 304 を返すと、`<audio>` は本体を
     * 受け取れず `net::ERR_HTTP2_PROTOCOL_ERROR` で停止したままになる
     * （サーバ側は `functions/api/media` で ETag を外して対処済みだが、
     *  デプロイ前の ETag を掴んだブラウザはキャッシュが切れるまで再現する）。
     * ここではクエリを変えてキャッシュを避け、直前の位置から鳴らし直す。
     */
    _recoverDialogue(resumeAtOverride) {
      if (!this._dialogueUrl) return;

      if (this._dialogueRetry >= this._dialogueMaxRetry) {
        if (!this._dialogueGaveUp) {
          this._dialogueGaveUp = true;
          console.warn('[kiki-mimi] 会話音声を読み込めませんでした（準備中の案内へ戻して取り直します）');
          // プレイヤーは告知（準備中）へ戻し、音声が置かれてから入り直す
          if (typeof this.onDialogueUnavailable === 'function') this.onDialogueUnavailable(this._dialogueUrl);
        }
        return;
      }

      this._dialogueRetry += 1;
      const override = Number(resumeAtOverride);
      const resumeAt =
        Number.isFinite(override) && override >= 0 ? override : this._dialoguePosition();
      const base = this._dialogueUrl;
      const sep = base.indexOf('?') === -1 ? '?' : '&';
      const busted = base + sep + 'r=' + this._dialogueRetry;

      this.dialogue.preload = 'auto';
      this.dialogue.src = busted;
      this.dialogue.addEventListener(
        'loadedmetadata',
        () => {
          try {
            this.dialogue.currentTime = resumeAt;
          } catch (err) {
            /* シーク不可の場合は先頭から再生 */
          }
          this._resumeDialogueIfNeeded();
        },
        { once: true }
      );
      this._resumeDialogueIfNeeded();
    }

    /** 復旧後、鳴っている途中なら続きから鳴らし直す */
    _resumeDialogueIfNeeded() {
      if (!this.state.seated || this.state.paused) return;
      if (!this.state.voiceEnabled || !this._entranceDone) return;
      if (!this.dialogue.paused) return;
      if (this._dialogueAtEnd()) return; // 終端で鳴らし直すと先頭へ戻る（ループ）
      this.dialogue.volume = 0;
      const started = this.dialogue.play();
      this._notePlay(started);
      this._fade(this.dialogue, this._slotFadeTarget(this.voiceGain), 500);
    }

    /** 復旧時に戻す再生位置（エラー時点の位置 → 枠の経過秒の順に使う） */
    _dialoguePosition() {
      const current = this.dialogue.currentTime;
      if (Number.isFinite(current) && current > 0.5) return current;
      return this._dialogueOffset || 0;
    }

    /**
     * 会話トラックが最後に進んでからの経過（ミリ秒）。
     *
     * `<audio>` は `error` を出さずに読み込み待ちのまま止まることがあり、
     * その間も字幕は壁時計で進む（2026-12-23 の試聴「再生を維持していたら
     * 音声が再生されなくなった。リロードすると戻る」）。呼び出し側（app.js）は
     * この値が `AUDIO_STALL_RECOVER_MS` を超えたら `recoverDialogue()` を呼ぶ。
     *
     * 鳴っている必要が無いとき（席を立っている・一時停止・音声OFF・終端）は 0。
     *
     * @param {number} [now] 現在時刻（ms。テスト用。省略時は `Date.now()`）
     * @returns {number}
     */
    dialogueStallMs(now) {
      if (!this.state.seated || this.state.paused || !this.state.voiceEnabled) return 0;
      if (!this._entranceDone || !this._dialogueUrl || !this.dialogue) return 0;
      if (this._dialogueAtEnd()) return 0;
      const at = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
      const since = Number(this._dialogueProgressAt) || 0;
      return since > 0 ? Math.max(0, at - since) : 0;
    }

    /**
     * 会話トラックの残り（ミリ秒。音源の長さ − いまの再生位置）。
     *
     * 会話は「枠内の経過秒へシークしてから鳴らし始める」ので、**壁時計の枠の終わり
     * より遅れて終わる**（サーバの経過秒は秒未満を切り捨て＋読み込みとシーク待ち＋
     * `resumeTracks(600)`＋入店演出の 2.8 秒）。字幕は音声に追従するためズレて見えないが、
     * 壁時計だけで枠の終わりのフェードアウトを掛けると、その遅れのぶん**最後のセリフの
     * 途中から絞って**しまう（2026-12-23 の試聴: 16:54 枠の最後のセリフが
     * 「グレーやネイビーなら、」で消えた）。app.js はこの残り時間に合わせて絞り始める。
     *
     * @returns {number|null} 残りが分からないとき（読み込み前で `duration` が未確定など）は
     *        null。すでに終端なら 0。
     */
    dialogueRemainingMs() {
      const el = this.dialogue;
      if (!el) return null;
      const total = Number(el.duration);
      if (!Number.isFinite(total) || total <= 0) return null;
      const at = Number(el.currentTime);
      if (!Number.isFinite(at) || at < 0) return null;
      return Math.max(0, (total - at) * 1000);
    }

    /**
     * 会話の再生が止まったまま進まないときの立て直し。
     *
     * ・一時停止しているだけ（読み込み済み・エラー無し）なら、本来の位置へ
     *   合わせて鳴らし直す
     * ・読み込み待ちのまま・`error` 済みなら、キャッシュを避けて読み直す
     *   （`_recoverDialogue()`。上限を超えると `onDialogueUnavailable` を呼ぶ）
     *
     * 終端（`ended`）では鳴らし直さない（先頭へ戻って同じ会話がループするため）。
     *
     * @param {number} [expectedOffset] 本来鳴っているはずの位置（枠内の秒）。
     *        省略時は現在の再生位置（`_dialoguePosition()`）。
     * @returns {boolean} 立て直しを試したか
     */
    recoverDialogue(expectedOffset) {
      if (!this._dialogueUrl) return false;
      if (!this.state.seated || this.state.paused || !this.state.voiceEnabled) return false;
      if (!this._entranceDone) return false;
      const el = this.dialogue;
      if (!el || this._dialogueAtEnd()) return false;
      const wanted = Number(expectedOffset);
      let at = Number.isFinite(wanted) && wanted >= 0 ? wanted : this._dialoguePosition();
      // 期待位置が音源の終端を越えていたら、そこで鳴らし直さない（先頭へ戻るループ防止）
      const total = Number(el.duration);
      if (Number.isFinite(total) && total > 0) {
        if (at >= total - 0.35) return false;
        at = Math.min(at, total - 0.5);
      }
      // 読み込めていて一時停止しているだけ: 位置を合わせて鳴らし直す
      if (!el.error && Number(el.readyState) >= 2 && el.paused) {
        this._seekDialogue(at);
        this.dialogue.volume = 0;
        const started = this.dialogue.play();
        this._notePlay(started);
        this._fade(this.dialogue, this._slotFadeTarget(this.voiceGain), 400);
        return true;
      }
      // 読み込み待ちのまま・エラー済み: キャッシュを避けて期待位置から読み直す
      this._recoverDialogue(at);
      return true;
    }

    /**
     * 環境音トラックを差し替える。
     * `/api/current` の `ambienceUrl`（例: R2 の rain-ambience.mp3）を渡すと雨音などに切り替わる。
     * `null` を渡すと既定（cafe-ambience ＝ 店内のざわめき／AAC の .m4a）へ戻る。
     * @param {string|null} url
     */
    setAmbienceSource(url) {
      const src = normalizeAmbienceUrl(url) || soundUrl(DEFAULT_AMBIENCE_FILE);
      // 環境音は枠の終わりのフェードアウトで絞らないので、ここでは解除しない
      // （解除は会話を組み直す setDialogueSource・playEntrance・playSlotTransition 等）
      if (this.ambience.getAttribute('src') === src) return;

      // `src` の差し替えに伴う暗黙の pause を外側扱いしない（§ _handlePauseEvent）
      this._sourceChangeUntil = Date.now() + SOURCE_CHANGE_GUARD_MS;

      // 音量補正の表はファイル名で引く（`?v=` が付くのでクエリを落としてから見る）。
      // `normalizeAmbienceUrl` が旧名を読み替えているので、ここでも同じ関数を通す。
      const file = resolveAmbienceFile(String(src).split('?')[0].split('/').pop());
      const wasPlaying = this.state.seated && this.state.ambienceEnabled && !this.ambience.paused;

      this.ambienceBoost = AMBIENCE_GAIN[file] || 1.0;

      this._fades.set(this.ambience, (this._fades.get(this.ambience) || 0) + 1); // 進行中のフェードを中断
      this._resetTrack(this.ambience);
      this.ambience.src = src;
      this.ambience.load();

      if (wasPlaying) {
        this.ambience.volume = 0;
        const started = this.ambience.play();
        this._notePlay(started);
        this._fade(this.ambience, this.ambienceGain, 800);
      }
    }

    /**
     * 入店シーケンスを開始する（タップハンドラ内で同期的に呼ぶこと）。
     * @returns {Promise<number>} 会話トラック再生開始（＝字幕開始）時刻 ms で解決
     */
    playEntrance() {
      this._clearTimers('sfx');
      this._clearTimers('voice');
      this._clearTimers('entrance');
      this._clearSequenceTimers();

      this.state.seated = true;
      this.state.paused = false;
      this._entranceDone = false;
      this._slotFadeOut = false;

      // 前回分の環境音を確実に止めてから演出を組み直す
      this._fade(this.ambience, 0, 0, { pauseOnEnd: true });
      this._resetTrack(this.ambience);

      const ambienceOn = this.state.ambienceEnabled;
      const voiceOn = this.state.voiceEnabled;
      const entranceMs = ambienceOn ? TIMELINE.voiceAt : 0;

      if (ambienceOn) {
        this._after('sfx', TIMELINE.doorOpenAt, () => this._playOneShot('door_open'));
        this._after('sfx', TIMELINE.doorBellAt, () => this._playOneShot('door_bell'));
        this._after('sfx', TIMELINE.ambienceAt, () => this._startAmbience(TIMELINE.ambienceFadeMs));
        this._after('sfx', TIMELINE.doorCloseAt, () => this._playOneShot('door_close'));
      }

      if (voiceOn) {
        this._after('voice', entranceMs, () => this._startDialogue(TIMELINE.voiceFadeMs));
      }

      return new Promise((resolve) => {
        this._after('entrance', entranceMs, () => {
          this._entranceDone = true;
          resolve(entranceMs);
        });
      });
    }

    /**
     * 場面転換（枠の切り替わり）の 3 音「ドアが開く → ベル → ドアが閉まる」を鳴らす。
     *
     * 枠の終わりにドアを閉める音（旧 exit_sequence）を置くと「閉まる → 環境音だけ →
     * ベル単体」と前後が分断されるため、新しい枠の頭で 1 続きの入店として鳴らす。
     * 並びは入店演出（playEntrance）と同じ TIMELINE、音量だけ TRANSITION_GAIN で控えめ。
     * 入店直後は playEntrance() が同じ並びを鳴らすので、呼び出し側（app.js）は
     * 枠が変わったとき（switchedSlot）だけ呼ぶ。
     * @returns {boolean} 鳴らしたかどうか
     */
    playSlotTransition() {
      // 新しい枠の頭。前の枠の終わりに掛けたフェードアウトはここで解く
      // （ミュート中・環境音OFFでも解いておく。解除したときに音量が戻らないため）
      this._slotFadeOut = false;
      if (!this.state.seated || this.state.paused || !this._entranceDone) return false;
      if (!this.state.ambienceEnabled || this.state.muted) return false;
      // 前の切り替え・入店演出で残った予約（sfx グループ）は破棄してから組み直す
      this._clearTimers('sfx');
      this._after('sfx', TIMELINE.doorOpenAt, () => this._playOneShot('door_open', TRANSITION_GAIN));
      this._after('sfx', TIMELINE.doorBellAt, () => this._playOneShot('door_bell', TRANSITION_GAIN));
      this._after('sfx', TIMELINE.doorCloseAt, () => this._playOneShot('door_close', TRANSITION_GAIN));
      return true;
    }

    /**
     * 枠の終わりのフェードアウト（その回の最後の会話を絞る）。
     *
     * 旧 exit_sequence（椅子→足音→ドア）は公開イベントから外し、台本も最後のセリフの
     * あとに短い余韻（1.5 秒）だけを残して枠を閉じるため、最後の会話がプツッと切れ、
     * 「この回はここで終わり」という手掛かりが無かった。
     * 枠の終わり（app.js が `slotEndMs` から計算した時刻）の直前で**会話だけ**を 0 まで
     * 絞り、店内の環境音と効果音はそのまま流したまま次の枠の場面転換
     * （playSlotTransition）へ繋ぐ（環境音・効果音まで絞ると、そこだけ配信が落ちた
     * ように聞こえるため）。
     *
     * 音量の設定値（voiceLevel）は変えない。フェードアウト中は `_slotFadeTarget()` が
     * 会話の目標音量として 0 を返すので、ミュート解除・音量スライダー・同じ枠の
     * 再受信で会話の音量が戻ることはない。解除するのは setDialogueSource（新しい枠の
     * 会話）・playEntrance・playSlotTransition・leave・silence。
     *
     * @param {number} [durationMs] フェードアウトの長さ（既定・上限とも SLOT_FADE_OUT_MS）
     * @returns {boolean} 始めたかどうか
     */
    fadeOutSlotEnd(durationMs) {
      if (!this.state.seated || this.state.paused) return false;
      if (this.state.muted) return false; // すでに無音（解除時に音量を戻す邪魔をしない）
      const requested = Number(durationMs);
      const duration = Number.isFinite(requested) && requested > 0
        ? Math.min(requested, SLOT_FADE_OUT_MS)
        : SLOT_FADE_OUT_MS;

      this._slotFadeOut = true;
      // 会話だけを絞る。再生は止めない（位置はライブのまま）。
      // 環境音・予約済みの効果音・鳴っている効果音には触らない。
      if (this.state.voiceEnabled) this._fade(this.dialogue, 0, duration);
      return true;
    }

    /**
     * 単発効果音を鳴らす（meta/{slot}.json の `sound` 名をそのまま渡せる）。
     * `coffee_brew` のような合成キーは、決まった順番で複数素材を鳴らす。
     * @returns {boolean} 再生したかどうか（素材未定義なら false）
     */
    playSfx(name) {
      if (!name || !this.state.ambienceEnabled || this.state.muted) return false;
      // 枠の終わりのフェードアウトは会話だけ（効果音はいつもどおり鳴らす）
      const key = SFX_ALIASES[name] || name;
      if (SFX_SEQUENCES[key]) {
        this._playSequence(key);
        return true;
      }
      if (!this.sfx[key]) return false;
      this._playOneShot(key);
      return true;
    }


    /**
     * 全音声のミュート／解除。
     *
     * 24/7 のライブ配信では「一時停止」がユーザーの期待とズレる（止めている間も
     * 店内の会話は進み、再開時に話が飛ぶ）。音量だけ 0 にして再生は止めないため、
     * 解除すると「いまの会話」がそのまま聞こえる（字幕ともズレない）。
     * @param {boolean} muted
     */
    setMuted(muted) {
      const next = !!muted;
      if (this.state.muted === next) return;
      this.state.muted = next;

      // 予約済みの効果音（合成キーの後半）は鳴らさない
      if (next) {
        this._clearTimers('sfx');
        this._clearSequenceTimers();
        Object.keys(this.sfx).forEach((key) => this._resetTrack(this.sfx[key]));
      }
      if (!this.state.seated || this.state.paused) return;

      // 再生は止めず、音量だけフェードさせる（位置はライブのまま）
      if (this.state.voiceEnabled) this._fade(this.dialogue, this._slotFadeTarget(this.voiceGain), 250);
      if (this.state.ambienceEnabled) this._fade(this.ambience, this.ambienceGain, 250);
    }

    /**
     * 一時停止／再開。字幕側の状態（app.js）に合わせて全トラックを止める／戻す。
     * 停止中は入店演出の残りタイマーも破棄し、再開時に現在位置から鳴らし直す。
     * 画面のボタンはミュート（setMuted）を使う。こちらは内部向けに残している。
     * @param {boolean} paused
     */
    setPaused(paused) {
      const next = !!paused;
      if (this.state.paused === next) return;
      this.state.paused = next;

      if (next) {
        this._clearTimers();
        Object.keys(this.sfx).forEach((key) => this._resetTrack(this.sfx[key]));
        this._pause(this.dialogue);
        this._pause(this.ambience);
        return;
      }

      if (!this.state.seated) return;
      if (this.state.voiceEnabled) this._startDialogue(500);
      if (this.state.ambienceEnabled) this._startAmbience(600);
    }

    /**
     * 会話・環境音を現在位置から鳴らし直す。
     * 枠の切り替え（音声 URL の差し替え）や長い一時停止の再開で使う。
     * `setDialogueSource()` は URL を差し替えるだけで再生は始めないため、
     * 差し替え後にこれを呼ばないと「字幕だけ進んで音が止まる」。
     */
    resumeTracks(fadeMs) {
      if (!this.state.seated || this.state.paused || !this._entranceDone) return;
      const fade = Number.isFinite(fadeMs) ? Math.max(0, fadeMs) : 600;
      if (this.state.voiceEnabled) this._startDialogue(fade);
      if (this.state.ambienceEnabled) this._startAmbience(fade);
    }

    /**
     * 会話音声が実際に読み込めるかを確かめる（`status: 'live'` でも音声が無い枠がある）。
     *
     * `setDialogueSource()` の直後に呼ぶ。**読み込めないと確定したときだけ false**
     * （＝読み直しても駄目だった）。時間切れは「まだ分からない」（遅い回線）なので
     * true に倒し、再生を止めない。呼び出し側（app.js）は false のとき字幕を始めず、
     * 告知（準備中）へ戻して次の確認を待つ。
     *
     * @param {number} [timeoutMs] 「確定」を待つ上限（時間切れは true）
     * @returns {Promise<boolean>}
     */
    probeDialogue(timeoutMs) {
      if (!this._dialogueUrl) return Promise.resolve(false);
      const wait = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : DIALOGUE_PROBE_TIMEOUT_MS;
      const startedAt = Date.now();

      return new Promise((resolve) => {
        const poll = () => {
          if (this._dialogueUsable()) {
            resolve(true);
            return;
          }
          // 読み直しても駄目（404 等）: 待ち続けても鳴らない
          if (this._dialogueGaveUp) {
            resolve(false);
            return;
          }
          if (Date.now() - startedAt >= wait) {
            // 時間切れ＝まだ分からない。鳴らないと決まったわけではないので止めない
            resolve(true);
            return;
          }
          global.setTimeout(poll, DIALOGUE_PROBE_POLL_MS);
        };
        poll();
      });
    }

    /** 会話音声が鳴らせる状態か（メタデータ取得済み・エラー無し） */
    _dialogueUsable() {
      const el = this.dialogue;
      if (!this._dialogueUrl || !el) return false;
      if (el.error) return false;
      return Number(el.readyState) >= 1;
    }

    /** 「席を立つ」— 再生中のすべてをフェードアウトして停止する */

    leave() {
      this._clearTimers();
      this.state.seated = false;
      this.state.paused = false;
      this._entranceDone = true;
      this._slotFadeOut = false;

      this._fade(this.ambience, 0, 450, { pauseOnEnd: true });
      this._fade(this.dialogue, 0, 450, { pauseOnEnd: true });
      Object.keys(this.sfx).forEach((key) => this._resetTrack(this.sfx[key]));
    }

    /**
     * 配信を止めて無音にする（メンテナンス・休止中）。
     * 「席を立つ」(leave) と違い、着席状態は保ったまま環境音・会話・効果音を
     * フェードアウトして止める。閉店中の店内にざわめきが残らないようにする。
     * @param {number} [fadeMs] フェードアウトの長さ（既定 450ms）
     */
    silence(fadeMs) {
      const duration = Number.isFinite(fadeMs) ? Math.max(0, fadeMs) : 450;

      // 予約済みの入店演出・効果音・会話開始を破棄する
      this._clearTimers();
      this.state.paused = false;
      this._slotFadeOut = false;

      this._fade(this.ambience, 0, duration, { pauseOnEnd: true });
      this._fade(this.dialogue, 0, duration, { pauseOnEnd: true });
      Object.keys(this.sfx).forEach((key) => this._resetTrack(this.sfx[key]));
    }

    /* ---------------------------------------------------------
     * 内部処理
     * ------------------------------------------------------- */

    /**
     * 会話トラックの目標音量に、枠の終わりのフェードアウトを重ねて返す。
     * フェードアウト中は 0（途中で音量が戻らないようにする）。
     * 環境音・効果音には使わない（それらは絞らない）。
     */
    _slotFadeTarget(gain) {
      return this._slotFadeOut ? 0 : gain;
    }

    _startAmbience(fadeMs) {
      if (!this.state.seated || !this.state.ambienceEnabled || this.state.paused) return;
      if (this.ambience.paused) {
        this.ambience.volume = 0;
        const started = this.ambience.play();
        this._notePlay(started);
      }
      this._fade(this.ambience, this.ambienceGain, fadeMs);
    }

    _startDialogue(fadeMs) {
      if (!this.state.seated || !this.state.voiceEnabled || this.state.paused) return;
      if (!this.dialogue.getAttribute('src')) return; // 生成音声が未設定（モック動作）
      // 終端で play() するとブラウザは**先頭から鳴らし直す**（同じ会話がループする）。
      // 枠の最後は音声が尽きているので、何も鳴らさずに字幕だけ待たせる。
      if (this._dialogueAtEnd()) return;
      if (this.dialogue.paused) {
        this.dialogue.volume = 0;
        const started = this.dialogue.play();
        this._notePlay(started);
      }
      this._fade(this.dialogue, this._slotFadeTarget(this.voiceGain), fadeMs);
    }

    /**
     * 会話トラックが終端（＝鳴らすものが残っていない）に居るか。
     *
     * `ended` の要素に `play()` すると、ブラウザは再生位置を先頭へ戻して鳴らし直す。
     * 枠の終わり際に「鳴らし直し」が走ると、会話が最初からもう一度流れて
     * ループしたように聞こえるため、呼び出し側で止める。
     */
    _dialogueAtEnd() {
      const el = this.dialogue;
      if (el.ended) return true;
      const duration = Number(el.duration);
      if (!Number.isFinite(duration) || duration <= 0) return false;
      return Number(el.currentTime) >= duration - 0.35;
    }


    /**
     * 単発の効果音を鳴らす。
     * @param {string} name SFX_FILES のキー
     * @param {number} [gainScale] 呼び出し側でさらに掛ける音量係数（場面転換の TRANSITION_GAIN 用）
     */
    _playOneShot(name, gainScale) {
      const audio = this.sfx[name];
      if (!audio || !this.state.ambienceEnabled) return;

      this._applyTake(name, audio);
      this._bumpPlayToken(audio); // unlock() の後片付け対象から外す
      this._resetTrack(audio);
      // 客席（カウンター）からの距離感。隣の席の音だけ SFX_NEARBY_GAIN を掛ける
      const distance = SFX_NEARBY_KEYS.has(name) ? SFX_NEARBY_GAIN : 1;
      // 場面転換（playSlotTransition）は控えめな係数を渡す。未指定・不正値は 1（通常音量）。
      const scale = Number.isFinite(gainScale) && gainScale > 0 ? gainScale : 1;
      audio.volume = clamp(this.sfxGain * (SFX_GAIN[name] || 1) * distance * scale, 0, 1);
      const started = audio.play();
      this._notePlay(started);
    }

    /**
     * 別テイク（`SFX_TAKES`）があるキーで、鳴らす素材を順番に切り替える。
     *
     * 同じ動作の効果音が毎回まったく同じだと「置いた音」が機械的に聞こえるため、
     * 1 つのキーに対して複数素材を持ち、鳴らすたびに次のテイクへ進める。
     * `src` が変わったときだけ `load()` する（同じ素材が続くときは読み直さない）。
     */
    _applyTake(name, audio) {
      const takes = SFX_TAKES[name];
      if (!takes || !takes.length) return;
      const files = [SFX_FILES[name], ...takes];
      const cursor = (this._takeCursor[name] || 0) % files.length;
      this._takeCursor[name] = cursor + 1;
      const url = soundUrl(files[cursor]);
      if (audio.getAttribute('src') === url) return;
      audio.src = url;
      if (typeof audio.load === 'function') audio.load();
    }

    /**
     * 合成キー（例: coffee_brew = ミル → エスプレッソ）を順に鳴らす。
     * 「席を立つ」「一時停止」「無音化」で残りの予約は破棄する（`_clearTimers()`）。
     */
    _playSequence(name) {
      const steps = SFX_SEQUENCES[name];
      if (!steps || !steps.length || !this.state.ambienceEnabled) return;

      this._clearSequenceTimers();
      steps.forEach((step, index) => {
        if (!index) {
          this._playOneShot(step.sound);
          return;
        }
        const id = global.setTimeout(() => {
          this._seqTimers = this._seqTimers.filter((timerId) => timerId !== id);
          if (!this.state.seated || this.state.paused || !this.state.ambienceEnabled) return;
          this._playOneShot(step.sound);
        }, Math.max(0, step.delayMs || 0));
        this._seqTimers.push(id);
      });
    }

    _clearSequenceTimers() {
      this._seqTimers.forEach((id) => global.clearTimeout(id));
      this._seqTimers = [];
    }

    /** 音源ごとの再生世代を進める（unlock() の後片付けを無効化する） */
    _bumpPlayToken(audio) {
      const token = (this._playTokens.get(audio) || 0) + 1;
      this._playTokens.set(audio, token);
      return token;
    }


    /**
     * 画面が隠れている（背面タブ・画面オフ）か。
     *
     * 隠れている間は `requestAnimationFrame` が止まり、`setTimeout` も間引かれる。
     * 音量のフェードを待たずに目標値へ合わせるための判定（`_fade`）。
     * 判定できない環境（テストのスタブなど）は「見えている」として扱う。
     */
    _isPageHidden() {
      const doc = global.document;
      return Boolean(doc && doc.hidden);
    }

    /**
     * 鳴っている音源の `timeupdate` を間引いて app.js へ渡す（メディアの心拍）。
     *
     * 画面オフではタイマーが凍結されるが、音源が鳴っている限りこのイベントは届く。
     * app.js はこれで「枠の変わり目を越えたか」を確かめ、次の枠へ繋ぐ。
     */
    _emitMediaTick() {
      if (typeof this.onMediaTick !== 'function') return;
      const now = Date.now();
      const minMs = Number(this._mediaTickMinMs) > 0 ? Number(this._mediaTickMinMs) : 0;
      if (now - this._mediaTickAt < minMs) return;
      this._mediaTickAt = now;
      this.onMediaTick(now);
    }

    /**
     * requestAnimationFrame で滑らかに音量を変化させる。
     * 同一音源に新しいフェードが入った場合は古いフェードを中断する。
     *
     * 画面が隠れている（画面オフ・背面タブ）ときは rAF もタイマーも動かないため、
     * アニメーションせずに目標音量へ合わせる。前の枠の終わりに会話を 0 まで絞った
     * あと、次の枠の会話が 0 のまま鳴る（＝画面オフで次の枠が聞こえない）のを防ぐ。
     */
    _fade(audio, targetVolume, durationMs, options) {
      const opts = options || {};
      const token = (this._fades.get(audio) || 0) + 1;
      this._fades.set(audio, token);

      const target = clamp(targetVolume, 0, 1);
      const startVolume = audio.volume;
      const duration = Math.max(0, durationMs);

      if (duration === 0 || this._isPageHidden() || Math.abs(target - startVolume) < 0.001) {
        audio.volume = target;
        if (opts.pauseOnEnd && target === 0) this._resetTrack(audio);
        return;
      }

      const startedAt = performance.now();
      const step = (now) => {
        if (this._fades.get(audio) !== token) return; // 新しいフェードで上書きされた
        const progress = clamp((now - startedAt) / duration, 0, 1);
        const eased = progress * progress * (3 - 2 * progress); // smoothstep
        audio.volume = clamp(startVolume + (target - startVolume) * eased, 0, 1);
        if (progress < 1) {
          global.requestAnimationFrame(step);
        } else if (opts.pauseOnEnd && target === 0) {
          this._resetTrack(audio);
        }
      };
      global.requestAnimationFrame(step);

      // 非表示タブ等で rAF が止まっても最終音量を保証する
      global.setTimeout(() => {
        if (this._fades.get(audio) !== token) return;
        audio.volume = target;
        if (opts.pauseOnEnd && target === 0) this._resetTrack(audio);
      }, duration + 120);
    }

    _resetTrack(audio) {
      this._pause(audio);
      try {
        audio.currentTime = 0;
      } catch (err) {
        /* 読み込み前はシーク不可 */
      }
    }

    /**
     * 音源を止める（こちらから止めた印を付けてから pause する）。
     *
     * `pause` イベントは非同期に届くので、止めた瞬間に印を 1 つ積む。イベント側
     * （`_handlePauseEvent`）が印を消費し、印が無い `pause` だけを「外側から止められた」と
     * 判定する（OS の再生／一時停止キー・ブラウザの再生パネルなど）。
     */
    _pause(audio) {
      if (!audio) return;
      if (!audio.paused) this._pauseMarks.set(audio, (this._pauseMarks.get(audio) || 0) + 1);
      try {
        audio.pause();
      } catch (err) {
        /* 読み込み前は pause できない */
      }
    }

    /**
     * `pause` イベントの受け皿。
     *
     * - 印がある: こちらから止めた（席を立つ・休止・フェードの後片付け・音源の差し替え）
     * - `ended`: 枠の終わりまで鳴り切った（正常。退席させない）
     * - 音源の差し替え直後: ブラウザ都合の暗黙の停止（外側扱いしない）
     * - 再生位置がまだ 0 のまま: 鳴り始める前の停止（外側扱いしない）
     * - 上記以外の、着席中で一時停止していない `pause`: 外側から止められた
     *   → `onExternalPause`（app.js が「席を立つ」に繋ぐ）
     */
    _handlePauseEvent(audio) {
      const marks = this._pauseMarks.get(audio) || 0;
      if (marks > 0) {
        this._pauseMarks.set(audio, marks - 1);
        return;
      }
      if (audio.ended) return;
      if (!this.state.seated || this.state.paused) return;
      if (Date.now() < this._sourceChangeUntil) return;
      if (!((audio.currentTime || 0) > EXTERNAL_PAUSE_MIN_SEC)) return;
      if (typeof this.onExternalPause === 'function') this.onExternalPause(audio);
    }

    _after(group, delayMs, callback) {
      const timers = this._timers[group];
      if (!timers) return;
      const id = global.setTimeout(() => {
        this._timers[group] = this._timers[group].filter((timerId) => timerId !== id);
        callback();
      }, Math.max(0, delayMs));
      timers.push(id);
    }

    _clearTimers(group) {
      if (typeof group === 'string') {
        (this._timers[group] || []).forEach((id) => global.clearTimeout(id));
        this._timers[group] = [];
        return;
      }
      // 合成キーの残り（coffee_brew の抽出音など）も一緒に破棄する
      this._clearSequenceTimers();
      Object.keys(this._timers).forEach((key) => this._clearTimers(key));
    }
  }

  global.CafeAudioEngine = CafeAudioEngine;
  global.cafeAudio = new CafeAudioEngine();
})(window);
