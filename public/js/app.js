/* =========================================================
 * KIKI-MIMI — プレイヤー UI コントローラ（app.js）
 * ---------------------------------------------------------
 * Copyright (c) 2026 LifeWareLab. All rights reserved.
 * 無断の再配布・商用利用・類似サービスへの流用を禁じます（LICENSE を参照）。
 * ---------------------------------------------------------
 * 「席に着く」→ 入店演出 → 疑似ライブ字幕 の状態遷移を担当する。
 * 音響（ドア・ベル・環境音・会話）は audio-engine.js に委譲。
 * ========================================================= */
(function () {
  'use strict';

  const audio = window.cafeAudio;
  // 告知（停止・準備中）に出す「次に開く時刻」の計算（public/js/notice-time.js）
  const noticeTime = window.cafeNoticeTime;

  // =========================================================
  // 0. デバッグモード（運用コンソール →「デバッグ」タブ →「起動」）
  // ---------------------------------------------------------
  // 起動画面を「決めた条件」で開くためのスイッチ（public/js/debug-options.js）。
  //
  //   /?debug=1&seek=120&voice=40&voiceOn=1&ambience=0&ambienceOn=0
  //     &subtitles=0&space=1&mute=0&log=1&members=2&dur=15&exit=1&footer=0&clock=0
  //
  //   - デバッグ中は**端末の設定（localStorage）を読まない・書かない**
  //     （お客さんの音量・トグルを汚さずに確かめられる。閉じれば元通り）
  //   - 値が無い・壊れている項目は既定のまま（画面は壊れない）
  //   - 画面右上に進行のログを出す（`log=1`。既定はオン）
  //   - `space=1` は「自動では入店しない」。**スペースキーを押したとき**に席へ着く
  //     （録画の合図を自分で出せる。押すまでは入店前の画面のまま待つ）
  //   - `members` / `dur` / `exit` / `footer` は収録向けの顔ぶれ・尺・フッターの調整
  //   - `clock=0` はヘッダーの時計（JST の表記ごと）を隠す（現在時刻を映さない）
  //   - `track` はデバッグの台本（`dbg_…`）。本番の枠ではなく、コンソールで作った
  //     台本とボイスオーバーを読む（取得先も `/api/debug-track` に変わる）
  //   - URL を消せばいつもの画面（この分岐が全部 null になるだけ）
  // =========================================================
  const debugApi = window.cafeDebugOptions;
  const debug = (function () {
    const api = debugApi;
    if (!api || typeof api.parse !== 'function') return null;
    const search = window.location && typeof window.location.search === 'string' ? window.location.search : '';
    return api.parse(search);
  })();

  // =========================================================
  // 0.5 GA4 計測（品質改善用）
  // ---------------------------------------------------------
  // public/js/analytics.js が window.cafeAnalytics.track() を公開する。
  // 送るのは「操作・再生状態・時間」だけで、セリフ本文・sceneNote・話者名は送らない。
  // デバッグ（?debug=1）は確認・収録用なので計測しない。
  // 計測の失敗で再生を止めない。
  // =========================================================
  function trackEvent(name, params) {
    if (debug) return;
    try {
      const api = window.cafeAnalytics;
      if (!api || typeof api.track !== 'function') return;
      api.track(name, analyticsEventDefaults(params));
    } catch (error) {
      /* 計測できなくても再生には影響させない */
    }
  }

  /** デバッグログの行数上限（1 枠ぶんの字幕を積んでも古い行から捨てる） */
  const DEBUG_LOG_MAX = 240;

  /** デバッグログの入れ物（初回だけ作る） */
  let debugLogBox = null;

  /**
   * デバッグモードのログ（`?debug=1&log=1` のときだけ、画面右上に出す）。
   * 画面に出すだけで、どこにも送らない・保存しない。
   */
  function debugLog(label, detail) {
    if (!debug || !debug.log) return;
    try {
      if (!debugLogBox) {
        debugLogBox = document.createElement('div');
        debugLogBox.id = 'debug-log';
        debugLogBox.setAttribute('role', 'log');
        debugLogBox.setAttribute('aria-live', 'polite');
        debugLogBox.style.cssText = [
          'position:fixed',
          'top:8px',
          'right:8px',
          'z-index:2147483647',
          'width:min(320px,46vw)',
          'max-height:42vh',
          'overflow:auto',
          'padding:8px 10px',
          'border-radius:10px',
          'background:rgba(24,18,13,.88)',
          'color:#EEE0D7',
          'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace',
          'white-space:pre-wrap',
          'word-break:break-word',
          'pointer-events:none',
        ].join(';');
        document.body.appendChild(debugLogBox);
      }
      const line = document.createElement('div');
      line.textContent = `${label}: ${detail === undefined ? '' : detail}`;
      debugLogBox.appendChild(line);
      while (debugLogBox.childNodes.length > DEBUG_LOG_MAX) debugLogBox.removeChild(debugLogBox.firstChild);
      debugLogBox.scrollTop = debugLogBox.scrollHeight;
    } catch (error) {
      /* ログが出せなくても再生には影響させない */
    }
  }

  /**
   * 会話音声のシーク位置（秒）。デバッグモードの `seek` を足すだけ。
   * 字幕の基準（`state.audioBaseSec`）も同じ値を使うので、途中から始めても
   * 音声と字幕がずれない（`tick` の「追いつき」が現在の行へ飛ばす）。
   */
  function dialogueOffsetSec(payload) {
    const raw = Number(payload && payload.startOffsetSec);
    const base = Number.isFinite(raw) && raw > 0 ? raw : 0;
    const extra = debug && debug.seekSec > 0 ? debug.seekSec : 0;
    return base + extra;
  }

  /**
   * 枠が切り替わったか（前の枠と別の枠）。
   * 入店直後は `state.scheduleSlot` が null なので false（入店演出のベルは
   * `audio.playEntrance()` が鳴らす）。枠の切り替わりだけを場面転換として扱う。
   */
  function isSlotSwitch(previousSlot, nextSlot) {
    return Boolean(previousSlot && nextSlot && nextSlot !== previousSlot);
  }

  /** デバッグモードの `subtitles=0`: 字幕を消して音だけ確かめる */
  function hideSubtitles() {
    const stage = document.getElementById('subtitle-stage');
    if (stage) stage.style.display = 'none'; // [hidden] は Tailwind の flex に負けるのでインラインで消す
  }

  /**
   * デバッグモードの `clock=0`: ヘッダーの時計を隠す（現在時刻を映さない収録用）。
   * `#live-clock` の親に「JST」の表記と aria-label があるので、親ごと消す
   * （親が取れないときは時計そのものだけ消す）。
   */
  function hideClock() {
    const clock = document.getElementById('live-clock');
    if (!clock) return;
    const target = clock.parentElement || clock;
    target.style.display = 'none';
  }

  /** デバッグモードの条件を `state` へ入れる（localStorage には触らない） */
  function applyDebugOptions() {
    if (!debug) return;
    if (debug.voiceOn === false) state.voiceEnabled = false;
    if (debug.ambienceOn === false) state.ambienceEnabled = false;
    if (Number.isFinite(debug.voice)) state.voiceVolume = clamp(debug.voice, 0, 100);
    if (Number.isFinite(debug.ambience)) state.ambienceVolume = clamp(debug.ambience, 0, 100);
    if (debug.mute) state.muted = true;
    if (debug.subtitles === false) hideSubtitles();
    // 再生画面のフッター: ご案内リンクは既定で非表示（2026-12。再生ボタン付近の誤タップ防止）。
    // `footer=0` は収録用に残した指定で、今は既定と同じ見た目（LifeWareLab のロゴだけ）になる。
    if (debug.footer === false) {
      const footerNav = document.getElementById('seated-footer-nav');
      if (footerNav) footerNav.style.display = 'none'; // [hidden] は Tailwind の flex に負ける
    }
    // ヘッダーの時計（JST の表記ごと）。`clock=0` のときだけ隠す
    if (debug.clock === false) hideClock();
    if (debug.log) {
      debugLog('デバッグ', Object.keys(debug).map((key) => `${key}=${debug[key]}`).join(' '));
    }
  }

  /**
   * 席に着かせるメンバー（`members=2` などで顔ぶれを絞る）。
   * 台本の `cast` は枠ごとに同じ並びなので、選んだ結果は覚えておく
   * （字幕のたびに選び直すと、`random` でチップが入れ替わってしまう）。
   */
  let debugCastKey = '';
  let debugCastMembers = null;
  function rosterCast(cast) {
    if (!debug || !debugApi || debug.members === 'all' || !Array.isArray(cast)) return cast;
    const key = `${debug.members}|${cast.map((member) => (member && member.id) || '').join(',')}`;
    if (key !== debugCastKey) {
      debugCastKey = key;
      debugCastMembers = debugApi.pickCast(cast, debug.members);
      debugLog(
        'メンバー',
        `${debug.members} → ${debugCastMembers.map((member) => member.id).join(',') || 'なし'}`
      );
    }
    return debugCastMembers;
  }

  // =========================================================
  // 0.5 収録（録画）向けの操作（スペースキーで入店・目標時間で退店）
  // ---------------------------------------------------------
  // `?debug=1&space=1`: 入店は自動で押さない。**スペースキー**を押したときに
  // 「席に着く」と同じ処理を走らせる（録画の合図を自分で出せる）。
  // 画面下の案内（「スペースキーで入店」）は一定時間（`DEBUG_SEAT_HINT_MS`）で消す
  // （消えてもスペースキーは効く。入店前の画面へ戻ったらまた出る）。
  // `?debug=1&dur=15&exit=1`: 着席から 15 分で退店し、入店前の画面へ戻る
  // （目標時間は「撮りたい尺」に合わせる。`0` は無制限）。
  // =========================================================

  /** 「スペースキーで入店」の案内（`space=1` のときだけ作る） */
  let debugSeatHint = null;

  /**
   * 案内を出しておく時間（ミリ秒）。録画の画面をずっと覆わないよう、一定時間で消す
   * （消えてもスペースキーは効く。入店前の画面へ戻ったらまた出る）。
   */
  const DEBUG_SEAT_HINT_MS = 10000;

  /** 案内を消すタイマー（出し直すときは張り直す） */
  let debugSeatHintTimer = null;

  /** 案内を一度消したか（入店前の画面へ戻るまで出し直さない） */
  let debugSeatHintHidden = false;

  /** 枠の情報を読み終えるまでは、スペースキーを受けても入らない */
  let debugSeatReady = false;

  /** 目標時間のタイマー（退席・退店で止める） */
  let debugEndTimer = null;

  /** 案内の表示だけを切り替える（要素は作り直さない） */
  function showDebugSeatHint(show) {
    if (!debugSeatHint) return;
    debugSeatHint.textContent = show ? 'スペースキーで入店（Space to take a seat）' : '';
    debugSeatHint.style.display = show ? 'block' : 'none';
  }

  /** 案内を消すタイマーを止める（着席・退店・出し直しで呼ぶ） */
  function stopDebugSeatHintTimer() {
    if (!debugSeatHintTimer) return;
    clearTimeout(debugSeatHintTimer);
    debugSeatHintTimer = null;
  }

  /** 「スペースキーで入店」の案内を出す／消す（出したら一定時間で消す） */
  function updateDebugSeatHint() {
    if (!debug || !debug.space) return;
    try {
      if (!debugSeatHint) {
        debugSeatHint = document.createElement('div');
        debugSeatHint.id = 'debug-seat-hint';
        debugSeatHint.setAttribute('role', 'status');
        debugSeatHint.style.cssText = [
          'position:fixed',
          'left:50%',
          'bottom:72px',
          'transform:translateX(-50%)',
          'z-index:2147483647',
          'padding:6px 12px',
          'border-radius:9999px',
          'border:1px solid rgba(255,183,120,.6)',
          'background:rgba(24,18,13,.86)',
          'color:#EEE0D7',
          'font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace',
          'pointer-events:none',
        ].join(';');
        document.body.appendChild(debugSeatHint);
      }
      const show = !state.seated && debugSeatReady && !debugSeatHintHidden;
      showDebugSeatHint(show);
      stopDebugSeatHintTimer();
      if (!show) return;
      // 出しっぱなしにしない（録画の画面に残り続けるのを避ける）
      debugSeatHintTimer = setTimeout(function () {
        debugSeatHintTimer = null;
        debugSeatHintHidden = true;
        try {
          showDebugSeatHint(false);
        } catch (error) {
          /* 消せなくてもスペースキーは効く */
        }
        debugLog('入店', `案内は ${DEBUG_SEAT_HINT_MS / 1000} 秒で消しました（スペースキーは効きます）`);
      }, DEBUG_SEAT_HINT_MS);
    } catch (error) {
      /* 案内が出せなくてもスペースキーは効く（入店できないより良い） */
    }
  }

  /** 入店前の画面へ戻ったとき: 案内をもう一度出せるようにして出す */
  function resetDebugSeatHint() {
    debugSeatHintHidden = false;
    updateDebugSeatHint();
  }

  /** スペースキーの押下を「席に着く」に読み替える */
  function onDebugSeatKey(event) {
    if (!debug || !debug.space || !event) return;
    const isSpace = event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space';
    if (!isSpace) return;
    // 入力欄に打っているスペースは奪わない（コンソールから開いた直後など）
    const target = event.target;
    const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (target && target.isContentEditable) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (state.seated) return; // 着席中のスペースは何もしない（誤操作で席を立たせない）
    if (!debugSeatReady) {
      debugLog('入店', '枠の情報を読み込み中です（少し待ってからもう一度押してください）');
      return;
    }
    debugLog('入店', 'スペースキーで「席に着く」');
    void seatNow(); // 停止中・準備中は takeSeat がアラートで断る
    updateDebugSeatHint();
  }

  /** 目標時間（`dur`）のタイマーを張る。着席のたびに張り直す */
  function startDebugEndTimer() {
    if (!debug || !(debug.targetSec > 0)) return;
    stopDebugEndTimer();
    const minutes = Math.round((debug.targetSec / 60) * 10) / 10;
    debugLog(
      '目標時間',
      `${minutes} 分後に${debug.exitAtEnd ? '退店します' : '到達します（退店しません）'}`
    );
    debugEndTimer = setTimeout(function () {
      debugEndTimer = null;
      if (!state.seated) return;
      if (debug.exitAtEnd) {
        debugLog('目標時間', '到達 → 退店します');
        leaveSeat();
        return;
      }
      debugLog('目標時間', '到達 → このまま続けます（退店しません）');
    }, debug.targetSec * 1000);
  }

  /** 目標時間のタイマーを止める（退席したら不要） */
  function stopDebugEndTimer() {
    if (!debugEndTimer) return;
    clearTimeout(debugEndTimer);
    debugEndTimer = null;
  }

  /**
   * エンジンの外側（OS のメディアキー・ブラウザの再生パネルなど）で会話・環境音が
   * 止められたときの受け皿。そのままだと「音だけ止まって字幕は進む」状態になるため、
   * **「席を立つ」に読み替える**（音を止めて入店前の画面へ戻し、状態を揃える）。
   * 自分で止めたとき（席を立つ・休止・ミュート等）はエンジンが区別して呼ばない。
   */
  audio.onExternalPause = () => {
    if (state.seated) leaveSeat();
  };

  /**
   * 会話音声が途中で読めなくなった（読み直しても駄目）ときの受け皿。
   * そのままだと「音声が無いのに字幕だけ進む」状態になるため、告知（準備中）へ
   * 戻して次の確認で取り直す（`suspendForNotice`）。
   */
  audio.onDialogueUnavailable = () => {
    if (!state.seated || state.suspended) return;
    trackEvent('cafe_audio_unavailable', Object.assign(analyticsSlotParams(currentPayload), {
      reason: 'playback_error',
    }));
    suspendForNotice(currentPayload);
  };

  /**
   * 会話トラックが最後まで鳴り切った（枠の終わりに来た）。
   *
   * 画面を消している（スマホのロック中・背面タブ）と `setTimeout` が凍結されて
   * 枠の切り替えを取りに行けないが、**鳴っている音源の `ended` は届く**。
   * これを起点に次の枠を取りに行く（「画面オフでも続ける」がオフなら進まない）。
   */
  audio.onDialogueEnded = () => {
    if (!state.seated || state.suspended) return;
    if (document.hidden && !state.backgroundPlay) return;
    void advanceSlotToCurrent('dialogue_ended');
  };

  /**
   * 鳴っている音源の心拍（`timeupdate` を 1 秒に 1 回へ間引いたもの）。
   * 画面が隠れている間、枠を越えたかをここで確かめる（`backgroundSlotTick`）。
   */
  audio.onMediaTick = () => {
    backgroundSlotTick();
  };

  const PREFS_KEY = 'kikimimi.prefs.v1';
  // 端末内設定の形式。音量の既定値を変えたときに、古い既定値だけを移行するために使う。
  const PREFS_VERSION = 2;

  // イヤホン視聴の基準。効果音が耳元で大きく鳴らないよう、環境音・効果音の
  // 既定値を 30% にする（実際の SFX は audio-engine.js の SFX_MASTER_GAIN で
  // さらに 25〜30% 帯に収める）。
  const AMBIENCE_VOLUME_DEFAULT = 30;

  // 入店時に出す「その枠の空気感」1行（sceneNote）の表示時間
  const SCENE_NOTE_HOLD_MS = 6000;

  // 字幕は「最新の 1 行 + 履歴（枠に収まるだけ）」（index.html の #subtitle-stage）。
  // 最新のセリフを一番上に置き、古い行ほど下へ積む（いちばん新しいものを目が先に拾う）。
  // 行数や行の長さで高さが変わると、読んでいる途中で枠が伸び縮みして視線が外れるため、
  // 枠（100svh）は absolute の字幕ステージで内容から切り離し、はみ出す古い行だけを切る。
  // 空いた縦のスペースは古い行で埋める（行が増えれば下へ伸び、収まらなければ下端で切る）。
  const HISTORY_MAX_ROWS = 20;
  // 新しい行ほど濃く、下（古い）ほど薄い。行数が増えても下限の濃さは残す。
  // 2026-12: 1 行あたり 0.14 ずつ薄くしていたため、3 行目で早くも読めなくなっていた
  // （「グラデーションが急すぎる」との指摘）。間隔を半分にし、下限も上げて
  // 「古い行ほど静か」程度の緩やかな差にする。
  const HISTORY_OPACITY_TOP = 0.88;
  const HISTORY_OPACITY_STEP = 0.06;
  const HISTORY_OPACITY_FLOOR = 0.34;

  // 隣のテーブルに同時着席できる最大人数（属性名チップの表示上限）
  const MAX_ROSTER = 4;

  // 疑似ライブ字幕の進行を確認する間隔（setTimeout 連鎖ではなく時刻比較で進める）
  const TICK_INTERVAL_MS = 200;

  // この回の進み具合（ヘッダーの下線）を描き直す間隔。
  // 会話が尽きたあと（次の枠待ち）も進み具合は進むため、字幕の tick（200ms・
  // イベントを使い切ると止まる）とは別に、1 秒ごとにサーバ時刻から描き直す。
  const PROGRESS_PAINT_INTERVAL_MS = 1000;

  // 会話トラックの再生位置と字幕のズレがこれを超えたら、字幕の基準を音声へ寄せ直す
  // （入店演出・シーク待ち・読み込み待ちで生じたズレを放置すると、以降ずっとずれる）
  const AUDIO_DRIFT_TOLERANCE_MS = 900;

  // 音声が止まったまま字幕だけ進む状態の立て直し（2026-12-23 の試聴）。
  // `<audio>` は `error` を出さずに読み込み待ちのまま止まることがあり、その間も
  // 字幕は壁時計で進む（音だけが消え、リロードで戻る）。`dialogueStallMs()` が
  // これを超えたら本来の位置へ立て直し、`AUDIO_STALL_MAX_TRIES` 回続けて効かなければ
  // 告知（準備中）へ戻して `/api/current` から取り直す。
  const AUDIO_STALL_RECOVER_MS = 10000;
  const AUDIO_STALL_MAX_TRIES = 3;

  // 大きく遅れたイベントを飛ばす猶予（効果音の連打を避けつつ、同時刻の行は落とさない）
  const CATCHUP_GRACE_MS = 600;

  // 効果音は次のセリフの 0.45 秒前に置かれる（generate.py の retime_timeline）。
  // そのため「1 秒ほど遅れた」だけで飛ばすと、鳴るはずの効果音が消える。
  // 背面タブでは setInterval が 1 秒（5 分経過後は 1 分）に間引かれるので、
  // 効果音だけはこの猶予まで遅れても鳴らし、それ以上遅れた分だけ捨てる。
  const SFX_LATE_SKIP_MS = 3000;

  // tick の間隔がこれを超えたら「間引かれた」とみなす（通常は 200ms、背面タブは 1 秒以上）。
  // 遅れた効果音を鳴らしてよいのはこのときだけ。音声とのズレを合わせ直した
  // 直後（入店・休止明け・再入店）に、関係ない効果音が突然鳴るのを防ぐ。
  const SFX_THROTTLE_GAP_MS = 600;

  // 再生中も /api/current を見直す間隔（メンテナンス・休止・枠切り替えの検知）
  // E2E 検証では window.__KIKI_RECHECK_MS__ で短縮できる
  const RECHECK_INTERVAL_MS =
    Number(window.__KIKI_RECHECK_MS__) > 0 ? Number(window.__KIKI_RECHECK_MS__) : 5 * 60 * 1000;

  // 入店演出（2.8 秒）の裏で枠情報を取り直すときの上限。
  // 間に合わなければ入店前に持っていた枠情報で次の枠を始める（字幕を遅らせない）。
  const ENTRANCE_REFRESH_TIMEOUT_MS = 2500;

  // 入店前画面で「停止中」の告知を見ている間の見直し間隔。
  // 席を立たされた来店者は開店を待っているので、5 分ではなく短く見る
  // （E2E 検証では window.__KIKI_NOTICE_POLL_MS__ /
  //   window.__KIKI_RECHECK_MS__ で短縮できる）。
  const NOTICE_POLL_MS =
    Number(window.__KIKI_NOTICE_POLL_MS__) > 0
      ? Number(window.__KIKI_NOTICE_POLL_MS__)
      : Number(window.__KIKI_RECHECK_MS__) > 0
        ? Number(window.__KIKI_RECHECK_MS__)
        : 15 * 1000;

  // 告知に書いた時刻（`plan.atMs`）に見直すタイマーの上限（1 時間）。
  // 先の時刻まで 1 本の `setTimeout` で待つと、端末の省電力・タブの凍結で
  // 発火しないことがある。打ち切って、描き直しのたびに張り直す。
  const NOTICE_RECHECK_MAX_MS = 60 * 60 * 1000;

  // 告知（アラート）の見出しとアイコン。closed=入店を断られた / interrupted=停止で
  // 席を立たされた / opened=開店した（自動で消える）
  const ALERT_HEADINGS = {
    closed: 'ただいまはご入店いただけません',
    interrupted: 'お席のご案内を中断しました',
    opened: 'ただいま開店しました',
  };
  const ALERT_ICONS = { closed: 'info', interrupted: 'logout', opened: 'check_circle' };
  // 「開店しました」のアラートを出しておく時間（席に着けば消える）
  const ALERT_HIDE_MS = 10 * 1000;

  // =========================================================
  // 「再開したら自動で入店する」（停止中の入店前画面・既定オフ）
  // ---------------------------------------------------------
  // 停止の解除を待っている人に、開店と同時に席へ通す（入店演出のドアベルが
  // 開店の合図になる）。ただし音はタップ起点でないと鳴らせない端末があるため、
  // **トグルをオンにしたタップの中で `audio.unlock()` を呼ぶ**。開店時に実際に
  // 音が出たかは `audio.playBlocked`（`NotAllowedError`）で確かめ、駄目なら
  // 入店前画面へ戻して「席に着く」を押してもらう（無音の席に通さない）。
  // トグルの状態は端末に保存しない（再読み込みでアンロックが失われるため、
  // その都度オンにしてもらう）。
  // =========================================================

  /** 自動入店を待っている間の告知の 3 行目（「お入りは「席に着く」から」と矛盾させない） */
  const AUTO_SEAT_NOTE = '開店したら自動でお席へご案内します';
  /** 自動入店のあと、実際に音が出たかを確かめるまでの猶予（ドアの音は 0.0 秒） */
  const AUTO_SEAT_AUDIO_CHECK_MS = 1200;
  /** 自動で音を出せなかったときのアラート本文 */
  const AUTO_SEAT_BLOCKED_MESSAGE =
    'この端末では自動で音を出せませんでした。下の「席に着く」からお入りください。';

  // 会話音声が実際に置かれているかを確かめる猶予（audio-engine.js の
  // DIALOGUE_PROBE_TIMEOUT_MS と同じ考え方）。`status: 'live'` でも音声がまだ
  // 無い枠があり、そのまま始めると「音声が無いのに字幕だけ進む」。
  const DIALOGUE_PROBE_TIMEOUT_MS = 8000;

  /** 音を出してよい status（'mock' は /api/current 不通時のフォールバック） */
  const PLAYABLE_STATUSES = ['live', 'mock'];

  // メンテナンス・休止のときに出す一文（API の message が無い場合の控え）
  const DEFAULT_OFFLINE_MESSAGE = '* ただいま店内の準備をしております *';

  /**
   * 告知（準備中・休止）を出す status。
   * `pending` は「この枠の台本と音声がまだ無い」＝開店できていない状態なので、
   * 次の枠の時刻を添えて案内する（生成が失敗した時間帯もここに入る）。
   */
  const NOTICE_STATUSES = ['maintenance', 'paused', 'pending'];

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  /** 生成テキストを字幕へ差し込む前に必ず通す（R2 の JSON 由来なので素で入れない） */
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // =========================================================
  // 1. 状態
  // =========================================================
  const state = {
    seated: false,
    voiceEnabled: true,
    ambienceEnabled: true,
    voiceVolume: 80,
    ambienceVolume: AMBIENCE_VOLUME_DEFAULT,
    // 音量スライダーの折りたたみ（既定は閉じておき、必要な人だけ開く）
    volumePanelOpen: false,
    // 「再開したら自動で入店する」を選んだか（停止中の入店前画面のトグル。既定オフ）
    autoSeat: false,
    // 画面オフでも続ける（スマホのロック中・背面タブでも枠の切り替わりに追いつく）。
    // 既定オン。オフにすると、画面が消えている間は次の枠へ進まず、画面を戻したときに
    // 追いつく（＝ロック中は枠が変わったところで止まる、という従来の動作）。
    backgroundPlay: true,
    // 画面オフ中の「次の枠」取りに行きの状態（同時実行の防止と、生成待ちの間隔）
    slotAdvanceBusy: false,
    bgSlotNextAt: 0,
    // 画面オフ中に枠の変わり目を見つけた回数（デバッグ表示・自己テスト用）
    bgSlotSwitches: 0,
    // 全音声のミュート。字幕・会話の進行は止めない（ライブ配信とズレない）
    muted: false,
    currentIndex: 0,
    events: [],
    // いま席に居る cast の id（`lines[].present` は人数が変わった最初の行にしか
    // 入らないので、その値を保持して効果音の行・省略された行にも引き継ぐ。
    // 毎回 null に戻すと、抜けた人が一瞬だけ復帰して見える（2026-12-08 の観察）。
    presentIds: null,
    // 字幕に出した属性名を話者 id ごとに覚える（「隣のテーブル」のチップを字幕と
    // 同じ名前にするため。行ごとの `attribute` が枠の `attributes` と違う枠でも
    // 一覧と字幕が食い違わない）。枠が変わったら空に戻す。
    speakerLabels: {},
    // 字幕の進行位置（ミリ秒）。posMarkAt 時点の経過を posMs に持ち、そこからの実時間を足す
    posMs: 0,
    posMarkAt: 0,
    // events[i] が「字幕の開始から何ミリ秒後か」の累積（delayMs の和）
    baseMs: [],
    // 会話トラックのシーク位置（`/api/current` の startOffsetSec）。meta の t と音声位置をつなぐ基準
    audioBaseSec: null,
    // いま字幕を流している枠（`/api/current` の slot）。同じ枠をもう一度受け取ったときに
    // 字幕を先頭から出し直さないための目印（終わり際の「ループ」対策）
    scheduleSlot: null,
    // 冒頭の sceneNote を出している間は、音声との突き合わせを行わない
    holdUntil: 0,
    // 直前の tick 時刻。間隔が長い＝背面タブで間引かれた（効果音を遅れて鳴らしてよい）判定に使う
    lastTickAt: 0,
    // 会話音声が止まったまま進まないときの立て直し（回数と最終試行時刻）
    audioStallTries: 0,
    audioStallRecoverAt: 0,
    tickId: null,
    refreshId: null,
    recheckId: null,
    // 枠の終わりに最後の音をフェードアウトさせるタイマー（`slotEndMs` に合わせる）
    slotFadeId: null,
    // この回の進み具合（ヘッダーの下線）を描き直すタイマー
    progressTimerId: null,
    // 入店前画面で停止・再開の告知を見直すタイマー
    entranceWatchId: null,
    // 「ただいまはご入店いただけません」のアラートを自動で消すタイマー
    alertHideId: null,
    // （旧）メンテナンス・休止で配信を止めている間 true。いまは停止時に席を立つので
    // 常に false だが、`startStream` → `resumeAfterNotice` の経路（音声を確かめてから
    // 入店演出を鳴らす）のために残している
    suspended: false,
    // 告知のカウントダウン（毎秒更新）のタイマー
    noticeTimerId: null,
    // 告知に書いた時刻（`plan.atMs`）ちょうどに見直すタイマー。
    // 15 秒ごとの見回しは背面タブで間引かれるので、告知した時刻に自分で取り直す
    noticeRecheckId: null,
    // 端末の時計とサーバ時刻のズレ（ms）。告知の残り時間をサーバ基準で出すために使う
    serverSkewMs: 0,
    // 履歴は枠に収まるだけ（最大 HISTORY_MAX_ROWS 行）。最新の 1 行は
    // #subtitle-current に出し、履歴はその下へ新しい順に積む。履歴は innerHTML
    // ではなくイベント（名前・本文）で持ち、小さめの専用マークアップで描く。
    history: [],
    lastEvent: null,
    // 会話音声の読み込み確認（`confirmDialogueAudio`）の世代番号。
    // 別の枠を始めたら、古い確認の結果で告知へ戻さないための目印
    dialogueProbe: 0,
    // --- GA4 計測（品質改善用。デバッグ中は送らない） ---
    analyticsSeatedAt: 0,
    analyticsSlot: null,
    analyticsSlotStartMs: 0,
    analyticsSlotEndMs: 0,
    analyticsProgressSent: {},
    analyticsSlotCompleted: false,
    analyticsEntryMethod: 'button',
    analyticsLeaveReason: '',
    analyticsMuteSource: '',
    analyticsNoticeKey: '',
    analyticsStreamFallbackSent: false,
  };

  // =========================================================
  // 2. フォールバックデータ（/api/current が取得できない時のみ使用）
  //    speaker は「属性名」で表示する（VOICEVOX の話者名は使わない）
  //    cast は着席メンバー（API と同じ {id, name} 形式、最大4名）
  //    credits は VOICEVOX クレジット名の配列（画面には出さない。クレジット表示用）
  //    sound に audio-engine.js が知っている名前を入れると効果音が鳴る
  // =========================================================
  const MOCK_STREAM_PAYLOAD = {
    status: 'mock',
    channel: 'cafe-mary',
    slot: null,
    audioUrl: null, // 本番では /api/current が audio/{slot}.mp3 の URL を返す
    ambienceUrl: null,
    startOffsetSec: 0,
    isSponsor: false,
    prLabel: null,
    // 入店直後に脚注として流す「その枠の空気感」1行（本番は meta.sceneNote 由来）
    sceneNote: '雨の気配がある夜の窓際で、会社員の男性と落ち着いた女性が静かに話しています',
    // 停止・休止の告知（モックでは常に null）
    message: null,
    resumeAt: null,
    resumeLabel: null,
    cast: [
      { id: 'office_man', name: '会社員の男性' },
      { id: 'calm_woman', name: '落ち着いた女性' },
      { id: 'plain_woman', name: '素朴な女性' },
      { id: 'young_man', name: '若い男性' },
    ],
    credits: [],
    events: [
      { type: 'sfx', sound: 'chair_pull', text: '椅子を引く音', delayMs: 900, sponsor: null },
      { type: 'dialogue', speakerId: 'calm_woman', speaker: '落ち着いた女性', text: '……この時間になると、やっと通りの車の音も遠くなりますね。', delayMs: 3600, sponsor: null },
      { type: 'sfx', sound: 'cup_put', text: 'カップをソーサーに置く音', delayMs: 2400, sponsor: null },
      { type: 'dialogue', speakerId: 'office_man', speaker: '会社員の男性', text: 'ええ。雨が降り出しそうな湿気がある夜ほど、ここの深煎りは香りが立つ気がします。', delayMs: 4200, sponsor: null },
      { type: 'sfx', sound: 'coffee_brew', text: 'カウンターの向こうでミルが回り、続けてエスプレッソが落ちる音', delayMs: 3000, sponsor: null },
      { type: 'dialogue', speakerId: 'calm_woman', speaker: '落ち着いた女性', text: 'さっきマスターが淹れていたの、どちらの豆でしょう。すごく甘い香りがしました。', delayMs: 4000, sponsor: 'PR: 琥珀堂珈琲店 提供' },
      { type: 'dialogue', speakerId: 'office_man', speaker: '会社員の男性', text: 'たしか、裏の棚にあるエチオピアの古いロットだと思いますよ。酸味が丸くて、夜にちょうどいい。', delayMs: 4500, sponsor: 'PR: 琥珀堂珈琲店 提供' },
      { type: 'sfx', sound: 'phone_vibrate', text: '小さな着信音（バイブレーション）', delayMs: 2200, sponsor: null },
      { type: 'dialogue', speakerId: 'plain_woman', speaker: '素朴な女性', text: 'あ、ごめんなさい。今の音、私かも。……あー、終電、やっぱり行っちゃったみたい。', delayMs: 4200, sponsor: null },
      { type: 'dialogue', speakerId: 'young_man', speaker: '若い男性', text: '急ぐ夜でもないだろう。もう一杯だけ、温かいのでも頼んでいけばいい。', delayMs: 4000, sponsor: null },
      { type: 'sfx', sound: 'page_turn', text: 'ページをめくる音', delayMs: 2600, sponsor: null },
    ],
  };

  let currentPayload = MOCK_STREAM_PAYLOAD;

  // =========================================================
  // 3. DOM 参照
  // =========================================================
  const elEntrance = document.getElementById('state-entrance');
  const elSeated = document.getElementById('state-seated');
  const btnTakeSeat = document.getElementById('btn-take-seat');
  const btnLeaveSeat = document.getElementById('btn-leave-seat');
  // 入店前画面に出す「本日は臨時休業中です」（maintenance / paused / pending のときだけ）
  const entranceNotice = document.getElementById('entrance-notice');
  // 停止中に「席に着く」を押したとき／停止で席を立たされたときに出すアラート
  const entranceAlert = document.getElementById('entrance-alert');
  const entranceAlertTitle = document.getElementById('entrance-alert-title');
  const entranceAlertBody = document.getElementById('entrance-alert-body');
  const entranceAlertIcon = document.querySelector('[data-entrance-alert-icon]');
  // 入店前フッターの「ホーム画面に追加」1 行（2 回目以降の来店でだけ出す）。
  // 出すかどうかの判定は public/js/pwa-hint.js、DOM の出し入れは 11. PWA で行う
  const entrancePwaHint = document.getElementById('entrance-pwa-hint');
  const btnPwaInstall = document.getElementById('btn-pwa-install');
  const btnPwaDismiss = document.getElementById('btn-pwa-dismiss');
  const entrancePwaHelp = document.getElementById('entrance-pwa-help');

  const entranceToggleVoice = document.getElementById('entrance-toggle-voice');
  const entranceToggleAmbience = document.getElementById('entrance-toggle-ambience');
  // 停止中だけ出す「再開したら自動で入店する」（行ごと出し入れする）
  const entranceAutoSeatRow = document.getElementById('entrance-autoseat-row');
  const entranceToggleAutoSeat = document.getElementById('entrance-toggle-autoseat');
  const entranceAutoSeatHint = document.getElementById('entrance-autoseat-hint');
  const seatedToggleVoice = document.getElementById('seated-toggle-voice');
  const seatedToggleAmbience = document.getElementById('seated-toggle-ambience');
  // 「画面オフでも続ける」（スマホのロック中に枠の変わり目で止まらないようにする）
  const seatedToggleBackground = document.getElementById('seated-toggle-background');
  const seatedBackgroundHint = document.getElementById('seated-background-hint');

  const sliderVoice = document.getElementById('slider-voice');
  const sliderAmbience = document.getElementById('slider-ambience');
  const valVoice = document.getElementById('val-voice');
  const valAmbience = document.getElementById('val-ambience');

  // 音量パネルの折りたたみ（「音量を調整」で開閉）
  const btnVolumeToggle = document.getElementById('btn-volume-toggle');
  const volumeToggleLabel = document.getElementById('volume-toggle-label');
  const volumeToggleIcon = document.getElementById('volume-toggle-icon');
  // 折りたたみ対象（トグル / スライダー / 現在値）と、閉じている間の 1 行要約
  const volumePanel = document.getElementById('volume-panel');
  const volumeSummary = document.getElementById('volume-summary');

  const VOLUME_OPEN_LABEL = '音量を閉じる';
  const VOLUME_CLOSED_LABEL = '音量を調整';

  const liveClock = document.getElementById('live-clock');
  // この回の進み具合（ヘッダーの下線。role=progressbar）
  const scenarioProgress = document.getElementById('scenario-progress');
  const prBanner = document.getElementById('pr-banner');
  const prBannerText = document.getElementById('pr-banner-text');
  const subtitleHistory = document.getElementById('subtitle-history');
  const subtitleCurrent = document.getElementById('subtitle-current');

  const rosterSection = document.getElementById('table-roster-section');
  const rosterEl = document.getElementById('table-roster');
  const castCountLabel = document.getElementById('cast-count-label');

  const btnMuteStream = document.getElementById('btn-mute-stream');
  const muteIcon = document.getElementById('mute-icon');
  const muteLabel = document.getElementById('mute-label');
  // 消音中だけ字幕の下に出す帯（押すと音が戻る）。最新のセリフを隠さないよう下端に置く
  const muteBanner = document.getElementById('mute-banner');
  const muteBannerBtn = document.getElementById('mute-banner-btn');

  const IDLE_SUBTITLE = `
    <p class="font-body text-body-sm text-outline italic text-center" data-design-text-token="body-sm">
      * 隣の席の気配に耳を澄ませています *
    </p>
  `;

  // =========================================================
  // 4. 設定の保存（音量・トグルのみ端末内に保持。デバッグモードでは触らない）
  // =========================================================
  function loadPrefs() {
    // デバッグモード（`?debug=1`）は端末の設定を読まず、URL の条件で動かす
    // （お客さんの音量・トグルを借りて確かめると、閉じたあとに設定が残ってしまう）
    if (debug) {
      applyDebugOptions();
      return;
    }
    try {
      const raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.voiceEnabled === 'boolean') state.voiceEnabled = saved.voiceEnabled;
      if (typeof saved.ambienceEnabled === 'boolean') state.ambienceEnabled = saved.ambienceEnabled;
      if (typeof saved.muted === 'boolean') state.muted = saved.muted;
      if (typeof saved.voiceVolume === 'number') state.voiceVolume = clamp(saved.voiceVolume, 0, 100);
      if (typeof saved.ambienceVolume === 'number') state.ambienceVolume = clamp(saved.ambienceVolume, 0, 100);
      // v1 の既定値 60% は、イヤホン視聴では効果音が大きすぎた。端末に残った
      // 「旧既定の 60%」だけを新しい既定 30% へ移行する（自分で変えた値は残す）。
      const savedVersion = Number(saved.prefsVersion) || 1;
      if (savedVersion < PREFS_VERSION && state.ambienceVolume === 60) {
        state.ambienceVolume = AMBIENCE_VOLUME_DEFAULT;
      }
      if (typeof saved.volumePanelOpen === 'boolean') state.volumePanelOpen = saved.volumePanelOpen;
      // 「画面オフでも続ける」は追加時から既定オン（未保存の端末はそのままオン）
      if (typeof saved.backgroundPlay === 'boolean') state.backgroundPlay = saved.backgroundPlay;
    } catch (err) {
      /* プライベートブラウズ等で localStorage が使えなくても動作を継続する */
    }
  }

  function savePrefs() {
    // デバッグモードは端末に書き戻さない（この窓の条件を次の来店者に残さない）
    if (debug) return;
    try {
      window.localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          prefsVersion: PREFS_VERSION,
          voiceEnabled: state.voiceEnabled,
          ambienceEnabled: state.ambienceEnabled,
          muted: state.muted,
          voiceVolume: state.voiceVolume,
          ambienceVolume: state.ambienceVolume,
          volumePanelOpen: state.volumePanelOpen,
          backgroundPlay: state.backgroundPlay,
        })
      );
    } catch (err) {
      /* 保存できなくても再生には影響しない */
    }
  }

  // =========================================================
  // 5. 現在時刻（疑似ライブのベース）
  // =========================================================
  // 表示は「日本語版＝日本時間（JST）」に固定する。端末のローカル時刻を出すと、
  // 海外からのアクセスで配信枠（JST の正時）とズレて「今どの枠か」が分からなくなる。
  // JST は夏時間が無いので、サーバ側（functions/_lib/time.ts）と同じ +9h 固定で算出する。
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

  /** 任意の瞬間（epoch ms）を JST の HH:MM 表記にする */
  function jstClockLabel(ms) {
    const jst = new Date(ms + JST_OFFSET_MS);
    const hh = String(jst.getUTCHours()).padStart(2, '0');
    const mm = String(jst.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function updateClock() {
    if (liveClock) liveClock.textContent = jstClockLabel(Date.now());
  }

  /**
   * サーバ時刻に合わせた現在時刻（epoch ms）。
   * 端末の時計が数分ずれていても、告知の残り時間（あと何分で開店）が
   * ずれないよう、/api/current の serverNowMs との差を足して使う。
   */
  function nowMs() {
    return Date.now() + state.serverSkewMs;
  }

  /** 分の変わり目に合わせて次回更新を予約する（最大 1 分のズレを防ぐ） */
  function scheduleClockTick() {
    updateClock();
    // JST のオフセットは分単位なので、UTC 基準の端数（0〜59999ms）を引いて次の正分まで待てばよい
    setTimeout(scheduleClockTick, 60000 - (Date.now() % 60000) + 100);
  }
  scheduleClockTick();
  // 背景タブではタイマーが間引かれるため、復帰したら即座に合わせ直す
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) updateClock();
  });

  // =========================================================
  // 6. トグル・スライダー
  // =========================================================
  function applyToggleVisual(btn, isOn) {
    if (!btn) return;
    btn.setAttribute('aria-checked', String(isOn));
    const thumb = btn.querySelector('span');
    if (isOn) {
      btn.classList.remove('bg-surface-container-highest', 'border', 'border-outline-variant/60');
      btn.classList.add('bg-primary');
      if (thumb) {
        thumb.classList.remove('translate-x-0', 'bg-outline');
        thumb.classList.add('translate-x-5', 'bg-on-primary');
      }
    } else {
      btn.classList.remove('bg-primary');
      btn.classList.add('bg-surface-container-highest', 'border', 'border-outline-variant/60');
      if (thumb) {
        thumb.classList.remove('translate-x-5', 'bg-on-primary');
        thumb.classList.add('translate-x-0', 'bg-outline');
      }
    }
  }

  function syncAllControls() {
    applyToggleVisual(entranceToggleVoice, state.voiceEnabled);
    applyToggleVisual(seatedToggleVoice, state.voiceEnabled);
    applyToggleVisual(entranceToggleAmbience, state.ambienceEnabled);
    applyToggleVisual(seatedToggleAmbience, state.ambienceEnabled);
    applyToggleVisual(entranceToggleAutoSeat, state.autoSeat);
    updateAutoSeatHint();
    applyToggleVisual(seatedToggleBackground, state.backgroundPlay);
    updateBackgroundHint();

    if (sliderVoice) {
      sliderVoice.value = String(state.voiceVolume);
      sliderVoice.disabled = !state.voiceEnabled;
    }
    if (sliderAmbience) {
      sliderAmbience.value = String(state.ambienceVolume);
      sliderAmbience.disabled = !state.ambienceEnabled;
    }
    if (valVoice) valVoice.textContent = String(state.voiceVolume);
    if (valAmbience) valAmbience.textContent = String(state.ambienceVolume);
    updateVolumeSummary();
  }

  /** 閉じている間の 1 行要約（会話音声 80% ・ 環境音・効果音 30%） */
  function updateVolumeSummary() {
    if (!volumeSummary) return;
    const voice = state.voiceEnabled ? `${state.voiceVolume}%` : 'オフ';
    const ambience = state.ambienceEnabled ? `${state.ambienceVolume}%` : 'オフ';
    volumeSummary.textContent = state.muted
      ? '消音中 ・ 音が出ません'
      : `会話音声 ${voice} ・ 環境音・効果音 ${ambience}`;
    // 消音中は要約の色も変える（文字だけだと見落とす）
    volumeSummary.classList.toggle('text-primary', Boolean(state.muted));
    volumeSummary.classList.toggle('text-outline', !state.muted);
  }

  /**
   * 音量パネル（トグル・スライダー・現在値）を丸ごと折りたたむ。
   * 既定は閉じた状態で、閉じている間は「会話音声 80% ・ 環境音・効果音 30%」だけを見せる。
   * 開閉状態は端末内に保存する。
   */
  function setVolumePanelOpen(open, persist) {
    state.volumePanelOpen = Boolean(open);

    if (volumePanel) {
      volumePanel.classList.toggle('hidden', !state.volumePanelOpen);
      volumePanel.classList.toggle('flex', state.volumePanelOpen);
    }
    // 開いている間は各スライダーの現在値が見えるので、要約は隠す
    if (volumeSummary) volumeSummary.classList.toggle('hidden', state.volumePanelOpen);

    if (btnVolumeToggle) btnVolumeToggle.setAttribute('aria-expanded', String(state.volumePanelOpen));
    if (volumeToggleLabel) {
      volumeToggleLabel.textContent = state.volumePanelOpen ? VOLUME_OPEN_LABEL : VOLUME_CLOSED_LABEL;
    }
    if (volumeToggleIcon) {
      if (state.volumePanelOpen) volumeToggleIcon.classList.add('rotate-180');
      else volumeToggleIcon.classList.remove('rotate-180');
    }

    updateVolumeSummary();
    if (persist) savePrefs();
  }

  function toggleVoice() {
    state.voiceEnabled = !state.voiceEnabled;
    audio.setVoiceEnabled(state.voiceEnabled);
    syncAllControls();
    savePrefs();
    trackEvent('cafe_voice_toggle', { enabled: state.voiceEnabled, seated: state.seated });
  }

  function toggleAmbience() {
    state.ambienceEnabled = !state.ambienceEnabled;
    audio.setAmbienceEnabled(state.ambienceEnabled);
    syncAllControls();
    savePrefs();
    trackEvent('cafe_ambience_toggle', { enabled: state.ambienceEnabled, seated: state.seated });
  }

  if (entranceToggleVoice) entranceToggleVoice.addEventListener('click', toggleVoice);
  if (seatedToggleVoice) seatedToggleVoice.addEventListener('click', toggleVoice);
  if (entranceToggleAmbience) entranceToggleAmbience.addEventListener('click', toggleAmbience);
  if (seatedToggleAmbience) seatedToggleAmbience.addEventListener('click', toggleAmbience);
  if (seatedToggleBackground) seatedToggleBackground.addEventListener('click', toggleBackgroundPlay);

  /** 「画面オフでも続ける」の 1 行（オン／オフで何が起きるかを書き換える） */
  function updateBackgroundHint() {
    if (!seatedBackgroundHint) return;
    seatedBackgroundHint.textContent = state.backgroundPlay
      ? '画面を消しても次の枠へ進みます'
      : '画面を消している間は次の枠へ進みません';
  }

  /**
   * 「画面オフでも続ける」の切り替え。
   *
   * オン: 画面が消えている間（スマホのロック中・背面タブ）も、枠の変わり目を
   *      メディアの心拍（`ended` / `timeupdate`）で見つけて次の枠へ繋ぐ。
   * オフ: 画面が消えている間は次の枠へ進まない（ロック中は枠の変わり目で止まる）。
   *      画面を戻すと `recheckNow` でいまの枠へ追いつく。
   */
  function toggleBackgroundPlay() {
    state.backgroundPlay = !state.backgroundPlay;
    state.bgSlotNextAt = 0;
    syncAllControls();
    savePrefs();
    trackEvent('cafe_background_toggle', { enabled: state.backgroundPlay, seated: state.seated });
    debugLog('枠', `画面オフでも続ける: ${state.backgroundPlay ? 'オン' : 'オフ'}`);
  }

  /**
   * 「再開したら自動で入店する」の行を出す／隠す（停止中のときだけ出す）。
   * 行は `hidden` と `flex` を入れ替える（既定は HTML 側で非表示）。
   */
  function updateAutoSeatRow(show) {
    if (!entranceAutoSeatRow) return;
    const visible = Boolean(show);
    entranceAutoSeatRow.classList.toggle('hidden', !visible);
    entranceAutoSeatRow.classList.toggle('flex', visible);
  }

  /** トグルの下の 1 行（オンにすると何が起きるか・待つときの注意） */
  function updateAutoSeatHint() {
    if (!entranceAutoSeatHint) return;
    entranceAutoSeatHint.textContent = state.autoSeat
      ? 'この画面を開いたままお待ちください'
      : 'オンにすると、開店の合図と同時にお席へ';
  }

  /**
   * 「再開したら自動で入店する」の切り替え。
   *
   * **このタップが自動再生の制限を解く操作**になるので、オンにした瞬間に
   * `audio.unlock()` を呼ぶ（開店時の再生はタップ起点でないため、ここで
   * 音源をアンロックしておかないと、iOS などで無音のまま席に着く）。
   * 状態は端末に保存しない（再読み込みでアンロックが失われる）。
   */
  function toggleAutoSeat() {
    state.autoSeat = !state.autoSeat;
    if (state.autoSeat) {
      audio.unlock();
      debugLog('入店', '再開したら自動で入店する: オン（このタップで音源をアンロック）');
    } else {
      debugLog('入店', '再開したら自動で入店する: オフ');
    }
    syncAllControls();
    // 告知の 3 行目（「お入りは「席に着く」から」⇔「自動でお席へご案内します」）を出し入れする
    if (currentPayload && NOTICE_STATUSES.includes(currentPayload.status)) {
      renderEntranceNotice(currentPayload);
    }
    // 告知が消えた直後（開店済み）にオンにした場合も、そのまま席へ通す
    if (state.autoSeat) autoSeatIfOpen(currentPayload);
  }

  if (entranceToggleAutoSeat) entranceToggleAutoSeat.addEventListener('click', toggleAutoSeat);

  if (sliderVoice) {
    sliderVoice.addEventListener('input', (e) => {
      state.voiceVolume = clamp(Number(e.target.value), 0, 100);
      if (valVoice) valVoice.textContent = String(state.voiceVolume);
      audio.setVoiceVolume(state.voiceVolume);
      savePrefs();
    });
  }

  if (sliderAmbience) {
    sliderAmbience.addEventListener('input', (e) => {
      state.ambienceVolume = clamp(Number(e.target.value), 0, 100);
      if (valAmbience) valAmbience.textContent = String(state.ambienceVolume);
      audio.setAmbienceVolume(state.ambienceVolume);
      savePrefs();
    });
  }

  // 音量スライダーの開閉（閉じている間はトグルと現在値だけを見せる）
  if (btnVolumeToggle) {
    btnVolumeToggle.addEventListener('click', () => setVolumePanelOpen(!state.volumePanelOpen, true));
  }

  // =========================================================
  // 7. 現在枠の取得（/api/current）
  //    取得できない場合のみローカルのフォールバックで動作する。
  //    status: 'pending' は「生成前の枠」なので開店準備中として扱う。
  // =========================================================
  const API_ENDPOINT = '/api/current';

  /**
   * 取得先。`?debug=1&track=dbg_…` のときは、コンソールで作った台本
   * （本番の枠とは別系統）を読む。付いていなければいつもの `/api/current`。
   */
  function apiEndpoint() {
    const track = debug && typeof debug.track === 'string' ? debug.track : '';
    return track ? `/api/debug-track?id=${encodeURIComponent(track)}` : API_ENDPOINT;
  }

  /**
   * デバッグの台本が読めなかったときの告知。
   *
   * `track=` 付きの画面では**本番の枠へ落とさない**（別系統の台本を見ているのに
   * 本番の音が流れると、収録したものが何なのか分からなくなる）。読み直しを促す
   * 一文だけ出して、`retryAfterSec` 後に同じ id を取り直す。
   */
  function debugTrackFailurePayload() {
    return {
      status: 'pending',
      channel: 'cafe-mary',
      slot: null,
      nextSlot: null,
      serverNowMs: Date.now(),
      maintenanceUntil: null,
      audioUrl: null,
      ambienceUrl: null,
      startOffsetSec: 0,
      isSponsor: false,
      prLabel: null,
      message:
        '* この台本を読み込めませんでした（コンソールで「ボイスオーバー出力」をやり直してください）*',
      resumeAt: null,
      resumeLabel: null,
      retryAfterSec: 30,
      sceneNote: null,
      cast: [],
      credits: [],
      events: [],
    };
  }

  /** /api/current の cast（[{id, name}]）を安全に取り出す（属性名のみ） */
  function normalizeCast(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((member) => member && typeof member === 'object')
      .map((member) => ({
        id: typeof member.id === 'string' ? member.id : '',
        name: typeof member.name === 'string' ? member.name : '',
      }))
      .filter((member) => member.id && member.name)
      .slice(0, MAX_ROSTER);
  }

  /** イベント列（type / text / delayMs / speakerId / speaker / sound / sponsor）を検証する */
  function normalizeEvents(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((event) => event && typeof event === 'object' && (event.type === 'dialogue' || event.type === 'sfx'))
      .map((event) => ({
        type: event.type,
        text: typeof event.text === 'string' ? event.text : '',
        delayMs: Number.isFinite(Number(event.delayMs)) ? Math.max(0, Number(event.delayMs)) : 0,
        speakerId: typeof event.speakerId === 'string' ? event.speakerId : '',
        speaker: typeof event.speaker === 'string' ? event.speaker : '',
        sound: typeof event.sound === 'string' ? event.sound : '',
        // その行の時点で席に居る人（人数が増減したらここで更新する）
        presentIds: Array.isArray(event.presentIds)
          ? event.presentIds
              .filter((id) => typeof id === 'string' && id)
              .slice(0, MAX_ROSTER)
          : [],
        sponsor: typeof event.sponsor === 'string' && event.sponsor ? event.sponsor : null,
      }));
  }

  async function fetchCurrentStream() {
    try {
      const res = await fetch(apiEndpoint(), {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      // 429（過剰アクセス対策のレート制限）は「異常」ではなく「待て」の合図。
      // 現在の配信をそのまま続け、次の定期確認で追いつく（フォールバックへ落とさない）。
      if (res.status === 429) {
        const retryAfterSec = Number(res.headers.get('retry-after'));
        console.warn(
          `[kiki-mimi] アクセスが集中しています。${Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 60} 秒ほど待って再確認します。`
        );
        debugLog('API', '429（アクセス集中）。待って再確認します');
        return currentPayload;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload || typeof payload !== 'object') throw new Error('invalid payload');

      const status = typeof payload.status === 'string' ? payload.status : '';
      const normalized = {
        status: PLAYABLE_STATUSES.includes(status) || status === 'maintenance' || status === 'paused' ? status : 'pending',
        channel: payload.channel || 'cafe-mary',
        slot: payload.slot || null,
        // 告知に出す「次の枠」（API は停止中も返す）
        nextSlot: typeof payload.nextSlot === 'string' && payload.nextSlot ? payload.nextSlot : null,
        // 告知のカウントダウンをサーバ基準で出すための現在時刻（epoch ms）
        serverNowMs: Number(payload.serverNowMs) > 0 ? Number(payload.serverNowMs) : 0,
        // いま流している回の開始・経過（GA4 の進捗計測にも使う）
        slotStartMs: Number(payload.slotStartMs) > 0 ? Number(payload.slotStartMs) : 0,
        elapsedSec: Number(payload.elapsedSec) > 0 ? Number(payload.elapsedSec) : 0,
        // いま流している回が終わる時刻（epoch ms・サーバ基準）。
        // 完全キュー型では 30 分の枠の頭ではなく「その回の尺のぶん」で終わる
        slotEndMs: Number(payload.slotEndMs) > 0 ? Number(payload.slotEndMs) : 0,
        // その回の尺（秒）。尺はシナリオ次第（30 分に丸めない）
        durationSec: Number(payload.durationSec) > 0 ? Number(payload.durationSec) : 0,
        // 自動停止の解除予定（ISO8601 UTC）。手動停止・休止枠は null
        maintenanceUntil:
          typeof payload.maintenanceUntil === 'string' && payload.maintenanceUntil ? payload.maintenanceUntil : null,
        audioUrl: payload.audioUrl || null,
        ambienceUrl: payload.ambienceUrl || null,
        startOffsetSec: Number(payload.startOffsetSec) > 0 ? Number(payload.startOffsetSec) : 0,
        isSponsor: Boolean(payload.isSponsor),
        prLabel: payload.prLabel || null,
        // メンテナンス・休止中に出す一文（通常時は null）
        message: typeof payload.message === 'string' && payload.message.trim() ? payload.message.trim() : null,
        // 再開予定（台本と音声が用意できた枠があるときだけ API が返す）
        resumeAt: typeof payload.resumeAt === 'string' && payload.resumeAt ? payload.resumeAt : null,
        resumeLabel:
          typeof payload.resumeLabel === 'string' && payload.resumeLabel.trim()
            ? payload.resumeLabel.trim()
            : null,
        // 次に確認するまでの目安（秒）
        retryAfterSec: Number(payload.retryAfterSec) > 0 ? Math.min(Number(payload.retryAfterSec), 3600) : 60,
        sceneNote: typeof payload.sceneNote === 'string' ? payload.sceneNote : null,
        cast: normalizeCast(payload.cast),
        credits: Array.isArray(payload.credits) ? payload.credits.filter((name) => typeof name === 'string') : [],
        events: normalizeEvents(payload.events),
      };

      // 端末の時計とのズレを記録する（告知のカウントダウンをサーバ基準にする）
      state.serverSkewMs = normalized.serverNowMs > 0 ? normalized.serverNowMs - Date.now() : 0;
      debugLog(
        'API',
        `status=${normalized.status} slot=${normalized.slot || '-'} offset=${normalized.startOffsetSec}s lines=${normalized.events.length} 音声=${normalized.audioUrl ? 'あり' : 'なし'}`
      );
      return normalized;
    } catch (err) {
      // デバッグの台本（`track=`）は本番の枠へ落とさない（別系統のまま、読み直しを促す）
      if (debug && debug.track) {
        console.warn('[kiki-mimi] デバッグの台本を読み込めませんでした:', err.message);
        debugLog('API', `デバッグの台本を読み込めませんでした（${err.message}）`);
        return debugTrackFailurePayload();
      }
      console.warn('[kiki-mimi] /api/current を取得できませんでした。フォールバックで再生します:', err.message);
      debugLog('API', `取得できませんでした（${err.message}）。フォールバックで再生します`);
      if (!state.analyticsStreamFallbackSent) {
        state.analyticsStreamFallbackSent = true;
        trackEvent('cafe_stream_fallback', { reason: 'api_unavailable' });
      }
      return MOCK_STREAM_PAYLOAD;
    }
  }

  // =========================================================
  // 8. 字幕ステージ
  // =========================================================
  const PENDING_SUBTITLE = `
    <p class="font-body text-body-sm text-outline italic text-center" data-design-text-token="body-sm">
      * ただいま開店準備中です。まもなく席へご案内します *
    </p>
  `;

  /**
   * 告知（準備中・休止）の HTML。
   * 1 行目: 店内アナウンス / 2 行目: 次に開く時刻＋残り時間 / 3 行目: 補足。
   *
   * 2 行目は `notice-time.js` の resumePlan（resumeLabel → maintenanceUntil →
   * 未定（停止中で解除予定なし）→ nextSlot の順）で決める。「準備中」だけだと、
   * いつ戻ればよいか分からない。
   *
   * @param payload /api/current のレスポンス
   * @param plan resumePlan の結果（null なら 1 行目だけ）
   * @param variant 'stage'（着席中の字幕）| 'entrance'（入店前の小さな告知）
   * @param options.note 3 行目を差し替える（「再開したら自動で入店する」を待っている間）。
   *        空文字・未指定なら `plan.note` をそのまま使う。
   */
  function noticeHtml(payload, plan, variant, options) {
    const message = (payload && payload.message) || DEFAULT_OFFLINE_MESSAGE;
    const entrance = variant === 'entrance';

    const messageHtml = entrance
      ? escapeHtml(message)
      : `
      <p class="font-body text-body-sm text-outline italic text-center" data-design-text-token="body-sm">
        ${escapeHtml(message)}
      </p>`;

    if (!plan) return messageHtml;

    const countdownAtMs = noticeCountdownAtMs(plan);
    const countdown = countdownAtMs > 0 ? `<span class="ml-1 font-mono text-mono-sm text-outline/80 whitespace-nowrap" data-notice-countdown></span>` : '';
    const resumeClass = entrance
      ? 'block mt-gutter-xs font-mono text-mono-sm text-primary'
      : 'font-body text-label-md text-primary text-center mt-gutter-xs';
    const resumeTag = entrance ? 'span' : 'p';
    const resumeHtml = `
      <${resumeTag} class="${resumeClass}" data-design-text-token="${entrance ? 'mono-sm' : 'label-md'}" data-resume-notice="true">
        ${escapeHtml(plan.label)}${countdown}
      </${resumeTag}>`;
    // 3 行目は「自動入店を待っている間」だけ差し替える（お入りは本人の操作、と
    // 書いたまま自動で席へ通すと食い違う）。
    const noteText = options && typeof options.note === 'string' && options.note ? options.note : plan.note;
    const noteHtml = noteText
      ? `
      <${resumeTag} class="${entrance ? 'block mt-1 font-body text-label-sm text-outline/70' : 'font-body text-label-sm text-outline/70 text-center mt-1'}" data-design-text-token="label-sm" data-resume-note="true">
        ${escapeHtml(noteText)}
      </${resumeTag}>`
      : '';

    return `${messageHtml}${resumeHtml}${noteHtml}`;
  }

  /**
   * 告知の残り時間（あと 12 分）を出してよい基準時刻。出さないときは 0。
   *
   * 「2026年12月8日 08時00分までに開店します」は**上限**で、準備ができれば
   * その時刻より早く開く（2026-12-08 07:00 の枠は「あと 1 時間」と出して
   * 11 分で開いた）。上限に残り時間を添えると「1 時間待つ」約束に見えるので、
   * `atIsUpperBound`（notice-time.js の resumePlan）が立っているときは伏せる。
   * 2 行目の文言（〜までに開店します）と 3 行目の補足だけで足りる。
   */
  function noticeCountdownAtMs(plan) {
    if (!plan || plan.atIsUpperBound) return 0;
    const target = Number(plan.atMs);
    return target > 0 ? target : 0;
  }

  /** 告知のカウントダウン（data-notice-countdown）を毎秒描き直す */
  function startNoticeCountdown(atMs) {
    stopNoticeCountdown();
    const target = Number(atMs);
    if (!(target > 0)) return;

    const paint = () => {
      const remaining = target - nowMs();
      const text = `（${noticeTime.countdownLabel(remaining)}）`;
      document.querySelectorAll('[data-notice-countdown]').forEach((node) => {
        node.textContent = text;
      });
    };
    paint();
    state.noticeTimerId = window.setInterval(paint, 1000);
  }

  function stopNoticeCountdown() {
    if (state.noticeTimerId) {
      clearInterval(state.noticeTimerId);
      state.noticeTimerId = null;
    }
  }

  /**
   * 告知に書いた時刻（`plan.atMs`）ちょうどに、告知を 1 回取り直す。
   *
   * 「15 秒ごとに見直す」（`startEntranceWatch`）だけだと、背面タブでタイマーが
   * 間引かれた（1 分に 1 回・凍結されることもある）ときに告知が止まったままになり、
   * 来店者はリロードして確かめることになる。告知した時刻に自分から見に行けば、
   * 「9時00分までに開店します」と書いた時刻に画面が「開店しました」へ変わる。
   *
   * 時刻が遠いときは 1 時間で打ち切り、描き直しのたびに張り直す（長い
   * `setTimeout` は端末の省電力で発火しないことがあるため）。
   */
  function scheduleNoticeRecheck(plan) {
    stopNoticeRecheck();
    const atMs = Number(plan && plan.atMs);
    if (!(atMs > 0)) return;
    const wait = atMs - nowMs();
    if (wait <= 0) return; // もう過ぎている（通常の見直しに任せる）
    state.noticeRecheckId = setTimeout(() => {
      state.noticeRecheckId = null;
      void refreshEntranceNoticeNow();
    }, Math.min(wait + 500, NOTICE_RECHECK_MAX_MS));
  }

  function stopNoticeRecheck() {
    if (state.noticeRecheckId) {
      clearTimeout(state.noticeRecheckId);
      state.noticeRecheckId = null;
    }
  }

  /** 告知を描き直す（カウントダウンと「告知した時刻の見直し」も同時に張る） */
  function renderNotice(el, payload, variant) {
    if (!el) return;
    const plan = noticeTime ? noticeTime.resumePlan(payload, nowMs()) : null;
    // 自動入店を待っている間は、3 行目を「お入りは「席に着く」から」から差し替える
    const options = { note: state.autoSeat ? AUTO_SEAT_NOTE : '' };
    el.dataset.hasContent = 'false';
    el.innerHTML = noticeHtml(payload, plan, variant, options);
    startNoticeCountdown(noticeCountdownAtMs(plan));
    scheduleNoticeRecheck(plan);
  }

  // ---------------------------------------------------------
  // GA4 計測ヘルパー（品質改善用）
  // 会話の本文・sceneNote・話者名は送らない（操作と再生状態だけ）。
  // ---------------------------------------------------------
  function analyticsStandalone() {
    try {
      const hint = window.cafePwaHint;
      if (hint && typeof hint.isStandalone === 'function') return hint.isStandalone(window);
      return false;
    } catch (error) {
      return false;
    }
  }

  function analyticsTimeBand() {
    const hour = new Date(nowMs() + JST_OFFSET_MS).getUTCHours();
    if (hour < 6) return 'late_night';
    if (hour < 12) return 'morning';
    if (hour < 18) return 'afternoon';
    return 'evening';
  }

  /** 枠の識別子（例: 2026-12-20T14:16）から時刻ラベル（14:16）を作る。読めない枠は空 */
  function analyticsSlotTime(slot) {
    if (typeof slot !== 'string') return '';
    const matched = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(slot);
    return matched ? matched[1] : '';
  }

  function analyticsSlotParams(payload) {
    const target = payload || currentPayload || {};
    const cast = Array.isArray(target.cast) ? target.cast : [];
    const slot = typeof target.slot === 'string' && target.slot ? target.slot : 'mock';
    const params = {
      slot_id: slot,
      // GTM のデータ層変数（DLV - slot_label）用。slot_id と同じ枠の識別子
      slot_label: slot,
      cast_size: cast.length,
      // GTM のデータ層変数（DLV - cast_count）用。cast_size と同じ人数
      cast_count: cast.length,
      is_sponsor: Boolean(target.isSponsor),
      has_audio: Boolean(target.audioUrl),
    };
    const slotTime = analyticsSlotTime(slot);
    if (slotTime) params.slot_time = slotTime;
    return params;
  }

  function analyticsListenSeconds() {
    if (!state.analyticsSeatedAt) return 0;
    return Math.max(0, Math.round((Date.now() - state.analyticsSeatedAt) / 1000));
  }

  /**
   * GTM のデータ層変数へ渡す共通パラメータを補う（GA4 のイベントパラメータと同名）。
   * - slot_label: 枠の識別子（slot_id と同じ。例: 2026-12-20T14:16）
   * - slot_time: 枠の時刻だけ（14:16）。値が増えすぎないよう分析の軸に使う
   * - play_seconds: 席に着いてからの再生秒数（listened_sec と同じ）。未入店では付けない
   */
  function analyticsEventDefaults(params) {
    const next = Object.assign({}, params || {});
    let slot = typeof next.slot_id === 'string' && next.slot_id ? next.slot_id : '';
    if (!slot && state.seated && currentPayload && typeof currentPayload.slot === 'string') {
      slot = currentPayload.slot;
    }
    if (slot) {
      next.slot_label = slot;
      if (!next.slot_time) {
        const slotTime = analyticsSlotTime(slot);
        if (slotTime) next.slot_time = slotTime;
      }
    }
    if (next.play_seconds === undefined && state.analyticsSeatedAt) {
      next.play_seconds = analyticsListenSeconds();
    }
    return next;
  }

  function analyticsProgressPct() {
    if (!state.analyticsSlot) return 0;
    const start = Number(state.analyticsSlotStartMs);
    const end = Number(state.analyticsSlotEndMs);
    if (!(end > start)) return 0;
    return clamp(Math.round(((nowMs() - start) / (end - start)) * 100), 0, 100);
  }

  function trackListenStart(payload) {
    if (!payload || !payload.slot) return;
    if (state.analyticsSlot === payload.slot) return;
    const offsetSec = Math.max(0, Number(payload.startOffsetSec) || 0);
    const startMs = Number(payload.slotStartMs) > 0
      ? Number(payload.slotStartMs)
      : nowMs() - offsetSec * 1000;
    const endMs = Number(payload.slotEndMs) > startMs
      ? Number(payload.slotEndMs)
      : startMs + Math.max(0, Number(payload.durationSec) || 0) * 1000;
    state.analyticsSlot = payload.slot;
    state.analyticsSlotStartMs = startMs;
    state.analyticsSlotEndMs = endMs;
    state.analyticsProgressSent = {};
    state.analyticsSlotCompleted = false;
    trackEvent('cafe_listen_start', Object.assign(analyticsSlotParams(payload), {
      offset_sec: Math.round(offsetSec),
      time_band: analyticsTimeBand(),
    }));
  }

  function trackSlotEnd(reason) {
    if (!state.analyticsSlot) return;
    const params = analyticsSlotParams(currentPayload || {});
    params.slot_id = state.analyticsSlot;
    params.reason = reason || 'leave';
    params.listened_sec = analyticsListenSeconds();
    params.progress_pct = analyticsProgressPct();
    params.completed = Boolean(state.analyticsSlotCompleted);
    trackEvent('cafe_listen_end', params);
    state.analyticsSlot = null;
    state.analyticsSlotStartMs = 0;
    state.analyticsSlotEndMs = 0;
    state.analyticsProgressSent = {};
    state.analyticsSlotCompleted = false;
  }

  function trackNoticeView(payload, context) {
    if (!payload) return;
    const status = typeof payload.status === 'string' ? payload.status : '';
    if (!['maintenance', 'paused', 'pending', 'live'].includes(status)) return;
    const key = `${context || 'stage'}|${status}|${payload.slot || ''}`;
    if (state.analyticsNoticeKey === key) return;
    state.analyticsNoticeKey = key;
    trackEvent('cafe_notice_view', {
      context: context || 'stage',
      status,
      slot_id: typeof payload.slot === 'string' && payload.slot ? payload.slot : '',
      is_sponsor: Boolean(payload.isSponsor),
    });
  }

  /** 音を出してよい状態か（'mock' は /api/current 不通時のフォールバック） */
  function isPlayable(payload) {
    return Boolean(payload) && PLAYABLE_STATUSES.includes(payload.status);
  }

  /**
   * 入店前画面にも「ただいま店内の準備をしております」と次に開く時刻を出す。
   * status が maintenance / paused / pending のとき、API の message と
   * resumeLabel（無ければ次の枠）を見せる。
   * （「隣の席の気配に耳を澄ませています」より先に準備中の一文を出す）
   */
  function renderEntranceNotice(payload) {
    if (!entranceNotice) return;
    const offline = Boolean(payload) && NOTICE_STATUSES.includes(payload.status);
    if (offline) trackNoticeView(payload, 'entrance');
    // 「再開したら自動で入店する」は停止中だけ出す（開店後は「席に着く」の 1 手だけ。
    // デバッグ・収録では勝手に入らないよう出さない）
    updateAutoSeatRow(offline && !debug);
    if (!offline) {
      entranceNotice.textContent = '';
      entranceNotice.classList.add('hidden');
      // 停止が明けた: 待っていた人には「開店しました」を出して席へ促す
      if (isEntranceAlertVisible()) showEntranceAlert(payload, 'opened');
      else {
        hideEntranceAlert();
        stopNoticeRecheck();
      }
      // 「再開したら自動で入店する」を選んだ人だけ、そのまま席へ通す
      autoSeatIfOpen(payload);
      return;
    }

    // アラートを出している間は、同じ内容を 2 か所に出さない（アラート側だけ更新）
    if (isEntranceAlertVisible()) {
      entranceNotice.textContent = '';
      entranceNotice.classList.add('hidden');
      const kind = entranceAlert.dataset.alertKind === 'interrupted' ? 'interrupted' : 'closed';
      showEntranceAlert(payload, kind);
      return;
    }

    renderNotice(entranceNotice, payload, 'entrance');
    entranceNotice.classList.remove('hidden');
  }

  // =========================================================
  // 8.6 停止中のアラート（入店できない理由と再開予定）
  // ---------------------------------------------------------
  // 「席を立たずに無音になる」だけだと、店内に残ったまま何も起きない画面になる。
  // 停止したら席を立ってもらい、入ろうとしたときはアラートで断る（再開予定つき）。
  // =========================================================

  // =========================================================
  // 8.6.1 再開したら自動で入店する（停止中のトグル・既定オフ）
  // ---------------------------------------------------------
  // 開店を待っている人に、開店と同時に席へ通す。入店演出のドアベルが開店の
  // 合図になり、待っていた人が「押し忘れて準備中の画面のまま」になることもない。
  // ただし音はタップ起点でないと鳴らせない端末があるため、`toggleAutoSeat()` の
  // タップで `audio.unlock()` を済ませておき、開店のときに実際に鳴らせたかを
  // `audio.playBlocked` で確かめる（駄目なら席を立たせて「席に着く」を促す）。
  // =========================================================

  /**
   * 開店していれば、待っている人をそのまま席へ通す。
   * @returns {boolean} 入店を始めたか（停止中・未設定なら false）
   */
  function autoSeatIfOpen(payload) {
    if (!state.autoSeat || state.seated) return false;
    // デバッグ（`?debug=1`）は条件を決めて確かめる・収録する場なので、勝手に入らない
    if (debug) return false;
    if (!isPlayable(payload)) return false;
    // 背面タブでは音を止める端末がある。見えているときにだけ通す
    // （戻ってきたときは visibilitychange → refreshEntranceNoticeNow が拾う）
    if (document.visibilityState && document.visibilityState !== 'visible') return false;

    state.analyticsEntryMethod = 'auto';
    debugLog('入店', '告知が明けたので自動で入店します');
    void seatNow();
    // 音が出せたかを確かめる（ドアの音は 0.0 秒なので 1.2 秒見れば足りる）
    setTimeout(checkAutoSeatAudio, AUTO_SEAT_AUDIO_CHECK_MS);
    return true;
  }

  /**
   * 自動入店のあと、実際に音が出たかを確かめる。
   *
   * 自動再生が止められていた（`NotAllowedError`）ときに、字幕だけ進んで音の
   * 出ない席に残さない。席を立たせ、入店前画面で「席に着く」から入り直して
   * もらう（トグルは自動でオフに戻す。次はタップ起点なので鳴る）。
   */
  function checkAutoSeatAudio() {
    if (!state.seated || !state.autoSeat) return;
    if (!audio.playBlocked) return;

    state.autoSeat = false;
    syncAllControls();
    debugLog('入店', '自動入店で音を出せませんでした（自動再生の制限）。席を立たせます');
    state.analyticsLeaveReason = 'autoplay_blocked';
    leaveSeat();
    showEntranceAlert(currentPayload, 'opened', AUTO_SEAT_BLOCKED_MESSAGE);
  }

  /** アラートに出す内容を組み立てる（告知と同じ文面を再利用する） */
  function showEntranceAlert(payload, kind, openedBody) {
    if (!entranceAlert) return;
    stopAlertHideTimer();

    const key = ALERT_HEADINGS[kind] ? kind : 'closed';
    entranceAlert.dataset.alertKind = key;
    if (entranceAlertTitle) entranceAlertTitle.textContent = ALERT_HEADINGS[key];
    if (entranceAlertIcon) entranceAlertIcon.textContent = ALERT_ICONS[key];

    if (entranceAlertBody) {
      if (key === 'opened') {
        // 開店: 時刻は出さず、入り方だけ伝える（10 秒で自動的に消す）。
        // 自動入店で音を出せなかったときは、その旨を本文で差し替える。
        entranceAlertBody.textContent = openedBody || 'どうぞお席へ。下の「席に着く」からお入りください。';
        stopNoticeCountdown();
        stopNoticeRecheck();
        state.alertHideId = setTimeout(() => hideEntranceAlert(), ALERT_HIDE_MS);
      } else {
        const plan = noticeTime ? noticeTime.resumePlan(payload, nowMs()) : null;
        entranceAlertBody.innerHTML = noticeHtml(payload, plan, 'entrance');
        startNoticeCountdown(noticeCountdownAtMs(plan));
        // アラートにも告知と同じ「次に開く時刻」が出るので、その時刻に見直す
        scheduleNoticeRecheck(plan);
      }
    }

    entranceAlert.classList.remove('hidden');
    // 押しても入れないことを伝える（出すたびに一度だけ小さく揺らす）
    entranceAlert.classList.remove('animate-alert-nudge');
    void entranceAlert.offsetWidth; // アニメーションをやり直すための再描画
    entranceAlert.classList.add('animate-alert-nudge');
    // ボタン下の常設告知と重ならないよう、アラートを出している間は隠す
    if (entranceNotice) {
      entranceNotice.textContent = '';
      entranceNotice.classList.add('hidden');
    }
  }

  function hideEntranceAlert() {
    stopAlertHideTimer();
    stopNoticeRecheck();
    if (!entranceAlert) return;
    entranceAlert.classList.add('hidden');
    delete entranceAlert.dataset.alertKind;
    if (entranceAlertBody) entranceAlertBody.innerHTML = '';
  }

  function isEntranceAlertVisible() {
    return Boolean(entranceAlert) && !entranceAlert.classList.contains('hidden');
  }

  function stopAlertHideTimer() {
    if (state.alertHideId) {
      clearTimeout(state.alertHideId);
      state.alertHideId = null;
    }
  }

  function updatePrBanner(label) {
    if (!prBanner || !prBannerText) return;
    if (label) {
      prBannerText.textContent = label;
      prBanner.classList.remove('hidden');
    } else {
      prBanner.classList.add('hidden');
    }
  }

  /** イベント単位の PR 表記 → 枠単位（案件枠・企画回）の PR 表記 の順で解決する */
  function eventPrLabel(event) {
    if (event && event.sponsor) return event.sponsor;
    if (currentPayload && currentPayload.prLabel) return currentPayload.prLabel;
    return null;
  }

  function showPending() {
    stopSchedule();
    stopNoticeCountdown();
    clearHistory();
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = PENDING_SUBTITLE;
    }
    state.presentIds = null;
    renderRoster([], null);
    updatePrBanner(null);
  }

  /**
   * メンテナンス・休止・準備中: 会話を止めて、店内アナウンスだけを見せる。
   * 1 行目が「* ただいま店内の準備をしております *」、2 行目が次に開く時刻
   * （カウントダウンつき）、3 行目が補足。
   * ミュートボタンは音が無いため無効化する（席を立つは常に可能）。
   */
  function showStreamNotice(payload) {
    trackNoticeView(payload, 'stage');
    stopSchedule();
    clearHistory();
    renderNotice(subtitleCurrent, payload, 'stage');
    state.presentIds = null;
    renderRoster([], null);
    updatePrBanner(null);
    setMuteEnabled(false);
    updateMuteButton();
    debugLog('告知', `${payload && payload.status}${payload && payload.message ? `｜${payload.message}` : ''}`);
  }

  /** ミュートボタンの有効・無効（休止中は押しても意味がないので無効化） */
  function setMuteEnabled(enabled) {
    if (!btnMuteStream) return;
    btnMuteStream.disabled = !enabled;
    updateMuteBanner();
  }

  /** 最初の会話に居るメンバー（途中入店でも人数を合わせる） */
  function firstPresentIds(events) {
    const first = (events || []).find(
      (event) => event && event.type === 'dialogue' && event.presentIds && event.presentIds.length
    );
    return first ? first.presentIds : null;
  }

  /**
   * 席の人数（state.presentIds）を台本の先頭に合わせる。
   * 枠の切り替え・入店時に呼ぶ（`payload` が無いときは「全員」に戻す）。
   */
  function resetPresentIds(payload) {
    state.presentIds = payload ? firstPresentIds(payload.events) : null;
    return state.presentIds;
  }

  /**
   * チップに出す名前。字幕と同じ属性名を最優先する（`state.speakerLabels` は
   * 字幕に出した名前を話者ごとに覚えたもの）。台本の行に `attribute` が付いている枠や、
   * 枠の `attributes` と字幕がずれた枠でも、**字幕と一覧の名前が食い違わない**。
   */
  function rosterName(member) {
    return state.speakerLabels[member.id] || member.name || member.id;
  }

  /** 点灯（いま話している人）だけを付け替える。構造は作り直さない（明滅を巻き戻さない） */
  function paintRosterActive(activeSpeakerId) {
    if (!rosterEl) return;
    const chips = rosterEl.querySelectorAll('[data-member-id]');
    for (const chip of chips) {
      const speaking = Boolean(activeSpeakerId) && chip.dataset.memberId === activeSpeakerId;
      const next = speaking ? 'true' : 'false';
      if (chip.dataset.speaking === next) continue; // 変わらないチップは触らない
      chip.dataset.speaking = next;
    }
  }

  /**
   * 隣のテーブルの着席メンバー（属性名のみ・最大4名を2行2列で）描き直す。
   *
   * 2026-12-09 の試聴で 2 つ壊れていた。
   *  1) `lines[].present` に話し手が入っていない枠（実測 2026-12-09T06:00 は 549 行中
   *     66 行、2026-12-07T22:00 は 613 行中 20 行）では、話し手のチップが一覧から
   *     消えて**点灯する人が居なくなる**（＝シナリオと表記が連動していないように見える）。
   *     → 話している人は `present` に居なくても必ず出す。
   *  2) 話者が変わるたびに innerHTML を作り直していたため、点灯の明滅（2.4 秒周期）が
   *     毎回 0 秒に巻き戻り、**点いたまま動かない**ように見えていた。
   *     → 構造は顔ぶれが変わったときだけ描き、点灯は `data-speaking` の付け替えで行う
   *     （色と明滅は index.html の CSS が持つ＝Tailwind CDN の生成順に左右されない）。
   */
  function renderRoster(cast, activeSpeakerId, presentIds) {
    if (!rosterSection || !rosterEl) return;

    const activeIds = Array.isArray(presentIds) ? presentIds : null;
    const everyone = (cast || []).filter((member) => member && member.id);
    let members = activeIds
      ? everyone.filter((member) => activeIds.includes(member.id))
      : everyone.slice();

    // 話している人が present に居ない台本でも、点灯する人を消さない
    const speaker = activeSpeakerId
      ? everyone.find((member) => member.id === activeSpeakerId) || null
      : null;
    if (speaker && !members.some((member) => member.id === speaker.id)) {
      members = members.concat([speaker]);
    }

    if (!members.length) {
      rosterEl.innerHTML = '';
      rosterEl.dataset.rosterKey = '';
      rosterSection.classList.add('hidden');
      rosterSection.classList.remove('flex');
      if (castCountLabel) castCountLabel.textContent = '';
      return;
    }

    members = members.slice(0, MAX_ROSTER);
    // 5 人目以降に話し手が居たら、末尾と入れ替えて必ず見せる
    if (speaker && !members.some((member) => member.id === speaker.id)) {
      members = members.slice(0, MAX_ROSTER - 1).concat([speaker]);
    }

    // 同じ顔ぶれ・同じ属性名なら描き直さない（字幕のたびの再描画と読み上げを防ぐ）。
    // 属性名は枠ごとに変わるため、id だけでなく name もキーに入れる。
    // 人数の表示は「いま席に居る人数」だけ（キャスティング上限は分母に出さない）。
    const rosterKey = members.map((member) => `${member.id}:${rosterName(member)}`).join(',');
    if (rosterEl.dataset.rosterKey !== rosterKey) {
      rosterEl.dataset.rosterKey = rosterKey;

      // 席の組が変わった（人が入れ替わった）ときだけ、入店時と同じように
      // フェード＋せり上がりで見せる。話者が変わるたびに動かすと落ち着かない。
      const memberSignature = members.map((member) => member.id).join(',');
      const groupChanged =
        rosterEl.dataset.memberSignature !== undefined &&
        rosterEl.dataset.memberSignature !== memberSignature;
      rosterEl.dataset.memberSignature = memberSignature;
      if (groupChanged) {
        rosterSection.classList.remove('animate-dialogue-in');
        void rosterSection.offsetWidth; // アニメーションを再生し直すためのリフロー
        rosterSection.classList.add('animate-dialogue-in');
      }

      rosterEl.innerHTML = members
        .map((member) => {
          const name = rosterName(member);
          return `
          <div data-member-id="${escapeHtml(member.id)}" data-speaking="false" class="roster-chip flex items-center justify-center gap-1 min-w-0 px-gutter-xs py-gutter-xs rounded-sm border border-outline-variant/40 bg-surface-container text-on-surface-variant" title="${escapeHtml(name)}">
            <span class="roster-dot h-1.5 w-1.5 rounded-full shrink-0" aria-hidden="true"></span>
            <span class="font-label text-label-sm min-w-0 text-center leading-snug break-words" data-design-text-token="label-sm">${escapeHtml(name)}</span>
          </div>
        `;
        })
        .join('');
    }

    paintRosterActive(activeSpeakerId);

    rosterSection.classList.remove('hidden');
    rosterSection.classList.add('flex');

    // いま隣のテーブルに居る人数だけを出す（`3 人`）。キャスティング候補数のような
    // システム内部の情報は、聞き手には意味がないので分母に出さない。
    if (castCountLabel) castCountLabel.textContent = `${members.length} 人`;
  }

  /**
   * 履歴 1 行分の HTML。最新行より小さく（13px）、最大 2 行に収める。
   * 行の高さは内容（最大 2 行 = 38px）で決まり、下へ積み上がっていく。
   */
  function historyHtml(entry) {
    if (entry.type === 'sfx') {
      return `<p class="font-body text-[13px] leading-[19px] text-outline italic text-center line-clamp-2">* ${escapeHtml(entry.text || '')} *</p>`;
    }
    // 役柄（話者名）とセリフは**行を分けて**描く。同じ行に並べると 10px の名前と
    // 13px の本文がひと続きの文に見え、誰が話しているのか目で追えない（2026-12）。
    // 名前は淡く・字間を空けて「属性ラベル」、本文は一段明るくして「セリフ」として読ませる。
    // 名前は本文の外（上の行）に置くので、本文が 2 行に折り返しても対応はずれない。
    const name = entry.speaker
      ? `<span class="font-label text-[10px] leading-[14px] text-outline/70 tracking-[0.08em]">${escapeHtml(entry.speaker)}</span>`
      : '';
    const cue = entry.cue
      ? `<span class="font-body text-[10px] leading-[14px] text-outline/70 italic">（${escapeHtml(entry.cue)}）</span>`
      : '';
    return `<div class="flex flex-col gap-px">
      ${name}
      <p class="font-body text-[13px] leading-[19px] text-outline text-pretty line-clamp-2">${escapeHtml(entry.text || '')}</p>
      ${cue}
    </div>`;
  }

  /**
   * 履歴を最新順に描く（**最新が一番上**、古い行ほど下へ積み重なる）。
   * state.history は古い→新しい順に溜めているので反転して描く。
   * 行は内容の高さ（13px・最大 2 行）で、スロットを潰さない（`shrink-0`）。
   * 保持している行はすべて描き、枠に収まらない古い行は #subtitle-history の
   * overflow-hidden と下端のフェードで切る（＝空いた高さいっぱいまで下へ伸びる）。
   */
  function renderHistory() {
    if (!subtitleHistory) return;
    const rows = state.history.slice().reverse();
    subtitleHistory.innerHTML = rows
      .map((entry, idx) => {
        const opacity = Math.max(HISTORY_OPACITY_FLOOR, HISTORY_OPACITY_TOP - HISTORY_OPACITY_STEP * idx);
        return `<div class="shrink-0 overflow-hidden flex flex-col justify-center transition-opacity duration-dialogue-fade pointer-events-none select-none" style="opacity:${opacity.toFixed(2)}">${historyHtml(entry)}</div>`;
      })
      .join('');
  }

  /** 履歴を空にする（休止・枠切り替え・退席時） */
  function clearHistory() {
    state.history = [];
    state.lastEvent = null;
    renderHistory();
  }

  /** 表示中の行を履歴へ送る（新しい順の先頭＝最新行のすぐ下に入る。古い行ほど薄く） */
  function pushHistory() {
    if (!subtitleCurrent || !subtitleHistory) return;
    if (subtitleCurrent.dataset.hasContent !== 'true') return;
    // 直前のイベント（名前・本文）をそのまま積む。innerHTML を写すと
    // 大きい文字（17px）のまま履歴に入り、固定スロットから溢れてしまう。
    if (!state.lastEvent) return;

    state.history.push(state.lastEvent);
    if (state.history.length > HISTORY_MAX_ROWS) state.history.shift();
    renderHistory();
  }

  function renderSubtitleStage(event) {
    // 表示中のセリフを履歴へ（古い行ほど下へ積み、枠から溢れた行は下端で切る）
    pushHistory();

    // デバッグモードのログ（どの行を・どの位置で出したか）
    debugLog(
      event.type === 'sfx' ? '効果音' : '字幕',
      event.type === 'sfx'
        ? `${event.sound || ''}｜${event.text || ''}`
        : `${event.speaker || ''}｜${event.text || ''}${event.cue ? `（${event.cue}）` : ''}`
    );

    // 案件枠のPR表記（イベント単位 → 枠単位の順で解決）
    updatePrBanner(eventPrLabel(event));

    // 着席メンバーのうち、いま話している人だけ点灯（効果音では誰も点灯させない）。
    // presentIds が付いた行では、その時点の人数へ更新する（途中参加・退席）。
    // 空配列（= 旧台本で人数情報が無い）は「全員」として扱う。空配列をそのまま渡すと
    // フィルタで 0 人になり、メンバー欄が消えてしまう。
    // `present` は人数が変わった最初の行にしか入らないため、無い行では直前の人数を
    // 引き継ぐ（毎回 null に戻すと、抜けた人が効果音の行で一瞬だけ復帰して見える）。
    if (event.presentIds && event.presentIds.length) {
      state.presentIds = event.presentIds;
    }
    const presentIds =
      event.presentIds && event.presentIds.length ? event.presentIds : state.presentIds;
    // 字幕に出した名前を覚えておく（チップの表記を字幕に合わせる＝連動させる）
    if (event.type === 'dialogue' && event.speakerId && event.speaker) {
      state.speakerLabels[event.speakerId] = event.speaker;
    }
    renderRoster(
      rosterCast(currentPayload.cast),
      event.type === 'dialogue' ? event.speakerId : null,
      presentIds
    );

    // 効果音イベントは音も鳴らす（素材が定義されている sound 名のみ）
    if (event.type === 'sfx' && event.sound) {
      audio.playSfx(event.sound);
    }

    subtitleCurrent.dataset.hasContent = 'true';
    subtitleCurrent.classList.remove('animate-dialogue-in');
    void subtitleCurrent.offsetWidth; // アニメーションを再生し直すためのリフロー
    subtitleCurrent.classList.add('animate-dialogue-in');

    if (event.type === 'sfx') {
      subtitleCurrent.innerHTML = `
        <p class="font-body text-body-sm text-outline italic text-center py-gutter-sm" data-design-text-token="body-sm">
          * ${escapeHtml(event.text)} *
        </p>
      `;
    } else {
      // 調子・動きの `cue`（例「小声で」）は読み上げない字幕。本文の下に淡く添える。
      const cueTag = event.cue
        ? `<span class="font-body text-label-sm text-outline/80 italic" data-design-text-token="label-sm" data-line-cue="true">（${escapeHtml(event.cue)}）</span>`
        : '';
      subtitleCurrent.innerHTML = `
        <div class="flex flex-col gap-gutter-xs">
          <span class="font-label text-label-md text-primary tracking-wide" data-design-text-token="label-md">${escapeHtml(event.speaker)}</span>
          <p class="font-display text-body-lg text-on-surface text-pretty" data-design-text-token="body-lg">
            ${escapeHtml(event.text)}
          </p>
          ${cueTag}
        </div>
      `;
    }

    // 次に進むときに履歴へ積めるよう、表示した内容を覚えておく（履歴は 13px で描き直す）
    state.lastEvent = {
      type: event.type,
      speaker: event.speaker || '',
      text: event.text || '',
      cue: event.cue || '',
    };
  }

  /**
   * その枠の空気感を1行だけ脚注として流す。
   * `* 隣の席の気配に耳を澄ませています *` の直後に出す想定で、
   * 履歴には積まない（次のセリフでそのまま上書きされる）。
   */
  function renderSceneNote(note) {
    if (!note || !subtitleCurrent) return false;
    subtitleCurrent.dataset.hasContent = 'false';
    subtitleCurrent.classList.remove('animate-dialogue-in');
    void subtitleCurrent.offsetWidth;
    subtitleCurrent.classList.add('animate-dialogue-in');
    subtitleCurrent.innerHTML = `
      <p class="font-body text-body-sm text-outline italic text-center py-gutter-sm" data-design-text-token="body-sm" data-scene-note="true">
        * ${escapeHtml(note)} *
      </p>
    `;
    return true;
  }

  /**
   * 字幕の進行は setTimeout の連鎖ではなく「予定時刻との比較」で行う。
   * これにより枠の切り替えやタブ復帰でタイマーを積み直さずに残り時間を保てる。
   * ミュートは音だけを消すので、tick（と字幕）はそのまま進む。
   */
  function startTicker() {
    if (state.tickId) return;
    state.tickId = setInterval(tick, TICK_INTERVAL_MS);
  }

  function stopTicker() {
    if (state.tickId) {
      clearInterval(state.tickId);
      state.tickId = null;
    }
  }

  /**
   * events[i] の予定時刻（字幕の開始からのミリ秒）を積み上げる。
   * delayMs は「直前のイベントからの相対値」なので、そのまま累積すれば絶対時刻になる。
   */
  function buildBaseMs(events) {
    const baseMs = [];
    let accumulated = 0;
    for (const event of events) {
      accumulated += Math.max(0, Number(event && event.delayMs) || 0);
      baseMs.push(accumulated);
    }
    return baseMs;
  }

  /**
   * 取りこぼしたイベントをどこまで飛ばすかを決める（次に出すイベントの添字を返す）。
   *
   * 背面タブでは setInterval が 1 秒（さらに 5 分経過後は 1 分）に間引かれ、
   * 1 回の tick で再生位置が大きく飛ぶ。以前はその飛んだ分をまとめて捨てていたが、
   * 効果音は「次のセリフの 0.45 秒前」に置かれるため、1 秒強の遅れで
   * **鳴るはずの効果音が丸ごと消えていた**（セリフだけが進む）。
   * 会話の行は飛ばしてよいが、効果音は `SFX_LATE_SKIP_MS` までは遅れても鳴らす。
   *
   * ただし「音声とのズレを合わせ直した」とき（入店直後・休止明け・再入店で
   * 再生位置へ寄せた瞬間）は、間引きではなく飛ばしたことになるため、
   * 遅れた効果音を**鳴らさない**（突然ブツッと鳴り出すのを防ぐ）。
   * `allowLateSfx` は tick の間隔が空いた（＝間引きされた）ときだけ true になる。
   *
   * @param {Array} events イベント列
   * @param {number[]} baseMs 各イベントの予定時刻（字幕開始からのミリ秒）
   * @param {number} index 現在の添字
   * @param {number} posMs 経過ミリ秒
   * @param {boolean} [allowLateSfx] 遅れた効果音を鳴らしてよいか（間引き時のみ true）
   * @returns {number} 次に表示するイベントの添字
   */
  function nextIndexAfterGap(events, baseMs, index, posMs, allowLateSfx = true) {
    let next = index;
    while (next + 1 < events.length) {
      const following = baseMs[next + 1] || 0;
      if (following > posMs - CATCHUP_GRACE_MS) break; // 次のイベントはまだ先 → 今のを出す
      const current = events[next];
      const late = posMs - (baseMs[next] || 0);
      if (current && current.type === 'sfx' && allowLateSfx && late <= SFX_LATE_SKIP_MS) break; // 効果音は鳴らす
      next += 1;
    }
    return next;
  }

  /**
   * 会話トラックの再生位置を「字幕の開始からの経過ミリ秒」で返す。
   * 音声が進んでいない（自動再生ブロック・シーク待ち・読み込み待ち・停止中）ときは null。
   *
   * meta の t は音声ファイル内の絶対秒なので、`currentTime - startOffsetSec` が
   * そのまま events の累積 delayMs と対応する。壁時計だけで進めると、入店演出や
   * シーク待ちのぶんだけ字幕が先行／遅延したまま、そのズレが最後まで残る。
   */
  function audioSchedulePosMs() {
    const el = audio && audio.dialogue;
    const baseSec = state.audioBaseSec;
    if (!el || baseSec === null || baseSec === undefined) return null;
    if (state.suspended) return null;
    if (el.paused || el.seeking || el.readyState < 2) return null;
    const posMs = (el.currentTime - baseSec) * 1000;
    // シーク前（currentTime が 0 のまま）は基準に使わない
    return posMs >= -250 ? posMs : null;
  }

  /**
   * 会話音声が止まったまま進まないときの立て直し。
   *
   * 見るのは `audio.dialogueStallMs()`（会話トラックが最後に `timeupdate` で
   * 進んでからの経過）。進行が戻れば回数と時刻を戻す。立て直しは
   * `AUDIO_STALL_RECOVER_MS` おきに最大 `AUDIO_STALL_MAX_TRIES` 回試し、
   * 効かなければ告知（準備中）へ戻して `/api/current` から取り直す。
   *
   * @param {number} now 現在時刻（ms）
   * @param {number} posMs 字幕の予定位置（ms。音声が止まっていても壁時計で進む）
   */
  function recoverStalledDialogue(now, posMs) {
    const stallMs = typeof audio.dialogueStallMs === 'function' ? audio.dialogueStallMs(now) : 0;
    if (stallMs < AUDIO_STALL_RECOVER_MS) {
      state.audioStallTries = 0;
      state.audioStallRecoverAt = 0;
      return;
    }
    // 立て直しの直後は猶予をもう一度待つ（読み込みに時間がかかる）
    if (state.audioStallRecoverAt && now - state.audioStallRecoverAt < AUDIO_STALL_RECOVER_MS) return;
    state.audioStallRecoverAt = now;
    state.audioStallTries += 1;
    const expected = Math.max(0, Number(state.audioBaseSec || 0) + Math.max(0, posMs) / 1000);
    if (typeof audio.recoverDialogue === 'function') audio.recoverDialogue(expected);
    debugLog(
      '同期',
      `音声が止まったため立て直します（${Math.round(expected)} 秒地点・${state.audioStallTries}/${AUDIO_STALL_MAX_TRIES}）`
    );
    if (state.audioStallTries >= AUDIO_STALL_MAX_TRIES) {
      state.audioStallTries = 0;
      state.audioStallRecoverAt = 0;
      if (typeof audio.onDialogueUnavailable === 'function') audio.onDialogueUnavailable();
    }
  }

  function tick() {
    if (!state.seated || state.suspended) return;
    if (!state.events || !state.events.length) return;

    // GA4: 25% / 50% / 75% の通過を、同じ枠で 1 回ずつ記録する
    const progressPct = analyticsProgressPct();
    const marks = [25, 50, 75];
    let highestMark = 0;
    marks.forEach((mark) => {
      if (progressPct >= mark) highestMark = mark;
    });
    if (highestMark > 0 && !state.analyticsProgressSent[highestMark]) {
      marks.forEach((mark) => {
        if (mark <= highestMark) state.analyticsProgressSent[mark] = true;
      });
      trackEvent('cafe_listen_progress', Object.assign(analyticsSlotParams(currentPayload), {
        progress_pct: highestMark,
        listened_sec: analyticsListenSeconds(),
      }));
    }

    // 直前の tick から間が空いている＝背面タブで setInterval が間引かれた。
    // そのときだけ「遅れた効果音」を鳴らしてよい（音声との合わせ直しで飛ばした分は鳴らさない）
    const now = Date.now();
    const tickGapMs = state.lastTickAt ? now - state.lastTickAt : TICK_INTERVAL_MS;
    state.lastTickAt = now;

    let posMs = state.posMs + (now - state.posMarkAt);

    // 音声が進んでいるなら、その位置を正とする（冒頭の待ち時間で生じたズレもここで吸収）
    const audioPosMs = now < state.holdUntil ? null : audioSchedulePosMs();
    if (audioPosMs !== null && Math.abs(audioPosMs - posMs) > AUDIO_DRIFT_TOLERANCE_MS) {
      debugLog('同期', `音声に合わせ直し（${Math.round(audioPosMs / 1000)} 秒地点）`);
      posMs = audioPosMs;
      state.posMs = audioPosMs;
      state.posMarkAt = now;
    }
    // 音声が止まったまま進んでいないなら立て直す（2026-12-23 の試聴）
    if (now >= state.holdUntil) recoverStalledDialogue(now, posMs);

    // 枠のイベントを使い切った: 同じ会話を繰り返さず、枠が変わるのを静かに待つ
    if (state.currentIndex >= state.events.length) {
      stopTicker();
      scheduleSlotWait();
      if (!state.analyticsSlotCompleted) {
        state.analyticsSlotCompleted = true;
        trackEvent('cafe_listen_complete', Object.assign(analyticsSlotParams(currentPayload), {
          listened_sec: analyticsListenSeconds(),
        }));
      }
      return;
    }

    // 取りこぼしたイベントは飛ばす（復帰時に効果音がまとめて鳴るのを防ぐ）。
    // 効果音は遅れても鳴らす（背面タブで間引かれた tick でも消えない）→ nextIndexAfterGap
    const allowLateSfx = tickGapMs > SFX_THROTTLE_GAP_MS;
    state.currentIndex = nextIndexAfterGap(state.events, state.baseMs, state.currentIndex, posMs, allowLateSfx);

    if (posMs < (state.baseMs[state.currentIndex] || 0)) return;

    renderSubtitleStage(state.events[state.currentIndex]);
    state.currentIndex += 1;
  }

  /**
   * @param {Array} events イベント列（delayMs は直前イベントからの相対値）
   * @param {number} extraFirstDelay 最初のイベントだけ足す待ち時間（sceneNote の表示時間）
   */
  function startSchedule(events, extraFirstDelay) {
    if (!state.seated || !events || !events.length) {
      stopSchedule();
      return;
    }

    state.events = events;
    state.baseMs = buildBaseMs(events);
    state.currentIndex = Math.min(state.currentIndex, events.length - 1);

    // meta の t は音声ファイル内の絶対秒。ここが字幕と音声をつなぐ基準になる
    state.audioBaseSec = dialogueOffsetSec(currentPayload);

    // sceneNote は「最初のセリフが来るまで」を上限に出す（音声より字幕を遅らせない）
    const firstDueMs = Math.max(0, state.baseMs[state.currentIndex] || 0);
    const holdMs = Math.min(Math.max(0, Number(extraFirstDelay) || 0), firstDueMs);

    state.posMs = -holdMs;
    state.posMarkAt = Date.now();
    state.holdUntil = holdMs > 0 ? Date.now() + holdMs : 0;
    state.lastTickAt = 0; // 最初の tick は「間引きなし」として扱う
    state.audioStallTries = 0;
    state.audioStallRecoverAt = 0;
    startTicker();
  }

  function stopSchedule() {
    stopTicker();
    stopSlotFadeOut();
    stopScenarioProgress();
    state.events = [];
    state.baseMs = [];
    state.posMs = 0;
    state.posMarkAt = 0;
    state.holdUntil = 0;
    state.lastTickAt = 0;
    state.audioStallTries = 0;
    state.audioStallRecoverAt = 0;
    state.scheduleSlot = null;
  }

  /**
   * 全音声のミュート／解除。
   *
   * 24/7 のライブ配信では「一時停止」がユーザーの期待とズレる（止めている間も
   * 店内の会話は進み、再開時に話が飛ぶ）。音だけを消して字幕と会話の進行は
   * 続けることで、戻ったときに違和感が出ない。
   *
   * 入店前（着席していない）でも状態だけは変える。入店前画面のトグルと同じく
   * 「先に決めておく」操作を許し、押しても何も起きないボタンにしない
   * （エンジンは着席時に `audio.setMuted()` で反映する）。
   */
  function setMuted(muted) {
    if (state.suspended) return; // 休止中は音そのものが出ない（ボタンも無効）
    const next = Boolean(muted);
    if (state.muted === next) return;
    state.muted = next;
    audio.setMuted(state.muted);
    updateMuteButton();
    savePrefs();
    const source = state.analyticsMuteSource || 'ui';
    state.analyticsMuteSource = '';
    trackEvent('cafe_mute_toggle', { muted: state.muted, source, seated: state.seated });
  }

  /**
   * ミュートボタンの見た目（アイコン・文言・スイッチ）と、消音中の帯を切り替える。
   *
   * 状態は `aria-pressed` に持たせ、色は index.html の <style> が
   * `#btn-mute-stream[aria-pressed="true"]` で固定する。Tailwind CDN のクラス生成順に
   * 左右されないので、押した瞬間に見た目が変わる（以前はクラス名の付け替えだけで、
   * 生成順によっては色が変わらなかった）。消音中は
   *   1. ボタンをブランド色で塗りつぶし、小型スイッチを右へ（押すと音が戻る）
   *   2. 字幕の一番下に「消音中です」の帯を出す（帯自体も押せる）
   *   3. 音量の要約にも「消音中」を出す
   * の 3 か所で示す。
   */
  function updateMuteButton() {
    const muted = Boolean(state.muted);
    if (muteIcon) muteIcon.textContent = muted ? 'volume_off' : 'volume_up';
    if (muteLabel) muteLabel.textContent = muted ? 'ミュート中' : 'ミュート';
    if (btnMuteStream) {
      btnMuteStream.setAttribute('aria-pressed', String(muted));
      btnMuteStream.setAttribute('aria-label', muted ? '音を出す（現在は消音中）' : 'ミュートする（音を消す）');
      // 色分けの手掛かり（CSS は aria-pressed を見る。デバッグ・検証用に属性も残す）
      btnMuteStream.dataset.state = muted ? 'muted' : 'sound';
    }
    updateMuteBanner();
    // 音量パネルを閉じているときの要約にも「消音中」を出す
    updateVolumeSummary();
  }

  /** 消音中の帯は「着席中かつ音が出せる（休止中でない）とき」だけ出す */
  function updateMuteBanner() {
    if (!muteBanner) return;
    const available = Boolean(btnMuteStream) && !btnMuteStream.disabled;
    const show = Boolean(state.muted) && state.seated && available;
    muteBanner.classList.toggle('hidden', !show);
  }

  // =========================================================
  // 8.5 枠の再生開始と、生成待ち（pending）時の自動リトライ
  // =========================================================
  const REFRESH_INTERVAL_MS = 60000;

  // 回の終わり際の待ち方（完全キュー型）
  // 最後のセリフを出し切ったあと 60 秒おきに見に行っていたため、回の変わり目で
  // 最大 1 分の「無言の間」ができていた。いま流している回が終わる時刻
  // （`/api/current` の `slotEndMs`＝その回を始めた時刻＋尺）まではその時刻に
  // 合わせて待ち、越えたら 10 秒おきに取り直す（生成が遅れている回でも始まり
  // 次第すぐ入れる）。尺はシナリオ次第で、30 分に丸めない。
  const SLOT_WAIT_NEAR_MS = 5000; // 残りがこれ未満なら「変わり目に居る」とみなす
  const SLOT_WAIT_RETRY_MS = 10000; // 変わり目を越えたあとの取り直し間隔
  const SLOT_WAIT_MAX_MS = 5 * 60 * 1000; // 1 回の待ちの上限（早く終わった回でも 5 分おき）

  // 枠の終わりのフェードアウト（その回の最後の会話を絞る）。
  // 公開 API は台本の退店音（exit_sequence）を配信せず、台本は最後のセリフのあとに
  // 短い余韻（generate.py の RAW_END_TAIL_SEC = 1.5 秒）だけを残して枠を閉じる。
  // 終わる SLOT_END_FADE_MS 前から会話を絞って「この回はここで終わり」と耳で
  // 分かるようにし（環境音と効果音は絞らず、そのまま次の枠の頭の場面転換へ繋ぐ）、
  // 最後のセリフに被らないよう短くする（以前は末尾が 12〜25 秒空いていたので
  // 5000ms かけていた）。
  const SLOT_END_FADE_MS = 1500;
  // 会話トラックの残り時間とフェードの長さを見比べる余裕（ミリ秒）。
  // 会話は枠内の経過秒へシークして鳴らし始めるため壁時計より遅れて終わる
  // （秒未満の切り捨て・読み込みとシーク待ち・入店演出）。残りが SLOT_END_FADE_MS を
  // これ以上上回っていたら「最後のセリフはまだ先」とみなし、絞り始めを遅らせる。
  const SLOT_END_FADE_SLACK_MS = 250;

  /**
   * いま流している回が終わる時刻（epoch ms・サーバ基準）。
   * `/api/current` の `slotEndMs`（＝実際に始めた時刻＋その回の尺）を優先し、
   * 無ければ次の枠（30 分の頭）を端末時計から出す（サーバ時刻とのズレは
   * `state.serverSkewMs` で補正済み）。
   */
  function nextSlotStartMs() {
    const fromPayload = currentPayload && Number(currentPayload.slotEndMs);
    if (Number.isFinite(fromPayload) && fromPayload > 0) return fromPayload;
    const slotStart =
      window.cafeNoticeTime && currentPayload
        ? window.cafeNoticeTime.slotStartMs(currentPayload.nextSlot)
        : 0;
    if (slotStart > 0) return slotStart;
    const now = nowMs();
    const jst = now + JST_OFFSET_MS;
    const slotMs = 30 * 60 * 1000;
    return Math.floor(jst / slotMs) * slotMs + slotMs - JST_OFFSET_MS;
  }

  /** 回の終わり際に、次の回を取りに行くまでの待ち時間 */
  function slotWaitDelayMs() {
    const boundary = nextSlotStartMs();
    if (!boundary) return REFRESH_INTERVAL_MS;
    const remaining = boundary - nowMs();
    // 変わり目に居る（または越えた）: 短い間隔で「次の回ができたか」を見る
    if (remaining <= SLOT_WAIT_NEAR_MS) return SLOT_WAIT_RETRY_MS;
    // 変わり目ちょうどではなく、少し過ぎてから見る（サーバ側の切り替えを待つ）
    return Math.min(remaining + 1500, SLOT_WAIT_MAX_MS);
  }

  /** 枠の終わりのフェードアウトの予約を取り消す（枠が変わった・席を立った・告知へ移った） */
  function stopSlotFadeOut() {
    if (state.slotFadeId) {
      clearTimeout(state.slotFadeId);
      state.slotFadeId = null;
    }
  }

  /**
   * いま流している回の終わり（`slotEndMs`）に合わせて、最後の音のフェードアウトを予約する。
   *
   * 最後のセリフから枠の終わりまでは短い余韻と環境音だけが残る（台本の退店音は
   * 配信していない）ため、終わる SLOT_END_FADE_MS 前から会話を絞って
   * 「この回はここで終わり」と耳で分かるようにする（環境音・効果音は絞らない）。
   * 尺はシナリオ次第なので、
   * 30 分に丸めず `slotEndMs`（サーバ基準の epoch ms）を使う。端末時計とのズレは
   * `nowMs()` が吸収する。途中入店で残りが短いときは残り時間いっぱいで絞る。
   *
   * **絞り始めは壁時計ではなく会話トラックの残り時間に合わせる**（`dialogueRemainingMs()`）。
   * 会話は枠内の経過秒へシークして鳴らし始めるため、壁時計の枠の終わりより
   * 遅れて終わる。壁時計だけで絞ると、その遅れのぶん最後のセリフの途中から
   * 消えてしまう（2026-12-23 の試聴: 16:54 枠の最後のセリフが
   * 「グレーやネイビーなら、」で切れた）。残りがまだ多いときは残りが
   * SLOT_END_FADE_MS になる時刻へ張り直し、掛ける長さも残りの会話で頭打ちにする。
   * 残りが分からない（読み込み前など）ときは従来どおり壁時計に従う。
   *
   * 予約は枠ごとに 1 本。同じ枠を取り直したときは張り直す（残り時間が減るため）。
   */
  function scheduleSlotFadeOut(payload) {
    stopSlotFadeOut();
    if (!state.seated || state.suspended) return;
    const endMs = payload && Number(payload.slotEndMs);
    if (!Number.isFinite(endMs) || endMs <= 0) return; // 終わる時刻が分からない枠では絞らない
    const remainingMs = endMs - nowMs();
    if (remainingMs <= 0) return; // すでに枠を越えている（次の取り直しを待つ）

    const arm = (delayMs) => {
      state.slotFadeId = setTimeout(() => {
        state.slotFadeId = null;
        if (!state.seated || state.suspended) return;
        // 会話トラックの残り（音源の長さ − 再生位置）。分からないときは null
        const rest = typeof audio.dialogueRemainingMs === 'function' ? audio.dialogueRemainingMs() : null;
        const audioLeftMs = Number.isFinite(rest) ? Math.max(0, rest) : null;

        // 会話がまだ先まで残っている＝壁時計より遅れて鳴っている。絞り始めを
        // 「残りが SLOT_END_FADE_MS になる時点」へ張り直す（鳴り続けていれば
        // 残りも減るので、次はそのまま絞れる）。止まったままなら残りも減らないので
        // 絞らずに終わる（枠の切り替え・退席は stopSlotFadeOut で消える）
        if (audioLeftMs !== null && audioLeftMs > SLOT_END_FADE_MS + SLOT_END_FADE_SLACK_MS) {
          arm(audioLeftMs - SLOT_END_FADE_MS);
          return;
        }

        // 掛ける長さは「残りの会話」と「枠の終わりまでの残り」の短いほう
        // （背面タブで間引かれて遅れて来たときは残りが減っているので短く絞る）
        const leftMs = endMs - nowMs();
        const duration = Math.min(SLOT_END_FADE_MS, audioLeftMs === null ? leftMs : audioLeftMs);
        if (duration <= 0) return;
        if (typeof audio.fadeOutSlotEnd === 'function') audio.fadeOutSlotEnd(duration);
        debugLog('枠', `終わりのフェードアウト（会話を ${Math.round(duration / 100) / 10} 秒かけて絞る）`);
      }, delayMs);
    };

    arm(Math.max(0, remainingMs - SLOT_END_FADE_MS));
  }

  /**
   * 会話音声が実際に鳴らせるかを確かめる（`status: 'live'` でも音声が無い枠がある）。
   *
   * 生成や R2 への反映が終わる前に `live` を返すことがあり、そのまま始めると
   * **音声が無いまま字幕だけが進む**（入店の演出＝ドアの音だけ鳴る）。
   * 読めなかったときは告知（準備中）へ戻し、`retryAfterSec` 後に取り直す。
   *
   * 字幕は止めずに始める（音声が普通に読める枠で字幕を遅らせないため）。
   * 読めないと分かった時点で告知に切り替わる。
   */
  function confirmDialogueAudio(payload) {
    if (!payload || !payload.audioUrl) return; // 生成音声なし（フォールバック）は字幕だけ
    if (typeof audio.probeDialogue !== 'function') return; // 旧エンジン

    const token = (state.dialogueProbe += 1);
    // `probeDialogue` は「読めないと確定したときだけ false」。undefined（旧エンジン・
    // テストのスタブ）は失敗扱いにしない。
    Promise.resolve(audio.probeDialogue(DIALOGUE_PROBE_TIMEOUT_MS)).then((ok) => {
      if (token !== state.dialogueProbe) return; // 別の枠を始めていた
      if (!state.seated || ok !== false) return;
      if (state.suspended) return; // すでに告知を出している
      trackEvent('cafe_audio_unavailable', Object.assign(analyticsSlotParams(payload), {
        reason: 'probe_failed',
      }));
      suspendForNotice(payload);
    });
  }

  function startStream(payload) {
    // 取得失敗のフォールバック（モック）で、いま流している本番の枠を上書きしない。
    // 一瞬の通信断で字幕と効果音がモックへ切り替わり、音声と食い違う（入店前・
    // すでにモックのときは従来どおり通す）。
    if (payload && payload.status === 'mock' && currentPayload && currentPayload.status !== 'mock') {
      return;
    }
    // 枠の巻き戻り（境界で古い枠の応答が後から届いた）は無視する。古い枠を掴み直すと
    // 終わり際の会話をもう一度出し直して「ループ」に見える（slot は `YYYY-MM-DDTHH:00`
    // の固定長なので、文字列比較がそのまま時刻順になる）。
    if (state.scheduleSlot && payload.slot && payload.slot < state.scheduleSlot) return;
    // 枠が切り替わったか（入店直後は null なので false）。
    const switchedSlot = isSlotSwitch(state.scheduleSlot, payload.slot);
    if (switchedSlot) trackSlotEnd('switch');

    debugLog(
      '配信',
      `slot=${payload.slot || '-'} offset=${dialogueOffsetSec(payload)}s lines=${payload.events ? payload.events.length : 0}` +
        (debug && debug.subtitles === false ? ' 字幕=なし' : '')
    );

    // 枠が変わったら、覚えていた属性名を持ち越さない（別の枠の名前がチップに残り、
    // 「シナリオと表記が連動していない」ように見える）。字幕と同じ名前は
    // 次のセリフで覚え直すので、消しても点灯・表記は崩れない。
    if (payload.slot !== state.scheduleSlot) state.speakerLabels = {};

    currentPayload = payload;
    renderEntranceNotice(payload);

    // 停止中（suspended）から音声が用意できた: 入店演出から静かに戻す
    // （silence() で止めているため、そのままでは再生が始まらない）
    if (state.suspended && isPlayable(payload)) {
      resumeAfterNotice(payload);
      return;
    }

    // メンテナンス・休止中は音を出さず（環境音も止める）、店内アナウンスだけを見せる
    if (!isPlayable(payload)) {
      stopSlotFadeOut();
      audio.silence();
      showStreamNotice(payload);
      scheduleStreamRefresh(payload.retryAfterSec * 1000);
      return;
    }

    // 同じ枠をもう一度受け取った（枠の境目で `/api/current` の取得が前後した、
    // 待機中の取り直しが重なった等）。字幕を先頭から出し直すと「終わり際に字幕が
    // ループする」ように見えるため、進行中の字幕はそのままにして音声だけ合わせ直す。
    if (state.scheduleSlot && payload.slot === state.scheduleSlot && state.events.length) {
      audio.setDialogueSource(payload.audioUrl, dialogueOffsetSec(payload));
      audio.resumeTracks(600);
      if (state.currentIndex < state.events.length) startTicker();
      confirmDialogueAudio(payload);
      // 同じ枠でも尺の境界が更新されていれば進み具合を合わせ直す
      startScenarioProgress();
      // 同じ枠を取り直した: 終わりのフェードアウトは残り時間に合わせて張り直す
      // （すでにフェードアウト済みなら残りが 0 以下なので、何も起きない）
      scheduleSlotFadeOut(payload);
      return;
    }

    state.currentIndex = 0;
    state.suspended = false;
    clearHistory();
    stopNoticeCountdown();
    if (subtitleCurrent) subtitleCurrent.dataset.hasContent = 'false';
    setMuteEnabled(true);
    updateMuteButton();

    // 疑似ライブ同期: 枠内の経過秒へシークして途中から再生する
    audio.setAmbienceSource(payload.ambienceUrl || null);
    audio.setDialogueSource(payload.audioUrl, dialogueOffsetSec(payload));
    updatePrBanner(payload.prLabel || null);
    renderRoster(rosterCast(payload.cast), null, resetPresentIds(payload));

    if (!payload.events || !payload.events.length) {
      showPending();
      scheduleStreamRefresh();
      return;
    }

    stopStreamRefresh();
    // 入店・枠切替時は「脚注 → その枠の空気感（sceneNote）→ 会話」の順に見せる
    const holdMs = renderSceneNote(payload.sceneNote) ? SCENE_NOTE_HOLD_MS : 0;
    state.scheduleSlot = payload.slot || null;
    // 新しい枠では画面オフ中の見張りの待ちを解除する（すぐ次の変わり目を拾えるように）
    state.bgSlotNextAt = 0;
    trackListenStart(payload);
    // 場面転換の音（ドアの開閉・ベル）は台本（meta.se）に依存させず、システムが枠の切り替わりで必ず鳴らす。
    // 枠の終わりにドアを閉める音を置くと「閉まる → 環境音だけ → ベル単体」と分断されるため、
    // 新しい枠の頭で「開く → ベル → 閉まる」をひと続きで、控えめな音量（TRANSITION_GAIN）で鳴らす。
    // 自然な切り替えは前の枠の終わり +1.5 秒後に取得するため、台本の 0.5 秒のベルは
    // 「過ぎたイベント」として落ちてしまう（＝台本のベルには頼れない）。
    // 入店直後（switchedSlot=false）は playEntrance() が同じ並びを通常音量で鳴らすので重ねない。
    if (switchedSlot) {
      audio.playSlotTransition();
      debugLog('場面転換', 'ドア開閉・ベル（システム）');
    }
    startSchedule(payload.events, holdMs);
    // この回の進み具合を描き直す（会話が尽きたあと・次の枠待ちでも進むようにする）
    startScenarioProgress();
    // 枠が変わると音声 URL が差し替わり、<audio> は止まった状態になる。
    // 字幕の進行に合わせて、いまの位置から鳴らし直す。
    audio.resumeTracks(600);
    // 音声が本当に置かれているかを確かめる（無ければ告知へ戻す）
    confirmDialogueAudio(payload);
    // 枠の終わりに最後の会話をフェードアウトさせる（環境音・効果音はそのまま）
    scheduleSlotFadeOut(payload);
  }

  function stopStreamRefresh() {
    if (state.refreshId) {
      clearTimeout(state.refreshId);
      state.refreshId = null;
    }
  }

  /** 生成待ち・休止中に /api/current を取り直す（delayMs 省略時は 60 秒後） */
  function scheduleStreamRefresh(delayMs) {
    stopStreamRefresh();
    const wait = Number(delayMs) > 0 ? Number(delayMs) : REFRESH_INTERVAL_MS;
    state.refreshId = setTimeout(async () => {
      state.refreshId = null;
      if (!state.seated) return;
      const payload = await fetchCurrentStream();
      if (!state.seated) return;
      if (isPlayable(payload) && !payload.events.length) scheduleStreamRefresh(wait);
      else startStream(payload);
    }, wait);
  }

  /**
   * 枠のイベントを使い切ったあと、枠が変わる（または休止になる）まで静かに待つ。
   * 最後の字幕と環境音はそのまま残す。
   *
   * 待ち時間は「次の枠（毎時 00 分）まで」に合わせる（`slotWaitDelayMs`）。
   * 以前は常に 60 秒おきだったため、枠の変わり目で最大 1 分の無言の間ができていた。
   */
  function scheduleSlotWait(delayMs) {
    stopStreamRefresh();
    const wait = Number(delayMs) > 0 ? Number(delayMs) : slotWaitDelayMs();
    state.refreshId = setTimeout(async () => {
      state.refreshId = null;
      if (!state.seated) return;
      const payload = await fetchCurrentStream();
      if (!state.seated) return;

      if (!isPlayable(payload)) {
        suspendForNotice(payload);
        return;
      }
      if (!payload.slot || payload.slot === currentPayload.slot) {
        // まだ次の枠が無い（生成待ち）: 変わり目を越えていれば 10 秒後、まだなら枠頭に合わせる
        scheduleSlotWait();
        return;
      }
      startStream(payload);
    }, wait);
  }

  // =========================================================
  // 8.5b 画面オフ（スマホのロック中）でも枠の切り替わりに追いつく
  // ---------------------------------------------------------
  // 画面が消えている間は `setTimeout` / `setInterval` が凍結され（iOS は実行ごと
  // 止まる）、枠の変わり目に次の枠を取りに行けない。会話が終わったところで音が
  // 止まり、「シーンの変わり目で再生が切れる」ように聞こえる。
  //
  // 一方、**鳴っている音源のメディアイベント（`ended` / `timeupdate`）は届く**ので、
  // それを心拍にして `/api/current` を取り直し、次の枠へ繋ぐ（`audio.onDialogueEnded`
  // / `audio.onMediaTick`）。音量パネルの「画面オフでも続ける」がオフのときは
  // 次の枠へ進まず、画面を戻したときに `recheckNow` で追いつく。
  // =========================================================
  const BG_CHECK_GRACE_MS = 2000; // 枠の変わり目からこれだけ過ぎてから取りに行く
  const BG_RETRY_MS = 8000; // 次の枠がまだ無い（生成待ち）ときの間隔

  /**
   * いま流している回を越えているはずのとき、次の枠を取りに行く。
   *
   * 画面オフでは `scheduleSlotWait` のタイマーが凍結されるため、その代わりに
   * メディアの心拍（`onDialogueEnded` / `onMediaTick`）から呼ぶ。
   * 枠が変わっていれば `startStream`（字幕・音声の差し替えと場面転換の音）へ繋ぎ、
   * 同じ枠のまま（生成待ち）なら何もしない（次の心拍でまた確かめる）。
   *
   * @param reason 起点（'dialogue_ended' | 'media_tick'）。デバッグ表示用
   */
  async function advanceSlotToCurrent(reason) {
    if (state.slotAdvanceBusy) return;
    if (!state.seated || state.suspended) return;
    state.slotAdvanceBusy = true;
    try {
      const payload = await fetchCurrentStream();
      if (!state.seated || state.suspended) return;
      // 取得できなかった（フォールバック）: 本番の状態を上書きせず、次の心拍で再挑戦
      if (!payload || payload.status === 'mock') return;
      const previousSlot = currentPayload ? currentPayload.slot : null;
      if (!payload.slot || payload.slot === previousSlot) return;
      if (!isPlayable(payload)) {
        // 枠は変わったが音声がまだ無い・停止した: 告知へ戻す（通常の経路と同じ）
        suspendForNotice(payload);
        return;
      }
      const wasHidden = document.hidden;
      startStream(payload);
      if (wasHidden) {
        state.bgSlotSwitches += 1;
        debugLog('枠', `画面オフのまま次の枠へ（${reason}）: ${payload.slot}`);
      }
    } catch (err) {
      debugLog('枠', `次の枠の取得に失敗（${err && err.message ? err.message : err}）`);
    } finally {
      state.slotAdvanceBusy = false;
    }
  }

  /**
   * 画面が隠れている間（スマホのロック中・背面タブ）の枠の見張り。
   *
   * メディアの心拍から呼ばれ、枠の変わり目を越えていたら次の枠を取りに行く。
   * オフ（`state.backgroundPlay === false`）のときは何もしない＝ロック中は
   * 枠の変わり目で止まり、画面を戻したときに `recheckNow` で追いつく。
   */
  function backgroundSlotTick() {
    if (!state.backgroundPlay) return;
    if (!state.seated || state.suspended) return;
    if (!document.hidden) return; // 見えている間はタイマー側（scheduleSlotWait）が追う
    if (!state.scheduleSlot) return; // まだ枠を始めていない
    if (state.slotAdvanceBusy) return;
    const at = nowMs();
    if (at < state.bgSlotNextAt) return;
    const boundary = nextSlotStartMs();
    if (!boundary || at < boundary + BG_CHECK_GRACE_MS) return;
    // 生成待ちの間は心拍ごとに叩かない（通信を増やさない）
    state.bgSlotNextAt = at + BG_RETRY_MS;
    void advanceSlotToCurrent('media_tick');
  }

  // =========================================================
  // 8.6 再生中の見直し（メンテナンス・休止・枠切り替えの検知）
  //     /api/current を一定間隔で引き直し、状態が変わっていれば追従する。
  //     変化が無ければ何もしない（字幕の進行を乱さない）。
  // =========================================================
  function startRecheck() {
    stopRecheck();
    state.recheckId = setInterval(() => {
      void recheckNow();
    }, RECHECK_INTERVAL_MS);
  }

  function stopRecheck() {
    if (state.recheckId) {
      clearInterval(state.recheckId);
      state.recheckId = null;
    }
  }

  /**
   * 停止中のアナウンス内容を比較するためのキー（次の枠・告知の 2 行目も含める）。
   *
   * 告知の 2 行目（`resumePlan`）を含めるのは、**時刻が過ぎただけでも文言が
   * 変わる**ため。「9時00分までに開店します」の時刻を過ぎると
   * 「まもなく開店します（この画面は自動で更新されます）」へ切り替わり、
   * 描き直しのきっかけになる（API の応答が変わらなくても更新する）。
   */
  function noticeKey(payload) {
    if (!payload) return '';
    const plan = noticeTime ? noticeTime.resumePlan(payload, nowMs()) : null;
    const planKey = plan ? `${plan.label}|${plan.note}|${plan.atIsUpperBound ? 1 : 0}` : '';
    return `${payload.status || ''}|${payload.message || ''}|${payload.resumeLabel || ''}|${payload.nextSlot || ''}|${payload.maintenanceUntil || ''}|${planKey}`;
  }

  // =========================================================
  // 8.7 入店前画面の見直し（停止中の告知と再開予定を最新にする）
  //     着席前は音を出さない。ふだんは 5 分に 1 回でよいが、停止中は
  //     「開店したらすぐ入れる」ように NOTICE_POLL_MS（15 秒）で見る。
  // =========================================================

  /** 入店前画面の見直し 1 回分（`startEntranceWatch` が用意する） */
  let entranceTick = null;

  function startEntranceWatch() {
    stopEntranceWatch();

    const noticeShowing = () =>
      Boolean(currentPayload) && NOTICE_STATUSES.includes(currentPayload.status);

    const schedule = () => {
      state.entranceWatchId = setTimeout(tick, noticeShowing() ? NOTICE_POLL_MS : RECHECK_INTERVAL_MS);
    };

    const tick = async () => {
      state.entranceWatchId = null;
      if (state.seated) return;
      const payload = await fetchCurrentStream();
      if (state.seated) return;
      // 取得失敗（フォールバック）で本番の状態を上書きしない
      if (payload.status === 'mock' && currentPayload && currentPayload.status !== 'mock') {
        schedule();
        return;
      }
      if (entranceNoticeKey(payload) !== entranceNoticeKey(currentPayload)) {
        currentPayload = payload;
        // 停止が明けたら告知を消し、待っていた人には「開店しました」を出す
        renderEntranceNotice(payload);
      }
      schedule();
    };

    entranceTick = tick;
    schedule();
  }

  /**
   * 入店前画面の告知を「いますぐ」取り直す（待ちタイマーは張り直す）。
   *
   * これがあるので、告知の時刻を過ぎたあとにリロードは要らない。
   * 呼ぶのは次の 3 か所。
   *   1. 告知に書いた時刻になったとき（`scheduleNoticeRecheck`）
   *   2. タブに戻ってきたとき（背面タブではタイマーが間引かれる）
   *   3. 「席に着く」を押したとき（いまの状態で断る／通す）
   *
   * 連打やタイマーの重なりで 2 本走ると、見直しの鎖（`setTimeout`）が
   * 二重に張られてポーリングが増える。実行中は同じ Promise を返して 1 本に保つ。
   */
  let entranceRefresh = null;

  async function refreshEntranceNoticeNow() {
    if (state.seated || typeof entranceTick !== 'function') return;
    if (entranceRefresh) return entranceRefresh;
    stopEntranceWatch();
    entranceRefresh = (async () => {
      try {
        await entranceTick();
        // 見直しの結果、開店していたら「再開したら自動で入店する」を待っている人を
        // そのまま席へ通す（状態が変わらず描き直しが走らない場合＝背面タブで
        // 開店していた場合も、ここで拾い直す）
        if (!state.seated) autoSeatIfOpen(currentPayload);
      } catch (err) {
        // 見直しの失敗で入店の操作を止めない（告知は次のポーリングで直る）
        console.warn('[kiki-mimi] 告知の見直しに失敗しました:', err && err.message ? err.message : err);
        // tick が途中で落ちると見直しの鎖が切れるので、張り直しておく
        if (!state.seated) startEntranceWatch();
      } finally {
        entranceRefresh = null;
      }
    })();
    return entranceRefresh;
  }

  /** 入店前画面の告知を描き直すかの判定キー（枠・告知の 2 行目を含む） */
  function entranceNoticeKey(payload) {
    if (!payload) return '';
    return `${payload.slot || ''}|${noticeKey(payload)}`;
  }

  function stopEntranceWatch() {
    if (state.entranceWatchId) {
      clearTimeout(state.entranceWatchId);
      state.entranceWatchId = null;
    }
  }

  async function recheckNow() {
    if (!state.seated) return;
    const previous = currentPayload;
    const payload = await fetchCurrentStream();
    if (!state.seated) return;

    // 告知中（メンテナンス・休止・音声待ち）で音を出せる状態になった。
    // 同じ枠・同じ status でも「音声が置かれたか」は /api/current では分からないため、
    // 実際の読み込みを確かめる resumeAfterNotice に任せる（読めなければ告知のまま）。
    // 取得失敗（mock）で本番の状態を上書きしない。
    if (state.suspended && isPlayable(payload) && payload.status !== 'mock') {
      resumeAfterNotice(payload);
      return;
    }

    const sameSlot = Boolean(previous.slot) && payload.slot === previous.slot;
    if (sameSlot && payload.status === previous.status) {
      // 停止中は再開予定が進む（19:00 → 20:00 など）ことがあるので、
      // 文言が変わったときだけ描き直す（字幕の進行は乱さない）
      if (!isPlayable(payload) && noticeKey(payload) !== noticeKey(previous)) {
        currentPayload = payload;
        renderEntranceNotice(payload);
        showStreamNotice(payload);
      }
      return;
    }

    // メンテナンス開始・休止枠へ切り替わった
    if (!isPlayable(payload)) {
      suspendForNotice(payload);
      return;
    }

    // （告知からの復帰は上の `state.suspended` の分岐で処理済み）

    // 枠が切り替わった（または配信が始まった）
    if (payload.events && payload.events.length) startStream(payload);
    else {
      showPending();
      scheduleStreamRefresh();
    }
  }

  /**
   * 配信を止めて、入店前画面へ戻す（停止中は店内に残さない）。
   *
   * 2026-12: 停止しても席を保ったまま無音にしていたが、「音も字幕も止まったまま
   * 店内に居る」状態になり、来店者は何が起きたのか分からなかった。停止した時点で
   * 席を立ってもらい（締め出し）、入店前画面で再開予定を出し、入ろうとしたら
   * アラートで断る（`takeSeat` / `showEntranceAlert`）。
   */
  function suspendForNotice(payload) {
    currentPayload = payload;
    state.analyticsLeaveReason = 'notice';

    if (state.seated) {
      returnToEntrance();
      debugLog('告知', `${payload && payload.status}｜席を立たされました（入店前画面へ）`);
      renderEntranceNotice(payload);
      showEntranceAlert(payload, 'interrupted');
      startEntranceWatch();
      return;
    }

    // すでに入店前画面: 告知だけ更新する（アラートは入ろうとしたときに出す）
    renderEntranceNotice(payload);
    startEntranceWatch();
  }

  /**
   * 停止が明けたら、入店の演出から戻す（席に着いたまま用の古い経路）。
   *
   * いまは停止時に席を立ってもらうため、`resumeAfterNotice` は
   * `startStream` から `state.suspended` のときだけ呼ばれる。
   * 音声がまだ置かれていない枠（API は live を返すが mp3 が 404）で入店演出だけを
   * 鳴らすと「ドアの音だけして会話が無い」状態になるため、**音声の読み込みを確かめて
   * から**演出を始める。読めないときは告知のまま次の確認を待つ（演出は鳴らさない）。
   */
  function resumeAfterNotice(payload) {
    currentPayload = payload;
    stopStreamRefresh();
    audio.setDialogueSource(payload.audioUrl, dialogueOffsetSec(payload));

    const token = (state.dialogueProbe += 1);
    // 生成音声が無い（フォールバックのモック）ときは確かめるものが無い。
    // `probeDialogue` は「読めないと確定したときだけ false」（undefined は成功扱い）。
    const probe = payload.audioUrl && typeof audio.probeDialogue === 'function'
      ? Promise.resolve(audio.probeDialogue(DIALOGUE_PROBE_TIMEOUT_MS))
      : Promise.resolve(true);

    void probe.then((ok) => {
      if (token !== state.dialogueProbe) return; // 別の枠を始めていた
      if (!state.seated) return;

      if (ok === false) {
        // 音声が無い: 演出を鳴らさず、告知のまま次の確認を待つ
        trackEvent('cafe_audio_unavailable', Object.assign(analyticsSlotParams(payload), {
          reason: 'probe_failed',
        }));
        setMediaPlaybackState('paused');
        showStreamNotice(payload);
        scheduleStreamRefresh((payload.retryAfterSec || 60) * 1000);
        return;
      }

      state.suspended = false;
      setMediaPlaybackState('playing');
      audio.setAmbienceSource(payload.ambienceUrl || null);
      const entranceDone = audio.playEntrance();
      entranceDone.then(() => {
        if (!state.seated || state.suspended) return;
        startStream(currentPayload);
      });
    });
  }

  // =========================================================
  // 8.5 この回の進み具合（ヘッダーの下線）
  //     スクロールも操作も要らず「この回（シナリオ）のどこまで来たか・
  //     終わりまであとどれくらいか」が分かるように、ヘッダーの下線を
  //     そのままプログレスバーにする。描くのは #state-seated の CSS 変数
  //     `--scenario-progress`（0〜1）と role=progressbar の aria 属性だけで、
  //     要素は作り直さない。
  // =========================================================

  /**
   * いま流している回の進み具合（0〜1）と残り時間を返す。読めなければ null。
   *
   * 基準は `/api/current` の slotStartMs / slotEndMs（枠の頭ではなく
   * 「その回を実際に流し始めた時刻」と「その回の尺のぶん先」）。端末の時計が
   * ずれていても進み具合がずれないよう、サーバ時刻に合わせた nowMs() で測る。
   * 古い応答で境界が無いときは durationSec と elapsedSec から組み立てる。
   */
  function scenarioProgressInfo(payload) {
    const target = payload || currentPayload || {};
    let startMs = Number(target.slotStartMs);
    let endMs = Number(target.slotEndMs);
    if (!(startMs > 0 && endMs > startMs)) {
      const durationSec = Number(target.durationSec);
      const elapsedSec = Number(target.elapsedSec);
      if (!(durationSec > 0) || !(elapsedSec >= 0)) return null;
      startMs = nowMs() - elapsedSec * 1000;
      endMs = startMs + durationSec * 1000;
    }
    const now = nowMs();
    return {
      ratio: clamp((now - startMs) / (endMs - startMs), 0, 1),
      remainingMs: Math.max(0, endMs - now),
    };
  }

  /** 残り時間の読み上げ用ラベル（例: 残り約12分） */
  function scenarioRemainingLabel(remainingMs) {
    if (!(remainingMs > 0)) return 'まもなく終わり';
    return `残り約${Math.max(1, Math.ceil(remainingMs / 60000))}分`;
  }

  /** 進み具合の表示を 0 に戻す（未着席・告知中・席を立ったとき） */
  function resetScenarioProgress() {
    if (elSeated && elSeated.style && typeof elSeated.style.setProperty === 'function') {
      elSeated.style.setProperty('--scenario-progress', '0');
    }
    if (!scenarioProgress) return;
    scenarioProgress.setAttribute('aria-valuenow', '0');
    scenarioProgress.setAttribute('aria-valuetext', '');
    scenarioProgress.removeAttribute('title');
    scenarioProgress.dataset.active = 'false';
  }

  /**
   * 進み具合を描く。ヘッダーの下線（#scenario-progress-fill）は #state-seated から
   * 継承した `--scenario-progress` を読むだけなので、書き換えるのは CSS 変数 1 つと
   * aria 属性だけ。
   */
  function paintScenarioProgress() {
    const seated = Boolean(state.seated) && !state.suspended;
    const info = seated ? scenarioProgressInfo(currentPayload) : null;
    if (!info) {
      resetScenarioProgress();
      return;
    }
    if (elSeated && elSeated.style && typeof elSeated.style.setProperty === 'function') {
      elSeated.style.setProperty('--scenario-progress', info.ratio.toFixed(4));
    }
    if (!scenarioProgress) return;
    const percent = Math.round(info.ratio * 100);
    const label = scenarioRemainingLabel(info.remainingMs);
    scenarioProgress.setAttribute('aria-valuenow', String(percent));
    scenarioProgress.setAttribute('aria-valuetext', label);
    scenarioProgress.setAttribute('title', `この回の進行 ${percent}%・${label}`);
    scenarioProgress.dataset.active = 'true';
  }

  /** 毎秒の描き直しを始める（同じ枠を取り直したときは張り直すだけでよい） */
  function startScenarioProgress() {
    stopScenarioProgressTimer();
    paintScenarioProgress();
    state.progressTimerId = setInterval(paintScenarioProgress, PROGRESS_PAINT_INTERVAL_MS);
  }

  function stopScenarioProgressTimer() {
    if (state.progressTimerId === null) return;
    clearInterval(state.progressTimerId);
    state.progressTimerId = null;
  }

  /** 進み具合の表示を片付ける（stopSchedule から呼ぶ＝席を立つ・告知・準備中） */
  function stopScenarioProgress() {
    stopScenarioProgressTimer();
    resetScenarioProgress();
  }

  // =========================================================
  // 9. 状態遷移（入店前 <-> 着席中）
  // =========================================================
  async function takeSeat() {
    if (state.seated) return;

    // iOS 対策: タップと同時に全音源をアンロックする。
    // 下で /api/current を取り直す（await を挟む）ので、その前に呼んでおく
    // （ジェスチャのタスクを外れると自動再生の制限に引っかかる）。
    audio.unlock();

    // 告知中でも「いま」の状態を取り直してから断る。告知に書いた時刻を過ぎた
    // あとにリロードしないと入れない、という状態を作らないため（背面タブでは
    // 15 秒ごとの見直しが間引かれ、告知も `currentPayload` も古いまま残る）。
    if (currentPayload && NOTICE_STATUSES.includes(currentPayload.status)) {
      await refreshEntranceNoticeNow();
      if (state.seated) return;
    }

    // 停止中（停止・休止・準備中）は席に着かせない。
    // アラートで「入れない理由」と再開予定を伝える（音も字幕も無い席に通さない）。
    if (currentPayload && NOTICE_STATUSES.includes(currentPayload.status)) {
      showEntranceAlert(currentPayload, 'closed');
      trackEvent('cafe_seat_blocked', Object.assign(analyticsSlotParams(currentPayload), {
        status: currentPayload.status,
      }));
      state.analyticsEntryMethod = 'button';
      state.presentIds = null;
      renderRoster([], null);
      return;
    }

    hideEntranceAlert();

    debugLog('入店', `status=${currentPayload && currentPayload.status} offset=${dialogueOffsetSec(currentPayload)}s`);

    const entryMethod = state.analyticsEntryMethod || 'button';
    state.analyticsEntryMethod = 'button';
    state.analyticsLeaveReason = '';
    state.analyticsSeatedAt = Date.now();
    state.analyticsSlot = null;
    state.analyticsSlotStartMs = 0;
    state.analyticsSlotEndMs = 0;
    state.analyticsSlotCompleted = false;
    state.analyticsProgressSent = {};
    state.analyticsNoticeKey = '';
    trackEvent('cafe_seat_enter', Object.assign(analyticsSlotParams(currentPayload), {
      entry_method: entryMethod,
      status: currentPayload && currentPayload.status ? currentPayload.status : '',
      offset_sec: Math.round(dialogueOffsetSec(currentPayload)),
      is_standalone: analyticsStandalone(),
    }));

    const playable = isPlayable(currentPayload);

    state.seated = true;
    state.currentIndex = 0;
    clearHistory();
    state.suspended = false;
    setMuteEnabled(true);
    stopEntranceWatch();
    startRecheck();
    // OS の再生パネルに「再生中」を出す（PC のメディアキーをこのタブへ向ける）
    setMediaPlaybackState('playing');

    // UI は先に着席画面へ切り替える。
    // 停止中は最初から「* ただいま店内の準備をしております *」と次に開く時刻を出し、
    // 「* 隣の席の気配に耳を澄ませています *」は挟まない（順序の逆転を防ぐ）。
    if (subtitleCurrent) {
      if (playable) {
        subtitleCurrent.dataset.hasContent = 'false';
        subtitleCurrent.innerHTML = IDLE_SUBTITLE;
        stopNoticeCountdown();
      } else {
        renderNotice(subtitleCurrent, currentPayload, 'stage');
      }
    }
    if (prBanner) prBanner.classList.add('hidden');
    if (elEntrance) elEntrance.classList.add('hidden');
    if (elSeated) elSeated.classList.remove('hidden');
    // 席に着いたら「再開したら自動で入店する」の行は用済み（入店前画面に戻ると再評価される）
    updateAutoSeatRow(false);

    updateMuteButton();
    renderRoster(
      playable ? rosterCast(currentPayload.cast) : [],
      null,
      playable ? resetPresentIds(currentPayload) : resetPresentIds(null)
    );

    // 現在のトグル・音量をエンジンへ反映
    audio.setVoiceEnabled(state.voiceEnabled);
    audio.setAmbienceEnabled(state.ambienceEnabled);
    audio.setVoiceVolume(state.voiceVolume);
    audio.setAmbienceVolume(state.ambienceVolume);
    audio.setMuted(state.muted);

    // 停止中（メンテナンス・休止）は入店演出も環境音も鳴らさない
    if (!playable) {
      stopSlotFadeOut();
      audio.silence();
      showStreamNotice(currentPayload);
      scheduleStreamRefresh((currentPayload.retryAfterSec || 60) * 1000);
      return;
    }

    // 収録用の目標時間（`?debug=1&dur=15`）。着席から数え、達したら退店するか選べる
    startDebugEndTimer();

    // 会話トラック（生成音声）を先に差し込むと 2.8 秒でそのままフェードインできる
    const primed = currentPayload;
    audio.setAmbienceSource(primed.ambienceUrl || null);
    audio.setDialogueSource(primed.audioUrl, dialogueOffsetSec(primed));

    // 途中入店では、開店待ち画面にいた時間のぶん枠が進んでいる。
    // 古い startOffsetSec のまま字幕を始めると、音声だけ前の位置のまま残るので、
    // 入店演出（2.8 秒）の裏で /api/current を取り直してから始める。
    const refreshed = refreshPayloadDuringEntrance();

    // 0.0s ドアが開く → 0.4s ベル → 0.6s 環境音 → 1.8s ドアが閉まる → 2.8s 会話
    const entranceDone = audio.playEntrance();

    // 入店演出の尺に合わせて字幕（疑似ライブ）を開始する
    Promise.all([entranceDone, refreshed]).then(([, fresh]) => {
      if (!state.seated) return;
      // 取り直した結果が停止中（メンテナンス・休止）なら、音を出さずに告知へ切り替える
      if (fresh && !isPlayable(fresh)) {
        suspendForNotice(fresh);
        return;
      }
      startStream(fresh && isPlayable(fresh) ? fresh : primed);
    });
  }

  /**
   * 入店演出の裏で最新の枠情報を取り直す（演出を待たせない）。
   * 失敗・応答なしは null（呼び出し側は入店前に持っていた枠情報を使う）。
   */
  function refreshPayloadDuringEntrance() {
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), ENTRANCE_REFRESH_TIMEOUT_MS));
    return Promise.race([fetchCurrentStream().catch(() => null), timeout]);
  }

  /**
   * 席を立って入店前画面へ戻す（音・字幕・メンバー欄・タイマーを片付ける）。
   * 告知とアラートは呼び出し側で出す（手動の退席は告知なし、停止時は再開予定つき）。
   */
  function returnToEntrance() {
    const leaveReason = state.analyticsLeaveReason || 'user';
    state.analyticsLeaveReason = '';
    const listenedSec = analyticsListenSeconds();
    const completed = Boolean(state.analyticsSlotCompleted);
    const progressPct = analyticsProgressPct();
    if (state.seated) {
      trackSlotEnd(leaveReason);
      if (leaveReason === 'autoplay_blocked') {
        trackEvent('cafe_autoplay_blocked', Object.assign(analyticsSlotParams(currentPayload), {
          offset_sec: Math.round(dialogueOffsetSec(currentPayload)),
        }));
      }
      trackEvent('cafe_leave_seat', Object.assign(analyticsSlotParams(currentPayload), {
        reason: leaveReason,
        listened_sec: listenedSec,
        progress_pct: progressPct,
        completed,
      }));
    }
    state.analyticsSeatedAt = 0;
    state.seated = false;
    state.suspended = false;
    stopSchedule();
    // 収録用の目標時間は退席で止める（次の着席で張り直す）
    stopDebugEndTimer();
    stopStreamRefresh();
    stopRecheck();
    stopNoticeCountdown();
    setMuteEnabled(false);
    audio.leave(); // 環境音・会話をフェードアウトして停止
    // OS の再生パネルから外す（再生キーで戻ってこられるよう、状態は none にする）
    setMediaPlaybackState('none');

    state.currentIndex = 0;
    clearHistory();
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = IDLE_SUBTITLE;
    }
    state.presentIds = null;
    renderRoster([], null);
    updateMuteButton();
    if (prBanner) prBanner.classList.add('hidden');
    if (elSeated) elSeated.classList.add('hidden');
    if (elEntrance) elEntrance.classList.remove('hidden');
    // 収録モード（`space=1`）: 戻ったらまたスペースキーで入店できる
    // （案内も出し直す。一定時間でまた消える）
    resetDebugSeatHint();
  }

  function leaveSeat() {
    // 「再開したら自動で入店する」は待っている間だけの約束。自分で席を立ったら解除する
    // （開店済みのまま解除しないと、立った直後に自動で入り直してしまう）
    state.autoSeat = false;
    returnToEntrance();
    syncAllControls(); // トグルの見た目（オフ）を入店前画面に戻す
    debugLog('退席', '入店前画面へ戻りました');
    // 自分で席を立ったときはアラートを消す（止められたわけではない）
    hideEntranceAlert();
    // 退席後に入店前画面へ戻ったとき、休止中なら告知を出したままにする
    // （告知のカウントダウンは renderEntranceNotice が張り直す）
    renderEntranceNotice(currentPayload);
    startEntranceWatch();
  }

  /**
   * 「席に着く」の入口（ボタン・スペースキー・メディアキー）。
   * `takeSeat` は告知中に `/api/current` を取り直すため async なので、
   * 失敗を 1 か所で受けてから握りつぶさず記録する。
   */
  function seatNow() {
    return Promise.resolve(takeSeat()).catch((err) => {
      console.warn('[kiki-mimi] 入店の処理で失敗しました:', err && err.message ? err.message : err);
    });
  }

  if (btnTakeSeat) btnTakeSeat.addEventListener('click', () => void seatNow());
  if (btnLeaveSeat) btnLeaveSeat.addEventListener('click', leaveSeat);
  // 一時停止ではなくミュート。ライブ配信を止めずに音だけ消す（字幕は進み続ける）
  if (btnMuteStream) btnMuteStream.addEventListener('click', () => setMuted(!state.muted));
  // 消音中の帯もタップで音を戻せる（ミュートボタンを探さなくてよい）
  if (muteBannerBtn) muteBannerBtn.addEventListener('click', () => setMuted(false));

  // =========================================================
  // 9.5 PC のメディアキー（再生／一時停止・ミュート）
  // =========================================================
  /**
   * PC のキーボードにある再生／一時停止キーは、ブラウザが MediaSession を通じて
   * `<audio>` を直接 pause させる。そのままだと「音だけ止まって字幕は進む」状態に
   * なり、枠の途中で音が消える（アプリの状態とズレる）。
   *
   * そこでキーを**アプリの操作**に割り当てる:
   *   - 一時停止／停止キー → 「席を立つ」（音を止めて入店前の画面へ戻す）
   *   - 再生キー           → 「席に着く」（戻ってきたとき）
   *   - ミュートキー       → ミュート（`AudioVolumeMute` を keydown で渡す環境のみ）
   *
   * OS が握っている音量ミュートキー（Windows の音量 0 など）は Web からは取れない
   * ため、画面のミュートボタンも併せて使う（README に明記）。
   * なお、同じキーが keydown と MediaSession の両方で届く環境があるため、
   * 同じ操作の 300ms 以内の重複は捨てる（入店・退席が二重に走らないように）。
   */
  const MEDIA_ACTION_GUARD_MS = 300;
  const mediaActionAt = new Map();
  let mediaSessionReady = false;

  /** MediaSession（未対応ブラウザ・テスト環境では undefined） */
  function mediaSessionApi() {
    return typeof navigator !== 'undefined' && navigator ? navigator.mediaSession : undefined;
  }

  /** メディアキーの操作を 1 か所にまとめる（keydown と MediaSession の両方から呼ぶ） */
  function runMediaAction(name) {
    const now = Date.now();
    if (now - (mediaActionAt.get(name) || 0) < MEDIA_ACTION_GUARD_MS) return;
    mediaActionAt.set(name, now);

    if (name === 'mute') state.analyticsMuteSource = 'media_key';
    if (name === 'pause' || name === 'stop') state.analyticsLeaveReason = 'media_key';
    if (name === 'play' && !state.seated) state.analyticsEntryMethod = 'media_key';

    if (name === 'mute') {
      setMuted(!state.muted);
      return;
    }
    // 一時停止・停止は「席を立つ」。再生は「席に着く」（戻ってきたとき）
    if (name === 'pause' || name === 'stop') {
      if (state.seated) leaveSeat();
      return;
    }
    if (name === 'play' && !state.seated) void seatNow();
  }

  /** OS の再生パネル（Windows / macOS）にアプリ名と状態を出す */
  function setMediaPlaybackState(value) {
    const session = mediaSessionApi();
    if (!session) return;
    try {
      session.playbackState = value;
    } catch (err) {
      /* 未対応ブラウザでは無視する */
    }
  }

  /** MediaSession の操作を割り当てる（未対応ブラウザでは何もしない） */
  function setupMediaSession() {
    const session = mediaSessionApi();
    if (!session || typeof session.setActionHandler !== 'function' || mediaSessionReady) return;
    mediaSessionReady = true;
    ['play', 'pause', 'stop'].forEach((action) => {
      try {
        session.setActionHandler(action, () => runMediaAction(action));
      } catch (err) {
        /* その操作に対応していないブラウザ（stop 非対応など）は無視する */
      }
    });
    try {
      if (typeof MediaMetadata === 'function') {
        session.metadata = new MediaMetadata({
          title: 'KIKI-MIMI 聞き耳カフェ メアリー',
          artist: 'Cafe Mary — 24/7 Overheard AI Chatter',
          album: 'KIKI-MIMI',
        });
      }
    } catch (err) {
      /* メタデータを設定できなくても操作の割り当ては効く */
    }
  }

  /**
   * MediaSession を経由しない環境（キーが keydown で届くブラウザ・OS）の受け皿。
   * 再生／一時停止キーは状態で振り分ける（着席中＝席を立つ／入店前＝席に着く）。
   */
  document.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'AudioVolumeMute') {
      event.preventDefault();
      runMediaAction('mute');
      return;
    }
    if (event.key === 'MediaPlayPause') {
      runMediaAction(state.seated ? 'pause' : 'play');
      return;
    }
    if (event.key === 'MediaStop') runMediaAction('stop');
  });

  setupMediaSession();

  // =========================================================
  // 10. 初期化
  // =========================================================
  loadPrefs();
  syncAllControls();
  setVolumePanelOpen(state.volumePanelOpen, false);
  updateMuteButton();

  // 入店と同時に音を出せるよう、現在枠の情報は先読みしておく
  const initialStream = fetchCurrentStream()
    .then((payload) => {
      currentPayload = payload;
      renderEntranceNotice(payload);
      renderRoster(rosterCast(payload.cast), null, resetPresentIds(payload));
      audio.setAmbienceSource(payload.ambienceUrl || null);
      audio.setDialogueSource(payload.audioUrl, dialogueOffsetSec(payload));
      return payload;
    })
    .catch(() => {
      currentPayload = MOCK_STREAM_PAYLOAD;
      return currentPayload;
    });

  // デバッグモードの `space=1`: 入店は自動では押さない。**スペースキー**で席に着く
  // （録画の合図を自分で出したいとき用。枠の情報を読み終えてから受け付ける）。
  // 押した瞬間はブラウザの「操作」なので、自動再生の制限にも引っかからない。
  if (debug && debug.space) {
    debugLog('入店', 'スペースキーで入店できます（自動では入りません）');
    initialStream.then((payload) => {
      const status = payload && payload.status ? payload.status : '';
      if (NOTICE_STATUSES.includes(status)) {
        debugLog('入店', `停止中・準備中です（status=${status}）。押すと理由を出します`);
      }
      debugSeatReady = true;
      updateDebugSeatHint();
    });
    document.addEventListener('keydown', onDebugSeatKey);
  }

  // 入店前画面でも「準備中／再開予定」が古くならないよう、5 分ごとに見直す
  startEntranceWatch();

  // タブに戻ってきたら告知をすぐ見直す。背面タブではタイマーが 1 分に間引かれ
  // （凍結されることもある）、告知に書いた時刻を過ぎても「準備中」のまま残る。
  // その状態で「席に着く」を押すと入れず、リロードが必要に見えていた。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (state.seated || !currentPayload) return;
    const noticeShowing = NOTICE_STATUSES.includes(currentPayload.status);
    if (!noticeShowing && !isEntranceAlertVisible()) return;
    void refreshEntranceNoticeNow();
  });

  // 「再開したら自動で入店する」を待っている間は、タブに戻った時点でもう一度確かめる。
  // 背面タブで開店していた場合、上の見直しは告知もアラートも出ていない（＝開店済みで
  // 10 秒のアラートが消えた）と動かないため、待っている人を取りこぼさない。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (!state.autoSeat || state.seated) return;
    void Promise.resolve(refreshEntranceNoticeNow()).then(() => autoSeatIfOpen(currentPayload));
  });

  /**
   * 画面を戻したとき（ロック解除・タブ復帰）に、いまの枠へ追いつく。
   *
   * 「画面オフでも続ける」がオフなら、画面が消えている間は次の枠へ進んでいない
   * （ロック中は枠の変わり目で止まる）。ここで取り直せば、戻った瞬間に次の枠へ
   * 切り替わる。オンのときも、ロック中に JS ごと止まっていた端末（iOS など）を
   * 拾い直せる（同じ枠なら何もしない）。
   */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    state.bgSlotNextAt = 0;
    if (!state.seated) return;
    void recheckNow();
  });

  // =========================================================
  // 11. PWA（ホーム画面に置いてアプリのように開く）
  // =========================================================
  // Service Worker は `/js/` と `/img/` のキャッシュだけを担当する（public/sw.js）。
  // 台本・音声・告知はキャッシュしないので、古い枠が流れることはない。
  // 登録できなくても再生には影響しないため、失敗は握りつぶす。
  //
  // `updateViaCache: 'none'` は「SW 本体の取得にブラウザの HTTP キャッシュを使わない」
  // 指定。`public/_headers` の `/sw.js` は no-store にしてあるが、Cloudflare ゾーンの
  // Browser Cache TTL（4 時間）がカスタムドメインで `max-age=14400` に書き換える
  // （2026-12 実測。`*.pages.dev` では no-store のまま）。ヘッダだけに頼らず、
  // ブラウザ側でも毎回ネットワークへ取りに行かせて、古い SW が居座らないようにする。
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
    });
  }

  // ---------------------------------------------------------
  // ホーム画面への追加のご案内（入店前フッターの小さな 1 行）
  // ---------------------------------------------------------
  // 「ホーム画面に置くとブラウザの UI 無しで開ける」ことは、初回の来店者には
  // まだ価値が無い（まず「席に着く」で遊んでもらう）。そこで
  //   - **2 回目以降の来店**でだけ出す（1 タブ＝1 回。再読み込みでは増やさない）
  //   - インストール済み（`display-mode: standalone`）・×で閉じた・デバッグ中は出さない
  // という条件を public/js/pwa-hint.js（`cafePwaHint`）に置き、ここは DOM だけを持つ。
  //
  // 押したときは Chrome/Android の `beforeinstallprompt` をそのまま使う（OS の
  // インストール確認が出る）。iOS Safari にはそのイベントが無いので、
  // 「共有 → ホーム画面に追加」の手順を文章で出す（押しても何も起きない状態にしない）。
  // 記録は `kikimimi.pwa.v1` だけで、音量の設定（`kikimimi.prefs.v1`）とは分ける。
  const pwaHint = window.cafePwaHint;
  // `beforeinstallprompt` は 1 回しか使えないので、押したら手放す
  let pwaInstallPrompt = null;
  // インストールされたら、その場で案内を消す（`appinstalled`）
  let pwaInstalled = false;

  /** localStorage / sessionStorage を安全に取る（プライベートブラウズ等で例外になる環境） */
  function safeStorage(name) {
    try {
      return window[name] || null;
    } catch (error) {
      return null;
    }
  }

  const pwaLocal = safeStorage('localStorage');
  // デバッグ中は端末の記録を読まない・書かない（音量の設定と同じ扱い）
  const pwaVisit =
    pwaHint && !debug
      ? pwaHint.countVisit(pwaLocal, safeStorage('sessionStorage'))
      : { visits: 0, dismissed: false, counted: false };

  function pwaHintShouldShow() {
    if (!pwaHint || !entrancePwaHint) return false;
    if (pwaInstalled) return false;
    return pwaHint.decide({
      visits: pwaVisit.visits,
      dismissed: pwaVisit.dismissed,
      standalone: pwaHint.isStandalone(window),
      debug: !!debug,
    });
  }

  function renderPwaHint() {
    if (!entrancePwaHint) return;
    if (!pwaHintShouldShow()) {
      entrancePwaHint.classList.add('hidden');
      return;
    }
    entrancePwaHint.classList.remove('hidden');
  }

  /** `beforeinstallprompt` が使えない環境（iOS など）に、押したときだけ手順を出す */
  function showPwaHelp() {
    if (!entrancePwaHelp || !pwaHint) return;
    entrancePwaHelp.textContent = pwaHint.helpText({ ios: pwaHint.isIos(window.navigator) });
    entrancePwaHelp.classList.remove('hidden');
  }

  /** ×で閉じる。閉じたことは端末に残す（次からは出さない） */
  function dismissPwaHint() {
    // 先に控えを立てる（同じ読み込みで `beforeinstallprompt` が来ても再表示しない）
    pwaVisit.dismissed = true;
    if (entrancePwaHint) entrancePwaHint.classList.add('hidden');
    trackEvent('cafe_pwa_hint_dismiss', { seated: state.seated });
    if (!pwaHint || debug) return;
    pwaHint.write(pwaLocal, { visits: pwaVisit.visits, dismissed: true });
  }

  if (btnPwaInstall) {
    btnPwaInstall.addEventListener('click', () => {
      const prompt = pwaInstallPrompt;
      const method = prompt && typeof prompt.prompt === 'function' ? 'prompt' : 'help';
      trackEvent('cafe_pwa_install_click', {
        method,
        platform: pwaHint && pwaHint.isIos(window.navigator) ? 'ios' : 'other',
      });
      if (prompt && typeof prompt.prompt === 'function') {
        pwaInstallPrompt = null;
        Promise.resolve(prompt.prompt()).catch(() => {});
        return;
      }
      showPwaHelp();
    });
  }
  if (btnPwaDismiss) btnPwaDismiss.addEventListener('click', dismissPwaHint);

  // ブラウザ既定のミニバーは出さず、こちらの 1 行から案内する。
  // `load` より前に来ることがあるので、ここ（読み込み時）で受ける
  window.addEventListener('beforeinstallprompt', (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    pwaInstallPrompt = event;
    renderPwaHint();
  });
  window.addEventListener('appinstalled', () => {
    pwaInstalled = true;
    pwaInstallPrompt = null;
    if (entrancePwaHint) entrancePwaHint.classList.add('hidden');
    trackEvent('cafe_pwa_installed', { platform: pwaHint && pwaHint.isIos(window.navigator) ? 'ios' : 'other' });
  });

  renderPwaHint();
})();


