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
--   topic_history（直近の本題の JSON 配列。生成側が書き戻し、次枠の種の再出演を防ぐ）
--   再生位置（完全キュー型）: broadcast_playhead（JSON `{"slot":"2026-12-16T14:00","startedAtMs":…}`。
--                       `/api/current` が「どの枠をいつ流し始めたか」を保存し、各枠の実尺
--                       （`duration_sec`。mp3 の実測 → 台本の尺の順で補う）を積み上げて
--                       いま流している枠と経過秒を出す。枠の頭では揃えない。メンテナンス開始時に消す）
--   運用スイッチ（公開）: maintenance_mode（'true' で公開ページを停止。**生成は止めない**）
--                       maintenance_message（休止中の一文）
--                       maintenance_until（再開予定 ISO8601 UTC。過ぎれば自動で通常配信へ戻る。無ければ「未定」）
--   運用スイッチ（生成）: generation_paused（'true' で台本の自動生成だけ停止。公開はそのまま）
--                       generation_hold_until（クォータ枯渇の自動停止の期限。過ぎれば自動で再開）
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
  duration_sec  INTEGER,                                -- 再生尺（秒。mp3 の実測）。シナリオ次第で 30 分に丸めない（60〜10800）
  error_code    TEXT,                                   -- quality_blocked / gemini_* / tts_* など 1 語のコード
  error_detail  TEXT,                                   -- 失敗の理由（どの検査で落ちたか。最大 300 文字）
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at  TEXT,
  air_started_at TEXT                                   -- 実際に流し始めた時刻（ISO8601 UTC）。再生位置が進んだときに /api/current が書く。古い回は null
);

CREATE INDEX IF NOT EXISTS idx_broadcast_logs_created ON broadcast_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_broadcast_logs_status ON broadcast_logs (status, created_at DESC);

-- 既存 DB に後から列を足す場合（SQLite に ADD COLUMN IF NOT EXISTS は無いため手動実行）
--   ALTER TABLE broadcast_logs ADD COLUMN error_detail TEXT;
--   2026-12-14: quality_blocked の理由（どの検査で落ちたか）を残すために追加。
--   失敗時は r2_log_key が null なので、これが無いと D1 には 1 語の code しか残らない。
--   ALTER TABLE broadcast_logs ADD COLUMN air_started_at TEXT;
--   2026-12-18: 実際に流し始めた時刻（アーカイブの「実配信開始」）。列が無い古い DB でも
--   配信は best effort で続き、アーカイブは読み込み時刻を暫定として表示する。


-- ------------------------------------------------------------
-- 生成失敗の履歴（あとから理由を見返すための追記専用ログ）
--   POST /internal/complete-slot が status='failed' のとき 1 行足す。
--   broadcast_logs は 1 枠 1 行で、同じ枠を作り直して done になると
--   error_code / error_detail が上書きされて消える（消去→作成・再試行）。
--   失敗の理由（品質ゲートの検査名など）はここに残し、管理画面の
--   「生成失敗の履歴」で読む。台本本文は入れない（最大 300 文字）。
--   古い行は 90 日で消す（complete-slot が追記時に掃除する）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS generation_failures (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slot         TEXT NOT NULL,                         -- 例: 2026-12-17T14:30
  error_code   TEXT,                                  -- quality_blocked / gemini_* / tts_* など 1 語のコード
  error_detail TEXT,                                  -- 失敗の理由（どの検査で落ちたか。最大 300 文字）
  attempts     INTEGER,                               -- その枠を何回目に作ろうとしたか（分かるときだけ）
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_generation_failures_created ON generation_failures (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_generation_failures_slot ON generation_failures (slot, created_at DESC);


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
  duration_sec    INTEGER,                            -- 台本の尺（秒）。シナリオ次第で 30 分に丸めない（60〜10800）
  source          TEXT NOT NULL DEFAULT 'llm',        -- 生成元の識別子（llm / manual など）
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_slot_scripts_created ON slot_scripts (created_at DESC);

-- ------------------------------------------------------------
-- 音声と字幕の整合情報（誤読フィードバックの突き合わせ用）
--   POST /internal/slot-audio が UPSERT する（生成バッチの最後）。
--   GET  /internal/audit-manifest が slot_scripts と突き合わせて返す。
--
--   slot_scripts.lines_json は「字幕のタイムライン」、こちらは「その音声の実体と、
--   合成時に TTS へ渡した文字」を持つ。この 2 つを同じキー（slot ＋ 行番号）で
--   並べれば、外部の比較ツールは
--     ・字幕 text（人が読む文字）
--     ・tts（読み辞書を当てたあとの文字＝実際に読まれた文字）
--     ・mp3（実体・サイズ・sha256）
--   を 1 か所で突き合わせられる。tts が無い行は「置換なし＝text と同じ」。
--
--   tts_json は lines_json と同じ並び（1 始まりの i を持つ）。
--   例: [{"i":1,"tts":"おまもり、ありがとう"},{"i":2,"tts":"……"}]
--   readings_json は合成時の読み辞書のスナップショット（後から辞書を変えても
--   「そのとき何を当てたか」を再現できる）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS slot_audio (
  slot           TEXT PRIMARY KEY,                      -- slot_scripts.slot と同じ
  mp3_key        TEXT NOT NULL,                         -- 例: audio/2026-12-09T15:00.mp3
  size_bytes     INTEGER,                               -- mp3 の実サイズ（R2 と突き合わせる）
  sha256         TEXT,                                  -- mp3 の内容ハッシュ（再生成の検出）
  duration_ms    INTEGER,                               -- ffprobe の実測長
  line_count     INTEGER NOT NULL DEFAULT 0,            -- tts_json の件数の目安
  tts_json       TEXT NOT NULL DEFAULT '[]',            -- [{"i":1,"tts":"…"}]（lines_json と同じ並び）
  readings_json  TEXT,                                  -- 合成時の読み辞書（JSON）
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_slot_audio_updated ON slot_audio (updated_at DESC);

-- ------------------------------------------------------------
-- 誤読の指摘（外部の比較プロジェクト → 本体の修正プロセス）
--   POST /internal/reading-issues が UPSERT する。書くのは外部（mp3 の文字起こしと
--   字幕の突き合わせ）と本体のレビュー（承認・却下・反映）だけ。
--
--   本体は**検出をしない**（VOICEVOX のモーラ照合は行わない）。受け取った指摘を
--   人が承認し、`npm run readings:fix` が `DEFAULT_READINGS` と D1 `tts_readings`
--   へ反映して `status='applied'` にする。
--
--   line_key は audit-manifest と同じ `{slot}#L{n}`（1 始まり・lines の並び）。
--   script_hash は指摘した時点の `slot_scripts.lines_json` のハッシュ。台本を
--   作り直すと変わるので、`stale` にしてから当てる（古い指摘で辞書を汚さない）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reading_issues (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slot          TEXT NOT NULL,                      -- 例: 2026-12-09T15:00
  line_key      TEXT NOT NULL,                      -- 例: 2026-12-09T15:00#L12
  line_no       INTEGER NOT NULL,                   -- 1 始まり
  script_hash   TEXT,                               -- 指摘時の台本ハッシュ（sha256:…）
  kind          TEXT NOT NULL DEFAULT 'misread',    -- misread / skip / extra / noise（外部の分類）
  word          TEXT NOT NULL,                      -- 誤読された語（字幕側の表記）
  expected      TEXT,                               -- 正しい読み（カナ）
  heard         TEXT,                               -- 実際に聞こえた読み・文字起こし
  confidence    REAL,                               -- 0〜1（任意）
  source        TEXT NOT NULL DEFAULT 'external',   -- external / manual
  status        TEXT NOT NULL DEFAULT 'open',       -- open / approved / rejected / applied / stale
  note          TEXT,                               -- 人が書くメモ（承認理由・却下理由）
  evidence_json TEXT,                               -- JSON（ASR の生テキスト・スコアなど）
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (slot, line_key, kind, word)
);

CREATE INDEX IF NOT EXISTS idx_reading_issues_status ON reading_issues (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_reading_issues_slot ON reading_issues (slot);

-- ------------------------------------------------------------
-- 読みの先読み（Gemini に聞いた未固定語の読みと、その消費量）
--   POST /internal/reading-prep が 1 枠 1 行を UPSERT する。
--   TTS の直前に未固定語（漢字＋送り仮名）を Gemini へ 1 回だけ聞き、
--   「クォータ消費（calls / prompt_tokens / output_tokens）」と
--   「修正の効き具合（candidates / sent / returned / accepted /
--   rejected / applied / lines_changed）」を**同じ行**に残す。
--   日次レポート（scripts/scenario_report.py）が reading_issues と
--   突き合わせて「消費 × 直る見込み / 直った件数」を出す。
--   mode は段階（record＝記録のみ / apply＝枠の読みに当てる）。
--   台詞・プロンプト本文は保存しない（語・読み・判定だけ）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reading_prepass (
  slot           TEXT PRIMARY KEY,                   -- 例: 2026-12-18T15:00
  mode           TEXT NOT NULL DEFAULT 'record',     -- record / apply
  model          TEXT,                               -- 実際に応答したモデル（未呼び出しは NULL）
  candidates     INTEGER NOT NULL DEFAULT 0,         -- 候補の異なり語数
  occurrences    INTEGER NOT NULL DEFAULT 0,         -- 候補の延べ出現回数
  sent           INTEGER NOT NULL DEFAULT 0,         -- Gemini に送った語数
  returned       INTEGER NOT NULL DEFAULT 0,         -- 応答に含まれていた候補語数
  accepted       INTEGER NOT NULL DEFAULT 0,         -- 採用可（カナ・非文脈依存・参照一致）
  context_dep    INTEGER NOT NULL DEFAULT 0,         -- 文脈で読みが変わるとして保留
  rejected       INTEGER NOT NULL DEFAULT 0,         -- 形・確信度・参照不一致で不採用
  applied        INTEGER NOT NULL DEFAULT 0,         -- 実際に TTS へ当てた語（段階 1）
  lines_changed  INTEGER NOT NULL DEFAULT 0,         -- 合成文字が変わった行数（段階 1）
  calls          INTEGER NOT NULL DEFAULT 0,         -- 消費した呼び出し（失敗の試行も含む）
  prompt_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  skip_reason    TEXT,                               -- no_candidates / quota_tight / slot_budget / ollama / quota_day / failed など
  reference      TEXT,                               -- 参照辞書の名前（sudachi / 空）
  words_json     TEXT NOT NULL DEFAULT '[]',         -- [{"word","reading","reference","decision","confidence","count","line"}]
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Gemini の日次使用量（無料枠の残りを見積もるための台帳）
--   POST /internal/gemini-usage が加算し、GET が当日の内訳を返す。
--   生成バッチ（GitHub Actions）は 1 実行ごとに「その実行で使った回数」を
--   加算するので、**実行をまたいで**その日の消費が分かる。
--   `scripts/generate.py` はこれを見て、日次上限の 90%（GEMINI_DAY_RATIO）に
--   達したモデルを候補から外す（例: 3.5-flash-lite が 450/500 になったら
--   3.1-flash-lite だけで回す）。
--   usage_date は Gemini の日次リセットに合わせた PT（America/Los_Angeles）の日付。
--   API は旧 JST キーの行と衝突させないため、保存時だけ `pt:YYYY-MM-DD` の
--   接頭辞を付ける（旧 JST キーの行は新しい判定では読まない）。
--   プロンプト本文は保存しない（回数とトークン数だけ）。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gemini_usage_daily (
  usage_date    TEXT NOT NULL,                      -- PT の日付（API は pt:YYYY-MM-DD で保存）
  model         TEXT NOT NULL,                      -- 例: gemini-3.5-flash-lite
  calls         INTEGER NOT NULL DEFAULT 0,         -- 試行回数（失敗も含む）
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  last_slot     TEXT,                               -- 最後に記録した枠（追跡用・任意）
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (usage_date, model)
);

CREATE INDEX IF NOT EXISTS idx_gemini_usage_daily_date ON gemini_usage_daily (usage_date);


