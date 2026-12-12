-- ============================================================
-- D1 初期データ投入用テンプレート（PUBLIC）
-- ------------------------------------------------------------
-- 使い方:
--   1) このファイルをコピーして seed/seed.sql を作る（seed/ は Git 管理外）
--   2) プレースホルダを実際の値に置き換える
--   3) npm run db:seed:local / npm run db:seed:remote
--
-- 重要:
--   人格プロンプト・会話生成プロンプト・NG ワード等は「部外秘」。
--   このテンプレートや README に実データを書かない。
--   実データは D1 と seed/seed.sql（ローカル）にのみ存在させる。
-- ============================================================

-- ------------------------------------------------------------
-- 1. キャラクター（属性ベース）
--    id            … 属性スラッグ（内部参照・meta の speaker_id）
--    display_name  … 既定の属性名。生成時に meta.attributes があればそちらが優先される
--    attribute_hint … 枠ごとに属性名を決めるときのヒント。属性名は「雰囲気＋性別」を
--                     軸にし、職業・行動のラベルへ寄せない（声質と矛盾しない範囲で選ばせる）
--    voicevox_credit_name … クレジット欄専用。作中名としては使わない。
--    persona_prompt … ここに人格・口調を書く（Git 管理外）
-- ------------------------------------------------------------
INSERT OR REPLACE INTO characters
  (id, display_name, gender, age_group, role_hint, attribute_hint,
   voicevox_speaker_id, voicevox_style_id, voicevox_credit_name,
   speed_scale, intonation_scale, volume_scale, persona_prompt, is_active, sort_order)
VALUES
  ('young_man',      '若い男性',           'male',   'twenties',  '相槌・温度感の添加',          '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 1),
  ('office_man',     '会社員の男性',       'male',   'thirties',  '落ち着いた会話の軸',          '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 2),
  ('casual_man',     '軽い口調の男性',     'male',   'twenties',  '軽快さ・ツッコミ役',          '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 3),
  ('calm_woman',     '落ち着いた女性',     'female', 'thirties',  '深夜枠の語り手',              '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 4),
  ('plain_woman',    '素朴な女性',         'female', 'twenties',  '生活感のある話し方',          '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 5),
  ('soft_woman',     '柔らかい声の女性',   'female', 'twenties',  '女性グループの分離役',        '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 6),
  ('elder_man',      '年配の男性',         'male',   'fifties',   '年配の常連・間の取り役',      '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 7),
  ('elegant_woman',  '上品な雰囲気の女性', 'female', 'forties',   '丁寧な聞き役',                '（属性ヒントをここに）', 0, NULL, '（VOICEVOXクレジット名）', 1.00, 0.90, 1.00, '（人格プロンプトをここに）', 1, 8);

-- ------------------------------------------------------------
-- 2. システム設定（すべて秘匿）
--    next-slot-config がこの内容をそのまま Actions へ返す。
--    base_prompt には「トーン・構成・属性・scene_note」のルールを書く（docs/OVERVIEW.md §4.4）。
-- ------------------------------------------------------------
INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES
  ('base_prompt',      '（会話生成のベースプロンプトをここに）', datetime('now')),
  ('style_rules',      '（脱線ブレーキ・脱力感・間の取り方などのルールをここに）', datetime('now')),
  ('ng_words',         '（禁止語・禁止話題を JSON 配列でここに）', datetime('now')),
  ('topic_seeds',      '（話題の種を JSON 配列でここに。旧 seasonal_topics も読める）', datetime('now')),
  ('tts_settings',     '{"format":"mp3","bitrateKbps":64,"channels":1}', datetime('now')),
  -- VOICEVOX の読みの上書き（任意）。TTS に渡す文字だけを置換し、字幕は漢字のまま。
  -- 例: {"珈琲":"コーヒー","焙煎":"バイセン"}（既定辞書は scripts/scenario_quality.py）
  ('tts_readings',     '{}', datetime('now')),
  -- 1人枠の扱い（任意）。'phone'（既定）は電話として出す。'off' で2人以上に固定。
  ('solo_mode',        'phone', datetime('now')),
  -- 環境音。空なら既定の cafe-ambience、'rain-ambience.mp3' で雨音に切り替え（任意）
  ('ambience_key',     '', datetime('now')),
  -- 公開ページの停止スイッチ（'true' で /api/current が maintenance を返す。**生成は止まらない**）
  -- maintenance_until（ISO8601 UTC）を入れるとその時刻を過ぎた時点で自動復旧する。
  -- 未定にするときは maintenance_until を入れない（客の画面に「再開予定は未定です」が出る）
  ('maintenance_mode',    'false', datetime('now')),
  ('maintenance_message', '* 本日は店内の調整のため、隣の席はお休みしています *', datetime('now'));

-- ------------------------------------------------------------
-- 2b. 生成（台本づくり）の停止スイッチ（公開停止とは独立。必要なときだけ）
-- ------------------------------------------------------------
-- generation_paused='true' で台本の自動生成だけ止める（公開・配信はそのまま）。
-- generation_hold_until（ISO8601 UTC）はクォータ枯渇の自動停止の期限で、過ぎれば自動復旧。
-- INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES
--   ('generation_paused',    'true', datetime('now')),
--   ('generation_hold_until', '2026-12-13T08:15:00Z', datetime('now'));

-- ------------------------------------------------------------
-- 3. 案件枠（必要なときだけ。音声は人間が確認した固定 MP3 を R2 に置く）
-- ------------------------------------------------------------
-- INSERT OR REPLACE INTO sponsor_schedules
--   (target_slot, r2_mp3_key, r2_json_key, pr_label, is_active)
-- VALUES
--   ('2026-12-05T15:00', 'sponsors/1.mp3', 'sponsors/1.json', 'PR：〇〇コーヒー 提供', 1);

-- ------------------------------------------------------------
-- 4. 枠プラン（テーマ／台本の差し込み・休止予約。バッチが生成する枠）
--    kind='theme'  … お題だけ渡して自由に喋らせる（推奨）
--    kind='script' … 一字一句守らせたいときだけ（PR 定型文・告知など）
--    kind='rest'   … その枠は配信しない（message がプレイヤーに出る）
--    is_active=0   … 予約キャンセル（通常の自動生成に戻る）
-- ------------------------------------------------------------
-- INSERT OR REPLACE INTO slot_plans
--   (target_slot, kind, theme, brief, script_text, message, pr_label, is_active, note)
-- VALUES
--   ('2026-12-06T21:00', 'theme', '雨の日の珈琲豆', '焙煎の話は軽く触れる程度', NULL, NULL, NULL, 1, '企画回');

