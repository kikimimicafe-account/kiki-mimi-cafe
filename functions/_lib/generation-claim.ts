/* =========================================================
 * 生成の直列化（1 本の音声作成中は次のシナリオの台本を作らない）
 * ---------------------------------------------------------
 * 生成 1 本は「台本（Gemini）→ 音声（VOICEVOX）→ アップロード」を 1 回の
 * 実行で通す（8〜12 分）。同時に 2 本を走らせると、片方の音声を作っている間に
 * 次のシナリオの台本が作られ、シミュレーションが場当たり的に積みあがる。
 *
 * そこで「枠を確保した回」を D1 の `broadcast_logs` に残す:
 *   - 確保（`/internal/next-slot-config`）で status = 'pending'・completed_at = 確保時刻
 *   - 完了・失敗（`/internal/complete-slot`）で status = 'done' / 'failed' に変わる
 * 進行中の 1 本があるかは「status = 'pending' かつ確保から TTL 以内の行があるか」で
 * 判定する（別の状態を持つテーブルを増やさない＝完了時に消し忘れる心配がない）。
 *
 * TTL は 60 分。生成ジョブの timeout は 45 分なので、TTL > timeout で
 * 生きている実行を誤って「終わった」と見なさない。逆に落ちた run の
 * `pending` は TTL で自然に無効になる（生成を止めっぱなしにしない）。
 *
 * 純粋関数（`isGenerationActive`）は node のセルフテストから読み込む
 * （`scripts/check_cron_dispatch.mjs`）。
 * ========================================================= */

import type { Env } from './types';

/** 進行中の目印（`pending` の確保時刻）が有効な時間（分）。生成ジョブの timeout 45 分＋余白 */
export const GENERATION_ACTIVE_TTL_MIN = 60;

/** 同上（ミリ秒） */
export const GENERATION_ACTIVE_TTL_MS = GENERATION_ACTIVE_TTL_MIN * 60 * 1000;

/** 進行中の生成 1 本（どの枠を・いつ確保したか） */
export interface ActiveGeneration {
  slot: string;
  /** 確保した時刻（epoch ms。D1 の `completed_at` を ms にしたもの） */
  startedAtMs: number;
}

/**
 * 進行中の目印が「まだ生きている」か（純粋関数）。
 *
 * 時刻が読めない・TTL を過ぎたものは false（生成を止めすぎない）。
 * 時計のずれで `startedAtMs` が未来でも「進行中」として扱う（早過ぎる再開を防ぐ）。
 */
export function isGenerationActive(
  active: ActiveGeneration | null | undefined,
  nowMs: number
): boolean {
  if (!active) return false;
  if (typeof active.slot !== 'string' || !active.slot) return false;
  if (!Number.isFinite(active.startedAtMs) || active.startedAtMs <= 0) return false;
  if (!Number.isFinite(nowMs) || nowMs <= 0) return false;
  return nowMs - active.startedAtMs < GENERATION_ACTIVE_TTL_MS;
}

interface PendingRow {
  slot: string | null;
  started_s: number | null;
  now_s: number | null;
}

/**
 * いま進行中の生成 1 本を読む（読み取り専用）。無ければ null。
 *
 * 時刻は D1 の時計（`strftime('%s','now')`）で比べる（Worker と D1 の時計を混ぜない）。
 * 読めないときは null（＝進行中でない）として扱い、生成を止めすぎない。
 */
export async function readActiveGeneration(env: Env): Promise<ActiveGeneration | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT slot, ' +
        "CAST(strftime('%s', completed_at) AS INTEGER) AS started_s, " +
        "CAST(strftime('%s', 'now') AS INTEGER) AS now_s " +
        'FROM broadcast_logs ' +
        "WHERE status = 'pending' AND completed_at IS NOT NULL " +
        'ORDER BY completed_at DESC LIMIT 1'
    ).first<PendingRow>();
    if (!row || typeof row.slot !== 'string' || !row.slot) return null;
    const startedAtMs = Number(row.started_s) > 0 ? Number(row.started_s) * 1000 : 0;
    const nowMs = Number(row.now_s) > 0 ? Number(row.now_s) * 1000 : Date.now();
    const active: ActiveGeneration = { slot: row.slot, startedAtMs };
    return isGenerationActive(active, nowMs) ? active : null;
  } catch {
    return null;
  }
}
