/* =========================================================
 * GET /api/current
 * ---------------------------------------------------------
 * プレイヤー向け公開 API。現在の JST 枠の音声・字幕イベント・
 * PR 表記・キャスト（属性名のみ）を返す。
 * 秘匿情報（プロンプト・人格・VOICEVOX の話者割当）は返さない。
 *
 * status:
 *   live        … 配信中（audioUrl / events あり）
 *   pending     … 生成前の枠（プレイヤーは 60 秒ごとに再取得）
 *   maintenance … 全枠停止（system_configs.maintenance_mode = 'true'）
 *   paused      … その枠だけ休止（slot_plans.kind = 'rest'）
 * maintenance / paused は audioUrl を返さず、message に店内アナウンスを入れる。
 * 再開の目処が立っている（＝再開後の枠の台本と音声が用意済み）ときは
 * resumeAt（枠）と resumeLabel（「2026年12月6日 19時00分より営業を再開いたします」）
 * を返す。フロントはこれをアナウンスの 2 行目に出す。
 * ========================================================= */

import {
  DEFAULT_REST_MESSAGE,
  MAINTENANCE_KEYS,
  normalizeMessage,
  parseMaintenance,
  readSystemConfigs,
} from '../_lib/config';
import { memo } from '../_lib/edge-cache';
import { errorResponse, jsonResponse } from '../_lib/http';
import { sfxCaption } from '../_lib/sfx';
import {
  elapsedSeconds,
  jstDateTimeLabel,
  jstSlotLabel,
  nextSlot,
  pickResumeSlot,
  slotEndMs,
  slotFromMs,
  slotStartMs,
} from '../_lib/time';
import type {
  BroadcastLogRow,
  CharacterRow,
  Env,
  SlotMetaFile,
  SlotPlanRow,
  SponsorRow,
} from '../_lib/types';

const CACHE_CONTROL = 'public, max-age=15';
const NO_STORE = 'no-store';
const MAX_LINES = 2000;
const MAX_SFX = 500;
const UNKNOWN_SPEAKER = '誰か';
const FALLBACK_SFX_LABEL = '物音';
/** メンテナンス中にプレイヤーへ再確認を促す間隔（秒） */
const REFRESH_HINT_SEC = 60;
/**
 * D1 / R2 の読み取り結果を isolate 内で使い回す時間（ms）。
 * 同時アクセスが集中しても読み取りは 5 秒に 1 回だけになる。
 * メンテナンス切り替えの反映遅れも最大 5 秒に収まる。
 */
const SNAPSHOT_TTL_MS = 5000;

/**
 * 再開予定（resumeLabel）の使い回し時間（ms）。
 * 60 秒ごとに 1 枠ずつ進むだけなので 30 秒で十分。D1 の読み取りを増やさない。
 */
const RESUME_TTL_MS = 30000;

interface CurrentSnapshot {
  sponsor: SponsorRow | null;
  log: BroadcastLogRow | null;
  plan: SlotPlanRow | null;
  characters: CharacterRow[];
  ambienceKey: string | null;
  maintenance: boolean;
  maintenanceMessage: string | null;
  /** 自動停止の解除予定（ISO8601 UTC）。手動停止・未設定は null */
  maintenanceUntil: string | null;
}

/** 停止中に出す「再開の目処」（台本と音声が用意済みの枠だけを対象にする） */
interface ResumeInfo {
  /** その枠（YYYY-MM-DDTHH:00） */
  slot: string;
  /** 再開時刻（Unix ms） */
  atMs: number;
  /** 「2026年12月6日 19時00分より営業を再開いたします」 */
  label: string;
}

interface PublicEvent {
  type: 'dialogue' | 'sfx';
  text: string;
  delayMs: number;
  speaker?: string;
  speakerId?: string;
  sound?: string;
  /** その行の時点で席に居る cast（UI の人数表示を途中で更新する） */
  presentIds?: string[];
}

interface PublicCastMember {
  id: string;
  name: string;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const nowMs = Date.now();
  const slot = slotFromMs(nowMs);

  let sponsor: SponsorRow | null = null;
  let log: BroadcastLogRow | null = null;
  let plan: SlotPlanRow | null = null;
  let characters: CharacterRow[] = [];
  let ambienceKey: string | null = null;
  let maintenance = false;
  let maintenanceMessage: string | null = null;
  let maintenanceUntil: string | null = null;

  try {
    // 同時アクセスが集中しても D1 読み取りは 5 秒に 1 回で済む（L2 防御）
    const snapshot = await memo(`current:${slot}`, SNAPSHOT_TTL_MS, () => readSnapshot(env, slot));
    sponsor = snapshot.sponsor;
    log = snapshot.log;
    plan = snapshot.plan;
    characters = snapshot.characters;
    ambienceKey = snapshot.ambienceKey;
    maintenance = snapshot.maintenance;
    maintenanceMessage = snapshot.maintenanceMessage;
    maintenanceUntil = snapshot.maintenanceUntil;
  } catch {
    // 詳細はログに出さない（秘匿情報の漏洩防止）
    return errorResponse(500, 'database_error');
  }

  const credits = uniqueCredits(characters);

  // ---------------------------------------------------------
  // 1) メンテナンス（全枠停止）: 音声もイベントも返さない
  // ---------------------------------------------------------
  if (maintenance) {
    const resume = await resolveResume(env, slot, nowMs, maintenanceUntil);
    return offlineResponse(
      'maintenance',
      slot,
      nowMs,
      maintenanceMessage,
      REFRESH_HINT_SEC,
      credits,
      resume,
      maintenanceUntil
    );
  }

  // ---------------------------------------------------------
  // 2) 休止枠（slot_plans.kind = 'rest'）: その枠だけ静かにする
  // ---------------------------------------------------------
  if (plan && plan.kind === 'rest') {
    const untilSlotEnd = Math.max(60, Math.round((slotEndMs(slot) - nowMs) / 1000));
    const resume = await resolveResume(env, slot, nowMs, null);
    return offlineResponse(
      'paused',
      slot,
      nowMs,
      normalizeMessage(plan.message, DEFAULT_REST_MESSAGE),
      untilSlotEnd,
      credits,
      resume
    );
  }

  const isSponsor = sponsor !== null;
  const isReady = isSponsor || log?.status === 'done';
  const mp3Key = sponsor
    ? sponsor.r2_mp3_key
    : isReady
      ? log?.r2_mp3_key || `audio/${slot}.mp3`
      : null;
  const metaKey = sponsor
    ? sponsor.r2_json_key
    : isReady
      ? log?.r2_meta_key || `meta/${slot}.json`
      : null;

  const meta =
    isReady && metaKey
      ? await memo(`meta:${metaKey}`, SNAPSHOT_TTL_MS, () => loadMeta(env, metaKey))
      : null;

  const nameById = new Map(characters.map((character) => [character.id, character.display_name]));
  // 枠ごとの属性名（生成側が決める）。無ければ display_name を既定値として使う。
  const attributeById = resolveAttributes(meta);
  const sceneNote = resolveSceneNote(meta);
  const fromSec = elapsedSeconds(slot, nowMs);
  const castIds = resolveCastIds(meta, log);
  const cast: PublicCastMember[] = castIds
    .map((id) => ({ id, name: attributeById.get(id) ?? nameById.get(id) ?? UNKNOWN_SPEAKER }))
    .filter((member) => member.id.length > 0);

  const mediaBase = resolveMediaBase(env, request);

  return jsonResponse(
    {
      status: isReady ? 'live' : 'pending',
      channel: 'cafe-mary',
      slot,
      serverNowMs: nowMs,
      slotStartMs: slotStartMs(slot),
      slotEndMs: slotEndMs(slot),
      nextSlot: nextSlot(slot),
      elapsedSec: fromSec,
      startOffsetSec: fromSec,
      audioUrl: mp3Key ? `${mediaBase}/${mp3Key}` : null,
      metaUrl: metaKey ? `${mediaBase}/${metaKey}` : null,
      ambienceUrl: resolveAmbienceUrl(ambienceKey),
      isSponsor,
      prLabel: sponsor ? sponsor.pr_label : normalizeMessage(plan?.pr_label, null),
      cast,
      credits: uniqueCredits(characters),
      sceneNote,
      // 休止・メンテナンス以外は追加情報なし（プレイヤーはキーの有無だけ見る）
      message: null,
      resumeAt: null,
      resumeLabel: null,
      retryAfterSec: REFRESH_HINT_SEC,
      events: isReady ? buildEvents(meta, nameById, attributeById, fromSec) : [],
    },
    200,
    { 'cache-control': CACHE_CONTROL }
  );
};

/**
 * メンテナンス／休止中のレスポンス。
 * 通常時と同じキー構成のまま音声・イベントを空にし、
 * `message` に店内アナウンス用の一文を入れる（キャッシュは必ず no-store）。
 * `resumeLabel` は「台本と音声が用意済みの枠」があるときだけ入る。
 */
function offlineResponse(
  status: 'maintenance' | 'paused',
  slot: string,
  nowMs: number,
  message: string | null,
  retryAfterSec: number,
  credits: string[],
  resume: ResumeInfo | null = null,
  maintenanceUntil: string | null = null
): Response {
  return jsonResponse(
    {
      status,
      channel: 'cafe-mary',
      slot,
      serverNowMs: nowMs,
      slotStartMs: slotStartMs(slot),
      slotEndMs: slotEndMs(slot),
      nextSlot: nextSlot(slot),
      elapsedSec: elapsedSeconds(slot, nowMs),
      startOffsetSec: 0,
      audioUrl: null,
      metaUrl: null,
      ambienceUrl: null,
      isSponsor: false,
      prLabel: null,
      cast: [],
      credits,
      sceneNote: null,
      message,
      /** 再開予定の枠（無ければ null）。プレイヤーは表示にだけ使う */
      resumeAt: resume ? resume.slot : null,
      resumeLabel: resume ? resume.label : null,
      /** 解除予定（ISO8601 UTC）。生成バッチが「再開準備の枠か」を判断するのに使う */
      maintenanceUntil,
      retryAfterSec,
      events: [],
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/**
 * 「いつ営業を再開できるか」を台本と音声が用意済みの枠から決める。
 *
 *   1. maintenance_until ちょうどの時刻に再開できる（その枠の音声が done）
 *      → 「2026年12月6日 18時42分より営業を再開いたします」
 *   2. それ以外は、これから始まる枠のうち最初に用意が済んでいるもの
 *      → 「2026年12月6日 19時00分より営業を再開いたします」
 *
 * 台本・音声が無い枠は「再開」できないため対象にしない（準備中とだけ出す）。
 * 読み取り失敗はアナウンスを壊さないよう null（＝目処なし）に倒す。
 */
async function resolveResume(
  env: Env,
  slot: string,
  nowMs: number,
  maintenanceUntil: string | null
): Promise<ResumeInfo | null> {
  return memo(`resume:${slot}:${maintenanceUntil ?? ''}`, RESUME_TTL_MS, async () => {
    const untilMs = maintenanceUntil ? Date.parse(maintenanceUntil) : Number.NaN;
    const hasUntil = Number.isFinite(untilMs) && untilMs > nowMs;

    try {
      // 1) 解除予定の時刻ちょうどに再開できるか（分単位の告知ができる）
      if (hasUntil) {
        const untilSlot = slotFromMs(untilMs);
        if (await isSlotPrepared(env, untilSlot)) {
          return {
            slot: untilSlot,
            atMs: untilMs,
            label: `${jstDateTimeLabel(untilMs)}より営業を再開いたします`,
          };
        }
      }

      // 2) 用意済みの「これから始まる枠」の頭から
      const rows = await env.DB.prepare(
        "SELECT slot FROM broadcast_logs WHERE status = 'done' AND slot >= ? ORDER BY slot ASC LIMIT 48"
      )
        .bind(slot)
        .all<{ slot: string }>();

      const candidates = (rows.results ?? [])
        .map((row) => row.slot)
        .filter((value): value is string => typeof value === 'string');
      const resumeSlot = pickResumeSlot(candidates, nowMs, hasUntil ? untilMs : 0);
      if (!resumeSlot) return null;

      return {
        slot: resumeSlot,
        atMs: slotStartMs(resumeSlot),
        label: `${jstSlotLabel(resumeSlot)}より営業を再開いたします`,
      };
    } catch {
      return null;
    }
  });
}

/** その枠の音声（mp3）が用意済みか（done かつキーあり） */
async function isSlotPrepared(env: Env, slot: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT slot FROM broadcast_logs WHERE slot = ? AND status = 'done' AND r2_mp3_key IS NOT NULL"
  )
    .bind(slot)
    .first<{ slot: string }>();
  return Boolean(row);
}

/* ---------------------------------------------------------
 * 内部処理
 * ------------------------------------------------------- */

/** D1 から現在枠の材料をまとめて読む（`memo` 経由で 5 秒だけ使い回す） */
async function readSnapshot(env: Env, slot: string): Promise<CurrentSnapshot> {
  const [sponsorResult, logResult, planResult, charactersResult, configs] = await Promise.all([
    env.DB.prepare(
      'SELECT target_slot, r2_mp3_key, r2_json_key, pr_label FROM sponsor_schedules WHERE target_slot = ? AND is_active = 1'
    )
      .bind(slot)
      .first<SponsorRow>(),
    env.DB.prepare(
      'SELECT slot, cast_ids, r2_mp3_key, r2_meta_key, r2_log_key, is_sponsor, status, attempts FROM broadcast_logs WHERE slot = ?'
    )
      .bind(slot)
      .first<BroadcastLogRow>(),
    env.DB.prepare(
      'SELECT target_slot, kind, theme, brief, script_text, message, pr_label, is_active FROM slot_plans WHERE target_slot = ? AND is_active = 1'
    )
      .bind(slot)
      .first<SlotPlanRow>(),
    env.DB.prepare(
      'SELECT id, display_name, voicevox_credit_name FROM characters WHERE is_active = 1 ORDER BY sort_order'
    ).all<CharacterRow>(),
    readSystemConfigs(env, ['ambience_key', ...MAINTENANCE_KEYS]),
  ]);

  const maintenanceState = parseMaintenance(configs);
  return {
    sponsor: sponsorResult,
    log: logResult,
    plan: planResult,
    characters: charactersResult.results ?? [],
    ambienceKey: configs.get('ambience_key') ?? null,
    maintenance: maintenanceState.active,
    maintenanceMessage: maintenanceState.message,
    maintenanceUntil: maintenanceState.until,
  };
}

async function loadMeta(env: Env, key: string): Promise<SlotMetaFile | null> {
  if (!env.BUCKET) return null;
  try {
    const object = await env.BUCKET.get(key);
    if (!object) return null;
    const parsed = JSON.parse(await object.text()) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as SlotMetaFile) : null;
  } catch {
    return null;
  }
}

function resolveCastIds(meta: SlotMetaFile | null, log: BroadcastLogRow | null): string[] {
  if (meta && Array.isArray(meta.cast)) {
    const ids = meta.cast.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) return ids;
  }
  return parseIdList(log?.cast_ids);
}

function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

function uniqueCredits(characters: CharacterRow[]): string[] {
  const names = characters
    .map((character) => character.voicevox_credit_name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  return Array.from(new Set(names));
}

/** meta.attributes（speaker_id → 属性名）を安全に取り出す */
function resolveAttributes(meta: SlotMetaFile | null): Map<string, string> {
  const map = new Map<string, string>();
  const raw = meta?.attributes;
  if (!raw || typeof raw !== 'object') return map;
  for (const [id, label] of Object.entries(raw)) {
    if (typeof label !== 'string') continue;
    const trimmed = label.trim();
    if (id && trimmed) map.set(id, trimmed.slice(0, 40));
  }
  return map;
}

/** 入店時の脚注に出す「その枠の空気感」1行（長すぎる場合は切り詰める） */
function resolveSceneNote(meta: SlotMetaFile | null): string | null {
  const raw = typeof meta?.sceneNote === 'string' ? meta.sceneNote.trim() : '';
  return raw ? raw.slice(0, 120) : null;
}

/** meta の lines / se を絶対秒 → 相対 delayMs のイベント列へ変換する */
function buildEvents(
  meta: SlotMetaFile | null,
  nameById: Map<string, string>,
  attributeById: Map<string, string>,
  fromSec: number
): PublicEvent[] {
  if (!meta) return [];

  const lines = Array.isArray(meta.lines) ? meta.lines.slice(0, MAX_LINES) : [];
  const sfx = Array.isArray(meta.se) ? meta.se.slice(0, MAX_SFX) : [];

  const items: Array<{ t: number; type: 'dialogue' | 'sfx'; raw: unknown }> = [
    ...lines.map((line) => ({ t: toSeconds(line.t), type: 'dialogue' as const, raw: line })),
    ...sfx.map((se) => ({ t: toSeconds(se.t), type: 'sfx' as const, raw: se })),
  ].sort((a, b) => a.t - b.t);

  const events: PublicEvent[] = [];
  let previousT = fromSec;

  for (const item of items) {
    // 入店時点で既に過ぎたイベントは配信しない
    if (item.t + 0.25 < fromSec) continue;

    const delayMs = Math.max(0, Math.round((item.t - previousT) * 1000));
    previousT = item.t;

    if (item.type === 'dialogue') {
      const line = item.raw as {
        speaker_id?: unknown;
        text?: unknown;
        attribute?: unknown;
        present?: unknown;
      };
      const text = typeof line.text === 'string' ? line.text.trim() : '';
      if (!text) continue;
      const speakerId = typeof line.speaker_id === 'string' ? line.speaker_id : '';
      // 行単位の attribute があれば最優先（無ければ枠の attributes → display_name）
      const lineAttribute = typeof line.attribute === 'string' ? line.attribute.trim() : '';
      const presentIds = Array.isArray(line.present)
        ? line.present.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      events.push({
        type: 'dialogue',
        speakerId,
        speaker: lineAttribute || attributeById.get(speakerId) || nameById.get(speakerId) || UNKNOWN_SPEAKER,
        text,
        delayMs,
        ...(presentIds.length ? { presentIds } : {}),
      });
      continue;
    }

    const se = item.raw as { sound?: unknown; label?: unknown };
    const sound = typeof se.sound === 'string' ? se.sound : '';
    if (!sound) continue;
    const label = typeof se.label === 'string' ? se.label.trim() : '';
    // 字幕は `* … *` でそのまま出る。「背景音」「環境音」のような制作側の
    // 言葉はキーの既定文（「コーヒーを淹れる音」など）へ置き換える。
    events.push({ type: 'sfx', sound, text: sfxCaption(sound, label) || FALLBACK_SFX_LABEL, delayMs });
  }

  return events;
}

function toSeconds(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function resolveMediaBase(env: Env, request: Request): string {
  const configured = (env.MEDIA_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${new URL(request.url).origin}/api/media`;
}

/**
 * 環境音の指定（system_configs.ambience_key）を URL へ解決する。
 * 空なら null（フロントは既定の cafe-ambience を使う）。
 *  - `rain-ambience.mp3` のような相対名 → `/sounds/rain-ambience.mp3`（同一オリジン）
 *  - `sounds/rain-ambience.mp3` → 同上
 *  - `/...` または絶対 URL（R2 カスタムドメイン等） → そのまま
 */
function resolveAmbienceUrl(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) return raw;
  return `/sounds/${raw.replace(/^sounds\//, '')}`;
}
