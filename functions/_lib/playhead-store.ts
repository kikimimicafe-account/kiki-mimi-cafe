/* =========================================================
 * 配信の再生位置（プレイヘッド）の D1 読み書き
 * ---------------------------------------------------------
 * 判定そのものは `playhead.ts` の純粋関数（`resolvePlayhead`）に任せ、
 * ここでは D1 から「再生できる回」を読み、基準（broadcast_playhead）を
 * 書き戻すだけを持つ。
 *
 * 再生できる回は broadcast_logs.status = 'done' の行だけ:
 *   1. r2_mp3_key あり … 生成済みの回（program / sponsor）。
 *      尺は配信ログ（mp3 の実測）→ 台本の尺の順で補う
 *   2. r2_mp3_key なし かつ duration_sec あり … 休止（slot_plans.kind = 'rest'）。
 *      `/internal/next-slot-config` が予約をキューの末尾へ確定したときに作る
 *      （音声を持たないので尺は `REST_DURATION_MS`）。一文は slot_plans.message
 * 予約（sponsor_schedules / slot_plans の rest）をここで直接キューへ
 * 混ぜることはしない（壁時計の予約時刻に引っ張られて、キューの途中に
 * 割り込んだり、先の予約で生成が止まったりするため）。
 *
 * 書き込みは playhead が進んだときだけ（数十分に 1 回）。
 * ========================================================= */

import {
  durationMsOf,
  parseD1UtcMs,
  PLAYHEAD_CONFIG_KEY,
  type PlayheadCandidate,
  type PlayheadState,
} from './playhead';
import { QUEUE_HEAD_CONFIG_KEY, REST_DURATION_MS, type QueueHead } from './queue';
import { isValidSlot } from './time';
import type { Env } from './types';

/** 読み込む再生できる回の上限（キュー 1 本ぶんとして十分な余裕） */
const CANDIDATE_LIMIT = 400;

export type AirKind = 'program' | 'sponsor' | 'rest';

/** 配信に出せる 1 回（再生位置の判定と応答づくりの両方で使う） */
export interface AirItem extends PlayheadCandidate {
  slot: string;
  kind: AirKind;
  durationMs: number;
  readyAtMs: number;
  /** program / sponsor の音声キー。rest は null */
  mp3Key: string | null;
  /** program / sponsor の字幕契約（meta）。rest は null */
  metaKey: string | null;
  /** 案件文言（sponsor は sponsor_schedules.pr_label、program は slot_plans.pr_label） */
  prLabel: string | null;
  /** 休止の一文（kind = 'rest' のとき） */
  message: string | null;
  /** 生成時のキャスト（cast_ids の JSON 文字列。meta が読めないときの控え） */
  castIds: string | null;
}

interface LogCandidateRow {
  slot: string;
  cast_ids: string | null;
  is_sponsor: number | null;
  r2_mp3_key: string | null;
  r2_meta_key: string | null;
  log_duration_sec: number | null;
  completed_at: string | null;
  script_duration_sec?: number | null;
}

interface SponsorCandidateRow {
  target_slot: string;
  r2_mp3_key: string;
  r2_json_key: string | null;
  pr_label: string | null;
}

interface PlanCandidateRow {
  target_slot: string;
  kind: string | null;
  message: string | null;
  pr_label: string | null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * 再生できる枠を読み込む（`fromSlot` 以降・slot 昇順）。
 * 読み取りに失敗したときは空配列（＝準備中として扱う）。
 */
export async function loadAirCandidates(env: Env, fromSlot: string): Promise<AirItem[]> {
  const [logs, sponsors, plans] = await Promise.all([
    readLogCandidates(env, fromSlot),
    readSponsorCandidates(env, fromSlot),
    readPlanCandidates(env, fromSlot),
  ]);

  const bySlot = new Map<string, AirItem>();
  const sponsorBySlot = new Map(sponsors.map((row) => [row.target_slot, row]));
  const planBySlot = new Map(plans.map((row) => [row.target_slot, row]));

  // 生成済み（配信ログが done）: ここにある回が正
  for (const row of logs) {
    const sponsor = sponsorBySlot.get(row.slot);
    const plan = planBySlot.get(row.slot);
    const seconds =
      Number(row.log_duration_sec) > 0
        ? row.log_duration_sec
        : Number(row.script_duration_sec) > 0
          ? row.script_duration_sec
          : null;
    // 休止（音声なし・尺あり）: slot_plans.kind='rest' がある回だけを休止として扱う
    if (!textOrNull(row.r2_mp3_key)) {
      if (plan?.kind !== 'rest' || sponsor) continue;
      bySlot.set(row.slot, {
        slot: row.slot,
        kind: 'rest',
        durationMs:
          Number(row.log_duration_sec) > 0
            ? durationMsOf(row.log_duration_sec)
            : REST_DURATION_MS,
        readyAtMs: 0,
        mp3Key: null,
        metaKey: null,
        prLabel: null,
        message: textOrNull(plan.message),
        castIds: null,
      });
      continue;
    }
    const isSponsor = Number(row.is_sponsor) === 1 || (!plan && Boolean(sponsor));
    const prLabel = isSponsor ? textOrNull(sponsor?.pr_label) : textOrNull(plan?.pr_label);
    bySlot.set(row.slot, {
      slot: row.slot,
      kind: isSponsor ? 'sponsor' : 'program',
      durationMs: durationMsOf(seconds),
      readyAtMs: parseD1UtcMs(row.completed_at),
      mp3Key: textOrNull(row.r2_mp3_key) ?? textOrNull(sponsor?.r2_mp3_key),
      metaKey: textOrNull(row.r2_meta_key) ?? textOrNull(sponsor?.r2_json_key),
      prLabel,
      message: null,
      castIds: textOrNull(row.cast_ids),
    });
  }

  return Array.from(bySlot.values()).sort((a, b) =>
    a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0
  );
}

async function readLogCandidates(env: Env, fromSlot: string): Promise<LogCandidateRow[]> {
  try {
    const rows = await env.DB.prepare(
      'SELECT b.slot, b.cast_ids, b.is_sponsor, b.r2_mp3_key, b.r2_meta_key, ' +
        'b.duration_sec AS log_duration_sec, b.completed_at, ' +
        's.duration_sec AS script_duration_sec ' +
        'FROM broadcast_logs b LEFT JOIN slot_scripts s ON s.slot = b.slot ' +
        "WHERE b.slot >= ? AND b.status = 'done' " +
        'ORDER BY b.slot ASC LIMIT ?'
    )
      .bind(fromSlot, CANDIDATE_LIMIT)
      .all<LogCandidateRow>();
    return rows.results ?? [];
  } catch {
    // slot_scripts が無い古い DB でも配信を止めない（台本の尺は使わない）
    try {
      const rows = await env.DB.prepare(
        'SELECT b.slot, b.cast_ids, b.is_sponsor, b.r2_mp3_key, b.r2_meta_key, ' +
          'b.duration_sec AS log_duration_sec, b.completed_at ' +
          'FROM broadcast_logs b ' +
          "WHERE b.slot >= ? AND b.status = 'done' " +
          'ORDER BY b.slot ASC LIMIT ?'
      )
        .bind(fromSlot, CANDIDATE_LIMIT)
        .all<LogCandidateRow>();
      return rows.results ?? [];
    } catch {
      return [];
    }
  }
}

async function readSponsorCandidates(env: Env, fromSlot: string): Promise<SponsorCandidateRow[]> {
  try {
    // 生成済みの案件回に文言・キーを添えるためだけに読む（単独では再生候補にしない）
    const rows = await env.DB.prepare(
      'SELECT target_slot, r2_mp3_key, r2_json_key, pr_label FROM sponsor_schedules ' +
        'WHERE target_slot >= ? ORDER BY target_slot ASC LIMIT ?'
    )
      .bind(fromSlot, CANDIDATE_LIMIT)
      .all<SponsorCandidateRow>();
    return rows.results ?? [];
  } catch {
    return [];
  }
}

async function readPlanCandidates(env: Env, fromSlot: string): Promise<PlanCandidateRow[]> {
  try {
    const rows = await env.DB.prepare(
      'SELECT target_slot, kind, message, pr_label FROM slot_plans ' +
        'WHERE is_active = 1 AND target_slot >= ? ORDER BY target_slot ASC LIMIT ?'
    )
      .bind(fromSlot, CANDIDATE_LIMIT)
      .all<PlanCandidateRow>();
    return rows.results ?? [];
  } catch {
    return [];
  }
}

/**
 * その枠を実際に流し始めた時刻を broadcast_logs.air_started_at に残す（best effort）。
 * すでに記録済みの枠は上書きしない（最初に流し始めた時刻を「実配信開始」とする）。
 * 列を足していない古い DB でも配信は止めない（UPDATE が失敗しても黙って続ける）。
 */
export async function recordAirStarted(env: Env, state: PlayheadState): Promise<void> {
  try {
    await env.DB.prepare(
      'UPDATE broadcast_logs SET air_started_at = ? WHERE slot = ? AND air_started_at IS NULL'
    )
      .bind(new Date(state.startedAtMs).toISOString(), state.slot)
      .run();
  } catch {
    /* 古い DB（列が無い）でも配信は止めない */
  }
}

/** 基準を保存する（進んだときだけ呼ぶ）。書けなくても配信は止めない */
export async function writePlayhead(env: Env, state: PlayheadState): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT INTO system_configs (config_key, config_value, updated_at) VALUES (?, ?, datetime(\'now\')) ' +
        'ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = excluded.updated_at'
    )
      .bind(PLAYHEAD_CONFIG_KEY, JSON.stringify({ slot: state.slot, startedAtMs: state.startedAtMs }))
      .run();
  } catch {
    /* 次のリクエストでもう一度判定する（配信は止めない） */
  }
  // 再生位置が進んだ枠の実際の開始時刻を配信ログに残す（アーカイブの「実配信開始」）
  await recordAirStarted(env, state);
}

/** 基準を消す（メンテナンス開始時）。次に開くときは壁時計の枠から始め直す */
export async function clearPlayhead(env: Env): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM system_configs WHERE config_key = ?')
      .bind(PLAYHEAD_CONFIG_KEY)
      .run();
  } catch {
    /* 消せなくても配信は止めない */
  }
}

/** 基準の生の値（system_configs.broadcast_playhead）を読む。読めなければ null */
export async function readPlayheadRow(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT config_value FROM system_configs WHERE config_key = ?'
    )
      .bind(PLAYHEAD_CONFIG_KEY)
      .first<{ config_value: string }>();
    return typeof row?.config_value === 'string' ? row.config_value : null;
  } catch {
    return null;
  }
}

/**
 * broadcast_queue_head の JSON を読む。
 * `{"fromSlot":"…"}` … その slot から（含む）再開する（停止中に流していた回）
 * `{"afterSlot":"…"}` … その slot より後から再開する（最後まで流し終わっていた）
 */
export function parseQueueHead(raw: unknown): QueueHead | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const fromSlot = typeof record.fromSlot === 'string' ? record.fromSlot.trim() : '';
    const afterSlot = typeof record.afterSlot === 'string' ? record.afterSlot.trim() : '';
    if (fromSlot && isValidSlot(fromSlot)) return { slot: fromSlot, inclusive: true };
    if (afterSlot && isValidSlot(afterSlot)) return { slot: afterSlot, inclusive: false };
    return null;
  } catch {
    return null;
  }
}

/** キューの先頭（メンテナンス停止で「どこから再開するか」）を読む。無ければ null */
export async function readQueueHead(env: Env): Promise<QueueHead | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT config_value FROM system_configs WHERE config_key = ?'
    )
      .bind(QUEUE_HEAD_CONFIG_KEY)
      .first<{ config_value: string }>();
    return parseQueueHead(row?.config_value);
  } catch {
    return null;
  }
}

/** キューの先頭を保存する（メンテナンス開始時）。書けなくても配信は止めない */
export async function writeQueueHead(env: Env, head: QueueHead): Promise<void> {
  const payload = head.inclusive ? { fromSlot: head.slot } : { afterSlot: head.slot };
  try {
    await env.DB.prepare(
      'INSERT INTO system_configs (config_key, config_value, updated_at) VALUES (?, ?, datetime(\'now\')) ' +
        'ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = excluded.updated_at'
    )
      .bind(QUEUE_HEAD_CONFIG_KEY, JSON.stringify(payload))
      .run();
  } catch {
    /* 書けなくても配信は止めない */
  }
}

/** キューの先頭を消す（再生を再開したら不要） */
export async function clearQueueHead(env: Env): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM system_configs WHERE config_key = ?')
      .bind(QUEUE_HEAD_CONFIG_KEY)
      .run();
  } catch {
    /* 消せなくても配信は止めない */
  }
}
