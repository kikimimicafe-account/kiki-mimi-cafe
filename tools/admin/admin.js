/* =========================================================
 * 運用コンソール（ローカル専用）の画面ロジック（admin.js）
 * ---------------------------------------------------------
 * ★ この画面は公開サイトには配信しない（public/ ではなく tools/admin）。
 *   `admin.bat` / `npm run admin:local`（scripts/admin_local.mjs）が
 *   127.0.0.1 で配り、`/internal/*` へ中継する。
 *   本番の /admin は存在しない（404）。
 *
 * ・トークン（INTERNAL_TOKEN）の扱いは 2 通り
 *     1) admin.bat から開いたとき … サーバー側が `Authorization` を付ける
 *        （画面には出さない・sessionStorage にも入れない。`ADMIN_LOCAL_PROXY`）
 *        `.env` / `.dev.vars` のどちらから読んだかだけを `/local/status` で受け取り、
 *        画面は **伏字（••••••••）＋読み込み元** を出す（値は受け取らない）
 *     2) この HTML を直接開いたとき … 画面の欄に貼る
 *        （伏字のまま・sessionStorage にだけ置き、URL・Cookie には出さない）
 *        保存した値は入力欄に書き戻さない（placeholder で「保存済み」だけ示す）
 * ・画面は「読む → 描く」だけ。判断はしない（正しさは API 側の検証に寄せる）
 * ・日時は端末のタイムゾーンに依存させず、常に JST で扱う
 *   （海外の端末・時計ずれで「枠の頭」がずれる事故を防ぐ）
 *
 * DOM を触らない純粋関数は `globalThis.cafeAdmin` に公開し、
 * scripts/check_admin.mjs が node から読み込んで検証する
 * （public/js/notice-time.js と同じ形）。
 * ========================================================= */
(function (global) {
  'use strict';

  const TOKEN_KEY = 'kikimimi.admin.token';
  const ENDPOINT = '/internal/admin';
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const REFRESH_MS = 60 * 1000;
  const JST_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
  const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):00$/;

  const MAX_MESSAGE = 200;
  const MAX_THEME = 200;
  const MAX_BRIEF = 500;
  const MAX_PR_LABEL = 60;
  const MAX_NOTE = 200;

  /**
   * ローカル中継モードか（`scripts/admin_local.mjs` が HTML に差し込む）。
   * true なら `Authorization` はサーバー側が付けるので、画面は
   * トークン無しで `/internal/admin` を叩ける（本番には存在しない値）。
   */
  const LOCAL_PROXY = global.ADMIN_LOCAL_PROXY === true;

  /* ---------------------------------------------------------
   * 純粋関数（テスト対象）
   * ------------------------------------------------------- */

  /** ISO8601（または epoch ms）→ JST の入力値 `YYYY-MM-DDTHH:mm`。読めなければ '' */
  function isoToJstInput(value) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
    if (!Number.isFinite(ms)) return '';
    const jst = new Date(ms + JST_OFFSET_MS);
    const pad = (num, width) => String(num).padStart(width, '0');
    return [
      pad(jst.getUTCFullYear(), 4),
      '-',
      pad(jst.getUTCMonth() + 1, 2),
      '-',
      pad(jst.getUTCDate(), 2),
      'T',
      pad(jst.getUTCHours(), 2),
      ':',
      pad(jst.getUTCMinutes(), 2),
    ].join('');
  }

  /**
   * JST の入力値 `YYYY-MM-DDTHH:mm` → ISO8601（UTC）。読めなければ null。
   * 端末のタイムゾーンは使わない（`datetime-local` の値は「JST の壁時計」として読む）。
   */
  function jstInputToIso(value) {
    const matched = JST_INPUT_PATTERN.exec(String(value ?? '').trim());
    if (!matched) return null;
    const [, year, month, day, hour, minute] = matched;
    const ms =
      Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) -
      JST_OFFSET_MS;
    // 2 月 30 日のような入力を弾く（JST に戻して一致するか）
    if (isoToJstInput(ms) !== matched[0]) return null;
    return new Date(ms).toISOString();
  }

  /** 空白・制御文字を潰して 1 行にする（空なら null、長すぎれば切る） */
  function cleanText(value, max) {
    const text = String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return null;
    return typeof max === 'number' ? text.slice(0, max) : text;
  }

  /**
   * `/internal/admin` に送る認証ヘッダ。
   * トークンが無ければ **何も付けない**（＝ローカル中継がサーバー側で付ける）。
   * 空の `Bearer ` を送ると、中継側で「クライアントが指定した」と見えてしまうため、
   * ヘッダの有無で意図を表す。
   */
  function authHeaders(token) {
    const value = String(token ?? '').trim();
    return value ? { authorization: `Bearer ${value}` } : {};
  }

  /**
   * 接続に必要な材料が揃っているか。
   * ローカル中継（`admin.bat`）はトークンをサーバー側が付けるので、空でも接続できる。
   * 素の HTML を直接開いたときは、欄に貼るまで接続しない（従来どおり）。
   */
  function canConnect(token, localProxy) {
    return Boolean(String(token ?? '').trim()) || localProxy === true;
  }

  /** 接続中の 1 行（トークンをどこに置いているかを偽らない） */
  function connectionNote(token, localProxy) {
    if (String(token ?? '').trim()) return '接続中（トークンはこのタブのメモリだけ）';
    if (localProxy === true) return '接続中（ローカル中継。トークンはサーバー側 = .dev.vars / .env）';
    return '未接続です。上の欄にトークンを入れて「接続する」を押してください。';
  }

  /** 画面に出す伏字（長さは値に依存させない＝桁数も漏らさない） */
  const TOKEN_MASK = '••••••••';

  /**
   * トークン欄の下に出す 1 行。値は絶対に出さず、**設定済みか・どこから読んだか**だけを出す。
   * `status` は `scripts/admin_local.mjs` の `/local/status`（`{ tokenConfigured, tokenSource }`）か null。
   * `status` が null のときは「分からない」と正直に書く（中継の旧版・通信失敗）。
   */
  function tokenStatusLabel(status, token, localProxy) {
    const info = status || {};
    if (info.tokenConfigured === true) {
      const source = String(info.tokenSource || 'サーバー側');
      return `トークン: ${TOKEN_MASK}（${source} から読み込み済み・値は画面に出しません）`;
    }
    if (String(token ?? '').trim()) {
      return `トークン: ${TOKEN_MASK}（このタブのメモリにだけ保存。入れ直すときだけ上の欄へ）`;
    }
    if (status) {
      return 'トークン: 未設定（.env / .dev.vars の INTERNAL_TOKEN を入れると、欄は空のままで繋がります）';
    }
    if (localProxy === true) {
      // 中継は生きているが `/local/status` が無い（admin.bat を起動し直す前の版）
      return `トークン: ${TOKEN_MASK}（ローカル中継がサーバー側で付けます。値は画面に出しません）`;
    }
    return 'トークン: 未設定（admin.bat から開くと .env / .dev.vars から読み込みます）';
  }

  /** 枠の状態を短い 1 行で（プルダウンと予約一覧に出す） */
  function describeSlot(slot, nowMs) {
    if (!slot || !slot.slot) return '';
    const plan = slot.plan || null;
    const parts = [];
    if (plan && plan.kind === 'rest') parts.push('休止予約');
    else if (plan && plan.kind === 'theme') parts.push('テーマ予約');
    else if (plan && plan.kind === 'script') parts.push('台本予約');
    if (slot.isSponsor) parts.push('案件');
    if (slot.ready) parts.push('音声あり');
    else if (slot.logStatus === 'pending') parts.push('生成中');
    else if (slot.logStatus === 'failed') parts.push('生成失敗');
    else parts.push('未生成');
    const soon =
      typeof nowMs === 'number' &&
      typeof slot.startMs === 'number' &&
      slot.startMs - nowMs < 60 * 60 * 1000;
    if (soon && !slot.ready) parts.push('まもなく開始');
    return parts.join('・');
  }

  /** 配信状況の見出し（停止中／休止中／開店中／準備中） */
  function describeStatus(data) {
    const slots = data && Array.isArray(data.slots) ? data.slots : [];
    if (!slots.length) return { label: '不明', tone: '' };
    const current = slots[0];
    if (data.maintenance && data.maintenance.active) return { label: '停止中', tone: 'stop' };
    if (current.plan && current.plan.kind === 'rest') return { label: '休止中（この枠）', tone: 'stop' };
    if (current.ready) return { label: '開店中', tone: 'live' };
    return { label: '準備中', tone: '' };
  }

  /** 停止の操作ペイロード（mode: 'on' | 'off' | 'schedule'） */
  function buildMaintenancePayload(input) {
    const mode = input && input.mode;
    if (mode !== 'on' && mode !== 'off' && mode !== 'schedule') {
      return { ok: false, error: 'invalid_mode' };
    }
    if (mode === 'off') return { ok: true, payload: { action: 'maintenance', mode: 'off' } };

    const payload = {
      action: 'maintenance',
      mode,
      // null = 「既定文に戻す」（空欄のまま送っても運用は回る）
      message: cleanText(input.message, MAX_MESSAGE),
      until: null,
    };

    const untilMode = input.untilMode || 'none';
    if (untilMode === 'slot') {
      const iso = jstInputToIso(input.untilSlot);
      if (!iso) return { ok: false, error: 'until_required' };
      payload.until = iso;
    } else if (untilMode === 'custom') {
      const iso = jstInputToIso(input.untilCustom);
      if (!iso) return { ok: false, error: 'until_required' };
      payload.until = iso;
    }
    if (mode === 'schedule' && !payload.until) return { ok: false, error: 'until_required' };
    return { ok: true, payload };
  }

  /** 枠プランの操作ペイロード（kind: 'theme' | 'rest'） */
  function buildPlanPayload(input) {
    const slot = String((input && input.slot) || '').trim();
    if (!SLOT_PATTERN.test(slot)) return { ok: false, error: 'invalid_slot' };

    const kind = input.kind === 'rest' ? 'rest' : 'theme';
    const payload = {
      action: 'plan',
      slot,
      kind,
      theme: cleanText(input.theme, MAX_THEME),
      brief: cleanText(input.brief, MAX_BRIEF),
      message: cleanText(input.message, MAX_MESSAGE),
      prLabel: cleanText(input.prLabel, MAX_PR_LABEL),
      note: cleanText(input.note, MAX_NOTE),
    };

    if (kind === 'theme') {
      if (!payload.theme) return { ok: false, error: 'theme_required' };
      payload.message = null;
    } else {
      // 休止は「お題」も「PR 表記」も使わない
      payload.theme = null;
      payload.brief = null;
      payload.prLabel = null;
    }
    return { ok: true, payload };
  }

  /** API のエラーコード → 画面に出す日本語 */
  const ERROR_TEXT = {
    unauthorized: 'トークンが違うようです（INTERNAL_TOKEN を確認してください）',
    not_connected: '先にトークンを入れて接続してください',
    invalid_action: '操作の種類が不正です',
    invalid_mode: '作業の種類が不正です',
    invalid_slot: '枠の指定が不正です（YYYY-MM-DDTHH:00）',
    slot_in_past: 'その枠はもう終わっています。先の枠を選んでください',
    slot_too_far: '31 日より先の枠には登録できません',
    invalid_kind: '種類の指定が不正です',
    theme_required: 'お題を入れてください',
    invalid_value: '入力が長すぎるか、使えない文字が入っています',
    invalid_until: '再開予定の日時を読み取れません（過去の日時は指定できません）',
    until_required: '再開予定の日時を入れてください',
    invalid_json: 'リクエストを作れませんでした',
    database_not_configured: 'D1 が設定されていません（wrangler.toml を確認）',
    internal_error: 'サーバー側で失敗しました。少し置いて再度お試しください',
    rate_limited: '操作が多すぎます。少し待ってからお試しください',
    network: 'つながりませんでした（通信環境を確認してください）',
    local_token_missing: 'ローカル中継のトークンが未設定です（.env / .dev.vars の INTERNAL_TOKEN）',
    upstream_unreachable: '本番 API に届きませんでした（通信環境と本番ホスト名を確認してください）',
    upstream_timeout: '本番 API の応答がありませんでした。少し置いて再度お試しください',
    upstream_unset: 'ローカル中継の接続先が未設定です（PRODUCTION_HOST を確認してください）',
    forbidden_origin: 'この画面のオリジンからは操作できません（admin.bat から開き直してください）',
    host_not_allowed: 'ローカル中継は 127.0.0.1 / localhost からのみ使えます',
    local_only: 'ローカル中継は、この PC からだけ使えます',
  };

  /** エラーコード（HTTP ステータスも見る）→ 表示文 */
  function errorText(code, status) {
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (status === 401) return ERROR_TEXT.unauthorized;
    if (status === 429) return ERROR_TEXT.rate_limited;
    if (status === 0) return ERROR_TEXT.network;
    return `${ERROR_TEXT.internal_error}（${code || status || 'unknown'}）`;
  }

  /* ---------------------------------------------------------
   * 配信キュー（いまの枠から時間ごとに消化していく並び）
   * ------------------------------------------------------- */

  /** 1 枠の長さ（ms） */
  const SLOT_MS = 60 * 60 * 1000;

  /** ms を「1時間5分」「12分」「まもなく」の形にする */
  function durationText(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 60000));
    if (total < 1) return 'まもなく';
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    if (!hours) return `${minutes}分`;
    return minutes ? `${hours}時間${minutes}分` : `${hours}時間`;
  }

  /** 1 枠ぶんのキュー行（状態・予約内容・残り時間・進行度） */
  function queueRow(slot, index, nowMs, beyond) {
    const plan = slot.plan || null;
    const startMs = typeof slot.startMs === 'number' ? slot.startMs : 0;
    const isCurrent = !beyond && index === 0;

    let tone = 'empty';
    let statusText = '未生成';
    if (plan && plan.kind === 'rest') {
      tone = 'stop';
      statusText = '休止';
    } else if (slot.isSponsor) {
      tone = 'ready';
      statusText = '案件';
    } else if (slot.ready) {
      tone = 'live';
      statusText = isCurrent ? '配信中' : '待機';
    } else if (slot.logStatus === 'failed') {
      tone = 'failed';
      statusText = '生成失敗';
    } else if (slot.logStatus === 'pending') {
      tone = 'pending';
      statusText = '生成中';
    }

    let planText = '';
    if (plan) {
      if (plan.kind === 'theme') planText = plan.theme || '（お題なし）';
      else if (plan.kind === 'rest') planText = plan.message || '配信しない';
      else if (plan.kind === 'script') planText = '台本指定';
    }

    let note = '';
    let progress = null;
    if (beyond) {
      note = '24時間より先';
    } else if (isCurrent && startMs) {
      const elapsed = Math.min(SLOT_MS, Math.max(0, nowMs - startMs));
      progress = Math.round((elapsed / SLOT_MS) * 100);
      note = `残り ${durationText(SLOT_MS - elapsed)}`;
    } else if (startMs) {
      note = nowMs >= startMs ? '配信待ち' : `あと ${durationText(startMs - nowMs)}`;
    }

    return {
      slot: slot.slot,
      label: slot.label || slot.slot,
      tone,
      statusText,
      planText,
      note,
      progress,
      current: isCurrent,
    };
  }

  /**
   * 配信キュー。`data.slots`（いまの枠から 24 時間）をそのまま並べ、
   * 24 時間より先の予約（`data.plans`）を末尾に足す。時間が来た枠は
   * API が返さなくなるので、上から消えて自然に消化される。
   */
  function queueRows(data) {
    const slots = data && Array.isArray(data.slots) ? data.slots : [];
    const nowMs = data && typeof data.nowMs === 'number' ? data.nowMs : 0;
    const rows = slots.map((slot, index) => queueRow(slot, index, nowMs, false));
    const lastSlot = slots.length ? String(slots[slots.length - 1].slot || '') : '';
    const plans = data && Array.isArray(data.plans) ? data.plans : [];
    for (const plan of plans) {
      if (!plan || typeof plan.slot !== 'string' || !plan.slot) continue;
      if (lastSlot && plan.slot <= lastSlot) continue;
      rows.push({
        slot: plan.slot,
        label: plan.label || plan.slot,
        tone: plan.kind === 'rest' ? 'stop' : 'plan',
        statusText: plan.kind === 'rest' ? '休止' : '予約',
        planText: plan.kind === 'rest' ? plan.message || '配信しない' : plan.theme || '',
        note: '24時間より先',
        progress: null,
        current: false,
      });
    }
    return rows;
  }

  // ブラウザ無し（node からのテスト）ではここで終わる
  global.cafeAdmin = {
    TOKEN_KEY,
    isoToJstInput,
    jstInputToIso,
    cleanText,
    describeSlot,
    describeStatus,
    durationText,
    queueRows,
    buildMaintenancePayload,
    buildPlanPayload,
    errorText,
    authHeaders,
    canConnect,
    connectionNote,
    tokenStatusLabel,
    TOKEN_MASK,
    LOCAL_PROXY,
  };
  if (typeof document === 'undefined') return;


  /* ---------------------------------------------------------
   * 画面（DOM）
   * ------------------------------------------------------- */
  const noticeTime = global.cafeNoticeTime || null;

  const byId = (id) => document.getElementById(id);
  const ui = {
    tokenForm: byId('token-form'),
    token: byId('admin-token'),
    tokenStatus: byId('admin-token-status'),
    forget: byId('admin-forget'),
    conn: byId('admin-conn'),
    error: byId('admin-error'),
    statusBadge: byId('admin-status-badge'),
    statusNote: byId('admin-status-note'),
    currentSlot: byId('admin-current-slot'),
    maintenanceView: byId('admin-maintenance-view'),
    messageView: byId('admin-message-view'),
    updated: byId('admin-updated'),
    refresh: byId('admin-refresh'),
    result: byId('admin-result'),
    warnings: byId('admin-warnings'),
    queueBody: byId('queue-rows'),
    queueEmpty: byId('queue-empty'),
    maintenanceForm: byId('maintenance-form'),
    maintenanceMessage: byId('maintenance-message'),
    untilMode: byId('maintenance-until-mode'),
    untilSlotField: byId('maintenance-until-slot-field'),
    untilSlot: byId('maintenance-until-slot'),
    untilCustomField: byId('maintenance-until-custom-field'),
    untilCustom: byId('maintenance-until-custom'),
    untilNote: byId('maintenance-until-note'),
    planForm: byId('plan-form'),
    planSlot: byId('plan-slot'),
    planThemeField: byId('plan-theme-field'),
    planTheme: byId('plan-theme'),
    planBriefField: byId('plan-brief-field'),
    planBrief: byId('plan-brief'),
    planRestMessageField: byId('plan-rest-message-field'),
    planRestMessage: byId('plan-rest-message'),
    planPrLabel: byId('plan-pr-label'),
    planNote: byId('plan-note'),
    planSubmit: byId('plan-submit'),
    planHint: byId('plan-hint'),
    planRows: byId('plan-rows'),
    plansEmpty: byId('plans-empty'),
  };

  const state = { token: '', data: null, busy: false, prefilled: false, localStatus: null };

  /** 失敗を「コード + HTTP ステータス」で持ち回す（表示文は errorText が決める） */
  class AdminError extends Error {
    constructor(code, status) {
      super(code);
      this.code = code;
      this.status = status;
    }
  }

  /* --- 小物 --- */

  function sessionRead() {
    try {
      return global.sessionStorage.getItem(TOKEN_KEY) || '';
    } catch (error) {
      return ''; // プライベートモード等で使えなくても動く（そのタブ内だけ未接続）
    }
  }

  function sessionWrite(value) {
    try {
      if (value) global.sessionStorage.setItem(TOKEN_KEY, value);
      else global.sessionStorage.removeItem(TOKEN_KEY);
    } catch (error) {
      /* 保存できなくても、このタブのメモリには載っている */
    }
  }

  function jstLabel(iso) {
    const ms = Date.parse(String(iso || ''));
    if (!Number.isFinite(ms)) return '';
    if (noticeTime && typeof noticeTime.jstDateTimeLabel === 'function') {
      return noticeTime.jstDateTimeLabel(ms);
    }
    return isoToJstInput(ms).replace('T', ' ');
  }

  function showError(message) {
    ui.error.textContent = message;
    ui.error.hidden = false;
  }

  function clearError() {
    ui.error.textContent = '';
    ui.error.hidden = true;
  }

  function setResult(message) {
    ui.result.textContent = message;
  }

  function setWarnings(list) {
    const items = (list || []).filter((line) => typeof line === 'string' && line.trim());
    ui.warnings.replaceChildren(
      ...items.map((line) => {
        const li = document.createElement('li');
        li.textContent = line;
        return li;
      })
    );
    ui.warnings.hidden = items.length === 0;
  }

  function setBusy(busy) {
    state.busy = busy;
    for (const button of ui.maintenanceForm.querySelectorAll('button')) button.disabled = busy;
    ui.planSubmit.disabled = busy;
    ui.refresh.disabled = busy;
  }

  function setConn(text) {
    ui.conn.textContent = text;
  }

  /**
   * トークン欄の下の 1 行を描く（伏字＋読み込み元だけ。値は絶対に入れない）。
   * 中継のときは `/local/status` の結果、素の HTML のときは保存済みかどうか。
   */
  function renderTokenStatus() {
    if (!ui.tokenStatus) return;
    ui.tokenStatus.textContent =
      LOCAL_PROXY === true
        ? tokenStatusLabel(state.localStatus, state.token, true)
        : tokenStatusLabel(null, state.token, false);
    // 保存済みの値は入力欄に書き戻さない（伏字のままでも DOM に置かない）
    ui.token.placeholder = state.token ? `${TOKEN_MASK}（このタブに保存済み。入れ直すときだけ入力）` : '';
  }

  /**
   * 中継サーバーがトークンを読めているか（`{ tokenConfigured, tokenSource }`）だけ聞く。
   * 値は返らないので、失敗しても「未設定」と表示するだけ（接続自体は試す）。
   */
  async function loadLocalStatus() {
    if (LOCAL_PROXY !== true) return null;
    try {
      const response = await global.fetch('/local/status', {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      state.localStatus = response.ok ? await response.json() : null;
    } catch (error) {
      state.localStatus = null;
    }
    renderTokenStatus();
    return state.localStatus;
  }

  /** API 呼び出し（失敗は AdminError で投げる） */
  async function api(method, payload) {
    // トークンが無いときは Authorization を付けない
    // （ローカル中継がサーバー側で付ける。空の `Bearer ` を送ると意図が伝わらない）
    const headers = authHeaders(state.token);
    const init = { method, headers, cache: 'no-store' };
    if (payload) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }
    let response;
    try {
      response = await fetch(ENDPOINT, init);
    } catch (error) {
      throw new AdminError('network', 0);
    }
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (response.ok && data && data.ok) return data;
    const code = data && typeof data.error === 'string' ? data.error : '';
    throw new AdminError(code, response.status);
  }


  /* --- 描画 --- */

  function kindText(kind) {
    if (kind === 'rest') return '休止';
    if (kind === 'script') return '台本';
    return 'テーマ';
  }

  function planSummary(plan) {
    if (!plan) return '';
    if (plan.kind === 'theme') return plan.theme || '（お題なし）';
    if (plan.kind === 'rest') return plan.message || '（休止・既定文）';
    return '（台本）';
  }

  /** 枠のプルダウンを描く（選択中の値は可能な限り残す） */
  function fillSlotSelect(select, slots, nowMs) {
    const previous = select.value;
    select.replaceChildren(
      ...slots.map((slot) => {
        const option = document.createElement('option');
        option.value = slot.slot;
        option.textContent = `${slot.label}｜${describeSlot(slot, nowMs)}`;
        return option;
      })
    );
    if (previous && slots.some((slot) => slot.slot === previous)) {
      select.value = previous;
    } else if (slots.length > 1) {
      // 既定は「次の枠」（今の枠は生成済みのことが多い）
      select.value = slots[1].slot;
    }
  }

  /** 配信キューを描く（いまの枠から順に、状態・予約内容・残り時間） */
  function renderQueue(data) {
    const rows = queueRows(data);
    ui.queueBody.replaceChildren(
      ...rows.map((item) => {
        const row = document.createElement('tr');
        if (item.current) row.className = 'current-row';

        const slotCell = document.createElement('td');
        slotCell.className = 'nowrap';
        slotCell.textContent = item.label;
        if (item.current) {
          const tag = document.createElement('span');
          tag.className = 'muted';
          tag.textContent = ' ← いま';
          slotCell.appendChild(tag);
        }
        row.appendChild(slotCell);

        const statusCell = document.createElement('td');
        statusCell.className = 'nowrap';
        const badge = document.createElement('span');
        badge.className = `badge${item.tone && item.tone !== 'empty' ? ` ${item.tone}` : ''}`;
        badge.textContent = item.statusText;
        statusCell.appendChild(badge);
        if (typeof item.progress === 'number') {
          const bar = document.createElement('div');
          bar.className = 'progress';
          bar.setAttribute('role', 'img');
          bar.setAttribute('aria-label', `${item.label} は ${item.progress}% 経過`);
          const fill = document.createElement('span');
          fill.style.width = `${item.progress}%`;
          bar.appendChild(fill);
          statusCell.appendChild(bar);
        }
        row.appendChild(statusCell);

        const planCell = document.createElement('td');
        planCell.textContent = item.planText || '';
        row.appendChild(planCell);

        const noteCell = document.createElement('td');
        noteCell.className = 'nowrap muted';
        noteCell.textContent = item.note || '';
        row.appendChild(noteCell);

        return row;
      })
    );
    ui.queueEmpty.hidden = rows.length > 0;
  }

  function renderPlans(data) {
    const plans = data.plans || [];
    ui.planRows.replaceChildren(
      ...plans.map((plan) => {
        const row = document.createElement('tr');

        const slotCell = document.createElement('td');
        slotCell.className = 'nowrap';
        slotCell.textContent = plan.label;
        row.appendChild(slotCell);

        const kindCell = document.createElement('td');
        kindCell.className = 'nowrap';
        kindCell.textContent = kindText(plan.kind);
        row.appendChild(kindCell);

        const contentCell = document.createElement('td');
        const head = document.createElement('div');
        head.textContent = planSummary(plan);
        contentCell.appendChild(head);
        if (plan.brief) {
          const brief = document.createElement('div');
          brief.className = 'muted';
          brief.textContent = plan.brief;
          contentCell.appendChild(brief);
        }
        if (plan.note) {
          const note = document.createElement('div');
          note.className = 'muted';
          note.textContent = `メモ: ${plan.note}`;
          contentCell.appendChild(note);
        }
        row.appendChild(contentCell);

        const actionCell = document.createElement('td');
        actionCell.className = 'nowrap';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '取り消す';
        button.addEventListener('click', () => cancelPlan(plan));
        actionCell.appendChild(button);
        row.appendChild(actionCell);

        return row;
      })
    );
    ui.plansEmpty.hidden = plans.length > 0;
  }

  function render(data) {
    state.data = data;
    const status = describeStatus(data);
    ui.statusBadge.textContent = status.label;
    ui.statusBadge.className = `badge${status.tone ? ` ${status.tone}` : ''}`;

    const maintenance = data.maintenance || {};
    ui.statusNote.textContent = maintenance.active
      ? `解除予定: ${maintenance.untilLabel || 'なし（手動で解除するまで）'}`
      : '';

    const current = (data.slots || [])[0] || null;
    ui.currentSlot.textContent = current
      ? `${current.label}（${describeSlot(current, data.nowMs)}）`
      : '—';
    ui.maintenanceView.textContent = maintenance.active
      ? `停止中（${maintenance.untilLabel ? `${maintenance.untilLabel} に再開予定` : '無期限'}）`
      : '稼働中';
    ui.messageView.textContent = maintenance.message || '（既定文）';
    ui.updated.textContent = `${data.nowLabel} 時点の状態`;

    if (!state.prefilled) {
      // 初回だけ「いまの値」を入れる（打ちかけの入力を消さない）
      ui.maintenanceMessage.value = maintenance.message || '';
      state.prefilled = true;
    }

    fillSlotSelect(ui.planSlot, data.slots || [], data.nowMs);
    fillSlotSelect(ui.untilSlot, data.slots || [], data.nowMs);
    renderQueue(data);
    renderPlans(data);
    syncMaintenanceFields();
    syncPlanFields();
    updatePlanHint();
  }


  /* --- 画面の連動（入力に応じた出し分け） --- */

  function syncMaintenanceFields() {
    const mode = ui.untilMode.value;
    ui.untilSlotField.hidden = mode !== 'slot';
    ui.untilCustomField.hidden = mode !== 'custom';
    updateUntilNote();
  }

  function updateUntilNote() {
    const mode = ui.untilMode.value;
    if (mode === 'none') {
      ui.untilNote.textContent =
        '解除予定を出しません（解除するまで止まったままです）。お客様の画面には再開時刻が「分かり次第」と出ます。';
      return;
    }
    if (mode === 'slot') {
      const iso = jstInputToIso(ui.untilSlot.value);
      ui.untilNote.textContent = iso
        ? `「${jstLabel(iso)}」から通常に戻します（その枠の音声が用意できている場合）。`
        : '再開する枠を選んでください。';
      return;
    }
    const iso = jstInputToIso(ui.untilCustom.value);
    ui.untilNote.textContent = iso
      ? `「${jstLabel(iso)}」から通常に戻します。枠の頭（毎時 00 分）に合わせるのがおすすめです。`
      : '再開する日時（JST）を入れてください。';
  }

  function currentKind() {
    const checked = ui.planForm.querySelector('input[name="plan-kind"]:checked');
    return checked ? checked.value : 'theme';
  }

  function syncPlanFields() {
    const isRest = currentKind() === 'rest';
    ui.planThemeField.hidden = isRest;
    ui.planBriefField.hidden = isRest;
    ui.planRestMessageField.hidden = !isRest;
  }

  function selectedSlot() {
    const data = state.data;
    if (!data || !Array.isArray(data.slots)) return null;
    return data.slots.find((slot) => slot.slot === ui.planSlot.value) || null;
  }

  function updatePlanHint() {
    const slot = selectedSlot();
    if (!slot || !state.data) {
      ui.planHint.textContent = '枠を選ぶと、その枠の状態が出ます。';
      return;
    }
    const notes = [`この枠は「${describeSlot(slot, state.data.nowMs)}」。`];
    if (slot.isSponsor) {
      notes.push('案件枠なので、ここに登録しても枠プランは使われません。');
    } else if (slot.ready) {
      notes.push('音声が用意済みなので、お題を入れても反映されません。');
    } else {
      notes.push('生成は毎時 10 分。枠の 1 時間前までに登録すると確実です。');
    }
    if (slot.plan) notes.push(`いまの予約: ${kindText(slot.plan.kind)} / ${planSummary(slot.plan)}`);
    ui.planHint.textContent = notes.join('');
  }

  /* --- 操作 --- */

  async function load() {
    if (!canConnect(state.token, LOCAL_PROXY)) {
      setConn(connectionNote('', LOCAL_PROXY));
      return;
    }
    clearError();
    try {
      const data = await api('GET');
      render(data);
      setConn(connectionNote(state.token, LOCAL_PROXY));
    } catch (error) {
      if (error.status === 401) {
        resetView();
        if (LOCAL_PROXY && !state.token) {
          // サーバー側が付けたトークンが本番に受け付けられていない（値の写し間違い・未設定）
          setConn(
            'ローカル中継のトークンが受け付けられません（.env / .dev.vars の INTERNAL_TOKEN を確認してください）。'
          );
        } else {
          state.token = '';
          sessionWrite('');
          ui.token.value = '';
          renderTokenStatus();
          setConn('未接続です（トークンが一致しませんでした）。');
        }
      }
      showError(errorText(error.code, error.status));
    }
  }

  /** 書き込み（成功したら true）。共通の後始末をここに集める */
  async function apply(payload, okText) {
    if (!canConnect(state.token, LOCAL_PROXY)) {
      showError(errorText('not_connected'));
      return false;
    }
    clearError();
    setWarnings([]);
    setBusy(true);
    try {
      const data = await api('POST', payload);
      render(data);
      setResult(`${okText}（${data.nowLabel}）`);
      setWarnings(data.warnings);
      return true;
    } catch (error) {
      showError(errorText(error.code, error.status));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submitMaintenance(mode) {
    const built = buildMaintenancePayload({
      mode,
      message: ui.maintenanceMessage.value,
      untilMode: ui.untilMode.value,
      untilSlot: ui.untilSlot.value,
      untilCustom: ui.untilCustom.value,
    });
    if (!built.ok) {
      showError(errorText(built.error));
      return;
    }
    if (mode === 'off' && !confirm('停止を解除して、通常の配信に戻します。よろしいですか？')) return;
    await apply(
      built.payload,
      mode === 'off'
        ? '停止を解除しました'
        : mode === 'on'
          ? '停止（中断）しました'
          : '再開予定を更新しました'
    );
  }

  async function cancelPlan(plan) {
    if (!confirm(`${plan.label} の予約（${kindText(plan.kind)}）を取り消します。よろしいですか？`)) return;
    await apply({ action: 'cancel-plan', slot: plan.slot }, '予約を取り消しました');
  }

  async function submitPlan() {
    const kind = currentKind();
    const built = buildPlanPayload({
      slot: ui.planSlot.value,
      kind,
      theme: ui.planTheme.value,
      brief: ui.planBrief.value,
      message: ui.planRestMessage.value,
      prLabel: ui.planPrLabel.value,
      note: ui.planNote.value,
    });
    if (!built.ok) {
      showError(errorText(built.error));
      return;
    }
    const done = await apply(
      built.payload,
      kind === 'rest' ? 'この枠を休止にしました' : 'テーマを登録しました'
    );
    if (done) {
      // 二重登録を防ぐため、内容は消す（枠はそのまま）
      ui.planTheme.value = '';
      ui.planBrief.value = '';
      ui.planNote.value = '';
    }
  }


  /* --- 起動 --- */

  /** 未接続の見た目に戻す（トークンを忘れたとき・401 のとき） */
  function resetView() {
    state.data = null;
    state.prefilled = false;
    setResult('');
    setWarnings([]);
    clearError();
    ui.statusBadge.textContent = '未接続';
    ui.statusBadge.className = 'badge';
    ui.statusNote.textContent = '';
    ui.currentSlot.textContent = '—';
    ui.maintenanceView.textContent = '—';
    ui.messageView.textContent = '—';
    ui.updated.textContent = '—';
    ui.queueBody.replaceChildren();
    ui.queueEmpty.hidden = false;
    ui.planRows.replaceChildren();
    ui.plansEmpty.hidden = false;
    ui.planHint.textContent = '';
    ui.untilNote.textContent = '';
  }

  ui.tokenForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const typed = ui.token.value.trim();
    // 欄が空なら、このタブに保存したトークンをそのまま使う（伏字の値を書き戻さないため）
    const token = typed || state.token;
    // ローカル中継（admin.bat）は空のままで接続できる（トークンはサーバー側）
    if (!token && LOCAL_PROXY !== true) {
      showError('トークンを入れてください');
      return;
    }
    state.token = token;
    if (typed) sessionWrite(typed);
    // 貼った値はすぐ欄から消す（伏せ字のまま画面に残さない）
    ui.token.value = '';
    renderTokenStatus();
    clearError();
    load();
  });

  ui.forget.addEventListener('click', () => {
    state.token = '';
    sessionWrite('');
    ui.token.value = '';
    renderTokenStatus();
    resetView();
    if (LOCAL_PROXY === true) {
      // 中継がサーバー側のトークンを使うので、消したあともそのまま繋がる
      setConn('欄のトークンを消しました（ローカル中継なので、このまま接続できます）。');
      load();
      return;
    }
    setConn(connectionNote('', LOCAL_PROXY));
  });

  ui.refresh.addEventListener('click', () => load());

  ui.maintenanceForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = event.submitter;
    const mode = button && button.dataset ? button.dataset.maintenanceMode : '';
    submitMaintenance(mode);
  });

  ui.planForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submitPlan();
  });

  ui.untilMode.addEventListener('change', syncMaintenanceFields);
  ui.untilSlot.addEventListener('change', updateUntilNote);
  ui.untilCustom.addEventListener('input', updateUntilNote);
  ui.planSlot.addEventListener('change', updatePlanHint);
  for (const radio of ui.planForm.querySelectorAll('input[name="plan-kind"]')) {
    radio.addEventListener('change', syncPlanFields);
  }

  // 画面を開いている間だけ、60 秒ごとに状態を取り直す（別の人の操作も見える）
  global.setInterval(() => {
    if (!canConnect(state.token, LOCAL_PROXY) || state.busy) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    load();
  }, REFRESH_MS);

  state.token = sessionRead();
  renderTokenStatus();
  if (state.token) {
    // 保存した値は入力欄に書き戻さない（placeholder と伏字の 1 行だけ）
    setConn('このタブに保存したトークンで接続します…');
    load();
  } else if (LOCAL_PROXY === true) {
    // admin.bat から開いたとき: トークンはサーバー側（.dev.vars / .env）が付ける
    setConn('ローカル中継で接続します（トークンはサーバー側 = .dev.vars / .env）…');
    // 読み込み元（.env か .dev.vars か）だけ聞いて、伏字の 1 行に出す
    loadLocalStatus();
    load();
  } else {
    setConn(connectionNote('', LOCAL_PROXY));
  }
})(typeof window !== 'undefined' ? window : globalThis);

