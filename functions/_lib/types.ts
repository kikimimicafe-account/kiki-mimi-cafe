/* =========================================================
 * 共通型定義
 * ---------------------------------------------------------
 * 秘匿情報（プロンプト本文など）は型としてもリポジトリに置かない。
 * ここには「列の形」だけを定義する。
 * ========================================================= */

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** Internal API 用 Bearer トークン（wrangler secret / .dev.vars） */
  INTERNAL_TOKEN?: string;
  /** 空なら同一オリジンの /api/media 経由で配信する */
  MEDIA_BASE_URL?: string;
  /**
   * `audio/` の保存日数（R2 ライフサイクルと同じ値を置く）。
   * `/internal/audit-manifest` が「mp3 がいつ消えるか」を返すのに使う。
   * 未設定は 7（scripts/r2_lifecycle.py の既定と同じ）。
   */
  AUDIO_RETENTION_DAYS?: string;
  /**
   * 本番ホスト名（例: kikimimi.lifewarelab.com）。
   * これ以外のホスト（*.pages.dev のプレビュー等）では
   * クローズドテスト扱いで noindex / robots.txt Disallow になる。
   */
  PRODUCTION_HOST?: string;
  /**
   * 検索エンジンへの公開を許可するスイッチ（`1` / `true` のときだけ有効）。
   * 未設定・0 の間は本番ホストでも noindex と robots.txt Disallow を維持する
   * （リリース前の試運転用）。解除するときは Cloudflare Pages の変数で `1` を設定する。
   */
  ALLOW_INDEXING?: string;
}

/** characters テーブルの行（属性ベース） */
export interface CharacterRow {
  id: string;
  display_name: string;
  gender: string;
  age_group: string;
  role_hint: string | null;
  /** 枠ごとに属性名を決めるときのヒント（例: 学生・同僚・近所の青年） */
  attribute_hint: string | null;
  voicevox_speaker_id: number;
  voicevox_style_id: number | null;
  voicevox_credit_name: string;
  speed_scale: number;
  intonation_scale: number;
  volume_scale: number;
  persona_prompt: string | null;
}

/** broadcast_logs の必要列のみ */
export interface BroadcastLogRow {
  slot: string;
  cast_ids: string;
  r2_mp3_key: string | null;
  r2_meta_key: string | null;
  r2_log_key: string | null;
  is_sponsor: number;
  status: string;
  attempts: number;
}

/** sponsor_schedules の必要列のみ */
export interface SponsorRow {
  target_slot: string;
  r2_mp3_key: string;
  r2_json_key: string | null;
  pr_label: string;
}

/**
 * slot_plans の kind。
 *   theme  … お題だけ渡して自由に喋らせる（通常の生成フロー＋お題）
 *   script … 台本テキストを渡してその通りに喋らせる
 *   rest   … その枠は配信しない（休止）
 */
export type SlotPlanKind = 'theme' | 'script' | 'rest';

/** slot_plans の行（枠単位の差し込み・休止予約） */
export interface SlotPlanRow {
  target_slot: string;
  kind: SlotPlanKind;
  theme: string | null;
  brief: string | null;
  script_text: string | null;
  /** kind='rest' のときプレイヤーに出す一文 */
  message: string | null;
  /** 案件文言（企画回は空） */
  pr_label: string | null;
  is_active: number;
}

/** meta/{slot}.json の契約（生成スクリプト側が出力する形） */
export interface SlotMetaFile {
  slot?: string;
  durationSec?: number;
  /** 枠全体の空気感を1行で（入店時に脚注として表示する） */
  sceneNote?: string;
  cast?: string[];
  /** 枠内で統一する属性ラベル（speaker_id → 「若い男性」「女子高生」など） */
  attributes?: Record<string, string>;
  lines?: Array<{
    t?: number;
    speaker_id?: string;
    text?: string;
    attribute?: string;
    /** 字幕に添える調子・動き（例「小声で」「窓の外を見る」）。読み上げない */
    cue?: string;
    /** その行の時点で席に居る cast の id（人数が変わった行だけ入れる） */
    present?: string[];
  }>;
  se?: Array<{ t?: number; sound?: string; label?: string }>;
}
