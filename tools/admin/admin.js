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
  /** 回キーは分単位: `YYYY-MM-DDTHH:MM`（配信は 30 分の枠で区切らない） */
  const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

  const MAX_MESSAGE = 200;
  const MAX_THEME = 200;
  const MAX_BRIEF = 500;
  const MAX_PR_LABEL = 60;
  const MAX_NOTE = 200;
  /** 一字一句の台本（kind='script'）の上限。API 側の MAX_SCRIPT_TEXT_LEN と揃える */
  const MAX_SCRIPT_TEXT = 2000;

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
   * 一字一句の台本（`script_text`）用の整形。`cleanText` と違って **改行は残す**。
   * API（functions/internal/admin.ts の scriptField）と同じ規則にそろえる:
   * 改行コードを \n に、行内の連続空白は 1 つ、行頭行末は削る、空行 3 つ以上は 1 つ。
   */
  function cleanScriptText(value, max) {
    const text = String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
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
    // 「まもなく開始」は再生予定（サーバーのプレイヘッドの開始時刻）が近いとき。
    // 再生予定が無い古いサーバーは枠の頭（startMs）をそのまま目安にする。
    const startRef =
      typeof slot.airStartMs === 'number' && slot.airStartMs > 0
        ? slot.airStartMs
        : typeof slot.startMs === 'number'
          ? slot.startMs
          : NaN;
    const soon =
      typeof nowMs === 'number' && Number.isFinite(startRef) && startRef - nowMs < 30 * 60 * 1000;
    if (soon && !slot.ready) parts.push('まもなく開始');
    return parts.join('・');
  }

  /**
   * 「いまの状態」タブの 1 行（いま流している回）。
   *
   * 枠の頭（30 分）ではなく**実際に流し始めた時刻**（`data.air.startMs`）〜 終わり
   * （`endMs`）を出す。`data.air` を返さない古いサーバーは、いまの枠（`slots[0]`）の
   * 枠の頭で見る（従来どおり）。
   */
  function currentSlotText(data) {
    const air = data && data.air ? data.air : null;
    const status = air && typeof air.status === 'string' ? air.status : '';
    if (status === 'maintenance') return '停止中';
    if (status === 'pending') return '準備中（いま流せる回がありません）';
    if (air && air.slot) {
      const startMs = typeof air.startMs === 'number' && air.startMs > 0 ? air.startMs : 0;
      const endMs = typeof air.endMs === 'number' && air.endMs > 0 ? air.endMs : 0;
      const kind =
        status === 'paused' || air.kind === 'rest'
          ? '休止'
          : air.kind === 'sponsor'
            ? '案件'
            : '通常配信';
      if (startMs) {
        const range = endMs
          ? `${jstShortDateTime(startMs)} 〜 ${jstClock(endMs)}`
          : `${jstShortDateTime(startMs)} 〜`;
        return `${range}（${kind}）`;
      }
    }
    const slot = (data && Array.isArray(data.slots) ? data.slots[0] : null) || null;
    return slot ? `${slot.label}（${describeSlot(slot, data && data.nowMs)}）` : '—';
  }

  /**
   * 配信状況の見出し（停止中／配信中／休止中／準備中）。
   * サーバーのプレイヘッド（`data.air`）を見る＝いま流している回の種類で決まる
   * （壁時計の枠や `slots[0]` の状態ではない）。`air` を返さない古いサーバーは
   * いまの枠（`slots[0]`）で見る。
   */
  function describeStatus(data) {
    if (data && data.maintenance && data.maintenance.active) return { label: '停止中', tone: 'stop' };
    // テストモードは表の公開ページだけ入店不可（配信は裏で続いているため air は live のまま）
    if (data && data.testMode && data.testMode.active) return { label: 'テスト中', tone: 'stop' };
    const air = data && data.air ? data.air : null;
    if (air && typeof air.status === 'string') {
      if (air.status === 'live') return { label: '配信中', tone: 'live' };
      if (air.status === 'paused') return { label: '休止中', tone: 'stop' };
      if (air.status === 'pending') return { label: '準備中', tone: '' };
      return { label: '停止中', tone: 'stop' };
    }
    const slots = data && Array.isArray(data.slots) ? data.slots : [];
    if (!slots.length) return { label: '不明', tone: '' };
    const current = slots[0];
    if (current.plan && current.plan.kind === 'rest') return { label: '休止中', tone: 'stop' };
    if (current.ready) return { label: '配信中', tone: 'live' };
    return { label: '準備中', tone: '' };
  }

  /**
   * 自動生成の状態を 1 行で（いまの状態カードと停止カードの両方に出す）。
   *
   *   - paused             人が「自動生成を止める」を押している（期限なし）
   *   - blocked && !paused クォータ枯渇の自動停止（generation_hold_until の期限内）
   *   - それ以外           稼働中
   */
  function describeGeneration(generation) {
    const gen = generation || {};
    if (gen.paused === true) {
      return '停止中（新しい台本を作りません。公開と配信はそのまま）';
    }
    if (gen.blocked === true) {
      const until = gen.holdLabel ? ` ${gen.holdLabel} まで` : '';
      return `停止中（クォータ枯渇のため${until}。解除予定を過ぎると自動で再開します）`;
    }
    return '稼働中（毎時 10 分・40 分に、1 時間先まで＝2 枠先まで用意します）';
  }

  /**
   * テストモードの状態を 1 行で（いまの状態カードと停止カードの両方に出す）。
   *
   *   - テスト中         公開ページは入店不可・裏では台本づくりと配信を通常どおり
   *   - 停止が優先       停止（maintenance）を押している間（解除するとテストモードに戻る）
   *   - それ以外         通常（テストモードではない）
   */
  function describeTestMode(testMode, maintenance) {
    if (!(testMode && testMode.active === true)) {
      if (maintenance && maintenance.active === true) {
        return '停止中（テストモードではありません。「テストモードを始める」で停止を解除して切り替えられます）';
      }
      return '通常（テストモードではありません）';
    }
    if (maintenance && maintenance.active === true) {
      return '停止中（停止が優先されています。解除するとテストモードに戻ります）';
    }
    return 'テスト中（公開ページは入店不可・裏では台本づくりと配信を通常どおり続けています）';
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

  /**
   * 自動生成の停止ペイロード（mode: 'on' | 'off'）。
   * 公開の停止（`maintenance`）とは独立した切り替えで、`maintenance` とは別の action を送る。
   * `off` はクォータ枯渇の自動停止（generation_hold_until）も消す。
   */
  function buildGenerationPayload(mode) {
    if (mode !== 'on' && mode !== 'off') return { ok: false, error: 'invalid_mode' };
    return { ok: true, payload: { action: 'generation', mode } };
  }

  /**
   * テストモードのペイロード（mode: 'on' | 'off'）。
   * 表の公開ページだけ入店不可にし、生成・配信は通常どおり続ける
   * （公開の停止 `maintenance` とは別の action。停止が優先される）。
   */
  function buildTestModePayload(mode) {
    if (mode !== 'on' && mode !== 'off') return { ok: false, error: 'invalid_mode' };
    return { ok: true, payload: { action: 'test-mode', mode } };
  }

  /** 枠プランの操作ペイロード（kind: 'theme' | 'script' | 'rest'） */
  function buildPlanPayload(input) {
    const slot = String((input && input.slot) || '').trim();
    if (!SLOT_PATTERN.test(slot)) return { ok: false, error: 'invalid_slot' };

    const kind = input.kind === 'rest' ? 'rest' : input.kind === 'script' ? 'script' : 'theme';
    const payload = {
      action: 'plan',
      slot,
      kind,
      theme: cleanText(input.theme, MAX_THEME),
      brief: cleanText(input.brief, MAX_BRIEF),
      scriptText: cleanScriptText(input.scriptText, MAX_SCRIPT_TEXT),
      message: cleanText(input.message, MAX_MESSAGE),
      prLabel: cleanText(input.prLabel, MAX_PR_LABEL),
      note: cleanText(input.note, MAX_NOTE),
    };

    if (kind === 'theme') {
      if (!payload.theme) return { ok: false, error: 'theme_required' };
      payload.message = null;
      payload.scriptText = null;
    } else if (kind === 'script') {
      // 一字一句の台本は本文がすべて。お題・ねらい・休止文は使わない
      if (!payload.scriptText) return { ok: false, error: 'script_text_required' };
      payload.theme = null;
      payload.brief = null;
      payload.message = null;
    } else {
      // 休止は「お題」も「PR 表記」も使わない
      payload.theme = null;
      payload.brief = null;
      payload.scriptText = null;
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
    invalid_slot: '日時の指定が不正です（YYYY-MM-DDTHH:MM）',
    slot_in_past: 'その時刻はもう過ぎています。先の時刻を選んでください',
    slot_too_far: '31 日より先の枠には登録できません',
    invalid_kind: '種類の指定が不正です',
    theme_required: 'お題を入れてください',
    script_text_required: '台本を入れてください（一字一句の台本は本文が必須です）',
    slot_started: 'その枠はもう始まっています。配信中の枠は消せません（配信済みはアーカイブに残ります）',
    sponsor_slot: 'この枠は案件枠（固定音声）です。台本は消せません',
    not_found: 'この枠にはまだ台本がありません（生成前か、すでに消しています）',
    invalid_value: '入力が長すぎるか、使えない文字が入っています',
    invalid_until: '再開予定の日時を読み取れません（過去の日時は指定できません）',
    until_required: '再開予定の日時を入れてください',
    invalid_json: 'リクエストを作れませんでした',
    database_not_configured: 'D1 が設定されていません（wrangler.toml を確認）',
    internal_error: 'サーバー側で失敗しました。少し置いて再度お試しください',
    rate_limited: '操作が多すぎます。少し待ってからお試しください',
    too_many_slots: '一度に読み込める台本の数が多すぎます（選ぶ本数を減らしてください）',
    network: 'つながりませんでした（通信環境を確認してください）',
    local_token_missing: 'ローカル中継のトークンが未設定です（.env / .dev.vars の INTERNAL_TOKEN）',
    upstream_unreachable: '本番 API に届きませんでした（通信環境と本番ホスト名を確認してください）',
    upstream_timeout: '本番 API の応答がありませんでした。少し置いて再度お試しください',
    upstream_unset: 'ローカル中継の接続先が未設定です（PRODUCTION_HOST を確認してください）',
    forbidden_origin: 'この画面のオリジンからは操作できません（admin.bat から開き直してください）',
    host_not_allowed: 'ローカル中継は 127.0.0.1 / localhost からのみ使えます',
    local_only: 'ローカル中継は、この PC からだけ使えます',
    // 配信キューの「作成」（POST /local/generate）
    github_token_missing:
      'GITHUB_DISPATCH_TOKEN が未設定です（.env に入れて admin.bat を起動し直してください）',
    github_config_invalid: '中継の GitHub 設定が不正です（GITHUB_REPO / GITHUB_WORKFLOW / GITHUB_REF）',
    github_unauthorized:
      'GitHub のトークンが拒否されました（GITHUB_DISPATCH_TOKEN の権限 = Actions: Read and write を確認してください）',
    github_not_found: 'ワークフローが見つかりません（GITHUB_REPO / GITHUB_WORKFLOW を確認してください）',
    github_unprocessable: 'この枠は GitHub に受け付けられませんでした（枠の指定を確認してください）',
    github_timeout: 'GitHub の応答がありませんでした。少し置いて再度お試しください',
    github_unreachable: 'GitHub に届きませんでした（通信環境を確認してください）',
    github_dispatch_failed: 'GitHub Actions を起こせませんでした（少し置いて再度お試しください）',
    dispatch_too_frequent:
      'たった今この枠の生成を開始しました。数分待ってから、この行の状態を確認してください',
  };

  /** エラーコード（HTTP ステータスも見る）→ 表示文 */
  function errorText(code, status) {
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (status === 401) return ERROR_TEXT.unauthorized;
    if (status === 429) return ERROR_TEXT.rate_limited;
    if (status === 0) return ERROR_TEXT.network;
    return `${ERROR_TEXT.internal_error}（${code || status || 'unknown'}）`;
  }

  /**
   * 429 のときに待つ時間（ms）。`Retry-After`（秒）をそのまま使う。
   * 読めない・0 以下なら 1 秒。待ちすぎないよう上限は 61 秒（制限の窓は 60 秒）。
   */
  function rateLimitWaitMs(retryAfter) {
    const seconds = Number(String(retryAfter ?? '').trim());
    if (!Number.isFinite(seconds) || seconds <= 0) return 1000;
    return Math.min(61_000, Math.max(1000, Math.ceil(seconds) * 1000));
  }

  /* ---------------------------------------------------------
   * 配信キュー（いまの枠から時間ごとに消化していく並び）
   * ------------------------------------------------------- */

  /** ms を「1時間5分」「12分」「まもなく」の形にする */
  function durationText(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 60000));
    if (total < 1) return 'まもなく';
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    if (!hours) return `${minutes}分`;
    return minutes ? `${hours}時間${minutes}分` : `${hours}時間`;
  }

  /** 秒 → 尺の表示（「45秒」「25分」「1時間5分」）。読めなければ '' */
  function durationLabel(seconds) {
    const sec = Number(seconds);
    if (!Number.isFinite(sec) || sec <= 0) return '';
    if (sec < 60) return `${Math.round(sec)}秒`;
    return durationText(sec * 1000);
  }

  /** epoch ms → JST の時刻「10:35」（端末のタイムゾーンは使わない） */
  function jstClock(ms) {
    if (!Number.isFinite(ms)) return '';
    const jst = new Date(ms + JST_OFFSET_MS);
    const pad = (num) => String(num).padStart(2, '0');
    return `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`;
  }

  /** epoch ms → JST の「12/8 10:35」（日付つき。24 時間先まで跨ぐので日付を出す） */
  function jstShortDateTime(ms) {
    if (!Number.isFinite(ms)) return '';
    const jst = new Date(ms + JST_OFFSET_MS);
    const pad = (num) => String(num).padStart(2, '0');
    return (
      `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ` +
      `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`
    );
  }

  /**
   * いま流している回（`data.air`）。`/api/current` と同じプレイヘッド判定の結果で、
   * 画面の一番上に出す「いま配信中」の表示に使う（DOM は触らない）。
   *
   *   live        … 台本か案件の回を再生中
   *   paused      … 休止（rest）の回を再生中（時間だけ使う）
   *   pending     … 次に流せる回がまだ無い（準備中。`waitingLabel` の枠から用意する）
   *   maintenance … 停止中
   *
   * 経過・残り・進行度は枠の頭ではなく、実際に流し始めた時刻（`startMs`）から数える。
   * 表示名（`label`）も同じく実際の開始〜終わり（`12/8 09:12 〜 09:32`）。
   * `air.label`（枠の見出し）は開始時刻が分からない古いサーバーのときだけ使う。
   */
  function describeAir(data) {
    const air = data && data.air ? data.air : null;
    const status = air && typeof air.status === 'string' ? air.status : '';
    if (status === 'maintenance') {
      return {
        status: 'maintenance',
        tone: 'stop',
        heading: '停止中',
        label: '',
        kindText: '',
        range: '',
        elapsedText: '',
        remainText: '',
        progress: null,
        note: '配信を止めています（停止カードの「解除」で再開します）。',
      };
    }
    if (status === 'pending') {
      const next = air && typeof air.waitingLabel === 'string' ? air.waitingLabel : '';
      return {
        status: 'pending',
        tone: 'pending',
        heading: '準備中',
        label: '',
        kindText: '',
        range: '',
        elapsedText: '',
        remainText: '',
        progress: null,
        note: next
          ? `いま流せる回がありません（${next} の枠から用意でき次第始めます）。`
          : 'いま流せる回がありません（台本ができると始まります）。',
      };
    }
    if (!air || !air.slot) {
      return {
        status: '',
        tone: '',
        heading: '不明',
        label: '',
        kindText: '',
        range: '',
        elapsedText: '',
        remainText: '',
        progress: null,
        note: '再生位置を読めませんでした。',
      };
    }

    const paused = status === 'paused' || air.kind === 'rest';
    const startMs = typeof air.startMs === 'number' && air.startMs > 0 ? air.startMs : 0;
    const endMs = typeof air.endMs === 'number' && air.endMs > 0 ? air.endMs : 0;
    const totalMs = endMs > startMs ? endMs - startMs : 0;
    const elapsedSec = Number(air.elapsedSec) >= 0 ? Number(air.elapsedSec) : 0;
    const elapsedMs = totalMs ? Math.min(totalMs, Math.max(0, elapsedSec * 1000)) : 0;
    // 表示名は回キーの見出し（`air.label`）ではなく実際に流し始めた時刻から
    // （`12/8 09:12 〜 09:32`）。開始時刻が分からない古いサーバーだけ見出しに戻す
    const range = startMs && endMs ? `${jstClock(startMs)} 〜 ${jstClock(endMs)}` : '';
    const label = startMs
      ? range
        ? `${jstShortDateTime(startMs)} 〜 ${jstClock(endMs)}`
        : `${jstShortDateTime(startMs)} 〜`
      : air.label || air.slot || '';
    return {
      status: paused ? 'paused' : 'live',
      tone: paused ? 'stop' : 'live',
      heading: paused ? '休止中' : air.kind === 'sponsor' ? '案件を配信中' : '配信中',
      label,
      kindText: paused ? '休止' : air.kind === 'sponsor' ? '案件' : '通常配信',
      range,
      elapsedText: totalMs ? timecode(elapsedSec) : '',
      remainText: totalMs ? `残り ${durationText(totalMs - elapsedMs)}` : '',
      progress: totalMs ? Math.round((elapsedMs / totalMs) * 100) : null,
      note: paused ? '休止の枠です（時間だけ使って次へ進みます）。' : '',
    };
  }

  /**
   * 1 行ぶんのキュー行（開始予定時刻・状態・予約内容・尺・残り・進行度）。
   *
   * 並びと開始予定時刻は**サーバーのプレイヘッド**（`/api/current` と同じ判定）が決める。
   * 各行の `airStartMs` / `airEndMs` / `airing` をそのまま使い、画面では枠の頭から
   * 逆算し直さない（尺の積み上げ・生成の遅れはサーバー側で反映済み）。
   * `airStartMs` が無い行（音声がまだ無い予約など）は開始予定が「未定」。
   * 予約の枠（内部キー）は行に出さず、`settingLabel` に残して title でだけ
   * 読ませる（シナリオの尺は回ごとに違い、開始予定は尺の積み上げで決まるので、
   * 予約キーを時刻として見せない）。
   */
  function queueRow(slot, context) {
    const { nowMs = 0 } = context || {};
    const plan = slot.plan || null;
    const startMs = typeof slot.startMs === 'number' ? slot.startMs : 0;
    const airing = slot.airing === true;
    const airStartMs =
      typeof slot.airStartMs === 'number' && slot.airStartMs > 0 ? slot.airStartMs : 0;
    const airEndMs = typeof slot.airEndMs === 'number' && slot.airEndMs > 0 ? slot.airEndMs : 0;
    const beyondHorizon = slot.beyondHorizon === true;
    /** 開始予定時刻が決まっている回か（サーバーの区分・再生中の回・再生予定あり） */
    const scheduled = slot.scheduled === true || airStartMs > 0;
    /**
     * 未定の行に残す予約の枠（内部キー。`slot_plans.target_slot`）。
     * 実際の開始時刻は尺の積み上げで決まるので、行には出さず
     * `title`（マウスを載せたときだけ）で読めるようにする。
     */
    const settingLabel = !scheduled && startMs > 0 ? `予約枠 ${jstShortDateTime(startMs)}` : '';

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
      statusText = airing ? '配信中' : '待機';
    } else if (slot.logStatus === 'failed') {
      tone = 'failed';
      statusText = '生成失敗';
    } else if (slot.logStatus === 'pending') {
      tone = 'pending';
      statusText = '生成中';
    } else if (plan) {
      // 音声がまだ無い予約（テーマ・台本指定）
      tone = 'plan';
      statusText = '予約';
    }

    let planText = '';
    if (plan) {
      if (plan.kind === 'theme') planText = plan.theme || '（お題なし）';
      else if (plan.kind === 'rest') planText = plan.message || '配信しない';
      else if (plan.kind === 'script') planText = '台本指定';
    }

    // 開始予定の表示（「12/8 09:20 〜 09:30」）と注記。進行度・残りは実際に
    // 流し始めた時刻から数える。未定の行は注記に時刻を出さない（予約枠は title だけ）
    let scheduleText = '未定';
    let note = '';
    let progress = null;
    if (scheduled && airStartMs) {
      const endLabel = airEndMs ? jstClock(airEndMs) : '';
      scheduleText = endLabel
        ? `${jstShortDateTime(airStartMs)} 〜 ${endLabel}`
        : jstShortDateTime(airStartMs);
      if (airing) {
        // 尺が分かる回だけ進行度と残りを出す（分からなければ何も出さない）
        if (airEndMs > airStartMs) {
          const totalMs = airEndMs - airStartMs;
          const elapsedMs = Math.min(totalMs, Math.max(0, nowMs - airStartMs));
          progress = Math.round((elapsedMs / totalMs) * 100);
          note = `残り ${durationText(totalMs - elapsedMs)}`;
        }
      } else {
        note = nowMs >= airStartMs ? 'まもなく' : `あと ${durationText(airStartMs - nowMs)}`;
      }
    } else if (beyondHorizon) {
      note = '24時間より先';
    }

    return {
      slot: slot.slot,
      label: slot.label || slot.slot,
      tone,
      statusText,
      /** 落ちた理由（生成失敗のときだけ。1 行に切って出し、全文は title で読む） */
      failure: failureText(slot),
      planText,
      /** 開始予定の表示（「12/8 09:20 〜 09:30」。未定は「未定」） */
      scheduleText,
      /** 開始予定の注記（残り・あと 〜分・24時間より先） */
      note,
      /** 未定の行の予約枠（`予約枠 12/17 15:30`。行には出さず title でだけ読ませる） */
      settingLabel,
      progress,
      /** いま流している行（`airing` と同じ。表の強調に使う） */
      current: airing,
      /** いま流している行か（サーバーのプレイヘッド） */
      airing,
      /** 開始予定時刻が決まっている回か（false は末尾にまとめる「未定」） */
      scheduled,
      /** 24 時間より先の予約か */
      beyondHorizon,
      /**
       * 中身がある行か（生成失敗だけの行を落とすのに使う）。
       * 生成失敗は再生されずスキップされるのでキューに出さない（理由は
       * 「生成失敗の履歴」）。失敗しても台本・予約・進行中などがあれば残す。
       */
      hasContent:
        slot.ready === true ||
        Boolean(plan) ||
        slot.hasGenerated === true ||
        slot.isSponsor === true ||
        slot.logStatus === 'pending',
      /** 予約がある（「編集」で読み込む・「取消」で消す） */
      hasPlan: Boolean(plan),
      planKind: plan ? plan.kind : null,
      /** 台本がある（「台本」で読む・「消去」で作り直す） */
      hasGenerated: slot.hasGenerated === true,
      /** 生成の成否（pending / failed / done / null）。「作成」の可否に使う */
      logStatus: slot.logStatus || null,
      /** もう始まっている枠か（消去・編集の可否を出すのに使う） */
      started: Boolean(startMs) && nowMs >= startMs,
      startMs,
      ready: slot.ready === true,
      isSponsor: slot.isSponsor === true,
      /** 再生尺（秒）。分からなければ null（未定） */
      durationSec: typeof slot.durationSec === 'number' && slot.durationSec > 0 ? slot.durationSec : null,
      /** 尺の表示（「25分」。分からなければ ''） */
      durationLabel: durationLabel(slot.durationSec),
      /** 再生が始まる時刻（epoch ms。未定・24 時間より先は 0） */
      airStartMs,
      /** 再生が終わる時刻（epoch ms。未定は 0） */
      airEndMs,
      /** 再生予定の JST 時刻（「10:35」。無ければ ''） */
      airStartLabel: airStartMs ? jstClock(airStartMs) : '',
      /** 再生が終わる JST 時刻（「11:00」。無ければ ''） */
      airEndLabel: airEndMs ? jstClock(airEndMs) : '',
    };
  }

  /**
   * 生成失敗の理由（`/local/status` の `errorCode` / `errorDetail`）。
   * 1 行に切って出す（`error_detail` は生成側で 300 文字に切ってあるが、
   * 古い中継・古い DB では空なので、そのときは code だけ・無ければ「不明」）。
   */
  function failureText(slot) {
    if (!slot || slot.logStatus !== 'failed') return '';
    const detail = typeof slot.errorDetail === 'string' ? slot.errorDetail.trim() : '';
    const code = typeof slot.errorCode === 'string' ? slot.errorCode.trim() : '';
    const text = detail || code;
    if (!text) return '理由は不明（旧版の失敗）';
    const oneLine = text.replace(/\s+/g, ' ');
    return oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine;
  }

  /**
   * 生成失敗の履歴（`data.failures`）を表の行に直す（DOM を触らない純粋関数）。
   * 失敗の理由は `errorDetail` → `errorCode` の順で出し、どちらも無ければ
   * 「理由は不明（詳細なし）」と書く（旧版の失敗・履歴が空の行）。
   */
  function failureHistoryRows(data) {
    const list = data && Array.isArray(data.failures) ? data.failures : [];
    return list.map((row) => {
      const detail =
        typeof row.errorDetail === 'string' ? row.errorDetail.replace(/\s+/g, ' ').trim() : '';
      const code = typeof row.errorCode === 'string' ? row.errorCode.trim() : '';
      return {
        slot: typeof row.slot === 'string' ? row.slot : '',
        label: typeof row.label === 'string' && row.label ? row.label : String(row.slot || ''),
        at: typeof row.createdAtLabel === 'string' && row.createdAtLabel ? row.createdAtLabel : '—',
        code: code || '—',
        detail: detail || (code ? '（詳細なし）' : '理由は不明（詳細なし）'),
      };
    });
  }

  /**
   * 行の「作成」を出してよいか（まだ台本が無い・始まっていない・案件/休止でない）。
   * 押せるかどうかは、ローカル中継と GITHUB_DISPATCH_TOKEN の有無も見る（画面側）。
   */
  function canCreateSlot(item) {
    if (!item || item.started) return false;
    if (item.isSponsor || item.ready || item.hasGenerated) return false;
    if (item.planKind === 'rest') return false;
    // いま生成が走っている枠は、押しても二重になるので出さない
    if (item.logStatus === 'pending') return false;
    return true;
  }

  /**
   * 配信キュー（30 分の枠は出さない）。
   *
   * サーバーが並べた `data.queue` をそのまま使う。先頭がいま配信中で、そこから
   * **再生できる回**が開始予定時刻順（尺の積み上げ）に並び、末尾に開始予定時刻が
   * まだ決まらないもの（予約・生成中・24 時間より先）が予約した順
   * （内部キーの順）で続く。予約のキーそのものは行に出さない。
   * 並べ替えも時刻の計算も画面ではしない（`/api/current` と同じプレイヘッドの結果）。
   *
   * `queue` を返さない古いサーバーは、`data.slots` の空枠を落として
   * 同じ並び（再生予定のある回 → 未定 → 24 時間より先の予約）に組み直す。
   *
   * 生成失敗だけの枠は、`queue` を返す古いサーバーでも画面側で落とす
   * （再生されずスキップされるので、キューに残しても読む意味が無い。
   * 失敗の理由は「生成失敗の履歴」に出す）。
   */
  function queueRows(data) {
    const nowMs = data && typeof data.nowMs === 'number' ? data.nowMs : 0;
    if (data && Array.isArray(data.queue)) {
      return data.queue
        .map((row) => queueRow(row, { nowMs }))
        .filter((row) => !(row.logStatus === 'failed' && !row.hasContent));
    }
    const slots = data && Array.isArray(data.slots) ? data.slots : [];
    const scheduled = [];
    const unscheduled = [];
    for (const slot of slots) {
      const row = queueRow(slot, { nowMs });
      if (row.scheduled) scheduled.push(row);
      else if (row.hasContent) unscheduled.push(row);
    }
    const lastSlot = slots.length ? String(slots[slots.length - 1].slot || '') : '';
    const plans = data && Array.isArray(data.plans) ? data.plans : [];
    for (const plan of plans) {
      if (!plan || typeof plan.slot !== 'string' || !plan.slot) continue;
      if (lastSlot && plan.slot <= lastSlot) continue;
      unscheduled.push(queuePlanRow(plan));
    }
    return [...scheduled, ...unscheduled];
  }

  /** 24 時間より先の予約（1 行）。開始予定は未定（予約枠は title にだけ入る） */
  function queuePlanRow(plan) {
    const iso = jstInputToIso(plan.slot);
    const startMs = iso ? Date.parse(iso) : 0;
    return queueRow(
      {
        slot: plan.slot,
        startMs: Number.isFinite(startMs) && startMs > 0 ? startMs : 0,
        label: plan.label || plan.slot,
        ready: false,
        logStatus: null,
        isSponsor: false,
        // 24 時間より先の枠は API が台本の有無を返さない（生成前なので無い扱い）
        hasGenerated: false,
        airing: false,
        airStartMs: null,
        airEndMs: null,
        scheduled: false,
        beyondHorizon: true,
        plan,
      },
      {}
    );
  }

  /* ---------------------------------------------------------
   * 過去の台本（アーカイブ）
   *   API は GET ?archive=<日数>（台本の一覧・配信時間の新しい順）と
   *   GET ?script=<配信時間>（台本 1 本）。
   *   ここは「受け取ったものをどう読ませるか」だけを決める純粋関数。
   * ------------------------------------------------------- */

  /** 秒 → 「12:34」（1 時間以上は h:mm:ss） */
  function timecode(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const pad = (num) => String(num).padStart(2, '0');
    const hour = Math.floor(total / 3600);
    const minute = Math.floor(total / 60) % 60;
    const second = total % 60;
    return hour ? `${hour}:${pad(minute)}:${pad(second)}` : `${pad(minute)}:${pad(second)}`;
  }

  /** アーカイブ 1 行の状態（配信済み・案件・生成失敗・生成中・台本あり） */
  function describeArchive(row) {
    if (!row || !row.slot) return { text: '—', tone: '' };
    if (row.isSponsor) return { text: '案件', tone: 'ready' };
    if (row.logStatus === 'done') return { text: '配信済み', tone: 'live' };
    if (row.logStatus === 'failed') return { text: '生成失敗', tone: 'failed' };
    if (row.logStatus === 'pending') return { text: '生成中', tone: 'pending' };
    return { text: '台本あり', tone: 'ready' };
  }

  /**
   * アーカイブの「実配信開始（JST）」列。
   * 記録が無い古い回は API が読み込み時刻を暫定値として返すので、「（暫定）」を付ける。
   */
  function formatArchiveAirStart(row) {
    if (!row || !row.slot) return '—';
    const label = row.airStartedAtLabel || row.label || row.slot;
    return row.airStartedAtRecorded === false ? `${label}（暫定）` : label;
  }

  /** 台本 1 行の表示（属性名が無ければ speaker_id を attributes で解決し、それも無ければ ID のまま） */
  function lineText(line, names) {
    if (!line || typeof line !== 'object') return '';
    const text = typeof line.text === 'string' ? line.text : '';
    if (!text) return '';
    const map = names && typeof names === 'object' ? names : {};
    const who = String(line.attribute || map[line.speaker_id] || line.speaker_id || '');
    return who ? `${who}: ${text}` : text;
  }

  /**
   * 台本 1 本を読めるテキストにする（コピー・保存用）。
   * 行と効果音を時刻順に混ぜ、頭に配信時間・生成元・行数・出演・場面を置く。
   */
  function formatScriptText(script) {
    if (!script || !script.slot) return '';
    const lines = Array.isArray(script.lines) ? script.lines : [];
    const se = Array.isArray(script.se) ? script.se : [];
    const header = [
      `# KIKI-MIMI 台本 ${script.slot}`,
      `slot: ${script.slot}`,
      `配信時間: ${script.label || script.slot}`,
      `source: ${script.source || 'llm'}`,
      `lines: ${Number(script.lineCount) || lines.length} / se: ${Number(script.sfxCount) || se.length} / duration: ${timecode(script.durationSec)}`,
    ];
    const cast = (Array.isArray(script.cast) ? script.cast : []).filter(
      (name) => typeof name === 'string' && name
    );
    if (cast.length) header.push(`cast: ${cast.join(' / ')}`);
    if (script.sceneNote) header.push(`sceneNote: ${script.sceneNote}`);

    const entries = [];
    const names =
      script.attributes && typeof script.attributes === 'object' ? script.attributes : {};
    lines.forEach((line, index) => {
      entries.push({
        t: Number(line && line.t) || 0,
        sound: false,
        index,
        text: lineText(line, names),
      });
    });
    se.forEach((sound, index) => {
      const label = String((sound && (sound.label || sound.sound)) || '');
      entries.push({
        t: Number(sound && sound.t) || 0,
        sound: true,
        index,
        text: label ? `SE: ${label}` : 'SE',
      });
    });
    entries.sort((a, b) =>
      a.t === b.t ? Number(a.sound) - Number(b.sound) || a.index - b.index : a.t - b.t
    );

    const body = entries
      .filter((entry) => entry.text)
      .map((entry) => `[${timecode(entry.t)}] ${entry.text}`);
    return [...header, '---', ...body].join('\n');
  }

  /** まとめて書き出すときの本文（1 本ずつ） */
  function formatArchiveText(list) {
    const scripts = (Array.isArray(list) ? list : []).filter((script) => script && script.slot);
    if (!scripts.length) return '';
    const parts = scripts.map((script) => formatScriptText(script));
    if (parts.length === 1) return parts[0];
    return [`# KIKI-MIMI 台本 ${parts.length} 本`, '', parts.join('\n\n')].join('\n');
  }

  /** 台本の ID（slot ＝配信時間）だけの一覧（`generate.py --rebuild <ID>` に貼る用） */
  function formatSlotList(rows) {
    return (Array.isArray(rows) ? rows : [])
      .map((row) => (typeof row === 'string' ? row : row && row.slot))
      .filter((slot) => typeof slot === 'string' && slot)
      .join('\n');
  }

  /** 保存するファイル名（配信時間から作る。日本語を避けてどの環境でも開ける形に） */
  function scriptFileName(list) {
    const scripts = (Array.isArray(list) ? list : []).filter((script) => script && script.slot);
    const first = scripts[0];
    const stamp = first ? String(first.slot).replace(/[-:]/g, '').replace('T', '-') : '';
    const prefix = scripts.length > 1 ? 'kikimimi-scripts' : 'kikimimi-script';
    return `${prefix}${stamp ? `-${stamp}` : ''}.txt`;
  }

  /** 一覧のクエリ（1〜30 日に丸める） */
  function archiveQuery(days) {
    const value = Number(days);
    const safe = Number.isFinite(value) ? Math.min(30, Math.max(1, Math.round(value))) : 3;
    return `?archive=${safe}`;
  }

  /** 台本 1 本のクエリ */
  function scriptQuery(slot) {
    return `?script=${encodeURIComponent(String(slot || ''))}`;
  }

  /**
   * 台本 1 回でまとめて取る本数。
   * 1 本ずつ取ると 1 日分（約 120 本。生成ペースを上げて 2026-12 は 1 日 100 本超）で
   * 60 回/分のレート制限に当たるため、まとめて取れる `?scripts=` を使う
   * （24 本ずつ＝1 日分で 5 往復。サーバーの上限 48 本より小さい）。
   */
  const SCRIPT_BATCH_SIZE = 24;

  /** 台本をまとめて読むクエリ（`?scripts=<枠>,<枠>,…`） */
  function scriptsQuery(slots) {
    const list = (Array.isArray(slots) ? slots : [])
      .map((slot) => String(slot || '').trim())
      .filter((slot) => slot);
    return `?scripts=${encodeURIComponent(list.join(','))}`;
  }

  /** 台本を取る順番のまま、重複を落として `size` 本ずつの組に分ける */
  function scriptBatches(slots, size) {
    const value = Number(size);
    const limit = Number.isFinite(value) && value >= 1 ? Math.floor(value) : SCRIPT_BATCH_SIZE;
    const unique = [];
    for (const slot of Array.isArray(slots) ? slots : []) {
      const key = String(slot || '').trim();
      if (key && !unique.includes(key)) unique.push(key);
    }
    const batches = [];
    for (let i = 0; i < unique.length; i += limit) batches.push(unique.slice(i, i + limit));
    return batches;
  }

  /* ---------------------------------------------------------
   * デバッグモード（起動画面を決めた条件で別ウィンドウに開く）
   * ---------------------------------------------------------
   * 画面の条件を URL（`?debug=1&seek=…`）に載せてプレイヤーを開くだけ。
   * プレイヤー側の端末設定（音量・トグル）は読み書きしない（app.js が判断する）。
   * キーは public/js/debug-options.js と 1 対 1 で揃える。
   * ------------------------------------------------------- */

  /** デバッグモードの設定を置く場所（このタブのメモリだけ。トークンは置かない） */
  const DEBUG_KEY = 'kikimimi.admin.debug.v1';

  /** 既定値（public/js/debug-options.js の DEFAULTS と揃える） */
  const DEBUG_DEFAULTS = {
    origin: '',
    seekSec: 0,
    voice: 80,
    voiceOn: true,
    ambience: 30,
    ambienceOn: true,
    subtitles: true,
    // 入店はスペースキー（録画の合図）。押すまでは入店前の画面で待つ
    space: true,
    mute: false,
    log: true,
    // 隣のテーブルに出す人数（all / random / 1〜4）
    members: 'all',
    // 目標時間（秒）。0 は無制限
    targetSec: 0,
    exitAtEnd: false,
    footer: true,
    // ヘッダーの時計（#live-clock と JST の表記）。false で隠す
    clock: true,
    // デバッグの台本（`dbg_…`）。'' なら本番の枠を再生する（本番とは別系統）
    track: '',
  };

  /** 数値を min〜max の整数へ丸める（空・読めない値は既定へ） */
  function debugNumber(value, fallback, min, max) {
    if (value === null || value === undefined || String(value).trim() === '') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  }

  /** boolean だけを受け付ける（文字列や undefined は既定へ倒す） */
  function debugFlag(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  /** メンバーの人数だけを受け付ける（`all` / `random` / 1〜4。それ以外は既定へ） */
  function debugMembers(value, fallback) {
    const text = String(value == null ? '' : value).trim().toLowerCase();
    if (text === 'all' || text === 'random') return text;
    const count = Number(text);
    if (Number.isInteger(count) && count >= 1 && count <= 4) return count;
    return fallback;
  }

  /** 目標時間（秒）。URL の `dur`（分）と往復で一致するよう 6 秒単位に丸める */
  function debugTargetSec(value) {
    const seconds = debugNumber(value, DEBUG_DEFAULTS.targetSec, 0, 10800);
    return Math.round(seconds / 6) * 6;
  }

  /** 画面の「分」を秒へ（空・0 以下は無制限＝0。小数も受ける） */
  function debugMinutesToSec(value) {
    const minutes = Number(value);
    if (!Number.isFinite(minutes) || minutes <= 0) return 0;
    return Math.min(10800, Math.max(1, Math.round(minutes * 60)));
  }

  /** 秒を画面の「分」へ（0 は '0'。10 分の 1 分まで） */
  function debugSecToMinutes(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return '0';
    return String(Math.round((value / 60) * 10) / 10);
  }

  /**
   * 起動する画面の URL（スキーム + ホスト + パス）。
   * 画面から開く URL なので http/https 以外（`javascript:` / `data:`）は空にする。
   * クエリ・ハッシュは落とす（こちらで組み立てる）。
   */
  function normalizeDebugOrigin(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    try {
      const url = new URL(text);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      const path = url.pathname.replace(/\/+$/, '');
      return `${url.origin}${path === '/' ? '' : path}`;
    } catch (error) {
      return ''; // 相対パス・壊れた URL は起動先にしない（押しても何も起きない方が安全）
    }
  }

  /**
   * デバッグの台本 id（`dbg_` + 英小文字・数字）。
   *
   * 本番の回（`YYYY-MM-DDTHH:MM`）とは別の、収録用に作った台本。
   * 形が違う値は捨てる（手で書き換えても本番の枠へは落ちない＝'' は本番）。
   */
  function normalizeDebugTrack(value) {
    const text = String(value == null ? '' : value).trim().toLowerCase();
    return /^dbg_[a-z0-9]{8,32}$/.test(text) ? text : '';
  }

  /** 画面の入力・保存した値を安全な形にそろえる */
  function normalizeDebugSettings(input) {
    const source = input && typeof input === 'object' ? input : {};
    return {
      origin: normalizeDebugOrigin(source.origin),
      seekSec: debugNumber(source.seekSec, DEBUG_DEFAULTS.seekSec, 0, 10800),
      voice: debugNumber(source.voice, DEBUG_DEFAULTS.voice, 0, 100),
      voiceOn: debugFlag(source.voiceOn, DEBUG_DEFAULTS.voiceOn),
      ambience: debugNumber(source.ambience, DEBUG_DEFAULTS.ambience, 0, 100),
      ambienceOn: debugFlag(source.ambienceOn, DEBUG_DEFAULTS.ambienceOn),
      subtitles: debugFlag(source.subtitles, DEBUG_DEFAULTS.subtitles),
      space: debugFlag(source.space, DEBUG_DEFAULTS.space),
      mute: debugFlag(source.mute, DEBUG_DEFAULTS.mute),
      log: debugFlag(source.log, DEBUG_DEFAULTS.log),
      members: debugMembers(source.members, DEBUG_DEFAULTS.members),
      targetSec: debugTargetSec(source.targetSec),
      exitAtEnd: debugFlag(source.exitAtEnd, DEBUG_DEFAULTS.exitAtEnd),
      footer: debugFlag(source.footer, DEBUG_DEFAULTS.footer),
      clock: debugFlag(source.clock, DEBUG_DEFAULTS.clock),
      track: normalizeDebugTrack(source.track),
    };
  }

  /**
   * デバッグモードの URL を組み立てる（`?debug=1&seek=…&voice=…`）。
   * 起動先が決まっていなければ空文字（＝起動ボタンを押せない）。
   */
  function buildDebugUrl(origin, input) {
    const settings = normalizeDebugSettings({ ...(input || {}), origin: origin });
    if (!settings.origin) return '';
    const params = new URLSearchParams();
    params.set('debug', '1');
    params.set('seek', String(settings.seekSec));
    params.set('voice', String(settings.voice));
    params.set('voiceOn', settings.voiceOn ? '1' : '0');
    params.set('ambience', String(settings.ambience));
    params.set('ambienceOn', settings.ambienceOn ? '1' : '0');
    params.set('subtitles', settings.subtitles ? '1' : '0');
    params.set('space', settings.space ? '1' : '0');
    params.set('mute', settings.mute ? '1' : '0');
    params.set('log', settings.log ? '1' : '0');
    params.set('members', String(settings.members));
    params.set('dur', debugSecToMinutes(settings.targetSec));
    params.set('exit', settings.exitAtEnd ? '1' : '0');
    params.set('footer', settings.footer ? '1' : '0');
    params.set('clock', settings.clock ? '1' : '0');
    // デバッグの台本（別系統）を選んでいれば、その id を載せる
    if (settings.track) params.set('track', settings.track);
    return `${settings.origin}/?${params.toString()}`;
  }

  /* ---------------------------------------------------------
   * 生成の宛先（Gemini / ローカルの Ollama）
   * ---------------------------------------------------------
   * 切り替えは `.env` の `LLM_BACKEND` / `OLLAMA_MODEL`（画面は `/local/llm` で
   * 読む・保存するだけ）。判断はサーバー側（`scripts/admin_local.mjs`）に寄せる。
   * ------------------------------------------------------- */

  /**
   * `LLM_BACKEND` の値を `gemini` / `ollama` に寄せる
   * （未知は gemini。`scripts/generate.py` の `llm_backend()` と同じ）。
   */
  function normalizeLlmBackend(value) {
    const text = String(value ?? '').trim().toLowerCase();
    return text === 'ollama' || text === 'local' || text === 'localhost' ? 'ollama' : 'gemini';
  }

  /** 宛先の見出し（画面に出す名前） */
  function describeLlmBackend(backend) {
    return normalizeLlmBackend(backend) === 'ollama' ? 'Ollama（ローカル）' : 'Gemini';
  }

  /**
   * `/local/llm` の応答を 1 つの文にする（`{ text, kind }` を返す）。
   *
   * 宛先・モデル・Ollama の稼働・環境変数に負けていないかを 1 行にまとめる
   * （判断はサーバー側。画面は言われたことをそのまま出す）。
   */
  function describeLlmStatus(data) {
    if (!data || typeof data !== 'object' || data.ok !== true) {
      return {
        text: '宛先の設定を読めませんでした（admin.bat から開いてください）',
        kind: 'error',
      };
    }
    const backend = normalizeLlmBackend(data.backend);
    const model =
      backend === 'ollama'
        ? String(data.ollamaModel || '')
        : String(data.geminiModel || '') || '（.env の GEMINI_MODEL）';
    const parts = [`宛先: ${describeLlmBackend(backend)}${model ? ` / ${model}` : ''}`];
    let kind = 'info';
    if (backend === 'ollama') {
      const ollama = data.ollama && typeof data.ollama === 'object' ? data.ollama : {};
      const models = Array.isArray(ollama.models)
        ? ollama.models.map((item) => String((item && item.name) || '')).filter(Boolean)
        : [];
      if (ollama.reachable !== true) {
        parts.push(
          `Ollama に繋がりません（${String(ollama.detail || 'unreachable')}）。` +
            '`ollama serve` を起動するか、.env の OLLAMA_URL を確認してください'
        );
        kind = 'warn';
      } else {
        parts.push(models.length ? `モデル ${models.length} 個` : 'モデルが 1 つもありません（`ollama pull`）');
        if (ollama.modelPresent !== true) {
          parts.push(`${String(data.ollamaModel || '')} は未取得です（\`ollama pull ${String(data.ollamaModel || '')}\`）`);
          kind = 'warn';
        }
      }
    }
    if (data.backendLocked === true) {
      parts.push('環境変数 LLM_BACKEND が優先されています（.env の保存は効きません）');
      kind = 'warn';
    } else if (data.ollamaModelLocked === true && backend === 'ollama') {
      parts.push('環境変数 OLLAMA_MODEL が優先されています（.env の保存は効きません）');
      kind = 'warn';
    }
    return { text: parts.join('。'), kind };
  }

  /** `POST /local/llm` の本文（宛先とモデルだけ。他の環境変数は送らない） */
  function buildLlmPayload(backend, model) {
    return { backend: normalizeLlmBackend(backend), model: String(model ?? '').trim() };
  }

  // ブラウザ無し（node からのテスト）ではここで終わる
  global.cafeAdmin = {
    TOKEN_KEY,
    isoToJstInput,
    jstInputToIso,
    cleanText,
    cleanScriptText,
    MAX_SCRIPT_TEXT,
    describeSlot,
    currentSlotText,
    describeStatus,
    describeAir,
    durationText,
    durationLabel,
    jstClock,
    jstShortDateTime,
    queueRows,
    failureHistoryRows,
    canCreateSlot,
    localGenerateKnown,
    timecode,
    describeArchive,
    formatArchiveAirStart,
    formatScriptText,
    formatArchiveText,
    formatSlotList,
    scriptFileName,
    archiveQuery,
    scriptQuery,
    scriptsQuery,
    scriptBatches,
    SCRIPT_BATCH_SIZE,
    DEBUG_KEY,
    DEBUG_DEFAULTS,
    normalizeDebugOrigin,
    normalizeDebugSettings,
    debugMembers,
    debugTargetSec,
    debugMinutesToSec,
    debugSecToMinutes,
    buildDebugUrl,
    normalizeDebugTrack,
    describeGeneration,
    describeTestMode,
    buildMaintenancePayload,
    buildGenerationPayload,
    buildTestModePayload,
    buildPlanPayload,
    errorText,
    rateLimitWaitMs,
    authHeaders,
    canConnect,
    connectionNote,
    tokenStatusLabel,
    TOKEN_MASK,
    LOCAL_PROXY,
    normalizeLlmBackend,
    describeLlmBackend,
    describeLlmStatus,
    buildLlmPayload,
  };
  if (typeof document === 'undefined') return;


  /* ---------------------------------------------------------
   * 画面（DOM）
   * ------------------------------------------------------- */
  const noticeTime = global.cafeNoticeTime || null;

  const byId = (id) => document.getElementById(id);
  const ui = {
    tabs: byId('admin-tabs'),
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
    maintenanceCardView: byId('maintenance-view'),
    generationView: byId('admin-generation-view'),
    testModeView: byId('admin-test-mode-view'),
    testModeViewInCard: byId('test-mode-view'),
    messageView: byId('admin-message-view'),
    updated: byId('admin-updated'),
    refresh: byId('admin-refresh'),
    result: byId('admin-result'),
    warnings: byId('admin-warnings'),
    queueNow: byId('queue-now'),
    queueNowBadge: byId('queue-now-badge'),
    queueNowLabel: byId('queue-now-label'),
    queueNowDetail: byId('queue-now-detail'),
    queueNowBar: byId('queue-now-bar'),
    queueNowFill: byId('queue-now-fill'),
    queueBody: byId('queue-rows'),
    queueEmpty: byId('queue-empty'),
    queueCreateNote: byId('queue-create-note'),
    queueScriptBlock: byId('queue-script-block'),
    queueScriptNote: byId('queue-script-note'),
    queueScriptOutput: byId('queue-script-output'),
    queueScriptCopy: byId('queue-script-copy'),
    queueScriptSave: byId('queue-script-save'),
    queueScriptClose: byId('queue-script-close'),
    queueFailuresBlock: byId('queue-failures-block'),
    queueFailureRows: byId('queue-failure-rows'),
    maintenanceForm: byId('maintenance-form'),
    maintenanceMessage: byId('maintenance-message'),
    untilMode: byId('maintenance-until-mode'),
    untilSlotField: byId('maintenance-until-slot-field'),
    untilSlot: byId('maintenance-until-slot'),
    untilCustomField: byId('maintenance-until-custom-field'),
    untilCustom: byId('maintenance-until-custom'),
    untilNote: byId('maintenance-until-note'),
    generationViewInCard: byId('generation-view'),
    generationPause: byId('generation-pause'),
    generationResume: byId('generation-resume'),
    testModeOn: byId('test-mode-on'),
    testModeOff: byId('test-mode-off'),
    planForm: byId('plan-form'),
    planSlot: byId('plan-slot'),
    planThemeField: byId('plan-theme-field'),
    planTheme: byId('plan-theme'),
    planBriefField: byId('plan-brief-field'),
    planBrief: byId('plan-brief'),
    planRestMessageField: byId('plan-rest-message-field'),
    planRestMessage: byId('plan-rest-message'),
    planScriptField: byId('plan-script-field'),
    planScriptText: byId('plan-script-text'),
    planScriptCount: byId('plan-script-count'),
    planPrLabel: byId('plan-pr-label'),
    planNote: byId('plan-note'),
    planSubmit: byId('plan-submit'),
    planHint: byId('plan-hint'),
    planRows: byId('plan-rows'),
    plansEmpty: byId('plans-empty'),
    archiveDays: byId('archive-days'),
    archiveLoad: byId('archive-load'),
    archiveSelectAll: byId('archive-select-all'),
    archivePreview: byId('archive-preview'),
    archiveCopy: byId('archive-copy'),
    archiveDownload: byId('archive-download'),
    archiveCopySlots: byId('archive-copy-slots'),
    archiveRows: byId('archive-rows'),
    archiveEmpty: byId('archive-empty'),
    debugForm: byId('debug-form'),
    debugOrigin: byId('debug-origin'),
    debugSeek: byId('debug-seek'),
    debugVoice: byId('debug-voice'),
    debugAmbience: byId('debug-ambience'),
    debugVoiceOn: byId('debug-voice-on'),
    debugAmbienceOn: byId('debug-ambience-on'),
    debugSubtitles: byId('debug-subtitles'),
    debugSpace: byId('debug-space'),
    debugExit: byId('debug-exit'),
    debugMembers: byId('debug-members'),
    debugDuration: byId('debug-duration'),
    debugFooter: byId('debug-footer'),
    debugClock: byId('debug-clock'),
    debugMute: byId('debug-mute'),
    debugLogToggle: byId('debug-log'),
    debugLaunch: byId('debug-launch'),
    debugCopy: byId('debug-copy'),
    debugReset: byId('debug-reset'),
    debugUrl: byId('debug-url'),
    debugNote: byId('debug-note'),
    debugSource: byId('debug-source'),
    debugPrompt: byId('debug-prompt'),
    debugPromptCount: byId('debug-prompt-count'),
    debugPromptTimeline: byId('debug-prompt-timeline'),
    debugPromptLoad: byId('debug-prompt-load'),
    debugPromptClear: byId('debug-prompt-clear'),
    debugPromptFile: byId('debug-prompt-file'),
    debugScenario: byId('debug-scenario'),
    debugScenarioMinutes: byId('debug-scenario-minutes'),
    debugScenarioMembers: byId('debug-scenario-members'),
    debugQueueMode: byId('debug-queue-mode'),
    debugQueueLines: byId('debug-queue-lines'),
    debugScenarioTheme: byId('debug-scenario-theme'),
    debugScenarioGenerate: byId('debug-scenario-generate'),
    debugScenarioCopy: byId('debug-scenario-copy'),
    debugScenarioSave: byId('debug-scenario-save'),
    debugScenarioLoad: byId('debug-scenario-load'),
    debugScenarioClear: byId('debug-scenario-clear'),
    debugScenarioFile: byId('debug-scenario-file'),
    debugScenarioStatus: byId('debug-scenario-status'),
    debugConfigSite: byId('debug-config-site'),
    debugCastList: byId('debug-cast-list'),
    debugCastLoad: byId('debug-cast-load'),
    debugCastClear: byId('debug-cast-clear'),
    debugCastCount: byId('debug-cast-count'),
    debugCastStatus: byId('debug-cast-status'),
    debugCustomScenario: byId('debug-custom-scenario'),
    debugScenarioMode: byId('debug-scenario-mode'),
    debugVoiceover: byId('debug-voiceover'),
    debugTrackClear: byId('debug-track-clear'),
    llmBackend: byId('llm-backend'),
    llmModel: byId('llm-model'),
    llmModelList: byId('llm-model-list'),
    llmReload: byId('llm-reload'),
    llmSave: byId('llm-save'),
    llmStatus: byId('llm-status'),
    archiveNote: byId('archive-note'),
    archiveOutput: byId('archive-output'),
  };

  /* タブは 4 枚（id は HTML 側と 1 対 1）。JS からは hidden の付け替えだけ行う */
  const TABS = ['live', 'ops', 'archive', 'debug'];
  const tabButtons = {
    live: byId('tab-live'),
    ops: byId('tab-ops'),
    archive: byId('tab-archive'),
    debug: byId('tab-debug'),
  };
  const tabPanels = {
    live: byId('panel-live'),
    ops: byId('panel-ops'),
    archive: byId('panel-archive'),
    debug: byId('panel-debug'),
  };

  const state = {
    token: '',
    data: null,
    busy: false,
    prefilled: false,
    localStatus: null,
    /** いま出しているタブ（live / ops / archive / debug） */
    tab: 'live',
    /** デバッグモードの設定（画面の入力。保存した値を戻したもの） */
    debug: null,
    /** デバッグのキャスト（D1 の有効なキャスト。`/internal/next-slot-config` の dryRun で読む） */
    debugCast: null,
    /** アーカイブ（過去の台本）: { days, slots, selected, loadedAt } */
    archive: null,
    /** 生成の宛先（`/local/llm` の応答。Gemini / Ollama） */
    llm: null,
    /** 取得済みの台本（枠 → AdminScript） */
    scripts: new Map(),
    /** キューで「台本」を押して表示中の 1 本（{ slot, label, text, script } / null） */
    queueScript: null,
    /** キューの「編集」で選んだ 24 時間より先の枠（{ slot, label } / null） */
    planSlotExtra: null,
    /** 画面に出している書き出し本文（コピー用） */
    exportText: '',
  };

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
    syncMaintenanceButtons();
    ui.planSubmit.disabled = busy;
    ui.refresh.disabled = busy;
    // キューの行の操作と、台本の読み出し（押した直後の二度押しを防ぐ）
    for (const button of ui.queueBody.querySelectorAll('button')) button.disabled = busy;
    for (const button of [ui.queueScriptCopy, ui.queueScriptSave, ui.queueScriptClose]) {
      if (button) button.disabled = busy;
    }
    for (const button of [
      ui.archiveLoad,
      ui.archiveSelectAll,
      ui.archivePreview,
      ui.archiveCopy,
      ui.archiveDownload,
      ui.archiveCopySlots,
    ]) {
      button.disabled = busy;
    }
    syncGenerationButtons();
    syncTestModeButtons();
  }

  /**
   * 停止（公開ページの停止）の 3 ボタンは、いまの状態に合わせて押せるものだけにする。
   * 稼働中に使えるのは「中断する」だけ。停止中は「再開予定だけ更新」と「解除する」。
   * 未接続（状態が分からない）ときは 3 つとも押せない。
   */
  function syncMaintenanceButtons() {
    const data = state.data;
    const active = !!(data && data.maintenance && data.maintenance.active === true);
    for (const button of ui.maintenanceForm.querySelectorAll('button[data-maintenance-mode]')) {
      const mode = button.dataset.maintenanceMode;
      const usable = data ? (mode === 'on' ? !active : active) : false;
      button.disabled = state.busy || !usable;
      button.title = !data
        ? '接続すると押せます'
        : usable
          ? ''
          : mode === 'on'
            ? 'すでに停止中です（解除するときに押します）'
            : 'いまは稼働中です（停止していません）';
    }
  }

  /** 自動生成の 2 ボタンは、いまの状態に合わせて片方だけ押せるようにする */
  function syncGenerationButtons() {
    const generation = (state.data && state.data.generation) || {};
    // 「止まっている」＝手動の停止 or クォータ枯渇の自動停止（期限つき）。
    // 自動停止でも「再開する」を押せる（待たずに戻したいとき用）。
    const paused = generation.blocked === true || generation.paused === true;
    if (ui.generationPause) ui.generationPause.disabled = state.busy || paused;
    if (ui.generationResume) ui.generationResume.disabled = state.busy || !paused;
  }

  /**
   * テストモードの 2 ボタンは、いまの状態に合わせて押せるものだけにする。
   * 通常時・停止中に使えるのは「テストモードを始める」だけ（停止中に押すと
   * 停止を解除してテストモードへ切り替える。サーバー側で解除する）。
   * テスト中は「テストモードを終える」だけ。未接続では両方押せない。
   */
  function syncTestModeButtons() {
    const data = state.data;
    const testMode = data && data.testMode ? data.testMode : null;
    const active = !!(testMode && testMode.active === true);
    const maintenanceActive = !!(data && data.maintenance && data.maintenance.active === true);
    if (ui.testModeOn) {
      // 停止（maintenance）中でも押せる（押すと停止を解除して切り替える）
      const usable = !!data && !active;
      ui.testModeOn.disabled = state.busy || !usable;
      ui.testModeOn.title = !data
        ? '接続すると押せます'
        : active
          ? 'すでにテストモード中です（終えるときに押します）'
          : maintenanceActive
            ? '停止を解除してテストモードに切り替えます'
            : '';
    }
    if (ui.testModeOff) {
      const usable = !!data && active;
      ui.testModeOff.disabled = state.busy || !usable;
      ui.testModeOff.title = !data
        ? '接続すると押せます'
        : usable
          ? ''
          : 'テストモードではありません';
    }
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
    renderCreateNote();
    // 起動先（プレイヤー）の既定が来たら「デバッグ」タブの欄へ入れる
    fillDebugOrigin();
    renderDebugConfigSite();
    return state.localStatus;
  }

  /**
   * ローカル中継が「作成」を知っているか（`/local/status` に `githubDispatchConfigured` があるか）。
   *
   * `admin.bat` を起動したままコードを更新すると、画面だけ新しくなって中継は古いまま
   * （`POST /local/generate` が 405）になる。ボタンが無反応に見えるのはこのとき。
   */
  function localGenerateKnown(status) {
    if (!status) return false;
    return Object.prototype.hasOwnProperty.call(status, 'githubDispatchConfigured');
  }

  /** 古い `admin.bat`（`/local/generate` が無い）を開いたときの案内 */
  const RELAY_STALE_TEXT =
    'ローカル中継が古いままです（/local/generate がありません）。' +
    'admin.bat を Ctrl+C で止めて、起動し直してください。';

  /**
   * 配信キューの「作成」が使えるかを 1 行で出す（`/local/status` の真偽だけ。値は出さない）。
   * 未設定でも画面は動く（押したときに案内が出る）。
   */
  function renderCreateNote() {
    if (!ui.queueCreateNote) return;
    if (LOCAL_PROXY !== true) {
      ui.queueCreateNote.textContent = '「作成」は admin.bat（ローカル中継）から開いたときだけ使えます。';
      return;
    }
    const status = state.localStatus;
    if (!localGenerateKnown(status)) {
      ui.queueCreateNote.textContent = status
        ? RELAY_STALE_TEXT
        : 'ローカル中継の状態を読めませんでした。admin.bat を起動し直してから画面を開き直してください。';
      return;
    }
    if (status.githubDispatchConfigured === true) {
      const where = [status.githubRepo, status.githubWorkflow].filter(Boolean).join(' / ');
      ui.queueCreateNote.textContent =
        `「作成」が使えます（GitHub Actions${where ? `: ${where}` : ''}）。` +
        '台本がまだ無い枠の行に出ます。押すと生成を 1 本起こします（6〜12 分）。' +
        '自動生成を止めている間は作られません。';
      return;
    }
    ui.queueCreateNote.textContent =
      '「作成」を使うには .env の GITHUB_DISPATCH_TOKEN（Fine-grained PAT / Actions: Read and write）を入れて、admin.bat を起動し直してください。';
  }

  /**
   * デバッグの台本生成が**設定を読みに行く先**を 1 行で出す（`/local/status` の
   * `debugSiteBaseUrl`＝`DEBUG_SITE_BASE_URL` → `SITE_BASE_URL`）。
   * 「古い配信を見ている」ことに気づけるようにするためのもの（値は URL だけ）。
   */
  function renderDebugConfigSite() {
    if (!ui.debugConfigSite) return;
    const status = state.localStatus;
    const site = status && typeof status.debugSiteBaseUrl === 'string' ? status.debugSiteBaseUrl.trim() : '';
    if (!site) {
      ui.debugConfigSite.textContent = '—';
      return;
    }
    const local = status.debugSiteLocal === true || /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(site);
    ui.debugConfigSite.textContent = `${site}（${local ? '手元の dev' : '本番'}）`;
  }

  /** API 呼び出し（失敗は AdminError で投げる）。`query` は '?archive=3' のような読み取り用の指定 */
  async function api(method, payload, query) {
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
      response = await fetch(`${ENDPOINT}${query || ''}`, init);
      // 429 は `Retry-After` のぶんだけ待って 1 回だけやり直す
      // （台本はまとめて取るので通常は来ないが、連続操作のときに備える）
      if (response.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, rateLimitWaitMs(response.headers.get('retry-after'))));
        response = await fetch(`${ENDPOINT}${query || ''}`, init);
      }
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
    // 台本は 1 行目だけ見せる（全文はキュー行の「台本」か編集欄で読む）
    const first = String(plan.scriptText || '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);
    if (!first) return '（台本）';
    return `（台本）${first.length > 40 ? `${first.slice(0, 40)}…` : first}`;
  }

  /** 枠のプルダウンを描く（選択中の値は可能な限り残す） */
  function fillSlotSelect(select, slots, nowMs) {
    const previous = select.value;
    const options = slots.map((slot) => {
      const option = document.createElement('option');
      option.value = slot.slot;
      option.textContent = `${slot.label}｜${describeSlot(slot, nowMs)}`;
      return option;
    });
    // キューの「編集」で選んだ 24 時間より先の枠は、選択肢に無いので足しておく
    // （60 秒ごとの自動更新で選択が飛ばないように、毎回足し直す）
    const extra = select === ui.planSlot ? state.planSlotExtra : null;
    if (extra && extra.slot && !slots.some((slot) => slot.slot === extra.slot)) {
      const option = document.createElement('option');
      option.value = extra.slot;
      option.textContent = `${extra.label || extra.slot}｜予約`;
      options.push(option);
    }
    select.replaceChildren(...options);
    const values = options.map((option) => option.value);
    if (previous && values.includes(previous)) {
      select.value = previous;
    } else if (slots.length > 1) {
      // 既定は「次の枠」（今の枠は生成済みのことが多い）
      select.value = slots[1].slot;
    }
  }

  /**
   * いま流している回（カードの一番上）。サーバーのプレイヘッド判定（`data.air`）を
   * そのまま出す。経過・残り・進行度は実際に流し始めた時刻から数えた値。
   */
  function renderAir(data) {
    if (!ui.queueNow) return;
    const air = describeAir(data);
    ui.queueNow.className = `onair${air.tone ? ` ${air.tone}` : ''}`;
    ui.queueNowBadge.className = `badge${air.tone ? ` ${air.tone}` : ''}`;
    ui.queueNowBadge.textContent = air.heading;
    ui.queueNowLabel.textContent = air.label || '';
    const parts = [];
    if (air.kindText) parts.push(air.kindText);
    if (air.elapsedText) parts.push(`経過 ${air.elapsedText}`);
    if (air.remainText) parts.push(air.remainText);
    if (air.note) parts.push(air.note);
    ui.queueNowDetail.textContent = parts.join('　／　');
    if (ui.queueNowBar) {
      const show = typeof air.progress === 'number';
      ui.queueNowBar.hidden = !show;
      if (show) {
        ui.queueNowBar.setAttribute('aria-label', `${air.label} は ${air.progress}% 経過`);
        ui.queueNowFill.style.width = `${air.progress}%`;
      }
    }
  }

  /** 配信キューを描く（いまの回 → 再生できる回を開始予定時刻順、末尾に未定） */
  function renderQueue(data) {
    renderAir(data);
    const rows = queueRows(data);
    const nodes = [];
    let groupShown = false;
    for (const item of rows) {
      if (!item.scheduled && !groupShown) {
        groupShown = true;
        nodes.push(queueGroupRow());
      }
      nodes.push(queueTableRow(item));
    }
    ui.queueBody.replaceChildren(...nodes);
    ui.queueEmpty.hidden = rows.length > 0;
  }

  /** 「開始予定は未定」の見出し行（予約・生成待ちのまとまりの先頭に 1 回だけ） */
  function queueGroupRow() {
    const row = document.createElement('tr');
    row.className = 'queue-group';
    const cell = document.createElement('td');
    cell.colSpan = 5;
    cell.textContent = '開始予定は未定（音声ができると決まります）— 予約した順';
    row.appendChild(cell);
    return row;
  }

  /** キュー 1 行（開始予定・状態・内容・尺・操作） */
  function queueTableRow(item) {
    const row = document.createElement('tr');
    if (item.current) row.className = 'current-row';

    // 開始予定: サーバーのプレイヘッドが決めた開始〜終了時刻（枠の頭ではない）。
    // 未定の行は「未定」だけ。予約の枠（内部キー）は title でだけ読めるようにする
    const timeCell = document.createElement('td');
    timeCell.className = 'nowrap';
    const at = document.createElement('div');
    at.textContent = item.scheduleText;
    if (!item.scheduled) at.className = 'muted';
    if (item.current) {
      const tag = document.createElement('span');
      tag.className = 'muted';
      tag.textContent = ' ← いま';
      at.appendChild(tag);
    }
    timeCell.appendChild(at);
    if (item.note) {
      const note = document.createElement('div');
      note.className = 'muted';
      note.textContent = item.note;
      timeCell.appendChild(note);
    }
    // 未定の行にだけ、予約の枠（内部キー）を title で残す（行の文字には出さない）
    if (!item.scheduled && item.settingLabel) timeCell.title = item.settingLabel;
    row.appendChild(timeCell);

    const statusCell = document.createElement('td');
    statusCell.className = 'nowrap';
    const badge = document.createElement('span');
    badge.className = `badge${item.tone && item.tone !== 'empty' ? ` ${item.tone}` : ''}`;
    badge.textContent = item.statusText;
    statusCell.appendChild(badge);
    if (item.failure) {
      const fail = document.createElement('div');
      fail.className = 'fail-detail';
      fail.textContent = item.failure;
      // 切った全文は title で読めるようにする（コピーもできる）
      fail.title = item.failure;
      statusCell.appendChild(fail);
    }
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

    const durationCell = document.createElement('td');
    durationCell.className = 'nowrap muted';
    durationCell.textContent = item.durationLabel || '—';
    row.appendChild(durationCell);

    row.appendChild(queueActionCell(item));
    return row;
  }

  /**
   * 生成失敗の履歴（配信キューカードの下）。0 件のときは節ごと隠す。
   * 失敗の理由（error_detail）は枠の行から消える（作り直して done になると
   * broadcast_logs が上書きされる）ので、あとから見返すのはここ。
   */
  function renderFailures(data) {
    const rows = failureHistoryRows(data);
    if (!ui.queueFailuresBlock || !ui.queueFailureRows) return;
    ui.queueFailureRows.replaceChildren(
      ...rows.map((item) => {
        const row = document.createElement('tr');

        const atCell = document.createElement('td');
        atCell.className = 'nowrap muted';
        atCell.textContent = item.at;
        row.appendChild(atCell);

        const slotCell = document.createElement('td');
        slotCell.className = 'nowrap';
        slotCell.textContent = item.label;
        row.appendChild(slotCell);

        const codeCell = document.createElement('td');
        codeCell.className = 'nowrap';
        codeCell.textContent = item.code;
        row.appendChild(codeCell);

        const detailCell = document.createElement('td');
        detailCell.className = 'failure-detail';
        detailCell.textContent = item.detail;
        detailCell.title = item.detail;
        row.appendChild(detailCell);

        return row;
      })
    );
    ui.queueFailuresBlock.hidden = rows.length === 0;
  }

  /**
   * キュー 1 行の操作（台本を読む・予約を直す・取消・消して作り直す）。
   * 押せないものは出さない（「無いのに消す」を選ばせない）。
   */
  function queueActionCell(item) {
    const cell = document.createElement('td');
    cell.className = 'queue-actions';

    const add = (text, title, handler) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      if (title) button.title = title;
      // 書き込み中（自動更新中も含む）は押せないようにする
      button.disabled = state.busy === true;
      button.addEventListener('click', handler);
      cell.appendChild(button);
      return button;
    };

    // 台本を読む: 台本がある枠だけ。未来の枠でも読める
    if (item.hasGenerated) {
      add('台本', `${item.label} の台本を読む`, () => viewQueueScript(item));
    }
    // 予約を直す: 予約が無い枠にも新しく登録できる（フォームへ内容を写す）
    if (!item.started && !item.isSponsor) {
      add('編集', `${item.label} の予約をこの下のフォームで直す`, () => editQueueSlot(item));
    }
    if (item.hasPlan) {
      add('取消', `${item.label} の予約を取り消す`, () => cancelQueuePlan(item));
    }
    // 消して作り直す: 台本があり、まだ始まっていない枠だけ
    if (item.hasGenerated && !item.started && !item.isSponsor) {
      add('消去', `${item.label} の台本と音声を消して作り直す`, () => discardQueueScript(item));
    }
    // いま作る: 台本がまだ無い枠だけ。押すと GitHub Actions の生成を 1 本起こす
    // （毎時 10/40 分の自動生成を待たずに、消した枠・落ちた枠を埋め直す）。
    if (canCreateSlot(item)) {
      add('作成', `${item.label} をいま生成する（GitHub Actions を 1 本起こす）`, () =>
        createQueueScript(item)
      );
    }
    return cell;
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
    const testModeActive = !!(data.testMode && data.testMode.active === true);
    ui.statusNote.textContent = maintenance.active
      ? `再開予定: ${maintenance.untilLabel || '未定（解除するまで止まります）'}`
      : testModeActive
        ? '公開: 入店不可（台本の生成と配信は通常どおり）'
        : '';

    ui.currentSlot.textContent = currentSlotText(data);
    const maintenanceText = maintenance.active
      ? `停止中（${maintenance.untilLabel ? `${maintenance.untilLabel} に再開予定` : '再開予定: 未定'}）`
      : '稼働中';
    ui.maintenanceView.textContent = maintenanceText;
    if (ui.maintenanceCardView) ui.maintenanceCardView.textContent = maintenanceText;
    const generationText = describeGeneration(data.generation);
    ui.generationView.textContent = generationText;
    if (ui.generationViewInCard) ui.generationViewInCard.textContent = generationText;
    const testModeText = describeTestMode(data.testMode, maintenance);
    ui.testModeView.textContent = testModeText;
    if (ui.testModeViewInCard) ui.testModeViewInCard.textContent = testModeText;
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
    renderFailures(data);
    renderPlans(data);
    syncMaintenanceFields();
    syncPlanFields();
    updatePlanHint();
    syncGenerationButtons();
    syncTestModeButtons();
    syncMaintenanceButtons();
    renderCreateNote();
  }


  /* ---------------------------------------------------------
   * アーカイブ（過去の台本）の描画
   * ------------------------------------------------------- */

  /** 選択中の台本（配信時間の ID） */
  function archiveSelected() {
    const archive = state.archive;
    if (!archive) return [];
    return archive.scripts
      .filter((row) => archive.selected.has(row.slot))
      .map((row) => row.slot);
  }

  /** 「○ 日ぶん: 台本 360 本／選択 0 本」の 1 行 */
  function updateArchiveNote() {
    const archive = state.archive;
    if (!archive) {
      ui.archiveNote.textContent = '';
      return;
    }
    const shown = archive.scripts.length;
    const total = Number.isFinite(archive.total) && archive.total >= shown ? archive.total : shown;
    const picked = archiveSelected().length;
    const cut = archive.truncated ? `（新しい ${shown} 本だけ表示）` : '';
    const loadedAt = archive.loadedAt ? `（${archive.loadedAt} に読み込み）` : '';
    ui.archiveNote.textContent = `${archive.days} 日ぶん: 台本 ${total} 本${cut}／選択 ${picked} 本${loadedAt}`;
  }

  /** 一覧（配信時間・状態・量・場面）を描く。行はすべて台本がある回 */
  function renderArchive() {
    const archive = state.archive;
    const rows = archive ? archive.scripts : [];
    ui.archiveRows.replaceChildren(
      ...rows.map((row) => {
        const tr = document.createElement('tr');

        const checkCell = document.createElement('td');
        checkCell.className = 'nowrap';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = archive.selected.has(row.slot);
        box.setAttribute('aria-label', `${row.label} の台本を選ぶ`);
        box.addEventListener('change', () => {
          if (box.checked) archive.selected.add(row.slot);
          else archive.selected.delete(row.slot);
          updateArchiveNote();
        });
        checkCell.appendChild(box);
        tr.appendChild(checkCell);

        const airCell = document.createElement('td');
        airCell.className = 'nowrap';
        airCell.textContent = formatArchiveAirStart(row);
        airCell.title =
          row.airStartedAtRecorded === false
            ? `実配信開始の記録が無いため、一覧を読み込んだ時刻を暫定で表示しています（枠ID: ${row.slot}）`
            : `枠ID（予想開始）: ${row.slot}`;
        tr.appendChild(airCell);

        const status = describeArchive(row);
        const statusCell = document.createElement('td');
        statusCell.className = 'nowrap';
        const badge = document.createElement('span');
        badge.className = `badge${status.tone ? ` ${status.tone}` : ''}`;
        badge.textContent = status.text;
        statusCell.appendChild(badge);
        tr.appendChild(statusCell);

        const sizeCell = document.createElement('td');
        sizeCell.className = 'nowrap';
        sizeCell.textContent = `${row.lineCount} 行${row.durationSec ? ` / ${timecode(row.durationSec)}` : ''}`;
        tr.appendChild(sizeCell);

        const noteCell = document.createElement('td');
        noteCell.className = 'muted';
        noteCell.textContent =
          row.sceneNote || (Array.isArray(row.cast) && row.cast.length ? row.cast.join('・') : '');
        tr.appendChild(noteCell);

        const actionCell = document.createElement('td');
        actionCell.className = 'nowrap';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '表示';
        button.addEventListener('click', () => previewScripts([row.slot]));
        actionCell.appendChild(button);
        tr.appendChild(actionCell);

        return tr;
      })
    );
    ui.archiveEmpty.hidden = rows.length > 0;
    updateArchiveNote();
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
        '再開予定は「未定」にします（解除するまで止まったままです。止めている間も台本と音声は作り続けます）。お客様の画面には「再開予定は未定です」と出ます。';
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
    const kind = currentKind();
    const isRest = kind === 'rest';
    const isScript = kind === 'script';
    // お題・ねらいはテーマのときだけ。台本のときは本文だけ、休止のときは一文だけ
    ui.planThemeField.hidden = isRest || isScript;
    ui.planBriefField.hidden = isRest || isScript;
    ui.planScriptField.hidden = !isScript;
    if (ui.planScriptCount) ui.planScriptCount.hidden = !isScript;
    ui.planRestMessageField.hidden = !isRest;
    updatePlanScriptCount();
  }

  /** 台本の文字数（上限 2000 文字。貼り付けたときにここで気づけるように） */
  function updatePlanScriptCount() {
    if (!ui.planScriptCount) return;
    if (currentKind() !== 'script') {
      ui.planScriptCount.textContent = '';
      return;
    }
    const text = cleanScriptText(ui.planScriptText.value, MAX_SCRIPT_TEXT);
    const length = text ? text.length : 0;
    ui.planScriptCount.textContent = `${length} / ${MAX_SCRIPT_TEXT} 文字（1 行に 1 つのセリフ。空行は 1 つまで）`;
  }

  function selectedSlot() {
    return findQueueSlot(ui.planSlot.value);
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
      notes.push('音声が用意済みなので、お題や台本を入れても反映されません。');
      if (slot.hasGenerated) notes.push('キューの「消去」で台本を消すと、次の生成で作り直せます。');
    } else {
      notes.push('生成は毎時 10 分・40 分（2 枠先＝1 時間先まで作り置き）。枠の 1 時間前までに登録すると確実です。');
    }
    if (slot.plan) notes.push(`いまの予約: ${kindText(slot.plan.kind)} / ${planSummary(slot.plan)}`);
    ui.planHint.textContent = notes.join('');
  }

  /* ---------------------------------------------------------
   * アーカイブ（過去の台本）の操作
   * ------------------------------------------------------- */

  /** 一覧を読み直す（日数は画面の選択） */
  async function loadArchive() {
    if (!canConnect(state.token, LOCAL_PROXY)) {
      showError(errorText('not_connected'));
      return;
    }
    clearError();
    setBusy(true);
    try {
      const data = await api('GET', null, archiveQuery(ui.archiveDays.value));
      const archive = data.archive || {};
      state.archive = {
        days: Number(archive.days) || Number(ui.archiveDays.value) || 3,
        scripts: Array.isArray(archive.scripts) ? archive.scripts : [],
        total: Number(archive.total) || 0,
        truncated: archive.truncated === true,
        selected: new Set(),
        loadedAt: archive.nowLabel || data.nowLabel || '',
      };
      // 日数を変えたら取り直す（古い台本を混ぜない）
      state.scripts.clear();
      state.exportText = '';
      ui.archiveOutput.textContent = '';
      ui.archiveOutput.hidden = true;
      renderArchive();
      setResult(
        state.archive.scripts.length
          ? ''
          : 'この期間に台本がありません（さかのぼる日数を広げてください）'
      );
    } catch (error) {
      showError(errorText(error.code, error.status));
    } finally {
      setBusy(false);
    }
  }

  /**
   * 選んだ台本を取る（同じ配信時間の台本は 1 回しか取らない）。
   * 1 本ずつ取ると 1 日分（約 120 本）で 60 回/分のレート制限に当たるため、
   * `?scripts=` で 24 本ずつまとめて取る（1 日分 119 本でも 5 往復）。
   */
  async function fetchScripts(slots) {
    const wanted = (Array.isArray(slots) ? slots : [])
      .map((slot) => String(slot || '').trim())
      .filter((slot) => slot);
    const missing = [];
    for (const slot of wanted) {
      if (!state.scripts.has(slot) && !missing.includes(slot)) missing.push(slot);
    }
    for (const batch of scriptBatches(missing, SCRIPT_BATCH_SIZE)) {
      const data = await api('GET', null, scriptsQuery(batch));
      if (Array.isArray(data.scripts)) {
        for (const script of data.scripts) {
          if (script && script.slot) state.scripts.set(script.slot, script);
        }
        continue;
      }
      // 中継先が `?scripts=` を知らない古い版: 1 本ずつ取る（デプロイ前でも書き出せる）
      for (const slot of batch) {
        const one = await api('GET', null, scriptQuery(slot));
        if (one && one.script) state.scripts.set(slot, one.script);
      }
    }
    const scripts = [];
    for (const slot of wanted) {
      const script = state.scripts.get(slot);
      if (script && !scripts.includes(script)) scripts.push(script);
    }
    return scripts;
  }

  /** 選んだ台本（指定があればそれ）を読みやすいテキストにして画面に出す */
  async function previewScripts(slots) {
    const picked = Array.isArray(slots) && slots.length ? slots : archiveSelected();
    if (!picked.length) {
      showError('台本を選んでください');
      return null;
    }
    clearError();
    setBusy(true);
    try {
      const scripts = await fetchScripts(picked);
      const text = formatArchiveText(scripts);
      state.exportText = text;
      ui.archiveOutput.textContent = text;
      ui.archiveOutput.hidden = !text;
      setResult(text ? `${scripts.length} 本を表示しました（${text.length} 文字）` : '');
      return { scripts, text };
    } catch (error) {
      showError(errorText(error.code, error.status));
      return null;
    } finally {
      setBusy(false);
    }
  }

  /** 選んだ台本を 1 つの .txt として保存する */
  async function downloadSelected() {
    const prepared = await previewScripts([]);
    if (!prepared || !prepared.text) return;
    const name = scriptFileName(prepared.scripts);
    if (downloadText(name, prepared.text)) setResult(`${prepared.scripts.length} 本を保存しました（${name}）`);
  }

  /** 表示中の本文をクリップボードへ */
  async function copySelected() {
    const prepared = await previewScripts([]);
    if (!prepared || !prepared.text) return;
    await copyText(prepared.text);
  }

  /** 一覧の台本の ID（slot ＝配信時間）だけをコピー（`generate.py --rebuild <ID>` 用） */
  async function copySlotList() {
    const archive = state.archive;
    const rows = archive ? archive.scripts : [];
    if (!rows.length) {
      showError('台本がありません（先に一覧を読み込んでください）');
      return;
    }
    await copyText(formatSlotList(rows));
  }

  /** クリップボードへ（使えない環境では画面の枠からコピーしてもらう） */
  async function copyText(text) {
    try {
      if (
        global.navigator &&
        global.navigator.clipboard &&
        typeof global.navigator.clipboard.writeText === 'function'
      ) {
        await global.navigator.clipboard.writeText(text);
        setResult(`コピーしました（${text.length} 文字）`);
        return true;
      }
    } catch (error) {
      /* 下の案内へ */
    }
    showError('コピーできませんでした。下のプレビューを選んでコピーしてください');
    return false;
  }

  /** テキストを .txt として保存する（Blob → a[download]） */
  function downloadText(name, text) {
    try {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = global.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
      global.setTimeout(() => global.URL.revokeObjectURL(url), 1000);
      return true;
    } catch (error) {
      showError('保存できませんでした。プレビューからコピーしてください');
      return false;
    }
  }

  /* --- デバッグモード（起動画面を決めた条件で別ウィンドウに開く） --- */

  /**
   * 保存した設定（壊れていても既定で動く）。
   * トークンと同じく `sessionStorage`（このタブのメモリ）にだけ置く
   * ＝ 端末に残さない（共有端末・クラウド同期に設定を残さない）。
   */
  function debugStorageRead() {
    try {
      const raw = global.sessionStorage.getItem(DEBUG_KEY);
      if (!raw) return null;
      return normalizeDebugSettings(JSON.parse(raw));
    } catch (error) {
      return null; // sessionStorage が使えない・JSON が壊れている
    }
  }

  function debugStorageWrite(settings) {
    try {
      global.sessionStorage.setItem(DEBUG_KEY, JSON.stringify(normalizeDebugSettings(settings)));
    } catch (error) {
      /* 保存できなくても、この画面の入力だけで起動できる */
    }
  }

  /** 画面の入力を設定に変える（数値は範囲へ丸める） */
  function debugSettingsFromForm() {
    return normalizeDebugSettings({
      origin: ui.debugOrigin ? ui.debugOrigin.value : '',
      seekSec: ui.debugSeek ? ui.debugSeek.value : DEBUG_DEFAULTS.seekSec,
      voice: ui.debugVoice ? ui.debugVoice.value : DEBUG_DEFAULTS.voice,
      voiceOn: ui.debugVoiceOn ? ui.debugVoiceOn.checked : DEBUG_DEFAULTS.voiceOn,
      ambience: ui.debugAmbience ? ui.debugAmbience.value : DEBUG_DEFAULTS.ambience,
      ambienceOn: ui.debugAmbienceOn ? ui.debugAmbienceOn.checked : DEBUG_DEFAULTS.ambienceOn,
      subtitles: ui.debugSubtitles ? ui.debugSubtitles.checked : DEBUG_DEFAULTS.subtitles,
      space: ui.debugSpace ? ui.debugSpace.checked : DEBUG_DEFAULTS.space,
      mute: ui.debugMute ? ui.debugMute.checked : DEBUG_DEFAULTS.mute,
      log: ui.debugLogToggle ? ui.debugLogToggle.checked : DEBUG_DEFAULTS.log,
      members: ui.debugMembers ? ui.debugMembers.value : DEBUG_DEFAULTS.members,
      targetSec: ui.debugDuration
        ? debugMinutesToSec(ui.debugDuration.value)
        : DEBUG_DEFAULTS.targetSec,
      exitAtEnd: ui.debugExit ? ui.debugExit.checked : DEBUG_DEFAULTS.exitAtEnd,
      footer: ui.debugFooter ? ui.debugFooter.value !== 'simple' : DEBUG_DEFAULTS.footer,
      clock: ui.debugClock ? ui.debugClock.checked : DEBUG_DEFAULTS.clock,
      track: state.debug && state.debug.track ? state.debug.track : '',
    });
  }

  /** 設定を画面へ戻す */
  function renderDebugForm(settings) {
    const value = normalizeDebugSettings(settings);
    state.debug = value;
    if (ui.debugOrigin) ui.debugOrigin.value = value.origin;
    if (ui.debugSeek) ui.debugSeek.value = String(value.seekSec);
    if (ui.debugVoice) ui.debugVoice.value = String(value.voice);
    if (ui.debugAmbience) ui.debugAmbience.value = String(value.ambience);
    if (ui.debugVoiceOn) ui.debugVoiceOn.checked = value.voiceOn;
    if (ui.debugAmbienceOn) ui.debugAmbienceOn.checked = value.ambienceOn;
    if (ui.debugSubtitles) ui.debugSubtitles.checked = value.subtitles;
    if (ui.debugSpace) ui.debugSpace.checked = value.space;
    if (ui.debugMute) ui.debugMute.checked = value.mute;
    if (ui.debugLogToggle) ui.debugLogToggle.checked = value.log;
    if (ui.debugMembers) ui.debugMembers.value = String(value.members);
    if (ui.debugDuration) ui.debugDuration.value = debugSecToMinutes(value.targetSec);
    if (ui.debugExit) ui.debugExit.checked = value.exitAtEnd;
    if (ui.debugFooter) ui.debugFooter.value = value.footer ? 'full' : 'simple';
    if (ui.debugClock) ui.debugClock.checked = value.clock;
    // 台本の id は入力欄ではなく状態なので、表示だけ合わせる
    renderDebugTrack(value.track);
    // 「再生するシナリオ」（本番の流用 / デバッグの台本）も状態から決める
    syncDebugSource();
  }

  function setDebugNote(message) {
    if (!ui.debugNote) return;
    const text = String(message || '').trim();
    ui.debugNote.textContent = text;
    ui.debugNote.hidden = !text;
  }

  /** 組み立てた URL を出し、押せるかどうかを合わせる */
  function updateDebugPreview() {
    const settings = debugSettingsFromForm();
    state.debug = settings;
    const url = buildDebugUrl(settings.origin, settings);
    if (ui.debugUrl) ui.debugUrl.textContent = url || '（起動する画面の URL を入れてください）';
    if (ui.debugLaunch) ui.debugLaunch.disabled = !url;
    return url;
  }

  /**
   * 起動先の既定を埋める（admin.bat のローカル中継が `/local/status` で返す playerOrigin）。
   * 手で書き換えたあとは上書きしない（60 秒ごとの更新で戻らないように）。
   */
  function fillDebugOrigin() {
    if (!ui.debugOrigin || ui.debugOrigin.value.trim()) return;
    const origin = normalizeDebugOrigin(state.localStatus && state.localStatus.playerOrigin);
    if (!origin) return;
    ui.debugOrigin.value = origin;
    updateDebugPreview();
  }

  /** 画面の条件で別ウィンドウを開く（設定はこの端末のコンソールにだけ保存） */
  function openDebugWindow() {
    const url = updateDebugPreview();
    if (!url) {
      showError('起動する画面の URL（http か https）を入れてください');
      return '';
    }
    clearError();
    debugStorageWrite(debugSettingsFromForm());
    try {
      if (global.open) global.open(url, '_blank', 'noopener');
    } catch (error) {
      /* 下の案内（URL をコピーして開く）へ */
    }
    // noopener 付きの window.open は戻り値が null（ブロックの判定に使えない）ため、
    // 「開いた」と言い切らず、ブロックされたときの逃げ道も一緒に出す
    setDebugNote(`別ウィンドウで開きました（ブロックされたときは下の URL をコピーして開いてください）: ${url}`);
    return url;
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

  async function submitGeneration(mode) {
    const built = buildGenerationPayload(mode);
    if (!built.ok) {
      showError(errorText(built.error));
      return;
    }
    if (
      mode === 'on' &&
      !confirm(
        'シナリオの自動生成を止めます（配信・停止はそのまま）。止めている間に始まる枠は音声が無くなります。よろしいですか？'
      )
    ) {
      return;
    }
    await apply(built.payload, mode === 'on' ? '自動生成を止めました' : '自動生成を再開しました');
  }

  async function cancelPlan(plan) {
    if (!confirm(`${plan.label} の予約（${kindText(plan.kind)}）を取り消します。よろしいですか？`)) return;
    await apply({ action: 'cancel-plan', slot: plan.slot }, '予約を取り消しました');
  }

  async function submitTestMode(mode) {
    const built = buildTestModePayload(mode);
    if (!built.ok) {
      showError(errorText(built.error));
      return;
    }
    const stopped = !!(state.data && state.data.maintenance && state.data.maintenance.active === true);
    if (
      mode === 'on' &&
      !confirm(
        stopped
          ? '停止を解除してテストモードに切り替えます（公開ページは入店不可のまま、台本の生成と配信は通常どおり続きます）。よろしいですか？'
          : 'テストモードを始めます（公開ページは入店不可になりますが、台本の生成と配信は通常どおり続きます）。よろしいですか？'
      )
    ) {
      return;
    }
    await apply(built.payload, mode === 'on' ? 'テストモードを始めました' : 'テストモードを終えました');
  }

  /* ---------------------------------------------------------
   * 配信キューの操作（台本を読む・予約を直す・消して作り直す）
   * ---------------------------------------------------------
   * 台本の本文は書き換えない（音声と字幕がずれるため）。
   *   「台本」… GET ?script=<枠> で読み、コピー・保存だけできる
   *   「編集」… 枠プランをフォームへ写して、上書き登録できるようにする
   *   「取消」… 枠プランを is_active=0 にする
   *   「消去」… 未来の枠の台本と音声を消し、次の生成で作り直させる
   * ------------------------------------------------------- */

  /** その枠の情報を state.data から引く（24 時間より先は plans 側から作る） */
  function findQueueSlot(slot) {
    const data = state.data;
    if (!data) return null;
    const inRange = (data.slots || []).find((row) => row.slot === slot);
    if (inRange) return inRange;
    const plan = (data.plans || []).find((row) => row.slot === slot);
    if (!plan) return null;
    const iso = jstInputToIso(plan.slot);
    const startMs = iso ? Date.parse(iso) : 0;
    return {
      slot: plan.slot,
      label: plan.label || plan.slot,
      startMs: Number.isFinite(startMs) ? startMs : 0,
      isSponsor: false,
      ready: false,
      hasGenerated: false,
      plan,
    };
  }

  /** 予約フォームの枠に、無ければその枠を足して選ぶ（24 時間より先の予約を編集するとき） */
  function ensureSlotOption(select, slot, label) {
    if (!slot) return false;
    const exists = Array.prototype.some.call(select.options, (option) => option.value === slot);
    if (!exists) {
      const option = document.createElement('option');
      option.value = slot;
      option.textContent = label ? `${label}｜予約` : slot;
      select.appendChild(option);
      // 自動更新で消えないように覚えておく（fillSlotSelect が足し直す）
      state.planSlotExtra = { slot, label: label || slot };
    }
    select.value = slot;
    return select.value === slot;
  }

  /** 行の「編集」: その枠の予約をフォームへ写して、操作タブを開く */
  function editQueueSlot(item) {
    clearError();
    const found = findQueueSlot(item.slot);
    const plan = (found && found.plan) || null;
    if (!ensureSlotOption(ui.planSlot, item.slot, item.label)) {
      showError('枠を選べませんでした。操作タブのプルダウンから選んでください');
      return;
    }
    const kind =
      plan && plan.kind === 'script' ? 'script' : plan && plan.kind === 'rest' ? 'rest' : 'theme';
    const radio = ui.planForm.querySelector(`input[name="plan-kind"][value="${kind}"]`);
    if (radio) radio.checked = true;
    ui.planTheme.value = (plan && plan.theme) || '';
    ui.planBrief.value = (plan && plan.brief) || '';
    ui.planRestMessage.value = (plan && plan.message) || '';
    ui.planScriptText.value = (plan && plan.scriptText) || '';
    ui.planPrLabel.value = (plan && plan.prLabel) || '';
    ui.planNote.value = (plan && plan.note) || '';
    syncPlanFields();
    updatePlanHint();
    activateTab('ops');
    setResult(
      plan
        ? `${item.label} の予約を読み込みました。直して「この枠に登録する」で上書きします。`
        : `${item.label} に新しい予約を入れられます。内容を入れて「この枠に登録する」を押してください。`
    );
    if (kind === 'script') ui.planScriptText.focus();
    else if (kind === 'rest') ui.planRestMessage.focus();
    else ui.planTheme.focus();
  }

  /** 行の「取消」: 予約を取り消す（表示中の台本はそのまま） */
  async function cancelQueuePlan(item) {
    if (state.busy) return;
    if (
      !confirm(
        `${item.label} の予約（${kindText(item.planKind)}）を取り消します。台本はそのまま残るので、次の生成では通常の内容になります。よろしいですか？`
      )
    ) {
      return;
    }
    await apply({ action: 'cancel-plan', slot: item.slot }, '予約を取り消しました');
  }

  /** 台本の見出し（枠・行数・長さ・生成元） */
  function queueScriptNote(script, label) {
    const lines =
      Number(script.lineCount) || (Array.isArray(script.lines) ? script.lines.length : 0);
    const se = Number(script.sfxCount) || (Array.isArray(script.se) ? script.se.length : 0);
    const name = script.label || label || script.slot;
    return `${name} の台本 / ${lines} 行・SE ${se} 個・長さ ${timecode(script.durationSec)}（${script.source || 'llm'}）`;
  }

  /** 行の「台本」: その枠の台本を読む（未来の枠も読める） */
  async function viewQueueScript(item) {
    if (state.busy) return;
    clearError();
    setBusy(true);
    try {
      const data = await api('GET', null, scriptQuery(item.slot));
      const script = data && data.script ? data.script : null;
      if (!script) throw new AdminError('not_found', 404);
      const text = formatScriptText(script);
      state.scripts.set(item.slot, script);
      state.queueScript = { slot: item.slot, label: item.label, text, script };
      ui.queueScriptNote.textContent = queueScriptNote(script, item.label);
      ui.queueScriptOutput.textContent = text;
      ui.queueScriptOutput.hidden = !text;
      ui.queueScriptBlock.hidden = false;
      setResult(`${item.label} の台本を表示しました（${text.length} 文字）`);
    } catch (error) {
      closeQueueScript();
      showError(errorText(error.code, error.status));
    } finally {
      setBusy(false);
    }
  }

  /** 台本の表示を閉じる（読み出した本文も忘れる） */
  function closeQueueScript() {
    state.queueScript = null;
    ui.queueScriptNote.textContent = '';
    ui.queueScriptOutput.textContent = '';
    ui.queueScriptOutput.hidden = true;
    ui.queueScriptBlock.hidden = true;
  }

  /** 表示中の台本をコピー */
  async function copyQueueScript() {
    const current = state.queueScript;
    if (!current || !current.text) {
      showError('先にキューの「台本」で中身を出してください');
      return;
    }
    await copyText(current.text);
  }

  /** 表示中の台本を .txt で保存 */
  function saveQueueScript() {
    const current = state.queueScript;
    if (!current || !current.text) {
      showError('先にキューの「台本」で中身を出してください');
      return;
    }
    const name = scriptFileName([current.script]);
    if (downloadText(name, current.text)) setResult(`台本を保存しました（${name}）`);
  }

  /**
   * 行の「作成」: その枠の生成を GitHub Actions で 1 本だけ起こす（`POST /local/generate`）。
   *
   * 毎時 10/40 分の自動生成を待たずに、消した枠・落ちた枠を**いま**埋め直すためのもの。
   * 在庫の判定はサーバー側でしない（押した人の意図を優先）。自動生成の停止中は
   * ワークフロー側がスキップするので、先に再開してもらう。
   */
  async function createQueueScript(item) {
    if (state.busy) return;
    if (LOCAL_PROXY !== true) {
      showError('「作成」は admin.bat（ローカル中継）から開いたときだけ使えます');
      return;
    }
    // 画面を開いたまま `admin.bat` を起動し直した場合に備え、押した時点で状態を読み直す
    await loadLocalStatus();
    const status = state.localStatus;
    if (!localGenerateKnown(status)) {
      showError(
        status
          ? RELAY_STALE_TEXT
          : 'ローカル中継の状態を読めませんでした。admin.bat を起動し直してからお試しください'
      );
      return;
    }
    if (status.githubDispatchConfigured !== true) {
      showError(
        '.env の GITHUB_DISPATCH_TOKEN（Fine-grained PAT / Actions: Read and write）を入れて、admin.bat を起動し直してください'
      );
      return;
    }
    const generation = (state.data && state.data.generation) || {};
    if (generation.paused === true || generation.blocked === true) {
      showError('自動生成が停止中です。先に「自動生成を再開する」を押してから作成してください');
      return;
    }
    const message =
      `${item.label} の台本と音声を、いまから作り直します。\n` +
      'GitHub Actions の生成を 1 本だけ起こします（6〜12 分かかります）。\n' +
      'よろしいですか？';
    if (!confirm(message)) return;
    clearError();
    setBusy(true);
    setResult(`${item.label} の生成を GitHub Actions に要求しています…`);
    try {
      const response = await fetch('/local/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ slot: item.slot }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.ok !== true) {
        const code = data && typeof data.error === 'string' ? data.error : '';
        throw new AdminError(code, response.status);
      }
      // 行の状態（生成中など）をすぐ読み直す。GitHub 側の反映には数分かかるので、
      // ここで変わらなくても焦らず 60 秒ごとの自動更新に任せる。
      await load();
      setResult(
        `${item.label} の生成を開始しました（${data.repo || ''} / ${data.workflow || ''}）。` +
          'できあがると、この行が「生成中」→「待機」に変わります（60 秒ごとに自動更新）。'
      );
    } catch (error) {
      if (error.status === 404 || error.status === 405) {
        // 中継が古い（`/local/generate` を知らない）。トークンの有無より先に伝える。
        showError(RELAY_STALE_TEXT);
      } else {
        showError(errorText(error.code, error.status));
      }
    } finally {
      setBusy(false);
    }
  }

  /** 行の「消去」: 台本と音声を消して、次の生成で作り直させる（未来の枠だけ） */
  async function discardQueueScript(item) {
    if (state.busy) return;
    const message =
      `${item.label} の台本と音声（mp3）を消して、作り直しに戻します。\n` +
      '次の毎時 10 分の生成が、同じ予約内容からもう一度作ります（消した台本は戻せません）。\n' +
      'よろしいですか？';
    if (!confirm(message)) return;
    const done = await apply(
      { action: 'discard-script', slot: item.slot },
      '台本を消しました（次の生成で作り直します）'
    );
    if (!done) return;
    state.scripts.delete(item.slot);
    if (state.queueScript && state.queueScript.slot === item.slot) closeQueueScript();
  }

  async function submitPlan() {
    const kind = currentKind();
    const built = buildPlanPayload({
      slot: ui.planSlot.value,
      kind,
      theme: ui.planTheme.value,
      brief: ui.planBrief.value,
      scriptText: ui.planScriptText.value,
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
      kind === 'rest'
        ? 'この枠を休止にしました'
        : kind === 'script'
          ? '台本を登録しました'
          : 'テーマを登録しました'
    );
    if (done) {
      // 二重登録を防ぐため、内容は消す（枠はそのまま）
      ui.planTheme.value = '';
      ui.planBrief.value = '';
      ui.planScriptText.value = '';
      ui.planNote.value = '';
      updatePlanScriptCount();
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
    if (ui.maintenanceCardView) ui.maintenanceCardView.textContent = '—';
    ui.generationView.textContent = '—';
    if (ui.generationViewInCard) ui.generationViewInCard.textContent = '—';
    ui.testModeView.textContent = '—';
    if (ui.testModeViewInCard) ui.testModeViewInCard.textContent = '—';
    ui.messageView.textContent = '—';
    ui.updated.textContent = '—';
    ui.queueBody.replaceChildren();
    ui.queueEmpty.hidden = false;
    ui.queueFailureRows.replaceChildren();
    ui.queueFailuresBlock.hidden = true;
    closeQueueScript();
    ui.planRows.replaceChildren();
    ui.plansEmpty.hidden = false;
    ui.planHint.textContent = '';
    ui.untilNote.textContent = '';
    // アーカイブ（過去の台本）は接続し直したら取り直す
    state.archive = null;
    state.scripts.clear();
    state.exportText = '';
    ui.archiveRows.replaceChildren();
    ui.archiveEmpty.hidden = false;
    ui.archiveNote.textContent = '';
    ui.archiveOutput.textContent = '';
    ui.archiveOutput.hidden = true;
    // 未接続では「止める」も「再開する」も押せない（状態が分からないため）
    if (ui.generationPause) ui.generationPause.disabled = true;
    if (ui.generationResume) ui.generationResume.disabled = true;
    if (ui.testModeOn) ui.testModeOn.disabled = true;
    if (ui.testModeOff) ui.testModeOff.disabled = true;
    syncTestModeButtons();
    syncMaintenanceButtons();
  }

  /* --- タブ（1 枚ずつ出す。URL の #archive などで直接開ける） --- */

  /** 出すタブを切り替える（hidden と aria-selected の付け替えだけ。書き込みはしない） */
  function activateTab(name, options = {}) {
    const target = TABS.includes(name) ? name : 'live';
    for (const key of TABS) {
      const selected = key === target;
      const button = tabButtons[key];
      const panel = tabPanels[key];
      if (button) {
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
        button.tabIndex = selected ? 0 : -1;
      }
      if (panel) panel.hidden = !selected;
    }
    state.tab = target;
    // 開き直したときに同じタブが出るように #名前 を残す（履歴は増やさない）
    if (!options.silent && global.location && global.history && global.history.replaceState) {
      const rest = `${global.location.pathname}${global.location.search}`;
      global.history.replaceState(null, '', target === 'live' ? rest : `${rest}#${target}`);
    }
    // 過去の台本は、開いたときにまだ読んでいなければ読む（空の表を出さない）
    if (target === 'archive') queueArchiveLoad();
    // デバッグは、開いたときに URL を組み直して出す（古い URL を残さない）
    if (target === 'debug') {
      fillDebugOrigin();
      updateDebugPreview();
      // キャストの一覧（D1 の有効なキャスト）は、開いたときにまだ読んでいなければ読む
      queueDebugCastLoad();
    }
    return target;
  }

  /** アーカイブの初回読み込み（状態の読み込みと重ならないよう、少し待ってから） */
  function queueArchiveLoad(attempt = 0) {
    if (state.archive || !canConnect(state.token, LOCAL_PROXY) || attempt > 40) return;
    if (state.busy) {
      global.setTimeout(() => queueArchiveLoad(attempt + 1), 250);
      return;
    }
    loadArchive();
  }

  ui.tabs.addEventListener('click', (event) => {
    const target = event.target;
    const button = target && target.closest ? target.closest('.tab') : null;
    if (!button) return;
    activateTab(String(button.id || '').replace(/^tab-/, ''));
  });

  ui.tabs.addEventListener('keydown', (event) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    const current = TABS.indexOf(state.tab);
    const next = TABS[(current + step + TABS.length) % TABS.length];
    event.preventDefault();
    activateTab(next);
    const button = tabButtons[next];
    if (button) button.focus();
  });

  if (global.addEventListener && global.location) {
    // アドレス欄の #名前 を変えたときも追従する
    global.addEventListener('hashchange', () => {
      const name = String(global.location.hash || '').replace(/^#/, '');
      if (name !== state.tab) activateTab(name, { silent: true });
    });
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

  /* アーカイブ（過去の台本）: 日数を変えたら読み直し、選んだ台本を表示・保存する */
  ui.archiveDays.addEventListener('change', () => loadArchive());
  ui.archiveLoad.addEventListener('click', () => loadArchive());
  ui.archiveSelectAll.addEventListener('click', () => {
    const archive = state.archive;
    if (!archive) {
      showError('先に一覧を読み込んでください');
      return;
    }
    const targets = archive.scripts;
    const allPicked =
      targets.length > 0 && targets.every((row) => archive.selected.has(row.slot));
    for (const row of targets) {
      if (allPicked) archive.selected.delete(row.slot);
      else archive.selected.add(row.slot);
    }
    renderArchive();
  });
  ui.archivePreview.addEventListener('click', () => previewScripts([]));
  ui.archiveDownload.addEventListener('click', () => downloadSelected());
  ui.archiveCopy.addEventListener('click', () => copySelected());
  ui.archiveCopySlots.addEventListener('click', () => copySlotList());

  /* デバッグモード: 条件を変えたら URL を組み直し、この端末のコンソールにだけ保存する */
  const debugInputs = [
    ui.debugOrigin,
    ui.debugSeek,
    ui.debugVoice,
    ui.debugAmbience,
    ui.debugVoiceOn,
    ui.debugAmbienceOn,
    ui.debugSubtitles,
    ui.debugSpace,
    ui.debugMute,
    ui.debugLogToggle,
    ui.debugMembers,
    ui.debugDuration,
    ui.debugExit,
    ui.debugFooter,
    ui.debugClock,
  ].filter(Boolean);
  for (const input of debugInputs) {
    input.addEventListener('input', () => {
      updateDebugPreview();
      debugStorageWrite(debugSettingsFromForm());
    });
  }

  /* ---------------------------------------------------------
   * デバッグの台本（本番と別系統）とボイスオーバー
   * ---------------------------------------------------------
   * 台本の生成と声作りは、ローカル中継（admin.bat）が手元の Python を起こす
   * （Gemini と VOICEVOX はこの端末にしかない）。作ったものは R2 の debug/ に
   * 置かれ、本番の枠（D1 の台帳・audio/ の音声）は触らない。
   *
   * 画面の役割:
   *   1. 台本を「生成」して表示する（入力）
   *   2. 手で直す・読み込む・コピーする・保存する（入力と出力）
   *   3. 「ボイスオーバー出力」で声を作り、起動 URL に `&track=` を載せる
   * ------------------------------------------------------- */

  /** ボタンを押せない状態にする（実行中・ローカル中継でないとき） */
  function setScenarioBusy(busy) {
    const disabled = Boolean(busy) || LOCAL_PROXY !== true;
    for (const button of [ui.debugScenarioGenerate, ui.debugVoiceover]) {
      if (button) button.disabled = disabled;
    }
  }

  /** 台本まわりの状態を 1 行で出す（失敗したときはログの末尾も添える） */
  function setScenarioStatus(message, options = {}) {
    if (!ui.debugScenarioStatus) return;
    const text = String(message || '').trim();
    ui.debugScenarioStatus.textContent = text;
    ui.debugScenarioStatus.hidden = !text;
    ui.debugScenarioStatus.dataset.kind = options.kind === 'error' ? 'error' : 'info';
  }

  /**
   * 生成の宛先（`.env` の `LLM_BACKEND` / `OLLAMA_MODEL`）。
   * ---------------------------------------------------------
   * 台本を書かせる AI を Gemini と Ollama（この端末）で切り替える。
   * 画面は `/local/llm` を読む・保存するだけで、書く先はサーバー側が決める
   * （`scripts/admin_local.mjs` が `.env` の目印の間だけを書き換える）。
   * 同じ `.env` を `scripts/generate.py` も読むので、ここで切り替えると
   * 手元の作り溜めにもそのまま効く。
   */

  /** 宛先の 1 行を出す（読めなかった理由もここに出す） */
  function renderLlmStatus(result) {
    if (!ui.llmStatus) return;
    const text = String((result && result.text) || '').trim();
    ui.llmStatus.textContent = text;
    ui.llmStatus.dataset.kind = result && result.kind ? String(result.kind) : 'info';
  }

  /** フォーム（宛先・モデル・候補）へ反映する */
  function renderLlmForm(data) {
    if (ui.llmBackend) ui.llmBackend.value = normalizeLlmBackend(data && data.backend);
    if (ui.llmModel) ui.llmModel.value = String((data && data.ollamaModel) || '');
    const models = data && data.ollama && Array.isArray(data.ollama.models) ? data.ollama.models : [];
    if (ui.llmModelList) {
      ui.llmModelList.textContent = '';
      for (const item of models) {
        const name = String((item && item.name) || '');
        if (!name) continue;
        const option = document.createElement('option');
        option.value = name;
        if (item && item.parameterSize) option.label = `${name}（${item.parameterSize}）`;
        ui.llmModelList.appendChild(option);
      }
    }
    syncLlmFields();
  }

  /** Gemini のときはモデル欄を触れなくする（Ollama に戻したときの値は残す） */
  function syncLlmFields() {
    if (!ui.llmBackend || !ui.llmModel) return;
    ui.llmModel.disabled = normalizeLlmBackend(ui.llmBackend.value) !== 'ollama';
  }

  /** `/local/llm` を読む（admin.bat のローカル中継でだけ使える） */
  async function loadLlmSettings() {
    if (LOCAL_PROXY !== true) {
      renderLlmStatus({
        text: 'admin.bat（ローカル中継）から開くと、ここで宛先を切り替えられます（.env はサーバー側にあります）',
        kind: 'warn',
      });
      return null;
    }
    try {
      const response = await global.fetch('/local/llm', {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const data = await response.json().catch(() => null);
      if (!data || data.ok !== true) {
        renderLlmStatus({ text: `宛先の設定を読めませんでした（http_${response.status}）`, kind: 'error' });
        return null;
      }
      state.llm = data;
      renderLlmForm(data);
      renderLlmStatus(describeLlmStatus(data));
      return data;
    } catch (error) {
      renderLlmStatus({
        text: '宛先の設定を読めませんでした（admin.bat が動いているか確認してください）',
        kind: 'error',
      });
      return null;
    }
  }

  /** 宛先を `.env` に保存する（変わるのは目印の間の 2 行だけ） */
  async function saveLlmSettings() {
    if (LOCAL_PROXY !== true) {
      showError('宛先の保存は admin.bat（ローカル中継）から行ってください（.env はサーバー側にあります）');
      return;
    }
    const payload = buildLlmPayload(
      ui.llmBackend ? ui.llmBackend.value : 'gemini',
      ui.llmModel ? ui.llmModel.value : ''
    );
    if (ui.llmSave) ui.llmSave.disabled = true;
    if (ui.llmReload) ui.llmReload.disabled = true;
    renderLlmStatus({ text: '保存しています…', kind: 'info' });
    try {
      const response = await global.fetch('/local/llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => null);
      if (!data || data.ok !== true) {
        const code = data && data.error ? String(data.error) : `http_${response.status}`;
        const hint =
          code === 'invalid_model'
            ? '。モデル名は `ollama list` に出る名前（例: qwen2.5:7b）を入れてください'
            : code === 'write_failed'
              ? '。.env を書けませんでした（ファイルの権限を確認してください）'
              : '';
        renderLlmStatus({ text: `保存できませんでした（${code}）${hint}`, kind: 'error' });
        return;
      }
      state.llm = data;
      renderLlmForm(data);
      const described = describeLlmStatus(data);
      renderLlmStatus({ text: `保存しました。${described.text}`, kind: described.kind });
      setResult(`生成の宛先を保存しました（${describeLlmBackend(data.backend)}）`);
    } catch (error) {
      renderLlmStatus({
        text: '保存できませんでした（admin.bat が動いているか確認してください）',
        kind: 'error',
      });
    } finally {
      if (ui.llmSave) ui.llmSave.disabled = false;
      if (ui.llmReload) ui.llmReload.disabled = false;
    }
  }

  /** 台本の入力欄の中身 */
  function scenarioText() {
    return ui.debugScenario ? String(ui.debugScenario.value || '') : '';
  }

  /** 直置きプロンプトの入力欄の中身 */
  function scenarioPrompt() {
    return ui.debugPrompt ? String(ui.debugPrompt.value || '') : '';
  }

  /** 直置きプロンプトの文字数を出す（空なら「D1 の base_prompt を使う」） */
  function updatePromptCount() {
    if (!ui.debugPromptCount) return;
    const chars = scenarioPrompt().trim().length;
    ui.debugPromptCount.textContent = chars
      ? `${chars}（D1 の base_prompt は使わない）`
      : '0（D1 の base_prompt）';
  }

  /* ---------------------------------------------------------
   * デバッグのキャスト（誰を登場させるか）
   * ---------------------------------------------------------
   * 台本に出す人物を D1 の有効なキャストから選ぶ。選んだ人だけが出演し、
   * 「登場させる人数」より優先する（API 側も `cast` を `members` より優先する）。
   * 一覧は `/internal/next-slot-config` の `dryRun: true` で読む（台帳は書かない）。
   * ------------------------------------------------------- */

  /** キャストの状態を 1 行で出す */
  function setDebugCastStatus(message, options = {}) {
    if (!ui.debugCastStatus) return;
    const text = String(message || '').trim();
    ui.debugCastStatus.textContent = text;
    ui.debugCastStatus.dataset.kind = options.kind === 'error' ? 'error' : 'info';
  }

  /** 選んでいるキャスト（チェックボックスの値）の並び */
  function selectedDebugCast() {
    if (!ui.debugCastList) return [];
    const ids = [];
    for (const input of ui.debugCastList.querySelectorAll('input[type="checkbox"]')) {
      if (input && input.checked && input.value) ids.push(String(input.value));
    }
    return ids;
  }

  /** 「選んだ人: N 人」を合わせる */
  function updateDebugCastCount() {
    if (!ui.debugCastCount) return;
    ui.debugCastCount.textContent = String(selectedDebugCast().length);
  }

  /**
   * キャストの一覧をチェックボックスで描く。
   * 台本欄に話者 ID（`plain_woman` など）が書いてあれば、その人を先に選んでおく
   * （手書きの台本を下敷きにするとき、そのままの顔ぶれで作り直せる）。
   * @returns {number} 台本欄から選んだ人数
   */
  function renderDebugCast(cast) {
    if (!ui.debugCastList) return 0;
    const list = Array.isArray(cast) ? cast.filter((member) => member && member.id) : [];
    state.debugCast = list;
    const draft = scenarioText();
    ui.debugCastList.replaceChildren();
    let prechecked = 0;
    for (const member of list) {
      const id = String(member.id);
      const label = document.createElement('label');
      label.className = 'field';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = id;
      input.dataset.castId = id;
      input.checked = Boolean(draft) && draft.includes(id);
      if (input.checked) prechecked += 1;
      input.addEventListener('change', updateDebugCastCount);
      label.appendChild(input);
      const name = String(member.name || id);
      const attribute = String(member.attributeHint || '').trim();
      label.appendChild(
        document.createTextNode(attribute ? `${name}（${id}・${attribute}）` : `${name}（${id}）`)
      );
      ui.debugCastList.appendChild(label);
    }
    updateDebugCastCount();
    return prechecked;
  }

  /** D1 の有効なキャストを読む（dryRun なので本番の台帳を書かない） */
  async function loadDebugCast() {
    if (!ui.debugCastList) return null;
    setDebugCastStatus('キャストを読み込んでいます…');
    try {
      const response = await fetch('/internal/next-slot-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(state.token) },
        body: JSON.stringify({ dryRun: true, durationSec: 60 }),
      });
      const data = await response.json().catch(() => null);
      if (!data || data.ok !== true || !Array.isArray(data.cast)) {
        const code = data && data.error ? String(data.error) : `http_${response.status}`;
        setDebugCastStatus(`キャストを読めませんでした（${code}）`, { kind: 'error' });
        return null;
      }
      const prechecked = renderDebugCast(data.cast);
      const total = data.cast.length;
      setDebugCastStatus(
        total
          ? `${total} 人を読みました。` +
              (prechecked ? `台本欄の話者 ID から ${prechecked} 人を選びました。` : '')
          : 'D1 に有効なキャストがありません（未選択のまま作ります）。'
      );
      return data.cast;
    } catch (error) {
      setDebugCastStatus(
        'キャストを読めませんでした（admin.bat が動いているか確認してください）',
        { kind: 'error' }
      );
      return null;
    }
  }

  /** キャストの選択を外す（一覧は残す） */
  function clearDebugCast() {
    if (!ui.debugCastList) return;
    for (const input of ui.debugCastList.querySelectorAll('input[type="checkbox"]')) {
      if (input) input.checked = false;
    }
    updateDebugCastCount();
    setDebugCastStatus('キャストの選択を外しました（「登場させる人数」に従います）');
  }

  /** デバッグのタブを開いたときに、まだ読んでいなければキャストを読む */
  function queueDebugCastLoad(attempt = 0) {
    if (state.debugCast || !ui.debugCastList || attempt > 20) return;
    if (state.busy) {
      global.setTimeout(() => queueDebugCastLoad(attempt + 1), 250);
      return;
    }
    void loadDebugCast();
  }

  /**
   * 「再生するシナリオ」の切り替えを状態に合わせる。
   * 台本 id（`dbg_…`）があればデバッグの台本、無ければ本番の流用。
   * 選び直したときは `setDebugTrack()` / `debug-track-clear` が状態を変える。
   */
  function syncDebugSource() {
    if (!ui.debugSource) return;
    const track = normalizeDebugTrack(state.debug && state.debug.track);
    ui.debugSource.value = track ? 'debug' : 'production';
  }

  /** 台本 id を画面と URL に反映する（`''` で本番の枠へ戻す） */
  function setDebugTrack(id, note) {
    const track = normalizeDebugTrack(id);
    const current = state.debug ? state.debug : normalizeDebugSettings(DEBUG_DEFAULTS);
    state.debug = { ...normalizeDebugSettings(current), track: track };
    const url = updateDebugPreview();
    debugStorageWrite(debugSettingsFromForm());
    if (ui.debugTrackClear) ui.debugTrackClear.disabled = !track;
    syncDebugSource();
    setDebugNote(
      note === undefined
        ? track
          ? `台本 ${track} を再生します（本番の枠とは別系統）`
          : ''
        : note
    );
    return url;
  }

  /** 画面を開いたとき・戻したときに、台本 id の表示を合わせる */
  function renderDebugTrack(track) {
    const value = normalizeDebugTrack(track);
    if (ui.debugTrackClear) ui.debugTrackClear.disabled = !value;
    if (!value) {
      setScenarioStatus('');
      return;
    }
    setScenarioStatus(`いま選んでいる台本: ${value}（「起動」でこの台本を再生します）`);
  }
  /** `/local/debug/*`（ローカル中継）を叩く。失敗も `{ok:false, error, detail}` で返す */
  async function runLocalDebug(pathname, payload, busyText) {
    if (LOCAL_PROXY !== true) {
      return {
        ok: false,
        error: 'local_only',
        detail:
          'admin.bat（ローカル中継）から開いてください。台本生成と声作りは、この端末の Python で走ります',
      };
    }
    setScenarioBusy(true);
    setScenarioStatus(`${busyText}…（数分かかることがあります）`);
    try {
      const response = await fetch(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      const data = await response.json().catch(() => null);
      if (!data || typeof data !== 'object') {
        return { ok: false, error: `http_${response.status}`, detail: '応答を読み取れませんでした' };
      }
      return data;
    } catch (error) {
      return {
        ok: false,
        error: 'local_failed',
        detail: `${error && error.message ? error.message : error}（admin.bat が動いているか確認してください）`,
      };
    } finally {
      setScenarioBusy(false);
    }
  }

  /** 失敗の理由を 1 つの文にする（Python のログの末尾も添える） */
  /**
   * 失敗の表示（コード・説明・末尾のログ）に、よくある原因の直し方を 1 行だけ添える。
   * 画面のログは UTF-8 で受け取る（`runPython` が `PYTHONIOENCODING=utf-8` を渡す）。
   */
  function localErrorHint(code) {
    if (code === 'dry_run_unsupported') {
      return (
        '\n直し方: 先に配信してください（npm run pages:deploy:prod）。' +
        '配信前に手元で見るなら `npm run dev` を起動し、.env に ' +
        'DEBUG_SITE_BASE_URL=http://127.0.0.1:8788 を入れて作り直します。'
      );
    }
    if (code === 'missing_env') {
      return '\n直し方: .env に GEMINI_API_KEY_DEV（無ければ GEMINI_API_KEY）を入れてください。';
    }
    if (code === 'gemini_unauthorized' || code === 'gemini_invalid_key') {
      return '\n直し方: .env の開発用キー（GEMINI_API_KEY_DEV）が正しいか確認してください。';
    }
    if (code === 'missing_config') {
      return '\n直し方: D1 に base_prompt がありません。「プロンプトを直置き」に本文を貼ってください。';
    }
    if (code === 'voicevox_unavailable' || code === 'tts_failed' || code === 'tts_query_failed') {
      return '\n直し方: VOICEVOX ENGINE が起動しているか確認してください（VOICEVOX_ENGINE_URL）。';
    }
    if (code === 'unauthorized') {
      return '\n直し方: .env の INTERNAL_TOKEN が接続先の INTERNAL_TOKEN と一致しているか確認してください。';
    }
    if (code === 'invalid_cast') {
      return (
        '\n直し方: キャストは「キャストを読み込む」で出た人（英小文字・数字・_ の ID）から' +
        ' 4 人まで選んでください。'
      );
    }
    if (code === 'scenario_missing' || code === 'missing_scenario') {
      return '\n直し方: 「自作シナリオを許容」にチェックしたときは、台本欄に台本を書いて（貼って）ください。';
    }
    if (code === 'invalid_scenario_mode') {
      return '\n直し方: 「自作シナリオの使い方」は「下敷き」か「そのまま本番用」から選んでください。';
    }
    if (code === 'unknown_speaker' || code === 'unknown_sound' || code === 'scenario_cast_mismatch') {
      return (
        '\n直し方: そのまま本番用は台本を書き換えません。' +
        '話者 ID（cast: 名前(plain_woman)）と効果音のキー（SE: 説明（cup_put））を' +
        '台本側で直してください。'
      );
    }
    if (
      code === 'invalid_header' ||
      code === 'invalid_line' ||
      code === 'missing_cast' ||
      code === 'missing_separator' ||
      code === 'unknown_cast' ||
      code === 'too_many_lines' ||
      code === 'too_many_sfx'
    ) {
      return '\n直し方: そのまま本番用は台本を書き換えません。台本の書式（cast: 名前(ID) / --- / [秒] 話者ID: セリフ）を直してください。';
    }
    return '';
  }

  function describeLocalError(data) {
    const code = data && typeof data.error === 'string' ? data.error : 'unknown';
    const detail = data && typeof data.detail === 'string' ? data.detail.trim() : '';
    const log = data && typeof data.log === 'string' ? data.log.trim() : '';
    const tail = log ? `\n---\n${log.slice(-1200)}` : '';
    return `失敗しました（${code}）${detail ? `: ${detail}` : ''}${localErrorHint(code)}${tail}`;
  }

  /** シナリオを生成して入力欄に出す（本番の台帳は書かない: dryRun） */
  async function generateDebugScenario() {
    const minutes = ui.debugScenarioMinutes ? ui.debugScenarioMinutes.value : '15';
    const members = ui.debugScenarioMembers ? ui.debugScenarioMembers.value : 'all';
    const theme = ui.debugScenarioTheme ? ui.debugScenarioTheme.value.trim() : '';
    // 直置きのプロンプト（空なら D1 の base_prompt で作る）
    const prompt = scenarioPrompt();
    const withTimeline = Boolean(ui.debugPromptTimeline && ui.debugPromptTimeline.checked);
    // 完全キュー型（時間指定なし・1 ブロックを書く）。チェックしたときだけ行目標も送る。
    const queueMode = Boolean(ui.debugQueueMode && ui.debugQueueMode.checked);
    const queueLines = debugNumber(
      ui.debugQueueLines ? ui.debugQueueLines.value : 100,
      100,
      40,
      500
    );
    // キャストの指定（画面で選んだ人だけが出演。未選択なら人数に従う）
    const castIds = selectedDebugCast();
    // 自作シナリオを許容: 台本欄の内容を下敷きにして書き直す（上書きしない）
    const customMode = Boolean(ui.debugCustomScenario && ui.debugCustomScenario.checked);
    const customScenario = customMode ? scenarioText() : '';
    // 自作シナリオの使い方（draft = 下敷き / verbatim = 一字一句そのまま本番用）
    const scenarioMode =
      customMode && ui.debugScenarioMode && ui.debugScenarioMode.value === 'verbatim'
        ? 'verbatim'
        : 'draft';
    if (customMode && !customScenario.trim()) {
      setScenarioStatus(
        scenarioMode === 'verbatim'
          ? '「自作シナリオを許容」＋「そのまま本番用」が選ばれています。台本欄に本番用にする台本を書いて（貼って）から押してください'
          : '「自作シナリオを許容」にチェックが入っています。台本欄に下敷きにする台本を書いて（貼って）から押してください',
        { kind: 'error' }
      );
      return;
    }
    const data = await runLocalDebug(
      '/local/debug/scenario',
      {
        minutes: debugNumber(minutes, 15, 1, 180),
        members: castIds.length ? 0 : members === 'all' ? 0 : debugNumber(members, 0, 2, 4),
        cast: castIds,
        theme: theme,
        prompt: prompt,
        withTimeline: withTimeline,
        queue: queueMode,
        queueLines: queueMode ? queueLines : 0,
        customScenario: customScenario,
        scenarioMode: scenarioMode,
      },
      scenarioMode === 'verbatim'
        ? '自作シナリオをそのまま本番用の台本にしています（AI は使いません）'
        : prompt.trim()
          ? '直置きのプロンプトで台本を生成しています'
          : '台本を生成しています'
    );
    if (data.ok !== true) {
      setScenarioStatus(describeLocalError(data), { kind: 'error' });
      return;
    }
    if (ui.debugScenario) ui.debugScenario.value = String(data.text || '');
    const minutesDone = Math.round(Number(data.durationSec || 0) / 60);
    // そのままモード（一字一句そのまま・AI なし）は、プロンプトも宛先も無い
    const verbatim = data.verbatim === true || data.scenarioMode === 'verbatim';
    // どのプロンプト・どの宛先で作ったかを 1 行に残す（キーの値は出さない）
    const promptLabel = verbatim
      ? '自作シナリオをそのまま'
      : data.promptSource === 'custom'
        ? `直置きのプロンプト ${Number(data.promptChars || 0)} 文字`
        : 'D1 の base_prompt';
    const llmLabel = verbatim
      ? 'AI なし（本文は変えていません）'
      : data.llm === 'ollama'
        ? 'Ollama（キー不要）'
        : data.geminiKey
          ? `開発用キー ${data.geminiKey}`
          : '開発用キー';
    const queueLabel = data.queue ? `・完全キュー型（目標 ${data.queueLines} 行前後）` : '';
    const castLabel = castIds.length ? `・キャスト指定 ${castIds.join(', ')}` : '';
    const draftLabel = verbatim
      ? '・自作シナリオを一字一句そのまま'
      : customScenario.trim()
        ? `・自作シナリオ ${customScenario.trim().length} 文字を下敷き`
        : '';
    setScenarioStatus(
      `台本を生成しました（${data.lineCount} 行${queueLabel} / ${minutesDone} 分 / 効果音 ${data.sfxCount} 個・` +
        `${promptLabel} / ${llmLabel}${data.model ? ` / ${data.model}` : ''}${castLabel}${draftLabel}）。` +
        '直してから「ボイスオーバー出力」を押してください。'
    );
  }

  /** 入力欄の台本から声を作り、起動 URL に `&track=` を載せる */
  async function generateDebugVoiceover() {
    const text = scenarioText();
    if (!text.trim()) {
      showError('台本が空です（「シナリオを生成」か「台本を読み込む」を先にしてください）');
      return;
    }
    const data = await runLocalDebug(
      '/local/debug/voice',
      { text: text },
      'ボイスオーバーを作っています'
    );
    if (data.ok !== true) {
      setScenarioStatus(describeLocalError(data), { kind: 'error' });
      return;
    }
    setDebugTrack(data.id);
    setScenarioStatus(
      `ボイスオーバーを出力しました（${data.lineCount} 行 / ${Math.round(
        Number(data.durationSec || 0)
      )} 秒）。「起動」でこの台本と声を再生します（本番の枠はそのまま）。`
    );
    setResult('デバッグの台本を公開しました（本番とは別系統）');
  }

  /** 台本をファイルから読み込む（ローカルだけで読む。どこにも送らない） */
  function loadScenarioFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (ui.debugScenario) ui.debugScenario.value = String(reader.result || '');
      setScenarioStatus(
        `台本を読み込みました（${file.name}）。「ボイスオーバー出力」で声を作れます。`
      );
    };
    reader.onerror = () => showError('ファイルを読み込めませんでした');
    reader.readAsText(file, 'utf-8');
  }

  /** 直置きのプロンプトをファイルから読み込む（ローカルだけで読む。どこにも送らない） */
  function loadPromptFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (ui.debugPrompt) ui.debugPrompt.value = String(reader.result || '');
      updatePromptCount();
      setScenarioStatus(
        `プロンプトを読み込みました（${file.name}・${scenarioPrompt().trim().length} 文字）。` +
          '「シナリオを生成」でこの本文から作ります（D1 の base_prompt は使いません）。'
      );
    };
    reader.onerror = () => showError('プロンプトを読み込めませんでした');
    reader.readAsText(file, 'utf-8');
  }

  setScenarioBusy(false);
  updatePromptCount();
  updateDebugCastCount();
  if (ui.debugCastLoad) ui.debugCastLoad.addEventListener('click', () => void loadDebugCast());
  if (ui.debugCastClear) ui.debugCastClear.addEventListener('click', clearDebugCast);
  syncDebugSource();
  syncLlmFields();
  // 宛先（.env の LLM_BACKEND）を読む。ローカル中継でなければ案内だけ出す
  void loadLlmSettings();

  if (ui.llmReload) ui.llmReload.addEventListener('click', () => void loadLlmSettings());
  if (ui.llmSave) ui.llmSave.addEventListener('click', () => void saveLlmSettings());
  if (ui.llmBackend) ui.llmBackend.addEventListener('change', syncLlmFields);


  if (ui.debugScenarioGenerate) {
    ui.debugScenarioGenerate.addEventListener('click', () => void generateDebugScenario());
  }
  if (ui.debugVoiceover) {
    ui.debugVoiceover.addEventListener('click', () => void generateDebugVoiceover());
  }
  if (ui.debugScenarioCopy) {
    ui.debugScenarioCopy.addEventListener('click', () => {
      const text = scenarioText();
      if (!text.trim()) {
        showError('コピーする台本がありません');
        return;
      }
      void copyText(text);
    });
  }
  if (ui.debugScenarioSave) {
    ui.debugScenarioSave.addEventListener('click', () => {
      const text = scenarioText();
      if (!text.trim()) {
        showError('保存する台本がありません');
        return;
      }
      if (downloadText('kikimimi-debug-scenario.txt', text)) {
        setScenarioStatus('台本を .txt で保存しました（「台本を読み込む」で戻せます）');
      }
    });
  }
  if (ui.debugScenarioLoad && ui.debugScenarioFile) {
    ui.debugScenarioLoad.addEventListener('click', () => ui.debugScenarioFile.click());
    ui.debugScenarioFile.addEventListener('change', () => {
      const file = ui.debugScenarioFile.files && ui.debugScenarioFile.files[0];
      loadScenarioFile(file);
      ui.debugScenarioFile.value = '';
    });
  }
  if (ui.debugScenarioClear) {
    ui.debugScenarioClear.addEventListener('click', () => {
      if (ui.debugScenario) ui.debugScenario.value = '';
      setScenarioStatus('台本を消しました（「シナリオを生成」で作り直せます）');
    });
  }
  if (ui.debugTrackClear) {
    ui.debugTrackClear.addEventListener('click', () => {
      setDebugTrack('', '台本の指定を外しました（起動すると本番の枠を再生します）');
      setScenarioStatus('');
    });
  }

  /* --- 直置きのプロンプト（D1 の base_prompt の代わりに使う本文） --- */

  if (ui.debugPrompt) {
    ui.debugPrompt.addEventListener('input', updatePromptCount);
  }
  if (ui.debugPromptClear) {
    ui.debugPromptClear.addEventListener('click', () => {
      if (ui.debugPrompt) ui.debugPrompt.value = '';
      // 補足は本番と同じく既定で足す（消したあとも既定に戻す）
      if (ui.debugPromptTimeline) ui.debugPromptTimeline.checked = true;
      updatePromptCount();
      setScenarioStatus('直置きのプロンプトを消しました（D1 の base_prompt で作ります）');
    });
  }
  if (ui.debugPromptLoad && ui.debugPromptFile) {
    ui.debugPromptLoad.addEventListener('click', () => ui.debugPromptFile.click());
    ui.debugPromptFile.addEventListener('change', () => {
      const file = ui.debugPromptFile.files && ui.debugPromptFile.files[0];
      loadPromptFile(file);
      ui.debugPromptFile.value = '';
    });
  }

  /* --- 再生するシナリオ（本番の流用 / デバッグの台本とボイスオーバー） --- */

  if (ui.debugSource) {
    ui.debugSource.addEventListener('change', () => {
      const value = String(ui.debugSource.value || '');
      if (value === 'production') {
        setDebugTrack('', '本番環境の流用にしました（いまの枠をそのまま再生します）');
        setScenarioStatus('');
        return;
      }
      const track = normalizeDebugTrack(state.debug && state.debug.track);
      if (track) {
        setDebugTrack(track, `デバッグの台本とボイスオーバー（${track}）を再生します`);
        return;
      }
      // 台本がまだ無い: 嘘の URL を作らず、作り方を案内する
      syncDebugSource();
      setDebugNote(
        'デバッグの台本がまだありません。「ボイスオーバー出力」で作ると、ここが自動で切り替わります'
      );
      setScenarioStatus(
        '「シナリオを生成」→「ボイスオーバー出力」で台本と声を作ってください（作り終わると「再生するシナリオ」が自動で「デバッグの台本とボイスオーバー」に変わります）。'
      );
    });
  }

  ui.debugForm.addEventListener('submit', (event) => {
    event.preventDefault();
    openDebugWindow();
  });

  ui.debugCopy.addEventListener('click', () => {
    const url = updateDebugPreview();
    if (!url) {
      showError('起動する画面の URL（http か https）を入れてください');
      return;
    }
    void copyText(url);
  });

  ui.debugReset.addEventListener('click', () => {
    const origin = ui.debugOrigin ? ui.debugOrigin.value : '';
    renderDebugForm({ ...DEBUG_DEFAULTS, origin: origin });
    const url = updateDebugPreview();
    debugStorageWrite(debugSettingsFromForm());
    setDebugNote(url ? '既定に戻しました（起動先はそのまま）' : '');
  });

  ui.maintenanceForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = event.submitter;
    const mode = button && button.dataset ? button.dataset.maintenanceMode : '';
    submitMaintenance(mode);
  });

  ui.generationPause.addEventListener('click', () => submitGeneration('on'));
  ui.generationResume.addEventListener('click', () => submitGeneration('off'));
  ui.testModeOn.addEventListener('click', () => submitTestMode('on'));
  ui.testModeOff.addEventListener('click', () => submitTestMode('off'));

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
  ui.planScriptText.addEventListener('input', updatePlanScriptCount);

  // キューの「台本」: 表示した本文のコピー・保存・閉じる
  ui.queueScriptCopy.addEventListener('click', () => copyQueueScript());
  ui.queueScriptSave.addEventListener('click', () => saveQueueScript());
  ui.queueScriptClose.addEventListener('click', () => closeQueueScript());

  // 画面を開いている間だけ、60 秒ごとに状態を取り直す（別の人の操作も見える）
  global.setInterval(() => {
    if (!canConnect(state.token, LOCAL_PROXY) || state.busy) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    load();
  }, REFRESH_MS);

  // デバッグモードの設定を戻す（起動先が空なら /local/status の playerOrigin を待つ）
  renderDebugForm(debugStorageRead() || DEBUG_DEFAULTS);
  updateDebugPreview();

  state.token = sessionRead();
  renderTokenStatus();
  // URL の #archive などで開かれたら、そのタブを先に出す（無ければ「いまの状態」）
  activateTab(String((global.location && global.location.hash) || '').replace(/^#/, ''), {
    silent: true,
  });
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

