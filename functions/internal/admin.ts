/* =========================================================
 * GET / POST /internal/admin
 * ---------------------------------------------------------
 * 運用コンソール（`/admin`）専用。Bearer 認証必須（INTERNAL_TOKEN）。
 * これまで `wrangler d1 execute` で叩いていた運用操作を、
 * ブラウザから（＝SQL を手で書かずに）行うための API。
 *
 *   GET  … いまの状態（停止中か／解除予定／自動生成の停止／次の 24 枠の生成状況と予約）
 *   POST … action で 1 つだけ操作する
 *     maintenance  … 中断オン（mode='on'）／解除（mode='off'）／
 *                    再開予定だけ更新（mode='schedule'）
 *     generation   … 台本の自動生成を止める（mode='on'）／再開する（mode='off'）
 *                    配信（停止・休止）とは独立。Gemini のポリシー違反・障害で
 *                    「新しい台本を作らない」ときに使う（system_configs.generation_paused）
 *     plan         … 枠にテーマ（kind='theme'）／休止（kind='rest'）を予約
 *     cancel-plan  … 予約を取り消す（slot_plans.is_active = 0）
 *
 * 書き込み先は `system_configs`（停止の 3 キー＋自動生成の 1 キー）と `slot_plans` だけ。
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
} from '../_lib/time';
import type { Env } from '../_lib/types';

/** 画面に出す枠数（現在の枠から 24 時間） */
const HORIZON_SLOTS = 24;
/** 予約一覧の最大件数 */
const PLANS_LIMIT = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 誤操作で数年先に予約しないための上限（internal/system-config と同じ 31 日） */
const MAX_PLAN_DAYS = 31;
const MAX_UNTIL_DAYS = 31;

const MAX_MESSAGE_LEN = 200;
const MAX_THEME_LEN = 200;
const MAX_BRIEF_LEN = 500;
const MAX_PR_LABEL_LEN = 60;
const MAX_NOTE_LEN = 200;

/** コンソールが扱う枠プラン（台本 kind='script' は SQL で入れる） */
const PLAN_KINDS = ['theme', 'rest'] as const;
const MAINTENANCE_MODES = ['on', 'off', 'schedule'] as const;
/** 自動生成の停止は「止める／再開する」の 2 つだけ（期限なし） */
const GENERATION_MODES = ['on', 'off'] as const;
const ACTIONS = ['maintenance', 'generation', 'plan', 'cancel-plan'] as const;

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
  /** plan: 対象枠（YYYY-MM-DDTHH:00 / JST） */
  slot?: unknown;
  /** plan: 'theme' | 'rest' */
  kind?: unknown;
  theme?: unknown;
  brief?: unknown;
  prLabel?: unknown;
  note?: unknown;
}

interface LogRow {
  slot: string;
  status: string;
  is_sponsor: number;
  r2_mp3_key: string | null;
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
  /** 台本の自動生成（配信・停止とは独立。system_configs.generation_paused） */
  generation: {
    paused: boolean;
    mode: 'on' | 'off';
  };
  defaults: { maintenanceMessage: string; restMessage: string };
  slots: Array<{
    slot: string;
    startMs: number;
    label: string;
    /** broadcast_logs.status（行が無ければ null） */
    logStatus: 'pending' | 'done' | 'failed' | null;
    isSponsor: boolean;
    /** 音声（mp3）が用意できている＝停止・休止が明けたらすぐ配信できる */
    ready: boolean;
    plan: {
      kind: string;
      theme: string | null;
      brief: string | null;
      message: string | null;
      prLabel: string | null;
      hasScript: boolean;
    } | null;
  }>;
  plans: Array<{
    slot: string;
    label: string;
    kind: string;
    theme: string | null;
    brief: string | null;
    message: string | null;
    prLabel: string | null;
    note: string | null;
    updatedAt: string | null;
  }>;
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST') return methodNotAllowed('GET, POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  if (method === 'GET') {
    try {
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

  const [logs, plansInRange, sponsors, plans] = await Promise.all([
    env.DB.prepare(
      'SELECT slot, status, is_sponsor, r2_mp3_key FROM broadcast_logs WHERE slot >= ? AND slot <= ?'
    )
      .bind(currentSlot, lastSlot)
      .all<LogRow>(),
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
  ]);

  const logBySlot = new Map<string, LogRow>();
  for (const row of logs.results ?? []) logBySlot.set(row.slot, row);
  const planBySlot = new Map<string, PlanDbRow>();
  for (const row of plansInRange.results ?? []) planBySlot.set(row.target_slot, row);
  const sponsorSlots = new Set<string>((sponsors.results ?? []).map((row) => row.target_slot));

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
      mode: generation.paused ? 'on' : 'off',
    },
    defaults: {
      maintenanceMessage: DEFAULT_MAINTENANCE_MESSAGE,
      restMessage: DEFAULT_REST_MESSAGE,
    },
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
        isSponsor,
        // done = 生成とアップロードが終わっている（案件枠は固定 MP3 なので常に用意済み）
        ready: isSponsor || logStatus === 'done',
        plan: plan
          ? {
              kind: plan.kind,
              theme: plan.theme,
              brief: plan.brief,
              message: plan.message,
              prLabel: plan.pr_label,
              hasScript: Boolean(plan.script_text),
            }
          : null,
      };
    }),
    plans: (plans.results ?? []).map((row) => ({
      slot: row.target_slot,
      label: jstSlotLabel(row.target_slot),
      kind: row.kind,
      theme: row.theme,
      brief: row.brief,
      message: row.message,
      prLabel: row.pr_label,
      note: row.note,
      updatedAt: row.updated_at ?? null,
    })),
  };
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
 * メンテナンス（maintenance_mode）とは独立していて、**配信は止めない**。
 * 期限（自動解除）は持たない: Gemini 側の復旧は人が判断するため。
 */
function normalizeGeneration(body: AdminRequest): GenerationPlan | { ok: false; code: string } {
  const rawMode = typeof body.mode === 'string' ? body.mode.trim() : '';
  if (!(GENERATION_MODES as readonly string[]).includes(rawMode)) {
    return { ok: false, code: 'invalid_mode' };
  }
  const mode = rawMode as GenerationMode;
  const updates: Array<[string, string | null]> =
    mode === 'on' ? [['generation_paused', 'true']] : [['generation_paused', null]];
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
 * 枠プラン（テーマ／休止の予約）
 * ------------------------------------------------------- */

interface PlanRecord {
  slot: string;
  kind: PlanKind;
  theme: string | null;
  brief: string | null;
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
  if (startMs + 60 * 60 * 1000 <= nowMs) return { ok: false, code: 'slot_in_past' };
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

  const themeText = theme ?? null;
  if (kind === 'theme' && !themeText) return { ok: false, code: 'theme_required' };

  return {
    ok: true,
    row: {
      slot,
      kind,
      theme: kind === 'theme' ? themeText : null,
      brief: brief ?? null,
      message: message ?? null,
      prLabel: prLabel ?? null,
      note: note ?? null,
    },
  };
}

async function upsertPlan(env: Env, row: PlanRecord): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO slot_plans ' +
      '(target_slot, kind, theme, brief, script_text, message, pr_label, is_active, note, created_at, updated_at) ' +
      "VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, datetime('now'), datetime('now')) " +
      'ON CONFLICT(target_slot) DO UPDATE SET ' +
      'kind = excluded.kind, theme = excluded.theme, brief = excluded.brief, ' +
      // コンソールはテーマ／休止だけを扱う。古い台本が残ると取り違えるので消す
      'script_text = NULL, message = excluded.message, pr_label = excluded.pr_label, ' +
      "is_active = 1, note = excluded.note, updated_at = datetime('now')"
  )
    .bind(row.slot, row.kind, row.theme, row.brief, row.message, row.prLabel, row.note)
    .run();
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
      warnings.push('この枠は音声が用意済みです。テーマは反映されません（取消して別の枠へ）');
    }
    if (entry.startMs - state.nowMs < 60 * 60 * 1000 && !entry.ready) {
      warnings.push('1 時間以内に始まる枠です。生成は毎時 10 分なので、間に合わないことがあります');
    }
    if (state.maintenance.active) {
      warnings.push('停止中です。解除後、再開に使う枠として生成されます');
    }
    return warnings;
  }

  if (action === 'generation') {
    if (state.generation.paused) {
      warnings.push(
        '自動生成を止めました。この間に始まる枠は音声が用意されず、客には「準備中」が出ます（止めるなら停止（メンテナンス）も併用してください）'
      );
      if (state.maintenance.active) {
        warnings.push('停止（メンテナンス）中です。解除すると、止めている間の枠は音声がありません');
      }
    } else {
      warnings.push('自動生成を再開しました。次の毎時 10 分の生成から反映されます');
    }
    return warnings;
  }

  if (action === 'maintenance' && state.generation.paused) {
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

