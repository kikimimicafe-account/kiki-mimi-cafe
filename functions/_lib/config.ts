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
 * メンテナンス（全枠停止）とは別のフラグで、**配信は止めずに台本の生成だけ**を止める。
 * Gemini のポリシー違反・障害などで「新しい台本を作らない」ときに使う。
 */
export const GENERATION_KEYS = ['generation_paused'] as const;

export interface MaintenanceState {
  active: boolean;
  message: string | null;
  /** 自動停止の解除予定（ISO8601 UTC）。手動停止・未設定は null（＝無期限） */
  until: string | null;
}

export interface GenerationState {
  /** true = 台本の自動生成を止めている（配信・メンテナンスのフラグとは無関係） */
  paused: boolean;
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
 * メンテナンス（maintenance_mode）と違い**期限は持たない**。Gemini 側が直ったか
 * どうかは人が判断するため、解除は管理画面（または /internal/system-config）で行う。
 */
export function parseGeneration(configs: Map<string, string>): GenerationState {
  const flag = (configs.get('generation_paused') ?? '').trim().toLowerCase();
  return { paused: TRUTHY.includes(flag) };
}

/** system_configs から直接「自動生成の停止」を読む */
export async function readGeneration(env: Env): Promise<GenerationState> {
  return parseGeneration(await readSystemConfigs(env, [...GENERATION_KEYS]));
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
