/* =========================================================
 * 配信キュー（スタック）の読み取り
 * ---------------------------------------------------------
 * 「いま何が流れていて、この先どの回がどの順に流れるか」「次の 1 本は
 * どの時刻の回として作るか」を D1 から読んでまとめる。読み取り専用。
 *
 * 新しい回の時刻（予想配信開始時刻）は、時刻の窓ではなく**キューの
 * 積み上げ**（再生中の回＋再生できる回に実尺を足した末尾）から決める
 * （`_lib/queue.ts`）。
 *
 * 予約（slot_plans の theme / script / rest、sponsor_schedules）は
 * 「予約時刻を過ぎた最初に作る回」（`lastReadySlot < target_slot <= nextSlot`
 * のうち最も早いもの）に 1 回だけ適用する。適用したら next-slot-config が
 * target_slot を生成した回の slot へ移す（＝キューの末尾に確定）。
 * ========================================================= */

import {
  isQualityRetryBlocked,
  parseStockDepth,
  STOCK_DEPTH_DEFAULT,
} from './stock';
import {
  parsePlayhead,
  projectPlayheadTimeline,
  resolvePlayhead,
  type PlayheadState,
  type PlayheadTimelineEntry,
} from './playhead';
import {
  loadAirCandidates,
  readPlayheadRow,
  readQueueHead,
  type AirItem,
} from './playhead-store';
import {
  decideQueueAction,
  effectiveTailSlot,
  pickDueReservation,
  queueNextSlot,
  type QueueAction,
  type QueueHead,
  type QueueTailRow,
} from './queue';
import { isValidSlot, slotFromMs, slotStartMs } from './time';
import type { Env, SlotPlanRow, SponsorRow } from './types';

/**
 * 先読みする行数（`system_configs.generation_stock_slots`。未設定は既定 12＝
 * 再生中 1 行＋先読み 11 行）。
 * 読めないときも既定値で続行する（設定の不備で生成を止めない）。
 */
export async function readStockDepth(env: Env): Promise<number> {
  try {
    const row = await env.DB.prepare(
      "SELECT config_value FROM system_configs WHERE config_key = 'generation_stock_slots'"
    ).first<{ config_value: string }>();
    return parseStockDepth(row?.config_value);
  } catch {
    return STOCK_DEPTH_DEFAULT;
  }
}

/** テールの未確定行（生成中の pending / 失敗した failed） */
export interface QueueTailState extends QueueTailRow {
  /** D1 に記録されている元の slot（rebase のとき移し替え元） */
  fromSlot: string;
  /** 予想配信開始時刻が過去だったので、いま（分）へ移し替えて作り直す */
  rebase: boolean;
  /**
   * 自動リトライ待ち（待ち時間中・試行回数上限）のため、この行を飛ばして
   * 次の枠を作る。飛ばした行は rebase しない（作り直さない）
   */
  skipped: boolean;
}

/** キューの状態（stock-status / next-slot-config / admin が共用する） */
export interface QueueSnapshot {
  nowMs: number;
  /** キューを読み始める境界（再生中の回・メンテナンス明けの再開位置） */
  head: QueueHead;
  anchor: PlayheadState | null;
  item: AirItem | null;
  candidates: AirItem[];
  timeline: PlayheadTimelineEntry<AirItem>[];
  /** 再生中＋再生できる回の行数（配信キューの上限はこの数で見る） */
  readyCount: number;
  /** キューにある最後の再生できる回の slot（待機中は基準の回） */
  lastReadySlot: string | null;
  tailRow: QueueTailState | null;
  /** テール行が無いときに新しく作る回の予想配信開始時刻（slot） */
  predictedSlot: string;
  /** 次に作る回の slot（テール行があればその実効 slot、無ければ predictedSlot） */
  nextSlot: string;
  /** 次に作る回の予想配信開始時刻（epoch ms。プロンプトの時間帯・季節の基準） */
  nextStartMs: number;
  action: QueueAction;
  blockedSlot: string | null;
  /** 次に作る回に適用する予約（テーマ／台本／休止）。無ければ null */
  plan: SlotPlanRow | null;
  /** 次に作る回に適用する案件予約。無ければ null */
  sponsor: SponsorRow | null;
  depth: number;
}

interface TailDbRow {
  slot: string | null;
  status: string | null;
  error_code: string | null;
  attempts: number | null;
  failed_at_s: number | null;
  now_s: number | null;
}

/**
 * キューの状態を読む。読み取りに失敗したときは null（呼び出し側は
 * 「判定できない」として扱い、勝手に生成を始めない）。
 *
 * @param options.fromSlot stock-status の `?slot=`（その slot を先頭として見る
 *   読み取り専用の確認。playhead は使わない）
 */
export async function loadQueueSnapshot(
  env: Env,
  options: { nowMs: number; fromSlot?: string | null; depth?: number }
): Promise<QueueSnapshot | null> {
  const nowMs = options.nowMs;
  const depth = options.depth ?? (await readStockDepth(env));
  const forced =
    typeof options.fromSlot === 'string' && isValidSlot(options.fromSlot)
      ? options.fromSlot
      : null;

  const saved = forced ? null : parsePlayhead(await readPlayheadRow(env));
  let anchor: PlayheadState | null = saved;
  let head: QueueHead;
  if (forced) {
    head = { slot: forced, inclusive: true };
    anchor = null;
  } else if (saved) {
    head = { slot: saved.slot, inclusive: true };
  } else {
    head = (await readQueueHead(env)) ?? { slot: slotFromMs(nowMs), inclusive: true };
  }

  const loaded = await loadAirCandidates(env, head.slot);
  const candidates = loaded.filter((item) =>
    head.inclusive ? item.slot >= head.slot : item.slot > head.slot
  );
  const resolution = resolvePlayhead({
    nowMs,
    anchor,
    candidates,
    baseSlot: head.slot,
    afterSlot: head.inclusive ? null : head.slot,
  });
  const item = resolution.item;
  const timeline = projectPlayheadTimeline({
    nowMs,
    anchor: resolution.anchor,
    item,
    candidates,
  });
  const readyCount = timeline.length;
  const lastReadySlot = timeline.length
    ? timeline[timeline.length - 1].slot
    : (resolution.anchor?.slot ?? null);
  const predictedSlot = queueNextSlot({
    nowMs,
    anchor: resolution.anchor,
    item,
    candidates,
    lastSlot: lastReadySlot,
  });

  const tailDb = await readTailRow(env, head, lastReadySlot);
  if (tailDb === undefined) return null;
  let tailRow: QueueTailState | null = null;
  if (tailDb) {
    const effective = effectiveTailSlot(tailDb.slot, nowMs);
    const d1NowMs = Number(tailDb.now_s) > 0 ? Number(tailDb.now_s) * 1000 : 0;
    const retryBlocked =
      tailDb.status === 'failed' &&
      isQualityRetryBlocked({
        attempts: tailDb.attempts,
        failedAtMs: tailDb.failed_at_s != null ? Number(tailDb.failed_at_s) * 1000 : null,
        slotStartMs: safeSlotStart(tailDb.slot),
        nowMs: d1NowMs || nowMs,
      });
    tailRow = {
      slot: effective,
      fromSlot: tailDb.slot,
      status: tailDb.status === 'failed' ? 'failed' : 'pending',
      retryBlocked,
      rebase: effective !== tailDb.slot,
      skipped: false,
    };
  }

  const decision = decideQueueAction({
    depth,
    readyCount,
    tailRow: tailRow
      ? { slot: tailRow.slot, status: tailRow.status, retryBlocked: tailRow.retryBlocked }
      : null,
    predictedSlot,
  });
  if (tailRow && decision.action === 'dispatch' && decision.nextSlot !== tailRow.slot) {
    // 自動リトライ待ちの枠を飛ばして先を作る。飛ばした枠は動かさない
    tailRow = { ...tailRow, skipped: true, rebase: false };
  }
  const nextSlot = decision.nextSlot ?? predictedSlot;
  const nextStartMs = safeSlotStart(nextSlot) || nowMs;

  let plan: SlotPlanRow | null = null;
  let sponsor: SponsorRow | null = null;
  if (decision.action === 'dispatch' && decision.nextSlot) {
    const reservations = await readReservations(env, decision.nextSlot);
    if (!reservations) return null;
    const duePlan = pickDueReservation(reservations.plans, decision.nextSlot, lastReadySlot);
    const dueSponsor = pickDueReservation(reservations.sponsors, decision.nextSlot, lastReadySlot);
    // 予約時刻が早い方を採る（同じ時刻なら予約プランを優先）
    if (duePlan && (!dueSponsor || duePlan.target_slot <= dueSponsor.target_slot)) {
      plan = duePlan;
    } else if (dueSponsor) {
      sponsor = dueSponsor;
    }
  }

  return {
    nowMs,
    head,
    anchor: resolution.anchor,
    item,
    candidates,
    timeline,
    readyCount,
    lastReadySlot,
    tailRow,
    predictedSlot,
    nextSlot,
    nextStartMs,
    action: decision.action,
    blockedSlot: decision.blockedSlot,
    plan,
    sponsor,
    depth,
  };
}

function safeSlotStart(slot: string): number {
  try {
    return slotStartMs(slot);
  } catch {
    return 0;
  }
}

/**
 * テールの未確定行（`lastReadySlot` より後ろの pending / failed）で最も早いもの。
 * 読めなかったときは `undefined`（呼び出し側は判定不能として扱う）、無ければ null。
 */
type TailRow = TailDbRow & { slot: string; status: 'pending' | 'failed' };

async function readTailRow(
  env: Env,
  head: QueueHead,
  lastReadySlot: string | null
): Promise<TailRow | null | undefined> {
  try {
    const rows = await env.DB.prepare(
      'SELECT slot, status, error_code, attempts, ' +
        "CAST(strftime('%s', completed_at) AS INTEGER) AS failed_at_s, " +
        "CAST(strftime('%s', 'now') AS INTEGER) AS now_s " +
        'FROM broadcast_logs ' +
        "WHERE status IN ('pending', 'failed') AND slot >= ? " +
        'ORDER BY slot ASC LIMIT 40'
    )
      .bind(head.slot)
      .all<TailDbRow>();
    const results = rows.results ?? [];
    for (const row of results) {
      const rawSlot = typeof row.slot === 'string' ? row.slot : '';
      if (!isValidSlot(rawSlot)) continue;
      const slot: string = rawSlot;
      if (lastReadySlot && slot <= lastReadySlot) continue;
      if (head.inclusive ? slot < head.slot : slot <= head.slot) continue;
      if (row.status !== 'pending' && row.status !== 'failed') continue;
      return { ...row, slot, status: row.status };
    }
    return null;
  } catch {
    return undefined;
  }
}

/** 予約（slot_plans / sponsor_schedules）を `nextSlot` 以前の分だけ読む */
async function readReservations(
  env: Env,
  nextSlot: string
): Promise<{ plans: SlotPlanRow[]; sponsors: SponsorRow[] } | null> {
  try {
    const plans = await env.DB.prepare(
      'SELECT target_slot, kind, theme, brief, script_text, message, pr_label, is_active ' +
        'FROM slot_plans WHERE is_active = 1 AND target_slot <= ? ORDER BY target_slot ASC LIMIT 200'
    )
      .bind(nextSlot)
      .all<SlotPlanRow>();
    const sponsors = await env.DB.prepare(
      'SELECT target_slot, r2_mp3_key, r2_json_key, pr_label FROM sponsor_schedules ' +
        'WHERE is_active = 1 AND target_slot <= ? ORDER BY target_slot ASC LIMIT 200'
    )
      .bind(nextSlot)
      .all<SponsorRow>();
    return { plans: plans.results ?? [], sponsors: sponsors.results ?? [] };
  } catch {
    return null;
  }
}
