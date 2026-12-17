/* =========================================================
 * system_configs の読み取りヘルパー
 * ---------------------------------------------------------
 * `system_configs` は key-value の TEXT テーブル。
 * メンテナンス可否のように「コード修正なしで切り替えたい」値は
 * すべてここを経由して読む（D1 の UPDATE 1 行で運用できる）。
 *
 * 読み取りに失敗した場合は「いつも通り（停止しない）」に倒す（fail-open）。
 * 秘匿情報（プロンプト等）はこのヘルパーでは扱わない。
 * ========================================================= */

import type { Env } from './types';

export const DEFAULT_MAINTENANCE_MESSAGE =
  '* 本日は店内の調整のため、隣の席はお休みしています *';

/** クォータ枯渇などで自動停止したときの一文（scripts/generate.py も同じ値を送る） */
export const EMERGENCY_MAINTENANCE_MESSAGE =
  '* 本日は臨時休業とさせていただきます *';

export const DEFAULT_REST_MESSAGE =
  '* この時間帯の席は少し静かにしております *';

/** メンテナンス判定で読むキー（/api/current・next-slot-config・system-config で共通） */
export const MAINTENANCE_KEYS = [
  'maintenance_mode',
  'maintenance_message',
  'maintenance_until',
] as const;

/**
 * 自動生成の停止で読むキー（/api/current・next-slot-config・system-config で共通）。
 * メンテナンス（公開ページの停止）とは**完全に別**のフラグで、配信も公開も止めずに
 * 台本の生成だけを止める。Gemini のポリシー違反・障害などで「新しい台本を作らない」
 * ときに使う。
 *
 *   generation_paused      = 'true'      人が止める（期限なし。直ったら人が戻す）
 *   generation_hold_until  = ISO8601    クォータ枯渇で自動停止したときの解除予定。
 *                                        過ぎれば自動で生成を再開する（止めっぱなし防止）
 */
export const GENERATION_KEYS = ['generation_paused', 'generation_hold_until'] as const;

/**
 * テストモード（表の公開ページだけ入店不可。生成・配信は通常どおり）で読むキー。
 *
 *   test_mode = 'true'  `/api/current` は `status: "maintenance"` を返して
 *                       入店できない状態にするが、**再生位置（broadcast_playhead）は
 *                       消さず、配信も進める**。台本の生成・作り置きも通常どおり。
 *                       停止（`maintenance_mode`）を押している間は停止が優先される
 *                       （＝配信も止まり、再生位置も消える）。
 *
 * 切り替えは運用コンソール（`/internal/admin` の `action: "test-mode"`）だけ。
 */
export const TEST_MODE_KEYS = ['test_mode'] as const;

export interface MaintenanceState {
  active: boolean;
  message: string | null;
  /** 自動停止の解除予定（ISO8601 UTC）。手動停止・未設定は null（＝無期限） */
  until: string | null;
}

export interface GenerationState {
  /** true = 人が「自動生成を止める」を押している（期限なし） */
  paused: boolean;
  /** クォータ枯渇の自動停止の解除予定（ISO8601 UTC）。手動停止・未設定は null */
  holdUntil: string | null;
  /**
   * いま生成を止めているか（`paused` または `holdUntil` が未来）。
   * 生成バッチ・next-slot-config はこの値だけを見る（公開停止とは無関係）。
   */
  blocked: boolean;
}

/** テストモードの状態 */
export interface TestModeState {
  /** true = 公開ページだけ入店不可（生成・配信は通常どおり続ける） */
  active: boolean;
}

/** maintenance_mode の真とみなす値（大文字小文字は無視） */
const TRUTHY = ['true', '1', 'on', 'yes'];

/**
 * system_configs をまとめて読む。
 * @param keys 省略時は全件（生成バッチ用）
 */
export async function readSystemConfigs(env: Env, keys?: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const statement =
      keys && keys.length
        ? env.DB.prepare(
            `SELECT config_key, config_value FROM system_configs WHERE config_key IN (${keys
              .map(() => '?')
              .join(',')})`
          ).bind(...keys)
        : env.DB.prepare('SELECT config_key, config_value FROM system_configs');
    const rows = await statement.all<{ config_key: string; config_value: string }>();
    for (const row of rows.results ?? []) {
      if (typeof row.config_key === 'string') map.set(row.config_key, row.config_value ?? '');
    }
  } catch {
    /* テーブル未作成・一時障害でも配信を止めない */
  }
  return map;
}

/**
 * ISO8601 として読めない値は「期限なし（無期限）」として扱う。
 * 期限を過ぎたかどうかは parseMaintenance が nowMs と比較して判断する。
 */
export function normalizeUntil(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * 読み取り済みの設定からメンテナンス状態を組み立てる。
 * `maintenance_until` を過ぎていれば「もう明けた」とみなす（止めっぱなし防止）。
 */
export function parseMaintenance(
  configs: Map<string, string>,
  nowMs: number = Date.now()
): MaintenanceState {
  const flag = (configs.get('maintenance_mode') ?? '').trim().toLowerCase();
  const until = normalizeUntil(configs.get('maintenance_until'));
  const expired = until !== null && Date.parse(until) <= nowMs;
  const active = TRUTHY.includes(flag) && !expired;
  return {
    active,
    until,
    message: normalizeMessage(
      configs.get('maintenance_message'),
      active ? DEFAULT_MAINTENANCE_MESSAGE : null
    ),
  };
}

/** system_configs から直接メンテナンス状態を読む */
export async function readMaintenance(env: Env): Promise<MaintenanceState> {
  return parseMaintenance(await readSystemConfigs(env, [...MAINTENANCE_KEYS]));
}

/**
 * 自動生成の停止フラグを読む。未設定・読み取り失敗は「止めていない」（fail-open）。
 *
 * 公開ページの停止（`maintenance_mode`）とは**無関係**。生成バッチはこの値だけで
 * スキップを決める（停止中も台本と音声を用意しておける）。
 * `generation_paused` は期限を持たない（直ったら人が戻す）。クォータ枯渇の自動停止は
 * `generation_hold_until` に解除予定を書き、過ぎれば自動で生成へ戻る。
 */
export function parseGeneration(
  configs: Map<string, string>,
  nowMs: number = Date.now()
): GenerationState {
  const flag = (configs.get('generation_paused') ?? '').trim().toLowerCase();
  const holdUntil = normalizeUntil(configs.get('generation_hold_until'));
  const holdActive = holdUntil !== null && Date.parse(holdUntil) > nowMs;
  const paused = TRUTHY.includes(flag);
  return { paused, holdUntil, blocked: paused || holdActive };
}

/** system_configs から直接「自動生成の停止」を読む */
export async function readGeneration(env: Env): Promise<GenerationState> {
  return parseGeneration(await readSystemConfigs(env, [...GENERATION_KEYS]));
}

/**
 * 読み取り済みの設定からテストモードを組み立てる。
 * 未設定・読み取り失敗は「テストモードではない」（fail-open＝通常営業）。
 */
export function parseTestMode(configs: Map<string, string>): TestModeState {
  const flag = (configs.get('test_mode') ?? '').trim().toLowerCase();
  return { active: TRUTHY.includes(flag) };
}

/** system_configs から直接テストモードを読む */
export async function readTestMode(env: Env): Promise<TestModeState> {
  return parseTestMode(await readSystemConfigs(env, [...TEST_MODE_KEYS]));
}

/**
 * プレイヤーに出す一文を正規化する（改行・連続空白を潰し、120 文字で切る）。
 * 空なら fallback を返す。
 */
export function normalizeMessage(
  value: string | null | undefined,
  fallback: string | null = null
): string | null {
  const raw = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;
  return raw.slice(0, 120);
}
