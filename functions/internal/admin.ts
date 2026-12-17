/* =========================================================
 * GET / POST /internal/admin
 * ---------------------------------------------------------
 * 運用コンソール（`/admin`）専用。Bearer 認証必須（INTERNAL_TOKEN）。
 * これまで `wrangler d1 execute` で叩いていた運用操作を、
 * ブラウザから（＝SQL を手で書かずに）行うための API。
 *
 *   GET  … いまの状態（停止中か／解除予定／自動生成の停止／次の 24 枠の生成状況と予約）
 *          `?archive=<日数>` … 過去の枠の一覧（台本の有無・生成の成否・休止。本文は含めない）
 *          `?script=<枠>`    … その枠の台本 1 本（本文つき）※ 未来の枠も読める
 *          ※ アーカイブと台本は **読むだけ**（slot_scripts / broadcast_logs へは書き込まない）
 *   POST … action で 1 つだけ操作する
 *     maintenance  … 中断オン（mode='on'）／解除（mode='off'）／
 *                    再開予定だけ更新（mode='schedule'）
 *     generation   … 台本の自動生成を止める（mode='on'）／再開する（mode='off'）
 *                    配信・公開の停止とは独立。Gemini のポリシー違反・障害で
 *                    「新しい台本を作らない」ときに使う（system_configs.generation_paused）
 *                    再開はクォータ枯渇の自動停止（generation_hold_until）も一緒に消す
 *     plan         … 枠にテーマ（kind='theme'）／一字一句の台本（kind='script'）／
 *                    休止（kind='rest'）を予約（同じ枠へ登録し直すと上書き）
 *     cancel-plan  … 予約を取り消す（slot_plans.is_active = 0）
 *     discard-script … **まだ始まっていない枠**の台本と音声を消して作り直しに戻す
 *                    （D1 の slot_scripts / slot_audio / broadcast_logs と R2 の
 *                     audio・meta を消す。次の毎時 10 分の生成が同じ予約から作り直す）
 *
 * 書き込み先は `system_configs`（停止の 2 キー＋自動生成の 2 キー）と `slot_plans`、
 * それに **discard-script の削除だけ**（slot_scripts / slot_audio / broadcast_logs）。
 * 台本の本文を書き換える操作は無い（音声と字幕がずれるため。直すときは消して作り直す）。
 * 秘匿プロンプト（base_prompt 等）には触れない（キーは固定で外から選べない）。
 * 応答は必ず no-store。書き込み後は GET と同じ形の状態を返すので、
 * コンソールは 1 往復で表示を更新できる。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import {
  DEFAULT_MAINTENANCE_MESSAGE,
  DEFAULT_REST_MESSAGE,
  readGeneration,
  readMaintenance,
} from '../_lib/config';
import {
  errorResponse,
  isSafeStorageKey,
  jsonResponse,
  methodNotAllowed,
  NO_STORE,
  parseJsonBody,
  unauthorizedResponse,
} from '../_lib/http';
import {
  isValidSlot,
  jstDateTimeLabel,
  jstSlotLabel,
  nextSlot,
  slotFromMs,
  slotStartMs,
  SLOT_DURATION_MS,
  SLOT_MINUTES,
} from '../_lib/time';
import type { Env } from '../_lib/types';

/** 画面に出す枠数（現在の枠から 24 時間。30 分枠なので 48） */
const HORIZON_HOURS = 24;
const HORIZON_SLOTS = (HORIZON_HOURS * 60) / SLOT_MINUTES;
/** 予約一覧の最大件数 */
const PLANS_LIMIT = 50;

/** アーカイブ（過去の台本）の既定の日数（画面の初期値と揃える） */
const ARCHIVE_DEFAULT_DAYS = 3;
/** さかのぼれる上限（誤操作で全件を読まないため） */
const ARCHIVE_MAX_DAYS = 30;
/** 一覧で返す最大枠数（30 日 = 1440 枠をそのまま返さない。10 日ぶんまで） */
const ARCHIVE_MAX_SLOTS = 480;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 誤操作で数年先に予約しないための上限（internal/system-config と同じ 31 日） */
const MAX_PLAN_DAYS = 31;
const MAX_UNTIL_DAYS = 31;

const MAX_MESSAGE_LEN = 200;
const MAX_THEME_LEN = 200;
const MAX_BRIEF_LEN = 500;
const MAX_PR_LABEL_LEN = 60;
const MAX_NOTE_LEN = 200;
/** 一字一句の台本（kind='script' の script_text）の上限 */
const MAX_SCRIPT_TEXT_LEN = 2000;

/** コンソールが扱う枠プラン（テーマ／一字一句の台本／休止） */
const PLAN_KINDS = ['theme', 'script', 'rest'] as const;
const MAINTENANCE_MODES = ['on', 'off', 'schedule'] as const;
/** 自動生成の停止は「止める／再開する」の 2 つだけ（期限なし） */
const GENERATION_MODES = ['on', 'off'] as const;
const ACTIONS = ['maintenance', 'generation', 'plan', 'cancel-plan', 'discard-script'] as const;

type PlanKind = (typeof PLAN_KINDS)[number];
type MaintenanceMode = (typeof MAINTENANCE_MODES)[number];
type GenerationMode = (typeof GENERATION_MODES)[number];

interface AdminRequest {
  action?: unknown;
  /** maintenance: 'on'（中断） / 'off'（解除） / 'schedule'（再開予定だけ更新） */
  /** generation: 'on'（自動生成を止める） / 'off'（再開する） */
  mode?: unknown;
  /** maintenance: 店内アナウンス。未指定なら今の値のまま、null/空で既定文へ戻す */
  message?: unknown;
  /** maintenance: 解除予定（ISO8601）。null/空で「解除予定なし」 */
  until?: unknown;
  /** plan / cancel-plan / discard-script: 対象枠（YYYY-MM-DDTHH:00 / JST） */
  slot?: unknown;
  /** plan: 'theme' | 'script' | 'rest' */
  kind?: unknown;
  theme?: unknown;
  brief?: unknown;
  /** plan: kind='script' の一字一句の台本 */
  scriptText?: unknown;
  prLabel?: unknown;
  note?: unknown;
}

interface LogRow {
  slot: string;
  status: string;
  is_sponsor: number;
  r2_mp3_key: string | null;
  /** 再生尺（秒。mp3 の実測）。完全キュー型の再生予定の逆算に使う */
  duration_sec?: number | null;
  /** 失敗の理由（1 語。quality_blocked / gemini_* / tts_*）。成功時は null */
  error_code?: string | null;
  /** どの検査で落ちたか（失敗時のみ・1 行）。古い DB では列が無いので任意 */
  error_detail?: string | null;
}

/** 台本があるか（存在確認）と、その再生尺を見る行 */
interface ScriptSlotRow {
  slot: string;
  /** 台本の尺（秒）。古い行・未設定は null（画面が配信ログで補う） */
  duration_sec?: number | null;
}

/* ---------------------------------------------------------
 * アーカイブ（過去の台本）が D1 から読む行
 *   一覧 … slot_scripts / broadcast_logs / slot_plans を突き合わせる
 *   本文 … slot_scripts の 1 行（lines_json / se_json を開く）
 * ------------------------------------------------------- */

/** 一覧で読む台本の行（本文は読まない＝一覧を軽くする） */
interface ArchiveScriptRow {
  slot: string;
  cast_ids: string | null;
  attributes_json: string | null;
  scene_note: string | null;
  line_count: number | null;
  sfx_count: number | null;
  duration_sec: number | null;
  source: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** 一覧で読む配信ログの行（成否と長さだけ） */
interface ArchiveLogRow {
  slot: string;
  status: string | null;
  is_sponsor: number | null;
  duration_sec: number | null;
}

/** 一覧で読む枠プランの行（休止かどうかだけ） */
interface ArchivePlanRow {
  target_slot: string;
  kind: string;
}

/** 本文で読む台本の行（一覧の列＋本文） */
interface ScriptDbRow extends ArchiveScriptRow {
  lines_json: string | null;
  se_json: string | null;
}

/** 台本の状態（画面のバッジの元） */
type LogStatus = 'pending' | 'done' | 'failed';

/** 一覧の 1 行（画面はこの形だけを見る） */
export interface AdminArchiveSlot {
  slot: string;
  label: string;
  startMs: number;
  hasScript: boolean;
  lineCount: number;
  sfxCount: number;
  durationSec: number | null;
  source: string | null;
  logStatus: LogStatus | null;
  isSponsor: boolean;
  planKind: string | null;
  cast: string[];
  sceneNote: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** GET ?archive=<日数> の応答 */
export interface AdminArchive {
  days: number;
  fromSlot: string;
  toSlot: string;
  /** 一覧を読んだ時刻（画面の「〜 に読み込み」） */
  nowLabel: string;
  /** 期間内の枠数（`slots` は上限で切ることがある） */
  total: number;
  slots: AdminArchiveSlot[];
}

/** GET ?script=<枠> の応答（台本 1 本） */
export interface AdminScript {
  slot: string;
  label: string;
  startMs: number;
  source: string;
  durationSec: number;
  lineCount: number;
  sfxCount: number;
  sceneNote: string | null;
  /** 出演（属性名） */
  cast: string[];
  /** speaker_id → 属性名（画面が行に名前を付けるのに使う） */
  attributes: Record<string, string>;
  lines: unknown[];
  se: unknown[];
  createdAt: string | null;
  updatedAt: string | null;
}

interface PlanDbRow {
  target_slot: string;
  kind: string;
  theme: string | null;
  brief: string | null;
  script_text: string | null;
  message: string | null;
  pr_label: string | null;
  is_active: number;
  note: string | null;
  updated_at: string;
}

interface SponsorResultRow {
  target_slot: string;
}

/** GET / POST で共通の状態（コンソールが描画に使う最小限） */
export interface AdminState {
  ok: true;
  nowMs: number;
  nowLabel: string;
  currentSlot: string;
  maintenance: {
    active: boolean;
    mode: 'on' | 'off';
    message: string | null;
    /** 解除予定（ISO8601 UTC）。無期限・未設定は null */
    until: string | null;
    untilLabel: string | null;
  };
  /** 台本の自動生成（公開の停止とは独立。system_configs.generation_paused / generation_hold_until） */
  generation: {
    /** 人が「自動生成を止める」を押している（期限なし） */
    paused: boolean;
    /** クォータ枯渇の自動停止の解除予定（ISO8601 UTC）。無ければ null */
    holdUntil: string | null;
    /** holdUntil の表示用（JST）。無ければ null */
    holdLabel: string | null;
    /** いま生成を止めている（paused または holdUntil が未来） */
    blocked: boolean;
    mode: 'on' | 'off';
  };
  defaults: { maintenanceMessage: string; restMessage: string };
  /** 1 枠の長さ（分）。画面はこれに従う（配信は 30 分枠なので 30） */
  slotMinutes: number;
  slots: Array<{
    slot: string;
    startMs: number;
    label: string;
    /** broadcast_logs.status（行が無ければ null） */
    logStatus: 'pending' | 'done' | 'failed' | null;
    /** 失敗の理由（1 語。quality_blocked / gemini_* / tts_*）。成功・未生成は null */
    errorCode: string | null;
    /** どの検査で落ちたか（1 行・最大 300 文字）。無ければ null */
    errorDetail: string | null;
    isSponsor: boolean;
    /** 音声（mp3）が用意できている＝停止・休止が明けたらすぐ配信できる */
    ready: boolean;
    /** 台本（slot_scripts）がある＝「台本」で中身を読め、「消去」で作り直せる */
    hasGenerated: boolean;
    /**
     * 再生尺（秒）。配信ログ（mp3 の実測）→ 台本の尺の順で補い、無ければ null。
     * 30 分に丸めない（尺はそのまま）。画面は完全キュー型の再生予定時刻を
     * 「いまの枠の開始＋尺の積み上げ」で逆算する（尺が無い行から先は未定）
     */
    durationSec: number | null;
    plan: {
      kind: string;
      theme: string | null;
      brief: string | null;
      message: string | null;
      prLabel: string | null;
      note: string | null;
      /** kind='script' の一字一句の台本（それ以外は null） */
      scriptText: string | null;
      /** script_text の有無（アーカイブの行と同じ名前） */
      hasScript: boolean;
    } | null;
  }>;
  plans: Array<{
    slot: string;
    label: string;
    /** 予約の設定時刻（枠の頭・epoch ms）。画面は「設定時刻が来たか」の判定に使う */
    startMs: number;
    kind: string;
    theme: string | null;
    brief: string | null;
    message: string | null;
    prLabel: string | null;
    note: string | null;
    /** kind='script' の一字一句の台本（それ以外は null） */
    scriptText: string | null;
    updatedAt: string | null;
  }>;
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST') return methodNotAllowed('GET, POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  if (method === 'GET') {
    const url = new URL(request.url);
    try {
      // 台本 1 本（本文つき）: `?script=2026-12-10T15:00`
      const scriptSlot = url.searchParams.get('script');
      if (scriptSlot !== null) return await scriptResponse(env, scriptSlot);

      // 過去の枠の一覧: `?archive=3`
      const days = archiveDays(url.searchParams.get('archive'));
      if (days !== null) {
        const archive = await buildArchive(env, days);
        return jsonResponse({ ok: true, archive }, 200, { 'cache-control': NO_STORE });
      }

      return jsonResponse(await buildState(env), 200, { 'cache-control': NO_STORE });
    } catch {
      return errorResponse(500, 'internal_error');
    }
  }

  const body = (await parseJsonBody<AdminRequest>(request)) ?? {};
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (!(ACTIONS as readonly string[]).includes(action)) return errorResponse(400, 'invalid_action');

  const nowMs = Date.now();
  const warnings: string[] = [];
  let applied: Record<string, unknown>;

  try {
    if (action === 'maintenance') {
      const result = normalizeMaintenance(body, nowMs);
      if (!result.ok) return errorResponse(400, result.code);
      await applyUpdates(env, result.updates);
      warnings.push(...result.warnings);
      applied = { action, mode: result.mode };
    } else if (action === 'generation') {
      const result = normalizeGeneration(body);
      if (!result.ok) return errorResponse(400, result.code);
      await applyUpdates(env, result.updates);
      applied = { action, mode: result.mode };
    } else if (action === 'plan') {
      const result = normalizePlan(body, nowMs);
      if (!result.ok) return errorResponse(400, result.code);
      await upsertPlan(env, result.row);
      applied = { action, slot: result.row.slot, kind: result.row.kind };
    } else if (action === 'discard-script') {
      const result = await discardScript(env, body.slot, nowMs);
      if (!result.ok) return errorResponse(result.status, result.code);
      warnings.push(...result.warnings);
      applied = { action, slot: result.slot, removed: result.removed };
    } else {
      const slot = body.slot;
      if (!isValidSlot(slot)) return errorResponse(400, 'invalid_slot');
      const outcome = await env.DB.prepare(
        "UPDATE slot_plans SET is_active = 0, updated_at = datetime('now') WHERE target_slot = ?"
      )
        .bind(slot)
        .run();
      applied = { action, slot, changed: Number(outcome?.meta?.changes ?? 0) };
    }
  } catch {
    return errorResponse(500, 'internal_error');
  }

  let state: AdminState;
  try {
    state = await buildState(env);
  } catch {
    // 書き込みは成功している。状態が読めなくても操作は失敗にしない
    return jsonResponse({ ok: true, applied, warnings }, 200, { 'cache-control': NO_STORE });
  }

  // 状態を見てから出す「あとで気づく」注意（枠が既に生成済み など）
  warnings.push(...stateWarnings(state, applied));
  return jsonResponse({ ...state, applied, warnings }, 200, { 'cache-control': NO_STORE });
};



/* ---------------------------------------------------------
 * 状態の読み取り（GET / 書き込み後の共通処理）
 * ------------------------------------------------------- */

async function buildState(env: Env): Promise<AdminState> {
  const nowMs = Date.now();
  const currentSlot = slotFromMs(nowMs);
  const slots = slotHorizon(currentSlot, HORIZON_SLOTS);
  const lastSlot = slots[slots.length - 1];

  const maintenance = await readMaintenance(env);
  const generation = await readGeneration(env);

  const [logs, plansInRange, sponsors, plans, generated] = await Promise.all([
    readLogRows(env, currentSlot, lastSlot),
    env.DB.prepare(
      'SELECT target_slot, kind, theme, brief, script_text, message, pr_label, is_active, note, updated_at ' +
        'FROM slot_plans WHERE is_active = 1 AND target_slot >= ? AND target_slot <= ?'
    )
      .bind(currentSlot, lastSlot)
      .all<PlanDbRow>(),
    env.DB.prepare(
      'SELECT target_slot FROM sponsor_schedules WHERE is_active = 1 AND target_slot >= ? AND target_slot <= ?'
    )
      .bind(currentSlot, lastSlot)
      .all<SponsorResultRow>(),
    env.DB.prepare(
      'SELECT target_slot, kind, theme, brief, script_text, message, pr_label, is_active, note, updated_at ' +
        'FROM slot_plans WHERE is_active = 1 AND target_slot >= ? ORDER BY target_slot ASC LIMIT ?'
    )
      .bind(currentSlot, PLANS_LIMIT)
      .all<PlanDbRow>(),
    // 台本そのものがある枠（「台本」で読める・「消去」で作り直せる）と、その再生尺
    env.DB.prepare('SELECT slot, duration_sec FROM slot_scripts WHERE slot >= ? AND slot <= ?')
      .bind(currentSlot, lastSlot)
      .all<ScriptSlotRow>(),
  ]);

  const logBySlot = new Map<string, LogRow>();
  for (const row of logs) logBySlot.set(row.slot, row);
  const planBySlot = new Map<string, PlanDbRow>();
  for (const row of plansInRange.results ?? []) planBySlot.set(row.target_slot, row);
  const sponsorSlots = new Set<string>((sponsors.results ?? []).map((row) => row.target_slot));
  const generatedSlots = new Set<string>((generated.results ?? []).map((row) => row.slot));
  // 台本の尺（秒）。完全キュー型の再生予定時刻の逆算に使う（音声ができたら配信ログの実測を優先）
  const scriptDurationBySlot = new Map<string, number>();
  for (const row of generated.results ?? []) {
    const seconds = numberOrNull(row.duration_sec);
    if (seconds !== null && seconds > 0) scriptDurationBySlot.set(row.slot, seconds);
  }

  return {
    ok: true,
    nowMs,
    nowLabel: jstDateTimeLabel(nowMs),
    currentSlot,
    maintenance: {
      active: maintenance.active,
      mode: maintenance.active ? 'on' : 'off',
      message: maintenance.message,
      until: maintenance.until,
      untilLabel: maintenance.until ? jstDateTimeLabel(Date.parse(maintenance.until)) : null,
    },
    generation: {
      paused: generation.paused,
      holdUntil: generation.holdUntil,
      holdLabel: generation.holdUntil ? jstDateTimeLabel(Date.parse(generation.holdUntil)) : null,
      blocked: generation.blocked,
      mode: generation.paused ? 'on' : 'off',
    },
    defaults: {
      maintenanceMessage: DEFAULT_MAINTENANCE_MESSAGE,
      restMessage: DEFAULT_REST_MESSAGE,
    },
    // 枠の長さはサーバーが決める（画面はこの値に従う。30 分枠なら 30）
    slotMinutes: SLOT_MINUTES,
    slots: slots.map((slot) => {
      const log = logBySlot.get(slot) ?? null;
      const plan = planBySlot.get(slot) ?? null;
      const isSponsor = sponsorSlots.has(slot);
      const logStatus =
        log && (log.status === 'done' || log.status === 'pending' || log.status === 'failed')
          ? (log.status as 'pending' | 'done' | 'failed')
          : null;
      return {
        slot,
        startMs: slotStartMs(slot),
        label: jstSlotLabel(slot),
        logStatus,
        // 落ちた理由（管理画面の「生成失敗」の横に出す。成功時は null）
        errorCode: logStatus === 'failed' ? (log?.error_code ?? null) : null,
        errorDetail: logStatus === 'failed' ? (log?.error_detail ?? null) : null,
        isSponsor,
        // done = 生成とアップロードが終わっている（案件枠は固定 MP3 なので常に用意済み）
        ready: isSponsor || logStatus === 'done',
        hasGenerated: generatedSlots.has(slot),
        // 再生尺（秒）。実際に鳴る長さ（配信ログ＝mp3 の実測）を優先し、音声がまだ
        // 無い枠は台本の尺（slot_scripts.duration_sec）で補う。どちらも無ければ null（未定。
        // 何分で補うかは画面側の判断に任せ、ここでは丸めない）
        durationSec: numberOrNull(log?.duration_sec) ?? scriptDurationBySlot.get(slot) ?? null,
        plan: plan
          ? {
              kind: plan.kind,
              theme: plan.theme,
              brief: plan.brief,
              message: plan.message,
              prLabel: plan.pr_label,
              note: plan.note,
              scriptText: plan.kind === 'script' ? plan.script_text : null,
              hasScript: Boolean(plan.script_text),
            }
          : null,
      };
    }),
    plans: (plans.results ?? []).map((row) => ({
      slot: row.target_slot,
      label: jstSlotLabel(row.target_slot),
      // 予約の設定時刻（画面は「設定時刻が来たか」の判定に使う）
      startMs: slotStartMs(row.target_slot),
      kind: row.kind,
      theme: row.theme,
      brief: row.brief,
      message: row.message,
      prLabel: row.pr_label,
      note: row.note,
      scriptText: row.kind === 'script' ? row.script_text : null,
      updatedAt: row.updated_at ?? null,
    })),
  };
}

/**
 * 窓の枠の台帳を読む（`error_code` / `error_detail` つき）。
 * `error_detail` は 2026-12-14 に足した列なので、まだ足していない DB でも
 * 管理画面が 500 にならないよう、読めなければ従来の列だけで読み直す
 * （画面は理由を「不明」として出す）。
 */
async function readLogRows(env: Env, fromSlot: string, toSlot: string): Promise<LogRow[]> {
  try {
    const result = await env.DB.prepare(
      'SELECT slot, status, is_sponsor, r2_mp3_key, error_code, error_detail, duration_sec ' +
        'FROM broadcast_logs WHERE slot >= ? AND slot <= ?'
    )
      .bind(fromSlot, toSlot)
      .all<LogRow>();
    return result.results ?? [];
  } catch {
    const fallback = await env.DB.prepare(
      'SELECT slot, status, is_sponsor, r2_mp3_key, duration_sec FROM broadcast_logs WHERE slot >= ? AND slot <= ?'
    )
      .bind(fromSlot, toSlot)
      .all<LogRow>();
    return fallback.results ?? [];
  }
}

/** currentSlot から count 枠ぶんの枠文字列（JST の正時） */
function slotHorizon(currentSlot: string, count: number): string[] {
  const slots: string[] = [];
  let slot = currentSlot;
  for (let index = 0; index < count; index += 1) {
    slots.push(slot);
    slot = nextSlot(slot);
  }
  return slots;
}

/* ---------------------------------------------------------
 * メンテナンス（中断オン／オフ／再開予定）
 * ------------------------------------------------------- */

interface MaintenancePlan {
  ok: true;
  mode: MaintenanceMode;
  updates: Array<[string, string | null]>;
  warnings: string[];
}

/** 入力の検証と system_configs への更新内容づくり */
function normalizeMaintenance(
  body: AdminRequest,
  nowMs: number
): MaintenancePlan | { ok: false; code: string } {
  const rawMode = typeof body.mode === 'string' ? body.mode.trim() : '';
  if (!(MAINTENANCE_MODES as readonly string[]).includes(rawMode)) {
    return { ok: false, code: 'invalid_mode' };
  }
  const mode = rawMode as MaintenanceMode;
  const updates: Array<[string, string | null]> = [];
  const warnings: string[] = [];

  // 解除: フラグを落として解除予定を消す（メッセージは次回のために残す）
  if (mode === 'off') {
    updates.push(['maintenance_mode', 'false']);
    updates.push(['maintenance_until', null]);
    return { ok: true, mode, updates, warnings };
  }

  const message = textField(body.message, MAX_MESSAGE_LEN);
  if (message === false) return { ok: false, code: 'invalid_value' };

  const until = untilField(body.until, nowMs);
  if (until === false) return { ok: false, code: 'invalid_until' };
  if (mode === 'schedule' && !until) return { ok: false, code: 'until_required' };

  updates.push(['maintenance_mode', 'true']);
  // 「未指定（undefined）」は今の値のまま、「null/空」は削除して既定文へ戻す
  if (message !== undefined) updates.push(['maintenance_message', message]);
  if (until !== undefined) updates.push(['maintenance_until', until]);

  if (until) {
    const untilMs = Date.parse(until);
    // UTCMinutes は JST でも同じ（時差は 9 時間ちょうど）
    if (new Date(untilMs).getUTCMinutes() !== 0) {
      warnings.push('再開は枠の頭（毎時 00 分）に合わせると、その枠が用意でき次第ひらきます');
    }
  }
  return { ok: true, mode, updates, warnings };
}

/* ---------------------------------------------------------
 * 自動生成の停止（台本の生成だけを止める）
 * ------------------------------------------------------- */

interface GenerationPlan {
  ok: true;
  mode: GenerationMode;
  updates: Array<[string, string | null]>;
}

/**
 * 入力の検証と system_configs への更新内容づくり。
 *
 * `on` は `generation_paused='true'` を書き、`off` はキーを消す（＝既定の「生成する」）。
 * 公開ページの停止（maintenance_mode）とは独立していて、**配信も公開も止めない**。
 * 手動の `on` に期限は持たせない（Gemini 側の復旧は人が判断する）。
 * `off` はクォータ枯渇の自動停止（generation_hold_until）も一緒に消す
 * （「人が再開した」なら待つ理由が無いため）。
 */
function normalizeGeneration(body: AdminRequest): GenerationPlan | { ok: false; code: string } {
  const rawMode = typeof body.mode === 'string' ? body.mode.trim() : '';
  if (!(GENERATION_MODES as readonly string[]).includes(rawMode)) {
    return { ok: false, code: 'invalid_mode' };
  }
  const mode = rawMode as GenerationMode;
  const updates: Array<[string, string | null]> =
    mode === 'on'
      ? [['generation_paused', 'true']]
      : [
          ['generation_paused', null],
          ['generation_hold_until', null],
        ];
  return { ok: true, mode, updates };
}

/** system_configs の UPSERT / DELETE（1 トランザクションでまとめて） */
async function applyUpdates(env: Env, updates: Array<[string, string | null]>): Promise<void> {
  if (!updates.length) return;
  const statements = updates.map(([key, value]) =>
    value === null
      ? env.DB.prepare('DELETE FROM system_configs WHERE config_key = ?').bind(key)
      : env.DB.prepare(
          'INSERT INTO system_configs (config_key, config_value, updated_at) ' +
            "VALUES (?, ?, datetime('now')) " +
            'ON CONFLICT(config_key) DO UPDATE SET ' +
            "config_value = excluded.config_value, updated_at = datetime('now')"
        ).bind(key, value)
  );
  await env.DB.batch(statements);
}

/** 解除予定の検証: undefined（未指定）/ null（解除予定なし）/ ISO8601 */
function untilField(value: unknown, nowMs: number): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return false;
  // 過去の時刻は「もう明けている」ので受け付けない（解除は mode='off'）
  if (ms <= nowMs) return false;
  if (ms - nowMs > MAX_UNTIL_DAYS * DAY_MS) return false;
  return new Date(ms).toISOString();
}


/* ---------------------------------------------------------
 * 枠プラン（テーマ／一字一句の台本／休止の予約）
 * ------------------------------------------------------- */

interface PlanRecord {
  slot: string;
  kind: PlanKind;
  theme: string | null;
  brief: string | null;
  /** kind='script' の一字一句の台本（生成バッチがそのまま読む） */
  scriptText: string | null;
  message: string | null;
  prLabel: string | null;
  note: string | null;
}

function normalizePlan(
  body: AdminRequest,
  nowMs: number
): { ok: true; row: PlanRecord } | { ok: false; code: string } {
  const slot = body.slot;
  if (!isValidSlot(slot)) return { ok: false, code: 'invalid_slot' };
  const startMs = slotStartMs(slot);
  // 終わった枠には予約できない（今の枠はまだ間に合うので許可）
  if (startMs + SLOT_DURATION_MS <= nowMs) return { ok: false, code: 'slot_in_past' };
  if (startMs - nowMs > MAX_PLAN_DAYS * DAY_MS) return { ok: false, code: 'slot_too_far' };

  const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
  if (!(PLAN_KINDS as readonly string[]).includes(rawKind)) {
    return { ok: false, code: 'invalid_kind' };
  }
  const kind = rawKind as PlanKind;

  const theme = textField(body.theme, MAX_THEME_LEN);
  if (theme === false) return { ok: false, code: 'invalid_value' };
  const brief = textField(body.brief, MAX_BRIEF_LEN);
  if (brief === false) return { ok: false, code: 'invalid_value' };
  const message = textField(body.message, MAX_MESSAGE_LEN);
  if (message === false) return { ok: false, code: 'invalid_value' };
  const prLabel = textField(body.prLabel, MAX_PR_LABEL_LEN);
  if (prLabel === false) return { ok: false, code: 'invalid_value' };
  const note = textField(body.note, MAX_NOTE_LEN);
  if (note === false) return { ok: false, code: 'invalid_value' };
  const scriptText = scriptField(body.scriptText, MAX_SCRIPT_TEXT_LEN);
  if (scriptText === false) return { ok: false, code: 'invalid_value' };

  const themeText = theme ?? null;
  if (kind === 'theme' && !themeText) return { ok: false, code: 'theme_required' };
  const scriptBody = scriptText ?? null;
  if (kind === 'script' && !scriptBody) return { ok: false, code: 'script_text_required' };

  return {
    ok: true,
    row: {
      slot,
      kind,
      // 使わない列は null にして、前の予約の値との取り違えを防ぐ
      theme: kind === 'theme' ? themeText : null,
      brief: kind === 'theme' ? brief ?? null : null,
      scriptText: kind === 'script' ? scriptBody : null,
      message: kind === 'rest' ? message ?? null : null,
      prLabel: prLabel ?? null,
      note: note ?? null,
    },
  };
}

async function upsertPlan(env: Env, row: PlanRecord): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO slot_plans ' +
      '(target_slot, kind, theme, brief, script_text, message, pr_label, is_active, note, created_at, updated_at) ' +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, datetime('now'), datetime('now')) " +
      'ON CONFLICT(target_slot) DO UPDATE SET ' +
      'kind = excluded.kind, theme = excluded.theme, brief = excluded.brief, ' +
      // コンソールが扱う 3 種類（テーマ／台本／休止）だけを残す。
      // 使わない列は null で上書きする（古い本文が残ると取り違える）
      'script_text = excluded.script_text, message = excluded.message, pr_label = excluded.pr_label, ' +
      "is_active = 1, note = excluded.note, updated_at = datetime('now')"
  )
    .bind(row.slot, row.kind, row.theme, row.brief, row.scriptText, row.message, row.prLabel, row.note)
    .run();
}

/* ---------------------------------------------------------
 * 台本の消去（作り直しに戻す）
 * ---------------------------------------------------------
 * 生成済みの台本と音声を消すと、次の毎時 10 分の生成が同じ枠プランから
 * もう一度作る。本文を手で書き換えると音声と字幕がずれるので、
 * 「直したい」ときはこの消去 → 作り直し（または台本の予約で入れ直す）を使う。
 *
 * 消すのは **まだ始まっていない枠**だけ。配信済み・配信中の記録は残す
 * （アーカイブと、直前一枠のキャスト参照が壊れるため）。
 * 案件枠（固定音声）も消さない。R2 の `logs/` は人が読む永久保存なので残す。
 * ------------------------------------------------------- */

interface DiscardLogRow {
  slot: string;
  status: string;
  is_sponsor: number;
  r2_mp3_key: string | null;
  r2_meta_key: string | null;
}

interface DiscardAudioRow {
  slot: string;
  mp3_key: string | null;
}

interface DiscardOutcome {
  ok: true;
  slot: string;
  removed: {
    /** slot_scripts の行を消した */
    script: boolean;
    /** slot_audio の行を消した */
    audio: boolean;
    /** broadcast_logs の行を消した */
    log: boolean;
    /** R2 から消したキー */
    files: string[];
  };
  warnings: string[];
}

async function discardScript(
  env: Env,
  rawSlot: unknown,
  nowMs: number
): Promise<DiscardOutcome | { ok: false; status: number; code: string }> {
  if (!isValidSlot(rawSlot)) return { ok: false, status: 400, code: 'invalid_slot' };
  const slot = rawSlot;
  // 始まっている枠（配信中・配信済み）は消さない
  if (slotStartMs(slot) <= nowMs) return { ok: false, status: 400, code: 'slot_started' };

  const [log, sponsor, script, audio] = await Promise.all([
    env.DB.prepare(
      'SELECT slot, status, is_sponsor, r2_mp3_key, r2_meta_key FROM broadcast_logs WHERE slot = ?'
    )
      .bind(slot)
      .first<DiscardLogRow>(),
    env.DB.prepare('SELECT target_slot FROM sponsor_schedules WHERE target_slot = ? AND is_active = 1')
      .bind(slot)
      .first<SponsorResultRow>(),
    env.DB.prepare('SELECT slot FROM slot_scripts WHERE slot = ?').bind(slot).first<ScriptSlotRow>(),
    env.DB.prepare('SELECT slot, mp3_key FROM slot_audio WHERE slot = ?')
      .bind(slot)
      .first<DiscardAudioRow>(),
  ]);

  // 案件枠は固定音声。消すと配信できないので受け付けない
  if (sponsor || (log && Number(log.is_sponsor) === 1)) {
    return { ok: false, status: 400, code: 'sponsor_slot' };
  }
  // 何も無い枠（まだ生成していない）は消すものが無い
  if (!log && !script && !audio) return { ok: false, status: 404, code: 'not_found' };

  await env.DB.batch([
    env.DB.prepare('DELETE FROM slot_scripts WHERE slot = ?').bind(slot),
    env.DB.prepare('DELETE FROM slot_audio WHERE slot = ?').bind(slot),
    env.DB.prepare('DELETE FROM broadcast_logs WHERE slot = ?').bind(slot),
  ]);

  // R2（音声と配信契約）。消せなくても D1 は消えているので、操作は失敗にしない
  const keys: string[] = [];
  const addKey = (value: unknown) => {
    if (typeof value !== 'string' || !value) return;
    if (!isSafeStorageKey(value) || keys.includes(value)) return;
    keys.push(value);
  };
  addKey(log?.r2_mp3_key);
  addKey(audio?.mp3_key);
  addKey(log?.r2_meta_key);
  // 配信契約は `meta/{slot}.json` 固定（ログの行が無い枠でも残さない）
  addKey(`meta/${slot}.json`);
  const warnings: string[] = [];
  const files: string[] = [];
  if (keys.length > 0) {
    if (!env.BUCKET) {
      warnings.push('ストレージ（R2）が未設定です。音声と配信契約のファイルは消えていません');
    } else {
      for (const key of keys) {
        try {
          await env.BUCKET.delete(key);
          files.push(key);
        } catch {
          warnings.push(
            `ファイルを消せませんでした（${key}）。台本は消えているので、次の生成で作り直します`
          );
        }
      }
    }
  }

  return {
    ok: true,
    slot,
    removed: { script: Boolean(script), audio: Boolean(audio), log: Boolean(log), files },
    warnings,
  };
}


/* ---------------------------------------------------------
 * 書き込み後の注意（既に生成済み・案件枠 など）
 * ------------------------------------------------------- */

function stateWarnings(state: AdminState, applied: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const action = applied.action;

  if (action === 'plan' || action === 'cancel-plan') {
    const slot = typeof applied.slot === 'string' ? applied.slot : '';
    const entry = state.slots.find((item) => item.slot === slot);
    if (!entry) return warnings;
    if (entry.isSponsor) {
      warnings.push('この枠は案件枠（固定音声）です。枠プランより案件が優先されます');
    }
    if (entry.ready) {
      warnings.push(
        'この枠は音声が用意済みです。予約しても反映されません（「消去」で台本を消してから登録し直してください）'
      );
    }
    if (entry.startMs - state.nowMs < SLOT_DURATION_MS && !entry.ready) {
      warnings.push('1 時間以内に始まる枠です。生成は毎時 10 分なので、間に合わないことがあります');
    }
    if (state.generation.blocked) {
      warnings.push('自動生成を止めています。再開するまで、この枠の音声は用意されません');
    } else if (state.maintenance.active) {
      warnings.push('公開は停止中ですが、生成は続けています。解除すればこの枠をそのまま使えます');
    }
    return warnings;
  }

  if (action === 'discard-script') {
    const slot = typeof applied.slot === 'string' ? applied.slot : '';
    const entry = state.slots.find((item) => item.slot === slot);
    if (!entry) return warnings;
    // 予約が残っていれば、次の生成で同じ内容から作り直す
    if (entry.plan && entry.plan.kind === 'rest') {
      warnings.push(
        'この枠は休止の予約です。次の生成でも休止のままなので、配信するなら「編集」で種類を変えてください'
      );
    } else if (entry.plan) {
      warnings.push(
        '予約は残しています。次の生成で同じ内容から作り直します（内容を変えるなら「編集」で直してください）'
      );
    } else {
      warnings.push('この枠の予約はありません。次の生成では、いつもの自動生成の内容になります');
    }
    if (entry.startMs - state.nowMs < SLOT_DURATION_MS) {
      warnings.push('1 時間以内に始まる枠です。生成は毎時 10 分なので、間に合わないことがあります');
    }
    if (state.generation.blocked) {
      warnings.push('自動生成を止めています。再開するまで、この枠は音声がありません（客には「準備中」が出ます）');
    } else if (state.maintenance.active) {
      warnings.push('公開は停止中ですが、生成は続けています（解除すればこの枠をそのまま使えます）');
    }
    return warnings;
  }

  if (action === 'generation') {
    if (state.generation.paused) {
      warnings.push(
        '自動生成を止めました。止めている間は台本と音声が作られません（客には「準備中」が出ます）。公開ページの停止（停止／メンテナンス）とは別のスイッチです'
      );
    } else if (state.generation.blocked) {
      warnings.push(
        `自動生成はクォータ枯渇のため ${state.generation.holdLabel ?? ''} まで止まります（解除予定を過ぎると自動で再開します）`
      );
    } else {
      warnings.push('自動生成を再開しました。次の毎時 10 分の生成から反映されます');
    }
    return warnings;
  }

  if (action === 'maintenance' && state.generation.blocked) {
    warnings.push('自動生成も止めています。解除しても、止めている間の枠は音声がありません');
  }

  if (action === 'maintenance' && state.maintenance.until) {
    const untilMs = Date.parse(state.maintenance.until);
    const slot = slotFromMs(untilMs);
    const entry = state.slots.find((item) => item.slot === slot);
    if (entry && !entry.ready) {
      warnings.push(`${jstSlotLabel(slot)} の音声はまだありません（毎時 10 分の生成で用意されます）`);
    }
    if (!entry) {
      warnings.push('解除予定が 24 時間より先です。その枠の音声は前日までに生成されます');
    }
  }
  return warnings;
}

/* ---------------------------------------------------------
 * アーカイブ（過去の台本）＝ 読むだけ
 * ---------------------------------------------------------
 * 音声 `audio/{slot}.mp3` は容量対策で 1 日ほどで R2 から消えるが、
 * 台本は D1 `slot_scripts` に残る。コンソールはここから読み返す。
 * 一覧（?archive=）は本文を載せず、本文（?script=）は選んだ枠だけ 1 本ずつ。
 * ------------------------------------------------------- */

/**
 * `?archive=` の値を日数に（未指定なら null ＝ アーカイブではない）。
 * 読めない値は既定の 3 日、範囲は 1〜30 日に丸める。
 */
function archiveDays(raw: string | null): number | null {
  if (raw === null) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return ARCHIVE_DEFAULT_DAYS;
  return Math.min(ARCHIVE_MAX_DAYS, Math.max(1, value));
}

/** 過去 days 日ぶんの枠を新しい順に返す（本文は含めない） */
async function buildArchive(env: Env, days: number): Promise<AdminArchive> {
  const nowMs = Date.now();
  const toSlot = slotFromMs(nowMs);
  const fromSlot = slotFromMs(nowMs - days * DAY_MS);

  const [scripts, logs, plans] = await Promise.all([
    env.DB.prepare(
      'SELECT slot, cast_ids, attributes_json, scene_note, line_count, sfx_count, duration_sec, source, ' +
        'created_at, updated_at FROM slot_scripts WHERE slot >= ? AND slot <= ?'
    )
      .bind(fromSlot, toSlot)
      .all<ArchiveScriptRow>(),
    env.DB.prepare(
      'SELECT slot, status, is_sponsor, duration_sec FROM broadcast_logs WHERE slot >= ? AND slot <= ?'
    )
      .bind(fromSlot, toSlot)
      .all<ArchiveLogRow>(),
    env.DB.prepare(
      'SELECT target_slot, kind FROM slot_plans WHERE is_active = 1 AND target_slot >= ? AND target_slot <= ?'
    )
      .bind(fromSlot, toSlot)
      .all<ArchivePlanRow>(),
  ]);

  const scriptBySlot = new Map<string, ArchiveScriptRow>();
  for (const row of scripts.results ?? []) scriptBySlot.set(row.slot, row);
  const logBySlot = new Map<string, ArchiveLogRow>();
  for (const row of logs.results ?? []) logBySlot.set(row.slot, row);
  const planBySlot = new Map<string, ArchivePlanRow>();
  for (const row of plans.results ?? []) planBySlot.set(row.target_slot, row);

  // 台本・配信ログ・予約のどれかがある枠だけを並べる（新しい順）
  const slots = [...new Set([...scriptBySlot.keys(), ...logBySlot.keys(), ...planBySlot.keys()])]
    .filter((slot) => isValidSlot(slot))
    .sort()
    .reverse();

  return {
    days,
    fromSlot,
    toSlot,
    nowLabel: jstDateTimeLabel(nowMs),
    total: slots.length,
    slots: slots.slice(0, ARCHIVE_MAX_SLOTS).map((slot) => {
      const script = scriptBySlot.get(slot) ?? null;
      const log = logBySlot.get(slot) ?? null;
      const plan = planBySlot.get(slot) ?? null;
      return {
        slot,
        label: jstSlotLabel(slot),
        startMs: slotStartMs(slot),
        hasScript: Boolean(script),
        lineCount: script ? Number(script.line_count) || 0 : 0,
        sfxCount: script ? Number(script.sfx_count) || 0 : 0,
        // 台本の長さが無ければ配信ログの長さ（mp3 の実測）で補う
        durationSec: numberOrNull(script?.duration_sec) ?? numberOrNull(log?.duration_sec),
        source: script && script.source ? script.source : null,
        logStatus: normalizeLogStatus(log?.status),
        isSponsor: Boolean(log && log.is_sponsor),
        planKind: plan ? plan.kind : null,
        cast: script ? castLabels(script) : [],
        sceneNote: script ? script.scene_note ?? null : null,
        createdAt: script ? script.created_at ?? null : null,
        updatedAt: script ? script.updated_at ?? null : null,
      };
    }),
  };
}

/** 台本 1 本を D1 から読む（無ければ null） */
async function readScript(env: Env, slot: string): Promise<AdminScript | null> {
  const row = await env.DB.prepare(
    'SELECT slot, cast_ids, attributes_json, scene_note, lines_json, se_json, line_count, sfx_count, ' +
      'duration_sec, source, created_at, updated_at FROM slot_scripts WHERE slot = ?'
  )
    .bind(slot)
    .first<ScriptDbRow>();

  if (!row) return null;

  const lines = parseArray(row.lines_json);
  const se = parseArray(row.se_json);
  return {
    slot: row.slot,
    label: jstSlotLabel(row.slot),
    startMs: slotStartMs(row.slot),
    source: row.source || 'llm',
    // 長さが無い古い行は 1 枠ぶん（60 分）として返す（画面の時刻表示を壊さない）
    durationSec: numberOrNull(row.duration_sec) ?? SLOT_DURATION_MS / 1000,
    lineCount: Number(row.line_count) || lines.length,
    sfxCount: Number(row.sfx_count) || se.length,
    sceneNote: row.scene_note ?? null,
    cast: castLabels(row),
    attributes: parseJson<Record<string, string>>(row.attributes_json) ?? {},
    lines,
    se,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

/** `?script=<枠>` の応答（枠の形が違えば 400、無ければ 404） */
async function scriptResponse(env: Env, rawSlot: string): Promise<Response> {
  if (!isValidSlot(rawSlot)) return errorResponse(400, 'invalid_slot');
  const script = await readScript(env, rawSlot);
  if (!script) {
    return jsonResponse({ ok: false, error: 'not_found', slot: rawSlot }, 404, {
      'cache-control': NO_STORE,
    });
  }
  return jsonResponse({ ok: true, script }, 200, { 'cache-control': NO_STORE });
}

/** 出演者の属性名（cast_ids の順。ID が引けなければ attributes の値で補う） */
function castLabels(row: ArchiveScriptRow): string[] {
  const attributes = parseJson<Record<string, string>>(row.attributes_json) ?? {};
  const names: string[] = [];
  for (const id of parseIdList(row.cast_ids)) {
    const name = attributes[id];
    if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
  }
  if (!names.length) {
    for (const name of Object.values(attributes)) {
      if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** broadcast_logs.status → 画面が知っている 3 つだけ（それ以外は null） */
function normalizeLogStatus(status: string | null | undefined): LogStatus | null {
  return status === 'done' || status === 'pending' || status === 'failed' ? status : null;
}

/** 正の数だけ通す（0・null・NaN は null） */
function numberOrNull(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** JSON 列を読む（壊れていても例外にしない＝画面は「無い」として扱う） */
function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** `cast_ids`（JSON の配列）→ string[] */
function parseIdList(raw: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(raw);
  return Array.isArray(parsed)
    ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

/** `lines_json` / `se_json`（JSON の配列）→ 配列（読めなければ空） */
function parseArray(raw: string | null | undefined): unknown[] {
  const parsed = parseJson<unknown>(raw);
  return Array.isArray(parsed) ? parsed : [];
}

/* ---------------------------------------------------------
 * 小物
 * ------------------------------------------------------- */

/**
 * 文字列フィールドの正規化。
 *   undefined … 未指定（今の値のまま）
 *   null / 空文字 … null（削除して既定へ戻す）
 *   false … 型違いで不正
 */
function textField(value: unknown, max: number): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const text = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.slice(0, max);
}

/**
 * 一字一句の台本（script_text）の正規化。
 * 台本は改行で「行」を分けるので、`textField` と違って **改行は残す**。
 *   ・改行コードは \n に揃える
 *   ・制御文字は空白、行内の連続空白は 1 つ、行頭行末は削る
 *   ・空行 3 つ以上は 1 つに詰める（貼り付けの余白を落とす）
 */
function scriptField(value: unknown, max: number): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const text = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  return text.slice(0, max);
}

