/* =========================================================
 * 配信の再生位置（プレイヘッド）の D1 読み書き
 * ---------------------------------------------------------
 * 判定そのものは `playhead.ts` の純粋関数（`resolvePlayhead`）に任せ、
 * ここでは D1 から「再生できる枠」を読み、基準（broadcast_playhead）を
 * 書き戻すだけを持つ。
 *
 * 再生できる枠は次の 3 つ（slot の早い順に並べる）:
 *   1. broadcast_logs.status = 'done'（mp3 キーあり）
 *      … 台本あり。尺は配信ログ（mp3 の実測）→ 台本の尺の順で補う
 *   2. sponsor_schedules（is_active = 1）… 固定 MP3（尺は未記録なので枠の長さ）
 *   3. slot_plans.kind = 'rest'（is_active = 1）… 休止（尺は枠の長さ）
 *      … 休止は再生しない予約なので、時間だけ枠の長さ（30 分）を使う
 * 同じ枠に複数あるときは 1 > 2 > 3 の順で 1 つに寄せる（done が正）。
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
import { SLOT_DURATION_MS } from './time';
import type { Env } from './types';

/** 読み込む再生できる枠の上限（24 時間 = 48 枠なので十分） */
const CANDIDATE_LIMIT = 400;

export type AirKind = 'program' | 'sponsor' | 'rest';

/** 配信に出せる 1 枠（再生位置の判定と応答づくりの両方で使う） */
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

  // 3) 休止（再生しない予約）: 枠の長さ（30 分）だけ時間を使う
  for (const row of plans) {
    if (row.kind !== 'rest') continue;
    bySlot.set(row.target_slot, {
      slot: row.target_slot,
      kind: 'rest',
      durationMs: SLOT_DURATION_MS,
      readyAtMs: 0,
      mp3Key: null,
      metaKey: null,
      prLabel: null,
      message: textOrNull(row.message),
      castIds: null,
    });
  }

  // 2) 案件枠（固定 MP3）: 尺は未記録なので枠の長さで補う
  for (const row of sponsors) {
    bySlot.set(row.target_slot, {
      slot: row.target_slot,
      kind: 'sponsor',
      durationMs: SLOT_DURATION_MS,
      readyAtMs: 0,
      mp3Key: textOrNull(row.r2_mp3_key),
      metaKey: textOrNull(row.r2_json_key),
      prLabel: textOrNull(row.pr_label),
      message: null,
      castIds: null,
    });
  }

  const sponsorBySlot = new Map(sponsors.map((row) => [row.target_slot, row]));
  const planBySlot = new Map(plans.map((row) => [row.target_slot, row]));

  // 1) 生成済み（配信ログが done）: ここにある枠が正（休止・案件より優先）
  for (const row of logs) {
    const sponsor = sponsorBySlot.get(row.slot);
    const plan = planBySlot.get(row.slot);
    const seconds =
      Number(row.log_duration_sec) > 0
        ? row.log_duration_sec
        : Number(row.script_duration_sec) > 0
          ? row.script_duration_sec
          : null;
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
        "WHERE b.slot >= ? AND b.status = 'done' AND b.r2_mp3_key IS NOT NULL " +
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
          "WHERE b.slot >= ? AND b.status = 'done' AND b.r2_mp3_key IS NOT NULL " +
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
    const rows = await env.DB.prepare(
      'SELECT target_slot, r2_mp3_key, r2_json_key, pr_label FROM sponsor_schedules ' +
        'WHERE is_active = 1 AND target_slot >= ? ORDER BY target_slot ASC LIMIT ?'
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
