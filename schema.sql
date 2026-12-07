-- ============================================================
-- KIKI-MIMI / Cloudflare D1 スキーマ
-- ------------------------------------------------------------
-- このファイルは PUBLIC リポジトリに含まれる（DDL のみ）。
-- 人格プロンプト・会話生成プロンプト・NG ワード等の秘匿データは
-- ここに書かない。実データは Git 管理外の seed/seed.sql から投入する。
--
--   wrangler d1 execute kiki-mimi --remote --file=./schema.sql
-- ============================================================

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- キャラクター（属性ベース）
--   画面・字幕に出るのは「その枠の属性名」。生成側が meta.attributes に
--   枠ごとの属性名（例: 「女子高生」）を入れて返し、無い場合のみ
--   display_name（既定の属性名）へフォールバックする。
--   VOICEVOX の話者名はクレジット表記用にのみ保持し、作中名としては使わない。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS characters (
  id                   TEXT PRIMARY KEY,              -- 属性スラッグ（例: young_man）
  display_name         TEXT NOT NULL,                 -- 既定の属性名（例: 若い男性）
  gender               TEXT NOT NULL CHECK (gender IN ('male', 'female', 'other')),
  age_group            TEXT NOT NULL,                 -- 例: teens_late / twenties / thirties / forties
  role_hint            TEXT,                          -- 例: 一人電話向き
  attribute_hint       TEXT,                          -- 属性名を枠ごとに決めるときのヒント（声質と矛盾しない範囲）
  voicevox_speaker_id  INTEGER NOT NULL,
  voicevox_style_id    INTEGER,
  voicevox_credit_name TEXT NOT NULL,                 -- VOICEVOX クレジット用の正式名
  speed_scale          REAL NOT NULL DEFAULT 1.0,
  intonation_scale     REAL NOT NULL DEFAULT 0.9,
  volume_scale         REAL NOT NULL DEFAULT 1.0,
  persona_prompt       TEXT,                          -- 秘匿: 人格・口調（D1 のみ）
  is_active            INTEGER NOT NULL DEFAULT 1,
  sort_order           INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_characters_active ON characters (is_active, sort_order);

-- 既存 DB に後から列を足す場合（SQLite に ADD COLUMN IF NOT EXISTS は無いため手動実行）
--   ALTER TABLE characters ADD COLUMN attribute_hint TEXT;

-- ------------------------------------------------------------
-- システム設定（秘匿）
--   base_prompt / style_rules / ng_words / topic_seeds（旧 seasonal_topics）/ tts_settings / ambience_key
--   tts_readings（VOICEVOX の読みの上書き JSON）/ solo_mode（'phone' 既定・'off' で1人枠なし）
--   運用スイッチ: maintenance_mode（'true' で配信停止）/ maintenance_message（休止中の一文）
--                 maintenance_until（解除予定 ISO8601 UTC。過ぎれば自動で通常配信へ戻る）
--     → コード修正なしで D1 の UPDATE 1 行だけ切り替えられる（docs/OVERVIEW.md §7.4）。
--     → POST /internal/system-config（Bearer）でも更新できる（クォータ枯渇時の自動停止が使う）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS system_configs (
  config_key   TEXT PRIMARY KEY,
  config_value TEXT NOT NULL,                         -- 秘匿: プロンプト本文など
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 案件枠（人間が事前確認した固定音声のみ）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sponsor_schedules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  target_slot TEXT NOT NULL UNIQUE,                  -- 例: 2026-12-04T15:00
  r2_mp3_key  TEXT NOT NULL,                         -- 例: sponsors/3.mp3
  r2_json_key TEXT,                                  -- 例: sponsors/3.json
  pr_label    TEXT NOT NULL,                         -- 例: PR：琥珀堂珈琲店 提供
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sponsor_schedules_active ON sponsor_schedules (is_active, target_slot);

-- ------------------------------------------------------------
-- 枠プラン（テーマ差し込み・台本差し込み・休止の予約キュー）
--   案件枠（sponsor_schedules）とは別管理にする。
--   ・案件枠 = 人間が確認した固定 MP3 が既に存在する（バッチは生成しない）
--   ・枠プラン = バッチが「お題／台本」を受けて生成する、または休止にする
--   1 枠 1 行（target_slot が主キー）。同じ枠に複数予約はさせない。
--   テーマ・台本の本文は秘匿扱い（このファイルには実データを書かない）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS slot_plans (
  target_slot TEXT PRIMARY KEY,                       -- 例: 2026-12-06T21:00（JST）
  kind        TEXT NOT NULL CHECK (kind IN ('theme', 'script', 'rest')),
  theme       TEXT,                                   -- kind='theme': お題（例: 雨の日の珈琲豆）
  brief       TEXT,                                   -- 方向性・触れてほしい/避けたい話題（任意）
  script_text TEXT,                                   -- kind='script': 一字一句守らせる台本
  message     TEXT,                                   -- kind='rest': プレイヤーに出す一文
  pr_label    TEXT,                                   -- 案件文言（企画回は空）
  is_active   INTEGER NOT NULL DEFAULT 1,             -- 0 で予約キャンセル（通常生成に戻る）
  note        TEXT,                                   -- 運用メモ（公開しない）
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_slot_plans_active ON slot_plans (is_active, target_slot);

-- ------------------------------------------------------------
-- 配信ログ（直前一枠のキャスト参照・アーカイブ・冪等性管理）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS broadcast_logs (
  slot          TEXT PRIMARY KEY,                     -- 例: 2026-12-04T15:00
  cast_ids      TEXT NOT NULL DEFAULT '[]',           -- JSON 配列（属性スラッグ）
  r2_mp3_key    TEXT,
  r2_meta_key   TEXT,
  r2_log_key    TEXT,
  is_sponsor    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  duration_sec  INTEGER,
  error_code    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_broadcast_logs_created ON broadcast_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_broadcast_logs_status ON broadcast_logs (status, created_at DESC);

-- ------------------------------------------------------------
-- 台本アーカイブ（生成した会話脚本そのもの）
--   POST /internal/save-script が UPSERT する。
--   meta_json は R2 の meta/{slot}.json と同一内容（再配信・再調査用）。
--   lines_json / se_json は検索・集計しやすいよう列としても持つ。
--   秘匿プロンプトは保存しない（台本本文のみ）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS slot_scripts (
  slot            TEXT PRIMARY KEY,                   -- 例: 2026-12-04T15:00
  cast_ids        TEXT NOT NULL DEFAULT '[]',         -- JSON 配列（属性スラッグ）
  scene_note      TEXT,                               -- 枠の空気感 1 行（脚注表示）
  attributes_json TEXT NOT NULL DEFAULT '{}',         -- JSON（speaker_id → 属性名）
  lines_json      TEXT NOT NULL DEFAULT '[]',         -- JSON 配列（t / speaker_id / text / attribute）
  se_json         TEXT NOT NULL DEFAULT '[]',         -- JSON 配列（t / sound / label）
  meta_json       TEXT NOT NULL,                      -- meta/{slot}.json と同一
  line_count      INTEGER NOT NULL DEFAULT 0,
  sfx_count       INTEGER NOT NULL DEFAULT 0,
  duration_sec    INTEGER,
  source          TEXT NOT NULL DEFAULT 'llm',        -- 生成元の識別子（llm / manual など）
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_slot_scripts_created ON slot_scripts (created_at DESC);

