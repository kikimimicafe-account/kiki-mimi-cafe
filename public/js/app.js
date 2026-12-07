/* =========================================================
 * KIKI-MIMI — プレイヤー UI コントローラ（app.js）
 * ---------------------------------------------------------
 * 「席に着く」→ 入店演出 → 疑似ライブ字幕 の状態遷移を担当する。
 * 音響（ドア・ベル・環境音・会話）は audio-engine.js に委譲。
 * ========================================================= */
(function () {
  'use strict';

  const audio = window.cafeAudio;
  const PREFS_KEY = 'kikimimi.prefs.v1';

  // 入店時に出す「その枠の空気感」1行（sceneNote）の表示時間
  const SCENE_NOTE_HOLD_MS = 6000;

  // 字幕の履歴保持数と、古い行ほど薄く見せるための不透明度（mock/6_4 相当）。
  // 3 件だと画面の上半分が空いて「会話ログが下に溜まる」見え方になるため、
  // 履歴を 6 件まで残して上方向へ伸ばす（#subtitle-history は flex-1）。
  const HISTORY_LIMIT = 6;
  const HISTORY_OPACITY = [
    'opacity-40',
    'opacity-50',
    'opacity-60',
    'opacity-70',
    'opacity-80',
    'opacity-95',
  ];

  // 隣のテーブルに同時着席できる最大人数（属性名チップの表示上限）
  const MAX_ROSTER = 4;

  // 疑似ライブ字幕の進行を確認する間隔（setTimeout 連鎖ではなく時刻比較で進める）
  const TICK_INTERVAL_MS = 200;

  // 会話トラックの再生位置と字幕のズレがこれを超えたら、字幕の基準を音声へ寄せ直す
  // （入店演出・シーク待ち・読み込み待ちで生じたズレを放置すると、以降ずっとずれる）
  const AUDIO_DRIFT_TOLERANCE_MS = 900;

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
  // 間に合わなければ入店前に持っていた枠情報で始める（字幕を遅らせない）。
  const ENTRANCE_REFRESH_TIMEOUT_MS = 2500;

  // 一時停止がこれを超えたら、再開時に「続きから」ではなく「いまの枠のライブ位置」へ戻す。
  // R2 の音声は 1 日で自動削除され、枠も 1 時間で切り替わるため、長い停止のあとに
  // 古い位置から鳴らすと「止めた場所の会話」と「いまの字幕」がずれる。
  const PAUSE_RESYNC_AFTER_MS = 60 * 1000;

  /** 音を出してよい status（'mock' は /api/current 不通時のフォールバック） */
  const PLAYABLE_STATUSES = ['live', 'mock'];

  // メンテナンス・休止のときに出す一文（API の message が無い場合の控え）
  const DEFAULT_OFFLINE_MESSAGE = '* ただいま店内の準備をしております *';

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
    ambienceVolume: 60,
    // 音量スライダーの折りたたみ（既定は閉じておき、必要な人だけ開く）
    volumePanelOpen: false,
    paused: false,
    // 長い一時停止から戻すときの判定用（止めた時刻・止めた枠）
    pausedAt: 0,
    pausedSlot: null,
    currentIndex: 0,
    events: [],
    // 字幕の進行位置（ミリ秒）。posMarkAt 時点の経過を posMs に持ち、そこからの実時間を足す
    posMs: 0,
    posMarkAt: 0,
    // events[i] が「字幕の開始から何ミリ秒後か」の累積（delayMs の和）
    baseMs: [],
    // 会話トラックのシーク位置（`/api/current` の startOffsetSec）。meta の t と音声位置をつなぐ基準
    audioBaseSec: null,
    // 冒頭の sceneNote を出している間は、音声との突き合わせを行わない
    holdUntil: 0,
    // 直前の tick 時刻。間隔が長い＝背面タブで間引かれた（効果音を遅れて鳴らしてよい）判定に使う
    lastTickAt: 0,
    tickId: null,
    refreshId: null,
    recheckId: null,
    // 入店前画面で停止・再開の告知を見直すタイマー
    entranceWatchId: null,
    // メンテナンス・休止で配信を止めている間は true（再開時に true → false）
    suspended: false,
    history: [],
  };

  // =========================================================
  // 2. フォールバックデータ（/api/current が取得できない時のみ使用）
  //    speaker は「属性名」で表示する（VOICEVOX の話者名は使わない）
  //    cast は着席メンバー（API と同じ {id, name} 形式、最大4名）
  //    credits は VOICEVOX クレジット名の配列（人数の分母にだけ使う）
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
  // 入店前画面に出す「本日は臨時休業中です」（maintenance / paused のときだけ）
  const entranceNotice = document.getElementById('entrance-notice');

  const entranceToggleVoice = document.getElementById('entrance-toggle-voice');
  const entranceToggleAmbience = document.getElementById('entrance-toggle-ambience');
  const seatedToggleVoice = document.getElementById('seated-toggle-voice');
  const seatedToggleAmbience = document.getElementById('seated-toggle-ambience');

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
  const prBanner = document.getElementById('pr-banner');
  const prBannerText = document.getElementById('pr-banner-text');
  const subtitleHistory = document.getElementById('subtitle-history');
  const subtitleCurrent = document.getElementById('subtitle-current');

  const rosterSection = document.getElementById('table-roster-section');
  const rosterEl = document.getElementById('table-roster');
  const castCountLabel = document.getElementById('cast-count-label');

  const btnPauseStream = document.getElementById('btn-pause-stream');
  const pauseIcon = document.getElementById('pause-icon');
  const pauseLabel = document.getElementById('pause-label');

  const IDLE_SUBTITLE = `
    <p class="font-body text-body-sm text-outline italic text-center" data-design-text-token="body-sm">
      * 隣の席の気配に耳を澄ませています *
    </p>
  `;

  // 長い一時停止から戻したとき、取り直しの間だけ出す一文（固まって見えないように）
  const RESYNC_SUBTITLE = `
    <p class="font-body text-body-sm text-outline italic text-center py-gutter-sm" data-design-text-token="body-sm">
      * いまの会話に追いついています *
    </p>
  `;

  // =========================================================
  // 4. 設定の保存（音量・トグルのみ端末内に保持）
  // =========================================================
  function loadPrefs() {
    try {
      const raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.voiceEnabled === 'boolean') state.voiceEnabled = saved.voiceEnabled;
      if (typeof saved.ambienceEnabled === 'boolean') state.ambienceEnabled = saved.ambienceEnabled;
      if (typeof saved.voiceVolume === 'number') state.voiceVolume = clamp(saved.voiceVolume, 0, 100);
      if (typeof saved.ambienceVolume === 'number') state.ambienceVolume = clamp(saved.ambienceVolume, 0, 100);
      if (typeof saved.volumePanelOpen === 'boolean') state.volumePanelOpen = saved.volumePanelOpen;
    } catch (err) {
      /* プライベートブラウズ等で localStorage が使えなくても動作を継続する */
    }
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          voiceEnabled: state.voiceEnabled,
          ambienceEnabled: state.ambienceEnabled,
          voiceVolume: state.voiceVolume,
          ambienceVolume: state.ambienceVolume,
          volumePanelOpen: state.volumePanelOpen,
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

  /** 閉じている間の 1 行要約（会話音声 80% ・ 環境音・効果音 60%） */
  function updateVolumeSummary() {
    if (!volumeSummary) return;
    const voice = state.voiceEnabled ? `${state.voiceVolume}%` : 'オフ';
    const ambience = state.ambienceEnabled ? `${state.ambienceVolume}%` : 'オフ';
    volumeSummary.textContent = `会話音声 ${voice} ・ 環境音・効果音 ${ambience}`;
  }

  /**
   * 音量パネル（トグル・スライダー・現在値）を丸ごと折りたたむ。
   * 既定は閉じた状態で、閉じている間は「会話音声 80% ・ 環境音・効果音 60%」だけを見せる。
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
  }

  function toggleAmbience() {
    state.ambienceEnabled = !state.ambienceEnabled;
    audio.setAmbienceEnabled(state.ambienceEnabled);
    syncAllControls();
    savePrefs();
  }

  if (entranceToggleVoice) entranceToggleVoice.addEventListener('click', toggleVoice);
  if (seatedToggleVoice) seatedToggleVoice.addEventListener('click', toggleVoice);
  if (entranceToggleAmbience) entranceToggleAmbience.addEventListener('click', toggleAmbience);
  if (seatedToggleAmbience) seatedToggleAmbience.addEventListener('click', toggleAmbience);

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
        sponsor: typeof event.sponsor === 'string' && event.sponsor ? event.sponsor : null,
      }));
  }

  async function fetchCurrentStream() {
    try {
      const res = await fetch(API_ENDPOINT, {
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
        return currentPayload;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload || typeof payload !== 'object') throw new Error('invalid payload');

      const status = typeof payload.status === 'string' ? payload.status : '';
      return {
        status: PLAYABLE_STATUSES.includes(status) || status === 'maintenance' || status === 'paused' ? status : 'pending',
        channel: payload.channel || 'cafe-mary',
        slot: payload.slot || null,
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
    } catch (err) {
      console.warn('[kiki-mimi] /api/current を取得できませんでした。フォールバックで再生します:', err.message);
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

  /** メンテナンス・休止中に出す一文（世界観を壊さない「お店の都合のお休み」） */
  function noticeHtml(payload) {
    const message = (payload && payload.message) || DEFAULT_OFFLINE_MESSAGE;
    const resume = payload && payload.resumeLabel ? String(payload.resumeLabel) : '';
    // 再開予定は 2 行目（台本と音声が用意できた枠があるときだけ API が返す）
    const resumeHtml = resume
      ? `
      <p class="font-body text-label-sm text-outline/80 text-center mt-gutter-xs" data-design-text-token="label-sm" data-resume-notice="true">
        ${escapeHtml(resume)}
      </p>`
      : '';
    return `
    <p class="font-body text-body-sm text-outline italic text-center" data-design-text-token="body-sm">
      ${escapeHtml(message)}
    </p>${resumeHtml}
  `;
  }

  /** 音を出してよい状態か（'mock' は /api/current 不通時のフォールバック） */
  function isPlayable(payload) {
    return Boolean(payload) && PLAYABLE_STATUSES.includes(payload.status);
  }

  /**
   * 入店前画面にも「ただいま店内の準備をしております」と再開予定を出す。
   * status が maintenance / paused のときだけ、API の message / resumeLabel を見せる。
   * （「隣の席の気配に耳を澄ませています」より先に準備中の一文を出す）
   */
  function renderEntranceNotice(payload) {
    if (!entranceNotice) return;
    const offline =
      Boolean(payload) && (payload.status === 'maintenance' || payload.status === 'paused');
    const message = offline ? payload.message || DEFAULT_OFFLINE_MESSAGE : '';
    const resume = offline && payload.resumeLabel ? String(payload.resumeLabel) : '';

    if (!message && !resume) {
      entranceNotice.textContent = '';
      entranceNotice.classList.add('hidden');
      return;
    }

    entranceNotice.innerHTML = [
      message ? escapeHtml(message) : '',
      resume
        ? `<span class="block mt-gutter-xs font-mono text-mono-sm text-outline/80" data-resume-notice="true">${escapeHtml(resume)}</span>`
        : '',
    ].join('');
    entranceNotice.classList.remove('hidden');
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
    state.history = [];
    if (subtitleHistory) subtitleHistory.innerHTML = '';
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = PENDING_SUBTITLE;
    }
    renderRoster([], null);
    updatePrBanner(null);
  }

  /**
   * メンテナンス・休止中: 会話を止めて、店内アナウンスだけを見せる。
   * 1 行目が「* ただいま店内の準備をしております *」、2 行目が再開予定。
   * 一時停止ボタンは意味を持たないため無効化する（席を立つは常に可能）。
   */
  function showStreamNotice(payload) {
    stopSchedule();
    state.history = [];
    if (subtitleHistory) subtitleHistory.innerHTML = '';
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = noticeHtml(payload);
    }
    renderRoster([], null);
    updatePrBanner(null);
    if (btnPauseStream) {
      btnPauseStream.disabled = true;
      btnPauseStream.setAttribute('aria-pressed', 'false');
    }
    if (pauseIcon) pauseIcon.textContent = 'pause';
    if (pauseLabel) pauseLabel.textContent = '一時停止';
  }

  /** 一時停止ボタンの有効・無効（休止中は押しても意味がないので無効化） */
  function setPauseEnabled(enabled) {
    if (!btnPauseStream) return;
    btnPauseStream.disabled = !enabled;
  }

  /** 隣のテーブルの着席メンバー（属性名のみ・最大4名を2行2列で）描き直す */
  function renderRoster(cast, activeSpeakerId) {
    if (!rosterSection || !rosterEl) return;

    const members = (cast || []).slice(0, MAX_ROSTER);
    if (!members.length) {
      rosterEl.innerHTML = '';
      rosterEl.dataset.rosterKey = '';
      rosterSection.classList.add('hidden');
      rosterSection.classList.remove('flex');
      if (castCountLabel) castCountLabel.textContent = '';
      return;
    }

    // 同じメンバー・同じ属性名・同じ話者なら描き直さない（字幕のたびの再描画と読み上げを防ぐ）
    // 属性名は枠ごとに変わるため、id だけでなく name もキーに入れる。
    const credits = currentPayload && Array.isArray(currentPayload.credits) ? currentPayload.credits.length : 0;
    const rosterKey =
      members.map((member) => `${member.id}:${member.name}`).join(',') +
      '|' +
      String(activeSpeakerId || '') +
      '|' +
      String(credits);
    if (rosterEl.dataset.rosterKey === rosterKey) return;
    rosterEl.dataset.rosterKey = rosterKey;

    rosterEl.innerHTML = members
      .map((member) => {
        const speaking = Boolean(activeSpeakerId) && member.id === activeSpeakerId;
        const chipClass = speaking
          ? 'border-primary bg-surface-container-high text-primary'
          : 'border-outline-variant/40 bg-surface-container text-on-surface-variant';
        const dotClass = speaking ? 'bg-primary animate-live-dot' : 'bg-outline-variant';
        return `
          <div class="flex items-center justify-center gap-1 min-w-0 px-gutter-xs py-gutter-xs rounded-sm border ${chipClass} transition-colors duration-state-change" title="${escapeHtml(member.name)}">
            <span class="h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}" aria-hidden="true"></span>
            <span class="font-label text-label-sm min-w-0 text-center leading-snug break-words" data-design-text-token="label-sm">${escapeHtml(member.name)}</span>
          </div>
        `;
      })
      .join('');

    rosterSection.classList.remove('hidden');
    rosterSection.classList.add('flex');

    // 「着席人数 / 全キャスト人数」— 分母は VOICEVOX クレジットの人数（名前は出さない）
    const total = credits > members.length ? credits : members.length;
    if (castCountLabel) castCountLabel.textContent = `${members.length} / ${total} 名`;
  }

  /** 表示中の行を履歴へ送る（最新6件・古い行ほど薄く） */
  function pushHistory() {
    if (!subtitleCurrent || !subtitleHistory) return;
    if (subtitleCurrent.dataset.hasContent !== 'true') return;

    state.history.push(subtitleCurrent.innerHTML);
    if (state.history.length > HISTORY_LIMIT) state.history.shift();

    const offset = HISTORY_LIMIT - state.history.length;
    subtitleHistory.innerHTML = state.history
      .map((html, idx) => {
        const opacityClass = HISTORY_OPACITY[Math.min(HISTORY_OPACITY.length - 1, idx + offset)];
        return `<div class="${opacityClass} transition-opacity duration-dialogue-fade pointer-events-none select-none">${html}</div>`;
      })
      .join('');
  }

  function renderSubtitleStage(event) {
    // 表示中のセリフを履歴へ（最新6件まで）
    pushHistory();

    // 案件枠のPR表記（イベント単位 → 枠単位の順で解決）
    updatePrBanner(eventPrLabel(event));

    // 着席メンバーのうち、いま話している人だけ点灯（効果音では誰も点灯させない）
    renderRoster(currentPayload.cast, event.type === 'dialogue' ? event.speakerId : null);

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
      subtitleCurrent.innerHTML = `
        <div class="flex flex-col gap-gutter-xs">
          <span class="font-label text-label-md text-primary tracking-wide" data-design-text-token="label-md">${escapeHtml(event.speaker)}</span>
          <p class="font-display text-body-lg text-on-surface text-pretty" data-design-text-token="body-lg">
            ${escapeHtml(event.text)}
          </p>
        </div>
      `;
    }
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
   * これにより一時停止／再開でタイマーを積み直さずに残り時間を保てる。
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
    if (state.paused || state.suspended) return null;
    if (el.paused || el.seeking || el.readyState < 2) return null;
    const posMs = (el.currentTime - baseSec) * 1000;
    // シーク前（currentTime が 0 のまま）は基準に使わない
    return posMs >= -250 ? posMs : null;
  }

  function tick() {
    if (!state.seated || state.paused || state.suspended) return;
    if (!state.events || !state.events.length) return;

    // 直前の tick から間が空いている＝背面タブで setInterval が間引かれた。
    // そのときだけ「遅れた効果音」を鳴らしてよい（音声との合わせ直しで飛ばした分は鳴らさない）
    const now = Date.now();
    const tickGapMs = state.lastTickAt ? now - state.lastTickAt : TICK_INTERVAL_MS;
    state.lastTickAt = now;

    let posMs = state.posMs + (now - state.posMarkAt);

    // 音声が進んでいるなら、その位置を正とする（冒頭の待ち時間で生じたズレもここで吸収）
    const audioPosMs = now < state.holdUntil ? null : audioSchedulePosMs();
    if (audioPosMs !== null && Math.abs(audioPosMs - posMs) > AUDIO_DRIFT_TOLERANCE_MS) {
      posMs = audioPosMs;
      state.posMs = audioPosMs;
      state.posMarkAt = now;
    }

    // 枠のイベントを使い切った: 同じ会話を繰り返さず、枠が変わるのを静かに待つ
    if (state.currentIndex >= state.events.length) {
      stopTicker();
      scheduleSlotWait();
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
    const offsetSec = Number(currentPayload && currentPayload.startOffsetSec);
    state.audioBaseSec = Number.isFinite(offsetSec) && offsetSec > 0 ? offsetSec : 0;

    // sceneNote は「最初のセリフが来るまで」を上限に出す（音声より字幕を遅らせない）
    const firstDueMs = Math.max(0, state.baseMs[state.currentIndex] || 0);
    const holdMs = Math.min(Math.max(0, Number(extraFirstDelay) || 0), firstDueMs);

    state.posMs = -holdMs;
    state.posMarkAt = Date.now();
    state.holdUntil = holdMs > 0 ? Date.now() + holdMs : 0;
    state.lastTickAt = 0; // 最初の tick は「間引きなし」として扱う
    startTicker();
  }

  function stopSchedule() {
    stopTicker();
    state.events = [];
    state.baseMs = [];
    state.posMs = 0;
    state.posMarkAt = 0;
    state.holdUntil = 0;
    state.lastTickAt = 0;
  }

  /**
   * 一時停止から戻すとき、続きからではなく「いまのライブ位置」へ合わせ直すか。
   * - 停止が 60 秒以上（音声が削除されている・枠が変わっている可能性がある）
   * - 停止した枠と、いまの枠が違う
   * のどちらかなら true。
   */
  function shouldResyncAfterPause(pausedMs, pausedSlot, liveSlot) {
    if (pausedMs >= PAUSE_RESYNC_AFTER_MS) return true;
    return Boolean(pausedSlot) && Boolean(liveSlot) && pausedSlot !== liveSlot;
  }

  /** 字幕・音声の一時停止／再開（経過位置を保ったまま再開する） */
  function setPaused(paused) {
    if (!state.seated || state.suspended || state.paused === paused) return;

    if (paused) {
      state.paused = true;
      state.pausedAt = Date.now();
      state.pausedSlot = currentPayload && currentPayload.slot ? currentPayload.slot : null;
      audio.setPaused(true);
      // 経過を確定してから止める（再開時は posMarkAt を今に置き直して続きから進める）
      if (state.posMarkAt > 0) state.posMs += Date.now() - state.posMarkAt;
      state.posMarkAt = Date.now();
      updatePauseButton();
      return;
    }

    const pausedMs = state.pausedAt ? Date.now() - state.pausedAt : 0;
    const pausedSlot = state.pausedSlot;
    const liveSlot = currentPayload && currentPayload.slot ? currentPayload.slot : null;
    state.paused = false;
    state.pausedAt = 0;
    state.pausedSlot = null;
    state.posMarkAt = Date.now();
    state.holdUntil = 0;
    state.lastTickAt = 0; // 再開直後は「間引きなし」として扱う（溜まった効果音を鳴らさない）
    updatePauseButton();

    // 長い停止・枠またぎは、古い位置や削除済みの音声に戻らないよう取り直す
    if (shouldResyncAfterPause(pausedMs, pausedSlot, liveSlot)) {
      void resumeAtLiveEdge();
      return;
    }

    audio.setPaused(false);
    // 再開時は音声の位置へ合わせ直す（停止中に読み込みが進んでいてもズレない）
    const audioPosMs = audioSchedulePosMs();
    if (audioPosMs !== null) state.posMs = audioPosMs;
  }

  /**
   * 長い一時停止のあと、いまの枠のライブ位置へ戻す。
   * 停止中に枠が変わっていても、音声が削除されていても、ここで取り直せば同じ経路
   * （startStream）に戻れる。取得に失敗したときはフォールバック（mock）で続ける。
   */
  async function resumeAtLiveEdge() {
    // 止めた位置の音を鳴らさない（silence は state.paused も解除する）。
    // ここで setPaused(false) を先に呼ぶと、古い位置の音が一瞬鳴ってしまう。
    audio.silence(0);
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = RESYNC_SUBTITLE;
    }

    const payload = await fetchCurrentStream();
    if (!state.seated || state.paused || state.suspended) return;

    if (!isPlayable(payload)) {
      suspendForNotice(payload);
      return;
    }
    if (!payload.events || !payload.events.length) {
      currentPayload = payload;
      renderEntranceNotice(payload);
      renderRoster(payload.cast, null);
      showPending();
      scheduleStreamRefresh();
      return;
    }
    startStream(payload);
  }

  function updatePauseButton() {
    if (pauseIcon) pauseIcon.textContent = state.paused ? 'play_arrow' : 'pause';
    if (pauseLabel) pauseLabel.textContent = state.paused ? '再開する' : '一時停止';
    if (btnPauseStream) btnPauseStream.setAttribute('aria-pressed', String(state.paused));
  }

  // =========================================================
  // 8.5 枠の再生開始と、生成待ち（pending）時の自動リトライ
  // =========================================================
  const REFRESH_INTERVAL_MS = 60000;

  function startStream(payload) {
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
      audio.silence();
      showStreamNotice(payload);
      scheduleStreamRefresh(payload.retryAfterSec * 1000);
      return;
    }

    state.currentIndex = 0;
    state.suspended = false;
    state.history = [];
    if (subtitleHistory) subtitleHistory.innerHTML = '';
    if (subtitleCurrent) subtitleCurrent.dataset.hasContent = 'false';
    setPauseEnabled(true);

    // 疑似ライブ同期: 枠内の経過秒へシークして途中から再生する
    audio.setAmbienceSource(payload.ambienceUrl || null);
    audio.setDialogueSource(payload.audioUrl, payload.startOffsetSec || 0);
    updatePrBanner(payload.prLabel || null);
    renderRoster(payload.cast, null);

    if (!payload.events || !payload.events.length) {
      showPending();
      scheduleStreamRefresh();
      return;
    }

    stopStreamRefresh();
    // 入店・枠切替時は「脚注 → その枠の空気感（sceneNote）→ 会話」の順に見せる
    const holdMs = renderSceneNote(payload.sceneNote) ? SCENE_NOTE_HOLD_MS : 0;
    startSchedule(payload.events, holdMs);
    // 枠が変わると音声 URL が差し替わり、<audio> は止まった状態になる。
    // 字幕の進行に合わせて、いまの位置から鳴らし直す（長い停止の再開も同じ経路）。
    if (!state.paused) audio.resumeTracks(600);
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
      // 一時停止中は枠を動かさない（再開時に resumeAtLiveEdge が取り直す）
      if (state.paused) return;
      const payload = await fetchCurrentStream();
      if (!state.seated) return;
      if (isPlayable(payload) && !payload.events.length) scheduleStreamRefresh(wait);
      else startStream(payload);
    }, wait);
  }

  /**
   * 枠のイベントを使い切ったあと、枠が変わる（または休止になる）まで静かに待つ。
   * 最後の字幕と環境音はそのまま残す。
   */
  function scheduleSlotWait() {
    stopStreamRefresh();
    state.refreshId = setTimeout(async () => {
      state.refreshId = null;
      if (!state.seated) return;
      // 一時停止中は枠を動かさない（再開時に取り直す）
      if (state.paused) return;
      const payload = await fetchCurrentStream();
      if (!state.seated) return;

      if (!isPlayable(payload)) {
        suspendForNotice(payload);
        return;
      }
      if (!payload.slot || payload.slot === currentPayload.slot) {
        scheduleSlotWait();
        return;
      }
      startStream(payload);
    }, REFRESH_INTERVAL_MS);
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

  /** 停止中のアナウンス内容を比較するためのキー */
  function noticeKey(payload) {
    if (!payload) return '';
    return `${payload.status || ''}|${payload.message || ''}|${payload.resumeLabel || ''}`;
  }

  // =========================================================
  // 8.7 入店前画面の見直し（停止中の告知と再開予定を最新にする）
  //     着席前は音を出さないので、API は 5 分に 1 回だけ見る。
  // =========================================================
  function startEntranceWatch() {
    stopEntranceWatch();
    state.entranceWatchId = setInterval(async () => {
      if (state.seated) return;
      const payload = await fetchCurrentStream();
      if (state.seated) return;
      // 取得失敗（フォールバック）で本番の状態を上書きしない
      if (payload.status === 'mock' && currentPayload.status !== 'mock') return;
      if (noticeKey(payload) === noticeKey(currentPayload) && payload.slot === currentPayload.slot) return;
      currentPayload = payload;
      renderEntranceNotice(payload);
    }, RECHECK_INTERVAL_MS);
  }

  function stopEntranceWatch() {
    if (state.entranceWatchId) {
      clearInterval(state.entranceWatchId);
      state.entranceWatchId = null;
    }
  }

  async function recheckNow() {
    if (!state.seated) return;
    // 一時停止中は何も進めない（枠・メンテナンスの変化は再開時に取り直す）
    if (state.paused) return;
    const previous = currentPayload;
    const payload = await fetchCurrentStream();
    if (!state.seated) return;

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

    // メンテナンス・休止が明けた: 入店の演出から静かに戻す
    if (state.suspended) {
      resumeAfterNotice(payload);
      return;
    }

    // 枠が切り替わった（または配信が始まった）
    if (payload.events && payload.events.length) startStream(payload);
    else {
      showPending();
      scheduleStreamRefresh();
    }
  }

  /** 配信を止めて、店内アナウンスへ切り替える（停止中は環境音も鳴らさない） */
  function suspendForNotice(payload) {
    state.suspended = true;
    state.paused = false;
    state.pausedAt = 0;
    state.pausedSlot = null;
    currentPayload = payload;
    renderEntranceNotice(payload);
    stopSchedule();
    stopStreamRefresh();
    audio.setPaused(false);
    audio.silence(); // 環境音・会話をフェードアウトして停止
    showStreamNotice(payload);
    scheduleStreamRefresh(payload.retryAfterSec * 1000);
  }

  /** メンテナンス・休止が明けたら、入店の演出から戻す（画面は着席のまま） */
  function resumeAfterNotice(payload) {
    state.suspended = false;
    currentPayload = payload;
    stopStreamRefresh();
    audio.setAmbienceSource(payload.ambienceUrl || null);
    audio.setDialogueSource(payload.audioUrl, payload.startOffsetSec || 0);
    const entranceDone = audio.playEntrance();
    entranceDone.then(() => {
      if (!state.seated || state.suspended) return;
      startStream(currentPayload);
    });
  }

  // =========================================================
  // 9. 状態遷移（入店前 <-> 着席中）
  // =========================================================
  function takeSeat() {
    if (state.seated) return;

    // iOS 対策: タップと同時に全音源をアンロックする
    audio.unlock();

    const playable = isPlayable(currentPayload);

    state.seated = true;
    state.currentIndex = 0;
    state.history = [];
    state.paused = false;
    state.pausedAt = 0;
    state.pausedSlot = null;
    state.suspended = false;
    setPauseEnabled(true);
    stopEntranceWatch();
    startRecheck();

    // UI は先に着席画面へ切り替える。
    // 停止中は最初から「* ただいま店内の準備をしております *」を出し、
    // 「* 隣の席の気配に耳を澄ませています *」は挟まない（順序の逆転を防ぐ）。
    if (subtitleHistory) subtitleHistory.innerHTML = '';
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = playable ? IDLE_SUBTITLE : noticeHtml(currentPayload);
    }
    if (prBanner) prBanner.classList.add('hidden');
    if (elEntrance) elEntrance.classList.add('hidden');
    if (elSeated) elSeated.classList.remove('hidden');

    updatePauseButton();
    renderRoster(playable ? currentPayload.cast : [], null);

    // 現在のトグル・音量をエンジンへ反映
    audio.setVoiceEnabled(state.voiceEnabled);
    audio.setAmbienceEnabled(state.ambienceEnabled);
    audio.setVoiceVolume(state.voiceVolume);
    audio.setAmbienceVolume(state.ambienceVolume);

    // 停止中（メンテナンス・休止）は入店演出も環境音も鳴らさない
    if (!playable) {
      audio.silence();
      showStreamNotice(currentPayload);
      scheduleStreamRefresh((currentPayload.retryAfterSec || 60) * 1000);
      return;
    }

    // 会話トラック（生成音声）を先に差し込むと 2.8 秒でそのままフェードインできる
    const primed = currentPayload;
    audio.setAmbienceSource(primed.ambienceUrl || null);
    audio.setDialogueSource(primed.audioUrl, primed.startOffsetSec || 0);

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

  function leaveSeat() {
    state.seated = false;
    state.paused = false;
    state.pausedAt = 0;
    state.pausedSlot = null;
    state.suspended = false;
    stopSchedule();
    stopStreamRefresh();
    stopRecheck();
    setPauseEnabled(true);
    audio.leave(); // 環境音・会話をフェードアウトして停止

    state.currentIndex = 0;
    state.history = [];
    if (subtitleHistory) subtitleHistory.innerHTML = '';
    if (subtitleCurrent) {
      subtitleCurrent.dataset.hasContent = 'false';
      subtitleCurrent.innerHTML = IDLE_SUBTITLE;
    }
    renderRoster([], null);
    updatePauseButton();
    if (prBanner) prBanner.classList.add('hidden');
    if (elSeated) elSeated.classList.add('hidden');
    if (elEntrance) elEntrance.classList.remove('hidden');
    // 退席後に入店前画面へ戻ったとき、休止中なら告知を出したままにする
    renderEntranceNotice(currentPayload);
    startEntranceWatch();
  }

  if (btnTakeSeat) btnTakeSeat.addEventListener('click', takeSeat);
  if (btnLeaveSeat) btnLeaveSeat.addEventListener('click', leaveSeat);
  if (btnPauseStream) btnPauseStream.addEventListener('click', () => setPaused(!state.paused));

  // =========================================================
  // 10. 初期化
  // =========================================================
  loadPrefs();
  syncAllControls();
  setVolumePanelOpen(state.volumePanelOpen, false);
  updatePauseButton();

  // 入店と同時に音を出せるよう、現在枠の情報は先読みしておく
  fetchCurrentStream()
    .then((payload) => {
      currentPayload = payload;
      renderEntranceNotice(payload);
      renderRoster(payload.cast, null);
      audio.setAmbienceSource(payload.ambienceUrl || null);
      audio.setDialogueSource(payload.audioUrl, payload.startOffsetSec || 0);
    })
    .catch(() => {
      currentPayload = MOCK_STREAM_PAYLOAD;
    });

  // 入店前画面でも「準備中／再開予定」が古くならないよう、5 分ごとに見直す
  startEntranceWatch();
})();


