#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/generate.py — 1枠ぶんの台本生成 → 音声化 → R2 / D1 反映

契約（docs/OVERVIEW.md §7.1）:
  1. POST /internal/next-slot-config   設定・キャスト・秘匿プロンプトを取得
     ※ generation_paused='true' / generation_hold_until の期限内（台本の自動生成だけ停止）/
        slot_plans.kind='rest'（枠休止）/
        案件枠はここで終了する（Gemini・VOICEVOX・R2 を一切使わない）
     ※ 公開ページの停止（maintenance_mode）は**生成を止めない**。止めている間も
        台本と音声を用意しておき、解除したらすぐ開けられるようにする
  2. Gemini（または --from-meta）      台本 JSON（meta）を生成
     ※ slot_plans.kind='theme' は base_prompt に「お題」を差し込んで自由に喋らせる
       'script' は台本テキストを一字一句守らせる（source も theme / script で残す）
  3. scripts/validate_meta.py          契約チェック（NG ワード含む）
  4. POST /internal/save-script        D1 slot_scripts + R2 meta/ logs/
  5. VOICEVOX → 検査 → ffmpeg           audio/{slot}.mp3（会話のみ・64kbps モノラル）
     ※ 合成した WAV の実測長で t を引き直し（retime_timeline）、文字数 ÷ 発話秒（cps）と
       発話量（coverage）を測る（audit_speech）。cps が遅ければ speedScale を上げて
       TTS だけやり直す（Gemini は呼ばない＝クォータ 0）。--retake-on-audio を付けた
       ときだけ、実測でも会話量が足りなければ台本を作り直す（Gemini +1 回）。
  6. npx wrangler r2 object put        MP3 をアップロード
  7. POST /internal/complete-slot      broadcast_logs を done に確定

効果音・字幕は meta/{slot}.json を /api/current が配信し、フロントが再生する。
そのため MP3 には「会話」だけを入れる（SE を混ぜると二重再生になる）。

クォータ枯渇時の自動停止（クォータ検証を兼ねる）:
  - Gemini が 429（日次クォータ）を返したら POST /internal/system-config で
    maintenance_mode='true' + maintenance_until + generation_hold_until を書き、
    サイトを「臨時休業」にしつつ生成も解除予定まで止める
    （毎分のレート制限では停止しない。次の枠で自然回復するため）
    ※ 公開の停止と生成の停止は別のキー。解除予定を過ぎれば生成は自動で戻り、
      公開は maintenance_until を過ぎれば /api/current が通常配信へ戻す
  - 停止・生成の記録は Discord Webhook へ送る（DISCORD_WEBHOOK_ALERT /
    DISCORD_WEBHOOK_SCENARIO。未設定なら何もしない）

ログ秘匿ルール: 出してよいのは slot / status / 件数 / sceneNote だけ。
プロンプト・人格・NG ワード・セリフ・案件内容は標準出力にも Discord にも出さない。

使い方（ローカル）:
  python scripts/generate.py --slot 2026-12-05T16:00 --from-meta .tmp/sample.json
  python scripts/generate.py                      # 未生成の一番早い枠（既定で 2 枠先）を Gemini で生成
  python scripts/generate.py --local-r2           # ローカル R2（wrangler --local）へ
  python scripts/generate.py --dry-run            # 台本生成＋保存まで（音声なし）
  python scripts/generate.py --rebuild 2026-12-06T18:00
                                                  # 台本（D1 slot_scripts）から音声だけ復元

季節感:
  `/internal/next-slot-config` が枠の日付から季節（月・行事）を決めて返す。
  プロンプトは `{season}` / `{season_note}` / `{season_event}` を差し替え、
  さらに【季節感】ブロックを足して「窓の外・服装・飲み物・話題」に
  季節をにじませる（docs/SPEC.md §シナリオ）。
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import http.client
import io
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import wave
import zlib
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover - 依存関係の案内は main() で出す
    np = None  # type: ignore[assignment]


REPO_ROOT = Path(__file__).resolve().parent.parent
VALIDATE_SCRIPT = REPO_ROOT / "scripts" / "validate_meta.py"

# 読み辞書・季節語・sceneNote の判定は validate_meta.py と共有する
sys.path.insert(0, str(Path(__file__).resolve().parent))
from scenario_quality import (  # noqa: E402  (REPO_ROOT の定義後に読み込む)
    AMBIENCE_ROLE,
    AMBIENCE_SFX,
    AMBIENCE_SFX_LABELS,
    EVERGREEN_TOPICS,
    EXIT_ANNOUNCE_TERMS,
    EXIT_LINGER_DROP_MAX,
    EXIT_DOOR_CLOSE_SFX,
    EXIT_DOOR_BELL_SFX,
    EXIT_DOOR_FAMILY,
    EXIT_DOOR_TAIL_SEC,
    EXIT_SEQUENCE_SFX,
    TRANSITION_SFX,
    EXIT_LINGER_WINDOW_SEC,
    FAREWELL_CLUSTER_WINDOW_SEC,
    FAREWELL_GREETING_MAX_SAME,
    FAREWELL_LOOP_MAX_SAME,
    FAREWELL_LOOP_WINDOW_SEC,
    FAREWELL_RESUME_MIN_LEN,
    FAREWELL_TERMS,
    LAST_LINE_MIN_TAIL_SEC,
    is_exit_door_close,
    last_line_allowed_ratio,
    MEAL_MIN_GAP_SEC,
    NEAR_DUPLICATE_MIN_CHARS,
    NEAR_DUPLICATE_RATIO,
    NEAR_DUPLICATE_WINDOW_SEC,
    OUTDOOR_SCENE_TERMS,
    OUTSIDE_SCENE_TERMS,
    REPEATED_TOPIC_TERMS,
    SAME_SPEAKER_RUN_BLOCK_LINES,
    SCENE_NOTE_SIMILARITY_MAX,
    SCENE_PROFILES,
    SEASON_PHRASE,
    SEASON_PHRASE_LINES_MAX,
    SEASON_TERMS_PER_HOUR_MAX,
    SFX_CUE_TERMS,
    SHORT_EPISODE_GAP_SEC,
    SHORT_SCENE_ROLE,
    SWITCH_PAUSE_MIN_GAP_SEC,
    TIME_OF_DAY_TOPICS,
    apply_readings,
    align_scene_note_cast,
    align_scene_note_premises,
    autofix_lines,
    autofix_summary,
    bgm_topic_findings,
    brand_name_findings,
    cycle_findings,
    ensure_group_swap_cues,
    exit_departure_findings,
    exit_door_findings,
    exit_linger_findings,
    exit_resume_findings,
    exit_tail_trailing_findings,
    first_appearance_cue_findings,
    forbidden_season_terms,
    farewell_cluster_findings,
    farewell_greeting_findings,
    farewell_loop_findings,
    farewell_resume_findings,
    farewell_tail_term,
    farewell_term,
    fix_ascii_period_text,
    fix_wording_text,
    group_segment_findings,
    group_swap_findings,
    is_ambience_se,
    is_narration_style_text,
    is_pause_text,
    is_short_scene_se,
    last_line_ratio_findings,
    long_gap_findings,
    long_sentence_findings,
    looks_like_question,
    meal_pacing_findings,
    merge_readings,
    missing_sfx_label_findings,
    MONOLOGUE_RUN_LINES,
    MONOLOGUE_RUN_SEC,
    monologue_findings,
    motif_repeat_findings,
    most_similar_scene_note,
    natural_sfx_label,
    near_duplicate_findings,
    normalize_line,
    normalize_scene_profile,
    off_topic_errand_findings,
    off_topic_errand_term,
    orphan_reply_findings,
    pause_silence_sec,
    premises_findings,
    proofread_slot,
    repeated_line_findings,
    repeated_scene_phrases,
    same_speaker_near_duplicate_findings,
    same_speaker_run_findings,
    sanitize_brand_text,
    scene_ambience,
    scene_brew_per_hour,
    scene_coverage_min,
    scene_note_cast_count,
    scene_pace_interval,
    scene_pace_line_sec,
    scene_pace_mean,
    scene_profile as resolve_scene_profile,
    scene_sfx_per_hour,
    scene_thin_floor_ratio,
    season_mismatch_findings,
    season_term_count,
    self_answer_findings,
    sfx_fit_finding,
    sfx_fit_label,
    solo_address_findings,
    speaker_not_in_present_findings,
    starts_with_pause_lead,
    starts_with_reply_opener,
    starts_with_topic_term,
    stray_door_bell_findings,
    strip_scene_annotations,
    switch_pause_findings,
    tail_pause_findings,
    text_anomaly_findings,
    time_of_day_mismatch_findings,
    to_katakana,
    topic_concentration,
    topic_pingpong_findings,
    topic_scatter_findings,
    topic_slot_findings,
    topic_switch_findings,
    tokugaki_findings,
    tone_findings,
    trim_tail_pauses,
)
# 廃止キーの読み替え表（audio-engine.js の SFX_ALIASES）を検証側と同じ関数で読む。
# validate_meta.py は scenario_quality だけを読み込む純粋なモジュール（main は
# `__main__` のときだけ）なので、ここで読み込んでも循環はしない。
from validate_meta import load_sfx_aliases, load_sound_keys  # noqa: E402

# v4 プロンプトの差し込み口（{calendar_context} / {daylight_hint} / {weather_hint} /
# {topic_card} / {avoid_terms}）。日付・明るさ・天気の誤認と話題の使い回しを、
# 生成前の事実で防ぐ。どれも標準ライブラリだけで動く純粋関数（ネットワーク・D1 不要）。
from pick_topic import (  # noqa: E402  (scripts/ を sys.path に足した後に読み込む)
    append_history,
    avoid_terms_text,
    groups_for_duration,
    parse_history,
    pick_for_slot,
    topic_card,
)
from slot_context import (  # noqa: E402
    calendar_context,
    daylight_hint,
    parse_slot,
    weather_hint,
)


# Cloudflare の Browser Integrity Check（BIC）は既定の UA `Python-urllib/3.x` を
# 403（error code: 1010）で遮断する。遮断されると 403 が返り、以前はそれを
# 「INTERNAL_TOKEN 不一致」と誤って報告していた。必ず識別可能な UA を送る。
USER_AGENT = "kikimimi-pipeline/1.0 (+https://github.com/kikimimicafe-account/kiki-mimi-cafe)"

DEFAULT_SAMPLE_RATE = 24000
CHUNK_SECONDS = 30
TARGET_PEAK = 0.95
MAX_TEXT_LEN = 400
# `lines[].cue`（読み上げない字幕用の調子・動き。例「小声で」「窓の外を見る」）。
# プロンプトは 10 文字以内を指示しているが、切るのは 12 文字までにして
# 「窓の外を見ながら」程度は残す（読み上げには使わない）。
MAX_CUE_LEN = 12
# `sceneNote` の上限。validate_meta.py の SCENE_NOTE_LIMITS（10〜80 文字）と同じ。
# 以前は 120 文字で切っていたため、81〜120 文字の sceneNote が検証で ERROR
# （「sceneNote の長さが…」）になり validate_failed で枠ごと落ちていた（2026-12-17）。
SCENE_NOTE_MAX_CHARS = 80
META_MAX_BYTES = 512 * 1024
# 実測した発話長で t を引き直すときの、行間の最小無音（息継ぎ）と効果音の余白
RETIME_MIN_GAP_SEC = 0.35
RETIME_SE_CLEARANCE_SEC = 0.45
# 効果音どうしの最小間隔（音の頭から次の音の頭まで）。効果音には発話長のような
# 実測が無く、続けて置かれると「ほぼ同時に鳴った」ように聞こえる（2026-12 の不具合）。
# セリフの息継ぎ（RETIME_MIN_GAP_SEC）より少し広く取る。functions/_lib/events.ts の
# SFX_MIN_GAP_SEC と同じ値（check_timeline.py が一致を検証する）。
RETIME_SE_MIN_GAP_SEC = 0.8
RETIME_EPS_SEC = 0.05
# 最後のセリフが枠のこの割合より前なら「冒頭に固まっている」とみなして再配置する
MIN_COVERAGE_RATIO = 0.55
# --- しゃべる速さ・会話量の検査 -------------------------------------
# 実測（本番 2 枠 / 183 行を MP3 から逆算。speedScale 0.96〜1.03）で中央値 6.2〜6.6 文字/秒。
# 句読点・記号を除いた文字数で測るので、文の長さより「声の速さ」が素直に出る。
# ※ 初期値は 26 文字 1 行の実測（5.2）から決めたが、長い行のポーズを無音として
#   差し引いていたため低めに出ていた（2026-12-07 に測り直して 6.4 へ校正）。
SPEECH_RATE_EST_CPS = 6.4  # 台本段階の推定（speedScale≒1.0 の実測中央値）
SPEECH_RATE_MIN_CPS = 5.2  # これを下回ると「やや遅い」と感じる（実測 p10 が 5.4〜5.6）
SPEECH_RATE_TARGET_CPS = 6.0  # 自動調整で狙う速さ（聞き取りやすさ優先）
SPEECH_RATE_MIN_SAMPLES = 5  # 行がこれ未満だと速さの判定をしない（誤差が大きい）
# 2026-12-07 の試聴で「気持ち速い」との指摘。1.25 倍まで上げると早口に聞こえるため、
# 1 回の調整は 1.10 倍まで・絶対上限は 1.20 に抑える（遅い枠は行数側で補う）。
SPEED_SCALE_MAX = 1.20  # 自動調整の上限（それ以上は早口に聞こえる）
SPEED_STEP_MAX = 1.10  # 1 回の調整で上げる倍率の上限
# 発話量が枠に対して少なすぎる（無音だらけ）判定。30 分枠で 2.5 分未満が目安
COVERAGE_MIN_RATIO = 0.08
# --- 会話の「間」の設計 ---------------------------------------------------
# 実測（2026-12-07T06:00）: 行間の中央値は 7 秒なのに、1 時間に 9 個の
# 「150 秒超の無音（最長 277 秒）」があった。「11 行喋って 4〜5 分黙る」山を
# 10 個作っていたためで、体感は「会話が途切れる」。行数ではなく
# 「平均して何秒に 1 行か」で密度を決め、間の上限を切って連続させる。
#
# 2026-12 のプロンプト改訂（`seed/update_base_prompt.sql`）で、セリフ同士の
# 間隔は 12〜20 秒（30 分枠で 90〜150 行）と決めた。2026-12-06〜07 の試聴では
# 3 秒の間（600〜679 行）まで詰めていたが、密になりすぎて「隣の席の静かな会話」
# より「ずっと喋っている台本」に聞こえたため、プロンプト側の指定へ戻した。
# 2026-12-10: 行数を増やしたい（30 分枠で 90〜150 行）との要望を受け、間隔を
# 12〜20 秒へ詰めた。1 行の長さと役割ごとの間の比率は変えず、秒数だけ 0.75 倍。
# 2026-12-12: 「まだ行数が少ない」との要望を受け、もう一段詰めた。
# 2026-12-13: 行数を名指しするとモデルが**行数を合わせるために話題を撒く**ことが
# 実測で分かった（20261212-214546: 話題の島 92%・戻り 82 回）。プロンプトで名指し
# する数字は `pacing_target()`（1 行 5.5〜8.5 秒・30 分枠 200〜240 行）へ戻し、
# `density_target()`（4〜8 秒・310〜340 行）は**検査と並べ直しの詰め先**だけに使う。
LINE_CHARS_MIN = 15
LINE_CHARS_MAX = 30
LINE_CHARS_TYPICAL = (LINE_CHARS_MIN + LINE_CHARS_MAX) // 2  # 22 文字（間の見積もりの基準）
# 目標にする「1 行あたりの秒数」（発話＋無言の平均）。1800 秒 ÷ 7.5 = 240 行
# （`pacing_target()` の上限側。5.5 秒＝327 行は詰まりすぎで、行数を合わせる
# ために話題を撒く原因になった）。
LINE_GAP_TARGET_SEC = 7.5
# 生成された t は「だいたいこの辺」で、実際には短い間隔も混ざる。
# 枠に収まらない（行が多すぎる）ときだけ、並べ直しでここまで詰める。
LINE_GAP_MIN_SEC = 1.8
# --- 間の「配り方」（2026-12 の試聴レビュー） -------------------------------
# 実測（meta_live / meta-13 / meta_0800 の 568〜656 行）は、間の中央値が
# 3.1〜4.1 秒で**標準偏差 0.05〜0.21 秒**。量は「ゆっくりめ」として適正だが、
# ほぼ全部が同じ秒数で、機械的なリズムに聞こえる。平均（LINE_GAP_TARGET_SEC）は
# 変えずに、役割で配る（相槌は詰める・考え込みは伸ばす）ことで呼吸を作る。
# 値は「発話が終わってから次の発話が始まるまで」の秒数（無音の長さ）。
# 2026-12 のプロンプト改訂で間隔が 15〜25 秒になったため、役割の比率は
# そのままに秒数だけを約 5 倍へ広げた（相槌は短く・考え込みは長く）。
# 2026-12-12 に 4〜10 秒（平均 6 秒）へ詰めたので、さらに約 0.25 倍にした
# （1 行 15〜30 文字＝発話 2〜5 秒 ＋ 無言 平均 3 秒）。2026-12-13 に
# 30 分 310〜340 行（平均 5.3〜5.8 秒/行）へ詰めたので、考え込み・電話・話題転換を
# 中心にさらに約 0.85 倍した（無言の平均 2.0 秒・行間 5.5 秒）。
# 役割ごとの差は残し、全体として「2〜10 秒の範囲でテンポよくばらつく」に収める。
GAP_SEC_BACKCHANNEL = (0.8, 1.6)  # 「うん」「たしかに」などの短い返し
GAP_SEC_NORMAL = (1.8, 3.8)  # 普通の受け答え
GAP_SEC_THINKING = (4.0, 6.5)  # 考え込んでから／言い直し・ブレス
# 話題の切り替えの前は「間」を空ける（README の運用＝`t` を 6〜10 秒あける）。
# 2026-12-13 の smoke-34 は t=248 の切り替えが 5.9 秒で
# `[WARN] switch_pause=1`（検査は `scenario_quality.SWITCH_PAUSE_MIN_GAP_SEC` = 6 秒
# 未満だけを警告する）。下限を 6 秒に上げ、予算が足りない枠でも
# `lay_out_timeline()` の `_beat_topic_switch_gaps()` が 6 秒を割らないようにする。
GAP_SEC_TOPIC_SWITCH = (6.0, 8.0)  # 「そういえば」など話題の切り替え
GAP_SEC_SAME_SPEAKER = 1.4  # 同じ人の続き（独り言は詰める）
GAP_SEC_PHONE = (4.0, 6.0)  # 電話の相手が話している想定（相手の声は無い）
GAP_SEC_PAUSE_EDGE = (1.4, 2.2)  # 「……」だけの行の前後（無音を二重に積まない）
GAP_JITTER_SEC = 0.4  # 役割が同じでも毎回同じ秒数にしない（±0.4 秒）
GAP_SEC_MAX = 30.0  # これ以上の間は「放送が止まった」に聞こえる
GAP_BACKCHANNEL_CHARS_MAX = 12  # これより長い行は相槌とみなさない
# 間のばらつきがこれ未満なら「一定すぎる」と警告する（実測 0.05〜0.21 が該当）
GAP_STDEV_WARN_SEC = 0.25
GAP_SAMPLES_MIN = 20  # これ未満の行数では分布を判定しない
BACKCHANNEL_PREFIXES = (
    "うん",
    "そう",
    "たしかに",
    "ほんと",
    "へえ",
    "へぇ",
    "ああ",
    "ええ",
    "はい",
    "いや",
    "なるほど",
    "ふふ",
    "あはは",
    "おお",
    "うふふ",
)
THINKING_PREFIXES = (
    "えっと",
    "えーと",
    "ええと",
    "うーん",
    "ううん",
    "うーんと",
    "あの",
    "その",
    "なんていうか",
    "どうしよう",
    "たぶん",
    "ちょっと待って",
    "考えて",
)
TOPIC_SWITCH_PREFIXES = (
    "そういえば",
    "そう言えば",
    "そういや",
    "そうそう、",
    "あのね",
    "ねえ、",
    "それより",
    "ところで",
    "話は変わる",
    "話は変わり",
    "ちなみに",
    "それはそうと",
)
# 行の間隔（1 行の頭から次の行の頭まで）。2026-12-13 のプロンプト改訂に
# 合わせ、**5.5〜8.5 秒（平均 7.5 秒）**を指示する（1 行 15〜30 文字＝発話 2〜5 秒 ＋
# 無言 2〜6 秒で、30 分枠 200〜240 行）。詰めすぎるとモデルが行数を合わせるために
# 話題を撒くため、プロンプトの指示は「自然なペース」側へ戻した（`pacing_target()`）。
# 下の 2 つは並べ直し（`lay_out_timeline()`）の詰め先で、検査の目安は `density_target()`。
LINE_INTERVAL_MAX_SEC = 5.81  # これより疎だと行数が足りない（30 分枠で 310 行が下限）
LINE_INTERVAL_MIN_SEC = 5.29  # これより密だと速舌に聞こえる（30 分枠で 340 行が上限）
# プロンプト（v5 以降）と API の `metaContract.notes` が指示する「生成の狙い」。
# 上の 2 つは「1 行あたりの平均」の許容幅（density_target の下限・上限）で、
# こちらは 1 行ずつの間隔のばらつき幅（5.5〜8.5 秒）を持つ。**無言ではなく
# 発話開始から次の発話開始まで**の秒数（1 行の発話 2〜5 秒を含む）。
PROMPT_INTERVAL_MIN_SEC = 5.5
PROMPT_INTERVAL_MAX_SEC = 8.5
PROMPT_INTERVAL_HARD_MAX_SEC = 10.0
# --- 自然なペース（2026-12-13 の聞き直しで追加） ---------------------------
# 「30 分 310〜340 行」のクォータを満たすために、モデルが短い相槌と話題の種を
# 撒いて**話題の島**を作っていた（実測 20261212-214546: 島 92%・戻り 82 回）。
# 行数は間隔の結果として決まるものとし、プロンプトの指示と追記の判断だけを
# 「1 行 5.5〜8.5 秒（平均 7.5 秒）」に合わせる。`density_target()` は検査・ログ用の
# 従来の目安として残す（下回っても警告だけ）。追記は `pacing_target()` を
# 下回ったときだけ走らせる（追記自体が島を作るため、回数と量を絞る）。
PACE_INTERVAL_MIN_SEC = 5.5  # これより詰めない（速舌）
PACE_INTERVAL_MAX_SEC = 8.5  # これより広げない（無言が長い）


def _fmt_sec(value: float) -> str:
    """プロンプトに出す秒数（5.5 はそのまま、10.0 は 10 にする）。"""
    number = float(value)
    if number.is_integer():
        return str(int(number))
    return f"{number:g}"


def _silence_range(pace_min: float, pace_max: float) -> tuple[int, int]:
    """行間の目安から、発話 2〜5 秒を引いた無言の範囲（整数）を出す。"""
    low = max(2, int(round(float(pace_min) - 3)))
    high = max(low + 1, int(round(float(pace_max) - 2)))
    return low, high
PACE_LINE_SEC_MAX = 7.5  # 目安の上限側（30 分で 240 行）
PACE_LINE_SEC_MIN = 9.0  # 目安の下限側（30 分で 200 行）
# これ以上空く行間には効果音を 1 つ置かせる（無言を音で埋める）。
PROMPT_SFX_GAP_SEC = 6.0
# 範囲（本編・ショート）ごとの行数を頼むときの上乗せ。実測 2026-12-13
# （gemini-3.1-flash-lite・30 分枠）は「126 行以上」と頼んで 108〜109 行、
# 間隔の中央値 8.35 秒（指示 5.8 秒）だった。下限をそのまま渡すと 2 割ほど
# 足りないので、範囲の指示だけ 1.2 倍で頼む（枠全体の目安は変えない）。
CHUNK_QUOTA_SCALE = 1.2
# それでも足りないときの「追記」（`top_up_script()`）。全体を作り直すと流れが
# 変わってしまうので、無言の長い区間を名指しして**追加の行だけ**を書かせる。
# 1 回の追記で頼む行数の上限と、追記の回数（Gemini の呼び出しを 2 回まで）。
TOP_UP_ROUNDS = 6
TOP_UP_LINES_MAX = 100
# 追記も「頼んだ分の 6〜7 割」しか返らないが、不足の 2 倍を頼むと目標を
# 超えて尺を水増しする（実測 155 行から 99 + 80 行を追記し 235 行）。
# 不足ぶんだけを頼み、届かなければ次の周で残りを頼む（上限 `TOP_UP_LINES_MAX`）。
# 追記の目標に足す余裕（行）。追記の**あと**に走る整形（`reapply_line_repairs()`）が
# 別れの挨拶などを落とすため、`pace_min` ちょうどを狙うと「追記で 207 行 → 整形で
# 197 行」となり、目標を割ったまま全体の作り直しへ進む（実測 2026-12-13 の smoke-37:
# 作り直しで 197 → 102 行になり、8 回ぶんの呼び出しが丸ごと無駄になった）。
TOP_UP_MARGIN_LINES = 12
# 追記 → 整形をやり直す周回の上限（1 周目で足りなければ、整形で減ったぶんを戻す）。
TOP_UP_PASSES = 2
# 全体の作り直しより追記を優先するための「確保枠」（呼び出し回数）。作り直しは範囲の
# 数だけ呼び出しを使うので、追記 4 回ぶん（実測 +15〜25 行/回＝+60〜100 行）を
# 残せないときは作り直さない（`quality_rebuild_affordable()`）。
TOP_UP_RESERVE_CALLS = 4
# 追記の指示に添える「区間の前後の台詞」の文字数（`top_up_prompt()`）。
# 話者だけでなく台詞の頭も渡さないと、追記が**別の話題**の行を書いてしまう
# （実測 2026-12-13 の 30 分デバッグは、21 分続いた「静寂」の話の区間へ
# 「ケーキ・満腹」の行が入り、同じ区間の中で 2 つの話題が交互になった）。
# 2026-12-15 の 30 分デバッグ（198 行中 159 行が追記）は、20 文字・直前 4 行
# だけでは口調と話題の手がかりが足りず、office_man が途中でタメ口から敬語へ
# 揺れ、夜道・読書会・片付けの別スレッドが混ざった。48 文字・直前 6 行へ広げる。
TOP_UP_CONTEXT_CHARS = 48
TOP_UP_CONTEXT_LINES = 6
# 口調の見本として渡す、話者ごとの直近の台詞の行数（`top_up_prompt()`）。
# 追記の行だけ不自然に敬語・タメ口が切り替わるのを抑える。
TOP_UP_STYLE_LINES = 2
# 追記の行として受け入れない「店外・移動」の語（`merge_top_up()`）。
# base_prompt は店内のみを舞台にするが、追記は既存の流れから切り離されて
# 生成されるため、夜道・帰り道・駅前の情景を持ち込みやすい（実測 2026-12-15 の
# デバッグは追記から「夜道」「街の灯り」「読書会」が入り、元の会話と交互になった）。
TOP_UP_OUTDOOR_TERMS = (
    "夜道",
    "帰り道",
    "帰路",
    "歩きながら",
    "歩き出",
    "歩いてきた",
    "歩いてい",
    "外へ出",
    "外に出",
    "店を出",
    "路上",
)
# 追記の行として受け入れない「締め・別れ」の言い回し（`merge_top_up()`）。
# `farewell_term()` の語彙だけでは「では、明日の朝にまた」「今日はお付き合い
# くださり感謝します」のような偽の別れを拾えなかった（実測 2026-12-15 の t=823.5 /
# 1504.3 はどちらも追記の行で、枠の途中に別れの挨拶が現れた）。
TOP_UP_CLOSING_TERMS = (
    "お付き合いくださ",
    "お付き合いありがとう",
    "今日はこのあたり",
    "今日はこの辺で",
    "今日はありがとうございました",
)
TOP_UP_CLOSING_RE = re.compile(
    r"(?:では|じゃあ|それでは|それじゃあ)[、,]?\s*(?:また|明日|次の|これで|失礼)"
)
# 追記の行の敬語/タメ口を見分ける目安（`top_up_tone_mismatch()`）。
# 話者ごとの既存の台詞から優勢な口調を決め、追記だけが反対の口調へ
# 切り替わらないようにする（実測 2026-12-15: office_man はタメ口の本体へ
# 追記だけ敬語が 88% 入り、別の枠では敬語の本体へ追記だけタメ口が 83% 入った）。
TOP_UP_POLITE_RE = re.compile(
    r"(?:です|ます|ました|ません|ましょう|でしょう|でしょうか|ですか|ますか|ですね|ますね|ですよ|ますよ|ございます|いたします|ください|くださる|おります|参ります|いらっしゃいます)"
)
TOP_UP_CASUAL_RE = re.compile(
    r"(?:だよ|だね|だな|だろ|だぜ|だぞ|かい|かな|かも|じゃん|んだ|なんだ|ないか|よね|よな|だろう|してみる|してみよう|してみない|しよう|しようか|おこう|いこう|くるよ|あるよ|いいよ|大丈夫|そうだ|なのだ|のことだ|ってわけ|ものだ|はずだ|べきだ|んだよ|んだね|んだな|てる|てた|てるよ|てるね)"
)
# 口調の判定に必要な、話者ごとの既存行の最低数と優勢判定のしきい値。
TOP_UP_STYLE_MIN_LINES = 3
TOP_UP_STYLE_POLITE_RATIO = 0.6
TOP_UP_STYLE_CASUAL_RATIO = 0.4
# 追記で増やしてよい行数の上限（目標行数に対する割合）。追記は既存の会話の
# 「隙間」を埋める仕組みで、元の生成が薄い枠を追記だけで埋めると、追記が
# 別の話題を並べて混線する（実測 2026-12-15 は 198 行中 159 行＝約 80% が追記）。
# 2026-12-15 の再計測では本体が 89〜131 行しか返らず、25% 上限だと整形後の
# 下限（30 分で 155 行）に届かなかったため、上限を半分までに広げる。
# それでも元の 80% より低く、本体が目安の半分未満なら追記せず作り直す
# （`thin_raw_needs_rebuild()`）＋口調・店外・締めのフィルタで混線を抑える。
# ただし作り直しの機会が無い最後の試行（または枠の残りが少ないとき）は、
# 半分の上限のままでは整形後の下限に届かず `quality_blocked`＝「無音の枠」に
# なる（実測 2026-12-15 の 30 分デバッグ: 本体 68 行 + 追記上限 106 行 →
# 整形 26 行減で 148 行。下限 155 行に 7 行届かず公開できなかった）。
# そのときは `top_up_max_add()` が上限を目標まで広げる（追記の割合は上がるが、
# 薄い台本を出さないほうを優先する）。
TOP_UP_MAX_SHARE = 0.5
# 生成本体が目安（`pace_min`）のこの割合を下回ったら、追記で埋めずに作り直す
# （`resolve_meta()`）。50% 未満＝追記が本体の 2 倍以上になる状態で、追記の
# 話題が本体を薄めて混線する（実測 2026-12-15: 本体 39 行へ追記 159 行）。
TOP_UP_MIN_RAW_RATIO = 0.5
# 追記の行を書いてよい話者の範囲（秒）。区間の前後に居ない人物の行は
# `merge_top_up()` が捨てる（合図の音が無いまま組が入れ替わると、聞き手には
# 「誰が座っているのか」が分からない。実測 2026-12-13 の 30 分デバッグは
# 1269 秒で plain_woman / office_man の組が音も無しに現れた）。
TOP_UP_SPEAKER_WINDOW_SEC = 120.0
# 追記の窓（`sparse_gaps()`）は、間の行が少ない隣どうしを 1 つにまとめる。
# 15 秒の隙間を 8 か所そのまま渡すと、区間ごとに 1〜2 行ずつ**別々の話題**が入り、
# 「1〜2 行おきに話題が入れ替わる」並びになる（実測 2026-12-14 の 06:30 は電車の
# 遅延とパン屋の話が 1 行おきに交互になった）。まとめた区間を 1 本の会話として
# 書かせる（Gemini のレビュー「生成ブロックを短く区切る・1 ブロック 1 話題」）。
TOP_UP_WINDOW_MERGE_LINES = 2
# 追記で同じ話者を続けてよい行数。超えた行は捨てる（`merge_top_up()`）。
# 基本は 1 行ごとに話者を交代する（同じ役の連続は `merge_same_speaker_turns()`
# でもまとめるが、追記の時点で連続を作らない）。1 人枠（電話・独り言）は判定しない。
TOP_UP_RUN_MAX_LINES = 1
# --- 完全キュー型（時間指定なし） ---------------------------------------------
# 時間で区切る生成は、モデルが範囲の境目で締めたり残り時間へ向けて行を詰めたり
# して「会話のやり直し」「無言の谷」を作りやすい。完全キュー型は秒数・タイムコード・
# 1 分あたりの行数を使わず、行数の下限（緩め）と会話の作り方だけで
# 1 回に書き切らせる（`queue_mode_hint()` / `resolve_meta()`）。
# `t` は書かせず、並び順から `queue_layout_duration()` で尺を決めて
# `assign_queue_times()` が仮の時刻を置く（最終的な時刻は `lay_out_timeline()`）。
#
# 本番（`/internal/next-slot-config` が `durationMode: "scenario"` を返す）でも
# 同じ経路を使う。違いは下限行数の出どころ（サーバの `minLines`）と尺の上限
# （`maxDurationSec`。既定 MAX_SCENARIO_DURATION_SEC＝3 時間）だけ。本番の
# 尺は 30 分に固定せず、生成された台本の量と TTS の実測で決まる。
# 1 回の生成は約 100 行（11〜12 分）の「短いブロック」として書き、配信の尺は
# ブロックを繋いで足していく（尺加算。`broadcast_playhead` が各回の実尺を積む）。
# デバッグ（dryRun）と古いサーバは `durationMode: "fixed"` のまま従来どおり。
QUEUE_DEFAULT_LINES = 100  # 1 ブロックの行目標（デバッグ・minLines 未指定の既定）
# 本番の完全キュー型で尺を止める安全上限（秒）。サーバの `maxDurationSec` が無いとき。
# `functions/_lib/playhead.ts` の MAX_SCENARIO_DURATION_SEC と同じ値に保つ。
MAX_SCENARIO_DURATION_SEC = 3 * 60 * 60
# 完全キュー型のプロンプトで「小話 1 ブロック」の目安にする行数。
# 100 行なら 34 行 × 3 ブロック（200 行なら 40 行 × 5 ブロック）。
# モデルが数往復で締めるのを防ぐ足場にする。
QUEUE_BLOCK_LINES = 40
# 完全キュー型で尺を逆算するときの、1 行あたりの間（発話の終わりから次の頭まで）
QUEUE_GAP_MEAN_SEC = 2.5
# 完全キュー型の自然尺は、`lay_out_timeline()` と同じ式で最初の行の前の余白
# （尺の 0.5%・最大 10 秒）と末尾の余韻（`RAW_END_TAIL_SEC` 1.5 秒）を足す
# （`queue_layout_duration()`）。以前は 24 秒（退店シーケンス 8 秒 + 余韻 12 秒）を
# 末尾に足していたため、そのぶん末尾が無音になっていた（2026-12-22 の指摘で
# 末尾の余韻を 1.5 秒へ縮めた）。
# 範囲の行数が下限を割っても、6 割以上あれば作り直さない（作り直しは効かず、
# 追記のぶんの呼び出しを食う。実測 2026-12-13: 77 行 → 作り直しで 37 行）。
CHUNK_RETRY_RATIO = 0.6
# 「配信はするが、ほぼ無音」の線引き。行数が目安（`density_target` の下限）の
# この割合を下回ったら、通知とログで「薄い」と明示する。
# 2026-12-07 の夜間、117 行・28 行の枠が「生成完了」とだけ通知されて配信された
# （推定 coverage 2〜20%。聞こえ方はほぼ無音）。無音よりは薄い台本を優先する
# 設計（D1 の 11:00 失敗対策）は変えず、気づけるようにだけする。
THIN_SCRIPT_RATIO = 0.5
# 「詰まりすぎ（＝出力トークンの浪費）」の線引き。行数が目安（`density_target` の
# 上限）のこの割合を超えたらログで知らせる。2026-12-09T19:00 の枠は旧 base_prompt の
# まま 616 行（5〜7 秒間隔）で生成され、当時の目標 180〜300 行の 2 倍以上の出力
# トークンを使っていた（配信も「隣の席の会話」より速舌になる）。いまの目安
# 620〜680 行なら範囲内。生成は止めない。
DENSE_SCRIPT_RATIO = 1.25
# --- 完全キュー型の暫定緩和（2026-12-17）------------------------------------
# 完全キュー型は尺を台本から決める（`queue_layout_duration()`）ため、30 分固定
# だった頃の「1 時間あたり」「目安の半分」の検査が 8〜15 分の台本に過剰に効く。
# 実測 2026-12-17: 15:00 / 16:00 / 17:00 / 19:00 の枠は、8〜10 分の台本に別々の
# 別れの挨拶を 2 行（1 人 1 回）並べただけで quality_blocked（1 時間換算の上限が
# 8 分で 1.67 回まで）、18:00 の枠は 65 行の台本が下限 74 行で quality_blocked
# （行が長いほど尺が伸びて `thin_floor()` だけが上がる）になった。
# 較正が済むまで完全キュー型では次の 2 つで落とさない:
#   ・別れの挨拶の合計（1 時間換算）でのブロック（同じ挨拶の連呼は残す）
#   ・「ほぼ無音」の下限（行数 < 目安の半分）でのブロック
# 元に戻すときは環境変数 `QUEUE_RELAXED_GATES=0`（既定は 1＝緩和）。
QUEUE_RELAXED_GATES_ENV = "QUEUE_RELAXED_GATES"


def queue_gates_relaxed() -> bool:
    """完全キュー型の暫定緩和が有効か（`QUEUE_RELAXED_GATES=0` で旧検査へ戻す）。"""
    return env(QUEUE_RELAXED_GATES_ENV, "1").lower() not in {"0", "false", "off", "no"}


# --- プロンプト実験モード（2026-12-18）---------------------------------------
# 「チェック・修復・設定の反映」を止めて、プロンプトだけ（scripts/prompt_raw.txt）で
# 台本の質を狙うモード。**既定は ON**、`SCENARIO_RAW_MODE=0` で従来動作へ即戻せる。
#   - プロンプト: prompt_raw.txt のみ。D1 の base_prompt / 話題の種 / 場面転換の型 /
#     台本テキスト / 直近履歴 / 避ける語 は使わない。使う設定は cast（人数）・
#     時間帯・季節・日付・明るさ・天気・お題（枠プラン・デバッグの --theme）・
#     尺／行数の目安（--minutes / --queue-lines / minLines）。
#   - 生成: 1 回の呼び出しで 1 ブロック（約 100 行）を書かせる（分割・追記・
#     行数作り直し・再試行指示なし）。尺はブロックを繋いで足す。
#   - 整形: `normalize_meta_raw()` の最小整形だけ（修復・整形・校正は回さない）。
#     例外はブロック結合の前処理としての最小トリム（行頭の「……」・記号だけの行・
#     ナレーション調の塊・末尾の締めの一言）と、台本の境界に置く入店ベル・退店シーケンスだけ。
#   - 検査: `validate_meta.py` と `script_quality_blockers()` を回さない
#     （`quality_blocked` / `validate_failed` で止まらない）。例外は保存前の
#     ハードゲート `raw_quality_blockers()` だけで、機械で確実に分かる 3 型
#     （同じ話者 3 行以上・ト書き 2 行以上・末尾の途切れ）に当たったときは
#     1 枠 1 回だけ作り直す（2026-12-24 の 114 枠では 2 枠・約 2%）。
# 配信に必要な機械処理（尺の逆算 `queue_layout_duration()`・時刻割当
# `assign_queue_times()` / `lay_out_timeline()`・TTS の `retime_timeline()`）は残す。
RAW_MODE_ENV = "SCENARIO_RAW_MODE"
RAW_PROMPT_FILE = Path(__file__).resolve().parent / "prompt_raw.txt"


def scenario_raw_mode() -> bool:
    """プロンプト実験モードが有効か（既定 ON・`SCENARIO_RAW_MODE=0` で従来動作）。"""
    return env(RAW_MODE_ENV, "1").lower() not in {"0", "false", "off", "no"}


# 作り直し（`script_quality_blockers()`）に回す「薄い・独白・繰り返し」の線引き。
# `is_meta_dense()` は**生成の成否**を見るが、こちらは 1 回だけ作り直す判断に使う。
# 2026-12-13 の 12 枠: 21:00 は 27 行に対して SFX 26（ほぼ無音）、02:30 は 144 行
# あるのに全部 1 人、23:30 は 1 人で 109 行続いた。行数だけでは拾えないため、
# 効果音の数と独白の長さでも見る。
SE_FLOOD_MIN_COUNT = 20  # これ以上あるうえで台詞と同数以上なら「音で尺を埋めた」
QUALITY_RETRY_REPEAT_COUNT = 6  # 同じ一文がこれ以上なら作り直す（3〜5 回は自然）
QUALITY_RETRY_MONOLOGUE_LINES = 12  # 同じ話者がこれ以上続いたら独白とみなす
# 話題が毎行入れ替わる「散らばり」を作り直しに回す長さ。
# 2026-12-14 に 20 行で入れたが、公開済み 40 本を測ると**通っていた台本でも
# 20 行に届く**（18:30=21 / 19:00=20 / 19:30=14。隣の行が内容語を共有しないのは
# 自然な返事でも普通に起きる）。20 行のままだと 40 本中 17 本が落ち、
# 20:00 枠は 3 回続けて quality_blocked になった（ゲートの較正ミス）。
# 06:30 の実測（パン屋と電車が交互に 47 行）は捕まえたまま、通常の会話を
# 落とさない 40 行にする（40 本中 fail 17 → 2）。
TOPIC_SCATTER_BLOCK_RUN = 40
# 出演が 1 人の枠で sceneNote が「二人」になっていないかを見る語
PAIR_SCENE_TERMS = ("二人", "２人", "2人", "ふたり", "2 人")
# 1 つの会話に同時に居る人数の上限（UI の「隣のテーブル」も 4 名まで）
MAX_PRESENT = 4
# これを超える無言は「詰め直す」うえで警告する（プロンプトも 35〜40 秒以上の間延びを禁じる）
LONG_GAP_WARN_SEC = 30.0
# 枠の終わりがこれより長く無音だと「最後が途切れて聞こえる」
TAIL_SILENCE_WARN_SEC = 60.0
# 長い枠を 1 回の生成で作らせると山になるため、この分数ずつに分けて作る。
CHUNK_MINUTES = 15.0
CHUNK_MAX = 6

# 1 時間 = 「本編（メジャーエピソード）」+「ショートエピソード」で埋める（2026-12）。
# 15 分ずつ等分すると、各範囲の終わりでモデルが会話を締めてしまい
# （「それでは」「お疲れ様」「またね」）、締め → 無言 → 別の会話のやり直し、が
# 1 時間に何度も起きて「同じことの繰り返し（ループ）」に聞こえていた。
#   ① 本編は 1 本の続きとして書かせ、範囲の境目で締めさせない
#   ② 端数の時間は 5 分の「ショートエピソード」で埋める
#   ③ ショートの差し込み位置は枠ごとにランダム（毎回同じ並びにしない）
EPISODE_SHORT_SEC = 300.0  # ショートエピソード 1 本の目安（5 分）
EPISODE_SHORT_MIN_SEC = 240.0
EPISODE_SHORT_MAX_SEC = 360.0
EPISODE_SHORT_SHARE = 0.18  # 枠のうちショートが占める割合（30 分で 4〜6 分 × 1 本ほど）
EPISODE_MAJOR_MAX_SEC = CHUNK_MINUTES * 60.0  # 本編 1 回の上限（15 分）
EPISODE_MIN_DURATION = 1800.0  # これ未満は分割しない（1 回で作る）


def generation_segment_minutes() -> float:
    """本編 1 回の生成で受け持つ長さ（分）。`GENERATION_SEGMENT_MINUTES` で変える。

    枠を細かく分けるほど Gemini の呼び出し回数が増える（＝入力トークンと
    1 日あたりのリクエスト数 = RPD を食う）。無料枠（lite で 500 回/日）に
    余裕を持たせたいときは 30 分へ広げる。60 分枠の本編は 4 回 → 2 回になる。

    既定は 15 分（品質優先）。10 分未満・45 分超は受け付けない
    （短すぎると呼び出しが増え、長すぎると「喋る→数分黙る」の山が戻る）。
    """
    value = to_float(env("GENERATION_SEGMENT_MINUTES"), CHUNK_MINUTES)
    if value < 10.0 or value > 45.0:
        print(
            f"[WARN] GENERATION_SEGMENT_MINUTES={value:g} は範囲外です"
            f"（10〜45 分）。{CHUNK_MINUTES:g} 分で続けます"
        )
        return CHUNK_MINUTES
    return value


GENERATION_SHORTS_DEFAULT = 0  # 既定はショート無し（呼び出し回数と組の入れ替えを減らす）


def generation_short_count(explicit: int | None = None) -> int | None:
    """枠に差し込むショートエピソードの本数（既定 0 本）。

    `--short-episodes`（CLI）が最優先。無ければ `GENERATION_SHORTS`。
    未設定は **0 本**（ショートを挟むと組が入れ替わり、境目の入店音・
    `present` の整合が崩れやすいため）。従来の「尺から自動」に戻すときは
    `GENERATION_SHORTS=auto` を明示する（60 分で 2 本）。

    ショートは 1 本につき Gemini 1 回なので、減らすとそのぶん呼び出しも減る。
    """
    if explicit is not None:
        return max(0, int(explicit))
    raw = env("GENERATION_SHORTS").strip()
    if not raw:
        return GENERATION_SHORTS_DEFAULT
    if raw.lower() in {"auto", "default"}:
        return None
    try:
        return max(0, int(float(raw)))
    except ValueError:
        print(
            f"[WARN] GENERATION_SHORTS={raw!r} は数値でも auto でもありません"
            f"（既定の {GENERATION_SHORTS_DEFAULT} 本で続けます）"
        )
        return GENERATION_SHORTS_DEFAULT


# --- 台本の構成（逆算）と効果音の役割 -------------------------------------
# 退場の合図になる効果音。これを置いたあとに新しい話題を足させない
# （validate_meta.py も同じ定義で「退場の音のあとにセリフがある」を警告する）。
EXIT_SFX = ("chair_pull", "door_open", "door_close", "exit_sequence")
# 実際に「店を出た」と分かる音。chair_pull は席で立つだけのこともあるため、
# 途中の場面転換を検出するときはドアの開閉だけを強い手がかりにする。
# `exit_sequence` は退店の一連の音（椅子・足音・ドア開け・ドア閉めを 1 本に収録）。
DOOR_EXIT_SFX = ("door_open", "door_close", "exit_sequence")
# 退店シーケンス（`exit_sequence` = 椅子 → 足音 → ドア開け → ドア閉めの 1 本。
# public/sounds/exit-sequence.m4a は 8.04 秒）。モデルには出力させず、生成側の
# `repair_exit_sequence()` が枠の末尾へ自動で置く。
EXIT_SEQUENCE_DURATION_SEC = 8.0
# 固定尺（従来）の枠の末尾に空ける最低の余白。シーケンス（8 秒）+ 置く前の間（0.8 秒）
# + 余韻。`lay_out_timeline()` の `tail_sec` を指定しないときの下限。
EXIT_SEQUENCE_TAIL_MIN_SEC = 12.0
# 完全キュー型（`prompt_raw.txt`）の末尾に残す余韻（秒）。最後の台詞の発話が終わって
# から枠の終わりまでの無音。公開プレイヤーは退店シーケンス（`exit_sequence`）を配信
# せず、枠の境目は次の枠の頭の場面転換（ドア開け → ベル → ドア閉め）で示すので、
# 空けるのは「次の枠を取りに行く間 + 場面転換の 3 音（2.8 秒）」に繋がる短い間だけに
# する。以前は末尾が 17〜40 秒（実測 2026-12-22T04:22 の枠は 29.7 秒・59 本の中央値
# 25 秒）空いていて、聞き手には「30 秒の無音」に聞こえていた（同日の指摘）。
RAW_END_TAIL_SEC = 1.5
# モデルへのプロンプトに並べる退場のキー（`exit_sequence` は自動なので含めない）。
EXIT_MANUAL_SFX = ("chair_pull", "door_open", "door_close")
# 退店の直前によく出る言葉（場面転換で店を出させないための検出用）。
# 語の一覧は scripts/scenario_quality.py の FAREWELL_TERMS を共有する（冒頭で import）。
# 入店の合図。客が増えた情報なので、聞き手役が一度反応する。
# `door_bell` はシナリオ転換（ブロック境界）専用なので通常の入店には使わない。
ENTRANCE_SFX = ("door_open",)
# 屋内の効果音。1 人（電話）の枠も**店内の席から話す**ので、これらを使ってよい
# （2026-12-09 のレビューで「店外のシナリオは原則禁止」が確定。以前は電話枠＝屋外
# として屋内の音を禁じていたが、それだと自宅・廊下・歩道の舞台を誘発していた）。
INDOOR_SFX = (
    "cup_put",
    "cup_put_table",
    "pour_water",
    "ice_glass",
    "page_turn",
    "typing",
    "phone_tap",
    "cloth_rustle",
    "cloth_fall",
    "coffee_grinder",
    "espresso_machine",
    "coffee_brew",
    "chair_pull",
    "door_close",
    # 2026-12 追加。これまで「音源が無い」として無音にしていた動作
    # （物を置く・鞄・ファスナー・紙・スプーン）に専用の音を用意した。
    "put_item",
    "bag_open",
    "bag_put",
    "zipper",
    "cup_stir",
    "paper_rustle",
    # 2026-12 追加。ペン（手書き・サイン・ペンを置く）とレジ（会計）。
    "pen_write",
    "pen_click",
    "register_open",
)
# 背景の作業音（マスターがコーヒーを淹れている）。
# ミル → エスプレッソの順に鳴ると「1 杯ぶん」に聞こえるため、合成キー
# `coffee_brew`（audio-engine.js の SFX_SEQUENCES）を 1 つ置けば足りる。
# 客の動作音と違い、**誰も反応させない**（反応させると「唐突な効果音」になる）。
BACKGROUND_SFX = ("coffee_brew",)
# 背景の淹れる音を置く目安（1 時間あたり）。少なすぎると店内が無音に、
# 多すぎると蒸気音が耳につく。generate.py は回数を指示し、
# validate_meta.py は 0 回を警告する。
BREW_PER_HOUR = (3, 6)
# 行が足りない枠の「隙間」を、店内の気配（状態を変えない音）で埋める設定。
# 行数が足りない枠は lay_out_timeline() でも間を詰めきれず、20〜90 秒の無言が残る。
# 20 秒未満はエピソードの切れ目の呼吸として残し、それ以上だけ埋める。
AMBIENCE_GAP_MIN_SEC = 20.0  # これ未満の無言はそのまま（呼吸）
AMBIENCE_GAP_STEP_SEC = 18.0  # 置く間隔（10〜20 秒の範囲。耳で確認して調整する）
AMBIENCE_GAP_EDGE_SEC = 5.0  # 前の行の終わり／次の行の頭から離す余白
AMBIENCE_GAP_MAX_PER_GAP = 6  # 1 つの隙間に置く上限（鳴らしすぎない）
AMBIENCE_GAP_MAX_PER_SLOT = 12  # 1 枠の上限（効果音が耳につかないように）
# 2 分以上残った隙間は環境音では持たない（ショートエピソードを入れる）。
# 定数は scenario_quality.SHORT_EPISODE_GAP_SEC を共有する（validate_meta も見る）。
#
# 隙間のショートエピソード（`fill_short_episodes`）。生成し終わった台本を測って、
# 2 分以上あいた所にだけ「入店→会話→退店」の 1 話を足す。話者は既存 cast から
# 2 人（新しい VOICEVOX 話者は増やさない）。20〜120 秒は環境音で足りるので触らない。
SHORT_FILL_EDGE_SEC = 4.0  # 前後の台詞から離す余白（入店の音ぶん）
SHORT_FILL_MAX_PER_SLOT = 3  # 1 枠で差し込む本数（Gemini の呼び出しを抑える）
SHORT_FILL_MIN_LINES = 8  # 返ってきた行がこれ未満なら採用しない（薄い小話を入れない）
SHORT_FILL_RUN_MAX = 8  # 同じ話者が続いてよい行数（超えたら小話ごと捨てる）
SHORT_FILL_MAX_LINES = 40  # 多すぎる行は末尾から落とす（窓に収める）
SHORT_FILL_SPAN_MAX_SEC = 360.0  # 1 話で埋める上限（それ以上は残りを次の隙間として扱う）
SHORT_FILL_GAP_MAX_SEC = 12.0  # 小話の内部の間の上限（これを超えると間延びする）
SHORT_FILL_TAIL_SEC = 5.0  # 末尾に退店の効果音ぶんを空ける
# 小話の中で、モデルが返した se を残す条件（鳴った直後に誰かのセリフがある）。
# `validate_meta.py` の SE_REACTION_SEC（8 秒）と同じ見方で、孤立した音を残さない。
SHORT_FILL_SE_REACTION_SEC = 8.0
# 退店の音。小話の出入りは通常の入店・退店として door_open / door_close で表す
# （door_bell / exit_sequence は配信ブロックの境界専用で、小話の中では使わない）。
SHORT_FILL_TAIL_SFX = (("chair_pull", 3.6), ("footsteps", 2.4), ("door_close", 1.0))
SHORT_FILL_SFX_LABELS = {
    "chair_pull": "椅子を引く音",
    "footsteps": "足音",
    "door_close": "ドアが閉まる音",
}
# 客の動作として置く効果音（場面に合えば 1 枠で 1 回は使いたい音）。
# 実測では cup_put / chair_pull / cup_clink に偏り、typing / ice_glass /
# phone_vibrate がほぼ 0 回だった（「一部の効果音が鳴っていない」の一因）。
ACTION_SFX = (
    "cup_put",
    "cup_put_table",
    "pour_water",
    "page_turn",
    "typing",
    "phone_tap",
    "phone_vibrate",
    "ice_glass",
    "cloth_rustle",
    "cloth_fall",
    "footsteps",
    # 2026-12 追加（客の手元の動作）
    "put_item",
    "bag_open",
    "bag_put",
    "zipper",
    "cup_stir",
    "paper_rustle",
    "pen_write",
    "pen_click",
)
# 1 人枠を「電話（屋外）」とみなすかの手がかり。cast が 1 人なら相手
# （電話の相手・マスター）は cast に居ない＝台詞を書けないため、原則は電話。
# 役割やお題にこの語があれば「店内の独り言」として扱う（屋内 SE を許可）。
PHONE_INDOOR_HINTS = ("常連", "マスター", "店内", "独り言", "ひとりごと")
# 使い回しが目立つ話題（実際の出力で繰り返されたもの）。1 枠での行数に上限を置く。
# 語の一覧は scripts/scenario_quality.py と共有する（validate_meta.py も同じ語を見る）。
REPEATED_TOPIC_MAX_LINES = 2
# --rebuild（台本からの音声復元）で使う書き出し設定（通常生成の既定と同じ）
REBUILD_BITRATE_KBPS = 64
REBUILD_CHANNELS = 1
# シナリオのキー（`--slot` / `--rebuild` の入力検証）。配信は 30 分の枠で区切らない
# （完全キュー型）。slot は「予想される配信開始時刻」を分単位で表す
# `YYYY-MM-DDTHH:MM`（分は 00〜59 のどれでもよい）。
SLOT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$")
# 尺（秒）の既定値。尺は台本の行数と TTS の実測で決まり、固定の枠長は持たない。
# 設定・meta に尺が記録されていない古いデータの計算にだけ使う目安
# （下限行数 200 行 × 平均行間 7.5 秒）。
DEFAULT_SCENARIO_SPAN_SEC = 1500.0


# =========================================================
# 例外
# =========================================================


class GenerateError(Exception):
    """失敗理由を短いコードで表す（complete-slot の errorCode に使う）。"""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


class ApiError(GenerateError):
    def __init__(self, status: int, body: str = "") -> None:
        super().__init__(f"http_{status}", body[:200])
        self.status = status


# =========================================================
# 設定（.env → 環境変数。環境変数が優先）
# =========================================================


def load_dotenv(path: Path) -> None:
    """プロセス環境変数が優先。`KEY=VALUE` と `export KEY=VALUE` を読む。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :]
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def scene_profile_for(config: dict) -> str:
    """枠の `normal` / `quiet` を決める（`SCENE_PROFILE` > timeOfDay > 枠の時刻）。

    `SCENE_PROFILE=normal|quiet` を明示すると全枠で固定できる（A/B 用）。
    未設定・`auto` は API の `timeOfDay`（21:00〜04:59 が night）と枠の時刻から
    決める。`config["sceneProfile"]` は API 側で明示されたときの受け口。
    """
    return resolve_scene_profile(
        slot=str(config.get("slot") or ""),
        time_of_day=str(config.get("timeOfDay") or ""),
        explicit=env("SCENE_PROFILE") or str(config.get("sceneProfile") or ""),
    )


def require_env(name: str) -> str:
    value = env(name)
    if not value:
        raise GenerateError("missing_env", f"{name} が未設定です")
    return value


def normalize_site_url(value: str) -> str:
    """接続先 URL を整える（スキーム省略は https とみなし、末尾スラッシュは落とす）。

    `.env` や OS の環境変数に `example.pages.dev` のようにスキーム無しで入っていても
    `urllib` が `unknown url type` で落ちないようにする。
    """
    text = str(value or "").strip()
    if not text:
        return ""
    if "://" not in text:
        text = "https://" + text.lstrip("/")
    return text.rstrip("/")


# =========================================================
# HTTP
# =========================================================


# 応答そのものが返らなかったことを表す擬似ステータス（HTTP の番号ではない）。
# `ApiError` に寄せることで、再試行・代替モデル・失敗通知の同じ道に乗せる。
HTTP_STATUS_NETWORK = 598  # 接続断・リセット・不完全な応答（http.client.HTTPException 等）
HTTP_STATUS_TIMEOUT = 599  # 読み取りタイムアウト（応答が返らない）


def http_request(
    url: str,
    *,
    method: str = "GET",
    payload: object | None = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 120.0,
) -> bytes:
    data = raw_body
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=data, method=method)
    # 既定 UA は Cloudflare に 403 で弾かれるため必ず上書きする（headers で更に上書き可）
    request.add_header("user-agent", USER_AGENT)
    if data is not None:
        request.add_header("content-type", "application/json; charset=utf-8")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read()
    except urllib.error.HTTPError as err:
        body = b""
        try:
            body = err.read()
        except Exception:  # pragma: no cover - 読み取り失敗は無視
            pass
        raise ApiError(err.code, body.decode("utf-8", "replace")) from None
    except urllib.error.URLError as err:
        if isinstance(err.reason, TimeoutError):
            # 接続段階のタイムアウトは理由に TimeoutError が入る（同じ 599 に寄せる）
            raise ApiError(HTTP_STATUS_TIMEOUT, f"接続が {timeout:.0f} 秒でタイムアウトしました") from None
        raise GenerateError("network_error", str(err.reason)) from None
    except TimeoutError:
        # 読み取り中のタイムアウトは urllib が包まずに TimeoutError を投げる。
        # 2026-12-08T10:00 はこれが GenerateError でないため `main()` の except を
        # すり抜け、complete-slot（failed）も通知も出ないまま run が落ちた。
        raise ApiError(HTTP_STATUS_TIMEOUT, f"応答が {timeout:.0f} 秒返りませんでした") from None
    except (ConnectionError, http.client.HTTPException) as err:
        raise ApiError(HTTP_STATUS_NETWORK, f"{type(err).__name__}: {err}") from None


def http_json(url: str, **kwargs: object) -> dict:
    raw = http_request(url, **kwargs)  # type: ignore[arg-type]
    if not raw:
        return {}
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise GenerateError("invalid_json", str(err)) from None
    return parsed if isinstance(parsed, dict) else {"value": parsed}


# =========================================================
# Discord 通知（Webhook。未設定なら何もしない）
# =========================================================
# 送ってよいのは slot / status / 件数 / sceneNote（場面の要約）だけ。
# プロンプト・人格・NG ワード・セリフ全文は送らない。

DISCORD_MAX_LEN = 1900  # Discord の 2000 文字制限に対する安全マージン

# 枠ごとの「生成完了」通知（既定は送らない）。
# シナリオの出力は daily-scenario.yml の日次レポート（毎日 00:10 JST・前日ぶんを .txt 添付）
# に集約する。失敗・クォータ枯渇の自動停止などの緊急通知（DISCORD_WEBHOOK_ALERT）だけは
# これまでどおり即時に送る。即時通知へ一時的に戻すときだけ 1 を設定する。
IMMEDIATE_TOPIC_NOTIFY_ENV = "SCENARIO_IMMEDIATE_NOTIFY"


def immediate_topic_notify_enabled() -> bool:
    """枠ごとの即時シナリオ通知を送るか（既定 OFF・日次レポートへ集約）。"""
    return env(IMMEDIATE_TOPIC_NOTIFY_ENV, "0").lower() in {"1", "true", "on", "yes"}

# クォータ（429）で止まったと判断するコード。
# `gemini_quota_day` は「429 のうち日次上限（PerDay）」＝その日はもう戻らない状態。
QUOTA_CODES = ("gemini_http_429", "gemini_quota_day")

# クォータ枯渇で自動停止したときの一文（functions/_lib/config.ts と同文）
AUTO_STOP_MESSAGE = "* 本日は臨時休業とさせていただきます *"


def notify(webhook: str, content: str) -> bool:
    """Discord Webhook へ1通送る。送れたら True（失敗は握りつぶす）。"""
    url = (webhook or "").strip()
    if not url:
        return False
    try:
        http_request(
            url,
            method="POST",
            payload={
                "content": content[:DISCORD_MAX_LEN],
                "allowed_mentions": {"parse": []},  # 誤メンション防止
            },
            timeout=15.0,
        )
        return True
    except Exception:  # 通知の失敗で本体処理を止めない
        return False


def notify_alert(content: str) -> bool:
    """停止・失敗の通知（#alert 用）"""
    return notify(env("DISCORD_WEBHOOK_ALERT"), content)


def notify_topic(content: str) -> bool:
    """生成された場面・話題の記録（#scenario 用。未設定なら alert へ）

    通常の生成では呼ばない（`immediate_topic_notify_enabled()` が有効なときだけ）。
    日次レポートは `scripts/scenario_report.py` が別経路で送る。
    """
    return notify(env("DISCORD_WEBHOOK_SCENARIO") or env("DISCORD_WEBHOOK_ALERT"), content)


def mark_alert_sent() -> None:
    """ワークフローの failure 通知ステップと二重送信しないためのフラグ"""
    path = os.environ.get("GITHUB_ENV", "").strip()
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("ALERT_SENT=1\n")
    except OSError:  # 書けなくても本処理は続ける
        pass


def set_github_env(name: str, value: str) -> bool:
    """Actions の後続ステップへ値を渡す（`GITHUB_ENV` が無ければ何もしない）。

    self-check で確定したモデルを生成ステップへ渡し、疎通 ping の 2 回目を省くために使う。
    """
    path = os.environ.get("GITHUB_ENV", "").strip()
    if not path:
        return False
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"{name}={value}\n")
        return True
    except OSError:  # 書けなくても本処理は続ける
        return False


def quota_kind(detail: str) -> str:
    """Gemini の 429 詳細から「日次（PerDay）」と「毎分（PerMinute）」を判別する

    実応答は `"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"` のように
    空白無しの CamelCase で来るが、`per day` / `daily limit` のような表記揺れでも
    取りこぼさないよう、小文字化してから見る（日次を毎分と誤ると「待てば直る」と
    判断して同じ 429 を踏み直し、逆も「その日はもう無理」と早合点して止めてしまう）。
    """
    text = (detail or "").lower()
    if (
        "perday" in text
        or "per day" in text
        or "per-day" in text
        or "daily limit" in text
        or "daily quota" in text
    ):
        return "daily_quota"
    if "perminute" in text or "per minute" in text or "per-minute" in text:
        return "rate_limit"
    return "quota_unknown"


# ---------------------------------------------------------
# Gemini の日次クォータ日（太平洋時間 = America/Los_Angeles）
# ---------------------------------------------------------
# Gemini の日次クォータは PT 深夜（PST 08:00 UTC / PDT 07:00 UTC）にリセットされる。
# JST で日付を数えると 17:00 JST のリセットをまたいで別の日として記録してしまうため、
# D1 の日次台帳も PT の日付で数える。米国の夏時間ルール（2007 年以降）を直接計算し、
# Windows に tzdata が無い環境でも動くようにする（`functions/_lib/time.ts` の
# `pacificDateKey` と同じ計算式に保つ）。
_PT_STANDARD_OFFSET = datetime.timedelta(hours=-8)
_PT_DAYLIGHT_OFFSET = datetime.timedelta(hours=-7)


def _nth_sunday_utc(year: int, month: int, nth: int, hour: int) -> datetime.datetime:
    """その月の第 nth 日曜日の指定 UTC 時（夏時間の境界計算用）。"""
    first = datetime.datetime(year, month, 1, hour, tzinfo=datetime.timezone.utc)
    days_until_sunday = (6 - first.weekday()) % 7
    return first + datetime.timedelta(days=days_until_sunday + (nth - 1) * 7)


def _pacific_dst_bounds(year: int) -> tuple[datetime.datetime, datetime.datetime]:
    """その UTC 年の米国太平洋時間の夏時間期間（両端とも UTC）。"""
    # 3 月の第 2 日曜 02:00 PST = 10:00 UTC / 11 月の第 1 日曜 02:00 PDT = 09:00 UTC
    return (
        _nth_sunday_utc(year, 3, 2, 10),
        _nth_sunday_utc(year, 11, 1, 9),
    )


def _as_utc(now: datetime.datetime | None) -> datetime.datetime:
    moment = now or datetime.datetime.now(datetime.timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.astimezone(datetime.timezone.utc)


def _pacific_offset(moment: datetime.datetime) -> datetime.timedelta:
    """その時刻の太平洋時間オフセット（PST=-8h / PDT=-7h）。"""
    utc = _as_utc(moment)
    start, end = _pacific_dst_bounds(utc.year)
    return _PT_DAYLIGHT_OFFSET if start <= utc < end else _PT_STANDARD_OFFSET


def pacific_date_key(now: datetime.datetime | None = None) -> str:
    """Gemini の日次クォータ日（PT の `YYYY-MM-DD`）。

    D1 の `/internal/gemini-usage` に送る日付。日次リセットは PT 深夜なので
    JST の日付ではなくこちらで数える（17:00 JST をまたいでも同じ日になる）。
    """
    moment = _as_utc(now)
    return (moment + _pacific_offset(moment)).strftime("%Y-%m-%d")


def next_quota_reset_iso(now: float | None = None) -> str:
    """Gemini の日次クォータ（PT 深夜）が明ける時刻を ISO8601(UTC) で返す。

    PT 深夜は冬時間 08:00 UTC / 夏時間 07:00 UTC。境界直後の再開で
    すぐ止まらないよう、15 分の余裕を足す（冬 08:15 / 夏 07:15 UTC）。
    `pacific_date_key` と同じ PT の暦・夏時間ルールを使う。
    """
    current = datetime.datetime.fromtimestamp(
        time.time() if now is None else now, datetime.timezone.utc
    )
    local = current + _pacific_offset(current)
    next_local = (local + datetime.timedelta(days=1)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    naive = next_local.replace(tzinfo=None)
    target: datetime.datetime | None = None
    # 翌日の PT 深夜時点のオフセットで UTC に戻す（DST 切替日でも正しい方を使う）
    for offset in (_PT_DAYLIGHT_OFFSET, _PT_STANDARD_OFFSET):
        candidate = (naive - offset).replace(tzinfo=datetime.timezone.utc)
        if _pacific_offset(candidate) == offset:
            target = candidate
            break
    if target is None:
        target = (naive - _pacific_offset(current)).replace(tzinfo=datetime.timezone.utc)
    target += datetime.timedelta(minutes=15)
    return target.strftime("%Y-%m-%dT%H:%M:%SZ")


def auto_stop_maintenance(api: "InternalApi", slot: str, until: str) -> bool:
    """クォータ枯渇時に「公開の停止」と「生成の停止」をまとめて切り替える。

    公開（maintenance_*）と生成（generation_hold_until）は別のキーなので、両方書く。
    `maintenance_until` / `generation_hold_until` を過ぎれば /api/current と
    next-slot-config がそれぞれ自動で通常へ戻すため、止めっぱなしにはならない
    （手動で解除する場合は管理画面の「再開する」で両方消える）。
    """
    try:
        api.post(
            "system-config",
            {
                "updates": {
                    "maintenance_mode": "true",
                    "maintenance_message": AUTO_STOP_MESSAGE,
                    "maintenance_until": until,
                    "generation_hold_until": until,
                }
            },
            timeout=30.0,
        )
        print(f"[INFO] slot={slot} stage=auto_stop until={until}")
        return True
    except GenerateError as err:
        print(f"[WARN] slot={slot} stage=auto_stop status=failed code={err.code}", file=sys.stderr)
        return False


def describe_cast(config: dict, meta: dict) -> str:
    """meta.cast の id 並びを公開名（属性名）へ変換する"""
    names = {
        str(member.get("id")): str(member.get("name") or "").strip()
        for member in config.get("cast") or []
    }
    labels = [names.get(str(cid)) or str(cid) for cid in meta.get("cast") or []]
    labels = [label for label in labels if label]
    return " / ".join(labels[:6]) if labels else "-"


def notify_topic_created(
    config: dict, meta: dict, save: dict, slot: str, dry_run: bool = False
) -> None:
    """生成された場面・話題を Discord へ記録する（秘匿情報は送らない）

    既定では呼ばれない（`SCENARIO_IMMEDIATE_NOTIFY=1` のときだけ即時送信）。
    シナリオの出力は日次レポートへ集約する。行数が目安の `THIN_SCRIPT_RATIO`
    未満の枠は「⚠️ 薄い」と明示する（薄い台本の見落とし防止）。
    """
    scene = str(meta.get("sceneNote") or "").replace("\n", " ").strip() or "(場面の記録なし)"
    lines = save.get("lineCount")
    sfx = save.get("sfxCount")
    plan_kind = str((config.get("plan") or {}).get("kind") or "")
    source = {"theme": "theme", "script": "script"}.get(plan_kind, "llm")
    suffix = " (dry-run)" if dry_run else ""
    duration = to_float(meta.get("durationSec"), 0.0) or to_float(
        config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC
    )
    floor, ceiling = density_target(duration)
    thin = is_thin_script(lines, duration, scene_profile_for(config))
    head = "⚠️ **KIKI-MIMI 生成完了（薄い）**" if thin else "☕ **KIKI-MIMI 生成完了**"
    message = (
        f"{head}{suffix} (`{slot}`)\n"
        f"・場面/トピック: {scene}\n"
        f"・出演: {describe_cast(config, meta)}\n"
        f"・構成: {lines}行 / SFX {sfx} / 生成元: {source}\n"
        f"・目安: {floor}〜{ceiling} 行"
        + ("（聞こえ方はほぼ無音。作り直しを検討してください）" if thin else "")
    )
    notify_topic(message)


def to_jst_label(iso_utc: str) -> str:
    """'2026-12-06T08:15:00Z' → '12-06 17:15 JST'（読めなければそのまま）"""
    try:
        parsed = datetime.datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return iso_utc
    jst = parsed.replace(tzinfo=datetime.timezone.utc).astimezone(
        datetime.timezone(datetime.timedelta(hours=9))
    )
    return jst.strftime("%m-%d %H:%M JST")


def build_alert_message(
    slot: str | None, err: "GenerateError", kind: str, stopped: bool, until: str
) -> str:
    """停止通知の本文（秘匿情報は入れない）"""
    labels = {
        "daily_quota": "Gemini 日次クォータの枯渇",
        "rate_limit": "Gemini の毎分レート制限",
        "quota_unknown": "Gemini のクォータ超過（種別不明）",
    }
    # 応答が返らない・想定外の失敗は、通知だけで原因が分かるように言い換える
    code_labels = {
        "gemini_timeout": "Gemini の応答なし（時間切れ）",
        "gemini_network": "Gemini との接続断",
        "unexpected_error": "想定外のエラー",
    }
    reason = labels.get(kind) or code_labels.get(err.code) or f"生成失敗（{err.code}）"
    lines = [
        f"🛑 **KIKI-MIMI 生成停止** (`{slot or '-'}`)",
        f"・理由: {reason}",
        f"・code: {err.code}",
    ]
    # 代替モデルまで全滅したときだけ、試したモデル名を添える（秘匿情報は含まれない）。
    # 1 モデルの 503 で止まったのか、全モデルで駄目だったのかを通知だけで切り分ける。
    if err.detail.startswith("全モデルで失敗") or err.code in code_labels:
        lines.append(f"・詳細: {err.detail.splitlines()[0][:200]}")
    # quality_blocked は「どの検査で落ちたか」を通知に出す（台本本文は含まれない）。
    # 失敗時は r2_log_key が null のままなので、これが無いと原因は Actions の
    # ログを開くまで分からない（2026-12-14 の 20:00 は 3 回続けて code だけだった）。
    elif err.code == "quality_blocked" and err.detail:
        lines.append(f"・詳細: {err.detail.splitlines()[0][:300]}")
    if kind in labels:
        if stopped:
            lines.append(f"・自動停止: 臨時休業へ切り替え（解除予定 {to_jst_label(until)}）")
        else:
            lines.append("・自動停止: なし（手動で maintenance_mode を確認してください）")
    return "\n".join(lines)


# =========================================================
# /internal/* API
# =========================================================


class InternalApi:
    def __init__(self, base_url: str, token: str) -> None:
        self.base = normalize_site_url(base_url)
        self.token = token

    def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
        url = f"{self.base}/internal/{endpoint.lstrip('/')}"
        try:
            return http_json(
                url,
                method="POST",
                payload=payload,
                headers={"authorization": f"Bearer {self.token}"},
                timeout=timeout,
            )
        except ApiError as err:
            if err.status == 401:
                raise GenerateError("unauthorized", "INTERNAL_TOKEN が一致しません") from None
            if err.status == 403:
                # Cloudflare の BIC / WAF / Bot Fight Mode による遮断。
                # トークンとは無関係なので unauthorized と混ぜない。
                raise GenerateError(
                    "edge_blocked",
                    "Cloudflare が 403 で遮断しました（"
                    + (err.detail or "body なし")
                    + "）。User-Agent / Browser Integrity Check / WAF ルールを確認してください",
                ) from None
            if err.status in (HTTP_STATUS_TIMEOUT, HTTP_STATUS_NETWORK):
                # 応答なし・切断。コードを分けておくと通知だけで原因が分かる。
                raise GenerateError(
                    "api_timeout" if err.status == HTTP_STATUS_TIMEOUT else "api_network",
                    f"{endpoint}: {err.detail}",
                ) from None
            raise GenerateError(f"api_{endpoint}_{err.status}", err.detail) from None

    def get(self, endpoint: str, params: dict[str, str] | None = None, timeout: float = 30.0) -> dict:
        """GET（読み取り専用）。失敗の切り分けは `post` と同じ。"""
        url = f"{self.base}/internal/{endpoint.lstrip('/')}"
        if params:
            query = urllib.parse.urlencode(params)
            url = f"{url}{'&' if '?' in url else '?'}{query}"
        try:
            return http_json(
                url,
                method="GET",
                headers={"authorization": f"Bearer {self.token}"},
                timeout=timeout,
            )
        except ApiError as err:
            if err.status == 401:
                raise GenerateError("unauthorized", "INTERNAL_TOKEN が一致しません") from None
            if err.status == 403:
                raise GenerateError(
                    "edge_blocked",
                    "Cloudflare が 403 で遮断しました（"
                    + (err.detail or "body なし")
                    + "）。User-Agent / Browser Integrity Check / WAF ルールを確認してください",
                ) from None
            if err.status in (HTTP_STATUS_TIMEOUT, HTTP_STATUS_NETWORK):
                raise GenerateError(
                    "api_timeout" if err.status == HTTP_STATUS_TIMEOUT else "api_network",
                    f"{endpoint}: {err.detail}",
                ) from None
            raise GenerateError(f"api_{endpoint}_{err.status}", err.detail) from None


def self_check(args: argparse.Namespace) -> int:
    """本番 API との疎通だけを確認する（生成はしない）。

    `generate.py` と同じ http_request / 同じ UA で叩くので、失敗の原因を
    「トークン不一致（401）」と「Cloudflare の遮断（403）」に切り分けられる。
    `/internal/save-script` は 認証 → ボディ検証 の順なので、空ボディで
    4xx（invalid_slot）が返れば「認証は通った」と判定できる（DB 書き込みなし）。
    """
    print(f"[INFO] self-check ua={USER_AGENT}")
    try:
        print(f"[OK] self-check ffmpeg={require_ffmpeg()}")
    except GenerateError as err:
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail}")
        return 1
    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail}")
        return 1
    print(f"[INFO] self-check site={site} token_len={len(token)}")

    api = InternalApi(site, token)
    try:
        api.post("save-script", {}, timeout=30.0)
    except GenerateError as err:
        if err.code == "unauthorized":
            print(
                "[ERROR] self-check status=failed code=unauthorized "
                "detail=INTERNAL_TOKEN が本番（Pages の環境変数）と一致しません"
            )
            return 1
        if err.code == "edge_blocked":
            print(f"[ERROR] self-check status=failed code=edge_blocked detail={err.detail}")
            return 1
        # 認証は通っている（ボディ検証で 4xx）＝疎通 OK
        if err.code.startswith("api_save-script_4"):
            print(f"[OK] self-check 認証成功（アプリが 4xx を返しました: {err.code}）")
            return self_check_llm(args)
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail}")
        return 1
    print("[OK] self-check 認証成功（アプリが 2xx を返しました）")
    return self_check_llm(args)


def self_check_gemini(args: argparse.Namespace) -> int:
    """GEMINI_API_KEY / GEMINI_MODEL の疎通を確認する（生成より前に落とす）。

    モデルは Google 側の都合で予告なく 404 になるため、一覧を取得して
    使えるモデルへ自動フォールバックし、実際に 8 トークンだけ生成して確かめる。
    """
    api_key = env("GEMINI_API_KEY")
    if not api_key:
        print("[WARN] self-check GEMINI_API_KEY 未設定のため Gemini はスキップします")
        return 0
    requested = args.model or env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    # self-check の疎通 1 回もプールの巡回に参加させる。以前は毎回プールの先頭
    # （= 3.5）から始まり、それだけで 1 日 48 回ぶん 3.5 に寄っていた。
    reset_gemini_pool_cursor(str(getattr(args, "slot", "") or "") or current_slot())
    # 本日の使用量が 90% に達したモデルは self-check でも使わない（残りは他モデルへ）
    apply_gemini_day_usage()
    try:
        model, version = probe_gemini_model(requested, api_key)
    except GenerateError as err:
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail[:300]}")
        print(
            "[INFO] self-check 利用可能モデル: "
            + (", ".join(list_gemini_models(api_key)[:15]) or "(取得できません)")
        )
        if not getattr(args, "dry_run", False):
            sync_gemini_usage()
        return 1
    # 疎通で使った 1 回も当日の合計へ足す（実行をまたいだ残りを見積もるため）
    if not getattr(args, "dry_run", False):
        sync_gemini_usage()
    print(f"[INFO] self-check gemini requested={requested} resolved={model}")
    print(f"[OK] self-check Gemini 疎通成功（model={model} modelVersion={version}）")
    # 生成ステップは同じキーで走るので、確定したモデルを渡して ping を 1 回節約する。
    # 日次上限に当たったモデルも渡し、生成側で同じ 429 を踏み直さないようにする。
    if set_github_env("GEMINI_MODEL_RESOLVED", model):
        print(f"[INFO] self-check の結果を後続ステップへ渡しました（{model}）")
    skipped = ",".join(sorted(_MODEL_EXHAUSTED))
    if skipped and set_github_env("GEMINI_MODEL_SKIP", skipped):
        print(f"[INFO] self-check で日次上限を検出したモデル: {skipped}（生成側では使いません）")
    return 0


def fetch_config(api: InternalApi, slot: str | None) -> dict:
    payload = {"slot": slot} if slot else {}
    config = api.post("next-slot-config", payload, timeout=90.0)
    if config.get("ok") is False:
        raise GenerateError("config_failed", str(config.get("error") or ""))
    return config


# =========================================================
# 台本生成（Gemini）
# =========================================================

GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models"

# 既定モデル。`gemini-2.5-flash` は 2026 年に新規ユーザー向け提供を終了し、
# generateContent が 404（"no longer available to new users"）を返すようになった。
# Google の案内どおり lite 系を使い、廃止時は自動フォールバックで救う。
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
# 要求モデルが使えないときに順に試す候補。
#   404: 提供終了（例: gemini-2.5-flash / gemini-2.5-flash-lite は新規ユーザー向け提供を終了）
#   503: 高需要（"This model is currently experiencing high demand" = UNAVAILABLE）
# 2026-12-07T22:00 は 3.5-flash-lite の 503 UNAVAILABLE で枠が丸ごと落ちたため、
# まず 3.1 系（別のキャパシティ）へ逃がし、それでも駄目なら "latest" エイリアス、
# 最後に lite でない flash へ回す。GEMINI_MODEL_FALLBACKS 環境変数（カンマ区切り）で
# 上書きできる（デプロイせずに候補を差し替えたいとき用）。
# 2026-12-22: 無料枠が未使用のまま残っていたモデル（Gemini 4 Hydrogen / 3.6 Flash /
#   3 Flash Preview / Gemma 4 26B・31B）をフェイルセーフに追加した。プール
#   （負担分散）には入れず、プールのモデルが全滅したときだけ使う。
#   - Gemma は responseMimeType が効きにくく JSON 以外を混ぜることがあるため最後に置く
#     （JSON 不正は次の候補へ回す。`is_gemma_model()`）。
#   - gemini-2.5-flash-lite は無料枠の行は残っているが、新規ユーザーは 404 になるので
#     既定には入れない（`GEMINI_MODEL_QUOTAS` には残す）。
GEMINI_MODEL_FALLBACKS = (
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
    "gemini-3-flash-preview",
    "gemma-4-26b-a4b-it",
    "gemma-4-31b-it",
    "gemini-4-hydrogen",
    "gemini-3.6-flash",
)

# =========================================================
# 無料枠の配分（GEMINI_MODEL_POOL）
# =========================================================
# Gemini の無料枠の上限は **プロジェクト × モデル** ごとに決まる。同じプロジェクトで
# キーを増やしても枠は増えない（`GEMINI_API_KEY` をカンマ区切りにすると、別プロジェクト
# のキーを混ぜたときだけ効く）。1 枠では Gemini を 8〜12 回呼ぶため（分割生成 6 +
# 行数不足の作り直し + 小話の差し込み + 疎通 1〜2）、1 モデルに寄せると
# 48 枠/日で 200〜290 回になり、500 RPD のモデルでも余裕が消える。
#
# そこで `GEMINI_MODEL_POOL` に並べたモデルへ **枠ごとに開始位置をずらして** 巡回させ、
# 負担を配る（例: 3.5-flash-lite と 3.1-flash-lite の 2 本 → 1 本あたり 100〜145 回/日）。
# 1 回の実行で日次上限の `GEMINI_QUOTA_RATIO`（既定 0.75）に届きそうなら、そのモデルは
# その実行では使わない（安全マージン。上限を超えると自然回復しないため）。
#
# 値は 2026-12 時点の AI Studio 無料枠（1 プロジェクト・1 モデルあたり）。
# 不明なモデルは保守的に 20 RPD とみなす（使いすぎて枯らすより、早めに別モデルへ回す）。
GEMINI_MODEL_QUOTAS: dict[str, dict[str, int]] = {
    "gemini-3.8-flash": {"rpm": 5, "tpm": 250_000, "rpd": 20},
    "gemini-4-hydrogen": {"rpm": 5, "tpm": 250_000, "rpd": 20},
    "gemini-3.6-flash": {"rpm": 5, "tpm": 250_000, "rpd": 20},
    "gemini-3-flash": {"rpm": 5, "tpm": 250_000, "rpd": 20},
    "gemini-flash-latest": {"rpm": 5, "tpm": 250_000, "rpd": 20},
    "gemini-3.5-flash-lite": {"rpm": 15, "tpm": 250_000, "rpd": 500},
    "gemini-3.1-flash-lite": {"rpm": 15, "tpm": 250_000, "rpd": 500},
    "gemini-flash-lite-latest": {"rpm": 15, "tpm": 250_000, "rpd": 500},
    "gemini-2.5-flash-lite": {"rpm": 10, "tpm": 250_000, "rpd": 20},
    # Gemma 4 は無料枠が大きい（14,400 RPD）が TPM が 16K と小さい。
    # 1 回の台本生成（プロンプト＋出力）で 1 万トークン前後使うため、
    # `gemini_pace_sec()` が 1 分に 1 回へ抑える。
    "gemma-4-26b-a4b-it": {"rpm": 30, "tpm": 16_000, "rpd": 14_400},
    "gemma-4-31b-it": {"rpm": 30, "tpm": 16_000, "rpd": 14_400},
}
DEFAULT_MODEL_QUOTA = {"rpm": 5, "tpm": 250_000, "rpd": 20}
DEFAULT_QUOTA_RATIO = 0.75

# 日次使用量の共有（D1 `gemini_usage_daily` / GET・POST /internal/gemini-usage）
# ------------------------------------------------------------
# 無料枠は「プロジェクト × モデル」で 1 日 500 回（lite 系）。生成は 1 実行
# 1 プロセスなので、上の `model_run_cap` は「その実行で使う上限」しか見ていない。
# 実行をまたいだ当日の合計は D1 に残し、`GEMINI_DAY_RATIO`（既定 0.9）に
# 達したモデルはその日は使わない → 例: 3.5-flash-lite が 450/500 になったら
# 残りの枠は 3.1-flash-lite だけで回る（＝実質一本化）。
# 日付は Gemini の日次リセットに合わせて PT（America/Los_Angeles）で数える。
# 同期に失敗しても生成は止めない（記録が無いだけで、従来どおり動く）。
DEFAULT_DAY_QUOTA_RATIO = 0.9
_DAY_USAGE: dict[str, int] = {}
_DAY_USAGE_LOADED = False
# 直前に D1 へ送った値（差分だけ送る・成功後の作り直しで二重計上しない）
_USAGE_SENT: dict[str, dict[str, int]] = {}

# プロセス内の使用量（calls / tokens）と、その実行で使わないと決めたモデル。
_MODEL_USAGE: dict[str, dict[str, float]] = {}
_MODEL_EXHAUSTED: dict[str, str] = {}
# 巡回の開始位置（`reset_gemini_pool_cursor()` が枠ごとにずらす）。
_POOL_CURSOR = 0


def gemini_quota_ratio() -> float:
    """日次上限に対して使ってよい割合（`GEMINI_QUOTA_RATIO`・0.1〜1.0）。"""
    ratio = to_float(env("GEMINI_QUOTA_RATIO"), DEFAULT_QUOTA_RATIO)
    return min(1.0, max(0.1, ratio))


def model_quota(model: str) -> dict[str, int]:
    """モデルの無料枠（rpm / tpm / rpd）。未知のモデルは保守的な既定値。"""
    name = (model or "").strip()
    for key, quota in GEMINI_MODEL_QUOTAS.items():
        if name == key or name.startswith(f"{key}-"):
            return dict(quota)
    return dict(DEFAULT_MODEL_QUOTA)


def model_known(model: str) -> bool:
    """無料枠の表に載っているモデルか（架空の名前で回数制限を掛けないための判定）。"""
    name = (model or "").strip()
    return any(name == key or name.startswith(f"{key}-") for key in GEMINI_MODEL_QUOTAS)


def model_run_cap(model: str) -> int:
    """1 回の実行でそのモデルに許す呼び出し回数（日次上限 × 安全マージン）。"""
    return max(1, int(to_float(model_quota(model).get("rpd"), 20) * gemini_quota_ratio()))


def is_gemma_model(model: str) -> bool:
    """Gemma 系（構造化出力 `responseMimeType` が効きにくいモデル）か。

    Gemma 4 26B/31B は generateContent で JSON モードを受け付けるが、応答に
    地の文を混ぜることがある（2026-12-22 の実測）。JSON として読めなかったときは
    同じモデルで粘らず、次の候補へ回すための判定。
    """
    return (model or "").strip().lower().startswith("gemma-")


def model_usage(model: str) -> dict[str, float]:
    """モデル別の使用量（この実行ぶん）。無ければ作って返す。"""
    return _MODEL_USAGE.setdefault(model, {"calls": 0, "prompt": 0, "output": 0, "failed": 0})


def touch_gemini_model(model: str) -> None:
    """呼び出し 1 回ぶんを記録する（回数・最終呼び出し時刻）。"""
    usage = model_usage(model)
    usage["calls"] = usage.get("calls", 0) + 1
    usage["last_at"] = time.monotonic()


def record_gemini_tokens(model: str, data: object) -> None:
    """応答の `usageMetadata` からトークン数を足す（配分の判断材料・ログ用）。"""
    if not isinstance(data, dict):
        return
    meta = data.get("usageMetadata") or {}
    usage = model_usage(model)
    usage["prompt"] = usage.get("prompt", 0) + to_float(meta.get("promptTokenCount"), 0)
    usage["output"] = (
        usage.get("output", 0)
        + to_float(meta.get("candidatesTokenCount"), 0)
        + to_float(meta.get("thoughtsTokenCount"), 0)
    )


def mark_model_exhausted(model: str, reason: str = "") -> None:
    """この実行ではもうそのモデルを使わない（日次上限・実行内の回数上限）。"""
    if model in _MODEL_EXHAUSTED:
        return
    _MODEL_EXHAUSTED[model] = reason or "quota"
    print(f"[WARN] gemini model={model} はこの実行では使いません（{reason or 'quota'}）")


def model_exhausted(model: str) -> bool:
    """そのモデルをこの実行で諦めたか（日次上限 or 実行内の回数上限）。"""
    if model in _MODEL_EXHAUSTED:
        return True
    if not model_known(model):
        return False
    return to_float(model_usage(model).get("calls"), 0) >= model_run_cap(model)


def reset_gemini_usage() -> None:
    """使用量と枯渇の記録を消す（テストと 1 プロセス内のやり直し用）。"""
    _MODEL_USAGE.clear()
    _MODEL_EXHAUSTED.clear()
    _USAGE_SENT.clear()


def gemini_model_pool() -> tuple[str, ...]:
    """`GEMINI_MODEL_POOL`（カンマ区切り・重複なし）。未設定なら空。

    ワークフロー側は Variables 未設定でも 2 本プールを既定にしているため、
    「巡回させたくない」ときは `GEMINI_MODEL_POOL=none`（`off` / `-` / `0` も同じ）で
    明示的に無効化できる。空文字は「未設定」と同じ扱い。
    """
    raw_value = env("GEMINI_MODEL_POOL")
    if raw_value.strip().lower() in {"none", "off", "-", "0", "false"}:
        return ()
    names: list[str] = []
    for raw in raw_value.split(","):
        name = raw.strip()
        if name and name not in names:
            names.append(name)
    return tuple(names)


def gemini_pool_enabled() -> bool:
    """負担分散（巡回・呼び出し間隔の調整）が有効か。"""
    return bool(gemini_model_pool())


def slot_pool_index(slot: str) -> int | None:
    """回の slot（`2026-12-12T07:07`）→ その日の分インデックス（0〜1439）。読めなければ None。"""
    moment = parse_slot(slot)
    if moment is None:
        return None
    return moment.hour * 60 + moment.minute


def reset_gemini_pool_cursor(seed: str = "") -> None:
    """巡回の開始位置を枠ごとにずらす（同じ枠なら毎回同じ順＝再現できる）。

    枠は「その日の 30 分インデックス」で決める（00:00→0 / 00:30→1 / 01:00→2 …）。
    1 日 48 枠・2 モデルなら開始位置が 24:24 になるので、**1 枠あたりの呼び出しが
    奇数回でも 1 日では均等**になる。以前は sha256 の下位ビットで決めていたが、
    ある日の 48 枠が 30:18 に偏り、3.5-flash-lite だけ 1.5 倍使われた（実測
    167 回 / 3.1 は 95 回）。枠でない seed は従来どおりハッシュ（テスト・単発用）。
    """
    global _POOL_CURSOR
    pool = gemini_model_pool()
    if not seed:
        _POOL_CURSOR = 0
        return
    index = slot_pool_index(seed)
    if index is not None and pool:
        _POOL_CURSOR = index % len(pool)
        return
    digest = hashlib.sha256(f"pool:{seed}".encode("utf-8")).hexdigest()
    _POOL_CURSOR = int(digest[:8], 16)


def gemini_pool_start() -> int:
    """今の巡回の開始位置（プールが空なら 0）。"""
    pool = gemini_model_pool()
    return _POOL_CURSOR % len(pool) if pool else 0


def advance_gemini_pool(used: str) -> None:
    """次は別のモデルから始める（巡回を 1 つ進める）。"""
    global _POOL_CURSOR
    pool = gemini_model_pool()
    if not pool:
        return
    if used in pool:
        _POOL_CURSOR = (pool.index(used) + 1) % len(pool)
    else:
        _POOL_CURSOR = (_POOL_CURSOR + 1) % len(pool)


def gemini_pace_sec(model: str) -> float:
    """同じモデルへの連続呼び出しの最小間隔（RPM・TPM から逆算・`GEMINI_PACE_FACTOR` 倍）。"""
    quota = model_quota(model)
    rpm = max(1, int(to_float(quota.get("rpm"), 5)))
    factor = to_float(env("GEMINI_PACE_FACTOR"), 1.0)
    interval = (60.0 / rpm) * max(0.0, factor)
    # TPM が小さいモデル（Gemma 4 26B/31B は 16K トークン/分）は、1 回の台本生成で
    # プロンプト＋出力を 1 万トークン前後使う。RPM だけの間隔（30 RPM → 2 秒）では
    # 2 回目が 429 になるので、1 分に 1 回までに抑える（フェイルセーフ用途なので十分）。
    tpm = int(to_float(quota.get("tpm"), 0))
    if 0 < tpm <= 32_000:
        interval = max(interval, 60.0)
    return interval


def pace_gemini_model(model: str) -> None:
    """RPM を超えないよう、同じモデルへの連続呼び出しを少し空ける。

    分散（`GEMINI_MODEL_POOL`）が無いときは何もしない（単発の生成やテストを遅らせない）。
    """
    if not gemini_pool_enabled():
        return
    interval = gemini_pace_sec(model)
    last = to_float(model_usage(model).get("last_at"), 0.0)
    if interval <= 0 or not last:
        return
    wait = interval - (time.monotonic() - last)
    if wait > 0.05:
        time.sleep(min(wait, interval))


def gemini_call_chain(requested: str) -> tuple[str, ...]:
    """この呼び出しで試すモデルの並び（枯渇したモデルは除く）。

    `GEMINI_MODEL_POOL` があれば、プールを巡回する順（開始位置は枠ごとにずらす）。
    無ければ従来どおり「要求モデル → 代替モデル」。どちらの場合も、日次上限に
    達したモデル（`mark_model_exhausted`）は飛ばす。
    """
    pool = gemini_model_pool()
    if not pool:
        chain = list(gemini_model_chain(requested))
    else:
        start = gemini_pool_start()
        chain = [pool[(start + index) % len(pool)] for index in range(len(pool))]
        for name in gemini_model_chain(requested):
            if name not in chain:
                chain.append(name)
    return tuple(name for name in chain if not model_exhausted(name))


def gemini_usage_summary() -> str:
    """この実行のモデル別使用量（1 行・ログ用）。"""
    parts: list[str] = []
    for model, usage in sorted(_MODEL_USAGE.items()):
        calls = int(to_float(usage.get("calls"), 0))
        if not calls:
            continue
        piece = f"{model}:calls={calls}"
        if model_known(model):
            piece += f"/{model_run_cap(model)}"
        tokens = int(to_float(usage.get("prompt"), 0) + to_float(usage.get("output"), 0))
        piece += f",tokens={tokens}"
        failed = int(to_float(usage.get("failed"), 0))
        if failed:
            piece += f",failed={failed}"
        if model in _MODEL_EXHAUSTED:
            piece += ",exhausted"
        parts.append(piece)
    return " ".join(parts)


def log_gemini_usage(stage: str = "") -> None:
    """使用量をログに残す（無料枠の残りを CI のログから逆算できるようにする）。

    宛先が Ollama のときは行頭が `ollama usage` になる（数え方は同じ）。
    """
    summary = gemini_usage_summary()
    if summary:
        suffix = f" stage={stage}" if stage else ""
        print(f"[INFO] {llm_backend()} usage{suffix} {summary}（{log_gemini_slot_budget()}）")


def gemini_quota_tight() -> bool:
    """枠が残り少ないか（「全部作り直し」を控える判断に使う）。

    日次上限に当たったモデルがある、または実行内の上限の 8 割に達したモデルがある。
    """
    if _MODEL_EXHAUSTED:
        return True
    for model in gemini_model_pool() or gemini_model_chain(
        env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    ):
        if not model_known(model):
            continue
        usage = _MODEL_USAGE.get(model) or {}
        if to_float(usage.get("calls"), 0) >= model_run_cap(model) * 0.8:
            return True
    return False


def current_slot(now: datetime.datetime | None = None) -> str:
    """いまの JST の分（`2026-12-12T07:07`）。self-check の巡回位置決めに使う。"""
    moment = now or datetime.datetime.now(datetime.timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    jst = moment.astimezone(datetime.timezone(datetime.timedelta(hours=9)))
    return jst.strftime("%Y-%m-%dT%H:%M")


def gemini_day_ratio() -> float:
    """日次上限に対して「もう使わない」と決める割合（`GEMINI_DAY_RATIO`・既定 0.9）。"""
    ratio = to_float(env("GEMINI_DAY_RATIO"), DEFAULT_DAY_QUOTA_RATIO)
    return min(1.0, max(0.1, ratio))


def internal_api() -> "InternalApi | None":
    """`.env` / 環境変数から内部 API のクライアントを作る（未設定なら None）。"""
    site = env("SITE_BASE_URL")
    token = env("INTERNAL_TOKEN")
    if not site or not token:
        return None
    return InternalApi(site, token)


def gemini_usage_sync_enabled() -> bool:
    """日次使用量の共有（GET/POST /internal/gemini-usage）を使うか。

    既定は有効。`GEMINI_USAGE_SYNC=off`（`none` / `0` / `false` / `-`）で止められる
    （エンドポイントが未デプロイの環境・オフラインの単発実行用）。
    """
    if env("GEMINI_USAGE_SYNC").lower() in {"none", "off", "-", "0", "false"}:
        return False
    return bool(env("SITE_BASE_URL") and env("INTERNAL_TOKEN"))


def day_usage_calls(model: str) -> int:
    """本日そのモデルが使われた回数（D1 の記録・バージョン付きの名前も拾う）。"""
    calls = int(to_float(_DAY_USAGE.get(model), 0))
    for name, value in _DAY_USAGE.items():
        if name.startswith(f"{model}-"):
            calls = max(calls, int(to_float(value, 0)))
    return calls


def day_usage_total(model: str) -> int:
    """本日の合計 = D1 から読んだ値 + この実行でまだ D1 に入っていない呼び出し。

    実行の途中でも `GEMINI_DAY_RATIO` を超えたら次の呼び出しから外すため、
    プロセス内の `_MODEL_USAGE`（calls）を足して数える。D1 の値は実行開始時に
    1 回だけ読んで以後は更新しないので、途中の `sync_gemini_usage` と二重計上しない。
    """
    local = int(to_float((_MODEL_USAGE.get(model) or {}).get("calls"), 0))
    return day_usage_calls(model) + local


def fetch_gemini_day_usage(api: "InternalApi | None" = None) -> dict[str, int]:
    """本日のモデル別使用量を 1 プロセス 1 回だけ読む（失敗しても生成は止めない）。

    日付は PT（Gemini の日次リセット）で、台帳は `/internal/gemini-usage` が持つ。
    読めなかったときは空のまま返す（＝日次上限の判定はこの実行ぶんだけになる）。
    """
    global _DAY_USAGE_LOADED, _DAY_USAGE
    if _DAY_USAGE_LOADED:
        return _DAY_USAGE
    _DAY_USAGE_LOADED = True
    if not gemini_usage_sync_enabled():
        return _DAY_USAGE
    client = api or internal_api()
    if client is None:
        return _DAY_USAGE
    try:
        data = client.get("gemini-usage")
    except GenerateError as err:
        print(
            f"[WARN] gemini usage の取得に失敗（{err.code}）。"
            "日次上限の判定はこの実行ぶんだけで行います"
        )
        return _DAY_USAGE
    models = data.get("models")
    if not isinstance(models, dict):
        return _DAY_USAGE
    parsed: dict[str, int] = {}
    for name, value in models.items():
        calls = int(to_float((value or {}).get("calls") if isinstance(value, dict) else 0, 0))
        if calls > 0:
            parsed[str(name)] = calls
    _DAY_USAGE = parsed
    return _DAY_USAGE


def apply_gemini_day_usage(
    api: "InternalApi | None" = None, *, verbose: bool = True
) -> None:
    """本日の使用量が `GEMINI_DAY_RATIO` に達したモデルを候補から外す。

    例: 3.5-flash-lite が 450/500（＝90%）になったら、その日は 3.1-flash-lite
    だけで回す。日次上限に当たってから切り替えるのではなく、**当たる前に**
    逃がすための安全弁（1 日分を使い切ると自然回復しない）。
    実行の途中からも呼び、この実行で使ったぶんを含めて判定する。
    """
    fetch_gemini_day_usage(api)
    ratio = gemini_day_ratio()
    candidates = [*gemini_model_pool(), *gemini_model_chain(env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL))]
    for model in dict.fromkeys(candidates):
        if not model_known(model):
            continue
        rpd = int(to_float(model_quota(model).get("rpd"), 20))
        if rpd <= 0:
            continue
        used = day_usage_total(model)
        if not used:
            continue
        if used >= rpd * ratio:
            mark_model_exhausted(model, f"本日の使用量 {used}/{rpd}（{ratio:.0%} 超）")
        elif verbose:
            print(f"[INFO] gemini model={model} 本日={used}/{rpd}（{used / rpd:.0%}）")


def sync_gemini_usage(api: "InternalApi | None" = None, slot: str = "") -> None:
    """この実行で使った回数を D1 へ加算する（差分だけ送る・失敗しても生成は止めない）。

    `resolve_meta` の直後と終了時の 2 回呼ばれる。2 回目は「前回送った値との差」
    だけを送るので、二重計上にならない（音声づくりの TTS 作り直しぶんも拾える）。
    """
    global _USAGE_SENT
    if not gemini_usage_sync_enabled() or not _MODEL_USAGE:
        return
    client = api or internal_api()
    if client is None:
        return
    payload: dict[str, dict[str, int]] = {}
    snapshot: dict[str, dict[str, int]] = {}
    for model, usage in _MODEL_USAGE.items():
        calls = int(to_float(usage.get("calls"), 0))
        prompt = int(to_float(usage.get("prompt"), 0))
        output = int(to_float(usage.get("output"), 0))
        sent = _USAGE_SENT.get(model, {})
        delta = {
            "calls": calls - int(to_float(sent.get("calls"), 0)),
            "promptTokens": prompt - int(to_float(sent.get("promptTokens"), 0)),
            "outputTokens": output - int(to_float(sent.get("outputTokens"), 0)),
        }
        if delta["calls"] <= 0 and delta["promptTokens"] <= 0 and delta["outputTokens"] <= 0:
            continue
        payload[model] = delta
        snapshot[model] = {"calls": calls, "promptTokens": prompt, "outputTokens": output}
    if not payload:
        return
    body: dict[str, object] = {"date": pacific_date_key(), "usage": payload}
    if slot:
        body["slot"] = slot
    try:
        client.post("gemini-usage", body, timeout=30.0)
    except GenerateError as err:
        print(f"[WARN] gemini usage の記録に失敗（{err.code}）。次回の判定は少なめに見えます")
        return
    _USAGE_SENT.update(snapshot)
    total = sum(item["calls"] for item in payload.values())
    print(f"[INFO] gemini usage synced calls={total} models={len(payload)}")


def reset_gemini_day_usage() -> None:
    """本日の使用量（D1 から読んだ値・送信済みの値）を忘れる（テスト用）。"""
    global _DAY_USAGE_LOADED, _DAY_USAGE
    _DAY_USAGE = {}
    _DAY_USAGE_LOADED = False
    _USAGE_SENT.clear()


# 1 枠で使う Gemini 呼び出しの上限（`GEMINI_SLOT_MAX_CALLS`・0 で無制限）。
# 「気づいたら 20 回呼んでいた」を防ぐための天井。上限に達したら**任意の処理だけ**を
# 飛ばす（小話の穴埋め・不足ぶんの作り直し）。本編の生成は止めない
# （止めると枠そのものが無音になる）。
# 2026-12-12: 密度を上げたことで「範囲ごとの増やし直し（3〜4 回）→ 全体の作り直し
# （3〜4 回）」が 10 回に収まらず、**作り直しの途中で天井に当たって短い範囲が残る**
# ことがあった（実測 179 行）。1 枠 3〜5 回が基本なので、余裕を見て 16 回にする
# （無料枠の RPD は 1 モデル 500/日。48 枠 × 16 でも 1 枠あたりの平均は 5〜7 回）。
# 2026-12-13: smoke-37 は 2 周目（全体の作り直し）に入ったところで 16 回に達し、
# **追記が 1 ラウンドで打ち切られて 102 行**のまま終わった（1 周目は 197 行）。
# 追記は 1 回あたり 15〜25 行なので、2 周目を回す余裕を残すため 20 回にする
# （`TOP_UP_RESERVE_CALLS` で追記のぶんを先に確保する）。
DEFAULT_GEMINI_SLOT_MAX_CALLS = 20


def gemini_slot_max_calls() -> int:
    """1 枠で使ってよい Gemini 呼び出しの回数（0 以下は無制限）。"""
    return int(to_float(env("GEMINI_SLOT_MAX_CALLS"), DEFAULT_GEMINI_SLOT_MAX_CALLS))


def gemini_calls_used() -> int:
    """この実行で使った Gemini 呼び出しの合計（モデルをまたいだ試行回数）。"""
    return int(sum(to_float(usage.get("calls"), 0) for usage in _MODEL_USAGE.values()))


def gemini_slot_budget_left() -> int:
    """残りの Gemini 呼び出し回数（上限が無効なら十分大きい値を返す）。"""
    cap = gemini_slot_max_calls()
    if cap <= 0:
        return 10**6
    return max(0, cap - gemini_calls_used())


def gemini_slot_budget_exhausted() -> bool:
    """1 枠の上限に達したか（＝任意の処理を飛ばす合図）。"""
    return gemini_slot_budget_left() <= 0


def gemini_retry_available() -> bool:
    """完全キュー型の全書き直しを 1 回試せるか（別モデルが枯渇しても、使えるモデルがあれば可）。

    `gemini_quota_tight()` は「チェーン内のどれかが枯渇・上限間近」で真になるため、
    3.5 が日次上限間近でも 3.1 が使えるのに再試行を止めてしまう。完全キュー型は
    1 回の生成が短く、行数不足の作り直しが結果を左右するので、**実際に呼べる
    モデルが残っているか**と枠の残り回数だけで判断する。
    """
    if llm_backend_is_ollama():
        return True
    if gemini_slot_budget_left() <= 1:
        return False
    requested = env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    return bool(gemini_call_chain(requested))


def log_gemini_slot_budget(stage: str = "") -> str:
    """残り回数を 1 行にする（`calls=6/10`。上限が無効なら `calls=6`）。"""
    used = gemini_calls_used()
    cap = gemini_slot_max_calls()
    text = f"calls={used}/{cap}" if cap > 0 else f"calls={used}"
    if stage:
        text = f"{text} stage={stage}"
    return text


def split_api_keys(value: str) -> tuple[str, ...]:
    """`GEMINI_API_KEY` のカンマ区切りを配列へ（別プロジェクトのキーを混ぜられる）。"""
    keys = [chunk.strip() for chunk in (value or "").split(",") if chunk.strip()]
    return tuple(keys) if keys else ("",)


# 「そのモデルでは今さばけない」＝別モデルなら通る可能性があるコード。
# 429 はモデル単位のレート制限、5xx（503 UNAVAILABLE 等）は高需要。
# 401/403（キー不正）と 400（リクエスト不正）は切り替えても直らないので含めない。
# 応答が返らない系（timeout / network）も、同じモデルで粘るより別モデルが早い。
GEMINI_SWITCHABLE_CODES = (
    "gemini_model_not_found",
    "gemini_http_429",
    # 429 のうち「日次上限（PerDay）」は待っても戻らないので、専用コードで別モデルへ回す
    "gemini_quota_day",
    "gemini_http_500",
    "gemini_http_502",
    "gemini_http_503",
    "gemini_http_504",
    "gemini_timeout",
    "gemini_network",
)

# 同じモデルで待って再試行する価値がある HTTP ステータス（時間をおくと直る種類）。
RETRYABLE_HTTP_STATUSES = (429, 500, 502, 503, 504)

# 全モデルが同時に 5xx（503 UNAVAILABLE 等）で落ちたときの「面の障害」の待ち。
# 2026-12-22T01:02 の枠は 4 モデルすべてが 503（high demand）を返し、2 回目の
# やり直し（約 2 分）で諦めて failed にした（Google 側の混雑は数分で解ける）。
# モデルを変えても直らないので、少し待って同じ並びをもう一度試す。合計は
# `GEMINI_OUTAGE_WAIT_SEC` で変更できる（0 以下で無効）。待つ時間は生成フェーズの
# 予算（`GEMINI_BUDGET_SEC`）の残りに収まる範囲だけで使い、超えるなら待たずに諦める。
DEFAULT_GEMINI_OUTAGE_WAITS = (30.0, 60.0, 120.0)
GEMINI_OUTAGE_CODES = (
    "gemini_http_500",
    "gemini_http_502",
    "gemini_http_503",
    "gemini_http_504",
)

# 1 リクエストの待ち時間と、生成フェーズ全体の予算（秒）。
# 以前は 1 リクエスト 900 秒 × 3 回 × モデル数だけ待てたため、1 回の無応答で
# 枠が丸ごと落ちた（2026-12-08T10:00 は 15 分 49 秒で run ごと失敗）。
# 分割生成の 1 チャンク（15 分・150 行程度）は実測 30〜120 秒で返るので、
# 300 秒あれば十分。予算は TTS（35 分ほど）と合わせて 75 分のジョブに収める
# （2026-12-10 に行数を増やしたため 1200 → 1500 秒）。
DEFAULT_GEMINI_TIMEOUT_SEC = 300.0
DEFAULT_GEMINI_BUDGET_SEC = 1500.0
# 締切（time.monotonic()）。0 は無制限（--from-meta / --rebuild / テスト）。
_GEMINI_DEADLINE = 0.0


def gemini_timeout_sec() -> float:
    """1 リクエストの待ち時間（`GEMINI_TIMEOUT_SEC` で変更可・下限 30 秒）。"""
    return max(30.0, to_float(env("GEMINI_TIMEOUT_SEC"), DEFAULT_GEMINI_TIMEOUT_SEC))


def gemini_budget_sec() -> float:
    """生成フェーズ全体の予算（`GEMINI_BUDGET_SEC` で変更可。0 以下は無制限）。"""
    return to_float(env("GEMINI_BUDGET_SEC"), DEFAULT_GEMINI_BUDGET_SEC)


def gemini_outage_waits() -> tuple[float, ...]:
    """全モデル 5xx のとき、並びをやり直す前に待つ秒数（1 回ずつ増やす）。

    合計は `GEMINI_OUTAGE_WAIT_SEC`（既定 210 秒 = 30 + 60 + 120）。0 以下なら空
    （＝やり直さない）。比率は既定（30:60:120）のまま合計だけを合わせる。
    """
    default_total = sum(DEFAULT_GEMINI_OUTAGE_WAITS)
    total = to_float(env("GEMINI_OUTAGE_WAIT_SEC"), default_total)
    if total <= 0:
        return ()
    ratio = total / default_total
    return tuple(max(1.0, part * ratio) for part in DEFAULT_GEMINI_OUTAGE_WAITS)


def gemini_outage_exhausted(err: GenerateError) -> bool:
    """`call_gemini_any()` が待ち直しまで使い切った「全モデル 5xx」の失敗か。

    外側のやり直し（raw 生成の `--llm-attempts` 等）でもう一度呼ぶと、待ち時間と
    生成予算を二重に使うだけなので、そのまま failed に回すための判定。
    """
    return err.code in GEMINI_OUTAGE_CODES and err.detail.startswith("全モデルで失敗")


def start_gemini_budget(seconds: float | None = None) -> None:
    """生成フェーズの締切を今から張る（`main()` が台本生成の直前に呼ぶ）。"""
    global _GEMINI_DEADLINE
    budget = gemini_budget_sec() if seconds is None else float(seconds)
    _GEMINI_DEADLINE = time.monotonic() + budget if budget > 0 else 0.0


def reset_gemini_budget() -> None:
    global _GEMINI_DEADLINE
    _GEMINI_DEADLINE = 0.0


def gemini_budget_left() -> float | None:
    """予算の残り秒（無制限なら None）。"""
    if _GEMINI_DEADLINE <= 0:
        return None
    return _GEMINI_DEADLINE - time.monotonic()

# プロセス内で「実際に通ったモデル」を覚える（要求モデル → 使用モデル）。
# 1 枠は分割生成で 5〜7 回 Gemini を呼ぶため、毎回 503 を踏み直さないようにする。
_MODEL_SWITCHES: dict[str, str] = {}


def gemini_model_chain(requested: str) -> tuple[str, ...]:
    """要求モデル＋代替モデルの並び（重複なし・要求モデルが先頭）。

    `GEMINI_MODEL_FALLBACKS` 環境変数があればそれを使う（カンマ区切り）。
    空要素・重複は落とし、要求モデルが空なら既定モデルを使う。
    """
    extra = [
        name.strip() for name in env("GEMINI_MODEL_FALLBACKS").split(",") if name.strip()
    ]
    ordered: list[str] = []
    for name in [requested or DEFAULT_GEMINI_MODEL, *(extra or GEMINI_MODEL_FALLBACKS)]:
        if name and name not in ordered:
            ordered.append(name)
    return tuple(ordered)

SYSTEM_HINTS = "出力は JSON オブジェクト1つだけ。前後に説明文・見出し・コードフェンスを付けない。"


def density_target(duration: float) -> tuple[int, int]:
    """枠の長さから、確保したい行数（下限・上限）を出す（**検査と詰め先**用）。

    「何秒に 1 行か」から逆算する（30 分枠で 310〜340 行・60 分枠で 620〜680 行）。
    以前は 1.3 行/分（60 分で 78 行）だったが、実測では 133 行でも
    「11 行喋って 4〜5 分黙る」山になり、体感は無言の連続だった。
    行数がそのまま会話の密度になるので、行ではなく秒で指定する
    （2026-12 のプロンプト改訂で 15〜25 秒 → 2026-12-10 に 12〜20 秒
    ＝180〜300 行 → 2026-12-12 に 4〜10 秒＝250〜300 行 → 2026-12-13 に
    **5.81／5.29 秒（平均 5.5 秒）＝310〜340 行**。30 分枠の下限 310 行が 5.81 秒/行、
    上限 340 行が 5.29 秒/行。下限は切り上げ・上限は切り捨てなので、
    どちらも「その行数以上／以下」の意味を保つ）。
    """
    duration = max(60.0, float(duration))
    low = max(4, int(math.ceil(duration / LINE_INTERVAL_MAX_SEC)))
    high = max(low + 10, int(duration / LINE_INTERVAL_MIN_SEC))
    return low, high


def pacing_target(duration: float, profile: str = "normal") -> tuple[int, int]:
    """自然なペースで喋ったときの行数の目安（下限・上限）。

    `density_target()` は「30 分 310〜340 行」の詰めた目安で、プロンプトで
    その数字を名指しするとモデルが**行数を合わせるために話題を撒く**
    （実測 20261212-214546: 話題の島 92%・戻り 82 回・「そういえば」9 回）。
    こちらは 1 行 5.5〜8.5 秒（平均 7.5 秒）の結果として自然に収まる行数で、
    プロンプトの目安と追記の判断にだけ使う（検査のしきい値は変えない）。
    normal は 30 分枠で 200〜240 行・15 分で 100〜120 行。

    `profile="quiet"`（深夜）は 1 行 8〜11 秒（平均 9.5 秒）へ広げ、
    30 分枠で 164〜225 行にする（声数を減らし、間を長めに取る）。
    """
    duration = max(60.0, float(duration))
    dense_sec, sparse_sec = scene_pace_line_sec(profile)
    low = max(4, int(math.ceil(duration / sparse_sec)))
    high = max(low + 10, int(duration / dense_sec))
    return low, high


def thin_floor(duration: float, profile: str = "normal") -> int:
    """「ほぼ無音」とみなす行数の下限（`density_target` × プロファイル別の比率）。

    normal は従来どおり密度の目安の半分（30 分 310 行 -> 155 行）。
    quiet は行数が少ない前提なので 0.4（30 分 310 行 -> 124 行）に下げる。
    通知・ログの `is_thin_script()` と `script_quality_blockers()` が共有する。
    """
    floor, _ceiling = density_target(duration)
    ratio = scene_thin_floor_ratio(profile)
    return max(1, int(floor * ratio))


def coverage_min(profile: str = "normal") -> float:
    """発話量（発話秒 ÷ 枠）の下限。quiet は 6%、normal は 8%。"""
    return scene_coverage_min(profile)


def density_quota(duration: float, scale: float = 1.0) -> tuple[int, int]:
    """`density_target()` に「頼む量の補正」を掛けた行数（範囲ごとの指示用）。

    実測 2026-12-13（gemini-3.1-flash-lite・30 分枠）: 範囲 780 秒に「126 行以上
    （目標 137 行）」と頼むと 108〜109 行しか返らず、作り直しても 108 行だった。
    間隔の中央値も 8.35 秒（指示は 5.8 秒）で、**下限をそのまま頼むと 2 割ほど
    足りない**。そこで範囲の指示だけ `CHUNK_QUOTA_SCALE` 倍に上乗せして頼む
    （下限は切り上げ・上限は切り捨て。枠全体の目安 `density_target()` は変えない）。
    """
    low, high = density_target(duration)
    if not scale or scale == 1.0:
        return low, high
    scaled_low = max(4, int(math.ceil(low * scale)))
    scaled_high = max(scaled_low + 10, int(math.floor(high * scale)))
    return scaled_low, scaled_high


def timeline_hint(
    duration: float,
    start: float = 0.0,
    end: float | None = None,
    quota_scale: float = 1.0,
    profile: str = "normal",
) -> str:
    """`t` の置き方の指示（「喋る→数分黙る」山を作らせない）。

    実測: gemini-3.5-flash-lite は 1 時間枠に対して
      - 25 行を t=12〜135 秒へ固める（残り 57 分が無音）
      - 133 行を「11 行 + 277 秒の無音」の 10 山に分ける
    といった返し方をするため、**間隔と無音の上限を秒数で指定**する。長い枠は
    `episode_plan` で「本編 + ショートエピソード」に分けて作らせ、この関数は
    範囲指定（start/end）も受ける。

    2026-12-13: 行数の下限（「必ず N 行以上」）を外した。数字を名指しすると
    モデルが行数を合わせるために短い相槌と話題の種を撒き、話題の島を作る
    （実測 20261212-214546: 島 92%）。行数は `pacing_target()` の目安として
    添えるだけにし、足りないときは間隔を広げさせる。`quota_scale` は呼び出し側の
    互換のために残している（行数を名指ししないため現在は未使用）。
    """
    _ = quota_scale
    duration = max(60.0, float(duration))
    start = max(0.0, min(float(start), duration))
    end = duration if end is None else max(start + 60.0, min(float(end), duration))
    span = max(60.0, end - start)
    low, high = pacing_target(span, profile)
    pace_min, pace_max, pace_hard_max = scene_pace_interval(profile)
    pace_mean = scene_pace_mean(profile)
    silence_min, silence_max = _silence_range(pace_min, pace_max)
    silence_note = (
        f"1 行の発話が 2〜5 秒あるので、**無言は {silence_min}〜{silence_max} 秒**になる。"
        if profile == "normal"
        else "1 行の発話が 2〜5 秒あるので、無言はそのぶん短くなる。"
    )
    lines = [
        "【タイムコード（最重要）】",
        f"- lines[].t と se[].t は枠の先頭からの絶対秒。t は {start:.0f}〜{end:.0f} 秒に置く。",
        "- 会話はずっと続いているように置く。数分の無言を作らない"
        "（長い無言は「放送が止まった」ように聞こえる）。",
        f"- 行の間隔（1 行の頭から次の行の頭まで）は {_fmt_sec(pace_min)}〜"
        f"{_fmt_sec(pace_max)} 秒前後（平均 {pace_mean:.1f} 秒）。"
        + silence_note
        + f"{_fmt_sec(pace_hard_max)} 秒を超える無言を作らない。"
        "同じ秒数を続けず、テンポよくばらつかせる。",
        "- 行数はこの間隔の**結果**。数字を合わせるために間を詰めたり、話題を足したりしない"
        f"（{span:.0f} 秒なら {low}〜{high} 行が自然。行数より間と話の続きを優先する）。",
        f"- 1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字（平均 {LINE_CHARS_TYPICAL} 文字・発話 2〜5 秒）。"
        "長い独白や説明台詞を作らず、短い掛け合いで進める。",
        "- 1 行は 1〜2 文まで。1 文目で直前の行に必ず応答し（受け・感想・聞き返し）、"
        "2 文目は 1 文目の補足・共感・展開にとどめる"
        "（3 文以上・2 文目で別の話題に飛ばさない）。",
        "- 1 語だけの相槌（「はい。」「うん。」「そう。」）は 1 往復に 1 行まで。"
        f"短い行を続けず、相手の言葉を受けて {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字で返す"
        "（別れの挨拶も 1 人 1 行だけ）。",
        "- 行数が足りないときは、行を足すのではなく、6 秒以上あいた箇所の `t` の間隔を "
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒へ広げる"
        "（新しい話題を足さない・同じ台詞の言い直しは禁止）。",
        f"- {PROMPT_SFX_GAP_SEC:.0f} 秒以上空く行間には、効果音の総数上限"
        "（【効果音の置き方】の個数）を超えない範囲で、間に効果音を 1 つ置く"
        "（無音を効果音で埋める。上限に達している枠は無言のままでよい）。",
        "- 「間」は「……」だけの行ではなく、`t` の間隔と効果音で作る。"
        "「……」だけの行は書かない（記号で行数を作らない。話題を切り替える行は行頭に"
        "「……」を付けてよい）。",
        f"- 最初の行は {start + 5:.0f}〜{start + 15:.0f} 秒、最後の行は "
        f"{end - 45:.0f}〜{end - 10:.0f} 秒あたりに置く"
        "（最後の一言が終わったあとは、退店の効果音と静かな余韻だけにする）。",
        "- 話題は範囲の中で **1 つ**。切り替えてよいのは範囲内で 1 回まで。"
        "**A→B→A の話題ピンポン**（別の話題を出して、すぐ元の話題へ戻る）をしない。"
        "切り替えるときは行頭に「……」（例：「……それでね、」）を付け、"
        "前の話題と関連する話題へ移る。切り替えでも長く黙らない。",
        "- 話が尽きたら、新しい話題を足さず、同じ話題の具体（場面・物・相手の言葉・"
        "昔の出来事）へ戻る（話題そのものを往復させない）。会話の往復（相手の返事・相槌）は必ず入れるが、"
        "同じ台詞を言い直して尺を埋めない。",
        "- se は枠全体に散らし、同じ効果音を続けて置かない（金属音の連打は耳につく）。",
        "- 枠の終わりを記号や情景の呟きで終えない。退店するなら「最後の一言 → "
        "`chair_pull` → `footsteps` → `door_open` → `door_close`」の順で閉めて終える"
        "（`door_open` は入店の音。閉まる音で締める。`door_bell` は場面転換専用）。",
    ]
    if start > 0 or end < duration:
        lines.insert(
            2,
            f"- 今回は枠の一部（{start:.0f}〜{end:.0f} 秒 / {span / 60:.1f} 分）だけを作る。"
            "この範囲の外は作らない（他の範囲は別に作る）。",
        )
    return "\n".join(lines)


def chunk_windows(duration: float) -> list[tuple[float, float]]:
    """枠を `CHUNK_MINUTES` ずつに分けた時間枠の一覧を返す（`--no-episodes` 用）。

    1 回の生成で枠ぶんを作らせると「喋る→数分黙る」山になるため分けて作らせ、
    あとで 1 本の台本にまとめる（30 分枠で 2 分割）。既定は `episode_plan` の
    「本編 + ショートエピソード」で、こちらは従来の等分割へ戻すときだけ使う。
    """
    duration = max(60.0, float(duration))
    count = max(1, min(CHUNK_MAX, int(round(duration / 60.0 / CHUNK_MINUTES))))
    step = duration / count
    windows = [(round(i * step, 2), round((i + 1) * step, 2)) for i in range(count)]
    windows[-1] = (windows[-1][0], round(duration, 2))
    return windows


def episode_plan(
    duration: float, seed: str = "", short_count: int | None = None
) -> list[tuple[float, float, str, int, int]]:
    """枠を「本編 + ショートエピソード」の並びへ分ける。

    戻り値は `[(start, end, kind, index, total), ...]`（時刻順・隙間なし）。
    `kind` は `"major"`（本編。続き物として書く）か `"short"`（独立した小話）。

    並べ方は**枠（seed）ごとに決まる**（同じ枠を作り直しても同じ並び）。
    ショートは本編と本編の**あいだ**にだけ差し込み、枠の先頭と最後には置かない
    （最後は退店で締めるため。先頭は店内の空気を見せるため）。

    例（30 分・ショート 5 分 × 1 本）:
        本編 0-750 / ショート 750-1050 / 本編 1050-1800
    """
    span = max(60.0, float(duration))
    if span < EPISODE_MIN_DURATION:
        return [(0.0, round(span, 2), "major", 1, 1)]

    # `hash()` はプロセスごとに変わるので、安定した種を作る
    digest = hashlib.sha256(f"episode:{seed}:{int(span)}".encode("utf-8")).hexdigest()
    rng = random.Random(int(digest[:12], 16))

    explicit_shorts = generation_short_count(short_count)
    want = (
        int(explicit_shorts)
        if explicit_shorts is not None
        else max(1, int(round(span * EPISODE_SHORT_SHARE / EPISODE_SHORT_SEC)))
    )
    want = max(0, want)
    short_len = round(rng.uniform(EPISODE_SHORT_MIN_SEC, EPISODE_SHORT_MAX_SEC), 2)
    # ショートで埋めすぎない（枠の 35% まで）。本編が 1 本も残らない並びにしない
    want = min(want, max(1, int(span * 0.35 // short_len)))
    short_len = min(short_len, max(EPISODE_SHORT_MIN_SEC, span * 0.35 / max(want, 1)))

    major_total = span - want * short_len
    # 1 回の生成で受け持つ長さ（既定 15 分。`GENERATION_SEGMENT_MINUTES` で広げられる）
    major_max_sec = generation_segment_minutes() * 60.0
    major_count = max(1, int(math.ceil(major_total / major_max_sec)))
    major_len = major_total / major_count

    # ショートを差し込む「本編の間」をランダムに選ぶ（端＝先頭・最後には置かない）
    per_gap = [0] * max(1, major_count - 1)
    gaps = list(range(len(per_gap)))
    if want and gaps:
        picks = rng.sample(gaps, k=min(want, len(gaps)))
        for gap_index in picks:
            per_gap[gap_index] += 1
        for _ in range(want - len(picks)):
            per_gap[rng.choice(gaps)] += 1

    plan: list[tuple[float, float, str, int, int]] = []
    cursor = 0.0
    short_index = 0
    for major_index in range(1, major_count + 1):
        end = cursor + major_len
        plan.append((round(cursor, 2), round(end, 2), "major", major_index, major_count))
        cursor = end
        if major_index <= len(per_gap):
            for _ in range(per_gap[major_index - 1]):
                short_index += 1
                end = cursor + short_len
                plan.append((round(cursor, 2), round(end, 2), "short", short_index, want))
                cursor = end

    # 端数の丸めは最後の本編へ寄せる（枠の終わり = 退店のタイミングを動かさない）
    last = plan[-1]
    plan[-1] = (last[0], round(span, 2), last[2], last[3], last[4])
    return plan


def episode_hint(
    kind: str,
    index: int,
    total: int,
    start: float,
    end: float,
    previous_tail: str = "",
    segments_total: int = 1,
    position: int = 1,
    is_last: bool = False,
    main_cast: list[str] | None = None,
) -> str:
    """分割生成の「何本目か・前後のつながり」を指示する。

    15 分ごとに場面を完結させると「全員退店 → 同じ組が再入店」になる
    （実測 2026-12-07T11:00 は t=935 で退店、t=994 から再開）。範囲の境目でも
    席を立たせず、会話の途中として次へ渡す。

    さらに 2026-12 からは、枠を「本編」と「ショートエピソード」に分けている
    （`episode_plan`）。**ショートは独立した小話**として書き、前後を締めない。

    `main_cast` は本編の組（`chunk_speakers()` が直近の本編から拾った 2〜3 人）。
    本編の範囲へは「この組だけで話す」と名指しし、ショートへは「この組は使わない」
    と渡す。範囲ごとに組を選び直すと、境目で入店の音の無いまま別の組が喋り出す
    （実測 2026-12-13 の 30 分デバッグ smoke-31: `[WARN] group_swap=1` が t=1172 で、
    `soft_woman`/`young_man` の会話が `office_man`/`plain_woman` に入れ替わった）。
    """
    span = max(0.0, end - start)
    label = "本編" if kind == "major" else "ショートエピソード"
    head = [
        "【この範囲の担当】",
        f"- 全 {segments_total} 範囲中の {position}/{segments_total}（{label} {index}/{total}）。"
        f"{start:.0f}〜{end:.0f} 秒だけを作る。",
    ]
    if kind == "short":
        head += [
            f"- 約 {span / 60:.0f} 分の**ショートエピソード**。前後とは切り離した小さな話題を"
            "1 つだけ書く（本編の続きにしない）。",
            "- 話すのは**別の席の別の組**。前の範囲の最後に出ていた人物は避け、cast から 2 人を選ぶ。"
            "最初の行の `lines[].present` にその 2 人だけを入れる（本編の組を在席にしない）。",
            "- 入店・退席の効果音（`door_open` / `door_close` / `chair_pull` / `footsteps`）は"
            "機械側で窓の前後に置く。モデルは出力しない。`door_bell` / `exit_sequence` も"
            "場面転換専用なので出力しない。",
            "- 始まりは店内の空気や今の話題の余韻から自然に入り、終わりは短く余韻を残して本編へ戻す。",
            "- 2 人（選んだ組）の掛け合いにする（1 行ごとに話者を交代し、"
            "同じ人が 2 行以上続けて話さない）。"
            "1 人の独白・情景の説明だけで尺を埋めない。",
            "- 締めの挨拶で終わらせない（「それでは」「おやすみ」「またね」「お疲れ様」「また今度」を"
            "最後の行にしない）。最後の行も会話の途中でよい。",
            "- この範囲の終わりに数秒でも無言を作らない（最後の行は範囲の終わり 10 秒前まで）。",
            "- 店の外へ出ない。会計・帰り道・ドアの開閉は書かない。",
        ]
        main_names = [str(item).strip() for item in (main_cast or []) if str(item).strip()]
        if len(main_names) >= 2:
            # 本編の組を避けさせる（「別の組」だけだと、前の範囲の組をそのまま
            # 使い回すことがある。避ける名前を名指ししたほうが確実）。
            head.append(
                f"- 前の本編で話していた {', '.join(main_names)} は使わない"
                "（別の席の組にする。cast は共通なので、その中から 2 人を選ぶ）。"
            )
    else:
        cast_names = [str(item).strip() for item in (main_cast or []) if str(item).strip()]
        # 本編の組を範囲へ固定する指示（2 人以上いるときだけ）。
        cast_line = (
            f"- この範囲の組（本編の席）: **{', '.join(cast_names)}**"
            f"（{len(cast_names)} 人）。範囲の頭から"
            "終わりまでこの組だけで話す（別の人物を席に足さない・組を入れ替えない・"
            "範囲の途中で席を立たせない）。"
            if len(cast_names) >= 2
            else ""
        )
        # 実測 2026-12-13: 「この範囲の終わりで会話を締めない」だけでは、最後の
        # 範囲が 27 行しか返らなかった（退店・挨拶を書かないと明示すると 118 行）。
        # 締めの指示は base_prompt 側にもあるため、範囲の指示で**上書き**する。
        close_line = (
            "- この範囲が枠の最後。**別れの挨拶・退店・会計は枠全体で書かない**。"
            "最後の 90 秒も通常の会話を続け、最後の 1〜2 行で【終わり方（場面転換）】の"
            "指定どおり動作の効果音（1〜2 個）と間で締める（ドアの開閉・ドアベルは機械側が置く）。"
            if is_last
            else "- この範囲は枠の**途中**。退店（door_open / door_close / footsteps）・会計・"
            "別れの挨拶（「またね」「お疲れ様」「ありがとう」「また来ます」）・"
            "「最後に」「そろそろ帰ろう」は書かない（最後まで普通の会話を続ける）。"
        )
        head += [
            "- 同じ店・同じ席・同じ会話の続きとして書く（毎回あいさつから始め直さない）。",
            "- 同じ人が長く語り続ける独白にしない（1 行ごとに話者を交代し、"
            "同じ人が 2 行以上続けて話さない。相手の相槌・"
            "質問・言い換えを必ず挟む。読書・書き物・スマホなど手元の作業に没頭する"
            "時間を、情景の説明だけで埋めない）。",
            "- この範囲の話題は **本題を 1 つ**に絞って深く話す（前の範囲の続きなら同じ本題のまま）。"
            "脱線は 2〜4 行で必ず本題へ戻し、別の話題に切り替えるのは範囲内で 1 回まで。"
            "別の話題を出してすぐ本題へ戻る（A→B→A）ことはしない。",
            f"- `plan_hint` の時間配分（0〜{span / 60:.0f} 分）は**枠全体**の設計。"
            "この範囲では範囲の頭を 0 分として、導入 8% → 本題 67% → 余韻 17% → "
            "締め 8%（最後の範囲だけ）で読む。",
            # 実測 2026-12-13 の 30 分デバッグ smoke-31: 「そういえば」で始める話題の
            # 転換が 4 か所あり、どれも直前の「間」も効果音も無かった（`[WARN]
            # switch_pause=4` / `[WARN] topic_switch=… per_hour=10.0`）。本題を 1 つに
            # 絞る約束なので、その場で別の話題を始めさせない。
            "- 「そういえば」「話は変わるけど」で**別の話題を始めない**（本題の中の具体・"
            "相手の言葉・店内の変化へ戻す。話題を切り替えるのは範囲内で 1 回まで）。",
            # base_prompt v13 は「8 往復ほど」「脱線は 1 回」「本題 1 つ」を指示する。
            # 分割生成では範囲ごとに 1 話題・同じ組で書かせるため、時間配分と組の
            # 入れ替えだけをここで**明示的に上書き**する（両方が効くと、範囲の途中で
            # 小話を区切って話題の島を作る。実測 20261212-214546）。
            "- base_prompt の「8 往復ほど」「脱線は 1 回」「話題は本題 1 つ」は、"
            "**この範囲でもそのまま守る**（往復数は目安。届かないときに行や話題を足さない）。"
            "base_prompt の「30 分の時間配分」「組を 2〜3 回入れ替える」"
            "「15 分ごとの新しい小話」は、**この分割生成には使わない**。"
            "この範囲は 1 本の会話として書き、席・組・本題を範囲の中で変えない"
            "（範囲の境目でも退店しない）。",
            # base_prompt の 3 人枠の指示（2 人で始めて途中で 3 人目が合流）は、
            # 分割生成では「範囲の途中で `present` が増える」＝入店音の無い
            # 3 人目（実測 2026-12-13 の 13:30 は 18:06 に 3 人目が参加）を作る。
            "- base_prompt の「3 人：2 人で始めて途中で 3 人目が合流してもよい」も、"
            "**この分割生成では使わない**。3 人で話す枠は範囲の頭から 3 人を席に置き、"
            "`lines[].present` と入店の合図（door_open / chair_pull / footsteps）を"
            "範囲の最初の 10 秒にまとめる（範囲の途中で席を増やさない）。",
            close_line,
            "- 範囲の頭から終わりまで会話を途切れさせない（最後の行まで普通の会話を続ける）。",
            "- 退店（door_open / door_close）と別れの挨拶は枠に書かない（場面転換の合図は機械側が"
            "枠末に置く）。途中で全員を店の外へ出さない。"
            "出て行った組を次の範囲で席に戻さない（戻すと「退店したのに話している」になる）。",
            "- ショートエピソードを挟んだ前後でも、席も話題も続いたまま戻る（挟まった小話は忘れてよい）。"
            "戻った最初の行の `present` は本編の組へ戻す（小話の組を在席にしない）。",
        ]
        if cast_line:
            head.append(cast_line)
        if len(cast_names) == 1:
            # 出演 1 人の枠で「2 人の会話」を書かせると、居ない相手の返事を同じ
            # 話者に割り当てる（実測 2026-12-14 の 05:00 は「明日の予定、何かあるの？」
            # のような相手前提の行が並んだ）。
            head.append(
                "- この枠の出演は 1 人。相手の返事・相槌を自分の行に書かない"
                "（居ない相手に問いかけない）。独白は短く区切り、間と店内の気配で運ぶ。"
            )
    head += [
        "- sceneNote と cast / attributes は枠で統一する。人数は固定しないが、cast 候補は増やさない。",
    ]
    if previous_tail:
        head.append(
            "- 直前の本編の最後（この続きから書く。同じ人物・同じ話題の途中として扱う）:"
        )
        head.append(f"  {previous_tail}")
    if kind == "major" and index <= 1 and start <= 0.01:
        head.append("- この範囲が枠の冒頭。店内の空気が伝わる短い情景から始める。")
    return "\n".join(head)


def chunk_hint(
    index: int, total: int, start: float, end: float, previous_tail: str = ""
) -> str:
    """（旧）等分割の担当指示。`--no-episodes` のときの並びに使う。

    戻り値は本編（`episode_hint("major", ...)`）と同じ文面。
    """
    return episode_hint(
        "major",
        index,
        total,
        start,
        end,
        previous_tail,
        segments_total=total,
        position=index,
        is_last=index >= total,
    )




def chunk_tail(raw: object, limit: int = 3) -> str:
    """チャンクの最後の数行を、次のチャンクへ渡す「続き」の手がかりにする。"""
    if not isinstance(raw, dict):
        return ""
    lines = [item for item in (raw.get("lines") or []) if isinstance(item, dict)]
    lines.sort(key=lambda item: to_float(item.get("t"), 0.0))
    tail = []
    for item in lines[-limit:]:
        text = str(item.get("text") or "").strip()
        if text:
            tail.append(f"{item.get('speaker_id')}: {text}")
    return " / ".join(tail)


def chunk_speakers(raw: object, limit: int = 2) -> list[str]:
    """チャンクの「組」＝よく喋っている話者を、初出順のまま `limit` 人まで返す。

    `episode_hint()` の `main_cast` に渡して、次の本編の範囲へ「この組で書く」と
    名指しするために使う（ショートへは「この組は使わない」と渡す）。範囲ごとに
    組を選び直すと、境目で入店の音の無いまま別の組が喋り出す（実測 2026-12-13 の
    30 分デバッグ smoke-31: `[WARN] group_swap=1`（t=1172）で `soft_woman`/`young_man`
    の会話が `office_man`/`plain_woman` に入れ替わった）。
    """
    counts: dict[str, int] = {}
    order: list[str] = []
    lines = raw.get("lines") if isinstance(raw, dict) else None
    for item in lines or []:
        if not isinstance(item, dict):
            continue
        speaker = str(item.get("speaker_id") or "").strip()
        if not speaker:
            continue
        if speaker not in counts:
            order.append(speaker)
            counts[speaker] = 0
        counts[speaker] += 1
    ranked = sorted(order, key=lambda name: -counts[name])
    return ranked[: max(0, int(limit))]


CHUNK_BOUNDARY_FAREWELL_SEC = 60.0  # 範囲の境目の手前、この秒数を「締め」とみなす
CHUNK_BOUNDARY_MIN_TERMS = 1  # 別れの挨拶がこれ以上あれば「締めてしまった」とみなす


def trim_chunk_boundary_farewells(
    lines: list[dict], windows: list[tuple]
) -> tuple[list[dict], int]:
    """分割生成の境目で、前の範囲が締めてしまった別れの挨拶を落とす。

    `episode_hint()` は「範囲の途中で退店・別れの挨拶を書くな」と指示するが、
    モデルは範囲の終わりで締めてしまうことがある（15 分ごとに場面を完結させると
    「全員退店 → 同じ組が再入店」になる。2026-12-07T11:00 の実測）。境目の手前
    `CHUNK_BOUNDARY_FAREWELL_SEC` 秒に別れの挨拶が `CHUNK_BOUNDARY_MIN_TERMS` 行以上
    あれば、その範囲は締めているとみなして、挨拶と締めの一言を落とす。

    ショートエピソードの境目は触らない（入退店の音を伴う本物の出入り）。
    """
    if not lines or len(windows) < 2:
        return lines, 0
    drop: set[int] = set()
    for index in range(1, len(windows)):
        prev = windows[index - 1]
        nxt = windows[index]
        prev_kind = str(prev[2]) if len(prev) > 2 else "major"
        next_kind = str(nxt[2]) if len(nxt) > 2 else "major"
        if "short" in (prev_kind, next_kind):
            continue
        boundary = float(nxt[0])
        zone = [
            (position, line)
            for position, line in enumerate(lines)
            if boundary - CHUNK_BOUNDARY_FAREWELL_SEC
            <= to_float(line.get("t"), 0.0)
            < boundary
            and str(line.get("text") or "").strip()
        ]
        terms = [
            to_float(line.get("t"), 0.0)
            for _position, line in zone
            if mid_farewell_term(line.get("text"))
        ]
        if len(terms) < CHUNK_BOUNDARY_MIN_TERMS:
            continue
        # 範囲の最後の行まで締めの言葉（挨拶・短い相槌）で終わっているときだけ落とす。
        # 最後が通常会話なら、前の行に挨拶が混ざっていても「締めた」わけではない
        # （会話の途中で「ありがとう」と言っただけの範囲を削らない）。
        if not mid_farewell_filler(zone[-1][1].get("text")):
            continue
        first = min(terms)
        for position, line in zone:
            if to_float(line.get("t"), 0.0) < first:
                continue
            if mid_farewell_filler(line.get("text")):
                drop.add(position)
    if not drop:
        return lines, 0
    kept = [line for position, line in enumerate(lines) if position not in drop]
    return kept, len(drop)


def merge_chunks(parts: list[dict], windows: list[tuple]) -> dict:
    """分割生成した範囲をつないで 1 つの台本にする（t は絶対秒に揃える）。

    `windows` は `(start, end)` でも `episode_plan()` の `(start, end, kind, ...)` でもよい
    （先頭 2 つだけを使う）。
    """
    lines: list[dict] = []
    se: list[dict] = []
    scene = ""
    cast: list = []
    attributes: dict = {}
    for raw, window in zip(parts, windows):
        start, end = float(window[0]), float(window[1])
        if not isinstance(raw, dict):
            continue
        if not scene and isinstance(raw.get("sceneNote"), str):
            scene = raw["sceneNote"]
        # 人数は枠内で増減してよい。各チャンクの cast / attributes を union する
        # （1 本目の cast だけで固定すると、途中参加の属性名が落ちる）。
        if isinstance(raw.get("cast"), list):
            for cast_id in raw["cast"]:
                if isinstance(cast_id, str) and cast_id and cast_id not in cast:
                    cast.append(cast_id)
        if isinstance(raw.get("attributes"), dict):
            for speaker_id, label in raw["attributes"].items():
                if isinstance(speaker_id, str) and isinstance(label, str) and label.strip():
                    attributes.setdefault(speaker_id, label.strip())
        chunk_lines = [item for item in (raw.get("lines") or []) if isinstance(item, dict)]
        # 範囲内の相対秒（0 始まり）で返ってきた場合は絶対秒へ直す
        span = end - start
        times = [to_float(item.get("t"), 0.0) for item in chunk_lines]
        relative = bool(times) and start > 0 and max(times) <= span + 1.0 and min(times) < start
        for item, t in zip(chunk_lines, times):
            entry = dict(item)
            entry["t"] = round(start + t, 2) if relative else t
            lines.append(entry)
        for item in raw.get("se") or []:
            if isinstance(item, dict):
                se.append(dict(item))
    # 範囲の境目で前の範囲が締めてしまった別れの挨拶を落とす（偽の退店の予防）。
    lines, _boundary_dropped = trim_chunk_boundary_farewells(lines, windows)
    return {
        "sceneNote": scene,
        "cast": cast,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


def _line_text_key(text: object) -> str:
    """行の重複を見るための正規化（句読点・空白・記号の差を無視する）。"""
    raw = str(text or "").strip()
    if not raw:
        return ""
    return re.sub(r"[\s、。,.!?！？…「」『』（）()\-—―~〜]", "", raw)


def sparse_gaps(
    lines: list[dict],
    duration: float,
    min_gap: float = PROMPT_INTERVAL_MAX_SEC,
    merge_lines: int = 0,
) -> list[tuple[float, float]]:
    """台詞が無い「内側の」区間（先頭より前・最後の行より後は除く）を広い順に返す。

    追記（`top_up_script()`）で行を入れてよい場所を渡すためのもの。冒頭の余白と
    締めの余韻（最後の行より後）は、わざと空けているので対象にしない。

    `merge_lines` を渡すと、**間の行がその数以下の隣どうしの区間を 1 つにまとめる**
    （`TOP_UP_WINDOW_MERGE_LINES`）。細かく分かれた区間をそのまま渡すと、追記が
    区間ごとに 1〜2 行ずつ別々の話題を書き、1 行おきに話題が入れ替わる
    （実測 2026-12-14 の 06:30）。まとめた区間は 1 本の会話として書かせる。
    """
    times = sorted(
        to_float(item.get("t"), 0.0) for item in lines if isinstance(item, dict)
    )
    if len(times) < 2:
        return []
    # 区間は `times` の添字で持つ（まとめるときに「間の行数」を数えるため）。
    spans: list[tuple[int, float, float]] = [
        (index, round(before, 1), round(after, 1))
        for index, (before, after) in enumerate(zip(times, times[1:]))
        if after - before >= max(1.0, float(min_gap))
    ]
    if not spans:
        return []
    if merge_lines > 0:
        merged: list[tuple[int, int, float, float]] = []
        for index, start, end in spans:
            if merged and index - merged[-1][1] - 1 <= merge_lines:
                first, _last, first_start, _end = merged[-1]
                merged[-1] = (first, index, first_start, end)
            else:
                merged.append((index, index, start, end))
        gaps = [(start, end) for _first, _last, start, end in merged]
    else:
        gaps = [(start, end) for _index, start, end in spans]
    gaps.sort(key=lambda pair: pair[1] - pair[0], reverse=True)
    return gaps


def top_up_prompt(
    meta: dict,
    duration: float,
    count: int,
    min_lines: int,
    max_lines: int,
    want: int,
    gaps: list[tuple[float, float]],
    profile: str = "normal",
) -> str:
    """行数が足りない台本へ「追加の行だけ」を書かせる指示（既存の行は触らせない）。"""
    pace_min, pace_max, _hard = scene_pace_interval(profile)
    pace_mean = scene_pace_mean(profile)
    lines = [item for item in (meta.get("lines") or []) if isinstance(item, dict)]
    lines.sort(key=lambda item: to_float(item.get("t"), 0.0))
    cast = [str(item) for item in (meta.get("cast") or []) if isinstance(item, str)]
    attributes = meta.get("attributes") if isinstance(meta.get("attributes"), dict) else {}
    head = [
        "深夜のカフェの会話台本を書いている。いまの台本は行数が足りない。",
        "**追加する行だけ**を JSON で返す（既存の行は書き換えない・言い直さない）。",
        "",
        "【いまの状態】",
        f"- {duration:.0f} 秒の枠に {count} 行（目安 {min_lines}〜{max_lines} 行）。"
        f"あと {want} 行ほど足す。",
        f"- 出演: {', '.join(cast) if cast else '（下の台詞と同じ話者）'}",
    ]
    if attributes:
        head.append(
            "- 人物: "
            + " / ".join(
                f"{speaker_id}={str(label).strip()}"
                for speaker_id, label in attributes.items()
                if str(label).strip()
            )
        )
    scene = str(meta.get("sceneNote") or "").strip()
    if scene:
        head.append(f"- 場面: {scene}")
    # 人物ごとの直近の台詞を「口調の見本」として渡す。追記は既存の流れから
    # 切り離されて生成されるため、これが無いと敬語/タメ口や一人称が途中で
    # 揺れる（実測 2026-12-15 の office_man はタメ口→敬語へ変わった）。
    style_rows: list[str] = []
    tone_styles = speaker_tone_styles(lines, cast)
    for speaker_id in cast[:4]:
        candidates = [
            item
            for item in lines
            if str(item.get("speaker_id") or "").strip() == speaker_id
            and str(item.get("text") or "").strip()
            and not is_pause_text(item.get("text"))
            and not farewell_term(item.get("text"))
        ]
        # 優勢な口調が分かっている話者は、その口調の台詞だけを見本にする。
        # 直近 2 行がたまたま反対の口調だと、追記が見本に引っ張られて揺れる
        # （実測 2026-12-15: office_man の本体は敬語 69% なのに、直近の
        # タメ口 2 行を渡した枠で追記が 83% タメ口になった）。
        style = tone_styles.get(speaker_id)
        if style == "polite":
            styled = [item for item in candidates if top_up_polite_hit(item.get("text"))]
            if styled:
                candidates = styled
        elif style == "casual":
            styled = [
                item for item in candidates if not top_up_polite_hit(item.get("text"))
            ]
            if styled:
                candidates = styled
        samples = candidates[-max(1, int(TOP_UP_STYLE_LINES)) :]
        if not samples:
            continue
        sample_text = " / ".join(
            f"「{str(item.get('text') or '').strip()[:TOP_UP_CONTEXT_CHARS]}」"
            for item in samples
        )
        if style == "polite":
            note = "（敬語寄り：です・ます調を保つ）"
        elif style == "casual":
            note = "（タメ口寄り：です・ます調へ切り替えない）"
        else:
            note = ""
        style_rows.append(f"{speaker_id}: {sample_text}{note}")
    if style_rows:
        head.append("- 口調の見本（既存の話し方・敬語/タメ口・一人称を変えない）:")
        head += [f"  - {row}" for row in style_rows]
    head += ["", "【入れてよい場所（この区間の中の絶対秒だけ）】"]
    # 区間の両端にいる話者と**その台詞の頭**を添える（追記の行が「前の話者の
    # 続き」になって同話者の連続・噛み合わない返事になるのを防ぐ。実測
    # 2026-12-13 の 5 分デバッグは、2 人枠の A→(追記)→B の隙間で 8〜9 か所が
    # 同話者の連続になった。台詞の頭も渡すのは**話題**を合わせるため。30 分
    # デバッグでは区間の前後と無関係な「ケーキ」の話を追記が持ち込んだ）。
    by_time = {round(to_float(item.get("t"), 0.0), 1): item for item in lines}

    def neighbor(when: float, skip_farewell: bool = False) -> str:
        item = by_time.get(round(when, 1))
        if not isinstance(item, dict):
            return ""
        speaker = str(item.get("speaker_id") or "").strip()
        text = str(item.get("text") or "").strip().replace("\n", " ")
        # 別れの挨拶を「次は …」として渡すと、追記がその続き（偽の別れ）を
        # 書きやすい。直後が別れなら、境界の台詞としては渡さない。
        if skip_farewell and farewell_term(text):
            return ""
        if len(text) > TOP_UP_CONTEXT_CHARS:
            text = text[:TOP_UP_CONTEXT_CHARS] + "…"
        if speaker and text:
            return f"{speaker}「{text}」"
        return speaker

    for start, end in gaps[:8]:
        before = neighbor(start, skip_farewell=True)
        after = neighbor(end, skip_farewell=True)
        ends = [
            part
            for part in (
                f"前は {before}" if before else "",
                f"次は {after}" if after else "",
            )
            if part
        ]
        note = f"。{' / '.join(ends)}" if ends else ""
        # この区間の**直前の 4 行**を添える（全体の最終 4 行を渡すと、どの区間でも
        # 「別れの挨拶の続き」を書かせてしまう。実測 2026-12-14 の最終 4 行は
        # 1646 / 1671 / 1698 秒の別れで、全 gap の追記が偽の別れになっていた）。
        prior = [
            item
            for item in lines
            if to_float(item.get("t"), 0.0) < start
            and str(item.get("text") or "").strip()
            and not farewell_term(str(item.get("text") or ""))
        ][-max(1, int(TOP_UP_CONTEXT_LINES)) :]
        if prior:
            prior_text = " / ".join(
                f"[{to_float(item.get('t'), 0.0):.0f}] {item.get('speaker_id')}: "
                f"{str(item.get('text') or '').strip()[:TOP_UP_CONTEXT_CHARS]}"
                for item in prior
            )
            note += f"。この区間の直前の流れ（この続きとして自然につなぐ）: {prior_text}"
        # 区間の中に既にある行を数え、**この区間へ入れる行数**を名指しする。
        # 「区間ごとに 4〜6 行ずつ」だけだと、長い区間を 1 人だけで何十行も
        # 埋めてしまう（実測 2026-12-14 の 07:00 は 1 人が 92 行・374 秒続いた）。
        inside = sum(1 for item in lines if start < to_float(item.get("t"), 0.0) < end)
        room = max(1, int(round((end - start) / pace_mean)) - inside)
        head.append(
            f"- {start:.0f}〜{end:.0f} 秒（{end - start:.0f} 秒あいている{note}。"
            f"ここに {room} 行ほど）"
        )
    if not gaps:
        if profile == "normal":
            head.append("- 無い（既存の行の合間へ 8.5〜10 秒おきに薄く入れる）")
        else:
            head.append(
                f"- 無い（既存の行の合間へ {_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒おきに薄く入れる）"
            )
    head += [
        "",
        "【書き方】",
        "- 返す形式: {\"lines\":[{\"t\":秒,\"speaker_id\":\"...\",\"text\":\"...\"}]}"
        "（se・sceneNote は返さない）。",
        f"- 返す行数: **{want} 行**（{want} 行に満たない場合は、書けるだけ返す）。",
        f"- 1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字。",
        "- 1 行は 1〜2 文まで。1 文目で直前の行に応答し、"
        "2 文目は 1 文目の補足・共感・展開にとどめる（3 文以上にしない）。",
        "- 上の区間を**それぞれ 1 本の会話**として埋める（区間ごとに、示した行数まで。"
        "1 つの区間だけに固めない）。",
        "- 1 行ごとに会話を進める（問いかけ・相手の返事・相手の言葉を受けた具体）。"
        "**話題は変えない**（いま出ている話題の中の具体を深掘りする）。",
        "- 数を埋めるための相槌の連続・天気や気温の観察だけの行は書かない"
        "（同じ観察・同じ言い回し・同じ具体を 2 回書かない）。",
        "- **1 つの区間の中で話題を 2 つ同時に進めない**（前の行を受けて、その話題の"
        "具体へ進む。1〜2 行おきに別の話題へ飛ばない）。",
        "- 動作や情景の説明だけの行（「〜する。」「〜しながら。」）は書かない"
        "（必ず誰かの発話にする）。",
        "- 追加する行は、**区間の直前の行の話題の続き**にする（注文・持ち物・予定・"
        "店内の変化・相手の近況を、その話題の側から話す）。新しい話題・別の話題へ"
        "移らない（台本のどこかに出た別の話題を持ち込まない）。",
        "- 喋るのは、その区間の前後に居る人だけ（`前は …` / `次は …` の人物）。"
        "入店・席を譲る音が無いので**新しい人物を出さない**。",
        # 2026-12-15 の 30 分デバッグ（追記 159 行）で出た崩れを抑える制約。
        # base_prompt と同じ世界観・口調・本題の約束を、追記の指示にも明示する。
        "- 舞台は常に「カフェ メアリー」の**店内のみ**。店外・帰り道・自宅・路上へ"
        "場面を移さない（歩きながら・夜道・外出先の話にしない）。"
        "窓の外は雨・灯り・人の気配の軽い言及までにとどめる。",
        "- 人物ごとの口調（敬語かタメ口か・一人称・語尾）を変えない。上の"
        "「口調の見本」と直前の行の話し方をそのまま引き継ぎ、区間の途中で"
        "敬語とタメ口を切り替えない。",
        "- **本題は 1 つだけ**。1 つの区間の中で別の話題・別の出来事を始めない"
        "（前の行を受けて、いま出ている話題の具体だけを深掘りする）。",
        "- 台本の別の場所に出た話題・小道具・フレーズ（散歩・読書会・片付けなど）を"
        "この区間へ持ち込まない（既出の話題を繰り返さない）。",
    ]
    if len(cast) <= 1:
        # 1 人枠（電話・独り言）で「二人以上の掛け合い」を頼むと、居ない相手の返事を
        # 同じ話者に割り当てる（実測 2026-12-14 の 05:00 は出演 1 人なのに
        # 「明日の予定、何かあるの？」のような相手前提の行が混ざった）。
        head += [
            "- この枠の出演は **1 人**。相手の返事・相槌・問い返しを書かない"
            "（居ない人の声を同じ話者に割り当てない）。",
            "- 「ねえ、先輩」「君も」「あなたは」のような、居ない相手への呼びかけを書かない。",
            "- 独白を長く続けない（2〜3 行ごとに、間・店内の気配・手元の動作の一言を挟む）。",
            "- 1 行ごとに、独り言として自然に続く具体へ進める（質問を投げて自分で答えない）。",
        ]
    else:
        head += [
            "- 二人以上の掛け合いにする（同じ人が続けて話さない。1 行ごとに話者を交代する）。",
            "- 区間に入れる**最初の行**は、その区間の「前」の話者とは別の話者にする"
            "（`前は …` の人が続けて話さない）。",
            "- 区間の**最後の行**も、その区間の「次」の話者と同じ人にしない"
            "（2 人枠で両端が同じ人なら、区間の中で必ず交互に話す）。",
            "- 区間の**最後の行**で「次は …」へ自然につなぐ（質問を投げっぱなしにしない）。"
            "区間の外の行への返事は書かない（ずっと前の行に答える行を作らない）。",
        ]
    head += [
        "- 別れの挨拶・退店・締めの言葉は書かない（枠の最後で 1 回だけ）。"
        "「では、明日」「また来ます」「お付き合いくださり感謝します」「今日はこのあたり」"
        "のような締めの一言も書かない。",
        "- 「……」だけの行は書かない。同じ台詞の言い直しで行数を増やさない。",
        f"- t は上の区間の中へ {_fmt_sec(PROMPT_INTERVAL_MIN_SEC)}〜"
        f"{_fmt_sec(PROMPT_INTERVAL_MAX_SEC)} 秒おきに置く"
        "（区間の外・既存の行の 3 秒以内には置かない）。",
    ]
    return "\n".join(head)


def keep_switch_pause_for_slot(
    text: str,
    slot: float,
    times: list[float],
    switches: list[float],
    duration: float,
) -> float:
    """追記の行を、話題の切り替えの「間」を潰さない位置へ寄せる（置けなければ -1）。

    追記（`merge_top_up()`）は `lay_out_timeline()` の**あと**に走るため、置いた
    行が切り替えの直前に入ると `lay_out_timeline()` が作った 6 秒の間が潰れる
    （実測 2026-12-13 の smoke-35 は t=546.5 / 1178.7 の切り替えの 5.5 / 3.7 秒
    前に追記の行が入り、`[WARN] switch_pause=2` になった）。検査
    （`switch_pause_findings()`）は**直前の行の `t` から 6 秒**で見るので、同じ
    物差しで切り替えの手前へ寄せる。寄せ先が既存の行に近すぎるときは足さない。
    """
    before = max((when for when in times if when <= slot), default=0.0)
    after = min((when for when in times if when > slot), default=duration)
    # 6.0 ちょうどは浮動小数の誤差で 5.999… になりうるので少し超えさせる
    need = SWITCH_PAUSE_MIN_GAP_SEC + 0.05
    if starts_with_topic_term(text):
        # 追記の行が切り替えそのもの：直前の行から 6 秒あける
        if slot - before < need:
            slot = before + need
    else:
        # 切り替えの直前に入れると「間」が潰れる：手前へ寄せる
        coming = [
            when for when in switches if slot < when and when - slot < need
        ]
        if coming:
            slot = min(coming) - need
    slot = round(slot, 2)
    if slot < 1.0 or slot > duration - 1.0:
        return -1.0
    if slot - before < 3.0 or after - slot < 3.0:
        return -1.0
    return slot


def top_up_polite_hit(text: object) -> bool:
    """台詞が敬語寄りか（`です` / `ます` など）を返す。"""
    return bool(TOP_UP_POLITE_RE.search(str(text or "")))


def speaker_tone_styles(
    lines: list[dict], cast: list[str]
) -> dict[str, str]:
    """話者ごとの優勢な口調（`polite` / `casual`）を返す。

    追記（`source == "topup"`）は数えない。元の台本の台詞だけを見て、
    追記が口調を変えたせいで判定が揺れないようにする。既存行が
    `TOP_UP_STYLE_MIN_LINES` 未満の話者は判定しない（追記側の自由）。
    """
    styles: dict[str, str] = {}
    for speaker_id in cast:
        texts = [
            str(item.get("text") or "").strip()
            for item in lines
            if isinstance(item, dict)
            and str(item.get("speaker_id") or "").strip() == speaker_id
            and item.get("source") != "topup"
            and str(item.get("text") or "").strip()
            and not is_pause_text(item.get("text"))
        ]
        if len(texts) < TOP_UP_STYLE_MIN_LINES:
            continue
        polite = sum(1 for text in texts if top_up_polite_hit(text))
        ratio = polite / len(texts)
        if ratio >= TOP_UP_STYLE_POLITE_RATIO:
            styles[speaker_id] = "polite"
        elif ratio <= TOP_UP_STYLE_CASUAL_RATIO:
            styles[speaker_id] = "casual"
    return styles


def top_up_tone_mismatch(
    speaker_id: object, text: object, styles: dict[str, str]
) -> str:
    """追記の行が話者の優勢な口調と食い違うなら、その口調名を返す。"""
    style = styles.get(str(speaker_id or "").strip())
    if not style:
        return ""
    body = str(text or "").strip()
    if not body:
        return ""
    polite = top_up_polite_hit(body)
    if style == "casual":
        return "polite" if polite else ""
    if polite:
        return ""
    return "casual" if TOP_UP_CASUAL_RE.search(body) else ""


def top_up_disallowed_term(text: object) -> str:
    """追記の行として受け入れない語を返す（無ければ空文字）。

    追記は店内の会話の隙間を埋めるためのもの。店外・移動の情景、別れの挨拶・
    締めの一言は追記から混ざりやすい（実測 2026-12-15 のデバッグは追記から
    「夜道」「街の灯り」「読書会」が入り、t=823.5 / 1504.3 に偽の別れが現れた）。
    """
    body = str(text or "")
    if not body or is_pause_text(body):
        return ""
    term = farewell_term(body) or mid_farewell_solo_term(body)
    if term:
        return term
    for term in TOP_UP_OUTDOOR_TERMS:
        if term in body:
            return term
    for term in OUTDOOR_SCENE_TERMS:
        if term in body:
            return term
    match = TOP_UP_CLOSING_RE.search(body)
    if match:
        return match.group(0)
    for term in TOP_UP_CLOSING_TERMS:
        if term in body:
            return term
    return ""


def merge_top_up(
    meta: dict,
    extra: dict,
    duration: float,
    max_lines: int,
    gaps: list[tuple[float, float]] | None = None,
) -> tuple[dict, int]:
    """追記ぶんの行だけを既存の台本へ足す（足した行数を返す）。

    既存の行は書き換えない。話者が cast に無い行・空の行・「……」だけの行・
    既存と同じ台詞・範囲外の `t` は捨てる（追記で崩れやすいところだけ見る）。
    無言の区間（`gaps`）を渡すと、区間の外や既存の行に重なる `t` は**区間の中へ
    寄せる**（2 回目以降の追記が「時刻が重なった」だけで捨てられるのを防ぐ）。
    """
    merged = dict(meta)
    lines = [dict(item) for item in (meta.get("lines") or []) if isinstance(item, dict)]
    cast = [str(item) for item in (meta.get("cast") or []) if isinstance(item, str)]
    tone_styles = speaker_tone_styles(lines, cast)
    seen = {_line_text_key(item.get("text")) for item in lines}
    times = [to_float(item.get("t"), 0.0) for item in lines]
    room = max(0, int(max_lines) - len(lines))
    windows = [
        (max(1.0, start + 2.0), min(duration - 1.0, end - 2.0))
        for start, end in (gaps or [])
        if end - start >= 8.0
    ]

    # 区間の前後に居る話者（合図の音が無いまま人物が増えるのを防ぐ）。
    # 窓に誰も居ない（台本が空に近い）ときは判定しない。
    speakers_at = [
        (to_float(item.get("t"), 0.0), str(item.get("speaker_id") or ""))
        for item in lines
    ]

    def speakers_near(when: float) -> set[str]:
        return {
            speaker
            for at, speaker in speakers_at
            if speaker and abs(at - when) <= TOP_UP_SPEAKER_WINDOW_SEC
        }

    def slot_for(when: float) -> float:
        """`when` を無言の区間の中の空いている秒へ寄せる（寄せられなければ -1）。"""
        if not windows:
            return when if all(abs(when - other) >= 3.0 for other in times) else -1.0
        ordered = sorted(windows, key=lambda pair: abs(when - (pair[0] + pair[1]) / 2))
        for start, end in ordered:
            candidate = min(max(when, start), end)
            while candidate <= end:
                if all(abs(candidate - other) >= 3.0 for other in times):
                    return candidate
                candidate += 3.0
        return -1.0

    # 話題の切り替え（既存の行）の `t`。追記の行で 6 秒の「間」を潰さないために使う。
    switches = sorted(
        to_float(item.get("t"), 0.0)
        for item in lines
        if starts_with_topic_term(item.get("text"))
    )
    # 退店のドア（`door_close` など）を閉めたあとには足さない。`normalize_meta()` の
    # `trim_after_exit_door()` は追記より**前**に走るため、追記の 1 行が戻ると
    # 「閉めたドアの後ろで喋る」になる（実測 2026-12-14 の 05:00 / 03:00 / 03:30 は
    # `door_close` と同じ秒に 1 行残った）。
    doors = [
        to_float(item.get("t"), 0.0)
        for item in (meta.get("se") or [])
        if isinstance(item, dict) and str(item.get("sound") or "") in EXIT_DOOR_FAMILY
    ]
    closed_at = max(doors) if doors else -1.0

    def same_speaker_run(when: float, speaker: str) -> int:
        """`when` の直前で、同じ話者が続いている行数（時刻順・間の行は数えない）。"""
        count = 0
        for row in sorted(lines + added, key=lambda item: to_float(item.get("t"), 0.0)):
            if to_float(row.get("t"), 0.0) >= when - 0.01:
                break
            if str(row.get("speaker_id") or "") != speaker:
                count = 0
            elif not is_pause_text(row.get("text")):
                count += 1
        return count

    added: list[dict] = []
    rejected = 0
    tone_rejected = 0
    for item in extra.get("lines") or []:
        if room <= 0:
            break
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        key = _line_text_key(text)
        speaker_id = str(item.get("speaker_id") or "").strip()
        when = to_float(item.get("t"), -1.0)
        if not key or key in seen or len(text) > LINE_CHARS_MAX + 10:
            continue
        if set(key) <= {"…"}:
            continue
        if cast and speaker_id not in cast:
            continue
        if top_up_disallowed_term(text):
            rejected += 1
            continue
        if top_up_tone_mismatch(speaker_id, text, tone_styles):
            tone_rejected += 1
            continue
        if when < 1.0 or when > duration - 1.0:
            continue
        near = speakers_near(when)
        if near and speaker_id and speaker_id not in near:
            continue
        slot = slot_for(when)
        if slot < 0.0:
            continue
        slot = keep_switch_pause_for_slot(text, slot, times, switches, duration)
        if slot < 0.0:
            continue
        speaker = speaker_id or (cast[0] if cast else "")
        # 閉めたドアの後ろには置かない（「退店したのに喋っている」になる）。
        if closed_at >= 0.0 and slot >= closed_at - 0.05:
            continue
        # 同じ話者の連続を作らない（独白の予防。1 人枠は判定しない）。
        if (
            TOP_UP_RUN_MAX_LINES > 0
            and len(cast) >= 2
            and same_speaker_run(slot, speaker) >= TOP_UP_RUN_MAX_LINES
        ):
            continue
        added.append(
            {
                "t": round(slot, 2),
                "speaker_id": speaker,
                "text": text,
                "source": "topup",
            }
        )
        if starts_with_topic_term(text):
            switches.append(slot)
        seen.add(key)
        times.append(slot)
        room -= 1
    if rejected:
        print(f"[INFO] 追記から店外・締めの行を {rejected} 行落としました")
    if tone_rejected:
        print(f"[INFO] 追記から口調の合わない行を {tone_rejected} 行落としました")
    merged["lines"] = sorted(lines + added, key=lambda item: to_float(item.get("t"), 0.0))
    return merged, len(added)


def top_up_script(
    meta: dict,
    duration: float,
    min_lines: int,
    max_lines: int,
    model: str,
    api_key: str,
    rounds: int = TOP_UP_ROUNDS,
    profile: str = "normal",
    max_add: int | None = None,
) -> dict:
    """行数が足りない台本へ、追加の行だけを `rounds` 回まで書き足す。

    実測 2026-12-13: 範囲の最後（閉店の流れを含む 13 分）は「152 行」と頼んでも
    37〜77 行しか返らない。作り直しでも直らないため、**台本全体の無言が長い区間**を
    名指しして追加行だけを書かせる（既存の流れは保つ）。1 回の応答は依頼の
    3 割ほどなので、足りなくなるまで繰り返す（呼び出しの天井で止まる）。

    `max_add` を渡すと、この呼び出しで足してよい行数の合計を上限にする
    （`fill_line_gaps()` が目標行数の `TOP_UP_MAX_SHARE` に制限するため）。
    """
    budget = TOP_UP_LINES_MAX
    if max_add is not None:
        budget = min(budget, max(0, int(max_add)))
    for _round in range(max(0, int(rounds))):
        lines = [item for item in (meta.get("lines") or []) if isinstance(item, dict)]
        count = len(lines)
        if count >= min_lines or budget <= 0:
            break
        if gemini_slot_budget_exhausted():
            print(
                "[WARN] 行数の追記はしません"
                f"（この枠の呼び出しが上限 {gemini_slot_max_calls()} 回に達しました）"
            )
            break
        gaps = sparse_gaps(
            lines,
            duration,
            min_gap=scene_pace_interval(profile)[1],
            merge_lines=TOP_UP_WINDOW_MERGE_LINES,
        )
        if not gaps:
            # 埋められる間隔が無い＝「既存の行の合間へ薄く入れる」しかない。それは
            # 3 秒おきに別の話題が割り込む並びになる（実測 2026-12-14 の 06:30 は
            # 1〜2 行おきに話題が入れ替わり、05:00 は `door_close` の直後にも 1 行
            # 残った）。呼び出しも使うので、ここで止める。
            print(
                f"[INFO] 行数の追記はしません（埋められる間隔がありません lines={count}）"
            )
            break
        want = min(budget, max(1, int(min_lines) - count))
        prompt = top_up_prompt(
            meta, duration, count, min_lines, max_lines, want, gaps, profile
        )
        try:
            extra, model = call_gemini_any(prompt, model, api_key)
        except GenerateError as err:
            if err.code in LLM_ABORT_CODES:
                raise
            print(f"[WARN] 行数の追記に失敗（{err.code}）。{count} 行のまま続けます")
            break
        # 追記の受け入れ上限は「枠の上限（max_lines）」ではなく**目標行数**。
        # 240 行まで受け入れると、不足 57 行に 80 行を足して 235 行になる
        # （実測 2026-12-14）。目標を超える追記は尺の水増しなので捨てる。
        # 受け入れ上限は「目標行数」と「この呼び出しで残っている追記枠」の小さい方。
        meta, added = merge_top_up(meta, extra, duration, min(min_lines, count + want), gaps)
        returned = len([item for item in (extra.get("lines") or []) if isinstance(item, dict)])
        print(
            f"[INFO] gemini 追記 lines={count}→{count + added}"
            f"（追加 {added} 行 / 応答 {returned} 行・依頼 {want} 行）"
        )
        budget -= added
        if added <= 0:
            break
    return meta


def top_up_goal(pace_min: int, pace_max: int) -> int:
    """追記で狙う行数（整形で削られるぶんの余裕を足し、上限で頭打ちにする）。"""
    return max(1, min(int(pace_max), int(pace_min) + TOP_UP_MARGIN_LINES))


def top_up_max_add(start_count: int, goal: int, pace_min: int) -> int:
    """1 枠で追記してよい行数の上限（`fill_line_gaps()` の `max_add`）。

    既定は目標行数の `TOP_UP_MAX_SHARE`（半分）まで。追記は既存の会話の隙間を
    埋める仕組みなので、それ以上は追記だけで膨らませない（実測 2026-12-15 は
    198 行中 159 行＝約 80% が追記で混線した）。
    ただし生成本体が目安の `TOP_UP_MIN_RAW_RATIO`（半分）未満の枠は、作り直しの
    機会が無い最後の試行で追記しか手段が無い。半分の上限のままだと整形後の
    下限（30 分・通常 155 行 / 深夜 124 行）に届かず、「ほぼ無音」で公開できなく
    なる（実測 2026-12-15 の 30 分デバッグ: 本体 68 行 + 上限 106 行 → 整形で
    26 行減の 148 行）。本体が薄い枠だけは目標（`goal`）まで追記を許す。
    """
    max_add = max(0, int(round(int(goal) * TOP_UP_MAX_SHARE)))
    start = max(0, int(start_count))
    thin_raw = start < int(round(float(pace_min) * TOP_UP_MIN_RAW_RATIO))
    if thin_raw:
        # 目標に届くまでの残り。`max_add` は下限（薄い本体でも通常の割合は下回らない）。
        return max(max_add, max(0, int(goal) - start))
    return max_add


def fill_line_gaps(
    meta: dict,
    duration: float,
    pace_min: int,
    pace_max: int,
    model: str,
    api_key: str,
    validate=None,
    profile: str = "normal",
    config: dict | None = None,
) -> tuple[dict, int]:
    """行数が足りない台本を、追記 → 整形の順で `TOP_UP_PASSES` 周まで厚くする。

    整形（`reapply_line_repairs()`）は追記の**あと**に走り、別れの挨拶などを落とす。
    `pace_min` ちょうどを狙うと「追記で 207 行 → 整形で 197 行」となり、目標を
    割ったまま**全体の作り直し**へ進んでしまう（実測 2026-12-13 の smoke-37:
    作り直しで 197 → 102 行になり、8 回ぶんの呼び出しが丸ごと無駄になった）。
    そこで目標は `top_up_goal()`（`pace_min` + `TOP_UP_MARGIN_LINES`）にし、
    それでも整形で減ったときは 2 周目を回して**作り直す前に**戻す。

    `validate` を渡すと、書き換えた meta をその場で保存・検証する（本番は
    `write_and_validate`）。戻り値は (整形まで済ませた meta, 追記で足した行数)。
    """
    added = 0
    goal = top_up_goal(pace_min, pace_max)
    passes = max(1, int(TOP_UP_PASSES))

    def count(meta_: dict) -> int:
        return len([item for item in (meta_.get("lines") or []) if isinstance(item, dict)])

    start_count = count(meta)
    # 追記は「隙間埋め」の仕組み。目標行数の上限割合（`TOP_UP_MAX_SHARE`）を
    # 超えて追記だけで膨らませると、追記が別の話題を持ち込んで混線する
    # （実測 2026-12-15 は 198 行中 159 行が追記）。ただし本体が目安の半分未満の
    # 枠は、作り直しの機会が無いときに下限へ届かせるため目標まで許す
    # （`top_up_max_add()`）。
    max_add = top_up_max_add(start_count, goal, pace_min)
    share_cap = max(0, int(round(goal * TOP_UP_MAX_SHARE)))

    for index in range(passes):
        lines_now = count(meta)
        if lines_now < goal:
            if index > 0 and gemini_slot_budget_exhausted():
                break
            remaining = max(0, max_add - added)
            if remaining <= 0:
                if index == 0:
                    print(
                        f"[INFO] 追記の上限に達しました（追加 {added}/{max_add} 行・"
                        f"目標 {goal} 行の {max_add * 100 // max(1, goal)}%）。"
                        + (
                            "生成本体が薄いため上限を目標まで広げています"
                            if max_add > share_cap
                            else "残りは作り直しで補います"
                        )
                    )
                break
            if index == 0:
                print(
                    f"[INFO] 行数の追記へ（lines={lines_now}/{goal}・目安 {pace_min}・"
                    f"追記上限 {remaining} 行）"
                )
            else:
                print(
                    "[INFO] 整形で減ったぶんをもう一度追記します"
                    f"（lines={lines_now}/{goal}・目安 {pace_min}・追記上限 {remaining} 行）"
                )
            topped = top_up_script(
                meta,
                duration,
                goal,
                pace_max,
                model,
                api_key,
                profile=profile,
                max_add=remaining,
            )
            grew = count(topped) - lines_now
            if grew > 0:
                meta = topped
                added += grew
                if validate:
                    meta = validate(meta)
        # 追記が要らなかった 1 周目でも、生成直後の整形は必ず通す
        meta, repaired = reapply_line_repairs(meta, duration, config=config)
        if repaired:
            print(f"[INFO] 追記のあとに整形をやり直しました（{repaired} 行）")
            if validate:
                meta = validate(meta)
        # 予算は「足した総数」ではなく、整形後に**残った実増分**で数え直す。
        # 追記の末尾が次の既存行と同じ話者になり `merge_same_speaker_turns()` で
        # まとめられると、足した行は台本に残らない。総数で予算を消費すると
        # 2 周目に回せる残りが消え、実測 2026-12-15 は 68 行 + 追記 106 行の枠で
        # 20 行がまとめられ、残り予算 8 行では下限 155 行に届かなかった。
        added = max(0, count(meta) - start_count)
        if count(meta) >= pace_min or index + 1 >= passes:
            break
    return meta, added


def generate_raw_meta(
    prompt: str,
    model: str,
    api_key: str,
    duration: float,
    extra_hint: str = "",
    plan: list[tuple] | None = None,
    cast_size: int = 2,
    profile: str = "normal",
) -> dict:
    """meta（JSON）を作る。長い枠は範囲ごとに分けて生成してまとめる。

    `plan` は `episode_plan()` の並び（`(start, end, kind, index, total)`）。
    省略時は 15 分ずつの等分割にフォールバックする（テスト・単発の生成）。

    `cast_size` は枠の cast 人数。本編の組を 2 人に固定すると、3 人枠で
    3 人目が「範囲の途中で合流」する原因になるため、2〜3 人の範囲で名指しする。

    1 つの範囲の生成が失敗したら、山を作らないよう 1 回でまとめて作り直す
    （その場合でも `lay_out_timeline` が間を詰める）。
    """
    segments: list[tuple] = (
        list(plan)
        if plan
        else [
            (start, end, "major", index, 1)
            for index, (start, end) in enumerate(chunk_windows(duration), 1)
        ]
    )
    total_segments = len(segments)
    if total_segments <= 1:
        # 分割しない枠（30 分未満）。枠全体の `t` の指示は build_prompt が入れている。
        return call_gemini_any(prompt + extra_hint, model, api_key)[0]

    shorts = sum(1 for segment in segments if len(segment) > 2 and segment[2] == "short")
    if shorts:
        print(
            f"[INFO] gemini plan={total_segments}（本編 {total_segments - shorts}"
            f" + ショート {shorts}）"
        )

    def hint_for(offset: int, previous_tail: str, previous_kind: str) -> str:
        start, end = segments[offset][0], segments[offset][1]
        if len(segments[offset]) > 2:
            kind = str(segments[offset][2])
            kind_index, kind_total = segments[offset][3], segments[offset][4]
        else:
            kind, kind_index, kind_total = "major", offset + 1, total_segments
        # 本編どうしなら直前の範囲の続きを渡す。ショートを挟んだ場合も「本編の続き」
        # として、**直前の本編**の最後を渡す（ショートは独立した小話なので、
        # その会話を本編へ引きずらせない）。
        if kind == "major":
            tail = previous_tail if previous_kind == "major" else major_tail
        else:
            tail = ""
        return episode_hint(
            kind,
            kind_index,
            kind_total,
            start,
            end,
            tail,
            segments_total=total_segments,
            position=offset + 1,
            is_last=offset + 1 == total_segments,
            main_cast=main_cast,
        )

    parts: list[dict | None] = []
    previous_tail = ""
    previous_kind = ""
    major_tail = ""
    main_cast: list[str] = []
    for offset, segment in enumerate(segments):
        index = offset + 1
        start, end = segment[0], segment[1]
        kind = str(segment[2]) if len(segment) > 2 else "major"
        label = (
            f"chunk={index}/{total_segments}"
            if kind == "major" or len(segment) <= 4
            else f"short={segment[3]}/{segment[4]} pos={index}/{total_segments}"
        )
        part_prompt = (
            prompt
            + "\n\n"
            + timeline_hint(
                duration,
                start,
                end,
                quota_scale=CHUNK_QUOTA_SCALE,
                profile=profile,
            )
            + "\n\n"
            + hint_for(offset, previous_tail, previous_kind)
            + extra_hint
        )
        try:
            raw, model = call_gemini_any(part_prompt, model, api_key)
        except GenerateError as err:
            if err.code in LLM_ABORT_CODES:
                raise
            # 1 範囲の失敗で、成功した他の範囲まで捨てない（1 回の生成は行数が
            # 28 行まで落ちることがあり、かえって無音の枠になる）。
            print(
                f"[WARN] gemini {label} 失敗（{err.code}）。この範囲だけ後で作り直します"
            )
            parts.append(None)
            continue

        # 範囲ごとの行数が足りないまま merge すると、全体では「ほぼ無音」になる。
        # 全体を作り直す前に、その範囲だけ 1 回だけ増やし直す（Gemini 呼び出しを節約）。
        # 2026-12-13: 頼む量を `pacing_target()`（1 行 5.5〜8.5 秒）へ変更。従来の
        # `density_target`（4〜8 秒）はモデルが行数を合わせようとして話題を撒いた。
        pace_floor, pace_ceiling = pacing_target(end - start, profile)
        floor, _ceiling = density_target(end - start)
        ask_floor, ask_ceiling = pace_floor, pace_ceiling
        count = len([item for item in (raw.get("lines") or []) if isinstance(item, dict)])
        print(
            f"[INFO] gemini {label} lines={count}/{ask_floor}"
            f"（自然な目安 {pace_floor}〜{pace_ceiling} 行 / 密度の目安 {floor}〜{_ceiling} 行）"
        )
        if count > ask_ceiling:
            # 詰まりすぎ＝出力トークンの浪費（自然な目安の上限超）。作り直しはしない
            # （行を削ると話が飛ぶ）。プロンプトの間隔指定が効いていない疑いをログに残す。
            print(
                f"[WARN] gemini {label} lines={count} は自然な目安の上限 {ask_ceiling} を超過"
                f"（{_fmt_sec(scene_pace_interval(profile)[0])}〜"
                f"{_fmt_sec(scene_pace_interval(profile)[1])} 秒間隔より密。"
                "base_prompt の行数指定を確認）"
            )
        if count < pace_floor * CHUNK_RETRY_RATIO:
            # 下限を大きく割ったときだけ作り直す（6 割以上ある範囲は追記で補う。
            # 目安ちょうどの範囲に余計な呼び出しをしない）。
            # ただし頼む行数は上乗せした `ask_floor`（モデルは下限より 2 割ほど少なく返す）。
            span_sec = max(60.0, end - start)
            retry_prompt = (
                part_prompt
                + "\n\n【この範囲の行数が不足】\n"
                + f"- 前回は {count} 行（1 分あたり {count * 60 / span_sec:.1f} 行）でした。"
                + f"{ask_floor} 行前後（"
                + f"1 分あたり {ask_floor * 60 / span_sec:.1f} 行以上）までにする（**同じ話題の中**で往復を増やす）。\n"
                + f"- t は {start:.0f}〜{end:.0f} 秒の範囲に置き、cast / attributes は変えない。\n"
                + f"- 数分の無言を作らない（行の間隔は "
                + f"{_fmt_sec(scene_pace_interval(profile)[0])}〜"
                + f"{_fmt_sec(scene_pace_interval(profile)[1])} 秒前後）。\n"
                + "- 増やすのは新しい行。8 秒以上あいた箇所へ、相手の言葉を受けた短い返事・問い返しを"
                + "1〜2 行ずつ足す（**新しい話題を出さない**・別の話題へ移らない）。\n"
                + "- 行を長くして埋めない。同じ台詞や別れの挨拶を言い直して行数を増やさない。\n"
                + "- 「……」だけの行は書かない（間は `t` の間隔と効果音で作る。話題を切り替える行は行頭に「……」を付けてよい）。\n"
                + "- 1 行は 1〜2 文まで。1 文目で直前の行に応答し、2 文目はその補足・共感・展開にとどめる。\n"
                + "- 会話の往復（相手の返事）を必ず入れ、全体の JSON を省略せずに返す。"
            )
            if gemini_slot_budget_exhausted():
                print(
                    f"[WARN] gemini {label} の行数不足の再生成はしません"
                    f"（この枠の呼び出しが上限 {gemini_slot_max_calls()} 回に達しました）"
                )
            else:
                try:
                    retried, model = call_gemini_any(retry_prompt, model, api_key)
                    retried_count = len(
                        [
                            item
                            for item in (retried.get("lines") or [])
                            if isinstance(item, dict)
                        ]
                    )
                    if retried_count > count:
                        raw = retried
                        count = retried_count
                except GenerateError as err:
                    print(
                        f"[WARN] gemini {label} の行数不足の再生成に失敗"
                        f"（{err.code}）。前回の {count} 行を使います"
                    )
                print(
                    f"[INFO] gemini {label} 再生成 lines={count}/{ask_floor}"
                    f"（{'不足のまま' if count < pace_floor else '下限は解消'}）"
                )
        parts.append(raw)
        previous_tail = chunk_tail(raw)
        previous_kind = kind
        # 本編の「組」と「本題」を控える（次の本編の範囲へ名指しで渡す。
        # ショートを挟んでも、本編は同じ組・同じ本題の続きとして戻す）。
        if kind == "major":
            major_tail = previous_tail
            # 3 人枠は 3 人目まで名指しする（2 人に絞ると、残り 1 人が範囲の
            # 途中で入店の音も無しに合流する）。4 人以上は base_prompt の
            # 席分け（2 人ずつの組）に任せ、ここでは 3 人までにする。
            speaker_limit = max(2, min(3, int(cast_size or 2)))
            speakers = chunk_speakers(raw, limit=speaker_limit)
            if len(speakers) >= 2 and not main_cast:
                main_cast = speakers
        group_note = f" 組={','.join(main_cast)}" if kind == "major" and main_cast else ""
        print(f"[INFO] gemini {label} t={start:.0f}-{end:.0f} OK{group_note}")

    # 失敗した範囲だけを、成功した範囲を保ったまま 1 回ずつ作り直す。
    if any(part is None for part in parts):
        for offset, part in enumerate(parts):
            if part is not None:
                continue
            index = offset + 1
            start, end = segments[offset][0], segments[offset][1]
            retry_prompt = (
                prompt
                + "\n\n"
                + timeline_hint(duration, start, end, profile=profile)
                + "\n\n"
                + hint_for(offset, previous_tail, previous_kind)
                + extra_hint
                + "\n\n【JSON の再指示】\n"
                + "- 前回の応答は JSON として読めませんでした。説明やコードフェンスを付けず、"
                + '{"sceneNote":...,"cast":...,"attributes":...,"lines":[...],"se":[...]} だけを返す。\n'
                + f"- lines は {pacing_target(end - start, profile)[0]} 行以上。"
                + f"t は {start:.0f}〜{end:.0f} 秒。"
            )
            try:
                parts[offset], model = call_gemini_any(retry_prompt, model, api_key)
                print(f"[INFO] gemini chunk={index}/{total_segments} 再生成 OK")
            except GenerateError as err:
                if err.code in LLM_ABORT_CODES:
                    raise
                print(
                    f"[WARN] gemini chunk={index}/{total_segments} の再生成に失敗（{err.code}）。"
                    "この範囲は空のまま続けます"
                )
                parts[offset] = {"lines": [], "se": []}

    if not any(part and (part.get("lines") or part.get("se")) for part in parts):
        # 全範囲が失敗したときだけ、従来どおり 1 回の生成へ切り替える。
        print("[WARN] 全範囲の生成に失敗したため、1 回の生成へ切り替えます")
        return call_gemini_any(prompt + extra_hint, model, api_key)[0]
    return merge_chunks([part or {} for part in parts], segments)


def season_hint(season: dict) -> str:
    """季節感の指示を組み立てる（API が枠の日付から決めた月・行事を使う）。

    「時間帯」だけでは 1 年を通して同じ空気感になるため、窓の外の景色・服装・
    飲み物・話題に季節をにじませる。説明口調や西暦の明示は禁止する。
    """
    if not isinstance(season, dict):
        return ""

    label = str(season.get("label") or "").strip()
    note = str(season.get("note") or "").strip()
    event = str(season.get("event") or "").strip()
    event_note = str(season.get("eventNote") or "").strip()
    month = season.get("month")
    if not label and not note:
        return ""

    lines = ["【季節感（背景としてにじませる・話題の主役にしない）】"]
    head = f"- いまは{month}月（{label}）。" if month else f"- いまは{label}。"
    lines.append(head + "季節は次の 2 つまで（窓の外の景色／服装／飲み物）。全部を毎回入れない。")
    if note:
        lines.append(f"- 季節の手がかり: {note}")
    if event:
        detail = f"（{event_note}）" if event_note else ""
        lines.append(
            f"- この時期の行事: {event}{detail}。触れるのは枠内で 1 回まで。説明・解説はしない。"
        )
    else:
        lines.append("- 特定の行事には触れない（季節の空気だけをにじませる）。")
    lines.append(
        "- 季節の話題は 15 分に 1 回まで。残りは時期を問わない話題"
        "（【時期を問わない話題の種】）から選ぶ。"
    )
    lines.append(
        "- 「寒い」「温かい飲み物」「マフラー」を会話の中心にしない。天気・気温の話は冒頭の 1 往復まで。"
    )
    lines.append("- sceneNote に季節語を入れなくてよい（関係・用事・場所の変化で書く）。")
    lines.append("- 季節や気温を説明口調で語らない。作中の年月日・西暦は明示しない。")
    return "\n".join(lines)


def evergreen_hint(time_of_day: str = "", slot: str = "") -> str:
    """時期を問わない話題の種（季節の種だけに寄らないため）。

    同じ 20 個を毎回同じ順で見せると、モデルが前半だけを選びやすい。
    枠ごとに開始位置を回し、時間帯の空気に合う種を先に置く。
    """
    topics = list(EVERGREEN_TOPICS)
    offset = sum(ord(char) for char in slot) % max(1, len(topics))
    rotated = topics[offset:] + topics[:offset]
    lines = [
        "【時期を問わない話題の種（半分以上はここから選ぶ）】",
        "- 季節の話ばかりにしない。この範囲の本題（と脱線）のうち、"
        "半分以上はこの中から選ぶ（全部使わなくてよい）。",
        "- 同じ話題を別の枠で使うときは、切り口を変える"
        "（買ったきっかけ／失敗談／ちょっとしたこだわり／相手とのズレ）。",
    ]
    pool = TIME_OF_DAY_TOPICS.get(str(time_of_day or "").strip().lower(), ())
    if pool:
        lines.append("- この時間帯の空気に合う種（優先してよい）:")
        lines.extend(f"  - {topic}" for topic in pool)
    lines.append("- 時期を問わない種:")
    lines.extend(f"  - {topic}" for topic in rotated)
    return "\n".join(lines)


def is_phone_slot(config: dict) -> bool:
    """1 人枠を「電話（屋外）」として書くかどうか。

    効果音の可否が変わるため、生成側（プロンプト）と検証側（validate_meta.py
    --phone）で同じ判定を使う。cast が 1 人なら相手（電話の相手・マスター）は
    cast に居ない＝台詞を書けないので、原則は電話。役割やお題に「常連」
    「マスター」等がある枠だけ店内の独り言として扱う。
    """
    cast = [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
    if len(cast) != 1:
        return False
    prompt_config = config.get("config") or {}
    plan = config.get("plan") or {}
    haystack = " ".join(
        str(value)
        for value in (
            cast[0].get("roleHint"),
            prompt_config.get("theme"),
            prompt_config.get("brief"),
            prompt_config.get("scriptText"),
            plan.get("theme"),
            plan.get("brief"),
        )
        if value
    )
    return not any(hint in haystack for hint in PHONE_INDOOR_HINTS)


def plan_hint(duration: float, phone: bool = False) -> str:
    """1 枠の「逆算構成」（関係・きっかけ・山場・退場を先に決める）を指示する。

    試聴レビューでは ①終わり方が決まっていない ②二人の関係と「今日これを話す
    理由」が無い ③会話のリズムが一定、の 3 つが根で、話題の使い回しや効果音の
    唐突さはその症状だった。台詞より先に「退場」を固定させる。
    """
    span = max(60.0, float(duration))
    intro = span * 0.08
    turn = span * 0.75
    outro = span * 0.92
    lines = [
        "【この枠全体の設計（台詞より先に決める・決めた内容は出力に含めない）】",
        "- 書き始める前に次の 4 点を決める。うち「関係」と「きっかけ」だけを sceneNote の"
        " 1 文に圧縮し、「山場」と「退場」は台詞と効果音で表す。",
        "  1. 関係: 誰と誰か／どれくらいの距離感か（呼び方も決め、枠内で変えない）",
        "  2. きっかけ: なぜ今日、この店で、この話をするのか（用事を 1 つ）",
        "  3. 山場: 枠の中で 1 回だけ動く瞬間（打ち明け・勘違い・決断）。大げさにしない",
        "  4. 退場: どの台詞とどの効果音で終わるか（先に固定する）",
        f"- 時間配分（枠全体。分割生成ではこの範囲の頭を 0 分として同じ比率で読む）: "
        f"0〜{intro / 60:.0f} 分 入店・着席・注文（あいさつと天気はここで終える）→ "
        f"{intro / 60:.0f}〜{turn / 60:.0f} 分 本題（山場は 1 回）→ "
        f"{turn / 60:.0f}〜{outro / 60:.0f} 分 余韻 → "
        f"{outro / 60:.0f}〜{span / 60:.0f} 分 退場（新しい話題を出さない）",
        "- この枠は「隣の席の 1 組」を聞き続ける。店の外・歩きながら・帰り道の会話にしない。"
        "全員が退店するのは枠の最後の 1 回だけ。退店したら同じ組を再入店させない。",
        "- 単発生成では人数は固定しない。途中で席に加わる／先に帰るのは可。"
        "**分割生成では範囲の頭から人数を固定**し、範囲の途中で合流させない。"
        "その場合は `lines[].present` を変えた行で更新し、加わった最初の発話の前に着席/入店の音、"
        "抜ける最後の発話の後に椅子の音を置く（全員退店は最後だけ）。",
        "- 1 つの話題を**深く**話す（本題は範囲ごとに 1 つ）。6〜8 分で小話を区切って"
        "次の話題へ移らない（行数を合わせるために話題を足さない）。"
        "**A→B→A の話題ピンポン**（別の話題を出して、すぐ本題へ戻る）をしない。"
        "話題を切り替えるのは範囲内で 1 回まで。切り替えでは、効果音を 1 つ置くか "
        "`t` を 8〜12 秒あけてから入る（「……」だけの行で区切らない）。",
        "- 席の組を丸ごと入れ替えるのは、会話が自然に終わったときだけ（枠全体で 0〜1 回）。"
        "**分割生成の範囲内では組を替えない**（範囲の頭から固定）。"
        "15 分ごとに組を替えない（中盤の話を分断しない）。"
        "入れ替える前に同じやり取りをループさせない。全員が退店するのは枠の最後の 1 回だけ。"
        "新しい組は到着から始める（入店の音 → 着席 → 注文か挨拶の一言 → 本題）。"
        "前の組の話題を新しい組に引き継がない。",
        "- **別れの挨拶（お疲れ様・またね・気をつけて・おやすみ・じゃあね）を言ったら、"
        "その組はその場で退場して終える**。挨拶のあとに同じ組で会話を再開しない"
        "（挨拶を言い直して尺を埋めない・締めた話題を巻き戻さない）。",
        "- 誰かの「変える様子」（席を立つ・会計する・上着を着る・鞄を持つ・ドアへ向かう）が"
        "出たら、**その組の会話はそこで終わり**。次は別の組（または残った人の短い会話）にして、"
        "同じ組のまま話を続けない。動作の描写だけで組を残さない。",
        "- 話題の切り替えで席を立たせない。15 分ごとに場面を完結させず、同じ席の会話を続ける。"
        "切り替えの入り方は毎回変える（相手の発言を受ける／効果音に反応する／目の前の物に触る／"
        "小さな出来事を挟む）。「そういえば」で入るのは 1 範囲に 1 回まで"
        "（本題を別の話題に置き換えない）。",
        "- 天気・寒さ・温かさは冒頭の 1 往復まで。そのあとは具体的な出来事（用事・人・"
        "予定・小さな失敗）を話す。「寒い→息が白い→襟を立てる」のような言い換えを続けない。",
        "- 「お会計にしよう」「そろそろ帰ろう」は枠の最後（92% 以降）に一度だけ。"
        "それより前に言ったら、そのあとは退場の動作と最後の一言だけを書く"
        "（新しい話題・笑い話・もう一段の山を足さない）。",
        "- 話が着地しかけたら、そこで終える方向に進める（終わりかけた話題を巻き戻さない）。"
        "「出よう」と言ったあとに話し込む・「もう少しだけ」で延ばす、を繰り返さない。",
        "- 1 人だけが長く語り続けない（電話の枠を除き、同じ人が 3 行以上続けて話さない）。"
        "1 回の発話は 3 文まで。長い説明は相手の反応を挟む。"
        "**最後の範囲の終盤（最後の 10 分）も残った全員で話す**（1 人の独白や、短い一言の並べで"
        "締めない＝相方が黙ったまま別れの挨拶だけが続く型にしない）。",
    ]
    if phone:
        lines.append(
            "- この枠は電話。相手はこの店に居ないが、**話し手は席に座ったまま小声で話す**"
            "（歩きながら・自宅・廊下・玄関に移らない）。通話を切ったら席で飲み物を一口 →"
            " 会計 → 退店で終える。sceneNote は「カフェの席で誰と電話しているか」が分かる 1 文にする。"
        )
    return "\n".join(lines)


def relationship_hint(cast_size: int, phone: bool = False) -> str:
    """関係と「今日この話をする理由」の作り方（型と温度差）を指示する。"""
    lines = [
        "【関係と「今日話す理由」】",
        "- 「友達」で終わらせない。関係（元同僚／姉と弟／先輩と後輩／幼なじみ／常連とマスター）と"
        "呼び方を決め、枠内で変えない。関係は会話の中で自然に分かるようにする（説明しない）。",
        "- cast は選ばれた候補者。全員を必ず登場させなくてよい。"
        "会話の中心になる二人（またはグループ）を決め、人数は枠内で増減してよい。",
        "- 会話の中心になる二人のあいだに温度差を 1 つ作る（片方だけ知っている・言い出せない・"
        "誤解している・言ったことを後悔している）。全員が同じことを知っている状態から始めない。",
        "- **話し方（敬語／タメ口）も関係から決めて、枠内で変えない**。"
        "目上・初対面・店の人には敬語、同年代・後輩・幼なじみにはタメ口（または軽い敬語）と決め、"
        "同じ相手には同じ調子を使い続ける。敬語とタメ口を混ぜるのは、"
        "照れ隠し・言い直し・相手が変わったときなど理由がある 1〜2 行だけ。",
        "- 今日この店に来た用事を 1 つ決め、枠の途中で必ず進める（告げる・渡す・聞く・謝る）。"
        "最後まで引っぱらない。",
    ]
    if cast_size >= 2:
        lines.append(
            "- 片方が聞き役に固定されないよう、話す量を入れ替える（相手の話に乗る行を必ず入れる）。"
        )
    if cast_size >= 3:
        lines.append(
            "- 3 人以上は「二人の話＋同席者」の形にする。同席者は茶化す・はやし立てる・話をずらす役で、"
            "全員が同じ方向に同意しない。",
        )
        lines.append(
            "- 3 人以上は、組の中で誰が誰に敬語かも決める（年長者には敬語、同席者には砕けた言い方）。"
            "全員を同じ調子にしない。",
        )
    lines.append(
        "- cast に居ない人物（マスター・店員・電話の相手・家族）は speaker_id を持てないので台詞を書かない。"
        '気配は se の label で表す（例: label: "マスターがカップを拭く音"）。'
    )
    if phone:
        lines.append(
            "- 電話の相手の声は書けない。相手の返事は、こちらが「うん」「……」「え、いつ？」と"
            "受ける形で見せる（相手の台詞を地の文にしない）。"
        )
        lines.append(
            "- 冒頭 3 行以内に「もしもし」を入れる（電話の枠だと分かるように）。"
            "以降も 8〜12 行に 1 回は「……うん」「そっか」「え、」で相手の返事を受け、"
            "独り言を延々と続けない。"
        )
        lines.append(
            "- 相手が誰か（名前・関係）は呼び方で示す。sceneNote にも電話中と分かる情報を入れる。"
        )
    return "\n".join(lines)


def turn_taking_hint() -> str:
    """会話の順番（1 行交代・孤立返答の禁止）を毎回明示する。

    2026-12-15T17:00 は冒頭で同じ女性が 2 行続き、2 行目が「そうね、…」と
    存在しない相手の発言へ返事をしていた。base_prompt が旧文面のままでも
    効くよう、コード側の共通指示として必ず足す。
    """
    return "\n".join(
        [
            "【会話の順番（厳守）】",
            "- 2 人以上の枠は 1 行ごとに話者を交代する（同じ人が 2 行以上続けて話さない。"
            "1 人枠は除く）。",
            "- 1 行目は直前の相手の発言を受けて返す。直前に自分が話したのに、相手の返事を"
            "飛ばして自分で「そうね」「うん」「ありがとう」と返さない。",
            "- 相手の台詞が無い返事（孤立返答）を書かない。直前の行が自分の発言なら、"
            "次は必ず相手に渡す（相手の返事を先回りして同じ話者に書かない）。",
            "- 1 ターンが長くなりすぎるときは、文を足すのではなく相手に話を渡す。",
        ]
    )


def eavesdrop_hint(profile: str = "normal") -> str:
    """「聞き耳」の心理を、会話の設計に反映する。

    聞き手は店内の別の席にいて、会話に参加しない。自分宛てではない気楽さ、
    断片から情景を想像する余白、誰かがそばにいる薄い繋がりが心地よさになる。
    積み上げ・伏線・強いオチを作ると「作業用に流す」心地よさが壊れる。
    `profile="quiet"`（深夜）は間隔を広げ、無言の範囲も長めにする。
    """
    pace_min, pace_max, pace_hard_max = scene_pace_interval(profile)
    silence_min, silence_max = _silence_range(pace_min, pace_max)
    interval_line = (
        f"声を張らず、行の間隔（1 行の頭から次の行の頭まで）を {_fmt_sec(pace_min)}〜"
        f"{_fmt_sec(pace_max)} 秒前後（最大 {_fmt_sec(pace_hard_max)} 秒）"
        "に保ち、一定の間隔にしない（発話 2〜5 秒を引いた無言は "
        f"{silence_min}〜{silence_max} 秒）。"
    )
    return "\n".join(
        [
            "【聞き耳の心理（この枠の方向性）】",
            "- 聞き手は店内の別の席。会話に参加せず、返事も求められない。"
            "「自分宛てではない」気楽さを壊さない。",
            "- 断片から「どんな人たちだろう」と想像できる余白を残す。"
            "説明しすぎず、関係や用事は会話の端々で分かる程度にする。",
            "- 誰かがそばにいる気配を、ちょうどいい温度で届ける。"
            "大きな事件・強いオチ・複雑な伏線・情報量の多い講義は作らない。",
            "- 途中から聴いても、席を立って戻っても、置いていかれる感覚がない。"
            "前の話題を知らなくても分かる、その場かぎりの日常の話にする。",
            "- 聞き手が「意識を向ければ会話、逸らせば生活音」を行き来できるよう、"
            + interval_line,
            "- 話題は範囲ごとに **1 つ**。範囲内では同じ話題の具体を深め、"
            "別の話題を出して戻る（A→B→A）ことはしない。"
            "同じ話題を別の組で蒸し返さない"
            "（例: 頼んだ飲み物 → 選んだ理由／好みの違い／相手とのズレ）",
        ]
    )


def rhythm_hint() -> str:
    """会話の「呼吸」（長さの差・相槌の種類・言い換えの禁止・間）を指示する。"""
    return "\n".join(
        [
            "【会話の呼吸（単調にしない）】",
            "- 1 往復の長さを不揃いにする（長い説明 → 短い相槌 → 「……」→ また長い）。"
            "同じくらいの長さの台詞を 3 回続けない。",
            "- 相槌を毎回同じにしない。受け流し（へえ／ふーん）・聞き返し（え、いつ？）・"
            "ズラし（それより、さっきの**同じ話題の具体**）・言いよどみ（いや、まあ、その）・"
            "沈黙（「……」）を混ぜる。同じ相槌を 3 回続けない。",
            "- 相手の言葉を受けて、少しズレた反応を返す（「もらい物」→「先輩が『もらい物』って言うの、"
            "珍しいなって」）。噛み合いすぎた相槌は台本っぽく聞こえる。",
            "- 感想の言い換えを続けない。次の台詞には新しい情報か感情の変化を必ず 1 つ入れる。",
            "- **同じ一文を繰り返さない**。最後の 30 行に別れの挨拶（お疲れ様・おやすみなさい・"
            "失礼します・またね・お気をつけて・さようなら等）を書かない。同じ挨拶を言い直して"
            "尺を埋めない（最後は【終わり方（場面転換）】の動作音と間で締める）。",
            "- **同じ並びのやり取りを 2 周以上くり返さない**（「はい。→失礼します。→はい。→"
            "またね。」のような 3〜4 行の周期を作らない）。1 周で終えたら、"
            "会話を戻さず【終わり方（場面転換）】の動作へ進める。",
            "- 話題の切り替えは「そういえば」「ところで」で始めるのだけに頼らない"
            "（1 グループ 1 回まで。本題を別の話題に置き換えない）。"
            "相手の発言を受ける・効果音に反応する・目の前の物に触れる、などで入る。",
            "- 「間」は無音の行ではなく、効果音と `t` の間隔で作る"
            "（「……。」だけの行は書かない。記号で行数を作らない）。"
            "調子を出したいときは次の行の `cue` で示す。"
            "枠の最後は記号で終えない（最後の一言と動作の効果音、無言の余韻で締める）。",
        ]
    )


def language_hint() -> str:
    """日本語の崩れ（接続の重なり・助詞の誤り）を書かせないための指示。

    実測（2026-12-08 の聞き取り）は「気のせいかもしれないだけど」「ペースが忘れたって」
    のように、接続と助詞が崩れた行が混ざった。生成後の機械修正（`autofix_lines`）でも
    直せるが規則で拾えない型は残るため、書く前に禁じておく。
    """
    return "\n".join(
        [
            "【日本語（話し言葉でも崩さない）】",
            "- 接続は「〜だけど」か「〜けど」のどちらか一方。「かもしれないだけど」"
            "「でしょうだけど」のように `だけど` を重ねない。",
            "- 無生物（ペース・傘・約束・時間・鍵など）を「が」で受けない"
            "（「ペースが忘れた」→「ペースを忘れちゃって」）。",
            "- 話し言葉の省略はよいが、助詞を落としたまま文を続けない"
            "（「私、行く、駅」のような区切り過多にしない）。",
            "- 一つの文に接続詞を 2 つ入れない（「でも、だから、あの」を並べない）。",
            "- 外来語は最後まで書く（コースターを「コース」のように途中で切らない。"
            "切ると TTS は書かれたとおりに読むので、聞き手には別の物として届く）。",
            "- 語の途中で止めない・送り仮名を落とさない（字幕のまま読まれる）。"
            "同じ語を書きかけのまま次の文へ持ち越さない。",
        ]
    )


def staging_hint(phone: bool = False) -> str:
    """場面の動かし方（地の文を書かない・店の外を持ち込まない・退店は短く）。

    実測（2026-12-07 の試聴）の 4 つの癖を禁じる。
      1. 情景の描写（「冷たい空気が入ってくる。」「風が通り過ぎる。」「遠くで電車の
         音が聞こえる。」）がセリフとして並ぶ（＝話者が居ない地の文）。
      2. 店内なのに店の外の景色（駅前・横断歩道・街路樹・帰り道）が描写に入る。
      3. 「作業をしよう」と言ったあとも同じ調子で喋り続ける（動作に移らない）。
      4. 退店が丁寧すぎる（名残惜しさ・感謝・身体接触を並べる）／約束の時期が変わる。
    """
    lines = [
        "【場面の動かし方（説明台詞と地の文を書かない）】",
        "- セリフは**その場の誰かが実際に口に出す言葉**だけにする。"
        "「冷たい空気が入ってくる。」「風が通り過ぎる。」「遠くで電車の音が聞こえる。」"
        "「静かな店内に、穏やかな風が通り抜ける。」のような情景の描写（地の文）を"
        "セリフにしない。情景は sceneNote にだけ書く。",
    ]
    if phone:
        lines += [
            "- 舞台は**カフェの店内（席）から動かさない**。自宅・廊下・玄関・ベッド・歩道・"
            "信号の描写に移らない（sceneNote も「席で電話中」にする）。",
            "- 電話の相手の声は書かない（返答待ちの間だけ空ける）。"
            "通話は「じゃあ、またね」のような一言で切る（長い別れの挨拶を並べない）。",
            "- 通話を切ったあとは、席で飲み物を飲む・ノートを開くなどの店内の動作で"
            "余韻を作り、【終わり方（場面転換）】の指定で終える（退店・会計は書かない。"
            "切ったあとに別の相手と話し始めない）。",
            "- 約束の時期は 1 つに決める（同じ通話で「週末」と「来週」を混ぜない）。",
        ]
    else:
        lines += [
            "- 店の外を持ち込まない。窓の外は「雨・灯り・人の気配」まで。"
            "信号・横断歩道・駅前・一駅・電車の音・街の音・街路樹・帰り道の景色を"
            "**店内の情景として描写しない**（客の話題にも出さない）。",
            "- 何かを始めると言ったら（「そろそろ作業しよう」「書きものしよっか」）、"
            "その場で動作の音（typing / page_turn など）に切り替え、"
            "宣言のあと 3 行以上その話を続けない。作業中の雑談は短い相槌だけにする。",
            "- 退店・会計・帰り支度は書かない（場面転換のドアの開閉・ドアベルは機械側が置く）。"
            "感謝・名残惜しさの心情描写を並べず、最後は【終わり方（場面転換）】の"
            "動作の効果音と間で締める。"
            "肩を叩く・手を握る・腕を組む・ハグのような身体接触は書かない"
            "（聞き手は隣の席。音のしない接触は字幕だけで浮く）。",
            # 2026-12-08 の第 5 回試聴: 帰りそうな雰囲気 → 会話に戻る／締めの挨拶ループ。
            "- 「そろそろ帰ろう」「お会計」「帰りましょう」のような退店の予告は書かない"
            "（言ったのに退店しないと、着地しかけた話が巻き戻って聞こえる。"
            "退店の合図は機械側が枠末に置く）。",
            "- 別れの挨拶は書かない。最後は【終わり方（場面転換）】の動作音と間で締める"
            "（同じ挨拶や同じ一文の繰り返しで尺を埋めない）。",
            "- 約束の時期は 1 つに決める。同じ会話で「週末にまた来よう」と言ったあとに"
            "「来週も来ようか」と別の時期を足さない。",
            "- 食事を出す場面は「運ばれてくる → いただきます → 食べながらの会話 → "
            "ごちそうさま」の順に置く。**食べている間の会話を必ず挟み**、"
            "「お待たせしました」の直後に「ごちそうさま」を置かない"
            f"（{MEAL_MIN_GAP_SEC:.0f} 秒未満は `meal_pacing_findings()` が警告する）。",
        ]
    lines += [
        "- 効果音の `label` は字幕にそのまま出る。短い「〜音」にする"
        "（例:「カップを置く音」「ページをめくる音」）。「背景音」「環境音」「BGM」"
        "のような制作側の言葉は書かない。",
    ]
    return "\n".join(lines)


def scene_profile_hint(profile: str = "normal", span: float = DEFAULT_SCENARIO_SPAN_SEC) -> str:
    """時間帯の込み具合（normal / quiet）を、行数・間隔・効果音の数字で伝える。

    `timeline_hint()` や `sfx_hint()` の数字と同じ出所（`scenario_quality`）を
    使う。深夜（quiet）は「静かさ」を守ることを優先し、無理に会話を埋めさせない。
    """
    low, high = pacing_target(span, profile)
    sfx_low, sfx_high = scene_sfx_per_hour(profile)
    brew_low, brew_high = scene_brew_per_hour(profile)
    pace_min, pace_max, _hard = scene_pace_interval(profile)
    minutes = max(1, int(round(span / 60.0)))
    span_sfx_low = max(1, int(round(span / 3600.0 * sfx_low)))
    span_sfx_high = max(span_sfx_low + 1, int(round(span / 3600.0 * sfx_high)))
    if profile == "quiet":
        return "\n".join(
            [
                "【この枠の空気（深夜の静けさ）】",
                "- 深夜の店内。客は少なく、声を張らない。隣の席の会話が"
                "聞こえる程度の静けさで、笑い声も控えめにする。",
                f"- 会話は {minutes} 分で {low}〜{high} 行。1 行の頭から次の行の頭まで"
                f" {_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒（平均 {scene_pace_mean(profile):.1f} 秒）。"
                "沈黙を恐れず、間を長めに取る。行数を埋めるために話題を足さない。",
                f"- 効果音は 1 時間に {sfx_low}〜{sfx_high} 個"
                f"（{minutes} 分で {span_sfx_low}〜{span_sfx_high} 個）まで。"
                "大きな音・金属音の連打・驚かせる音を置かない。",
                f"- マスターがコーヒーを淹れる音（coffee_brew）は 1 時間に "
                f"{brew_low}〜{brew_high} 回。静けさの一部として鳴らす。",
                "- 静かさを「無音」で埋めず、カップを置く音・ページをめくる音・"
                "椅子のきしみなど、小さな動作の音で空気を作る。",
            ]
        )
    return "\n".join(
        [
            "【この枠の空気（ふつうの店内）】",
            "- ふつうの時間帯。席の近くの会話が聞こえる程度のにぎわいがある。",
            f"- 会話は {minutes} 分で {low}〜{high} 行。1 行の頭から次の行の頭まで"
            f" {_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒（平均 {scene_pace_mean(profile):.1f} 秒）。"
            "行数を埋めるために話題を足さない。",
            f"- 効果音は 1 時間に {sfx_low}〜{sfx_high} 個"
            f"（{minutes} 分で {span_sfx_low}〜{span_sfx_high} 個）まで。"
            "動作に紐づけて置く。",
            f"- マスターがコーヒーを淹れる音（coffee_brew）は 1 時間に "
            f"{brew_low}〜{brew_high} 回。",
        ]
    )


def sfx_hint(
    phone: bool = False,
    span: float = DEFAULT_SCENARIO_SPAN_SEC,
    profile: str = "normal",
) -> str:
    """効果音の置き方（動作に紐づける・鳴ったら反応する・背景の淹れる音）。

    `profile="quiet"`（深夜）は 1 時間 10〜15 個へ抑える。同じ台本でも
    効果音が多いと「隣の席」ではなく「効果音の編集」に聞こえるため、
    時間帯で密度を変える（`scenario_quality.SCENE_SFX_PER_HOUR`）。
    """
    sfx_low, sfx_high = scene_sfx_per_hour(profile)
    brew_low, brew_high = scene_brew_per_hour(profile)
    low = max(1, int(round(span / 3600.0 * brew_low)))
    high = max(low + 1, int(round(span / 3600.0 * brew_high)))
    # 30 分枠の個数は「1 時間あたり」を半分にした目安（端数は切り捨て）。
    span_low = max(1, int(round(span / 3600.0 * sfx_low)))
    span_high = max(span_low + 1, int(round(span / 3600.0 * sfx_high)))
    lines = ["【効果音の置き方（唐突にしない）】"]
    if profile == "quiet":
        # 深夜だけ「1 時間あたり」の上限を名指しする（normal の文言は変えない）。
        lines.append(
            f"- この枠の効果音は 1 時間に {sfx_low}〜{sfx_high} 個"
            f"（{span / 60:.0f} 分で {span_low}〜{span_high} 個）まで。"
            "台詞より多く鳴らさない（音で尺を埋めない）。"
        )
    lines += [
        "- 効果音は動作に紐づける（置く・めくる・立つ・歩く・ドア）。思いつきで置かない。",
        "- 効果音を置いたら、直後の 1〜2 行で誰かが反応する（「今の、常連さんかな」"
        "「あ、すみません」）。反応させたくないなら、その効果音を置かない。"
        "（背景の淹れる音だけは例外。下記）",
        "- セリフで音を話題にするなら、その台詞の直前か同時に鳴らす。"
        "「ベルが鳴ったね」と言った数秒後にベルを鳴らさない。",
        "- 入店の効果音（door_open）は「客が増えた」という情報。"
        "会話の腰を折る一言を一度入れる。人数が増えるときだけ使う。"
        "door_bell はシナリオ転換（ブロック境界）専用なので、通常の入店には使わない。",
        "- 人数が変わる行（`present` を変える最初の行）の前後には、必ず動作の音を置く。"
        "加わる → door_open（その 30 秒以内）、抜ける → chair_pull。"
        "組が丸ごと入れ替わるときは door_open（椅子だけでは別の組だと分からない）。"
        "音の無い入れ替わりは「唐突」に聞こえる。",
        "- シナリオ転換（ブロック境界）の合図（`exit_sequence` = 椅子 → 足音 → ドア開け → ドア閉め、"
        "枠頭の `door_bell`）は機械側が自動で置く。最後の 30 行に `door_open` / "
        "`door_close` / `door_bell` / `exit_sequence` を書かない"
        "（入店・入れ替えの合図は上の `present` のルールに従う）。"
        "最後は動作の効果音（`typing` / `page_turn` / `cup_put_table` など、1〜2 個）を"
        "置き、間と無言の余韻で締める。",
        "- 同じ効果音を短い間に連続で置かない（金属音の連打は耳につく）。",
        f"- {_fmt_sec(scene_pace_interval(profile)[1])} 秒以上空く行間には、se の総数上限を超えない範囲で"
        "間に効果音を 1 つ置く（無言が長く残る枠だけ。上限に達している枠は無言のままでよい）。",
        "- 客の動作の音は同じものに偏らせない（cup_put / chair_pull ばかりにしない）。"
        "場面に合えば typing（ノート PC のキーボード）・phone_tap（スマホ操作）・"
        "phone_vibrate（スマホの振動）・ice_glass（冷たい飲み物）・page_turn（本）・"
        "pour_water も 1 枠で 1 回は使う。"
        "スマホの操作音に typing を使わない（キーボードの音になる）。"
        "音が鳴らない枠は「隣の席が静かすぎる」と感じられる。",
        "- 布の音は cloth_rustle（座り直す・上着を直す）と cloth_fall（上着を脱いで膝に置く）。"
        "手元の動作にも専用の音がある: put_item（物を置く）・bag_open / bag_put（鞄を開ける・置く）・"
        "zipper（ファスナー）・cup_stir（スプーンで混ぜる）・paper_rustle（紙を広げる・包みを開ける）・"
        "pen_write（ペンで書く・サインする）・pen_click（ペンを置く・ノックする）。"
        "「鞄から財布を出す」「上着のファスナーを下ろす」「包みを開ける」のような動作にはこれらを使う。"
        "会計のレジは register_open（客が会計を済ませた直後・店主がレジを打つ場面）。"
        "**音源の無い動作（食事をする・腕を伸ばすだけ）は効果音を置かない**"
        "（無音のままでよい。typing や paper_rustle で代用しない）。",
        "- 店内 BGM・有線・流れている曲を話題にしない（実際には流していない）。"
        "音の話をするなら、ドアベル・カップ・足音など実際に鳴る音にする。",
        f"- 背景でマスターがコーヒーを淹れている音は `coffee_brew` を 1 時間に {low}〜{high} 回。"
        "ミル→エスプレッソが自動で続くので、客の会話が続いている途中に置くだけでよい。"
        "鳴ったことに誰も触れなくてよい（店の空気として鳴らす）。"
        "抽出音だけを短く 1 回鳴らしたいときは espresso_machine を使う。",
    ]
    if phone:
        lines += [
            "- この枠も**店内**。店内の効果音（" + ", ".join(INDOOR_SFX) + "）と "
            "phone_tap / phone_vibrate を使う。",
            "- 足音（footsteps）は使わない（席に座ったままの通話で、歩きながら話している音になる）。"
            "屋外・自宅の音（信号待ち・鍵・玄関）は置かず、必要なら se の label に"
            "「隣の席の物音」のように店内の音として書く。",
            "- 窓の外は雨音・灯り・人の気配までにする（信号・横断歩道・駅前を出さない）。",
        ]
    else:
        lines += [
            "- この枠は店内。屋外の情景・音（信号・横断歩道・交差点・クラクション・車道・"
            "踏切）を出さない。窓の外は雨音・灯り・人の気配までにする。"
            "「信号が変わった」「信号待ち」は店内の会話に出さない。",
        ]
    return "\n".join(lines)


def rotation_hint(recent: list[dict]) -> str:
    """直近の枠（空気感）と使い回しやすい話題を渡し、同じ切り口を避けさせる。

    `recent` は /internal/next-slot-config が返す直近 12 枠の sceneNote（新しい順）。
    API が返さない（古い API・ローカル実行）場合は空リストで呼ぶ。
    D1 実測（2026-12-06〜07 の 16 枠）では「温かい飲み物」10 枠・「静かなカフェ」
    9 枠・「冬」10 枠で、sceneNote がテンプレ化していた。直近を広く見せたうえで、
    書き出しの言い回し自体を禁じる。
    """
    scenes = [
        (str(item.get("slot") or ""), str(item.get("sceneNote") or "").strip())
        for item in recent
        if isinstance(item, dict) and str(item.get("sceneNote") or "").strip()
    ]
    lines = ["【直近の枠と重ならないようにする】"]
    if scenes:
        lines.append("- 直近の枠（新しい順・抜粋）:")
        for slot, note in scenes[:8]:
            lines.append(f"  - {slot}: {note}")
        lines.append(
            "- 直近と同じ関係・同じ組み合わせ・同じ話の切り口を繰り返さない"
            "（別の客が別の用事で来ている、という前提で書く）。"
        )
        lines.append(
            "- sceneNote の書き出しを真似ない（「静かなカフェで」「温かい飲み物を片手に」"
            "「冬の朝」「年の瀬」「ぼんやり」「穏やかな」「窓際」は使わない）。"
            "場所・時間帯・客の用事のどれかを、直近と変える。"
        )
    lines.append(
        "- 使い回しが目立つ話題: "
        + "／".join(REPEATED_TOPIC_TERMS)
        + f"。使うなら枠内で {REPEATED_TOPIC_MAX_LINES} 行まで、かつ役割を変える"
        "（雑談 → 伏線／思い出／関係性の話）。"
    )
    lines.append(
        "- 話題の種は毎枠すべてを使わない。1 枠で選ぶのは 4〜6 個までにし、"
        "半分以上は【時期を問わない話題の種】から選ぶ。"
    )
    return "\n".join(lines)


def spoken_cast_count(lines: list[dict]) -> int:
    """同時に居る人数の最大を返す（`present` が無ければ話者の種類数）。

    sceneNote の人数と比べるときに使う。ショートエピソードは別の席の組なので、
    枠全体の話者を数えると本編の 2 人＋小話の 2 人で 4 人になり、sceneNote と
    食い違ってしまう（本編の人数は `present` の最大で分かる）。
    """
    sizes = [
        len(line.get("present") or [])
        for line in (lines or [])
        if isinstance(line, dict) and isinstance(line.get("present"), list)
    ]
    if sizes:
        return max(sizes)
    return len(
        {
            str(line.get("speaker_id"))
            for line in (lines or [])
            if isinstance(line, dict) and line.get("speaker_id")
        }
    )


def warn_scenario_quality(meta: dict, config: dict) -> None:
    """生成後の偏り（sceneNote のテンプレ化・季節語の寄り）を件数だけで知らせる。

    セリフ本文はログに出さない方針のため、件数と類似度だけを出す。
    生成自体は止めない（プロンプトで直し、必要なら人間が枠を見直す）。
    """
    note = str(meta.get("sceneNote") or "")
    phrases = repeated_scene_phrases(note)
    if phrases:
        print(f"[WARN] scene_note template={len(phrases)}（定番の言い回しが残っています）")

    recent = config.get("recent")
    recent_notes = [
        str(item.get("sceneNote") or "")
        for item in (recent if isinstance(recent, list) else [])
        if isinstance(item, dict)
    ]
    similarity, _ = most_similar_scene_note(note, recent_notes)
    if similarity >= SCENE_NOTE_SIMILARITY_MAX:
        print(f"[WARN] scene_note similar={similarity:.2f}（直近の枠と似ています）")

    lines = [line for line in (meta.get("lines") or []) if isinstance(line, dict)]
    body = "\n".join(str(line.get("text") or "") for line in lines)
    hours = max(1.0, to_float(meta.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC) / 3600.0)
    per_hour = season_term_count(body) / hours
    if per_hour > SEASON_TERMS_PER_HOUR_MAX:
        print(
            f"[WARN] season_terms={per_hour:.0f}/h > {SEASON_TERMS_PER_HOUR_MAX}"
            "（季節の話題に寄っています）"
        )
    phrase_lines = sum(1 for line in lines if SEASON_PHRASE in str(line.get("text") or ""))
    if phrase_lines > SEASON_PHRASE_LINES_MAX:
        print(
            f"[WARN] season_phrase_lines={phrase_lines} > {SEASON_PHRASE_LINES_MAX}"
            "（飲み物の言い回しが繰り返されています）"
        )
    # 冬の夜明け前に「春」の語が混ざっていないか（季節感の食い違い）。
    season = config.get("season") if isinstance(config.get("season"), dict) else None
    season_mismatches = season_mismatch_findings(
        lines, season, config.get("slot") or ""
    )
    if season_mismatches:
        first = season_mismatches[0]
        print(
            f"[WARN] season_mismatch={len(season_mismatches)}"
            f"（t={to_float(first.get('t'), 0.0):.0f} の「{first.get('term')}」。"
            "冬の夜明け前に春の語は使わない）"
        )
    # 家事・買い物・靴の話が、枠のお題に無いまま混ざっていないか。
    requested = slot_requested_text(config)
    errands = [
        item
        for item in off_topic_errand_findings(lines)
        if str(item.get("term") or "") not in requested
    ]
    if errands:
        first = errands[0]
        print(
            f"[WARN] off_topic_errand={len(errands)}"
            f"（t={to_float(first.get('t'), 0.0):.0f} に枠のお題と関係のない"
            "家事・買い物・靴の話が混ざっています）"
        )

    duration = to_float(meta.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC)

    # 誤字脱字の疑い（本文は出さない。件数と t だけ）
    proof = proofread_slot(lines)
    if proof:
        where = ", ".join(f"t={to_float(item.get('t'), 0.0):.0f}" for item in proof[:5])
        print(
            f"[WARN] proofread={len(proof)}（誤字脱字の疑い: {where}）。"
            "機械で直せる型は autofix（AI なし）で直し、"
            "残りは validate の警告と読みの指摘で扱います"
        )

    # 枠の終わりを「……」で埋めていないか（残り時間の水増しに見える）
    tail = tail_pause_findings(lines, duration)
    if tail:
        print(f"[WARN] tail_pause={len(tail)}（枠の終わりを「……」で埋めています）")

    # 食事のテンポ（運ばれてくる → いただきます → ごちそうさま が短すぎないか）
    meals = meal_pacing_findings(lines)
    if meals:
        first = meals[0]
        print(
            f"[WARN] meal_pacing={len(meals)}"
            f"（t={to_float(first.get('start'), 0.0):.0f} の「いただきます」から"
            f" {to_float(first.get('gap'), 0.0):.0f} 秒で「ごちそうさま」。"
            f"食べている間の会話を入れてください）"
        )

    # 同じ語が同じ時間帯に何度も出ていないか（同じ話題の引き延ばし）
    topics = topic_concentration(lines)
    if topics:
        first = topics[0]
        print(
            f"[WARN] topic={first['word']} lines={first['lines']}"
            f"（{to_float(first['window'], 0.0) / 60:.0f} 分〜の 15 分で同じ話題を引き延ばしています）"
        )
    slot_topics = topic_slot_findings(lines)
    if slot_topics:
        first = slot_topics[0]
        print(
            f"[WARN] topic={first['word']} lines={first['lines']}"
            f"（枠全体で同じ語が繰り返されています。1 つの話題は 8〜10 分で着地させる）"
        )

    # 入店・退店の合図になっていない `door_bell` が残っていないか。
    stray_bells = stray_door_bell_findings(lines, meta.get("se") or [])
    if stray_bells:
        first = stray_bells[0]
        print(
            f"[WARN] stray_door_bell={len(stray_bells)}"
            f"（t={to_float(first.get('t'), 0.0):.0f} のベルが入退店の合図になっていません）"
        )

    # 退店した組が同じ枠で会話を再開していないか（チャンク境界の名残）
    resume = exit_resume_findings(lines, meta.get("se") or [], duration)
    if resume:
        first = resume[0]
        print(
            f"[WARN] exit_resume={len(resume)}（t={to_float(first.get('t'), 0.0):.0f} で退店 → "
            f"t={to_float(first.get('after'), 0.0):.0f} から会話が再開）"
            "。退店した組を同じ枠で再入店させない"
        )

    # 席の組が音も無しに入れ替わっていないか（唐突な交代）
    swaps = group_swap_findings(lines, meta.get("se") or [])
    if swaps:
        first = swaps[0]
        kind = "全員入れ替え" if first.get("swap") else "増減"
        print(
            f"[WARN] group_swap={len(swaps)}（t={to_float(first.get('t'), 0.0):.0f} で "
            f"{kind} +{int(first['added'])}/-{int(first['removed'])} 人、動作の音なし）"
            "。`present` を変える行の前後に入店（door_open）か椅子（chair_pull）の音を置く"
        )

    # 話者が `lines[].present` に入っていない（聞き手には居ない人が喋っている）
    missing_present = speaker_not_in_present_findings(lines)
    if missing_present:
        first = missing_present[0]
        print(
            f"[WARN] present_missing={len(missing_present)}（t={float(first['t']):.0f} の"
            f" {first['speaker']} が present に居ません）"
            "。話す人はその行の present に入れる"
        )

    # 同じモチーフ（話題の型）を別の組でもう一度やっていないか
    motifs = motif_repeat_findings(lines)
    if motifs:
        first = motifs[0]
        print(
            f"[WARN] motif={first['motif']} lines={int(first['lines'])}"
            f"（{int(first['blocks'])} 組で同じ話をやり直しています。"
            f"t={to_float(first['first_t'], 0.0):.0f} から）。組が変わったら話題も変える"
        )

    # 実在の企業・店・サービス名（商標・誹謗中傷を避ける。2026-12-08 にクックパッドが出た）
    brands = brand_name_findings(lines)
    if brands:
        names = ", ".join(str(item["name"]) for item in brands[:3])
        print(
            f"[WARN] real_brand={len(brands)}（{names}）。実名は架空の名前に置き換える"
            "（例: レシピアプリ・近所の喫茶店・動画サイト）"
        )

    # 同じ一文の繰り返し（別れの挨拶ループ）。本文は出さず、回数と t だけ。
    repeats = repeated_line_findings(lines)
    if repeats:
        first = repeats[0]
        print(
            f"[WARN] repeated_line={len(repeats)}（最多 {int(first['count'])} 回: "
            f"t={to_float(first['first_t'], 0.0):.0f}〜{to_float(first['last_t'], 0.0):.0f}）"
            "。同じ台詞を繰り返して尺を埋めない"
        )

    # 同じ話者が自分の問いに自分で答えていないか（会話が成立していない）。
    self_answers = self_answer_findings(lines)
    if self_answers:
        first = self_answers[0]
        print(
            f"[WARN] self_answer={len(self_answers)}（t={float(first['t']):.0f} で同じ話者が"
            f"「{first['term']}」と自分の問いに答えています。相手の行を挟む）"
        )

    # 短い間の「ほぼ同じ台詞」（近い間隔の完全一致も含む）。
    duplicates = near_duplicate_findings(lines)
    if duplicates:
        first = duplicates[0]
        print(
            f"[WARN] near_duplicate={len(duplicates)}（t={float(first['prev_t']):.0f} と"
            f" t={float(first['t']):.0f} が類似 {float(first['ratio']):.2f}。"
            "同じことを言い直さない）"
        )

    # 同じ役の行の重複（同じ話者が続けて話す・直前と同じことを言い直す）。
    # 1 人枠（話者が 1 人だけ）は同じ話者が続くのが成立条件なので対象外。
    same_runs = same_speaker_run_findings(lines)
    if same_runs:
        longest = max(same_runs, key=lambda item: int(item["lines"]))
        print(
            f"[WARN] same_speaker_run={len(same_runs)}（t={to_float(same_runs[0]['t'], 0.0):.0f} から"
            f" 最長 {int(longest['lines'])} 行: t={to_float(longest['t'], 0.0):.0f}）。"
            "同じ役の行を重複させない（2 人以上の枠は 1 行ごとに話者を交代する・1 人枠は除く）"
        )
    same_duplicates = same_speaker_near_duplicate_findings(lines)
    if same_duplicates:
        first = same_duplicates[0]
        print(
            f"[WARN] same_speaker_near_duplicate={len(same_duplicates)}（t="
            f"{to_float(first['prev_t'], 0.0):.0f} と t={to_float(first['t'], 0.0):.0f} が"
            f" 同じ役で類似 {float(first['ratio']):.2f}）。同じ役が同じことを言い直さない"
        )

    # 1 行に 3 文以上（v15: 1 行は 1〜2 文まで。2 文目は 1 文目の補足・共感・展開）。
    long_lines = long_sentence_findings(lines)
    if long_lines:
        first = long_lines[0]
        print(
            f"[WARN] line_sentences={len(long_lines)}（t={to_float(first['t'], 0.0):.0f} の"
            f" 1 行が {int(first['sentences'])} 文）。1 行は 1〜2 文までにし、"
            "2 文目は 1 文目の補足・感想にとどめる"
        )

    # A→B→A の話題ピンポン（2 行前と同じ話題へ戻り、1 行前とは別の話題）。
    # 「そういえば」のような定型句が無いため、`topic_switch_findings()` では
    # 拾えない（実測 2026-12-14 の watercolor ↔ cleaning の 4 往復）。
    pingpongs = topic_pingpong_findings(lines)
    if pingpongs:
        first = pingpongs[0]
        print(
            f"[WARN] topic_pingpong={len(pingpongs)}（t={to_float(first['t'], 0.0):.0f} から"
            f" {int(first['lines'])} 行、2 行前の話題へ戻る並び）"
            "。1 つの話題の具体を深め、A→B→A で往復しない"
        )
    # 語彙が一致しない型の話題ピンポン（隣の行と内容語が 8 行つながらない）。
    scatters = topic_scatter_findings(lines)
    if scatters:
        first = scatters[0]
        print(
            f"[WARN] topic_scatter={len(scatters)}（t={to_float(first['t'], 0.0):.0f} から"
            f" {int(first['lines'])} 行、隣の行と話題がつながっていない）"
            "。1〜2 行おきに別の話題へ飛ばない"
        )

    # 別れの挨拶の使い回し（「お疲れ様でした。」×18 のような締めのループ）
    greetings = farewell_greeting_findings(lines, duration)
    if greetings:
        first = greetings[0]
        print(
            f"[WARN] farewell_greeting={first['term']} lines={int(first['lines'])}"
            "（同じ挨拶を言い直して時間を埋めています。1 回ずつでよい）"
        )

    # 枠の終わりだけの別れの挨拶ループ（合計の per_hour では薄まる型）
    loops = farewell_loop_findings(lines, duration)
    if loops:
        first = loops[0]
        print(
            f"[WARN] farewell_loop={int(first['lines'])}（t={to_float(first.get('t'), 0.0):.0f} からの"
            f"締めで同じ挨拶 ×{int(first['same'])}）。締めの挨拶で尺を増やさない"
        )

    # 締めが「別れの挨拶の寄せ集め」になっていないか（毎回違う挨拶を並べる型）。
    # 実測 2026-12-11 の 4 人枠は最後の 150 秒に 15 行 / 11 種類の挨拶が並んでいた。
    clusters = farewell_cluster_findings(lines)
    for item in clusters:
        level = "WARN" if item.get("level") == "warn" else "INFO"
        print(
            f"[{level}] farewell_cluster={int(item['lines'])}行/{int(item['terms'])}種類"
            f"（t={to_float(item.get('t'), 0.0):.0f} からの {FAREWELL_CLUSTER_WINDOW_SEC:.0f} 秒に"
            f"別れの挨拶が集中。同じ一文は最大 ×{int(item['same'])}）"
            "。1 人 1 回ずつで締め、挨拶を並べて尺を埋めない"
        )

    # 締めが入店のベル（door_bell）だけで終わっていないか（閉まる音が無い）
    exit_doors = exit_door_findings(lines, meta.get("se") or [], duration)
    if exit_doors:
        first = exit_doors[0]
        print(
            f"[WARN] exit_door={first['sound']}（t={to_float(first.get('t'), 0.0):.0f} が最後の"
            f"ドア音。別れの挨拶は t={to_float(first.get('farewell_t'), 0.0):.0f} から）"
            "。退店は door_close で閉めて終える（ベルは入店の音）"
        )

    # 最後の door_close の直前に椅子・足音があるか（最後の台詞から 50 秒後に
    # いきなり閉まる音だけ、を防ぐ）。警告だけ。自動挿入は実データを見てから。
    departures = exit_departure_findings(lines, meta.get("se") or [], duration)
    if departures:
        first = departures[0]
        missing = "・".join(str(item) for item in first["missing"])
        print(
            f"[WARN] exit_departure={len(departures)}（t={float(first['door_t']):.0f} の"
            f"閉まる音の直前 10 秒に {missing} が無い。最後の台詞 t="
            f"{float(first['last_line_t']):.0f} の {float(first['gap']):.0f} 秒後）"
            "。最後の一言 → 椅子 → 足音 → ドアの順にする"
        )

    # 範囲の途中で初めて席に現れた人物に入店・着席の合図が無いか（`present` の増加）
    firsts = first_appearance_cue_findings(lines, meta.get("se") or [])
    if firsts:
        first = firsts[0]
        print(
            f"[WARN] first_appearance={len(firsts)}（t={float(first['t']):.0f} で"
            f" {first['speaker']} が初めて席に。前後 30 秒に入店・椅子の音なし）"
            "。増えるなら範囲の頭にまとめるか、入店の音を置く"
        )

    # 効果音の説明（`se[].label`）が無いもの（後から足した SE は sound だけ）。
    missing_labels = missing_sfx_label_findings(meta.get("se") or [], limit=99)
    if missing_labels:
        sounds = ", ".join(
            sorted({str(item["sound"]) for item in missing_labels})[:5]
        )
        print(
            f"[WARN] sfx_label_missing={len(missing_labels)}（{sounds} に説明がありません）"
            "。字幕では「物音」になるため、`label` を付ける"
        )

    # 閉めたドアより後ろに台詞・効果音が残っていないか（`trim_after_exit_door()` の抜け）
    tails = exit_tail_trailing_findings(lines, meta.get("se") or [], duration)
    if tails:
        first = tails[0]
        print(
            f"[WARN] exit_tail=line{int(first['lines'])}/se{int(first['se'])}"
            f"（t={float(first['door_t']):.0f} のドアのあとに残っています）"
            "。閉めたあとは台詞も効果音も置かない"
        )

    # 最後の台詞が枠の終わりに重なっていないか（枠の終わり 1 秒以内に始まる行は警告）
    last_ratio = last_line_ratio_findings(lines, duration)
    if last_ratio:
        first = last_ratio[0]
        print(
            f"[WARN] last_line={float(first['ratio']) * 100:.1f}%"
            f" > {float(first['max_ratio']) * 100:.2f}%（最後の台詞が t="
            f"{to_float(first.get('t'), 0.0):.0f}・枠の終わり {LAST_LINE_MIN_TAIL_SEC:.0f} 秒以内）。"
            "最後の台詞を枠の終わりに重ねない"
        )

    # 「帰ろう」と言ったのに退店せず会話が続く（帰りそうで帰らない）
    lingers = exit_linger_findings(lines, meta.get("se") or [], duration)
    if lingers:
        first = lingers[0]
        print(
            f"[WARN] exit_linger={len(lingers)}（t={to_float(first.get('t'), 0.0):.0f} の"
            f"「{first['term']}」のあと {int(first['lines'])} 行 / {int(first['sec'])} 秒 退店していません）"
            "。一度「帰ろう」と言ったら退店まで運ぶ"
        )

    # 「そういえば」など話題の切り替え定型句の多用（毎回同じ運びに聞こえる）
    switches = topic_switch_findings(lines, duration)
    if switches:
        first = switches[0]
        print(
            f"[WARN] topic_switch={first['term']} lines={int(first['lines'])}"
            f" per_hour={float(first['per_hour']):.1f}"
            "（話題の入り方を変える）"
        )

    # 実際には流していない店内BGM・選曲を話題にしていないか（禁止事項）
    bgm = bgm_topic_findings(lines)
    if bgm:
        where = ", ".join(f"t={to_float(item.get('t'), 0.0):.0f}" for item in bgm)
        print(
            f"[WARN] bgm_topic={len(bgm)}（{where} で店内BGM・曲の話）。"
            "実際に鳴る音（ドアベル・カップ・足音）の話にする"
        )

    # 台詞に英単語・日本語以外の文字が混ざっていないか（2026-12-23 の実測）
    anomalies = text_anomaly_findings(lines)
    if anomalies:
        where = ", ".join(f"t={to_float(item.get('t'), 0.0):.0f}" for item in anomalies)
        kinds = sorted({term for item in anomalies for term in item.get("terms") or []})
        print(
            f"[WARN] text_anomaly={len(anomalies)}（{where} に {'/'.join(kinds)}）。"
            "台詞は日本語だけで書く"
        )

    # 枠の中で口調（丁寧さ）が崩れていないか（2026-12-23 の指摘）。
    # 常体そのものは普通にあるので（127 枠中 43 枠）、途中で丁寧さが変わる・
    # ぶっきらぼうな語尾・「丁寧／上品」の属性なのに常体、の 3 つだけを拾う。
    tones = tone_findings(lines, meta.get("attributes"))
    if tones:
        drift = [item for item in tones if item.get("kind") == "drift"]
        rough = [item for item in tones if item.get("kind") == "rough"]
        mismatch = [item for item in tones if item.get("kind") == "attribute"]
        if drift:
            first = drift[0]
            print(
                f"[WARN] tone_drift={len(drift)}（t={to_float(first.get('t'), 0.0):.0f} の"
                f" {first.get('speaker')} が前半 {float(first.get('before') or 0.0):.2f}"
                f" → 後半 {float(first.get('after') or 0.0):.2f}）。"
                "同じ人の丁寧さを枠の最後まで変えない"
            )
        if rough:
            where = ", ".join(f"t={to_float(item.get('t'), 0.0):.0f}" for item in rough[:3])
            terms = sorted({str(item.get("term") or "") for item in rough})
            print(
                f"[WARN] tone_rough={len(rough)}（{where} に {'/'.join(terms)}）。"
                "ぶっきらぼうな語尾（じゃん・だぜ・だろ？・しなさい）は使わない"
            )
        if mismatch:
            first = mismatch[0]
            print(
                f"[WARN] tone_attribute={len(mismatch)}（t={to_float(first.get('t'), 0.0):.0f} の"
                f" {first.get('speaker')} が常体 {float(first.get('ratio') or 0.0):.2f}）。"
                "属性が「丁寧」「上品」なら丁寧語で通す"
            )

    # sceneNote の人数が、実際に喋った人数と食い違っていないか
    # （範囲ごとに生成して `merge_chunks()` が最初の sceneNote を採ると起こる）
    speakers = spoken_cast_count(lines)
    note_count = scene_note_cast_count(meta.get("sceneNote"))
    if note_count is not None and note_count != speakers:
        print(
            f"[WARN] scene_note_cast={note_count} speakers={speakers}"
            "（sceneNote の人数と実際に話した人数が違います）"
        )

    # 話題・席の組が変わるところに「間」が無い（唐突な切り替え）
    beats = switch_pause_findings(lines, meta.get("se") or [])
    if beats:
        first = beats[0]
        kind = "組の入れ替え" if first.get("kind") == "group" else "話題の切り替え"
        print(
            f"[WARN] switch_pause={len(beats)}（t={to_float(first.get('t'), 0.0):.0f} の"
            f"{kind}の前に「……。」が {int(first['pauses'])} 行だけで効果音も無い）"
            "。切り替えの前は効果音を置くか `t` を 6〜10 秒あける"
        )

    # 同じ組が居続ける時間が長すぎないか（回転率の低下＝中盤の間延び）
    segments = group_segment_findings(lines)
    if segments:
        first = segments[0]
        print(
            f"[WARN] group_segment={int(first['sec'])}秒"
            f"（t={to_float(first.get('t'), 0.0):.0f} から同じ組が居続けています）"
            "。1 組の連続は 20 分までにして、椅子・入店の音を挟んで組を入れ替える"
        )

    # 1 人だけで喋り続けていないか（組は同じまま相方が黙る＝独白で尺を稼ぐ）
    monologues = monologue_findings(lines)
    if monologues:
        first = monologues[0]
        print(
            f"[WARN] monologue={int(first['lines'])}行/{int(first['sec'])}秒"
            f"（t={to_float(first.get('t'), 0.0):.0f} から"
            f"{first['speaker']} が 1 人で話しています）"
            "。会話に戻す（相手に振る・相槌を挟む）＝1 人で 4 行以上続けない"
        )

    # 同じ数行の並びが周期で回っていないか（別れの挨拶ループの本体）
    cycles = cycle_findings(lines)
    if cycles:
        first = cycles[0]
        print(
            f"[WARN] cycle={int(first['lines'])}行/周期{int(first['period'])}行"
            f"（t={to_float(first.get('t'), 0.0):.0f} から同じ並びが回っています）"
            "。1 周で終えて退店へ進める（挨拶を並べて尺を埋めない）"
        )

    # 別れの挨拶のあとに同じ組が会話を再開していないか（偽の退店）
    resumes = farewell_resume_findings(lines, meta.get("se") or [])
    if resumes:
        first = resumes[0]
        print(
            f"[WARN] farewell_resume={len(resumes)}（t={to_float(first.get('t'), 0.0):.0f} で"
            f"別れたあと t={to_float(first.get('after'), 0.0):.0f} から会話が再開）"
            "。別れの挨拶をしたら同じ組は退場させる"
        )

    # 舞台が店の外（自宅・道・駅）になっていないか（sceneNote・効果音の label）
    premises = premises_findings(meta.get("sceneNote"), meta.get("se") or [])
    if premises:
        detail = ", ".join(f"{item['where']}:{item['term']}" for item in premises[:3])
        print(
            f"[WARN] premises={len(premises)}（{detail}）。舞台はカフェの店内に固定する"
            "（自宅・廊下・歩道・信号を舞台にしない）"
        )

    # 行間（無言）が長すぎないか（「喋る→数分黙る」の山）。
    # 役割配分の上限が `GAP_SEC_MAX`（30 秒）なので、そこを超えたら行数不足として警告する。
    gaps = long_gap_findings(lines, GAP_SEC_MAX, limit=99)
    if gaps:
        first = gaps[0]
        print(
            f"[WARN] long_gap={len(gaps)}（最大 {float(first['gap_sec']):.0f} 秒: "
            f"t={to_float(first['t'], 0.0):.0f} のあと）"
        )

    # 間の配り方（ゆっくりめの平均は保てているか・同じ秒数に潰れていないか）
    stats = gap_stats(lines, duration, voice_map(config))
    if int(stats["count"]) >= GAP_SAMPLES_MIN:
        print(
            f"[INFO] gap p10={stats['p10']:.2f}s median={stats['median']:.2f}s "
            f"p90={stats['p90']:.2f}s stdev={stats['stdev']:.2f}s"
        )
        if stats["p90"] <= GAP_SEC_MAX and stats["stdev"] < GAP_STDEV_WARN_SEC:
            print(
                f"[WARN] gap_flat stdev={stats['stdev']:.2f}s"
                f" < {GAP_STDEV_WARN_SEC:.2f}s（間が一定すぎます。"
                "相槌は詰め・考え込みは伸ばす）"
            )
        if stats["p90"] > GAP_SEC_MAX:
            print(
                f"[WARN] gap_long p90={stats['p90']:.1f}s"
                f" > {GAP_SEC_MAX:.0f}s（無言が長すぎます。行数を増やす）"
            )


# base_prompt（新テンプレート）が持つプレースホルダ。埋めずに送ると、モデルには
# `{cast_blocks}` という文字列だけが渡り、キャスト・直近の履歴・季節・尺が抜け落ちる。
# 2026-12-08 のデバッグ出力（20 分枠）が前半の 4 人会話のあと **同じ話者の 103 行の
# 独白**（帰り道・自宅・布団）になったのは、この未置換と「60 分前提の行数指示」が
# 重なったため（`.tmp/debug/*/prompt.txt` に `{cast_blocks}` が残っていた）。
TEMPLATE_PLACEHOLDERS: tuple[str, ...] = (
    "cast_blocks",
    "request_topic",
    "topic_seeds",
    "evergreen_seeds",
    "ending_type",
    "recent_slots",
    "season_label",
    "month",
    "time_of_day_hint",
    "duration_sec",
    # v4（2026-12-11）で追加された差し込み口。日付・明るさ・本題・避ける語。
    "calendar_context",
    "daylight_hint",
    # v16（2026-12-15）で追加。東京の決定的な架空天気（今日・この枠・過去7日）。
    "weather_hint",
    "topic_card",
    "avoid_terms",
)

# テンプレート自身が書いている内容を、コード側で二重に足さないための目印。
# 二重になると「店内のみ」と「退店後に場面を移す」のような矛盾した指示が並ぶ。
# **埋める前の本文**（`{request_topic}` などの記号が残っている状態）で照合する。
TEMPLATE_DUPLICATE_MARKERS: dict[str, tuple[str, ...]] = {
    "cast": ("{cast_blocks}",),
    "plan": ("逆算",),
    "topics": ("話題の種",),
    "sfx": ("door_open",),
    "timeline": ("タイムコード", "絶対秒"),
    "contract": ('"sceneNote"',),
    "theme": ("{request_topic}",),
}

# {time_of_day_hint} に入れる一文（API の timeOfDay コード別）。
TIME_OF_DAY_AIR: dict[str, str] = {
    "morning": "一日の始まり、モーニング、通学・通勤前の静かな支度と眠気覚ましの空気",
    "daytime": "ランチ後や午後のひと息、日差しや街の気配を感じる穏やかな昼下がり",
    "evening": "帰り道の空の色、一日の区切り、夕食前のちょっとした寄り道",
    "night": "静まり返った店内、一日の終わりの余韻、眠る前のぼんやりした思考",
}
TIME_OF_DAY_AIR_FALLBACK = "その時間帯らしい、落ち着いた店内の空気"


def cast_prompt_lines(config: dict) -> list[str]:
    """候補キャストを、base_prompt の `{cast_blocks}` に置く箇条書きにする。"""
    lines = []
    for member in config.get("cast") or []:
        if not isinstance(member, dict) or not member.get("id"):
            continue
        lines.append(
            "- speaker_id: {id} / 性別: {gender} / 年齢層: {age} / 属性の例（雰囲気＋性別）: {attribute} / 人物像: {persona}".format(
                id=member.get("id"),
                gender=member.get("gender") or "",
                age=member.get("ageGroup") or "",
                attribute=member.get("attributeHint") or member.get("name") or "",
                persona=member.get("persona") or "",
            )
        )
    return lines


def seed_list_text(value: object, fallback: str = "（指定なし）") -> str:
    """D1 の話題の種（JSON 配列 or 箇条書き）を、プロンプトへ置ける形に整える。"""
    raw = str(value or "").strip()
    if not raw:
        return fallback
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        parsed = None
    if isinstance(parsed, list):
        items = [str(item).strip() for item in parsed if str(item).strip()]
        if items:
            return "\n".join(f"- {item}" for item in items)
    return raw


# ---------------------------------------------------------------
# 場面転換（枠の終わり方）の型
# ---------------------------------------------------------------
# 2026-12-17: 「退店＋別れの挨拶」で締める型に偏り、別れの挨拶の検出で
# quality_blocked になる枠が続いた（実測 12/17 の 15:00 / 16:00）。
# 店内で完結する終わり方を A〜D の 4 系統・9 型に分け、枠ごとに機械が
# 1 つ指定する（`{ending_type}`）。終わりの合図（ドアの開閉・ドアベル）は
# 機械側が枠の冒頭と枠末に置くので、台本に書かせない。
#
# 型は枠の時刻（30 分枠の通し番号）から決定的に選ぶ:
#   - 同じ枠を再試行しても同じ型（プロンプトがぶれない）
#   - 巡回するので隣り合う枠は必ず別の型（同じ終わり方が続かない）
ENDING_TYPE_CYCLE: tuple[str, ...] = (
    "work",
    "master",
    "separate",
    "arrival",
    "meal",
    "ambience",
    "sleep",
    "phone",
    "seat_move",
)
# 1 人（電話）枠で使う型（同じ 2 人が残る前提の型は使わない）。
ENDING_TYPE_CYCLE_SOLO: tuple[str, ...] = (
    "work",
    "ambience",
    "separate",
    "sleep",
    "seat_move",
)
# 次の枠が案件枠（nextIsSponsor）のときは、静かな余韻で締める型だけにする。
ENDING_TYPE_CYCLE_QUIET: tuple[str, ...] = (
    "work",
    "ambience",
    "separate",
    "sleep",
    "meal",
    "seat_move",
)
ENDING_TYPES: dict[str, dict[str, str]] = {
    "work": {
        "family": "A",
        "label": "A 会話のモードが変わる（作業・勉強に移る）",
        "how": (
            "「じゃあ、やりますか」のような短い一言 → `typing`（キーボードを叩く音）や"
            " `page_turn`（ページをめくる音）→ 会話は増やさず、間と無言で締める。"
        ),
        "sfx": "typing / page_turn / pen_write / cup_put_table",
    },
    "separate": {
        "family": "A",
        "label": "A 会話のモードが変わる（各自が別のことを始める）",
        "how": (
            "話が尽きて片方がスマホを見る・本を開く。`phone_tap`（スマートフォンを操作する音）や"
            " `page_turn` を置き、短い相槌のあとは会話を増やさず静かに締める。"
        ),
        "sfx": "phone_tap / page_turn / cup_put_table / cup_stir",
    },
    "sleep": {
        "family": "A",
        "label": "A 会話のモードが変わる（片方が寝落ちする）",
        "how": (
            "片方が小声で「……寝てる」と言い、相手は起こさず静かにする。"
            "`cloth_rustle`（衣擦れの音）や `cup_put_table` を置き、声を落として"
            "無言の余韻で締める。"
        ),
        "sfx": "cloth_rustle / cup_put_table / coffee_brew",
    },
    "meal": {
        "family": "A",
        "label": "A 会話のモードが変わる（食事に入る）",
        "how": (
            "料理や飲み物が届いたところで話題を止め、`cup_put_table`（カップをテーブルに置く音）や"
            " `cup_stir`（スプーンで混ぜる音）の食器の音と短い「いただきます」で締める。"
            "「ごちそうさま」は食事の終わりの言葉として使ってよい（別れの挨拶にしない）。"
        ),
        "sfx": "cup_put_table / cup_stir / ice_glass / pour_water",
    },
    "master": {
        "family": "B",
        "label": "B 割り込みで終わる（マスターの音・気配に遮られる）",
        "how": (
            "話の途中でカウンターの音（`coffee_grinder` / `cup_put` / `register_open` /"
            " `coffee_brew`）が近づき、続きが聞き取れないまま終わる。マスターの声は"
            "台詞にせず、`se[].label` に気配だけ書く"
            "（例:「カウンターでマスターがカップを置く音」）。"
        ),
        "sfx": "coffee_grinder / cup_put / register_open / coffee_brew",
    },
    "phone": {
        "family": "B",
        "label": "B 割り込みで終わる（電話がかかってくる）",
        "how": (
            "「ごめん、ちょっと」と小声で電話に出る（席に座ったまま）。"
            "`phone_vibrate`（スマートフォンの振動音）→ 短い一言で締める。"
            "「出る」「外で」のような移動の言い方は書かず、`present` も変えない。"
        ),
        "sfx": "phone_vibrate / phone_tap",
    },
    "ambience": {
        "family": "C",
        "label": "C 聞き手の注意が移る（店内の音が強まって会話が埋もれる）",
        "how": (
            "会話が途切れがちになり、店内の音（`coffee_grinder` / `espresso_machine` /"
            " `coffee_brew` / `register_open`）が前に出て二人の声が小さくなる。"
            "最後の 1〜2 行は小声の相槌だけにして、間で締める。"
        ),
        "sfx": "coffee_grinder / espresso_machine / coffee_brew / register_open",
    },
    "arrival": {
        "family": "D",
        "label": "D 人の出入りで切り替える（新しい客が来る・入店）",
        "how": (
            "入口の気配に二人が視線を向け、「あ、こっち」のように一言だけ交わして終わる。"
            "ドアベルやドアの開閉は書かず、`chair_pull`（椅子を引く音）や `footsteps` と"
            "短い台詞で気配を伝える。新しい客に台詞を書かず、`lines[].present` は変えない。"
        ),
        "sfx": "chair_pull / footsteps / cup_put",
    },
    "seat_move": {
        "family": "D",
        "label": "D 人の出入りで切り替える（席の移動）",
        "how": (
            "「窓際に移ろうか」と席を移る。`chair_pull` → `footsteps` → `cup_put_table` で"
            "締める（店内なので店外・退店にはしない）。`present` は同じ 2 人のまま。"
        ),
        "sfx": "chair_pull / footsteps / cup_put_table",
    },
}


def slot_ordinal(slot: object) -> int | None:
    """枠（`2026-12-17T17:30`）を 30 分単位の通し番号にする（読めなければ None）。"""
    moment = parse_slot(str(slot or ""))
    if moment is None:
        return None
    return moment.toordinal() * 48 + moment.hour * 2 + (1 if moment.minute >= 30 else 0)


def ending_type_for_slot(slot: object, solo: bool = False, quiet: bool = False) -> str:
    """枠の時刻から終わり方の型を 1 つ選ぶ（決定的・隣り合う枠で別の型）。

    `solo` は 1 人（電話）枠、`quiet` は次の枠が案件枠のときに True。
    どちらも巡回表から選ぶので、隣り合う枠は同じ条件なら必ず別の型になる。
    """
    if solo:
        cycle = ENDING_TYPE_CYCLE_SOLO
    elif quiet:
        cycle = ENDING_TYPE_CYCLE_QUIET
    else:
        cycle = ENDING_TYPE_CYCLE
    index = slot_ordinal(slot)
    if index is None:
        return cycle[0]
    return cycle[index % len(cycle)]


def ending_type_for_config(config: dict) -> str:
    """`/internal/next-slot-config` の config から、この枠の終わり方の型を返す。"""
    return ending_type_for_slot(
        config.get("slot"),
        solo=is_phone_slot(config),
        quiet=bool(config.get("nextIsSponsor")),
    )


def ending_history_text(config: dict, limit: int = 4) -> str:
    """直近の枠の終わり方を並べる（同じ型を続けないための手がかり）。"""
    solo = is_phone_slot(config)
    rows: list[str] = []
    for item in (config.get("recent") or [])[:limit]:
        if not isinstance(item, dict):
            continue
        slot = str(item.get("slot") or "").strip()
        if not slot:
            continue
        kind = ending_type_for_slot(slot, solo=solo)
        rows.append(f"{slot}={ENDING_TYPES[kind]['label']}")
    return " / ".join(rows)


def ending_type_text(config: dict) -> str:
    """`{ending_type}` に差し込む、この枠の終わり方の指定（A〜D の 1 型）。"""
    kind = ending_type_for_config(config)
    spec = ENDING_TYPES[kind]
    lines = [
        f"系統 {spec['family']}｜{spec['label']}",
        f"- 進め方: {spec['how']}",
        f"- 使える効果音の例: {spec['sfx']}（既存のキーなら他でもよい。"
        "`door_bell` / `exit_sequence`（シナリオ転換専用）と枠末の `door_open` / `door_close` は機械側が置くので出力しない）",
    ]
    if is_phone_slot(config):
        lines.append(
            "- この枠は 1 人（電話）枠。通話の終わり（相手への一言1回と `phone_tap`）のあとに、"
            "この終わり方を店内の動作として置く（相手の返事・長い独り言を増やさない）。"
        )
    history = ending_history_text(config)
    if history:
        lines.append(f"- 直近の枠の終わり方（同じ型を続けない）: {history}")
    return "\n".join(lines)


def recent_slots_text(recent: object, limit: int = 12) -> str:
    """直近の枠（API が返す sceneNote）を、`{recent_slots}` 用の箇条書きにする。

    各枠に想定される終わり方の型も添える（前の枠と同じ終わり方を避けるため）。
    2026-12-17: 終わり方が退店に偏るのを抑えるため、`{ending_type}` と同じ
    決定的な割り当てを最近の枠にも表示する。
    """
    rows = [
        (
            str(item.get("slot") or ""),
            str(item.get("sceneNote") or "").strip(),
            ENDING_TYPES[ending_type_for_slot(item.get("slot"))]["label"],
        )
        for item in (recent or [])
        if isinstance(item, dict) and str(item.get("sceneNote") or "").strip()
    ]
    if not rows:
        return "（履歴なし。定番の書き出しと話題を避ける）"
    return "\n".join(
        f"- {slot}（終わり方: {ending}）: {scene}"
        for slot, scene, ending in rows[:limit]
    )


def template_mode_prompt(prompt: str) -> bool:
    """新テンプレート（`{cast_blocks}` などを持つ base_prompt）かどうか。"""
    return any(f"{{{key}}}" in prompt for key in TEMPLATE_PLACEHOLDERS)


def slot_moment(config: dict) -> datetime.datetime | None:
    """枠（`2026-12-11T12:00`）を naive datetime（JST）にする。読めなければ None。"""
    return parse_slot(str(config.get("slot") or ""))


def recent_topic_history(config: dict) -> list[dict]:
    """直近の本題の履歴（`{avoid_terms}` と種のクールダウン用）。

    `/internal/next-slot-config` が返す `topicHistory`（D1
    `system_configs.topic_history` の JSON 配列）を最優先で使う。ここには
    **種の id** が入っているので、`pick_for_slot()` の「直近 24 グループと
    同じ種は選ばない」が効く。以前は直近の `sceneNote` だけを渡していたため
    id が空で除外が空振りし、同じ種が 19 枠で 4 回出ていた（2026-12-12 実測）。

    履歴がまだ無い環境では、従来どおり `recent[].sceneNote` を材料にする
    （`{avoid_terms}` の文面は作れるが、id の重複除外は効かない）。
    """
    stored = parse_history(config.get("topicHistory"))
    if stored:
        return stored
    rows: list[dict] = []
    recent = config.get("recent")
    if not isinstance(recent, list):
        return rows
    for item in recent:
        if not isinstance(item, dict):
            continue
        text = str(item.get("sceneNote") or "").strip()
        if not text:
            continue
        rows.append(
            {"slot": str(item.get("slot") or ""), "id": "", "text": text, "domain": ""}
        )
    return rows


def calendar_context_text(config: dict) -> str:
    """`{calendar_context}`（今日の日付・行事の前/最中/後）。"""
    moment = slot_moment(config)
    if moment is None:
        return (
            "【日付の前提】\n"
            "- 枠の日付が読めない。日付・行事・季節を断定して書かない。"
        )
    return calendar_context(moment.date())


def daylight_text(config: dict, span_sec: float) -> str:
    """`{daylight_hint}`（日の出・日の入りと、この枠で書いてよい明るさ）。"""
    moment = slot_moment(config)
    if moment is None:
        return (
            "【窓の外の明るさ】\n"
            "- 枠の時刻が読めない。急な明暗の変化は書かない（1 枠 1 回まで）。"
        )
    return daylight_hint(
        moment.date(),
        moment.hour,
        moment.minute,
        max(0.0, float(span_sec or 0.0)) / 60.0,
    )


def weather_text(config: dict, span_sec: float) -> str:
    """`{weather_hint}`（東京の今日・この枠・過去7日の天気。実 API 不要）。"""
    moment = slot_moment(config)
    if moment is None:
        return (
            "【今日の天気・気温の前提】\n"
            "- 枠の日付が読めない。天気・気温を断定して書かない。"
        )
    return weather_hint(
        moment.date(),
        moment.hour,
        moment.minute,
        max(0.0, float(span_sec or 0.0)) / 60.0,
    )


def topic_picks(config: dict, span_sec: float = 0.0) -> list[dict]:
    """この枠の本題（グループ数 + 予備）。同じ枠なら毎回同じ話題になる。"""
    season = config.get("season") if isinstance(config.get("season"), dict) else {}
    try:
        return pick_for_slot(
            str(config.get("slot") or "unknown"),
            str(config.get("timeOfDay") or ""),
            float(span_sec or 0.0),
            str(season.get("key") or ""),
            history=recent_topic_history(config),
        )
    except (OSError, ValueError) as err:
        # 種のファイルが壊れていても生成は止めない（テンプレートは「候補なし」で動く）。
        print(f"[WARN] topic_seeds.json を読めません（本題カードなしで続行）: {err}")
        return []


def topic_card_text(config: dict, span_sec: float = 0.0, request_topic: str = "") -> str:
    """`{topic_card}`（グループごとの本題と予備 1 件）。"""
    return topic_card(
        topic_picks(config, span_sec),
        request_topic=request_topic,
        groups=groups_for_duration(float(span_sec or 0.0)),
    )


def avoid_terms_for(config: dict) -> str:
    """`{avoid_terms}`（定番ネタ＋直近の使い回し。店の基本語彙は避けさせない）。"""
    return avoid_terms_text(recent_topic_history(config))


def remember_topic_picks(api: "InternalApi", config: dict, span_sec: float = 0.0) -> bool:
    """この枠で使った本題を D1（`system_configs.topic_history`）へ書き戻す。

    書き戻さないと次枠の `pick_for_slot()` は履歴が空のままで、同じ種が短い間隔で
    繰り返される（2026-12-12 の 19 枠で同じ種が 4 回）。履歴は「次枠の偏りを
    減らす」ための材料なので、失敗しても枠は止めない（配信の前提ではない）。
    """
    slot = str(config.get("slot") or "").strip()
    picks = topic_picks(config, span_sec)
    if not slot or not picks:
        return False
    merged = append_history(config.get("topicHistory"), slot, picks)
    try:
        api.post(
            "system-config",
            {"updates": {"topic_history": json.dumps(merged, ensure_ascii=False)}},
            timeout=30.0,
        )
    except GenerateError as err:
        print(
            f"[WARN] slot={slot} stage=topic_history status=failed code={err.code}",
            file=sys.stderr,
        )
        return False
    print(f"[INFO] slot={slot} stage=topic_history entries={len(merged)}")
    return True


def fill_template_placeholders(
    prompt: str,
    config: dict,
    cast_lines: list[str],
    topics: str,
    season: dict,
    span_sec: float,
    request_topic: str = "",
) -> str:
    """新テンプレートのプレースホルダを埋める（埋め残しは `[WARN]` で知らせる）。

    `request_topic` は `slot_plans` のお題（`config["config"]["theme"]`）。
    指定が無ければ空文字のまま（テンプレート側は「空なら無視」と書いてある）。
    """
    season = season if isinstance(season, dict) else {}
    of_day = str(config.get("timeOfDay") or "").strip().lower()
    table = {
        "{cast_blocks}": "\n".join(cast_lines) or "（候補キャストの指定なし）",
        "{request_topic}": request_topic,
        "{topic_seeds}": seed_list_text(topics),
        "{evergreen_seeds}": ", ".join(EVERGREEN_TOPICS),
        # v17: 場面転換の型（A〜D のどれか 1 つ。枠ごとに変わる）
        "{ending_type}": ending_type_text(config),
        "{recent_slots}": recent_slots_text(config.get("recent")),
        "{season_label}": str(season.get("label") or ""),
        "{month}": str(season.get("month") or ""),
        "{time_of_day_hint}": TIME_OF_DAY_AIR.get(of_day, TIME_OF_DAY_AIR_FALLBACK),
        "{duration_sec}": str(int(round(float(span_sec)))),
        # v4: 日付・明るさ・本題・避ける語（テンプレートが持っているときだけ置換される）
        "{calendar_context}": calendar_context_text(config),
        "{daylight_hint}": daylight_text(config, span_sec),
        # v16: 東京の決定的な架空天気（今日・この枠・過去7日）
        "{weather_hint}": weather_text(config, span_sec),
        "{topic_card}": topic_card_text(config, span_sec, request_topic),
        "{avoid_terms}": avoid_terms_for(config),
    }
    out = prompt
    for key, value in table.items():
        out = out.replace(key, value)
    return out


def template_duplicates(prompt: str) -> set[str]:
    """テンプレートが既に書いている項目（コード側の追記を省く）。"""
    return {
        name
        for name, markers in TEMPLATE_DUPLICATE_MARKERS.items()
        if any(marker in prompt for marker in markers)
    }


def align_span_numbers(prompt: str, span_sec: float, profile: str = "normal") -> str:
    """テンプレートに直書きされた 60 分前提の数字を、実際の尺に合わせる。

    テンプレートに「0〜3600 の絶対秒」「全体で 600 行前後」と直書きされていても、
    15〜20 分のデバッグ枠で 60 分ぶんの物量を要求しないよう、**行数の目標は
    尺から逆算**する（現行テンプレートは `{duration_sec}` を使うため置換は不要）。

    `profile="quiet"`（深夜）は間隔・行数の目安を `SCENE_PACE_*` に合わせて
    書き換える（テンプレートに normal の数字が残ると、そちらに引っ張られる）。
    """
    span = float(span_sec or 0.0)
    span_int = int(round(span))
    if span_int <= 0:
        return prompt
    # 行数の目標は「自然なペース」（1 行 7.5〜9 秒）から逆算する。従来の
    # `density_target`（30 分 310〜340 行＝4〜8 秒）は詰まりすぎで、モデルが
    # 行数を合わせるために話題を撒いていた（実測 20261212-214546）。
    # 深夜（quiet）は 8.5〜10.5 秒へ広げる。
    pace_low, pace_high = pacing_target(span, profile)
    pace_min, pace_max, pace_hard_max = scene_pace_interval(profile)
    pace_mean = scene_pace_mean(profile)
    silence_min, silence_max = _silence_range(pace_min, pace_max)
    out = prompt.replace("0〜3600 の絶対秒", f"0〜{span_int} の絶対秒")
    out = out.replace("（0〜3600）", f"（0〜{span_int}）")
    out = out.replace("0〜3600 目安", f"0〜{span_int} 目安")
    out = out.replace("目安・最大3600", f"目安・最大{span_int}")
    # v4 は「{duration_sec} 以下（最大3600）」と書く（20 分のデバッグ枠では 3600 が邪魔）
    out = out.replace("（最大3600）", f"（最大{span_int}）")
    out = out.replace('"durationSec": 3600', f'"durationSec": {span_int}')
    out = out.replace(
        "全体で600行前後（600〜679行）を目標に",
        f"全体で{pace_low}行前後（{pace_low}〜{pace_high}行）を自然な目安に",
    )
    # v5 は「台詞の量は、1800秒（30分）で310〜340行（…）」と 30 分基準で書く。
    # 尺が違うときは、その rate 表記も実際の尺（`pacing_target()` と同じ数字）へ。
    base_low, base_high = density_target(1800.0)
    out = re.sub(
        rf"1800秒（30分）で{base_low}〜{base_high}行",
        f"{span_int}秒（{max(1, int(round(span / 60)))}分）で{pace_low}〜{pace_high}行",
        out,
    )
    # v5 の例示「（1200秒で約170〜200行、3600秒で約500〜600行の割合）」は
    # 数字を固定せずに置き換える（目安を変えたときに取りこぼさない）。
    out = re.sub(
        r"（\d+秒で約\d+〜\d+行、\d+秒で約\d+〜\d+行(?:の割合|換算)）",
        f"（{span_int}秒で約{pace_low}〜{pace_high}行の割合）",
        out,
    )
    # v6 は「台詞の量は、1800秒（30分）あたり310〜340行を目安にする（…）。」と
    # 30 分基準・「あたり」表記で書く。v12 は最初から「行間で決まる」と書き、
    # 尺ごとの目安は持たない（seed は 1 つの文面で 10〜60 分を兼ねるため）。
    # どちらの文言でも**行ごと**、間隔から逆算した文＋尺の目安へ揃える
    # （行数の数字を名指しすると、モデルが行数を合わせるために話題を足す）。
    # 行頭の見出しだけで拾うので、書き換え後にもう一度通しても同じ文になる。
    out = re.sub(
        r"^- 台詞の量は.*$",
        f"- 台詞の量は行間で決まる（1 行の頭から次の行の頭まで "
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒・"
        f"平均 {pace_mean:.1f} 秒）。{span_int} 秒なら "
        f"{pace_low}〜{pace_high} 行が自然。行数の数字を名指しで合わせない"
        "（合わせるために間を詰めたり、話題を足したりしない）。",
        out,
        flags=re.MULTILINE,
    )
    # テンプレート本文の間隔（v4/v6 は「3〜8秒前後（平均5.5秒）…3〜10秒の範囲」）も
    # コード側の定数へ揃える。揃えないと同じプロンプトに「3〜8 秒」と
    # 「5.5〜8.5 秒」（`timeline_hint()`）が並び、モデルは緩い方を守ってしまう。
    out = re.sub(
        r"セリフ同士の間隔は[\d.]+〜[\d.]+秒前後（平均[\d.]+秒）を目安に、[\d.]+〜[\d.]+秒の範囲で",
        f"セリフ同士の間隔は{_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)}秒前後"
        f"（平均{pace_mean:.1f}秒）を目安に、"
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_hard_max)}秒の範囲で",
        out,
    )
    # API の `metaContract.notes`（【注意】の節）も同じ間隔を書く。デプロイ済みの
    # 設定が古い数字を持っていても、プロンプトの中で食い違わないよう揃える。
    out = re.sub(
        r"会話の間隔（1 行の頭から次の行の頭まで）は\s*[\d.]+〜[\d.]+\s*秒（平均\s*[\d.]+\s*秒）を目安に、"
        r"\s*[\d.]+〜[\d.]+\s*秒の範囲でテンポよくばらつかせる"
        r"（1 行の発話が 2〜5 秒あるので、無言は \d+〜\d+ 秒）",
        f"会話の間隔（1 行の頭から次の行の頭まで）は "
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒"
        f"（平均 {pace_mean:.1f} 秒）を目安に、"
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_hard_max)} 秒の範囲で"
        f"テンポよくばらつかせる（1 行の発話が 2〜5 秒あるので、"
        f"無言は {silence_min}〜{silence_max} 秒）",
        out,
    )
    out = re.sub(
        r"会話の間隔（1 行の頭から次の行の頭まで）は\s*[\d.]+〜[\d.]+\s*秒（平均\s*[\d.]+\s*秒）を目安に、"
        r"\s*[\d.]+〜[\d.]+\s*秒の範囲で",
        f"会話の間隔（1 行の頭から次の行の頭まで）は "
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_max)} 秒"
        f"（平均 {pace_mean:.1f} 秒）を目安に、"
        f"{_fmt_sec(pace_min)}〜{_fmt_sec(pace_hard_max)} 秒の範囲で",
        out,
    )
    if profile == "quiet":
        # テンプレート本文の効果音の個数も深夜用へ揃える（normal の文面は変えない）。
        sfx_low, sfx_high = scene_sfx_per_hour(profile)

        def span_count(seconds: float) -> tuple[int, int]:
            low = max(1, int(round(seconds / 3600.0 * sfx_low)))
            high = max(low + 1, int(round(seconds / 3600.0 * sfx_high)))
            return low, high

        sfx_20_low, sfx_20_high = span_count(1200.0)
        sfx_30_low, sfx_30_high = span_count(1800.0)
        out = re.sub(
            r"1時間あたり\d+〜\d+個（20分・1200秒枠では\d+〜\d+個前後、"
            r"30分・1800秒枠では\d+〜\d+個前後）",
            f"1時間あたり{sfx_low}〜{sfx_high}個"
            f"（20分・1200秒枠では{sfx_20_low}〜{sfx_20_high}個前後、"
            f"30分・1800秒枠では{sfx_30_low}〜{sfx_30_high}個前後）",
            out,
        )
        out = re.sub(
            r"上限（1時間\d+個、30分\d+個、20分\d+個）",
            f"上限（1時間{sfx_count_cap(3600.0, profile)}個、"
            f"30分{sfx_count_cap(1800.0, profile)}個、"
            f"20分{sfx_count_cap(1200.0, profile)}個）",
            out,
        )
        out = out.replace("最初の3分は3個まで", "最初の3分は1個まで")
        out = out.replace("3分以上効果音が空かない", "6分以上効果音が空かない")
    return out


def unresolved_placeholders(prompt: str) -> list[str]:
    """置換されずに残ったプレースホルダ（送る前に気づくための検出）。"""
    return sorted(set(re.findall(r"\{[a-z_]+\}", prompt or "")))


def raw_prompt_template() -> str:
    """実験モードのプロンプト本文（`scripts/prompt_raw.txt`）を読む。"""
    try:
        text = RAW_PROMPT_FILE.read_text(encoding="utf-8").strip()
    except OSError as err:
        raise GenerateError(
            "prompt_missing", f"raw プロンプトを読めません: {RAW_PROMPT_FILE}（{err}）"
        ) from None
    if not text:
        raise GenerateError("prompt_missing", f"raw プロンプトが空です: {RAW_PROMPT_FILE}")
    return text


def raw_length_target(
    config: dict, span_sec: float = 0.0, queue_lines: int = 0
) -> tuple[int, int] | None:
    """実験モードのプロンプトへ渡す行数の目安（下限・上限）。

    デバッグの指定（`--minutes` の尺 / `--queue-lines` の行目標）と、本番の
    完全キュー型（`durationMode: "scenario"` の `minLines`）をそのまま使う。
    行数の指定が無いときだけ尺から逆算する（`pacing_target()`）。
    """
    lines = max(0, int(queue_lines or 0))
    if not lines and scenario_duration_mode(config):
        lines = scenario_min_lines(config)
    if lines:
        return lines, lines + max(10, int(round(lines * 0.2)))
    if span_sec and span_sec > 0:
        return pacing_target(span_sec, scene_profile_for(config))
    return None


RAW_QUEUE_FLOOR_RATIO = 0.7  # 1 ブロックの最低行数（行目標に対する割合）
RAW_QUEUE_CONTINUE_MAX_ROUNDS = 2  # 70 行未満のときに続きを追記する最大回数


def raw_queue_floor(queue_lines: int) -> int:
    """実験モードの完全キュー型で、1 ブロックに最低限書かせたい行数（目標の 7 割）。

    目標 100 行なら 70 行。1 回で 100 行に届かなくても、39 行のような
    短すぎるブロックで終わらせないための下限（プロンプトと追記の両方で使う）。
    """
    lines = max(0, int(queue_lines or 0))
    if not lines:
        return 0
    return max(20, int(round(lines * RAW_QUEUE_FLOOR_RATIO)))


def raw_span_guide(
    config: dict, span_sec: float = 0.0, queue_lines: int = 0
) -> tuple[str, str]:
    """実験モードの【長さと分量】の文言と、話題の数の目安を作る。

    `prompt_raw.txt` に長さの指定が無いと、モデルは 12〜16 行（尺 2 分ほど）で
    自然に終えてしまい、デバッグの尺（`--minutes`）や完全キュー型の行目標
    （`--queue-lines` / `minLines`）が結果に反映されない（実測 2026-12-18）。
    完全キュー型は 1 回の応答で最低 `raw_queue_floor()` 行（目標の 7 割）を書かせ、
    届かないぶんは `resolve_meta_raw()` が `continue_queue_raw()` で追記する。
    「無理に出そうとせず 70 行前後で終わってよい」と書くとモデルが 39 行で
    終わった（実測 2026-12-17 のデバッグ）ため、**最低行数は数字で明示**し、
    水増し・要約・話題の細切れ切り替えを禁じる。
    """
    target = raw_length_target(config, span_sec, queue_lines)
    if not target:
        return (
            "- 長さの指定はありません。話題が尽きたら、無理に伸ばさず自然に終えます。",
            "3〜4",
        )
    low, high = target
    lines_target = max(0, int(queue_lines or 0)) or (
        scenario_min_lines(config) if scenario_duration_mode(config) else 0
    )
    if lines_target:
        soft_low = raw_queue_floor(low)
        length_guide = "\n".join(
            [
                "- この台本は 1 回分の配信枠です（前後の枠とは別の会話として、この 1 本だけで着地させます）。",
                f"- 行数の目安は約 {low} 行（{high} 行前後まで。上限はありません）。"
                f"1 回の応答で最低 {soft_low} 行は書いてから返します。",
                f"- {soft_low} 行を下回りそうなときは、会話をまとめず、直前の話題から"
                "連想する具体的な小話を登場人物たちの会話として続けて書きます"
                "（水増し・要約・同じ話の繰り返し・ナレーションや動作説明で行数を"
                "埋めません）。",
                f"- {low} 行に合わせて話題を細切れに切り替えません。"
                "会話の流れを優先しつつ、"
                f"具体的な会話が続く限り {high} 行を超えてもかまいません。",
            ]
        )
    else:
        span_label = (
            f"約 {span_sec / 60:.0f} 分" if span_sec >= 60 else f"約 {span_sec:.0f} 秒"
        )
        length_guide = "\n".join(
            [
                f"- この台本は{span_label}です。行数は {low}〜{high} 行を目安にします。",
                f"- {low} 行に届くまで書き終えません。"
                "途中でまとめ・要約・省略をせず、最後まで会話を続けます。",
            ]
        )
    # 1 つの話題を長く掘り下げる（100 行なら 3〜4 個 × 25〜30 行）。
    # 以前は 100 行で 5〜12 個・各 10〜20 行にしており、モデルが 1 話題を
    # 6 行ほどで切り上げて「そういえば」で次々飛ばし、39 行で終わった
    # （実測 2026-12-17 のデバッグ）。話題数は行数から逆算して絞る。
    topics_low = max(2, low // 30)
    topics_high = max(topics_low + 1, -(-high // 30))
    return length_guide, f"{topics_low}〜{topics_high}"


def draft_script_section(config: dict) -> str:
    """自作シナリオ（デバッグの「下敷きの台本」）を、プロンプトの 1 節にする。

    デバッグの台本づくりでは、手で書いた台本を下敷きに書き直せる（運用コンソールの
    「自作シナリオを許容」）。本番の `config.scriptText`（`slot_plans.kind='script'`）は
    「一字一句そのまま」だが、こちらは**手書きの台本を整える**ための材料なので、
    話者・場面・流れを保ったまま出力契約の JSON に合わせるよう指示する。

    下敷きが無ければ空文字を返す（プロンプトに何も足さない）。
    """
    prompt_config = config.get("config")
    if not isinstance(prompt_config, dict):
        return ""
    draft = str(prompt_config.get("draftScript") or "").strip()
    if not draft:
        return ""
    return (
        "【下敷きの台本（自作シナリオ。この内容を尊重して書き直す）】\n"
        + draft
        + "\n- 話者・場面・出来事・話の順序は下敷きのままにします。"
        "下敷きに無い大きな展開や別の話題を足しません。"
        "\n- speaker_id は必ず上の【出演者】の id に置き換えます"
        "（下敷きの名前や `名前(id)` の書き方はそのまま使わず、id だけにします）。"
        "\n- セリフは原則そのまま使います（出力形式の JSON に合わせるための直しだけ可）。"
        "\n- 下敷きの `SE:` は se の sound / label に置き換えます（sound は下の一覧のキーだけ）。"
        "\n- 下敷きの台詞が上の規則（別れの挨拶・締めの言葉・禁止語・ナレーション）に"
        "当たる行は、同じ意味を保ったまま言い換えるか落とします。"
        "\n- 行数・尺が足りないときは、下敷きの話題のまま具体的な会話を足して埋めます。"
    )


def build_raw_prompt(config: dict, span_sec: float = 0.0, queue_lines: int = 0) -> str:
    """実験モードのプロンプトを組む（cast・人数・時間帯・季節・日付・明るさ・天気・
    お題（枠プラン）・尺／行数の目安を使う）。

    D1 の base_prompt・話題の種・直近履歴・避ける語・場面転換の型は使わない
    （`SCENARIO_RAW_MODE=0` のときだけ従来の `build_prompt()` が動く）。

    `span_sec` は枠の尺（デバッグの `--minutes`）、`queue_lines` は完全キュー型の
    行目標（デバッグの `--queue-lines` / 本番の `minLines`）。どちらも
    【長さと分量】と【話題の数】へ数字で入る（指定を結果に反映するため）。
    """
    season = config.get("season") if isinstance(config.get("season"), dict) else {}
    of_day = str(config.get("timeOfDay") or "").strip().lower()
    prompt_config = config.get("config") or {}
    theme = str(prompt_config.get("theme") or "").strip()
    brief = str(prompt_config.get("brief") or "").strip()
    theme_block = ""
    if theme:
        theme_block = f"\n【この枠のお題】\n- お題: 「{theme}」"
        if brief:
            theme_block += f"\n- 補足: {brief}"
        theme_block += (
            "\n- お題には自然に触れます。説明・講義口調にはせず、"
            "お題から外れた日常の雑談を挟んでもかまいません。"
        )
    cast = [
        member
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id")
    ]
    if len(cast) <= 1:
        cast_guide = "この枠は 1 人です。`cast` にはこの speaker_id だけを入れます。"
    else:
        cast_guide = (
            f"この枠は {len(cast)} 人です。上の {len(cast)} 人"
            f"（{' / '.join(str(member['id']) for member in cast)}）全員が登場し、"
            f"それぞれ発言します。`cast` には {len(cast)} 人全員の speaker_id を入れ、"
            "lines にも全員の台詞を入れます。"
        )
    length_guide, topic_count = raw_span_guide(config, span_sec, queue_lines)
    table = {
        "{cast_blocks}": "\n".join(cast_prompt_lines(config)) or "（候補キャストの指定なし）",
        "{cast_guide}": cast_guide,
        "{slot_time}": str(config.get("slot") or ""),
        "{time_of_day_hint}": TIME_OF_DAY_AIR.get(of_day, TIME_OF_DAY_AIR_FALLBACK),
        "{season_label}": str(season.get("label") or ""),
        "{month}": str(season.get("month") or ""),
        "{calendar_context}": calendar_context_text(config),
        "{daylight_hint}": daylight_text(config, span_sec),
        "{weather_hint}": weather_text(config, span_sec),
        "{theme_block}": theme_block,
        # 自作シナリオ（デバッグの「下敷きの台本」）。無ければ空（何も足さない）。
        "{draft_block}": draft_script_section(config),
        "{length_guide}": length_guide,
        "{topic_count}": topic_count,
    }
    out = raw_prompt_template()
    for key, value in table.items():
        out = out.replace(key, value)
    left = unresolved_placeholders(out)
    if left:
        print(f"[WARN] raw プロンプトに未置換のプレースホルダがあります: {', '.join(left)}")
    return out


def build_prompt(
    config: dict,
    include_timeline: bool = True,
    duration: float | None = None,
    base: str | None = None,
) -> str:
    """basePrompt のプレースホルダを差し込み、キャストと出力契約を足す。

    `include_timeline=False` は分割生成（`episode_plan`）のとき。範囲ごとの
    `t` の指示は `generate_raw_meta` が範囲を渡して足すので、枠全体の指示は入れない。
    `duration` は `--max-seconds` で短く作るときに、枠の長さの指示を合わせるため。

    `base` は D1 の base_prompt の代わりに使う本文（`--prompt` / `--prompt-file` の
    直置きプロンプト）。プレースホルダの差し込みと尺に合わせた数字の書き換えは
    D1 の文面と同じように行う（デバッグの台本生成から使う）。
    """
    prompt_config = config.get("config") or {}
    # `base` を渡されたときは D1 を使わない（直置き）。空なら従来どおり D1 を読む。
    custom_base = base is not None
    base = (base if custom_base else prompt_config.get("basePrompt") or "").strip()
    if not base:
        raise GenerateError("missing_config", "base_prompt が D1 にありません")
    if not custom_base and not template_mode_prompt(base):
        # 旧 base_prompt のまま動かすと、行数・間隔・話題・属性の指定がコード側の
        # 追記と食い違い、狙いの密度（310〜340 行 / 4〜8 秒間隔）にならない。
        # 2026-12-09T19:00 は旧プロンプトのまま 616 行で生成された（当時の目安
        # 180〜300 行の 2 倍以上。いまの目安 620〜680 行なら範囲内）。
        print(
            "[WARN] base_prompt が旧テンプレートです（{cast_blocks} などの差し込み口なし）。"
            "seed/update_base_prompt.sql を D1 へ適用してください"
            "（行数・間隔・話題の指定が効かず、出力トークンが増えます）"
        )

    theme = str(prompt_config.get("theme") or "").strip()
    brief = str(prompt_config.get("brief") or "").strip()
    script_text = str(prompt_config.get("scriptText") or "").strip()
    season = config.get("season") if isinstance(config.get("season"), dict) else {}

    prompt = (
        base.replace("{slot_time}", str(config.get("slot") or ""))
        .replace("{time_of_day}", str(config.get("timeOfDay") or ""))
        .replace("{next_is_sponsor}", "true" if config.get("nextIsSponsor") else "false")
        .replace("{slot_theme}", theme)
        .replace("{slot_brief}", brief)
        .replace("{season}", str(season.get("label") or ""))
        .replace("{season_note}", str(season.get("note") or ""))
        .replace("{season_event}", str(season.get("event") or ""))
    )

    cast = [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
    cast_lines = cast_prompt_lines(config)
    cast_ids = ", ".join(str(member.get("id")) for member in cast)

    style = (prompt_config.get("styleRules") or "").strip()
    topics = (prompt_config.get("topicSeeds") or "").strip()
    ng_words = (prompt_config.get("ngWords") or "").strip()

    contract = config.get("metaContract") or {}
    example = contract.get("example") or {}
    notes = contract.get("notes") or []
    sound_keys = contract.get("soundKeys") or []

    sections = [prompt]

    # 構成・関係・呼吸（試聴レビューの 3 つの根: 終わりが決まらない／関係が無い／
    # リズムが一定）。台詞より先に構造を決めさせるため、キャスト・文体の直後に置く。
    span_sec = duration if duration else to_float(config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC)
    phone_slot = is_phone_slot(config)
    profile = scene_profile_for(config)

    # base_prompt が新テンプレート（`{cast_blocks}` などを持つ）なら、ここで埋める。
    # 埋めないまま送るとモデルには `{cast_blocks}` の文字列だけが渡り、キャスト・
    # 直近の履歴・季節・尺が抜け落ちる（2026-12-08 の 20 分デバッグが 1 人の独白に
    # なった原因）。埋めたうえで、テンプレートが既に書いている項目は二重に足さない。
    # 目印（`{request_topic}` など）は**埋める前の本文**で照合する（埋めた後だと
    # お題の文字列に置き換わって一致しない）。
    template_dup: set[str] = set()
    if template_mode_prompt(prompt):
        template_dup = template_duplicates(prompt)
        prompt = fill_template_placeholders(
            prompt,
            config,
            cast_lines,
            topics,
            season,
            span_sec,
            request_topic=theme,
        )
        sections[0] = prompt

    if cast_lines and "cast" not in template_dup:
        sections.append(
            "【登場人物】\n"
            f"cast は次の {len(cast)} 人の候補。全員を必ず登場させなくてよい。"
            "speaker_id は必ず下の id を使う。\n"
            + "\n".join(cast_lines)
            + f"\ncast 配列には候補者 [{cast_ids}] を入れる。\n"
            "attributes の属性名は、その人物の性別・年齢層・人物像と矛盾させない"
            "（男性キャラに「女子高生」「主婦」、女性キャラに「男子学生」「お父さん」を付けない）。"
            "属性名は出る人物に 1 つずつ、枠内で同じ名前を使い続ける。"
            "人数は固定しない（途中参加・途中退席は可）。"
            "`lines[].present` は、その行の時点で席に居る cast の id 配列。"
            "人数が変わった最初の行だけに入れ、省略時は前の行と同じ扱いにする。"
        )
    if style:
        sections.append(f"【文体ルール】\n{style}")
    if "plan" not in template_dup:
        sections.append(plan_hint(span_sec, phone_slot))
    sections.append(relationship_hint(len(cast), phone_slot))
    sections.append(turn_taking_hint())
    # 時間帯の込み具合（normal / quiet）。quiet だけ、行数・間隔・効果音の
    # 数字をここで一度まとめて渡し、下の各 hint と食い違わせない
    # （normal は従来のプロンプトのままにする）。
    if profile == "quiet":
        sections.append(scene_profile_hint(profile, span_sec))
    sections.append(eavesdrop_hint(profile))
    sections.append(rhythm_hint())
    sections.append(language_hint())
    # 地の文・店の外・作業開始・退店の動かし方（試聴レビュー 2026-12-07）。
    sections.append(staging_hint(phone_slot))
    if topics and "topics" not in template_dup:
        sections.append(f"【話題の種（この中から 4〜6 個まで・全部使わない）】\n{topics}")
    # 季節の種だけに寄らないよう、時期を問わない話題を同じ重みで置く。
    # テンプレート側に【季節感・過去枠との差別化・話題の種】があるときは重ねない。
    if "topics" not in template_dup:
        sections.append(
            evergreen_hint(
                str(config.get("timeOfDay") or ""),
                str(config.get("slot") or ""),
            )
        )
        # 季節感（月・行事）。話題の種と並べて早い段階で効かせる。
        season_block = season_hint(season)
        if season_block:
            sections.append(season_block)
        # 直近の枠（API が返す sceneNote）と重ならないようにする（話題の使い回し対策）。
        recent = config.get("recent")
        sections.append(rotation_hint(recent if isinstance(recent, list) else []))
    # 枠プラン（slot_plans）による差し込み。台本指定があればお題より優先する。
    if script_text:
        sections.append(
            "【この枠の台本（一字一句この内容で。順序・話者は変えない）】\n"
            + script_text
            + "\nこの台本に沿って話し、台本にない話題の追加はしない。"
        )
    elif theme and "theme" not in template_dup:
        theme_block = f"【この枠のお題】\n{theme}"
        if brief:
            theme_block += f"\n補足: {brief}"
        theme_block += (
            "\nお題には自然に触れ、説明・講義口調にはしない。"
            "お題から外れた日常の雑談を挟んでもよい（枠全体を一つの話題で埋めなくてよい）。"
        )
        sections.append(theme_block)
    elif theme and brief:
        # テンプレート側が【お題】の扱い（本題にする・8 分以上など）を持っている。
        # 二重に足すとルールが食い違うので、補足だけを渡す。
        sections.append(f"【お題の補足】\n{brief}")
    # 自作シナリオ（デバッグの「下敷きの台本」）。本番の `scriptText` とは別扱い。
    draft_block = draft_script_section(config)
    if draft_block:
        sections.append(draft_block)
    if ng_words:
        sections.append(f"【禁止（セリフ・sceneNote に含めない）】\n{ng_words}")
    # 効果音のルールはキー一覧の直前に置く（どの音を・どこに・鳴ったら何をする）。
    # テンプレート側に【日本語と効果音】＋キー一覧があるときは重ねない。
    if "sfx" not in template_dup:
        sections.append(sfx_hint(phone_slot, span_sec, profile))
        if sound_keys:
            sections.append(
                f"【効果音キー（se[].sound はこの中からのみ）】\n{', '.join(sound_keys)}"
            )
    if example and "contract" not in template_dup:
        sections.append(
            "【出力する JSON の形（このキー構成を厳守）】\n"
            + json.dumps(example, ensure_ascii=False, indent=2)
        )
    if notes:
        sections.append("【注意】\n" + "\n".join(f"- {note}" for note in notes))
    if include_timeline and "timeline" not in template_dup:
        sections.append(timeline_hint(span_sec, profile=profile))
    # 直置きの本文も D1 のテンプレートも、出力契約（説明文・コードフェンスなし）を
    # 自分で書いていれば重ねない。書いていなければ足す（版ずれで契約が抜けていても
    # 生成を止めない）。
    if "コードフェンスを付けない" not in prompt:
        sections.append(SYSTEM_HINTS)
    joined = align_span_numbers("\n\n".join(sections), span_sec, profile)
    leftover = unresolved_placeholders(joined)
    if leftover:
        print(
            "[WARN] base_prompt のプレースホルダが未置換です: "
            f"{', '.join(leftover)}"
            "（D1 のテンプレートとコードの版ずれ。モデルには記号だけが渡ります）"
        )
    return joined


def prompt_override_text(args: argparse.Namespace) -> str:
    """`--prompt` / `--prompt-file` の直置きプロンプトを読む（無ければ ''）。

    D1 の base_prompt を使わず、貼り付けた本文だけで台本を作るとき用
    （デバッグの台本をコンソールから作るときも、この 2 つで渡す）。
    プレースホルダ（`{cast_blocks}` など）の差し込みは `build_prompt()` が行うので、
    ここでは読み取りだけを行う。
    """
    inline = str(getattr(args, "prompt", "") or "").strip()
    if inline:
        return inline
    path = str(getattr(args, "prompt_file", "") or "").strip()
    if not path:
        return ""
    try:
        text = Path(path).read_text(encoding="utf-8").strip()
    except OSError as err:
        raise GenerateError("prompt_missing", f"プロンプトを読めません: {path}（{err}）") from None
    if not text:
        raise GenerateError("prompt_missing", f"プロンプトが空です: {path}")
    return text


# =========================================================
# 台本生成の宛先（後付けのバイパス: ローカルの Ollama）
# =========================================================
# Gemini の経路（下の `call_gemini` / `gemini_request` / `call_gemini_any`）はそのまま
# 残し、`LLM_BACKEND=ollama` のときだけ**入口で**ローカルの Ollama（`POST /api/chat`）へ
# 回す。プロンプト・JSON の契約・正規化・修復・validate・TTS は共通なので、宛先を
# 変えても後工程は何も変わらない（作った台本をそのまま溜められる）。
#
#   LLM_BACKEND=ollama   宛先（既定 gemini。`local` / `localhost` も同じ）
#   OLLAMA_URL           既定 http://127.0.0.1:11434（末尾の `/api` は付けてもよい）
#   OLLAMA_MODEL         既定 qwen2.5:7b（`--model` でも上書きできる）
#   OLLAMA_TIMEOUT_SEC   1 リクエストの待ち時間（既定 600 秒・下限 30）
#   OLLAMA_NUM_CTX       文脈長（既定 16384。プロンプトが長いので 8k では足りない）
#   OLLAMA_NUM_PREDICT   1 回の出力トークン上限（既定 8192・0 で無制限）
#   OLLAMA_KEEP_ALIVE    モデルを載せたままにする時間（既定 30m・作り溜めで再ロードを避ける）
#   OLLAMA_TEMPERATURE   温度（既定 0.8。Gemini 側の 1.0 より JSON を壊しにくい側）
#
# 呼び出し回数は Gemini と同じ `_MODEL_USAGE` に `ollama:<model>` として数えるので、
# `GEMINI_SLOT_MAX_CALLS`（1 枠の天井）と `calls=6/10` のログはそのまま効く。

OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434"
OLLAMA_DEFAULT_MODEL = "qwen2.5:7b"

# 生成を打ち切って枠を failed にするコード（範囲を変えても直らない失敗）。
# Gemini の 401 / 404 と同じ扱いで、分割生成の残りを無駄に呼ばない。
LLM_ABORT_CODES = (
    "gemini_unauthorized",
    "gemini_model_not_found",
    "ollama_model_not_found",
    "ollama_unreachable",
)

_LLM_BACKEND_WARNED = False


def llm_backend() -> str:
    """台本を書かせる宛先（`gemini` / `ollama`）。未設定・不明な値は Gemini。"""
    global _LLM_BACKEND_WARNED
    value = env("LLM_BACKEND", "gemini").strip().lower()
    if value in ("ollama", "local", "localhost"):
        return "ollama"
    if value in ("gemini", "google", "cloud", ""):
        return "gemini"
    if not _LLM_BACKEND_WARNED:
        _LLM_BACKEND_WARNED = True
        print(f"[WARN] LLM_BACKEND={value} は不明です（gemini / ollama）。Gemini で続行します")
    return "gemini"


def llm_backend_is_ollama() -> bool:
    return llm_backend() == "ollama"


def llm_api_key(explicit: str | None = None) -> str:
    """生成に使うキー。宛先が Ollama のときはキー不要（未設定でも止めない）。"""
    if explicit:
        return explicit
    if llm_backend_is_ollama():
        return env("GEMINI_API_KEY")
    return require_env("GEMINI_API_KEY")


def ollama_url() -> str:
    """`OLLAMA_URL` を `<base>/api/chat` を組み立てられる形へ整える。"""
    raw = env("OLLAMA_URL", OLLAMA_DEFAULT_URL).rstrip("/")
    if raw.endswith("/api"):
        raw = raw[: -len("/api")]
    return raw or OLLAMA_DEFAULT_URL


def ollama_model(requested: str = "") -> str:
    """Ollama のモデル名（`--model` → `OLLAMA_MODEL` → 既定）。"""
    return (
        str(requested or "").strip()
        or env("OLLAMA_MODEL", OLLAMA_DEFAULT_MODEL)
        or OLLAMA_DEFAULT_MODEL
    )


def ollama_timeout_sec() -> float:
    """1 リクエストの待ち時間（`OLLAMA_TIMEOUT_SEC`。下限 30 秒）。"""
    return max(30.0, to_float(env("OLLAMA_TIMEOUT_SEC"), 600.0))


def ollama_num_ctx() -> int:
    return int(max(0.0, to_float(env("OLLAMA_NUM_CTX"), 16384.0)))


def ollama_num_predict() -> int:
    return int(max(0.0, to_float(env("OLLAMA_NUM_PREDICT"), 8192.0)))


def ollama_keep_alive() -> str:
    return env("OLLAMA_KEEP_ALIVE", "30m")


def ollama_temperature() -> float:
    return to_float(env("OLLAMA_TEMPERATURE"), 0.8)


def ollama_model_key(model: str) -> str:
    """使用量ログのキー（Gemini のモデル名と混ざらないようにする）。"""
    return f"ollama:{model}"


def ollama_options() -> dict:
    """`/api/chat` の `options`（未設定・0 の項目は送らない）。"""
    options: dict[str, object] = {"temperature": ollama_temperature(), "top_p": 0.95}
    if ollama_num_ctx():
        options["num_ctx"] = ollama_num_ctx()
    if ollama_num_predict():
        options["num_predict"] = ollama_num_predict()
    return options


def error_from_ollama_status(status: int, detail: str) -> GenerateError:
    """Ollama の HTTP エラーを、Gemini 側と同じ「再試行・打ち切り」の物差しへ載せる。"""
    lowered = (detail or "").lower()
    if status == 404:
        return GenerateError(
            "ollama_model_not_found",
            f"OLLAMA_MODEL が見つかりません（{detail[:200]}）。`ollama list` で名前を確かめ、"
            "無ければ `ollama pull <model>` で取得してください",
        )
    if status in (HTTP_STATUS_TIMEOUT, 408):
        return GenerateError("ollama_timeout", f"{detail[:200]}（{ollama_url()}）")
    if status == HTTP_STATUS_NETWORK:
        return GenerateError("ollama_network", f"{detail[:200]}（{ollama_url()}）")
    if status >= 500 and ("memory" in lowered or "out of memory" in lowered):
        # メモリ不足。num_ctx を下げる・小さいモデルにする、で直る（待っても直らない）。
        return GenerateError("ollama_oom", f"モデルがメモリに載りません（{detail[:200]}）")
    return GenerateError(f"ollama_http_{status}", detail[:200])


def ollama_unreachable(err: GenerateError) -> GenerateError:
    """接続できない（`ollama serve` 未起動・URL 違い）を 1 つのコードにまとめる。"""
    detail = err.detail or err.code
    return GenerateError(
        "ollama_unreachable",
        f"{ollama_url()} へ接続できません（`ollama serve` の起動と OLLAMA_URL を確認: {detail}）",
    )


def ollama_transport_error(err: GenerateError) -> GenerateError:
    """`http_request` 由来の例外を Ollama 用のコードへ寄せる。

    接続断（`network_error`）は宛先そのものが落ちているので打ち切る。それ以外
    （応答が JSON でない等）は 1 回やり直す価値があるので別コードにする。
    """
    if err.code == "network_error":
        return ollama_unreachable(err)
    return GenerateError(
        "ollama_invalid_response", f"{err.code}: {err.detail}（{ollama_url()}）"
    )


def ollama_models() -> list[str]:
    """`GET /api/tags` で入っているモデル名（疎通確認用。失敗は例外）。"""
    try:
        data = http_json(f"{ollama_url()}/api/tags", method="GET", timeout=30.0)
    except ApiError as err:
        raise error_from_ollama_status(err.status, err.detail) from None
    except GenerateError as err:
        raise ollama_transport_error(err) from None
    names: list[str] = []
    for item in data.get("models") or []:
        if isinstance(item, dict):
            name = str(item.get("name") or "").strip()
            if name:
                names.append(name)
    return names


def extract_ollama_text(data: dict) -> str:
    """`/api/chat` の応答本文（`/api/generate` の `response` も見る）。"""
    message = data.get("message")
    if isinstance(message, dict):
        content = message.get("content")
        if isinstance(content, str) and content.strip():
            return content.strip()
    response = data.get("response")
    return response.strip() if isinstance(response, str) else ""


def record_ollama_tokens(model_key: str, data: object) -> None:
    """`prompt_eval_count` / `eval_count` を足す（Gemini の `usageMetadata` 相当）。"""
    if not isinstance(data, dict):
        return
    usage = model_usage(model_key)
    usage["prompt"] = usage.get("prompt", 0) + to_float(data.get("prompt_eval_count"), 0)
    usage["output"] = usage.get("output", 0) + to_float(data.get("eval_count"), 0)


def _ollama_chat(prompt: str, model: str, retries: int, count: bool) -> dict:
    """`POST /api/chat` を最大 `retries` 回試し、JSON として読めた応答を返す。"""
    url = f"{ollama_url()}/api/chat"
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        # Gemini の `responseMimeType: application/json` に相当（構文で JSON を強制する）
        "format": "json",
        "keep_alive": ollama_keep_alive(),
        "options": ollama_options(),
    }
    request_timeout = ollama_timeout_sec()
    last_error: GenerateError | None = None
    for attempt in range(1, retries + 1):
        left = gemini_budget_left()
        if left is not None and left <= 0:
            # 予算切れ。ここで諦めれば「failed」として記録・通知され、:25 の再試行に回る。
            raise GenerateError(
                "ollama_timeout",
                f"生成の時間予算（{gemini_budget_sec():.0f} 秒）を使い切りました（{model}）",
            )
        wait = request_timeout if left is None else min(request_timeout, max(1.0, left))
        if count:
            touch_gemini_model(ollama_model_key(model))
        try:
            data = http_json(url, method="POST", payload=payload, timeout=wait)
        except ApiError as err:
            last_error = error_from_ollama_status(err.status, err.detail)
            retryable = err.status in RETRYABLE_HTTP_STATUSES or err.status in (
                HTTP_STATUS_TIMEOUT,
                HTTP_STATUS_NETWORK,
                408,
            )
            if not retryable or attempt == retries:
                raise last_error from None
            print(
                f"[WARN] ollama model={model} 失敗（{last_error.code}）。"
                f"{5 * attempt} 秒後に再試行します（{attempt}/{retries}）"
            )
            time.sleep(5 * attempt)
            continue
        except GenerateError as err:
            last_error = ollama_transport_error(err)
            if attempt == retries:
                raise last_error from None
            print(
                f"[WARN] ollama model={model} 失敗（{last_error.code}）。"
                f"{5 * attempt} 秒後に再試行します（{attempt}/{retries}）"
            )
            time.sleep(5 * attempt)
            continue

        record_ollama_tokens(ollama_model_key(model), data)
        text = extract_ollama_text(data)
        if not text:
            last_error = GenerateError("ollama_empty", f"応答が空でした（{model}）")
            if attempt == retries:
                raise last_error
            time.sleep(3 * attempt)
            continue
        try:
            return parse_json_object(text)
        except GenerateError as err:
            # ローカルの小さいモデルは JSON を閉じ損ねることがある。同じプロンプトで
            # やり直すと通ることが多い（Gemini 側の途中切れと同じ扱い）。
            last_error = GenerateError("ollama_invalid_json", f"{err.detail}（{model}）")
            if attempt == retries:
                raise last_error
            print(
                f"[WARN] ollama model={model} の JSON が壊れていました。"
                f"同じプロンプトで作り直します（{attempt}/{retries}）"
            )
            time.sleep(3 * attempt)

    raise last_error or GenerateError("ollama_failed")


def ollama_request(prompt: str, model: str, retries: int = 3, count: bool = True) -> dict:
    """ローカルの Ollama で 1 回生成する（Gemini の代替経路。戻り値は Gemini と同じ dict）。

    `count=False` は疎通 ping 用（`GEMINI_SLOT_MAX_CALLS` の天井を消費しない）。
    """
    try:
        return _ollama_chat(prompt, model, retries, count)
    except GenerateError:
        usage = model_usage(ollama_model_key(model))
        usage["failed"] = usage.get("failed", 0) + 1
        raise


def ollama_ping(model: str, retries: int = 2) -> str:
    """最小リクエスト（1 トークン）でモデルの有無を確かめ、読み込み時間も測る。

    ここで一度モデルを載せておくと、以後の生成で再ロードが起きない（作り溜めが速い）。
    呼び出し回数には数えない（`GEMINI_SLOT_MAX_CALLS` の天井を無駄に使わない）。
    """
    url = f"{ollama_url()}/api/chat"
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": "ping"}],
        "stream": False,
        "keep_alive": ollama_keep_alive(),
        "options": {"num_predict": 1, "temperature": 0.0},
    }
    last_error: GenerateError | None = None
    for attempt in range(1, retries + 1):
        try:
            data = http_json(url, method="POST", payload=payload, timeout=ollama_timeout_sec())
        except ApiError as err:
            last_error = error_from_ollama_status(err.status, err.detail)
            if last_error.code == "ollama_model_not_found" or attempt == retries:
                raise last_error from None
            print(
                f"[WARN] ollama ping 失敗（{last_error.code}）。"
                f"{5 * attempt} 秒後に再試行します（{attempt}/{retries}）"
            )
            time.sleep(5 * attempt)
            continue
        except GenerateError as err:
            last_error = ollama_transport_error(err)
            if attempt == retries:
                raise last_error from None
            time.sleep(5 * attempt)
            continue
        load_sec = to_float(data.get("load_duration"), 0.0) / 1e9
        if load_sec:
            print(f"[INFO] ollama model={model} load={load_sec:.1f}s（以後はメモリに残ります）")
        return str(data.get("model") or model)
    raise last_error or GenerateError("ollama_failed")


def self_check_ollama(args: argparse.Namespace) -> int:
    """ローカルの Ollama の疎通（起動・モデルの有無・読み込み）を確認する。"""
    model = ollama_model(getattr(args, "model", "") or "")
    print(f"[INFO] self-check llm=ollama url={ollama_url()} model={model}")
    try:
        names = ollama_models()
    except GenerateError as err:
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail[:300]}")
        print("[INFO] self-check `ollama serve` の起動と OLLAMA_URL を確認してください")
        return 1
    print(f"[INFO] self-check ollama models={','.join(names[:10]) or '(なし)'}")
    base = model.split(":")[0]
    if names and not any(name == model or name.split(":")[0] == base for name in names):
        print(f"[WARN] self-check model={model} が ollama list にありません（`ollama pull {model}`）")
    started = time.monotonic()
    try:
        resolved = ollama_ping(model)
    except GenerateError as err:
        print(f"[ERROR] self-check status=failed code={err.code} detail={err.detail[:300]}")
        return 1
    elapsed = time.monotonic() - started
    print(f"[OK] self-check Ollama 疎通成功（model={resolved} {elapsed:.1f} 秒）")
    return 0


def self_check_llm(args: argparse.Namespace) -> int:
    """宛先（Gemini / Ollama）に応じた疎通確認へ振り分ける。"""
    if llm_backend_is_ollama():
        return self_check_ollama(args)
    return self_check_gemini(args)


def call_gemini(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
    """`GEMINI_API_KEY` に複数キー（カンマ区切り）があれば、枠切れ・拒否で次のキーへ回す。

    無料枠は **プロジェクト単位** なので、別プロジェクトのキーを混ぜたときだけ効く
    （同じプロジェクトの 2 本目のキーは同じ枠を共有するだけで、枠は増えない）。
    """
    if llm_backend_is_ollama():
        # 後付けのバイパス（`LLM_BACKEND=ollama`）。キー・キーの切り替えは無い。
        # 下の Gemini 経路はそのまま残る。
        return ollama_request(prompt, ollama_model(), retries)
    keys = split_api_keys(api_key)
    last_error: GenerateError | None = None
    for index, key in enumerate(keys):
        try:
            return gemini_request(prompt, model, key, retries)
        except GenerateError as err:
            switchable = err.code in ("gemini_unauthorized", "gemini_quota_day", "gemini_http_429")
            if not switchable or index + 1 >= len(keys):
                raise
            last_error = err
            print(
                f"[WARN] gemini key={index + 1}/{len(keys)} を切り替えます（{err.code}）。"
                "別プロジェクトのキーなら枠が別に数えられます"
            )
    raise last_error or GenerateError("gemini_failed")


def gemini_request(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
    """1 つのキーで 1 回の生成を行う（同じモデルで最大 `retries` 回）。"""
    url = f"{GEMINI_ENDPOINT}/{urllib.parse.quote(model)}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 1.0,
            "topP": 0.95,
            "maxOutputTokens": 65536,
            "responseMimeType": "application/json",
        },
    }
    headers = {"x-goog-api-key": api_key}
    last_error: GenerateError | None = None
    request_timeout = gemini_timeout_sec()
    for attempt in range(1, retries + 1):
        left = gemini_budget_left()
        if left is not None and left <= 0:
            # 予算切れ。ここで諦めれば「failed」として記録・通知され、:25 の再試行に回る。
            raise GenerateError(
                "gemini_timeout",
                f"生成の時間予算（{gemini_budget_sec():.0f} 秒）を使い切りました",
            )
        wait = request_timeout if left is None else min(request_timeout, max(1.0, left))
        touch_gemini_model(model)
        try:
            data = http_json(url, method="POST", payload=payload, headers=headers, timeout=wait)
        except ApiError as err:
            if err.status in (401, 403):
                raise GenerateError("gemini_unauthorized", "GEMINI_API_KEY が拒否されました") from None
            if err.status == 404:
                raise GenerateError(
                    "gemini_model_not_found",
                    f"GEMINI_MODEL={model} が見つかりません（{err.detail[:200]}）",
                ) from None
            if err.status == 429 and quota_kind(err.detail) == "daily_quota":
                # 日次上限は待っても戻らない（その日はもう使えない）。すぐ別モデルへ回す。
                # ここで粘ると 5 秒 + 10 秒を捨てたうえで結局同じ 429 になる。
                raise GenerateError(
                    "gemini_quota_day", f"{model} の日次上限（{err.detail[:200]}）"
                ) from None
            if err.status in (HTTP_STATUS_TIMEOUT, HTTP_STATUS_NETWORK):
                # 応答が返らない・切れた。同じモデルで待っても直りにくいので 1 回で打ち切り、
                # すぐ代替モデルへ回す（900 秒 × 3 回で枠ごと落ちた 2026-12-08 の対策）。
                code = "gemini_timeout" if err.status == HTTP_STATUS_TIMEOUT else "gemini_network"
                raise GenerateError(code, f"{err.detail}（{model}）") from None
            last_error = GenerateError(f"gemini_http_{err.status}", err.detail)
            if err.status not in RETRYABLE_HTTP_STATUSES or attempt == retries:
                raise last_error from None
            time.sleep(5 * attempt)
            continue
        except GenerateError as err:
            last_error = err
            if attempt == retries:
                raise
            time.sleep(5 * attempt)
            continue

        record_gemini_tokens(model, data)
        text = extract_gemini_text(data)
        if not text:
            last_error = GenerateError("gemini_empty", "応答が空でした")
            if attempt == retries:
                raise last_error
            time.sleep(3 * attempt)
            continue
        try:
            return parse_json_object(text)
        except GenerateError as err:
            # 応答が途中で切れて JSON として読めないことがある（15 分チャンクで実測）。
            # 同じプロンプトでやり直すと通ることが多いので、HTTP エラーと同じ回数だけ試す。
            last_error = err
            if attempt == retries:
                raise
            time.sleep(3 * attempt)

    raise last_error or GenerateError("gemini_failed")


def call_gemini_any(
    prompt: str, model: str, api_key: str, retries: int = 3
) -> tuple[dict, str]:
    """`model` で駄目なら代替モデルへ切り替えて生成し、(結果, 実際に使ったモデル) を返す。

    `call_gemini` は同じモデルを 3 回まで再試行するが、503 UNAVAILABLE（高需要）や
    モデル単位の 429 は**待っても直らないことがある**。2026-12-07T22:00 の枠は
    `gemini-3.5-flash-lite` の 503 が続いて丸ごと落ちた（同時刻に 3.1 系なら通った）。
    切り替えた結果は `_MODEL_SWITCHES` に覚え、同じプロセスの以後の呼び出し
    （分割生成の残り）でも同じモデルを使う。
    401/403（キー不正）・JSON 不正などモデル起因でない失敗は切り替えずに投げる。

    `GEMINI_MODEL_POOL` を設定すると、その並びを巡回して呼ぶ（負担分散）。巡回は
    1 回成功するごとに次へ進み、枠ごとの開始位置は `reset_gemini_pool_cursor()` が決める。
    日次上限（`gemini_quota_day`）に当たったモデルは、その実行ではもう使わない。
    """
    if llm_backend_is_ollama():
        # 後付けのバイパス（`LLM_BACKEND=ollama`）。モデルの巡回・無料枠の配分・
        # 日次上限は Gemini の概念なので使わず、`OLLAMA_MODEL` へそのまま回す。
        # 「実際に使ったモデル」は 1 つしか無いので、その名前を返す。
        ollama_name = ollama_model()
        return ollama_request(prompt, ollama_name, retries), ollama_name
    # 実行の途中でも、この実行ぶんを含めた本日の合計が 90% に達したら候補から外す
    # （1 枠の途中で 450 を跨いでも、次の呼び出しから別モデルへ回す）。
    apply_gemini_day_usage(verbose=False)
    origin = model
    preferred = _MODEL_SWITCHES.get(model, model)
    chain = gemini_call_chain(preferred)
    if not chain:
        pool = gemini_model_pool() or gemini_model_chain(preferred)
        raise GenerateError(
            "gemini_quota_day",
            "全モデルが日次上限に達しました（" + " / ".join(pool) + "）",
        )
    last_error: GenerateError | None = None
    waits = gemini_outage_waits()
    tried = chain
    for round_index in range(len(waits) + 1):
        if round_index:
            # 日次上限に当たったモデルを除いて引き直す（全部枯渇なら前の失敗のまま終わる）。
            tried = gemini_call_chain(preferred)
            if not tried:
                break
        for candidate in tried:
            try:
                pace_gemini_model(candidate)
                data = call_gemini(prompt, candidate, api_key, retries)
            except GenerateError as err:
                model_usage(candidate)["failed"] = model_usage(candidate).get("failed", 0) + 1
                # Gemma は JSON モードを無視して地の文を混ぜることがあるため、JSON 不正は
                # 同じモデルで諦めずに次の候補へ回す（Gemini 系は従来どおり即失敗）。
                switchable = err.code in GEMINI_SWITCHABLE_CODES or (
                    err.code == "gemini_invalid_json" and is_gemma_model(candidate)
                )
                if not switchable:
                    raise
                if err.code == "gemini_quota_day":
                    mark_model_exhausted(candidate, err.detail[:120])
                last_error = err
                print(
                    f"[WARN] gemini model={candidate} 失敗（{err.code}）。"
                    "代替モデルを試します"
                )
                continue
            if candidate != preferred and last_error is not None:
                # 失敗して別モデルへ逃げたときだけ「切り替え」として覚える。
                # プール巡回（GEMINI_MODEL_POOL）で最初から別モデルが選ばれた場合は
                # 切り替えではないので、WARN を出さず `_MODEL_SWITCHES` も触らない
                # （毎枠 WARN が出ると、本当の 503・429 と区別できなくなる）。
                _MODEL_SWITCHES[origin] = candidate
                print(f"[WARN] gemini model={origin} → {candidate} に切り替えました")
            advance_gemini_pool(candidate)
            return data, candidate
        # 全モデルが失敗した。5xx（高需要 503 等）は面の障害なので、少し待って
        # 同じ並びをもう一度試す（モデルを変えても直らない種類）。
        if last_error is None or last_error.code not in GEMINI_OUTAGE_CODES:
            break
        if round_index >= len(waits):
            break
        wait = waits[round_index]
        left = gemini_budget_left()
        if left is not None and left <= wait:
            # 待つと生成フェーズの予算を超える。ここで諦めて failed 記録・通知に回す。
            print(
                f"[WARN] gemini 全モデルが {last_error.code}（予算の残り {max(0.0, left):.0f} 秒"
                f" < 待ち {wait:.0f} 秒）。やり直しません"
            )
            break
        print(
            f"[WARN] gemini 全モデルが {last_error.code}（高需要）。{wait:.0f} 秒待って"
            f"同じ並びをやり直します（{round_index + 1}/{len(waits)}）"
        )
        time.sleep(wait)
    raise GenerateError(
        last_error.code if last_error else "gemini_failed",
        f"全モデルで失敗（{' / '.join(tried)}）"
        f"{': ' + last_error.detail[:300] if last_error else ''}",
    )


def list_gemini_models(api_key: str) -> list[str]:
    """このキーで generateContent できるモデル名の一覧。取得失敗時は [] で素通し。"""
    try:
        data = http_json(
            f"{GEMINI_ENDPOINT}?pageSize=200",
            method="GET",
            headers={"x-goog-api-key": api_key},
            timeout=60.0,
        )
    except GenerateError:
        return []
    names: list[str] = []
    for item in data.get("models") or []:
        if not isinstance(item, dict):
            continue
        if "generateContent" not in (item.get("supportedGenerationMethods") or []):
            continue
        name = str(item.get("name") or "").replace("models/", "")
        if name:
            names.append(name)
    return names


def probe_gemini_model(requested: str, api_key: str) -> tuple[str, str]:
    """実際に 8 トークン生成して「使えるモデル」を確定し、(モデル名, modelVersion) を返す。

    ListModels は新規ユーザーに閉じたモデル（例: gemini-2.5-flash）も一覧に残すため、
    一覧ではなく generateContent の応答を最終判断に使う。404（提供終了）だけでなく
    503（高需要 = UNAVAILABLE）・429（モデル単位のレート制限）でも
    `GEMINI_MODEL_FALLBACKS` の次の候補へ回す。
    2026-12-07T22:00 は `gemini-3.5-flash-lite` が 503 UNAVAILABLE で、
    self-check の疎通確認だけ通って生成が全滅した（モデルを変えれば通る種類の障害）。

    日次上限に当たったモデル（`gemini_quota_day`）は、その実行では以後の候補から外す。
    """
    requested = requested or DEFAULT_GEMINI_MODEL
    chain = gemini_call_chain(requested)
    if not chain:
        raise GenerateError(
            "gemini_quota_day",
            "全モデルが日次上限に達しました（" + " / ".join(gemini_model_chain(requested)) + "）",
        )
    first_error: GenerateError | None = None
    for candidate in chain:
        try:
            version = ping_gemini(candidate, api_key)
        except GenerateError as err:
            if err.code not in GEMINI_SWITCHABLE_CODES:
                raise
            if err.code == "gemini_quota_day":
                mark_model_exhausted(candidate, err.detail[:120])
            first_error = first_error or err
            print(f"[WARN] gemini model={candidate} は今は使えません（{err.code}）")
            continue
        if candidate != requested and first_error is not None:
            _MODEL_SWITCHES[requested] = candidate
            print(
                f"[WARN] GEMINI_MODEL={requested} の代わりに {candidate} を使用します"
                f"（{first_error.code if first_error else 'unavailable'}）"
            )
        return candidate, version
    raise GenerateError(
        first_error.code if first_error else "gemini_failed",
        f"利用可能なモデルがありません（{' / '.join(chain)}）"
        f"{': ' + first_error.detail[:300] if first_error else ''}",
    )


def ping_gemini(model: str, api_key: str, retries: int = 3) -> str:
    """最小リクエスト（8 トークン）でモデルの疎通を確認し modelVersion を返す。

    ここは 1 枠の生成で必ず最初に通る「関所」なので、一時的な 5xx / 429 で枠を
    丸ごと落とさないよう `call_gemini` と同じ範囲で再試行する。以前は 1 回で
    諦めていたため、`--self-check` 直後に 503 が 1 回返るだけで
    「gemini_http_503」で停止した（2026-12-07 の 22:00 枠）。
    """
    url = f"{GEMINI_ENDPOINT}/{urllib.parse.quote(model)}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": [{"text": "ping"}]}],
        "generationConfig": {"maxOutputTokens": 8},
    }
    last_error: GenerateError | None = None
    for attempt in range(1, retries + 1):
        touch_gemini_model(model)
        try:
            data = http_json(
                url,
                method="POST",
                payload=payload,
                headers={"x-goog-api-key": api_key},
                timeout=90.0,
            )
        except ApiError as err:
            if err.status in (401, 403):
                raise GenerateError(
                    "gemini_unauthorized", f"GEMINI_API_KEY が拒否されました（{err.detail[:120]}）"
                ) from None
            if err.status == 404:
                # モデル廃止は再試行しても直らない（probe_gemini_model が代替へ回す）
                raise GenerateError(
                    "gemini_model_not_found",
                    f"GEMINI_MODEL={model} が見つかりません（{err.detail[:200]}）",
                ) from None
            if err.status == 429 and quota_kind(err.detail) == "daily_quota":
                # 日次上限。待っても戻らないので、そのモデルはこの実行では使わない。
                raise GenerateError(
                    "gemini_quota_day", f"{model} の日次上限（{err.detail[:200]}）"
                ) from None
            if err.status in (HTTP_STATUS_TIMEOUT, HTTP_STATUS_NETWORK):
                # 応答なし・切断は ping でも同じ扱い（代替モデルへ回す）
                raise GenerateError(
                    "gemini_timeout" if err.status == HTTP_STATUS_TIMEOUT else "gemini_network",
                    f"{err.detail}（ping {model}）",
                ) from None
            last_error = GenerateError(f"gemini_http_{err.status}", err.detail)
            if err.status not in RETRYABLE_HTTP_STATUSES or attempt == retries:
                raise last_error from None
            print(
                f"[WARN] gemini ping 失敗（{last_error.code}）。"
                f"{5 * attempt} 秒後に再試行します（{attempt}/{retries}）"
            )
            time.sleep(5 * attempt)
            continue
        except GenerateError as err:
            # ネットワーク断・JSON 不正も 1 回で諦めない
            last_error = err
            if attempt == retries:
                raise
            print(
                f"[WARN] gemini ping 失敗（{err.code}）。"
                f"{5 * attempt} 秒後に再試行します（{attempt}/{retries}）"
            )
            time.sleep(5 * attempt)
            continue
        # ping も 8 トークンだけ生成しているので、当時の使用量に足しておく
        # （トークン数は台帳 `gemini_usage_daily` にも残る）。
        record_gemini_tokens(model, data)
        return str(data.get("modelVersion") or model)
    raise last_error or GenerateError("gemini_failed")


def extract_gemini_text(data: dict) -> str:
    for candidate in data.get("candidates") or []:
        content = candidate.get("content") or {}
        joined = "".join(part.get("text") or "" for part in content.get("parts") or []).strip()
        if joined:
            return joined
    return ""


def close_json_brackets(text: str) -> str:
    """閉じ括弧の抜けだけを補う（文字列の中は触らない）。

    実測 2026-12-17 の raw 追記で、最後の行オブジェクトの `}` を落として
    `"text": "…"\\n  ],` となった応答が 3 回続き、追記が丸ごと失敗した。
    括弧の対応が崩れた箇所に閉じ括弧を挿し、`json.loads()` が通ったときだけ使う。
    """
    out: list[str] = []
    stack: list[str] = []
    pairs = {"{": "}", "[": "]"}
    in_string = False
    escaped = False
    for ch in text:
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            continue
        if ch in pairs:
            stack.append(pairs[ch])
            out.append(ch)
            continue
        if ch not in "}]":
            out.append(ch)
            continue
        while stack and stack[-1] != ch:
            out.append(stack.pop())
        if stack:
            stack.pop()
            out.append(ch)
    while stack:
        out.append(stack.pop())
    return "".join(out)


def parse_json_object(text: str) -> dict:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\s*", "", cleaned)
        cleaned = re.sub(r"```\s*$", "", cleaned).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start >= 0 and end > start:
        cleaned = cleaned[start : end + 1]
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as err:
        repaired = close_json_brackets(cleaned)
        if repaired == cleaned:
            raise GenerateError("gemini_invalid_json", str(err)) from None
        try:
            parsed = json.loads(repaired)
        except json.JSONDecodeError:
            raise GenerateError("gemini_invalid_json", str(err)) from None
    if not isinstance(parsed, dict):
        raise GenerateError("gemini_invalid_json", "JSON オブジェクトではありません")
    return parsed


# =========================================================
# meta の正規化（契約に寄せる）
# =========================================================


def to_float(value: object, fallback: float) -> float:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback
    return number if number == number else fallback  # NaN 除外


def load_meta_file(path: Path) -> dict:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except OSError as err:
        raise GenerateError("meta_read_failed", str(err)) from None
    except json.JSONDecodeError as err:
        raise GenerateError("meta_invalid_json", str(err)) from None
    if isinstance(raw, dict) and isinstance(raw.get("meta"), dict):
        raw = raw["meta"]
    if not isinstance(raw, dict):
        raise GenerateError("meta_invalid_json", "オブジェクトではありません")
    return raw


def spread_timeline(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], list[dict], float]:
    """会話が枠の前半に固まったとき、相対リズムを保ったまま枠全体へ再配置する。

    プロンプトで散らすよう指示しても、モデルが 1 時間枠に対して数十秒へ固めた
    回答を返すことがある。そのまま 3600 秒へ引き伸ばすと残りが無音になるため、
    最後の行が枠の 55% より前なら、先頭の余白と末尾の余白を残して線形に伸ばす。
    戻り値の scale が 0 以外なら「再配置した」ことを意味する。
    """
    if not lines or duration <= 0:
        return lines, se, 0.0

    last = float(lines[-1].get("t") or 0.0)
    if last >= duration * MIN_COVERAGE_RATIO:
        return lines, se, 0.0

    first = float(lines[0].get("t") or 0.0)
    head = min(45.0, duration * 0.02)
    tail = min(90.0, duration * 0.03)
    target = max(duration - tail, head + 1.0)
    # 先頭の行は head に、最後の行は target に来るよう線形に伸ばす
    scale = max(0.0, target - head) / max(last - first, 1.0)

    def remap(value: object) -> float:
        offset = max(0.0, to_float(value, 0.0) - first)
        return round(min(duration, head + offset * scale), 2)

    for line in lines:
        line["t"] = remap(line.get("t"))
    for item in se:
        item["t"] = remap(item.get("t"))
    return lines, se, scale


def _avoid_se_line_zones(
    start_t: float,
    lines: list[dict],
    durations: dict[int, float],
    floor: float = 0.0,
) -> float:
    """効果音の時刻を、セリフの発話区間（前後 `RETIME_SE_CLEARANCE_SEC` 秒）の外へ寄せる。

    手前へ寄せるのは `floor`（前の効果音 + 効果音どうしの間隔）より後ろに収まるときだけ。
    押し出した先が次の行の区間に入っていたら、収まるまで繰り返す。
    """
    for _ in range(len(lines) + 1):
        shifted: float | None = None
        previous_end = 0.0
        for index, line in enumerate(lines):
            line_start = to_float(line.get("t"), 0.0)
            line_end = line_start + max(0.0, float(durations.get(index, 0.0)))
            if line_end <= line_start:
                continue
            if (
                line_start - RETIME_SE_CLEARANCE_SEC
                <= start_t
                <= line_end + RETIME_SE_CLEARANCE_SEC
            ):
                before = line_start - RETIME_SE_CLEARANCE_SEC
                # 直前の行と効果音の間隔にぶつからないなら手前へ、詰まっていれば直後へ
                shifted = before if before >= max(previous_end + 0.1, floor) else line_end + RETIME_SE_CLEARANCE_SEC
                break
            previous_end = line_end
        if shifted is None or abs(shifted - start_t) <= RETIME_EPS_SEC:
            break
        start_t = shifted
    return start_t


def retime_timeline(
    lines: list[dict],
    se: list[dict],
    durations: dict[int, float],
    duration: float,
    min_gap: float = RETIME_MIN_GAP_SEC,
) -> tuple[list[dict], list[dict], int, int]:
    """実測した発話長で lines[].t / se[].t を引き直す。

    モデルが返す `t` は「だいたいこの辺で話す」程度の精度で、直前の行がまだ話して
    いる最中に次の行が始まることがある（声が重なると聞き取りづらく、字幕も濁る）。
    ここでは合成した WAV の実サンプル数から発話長を測り、「前の行の終わり +
    min_gap 秒」を下限に `t` を押し出す。効果音もセリフの区間を避けて前後に寄せ、
    効果音どうしは RETIME_SE_MIN_GAP_SEC 秒以上離す（続けて鳴らさない）。

    戻り値は (lines, se, 動かした件数, 枠に収まらず重なった行数)。
    入力の dict は変更しない。
    """
    span = float(duration) if duration and duration > 0 else DEFAULT_SCENARIO_SPAN_SEC
    out_lines: list[dict] = []
    moved = 0
    overlapped = 0
    cursor = 0.0

    for index, line in enumerate(lines):
        original = to_float(line.get("t"), 0.0)
        length = max(0.0, float(durations.get(index, 0.0)))
        gap = min_gap if out_lines else 0.0
        start = max(original, cursor + gap)
        if length > 0 and start + length > span:
            # 枠の終わりを超える行は、収まる位置まで戻す（枠外より重なりを選ぶ）
            start = max(0.0, span - length)
            if start < cursor + gap - RETIME_EPS_SEC:
                overlapped += 1
        start = round(start, 2)
        if abs(start - original) > RETIME_EPS_SEC:
            moved += 1
        item = dict(line)
        item["t"] = start
        out_lines.append(item)
        cursor = start + length

    out_se: list[dict] = []
    previous_se_t: float | None = None
    # 場面転換専用の効果音（`exit_sequence` / `door_bell`）は、台詞との前後が
    # 入れ替わらないように特別扱いする。実測（2026-12-18 の 18:20 枠）は
    # 最後の台詞 496.37 秒に対して `exit_sequence` が 495.92 秒へ手前寄せされ、
    # 「最後の台詞の途中でドアが閉まる」ように聞こえていた。
    # `_avoid_se_line_zones()` は手前へ寄せる先（前の行の終わり + 0.1）に余裕が
    # あると手前を選ぶため、末尾のシーケンスが最終台詞の前へ戻ることがある。
    last_line_end = max(
        (
            to_float(line.get("t"), 0.0) + max(0.0, float(durations.get(index, 0.0)))
            for index, line in enumerate(out_lines)
            if isinstance(line, dict)
        ),
        default=0.0,
    )
    first_line_t = min(
        (to_float(line.get("t"), 0.0) for line in out_lines if isinstance(line, dict)),
        default=0.0,
    )
    for item in sorted(se, key=lambda entry: to_float(entry.get("t"), 0.0)):
        entry = dict(item)
        original = to_float(entry.get("t"), 0.0)
        sound = str(entry.get("sound") or "")
        # 効果音どうしもセリフの息継ぎと同じように間隔を空ける。効果音には発話長が
        # 無く、続けて置くと「ほぼ同時に鳴った」ように聞こえる（2026-12 の不具合）。
        floor = 0.0 if previous_se_t is None else previous_se_t + RETIME_SE_MIN_GAP_SEC
        if sound == EXIT_SEQUENCE_SFX:
            # 退店シーケンスは最後の台詞が終わってから鳴らす（元の位置が既に
            # 後ろなら尊重し、台詞の途中〜前なら言い終わりまで押し出す）。
            start_t = max(original, floor, last_line_end + RETIME_SE_CLEARANCE_SEC)
        elif sound == EXIT_DOOR_BELL_SFX:
            # 入店ベルは先頭の台詞より前に置く（台詞の区間へ入っていたら手前へ）。
            before_first = max(0.0, first_line_t - RETIME_SE_CLEARANCE_SEC)
            start_t = max(floor, min(max(original, floor), before_first))
            start_t = _avoid_se_line_zones(start_t, out_lines, durations, floor)
        else:
            start_t = _avoid_se_line_zones(max(original, floor), out_lines, durations, floor)
        # 枠の終端を超える効果音は枠内へ戻す（元の実装と同じ）
        start_t = round(max(0.0, min(start_t, span)), 2)
        if abs(start_t - original) > RETIME_EPS_SEC:
            moved += 1
        entry["t"] = start_t
        previous_se_t = start_t
        out_se.append(entry)
    out_se.sort(key=lambda item: to_float(item.get("t"), 0.0))
    # 枠の終端で丸めた効果音が手前の効果音と詰まったときは、手前の方を下げて間隔を作る
    for index in range(len(out_se) - 2, -1, -1):
        later = to_float(out_se[index + 1].get("t"), 0.0)
        earlier = to_float(out_se[index].get("t"), 0.0)
        if later - earlier >= RETIME_SE_MIN_GAP_SEC - RETIME_EPS_SEC:
            continue
        target = _avoid_se_line_zones(
            max(0.0, later - RETIME_SE_MIN_GAP_SEC), out_lines, durations, 0.0
        )
        if target <= later - RETIME_SE_MIN_GAP_SEC + RETIME_EPS_SEC:
            out_se[index]["t"] = round(max(0.0, target), 2)
            moved += 1

    return out_lines, out_se, moved, overlapped


# =========================================================
# 速さ・会話量の検査（Gemini を使わない）
# =========================================================

# 発話量を数えるときに落とす文字（句読点・記号・空白）。「……」だけで 1 行の相槌を
# 0 文字と数えないよう、記号はすべて除去し、残った文字だけを発話量とみなす。
SPEECH_PUNCT_RE = re.compile(r"[\s、。，．,.・！？!?…‥「」『』（）()ー~〜\-—―:;：；]")


def effective_chars(text: object) -> int:
    """発話量の目安になる文字数（句読点・記号・空白を除く）。"""
    return len(SPEECH_PUNCT_RE.sub("", str(text or "")))


def voice_map(config: dict) -> dict[str, dict]:
    """cast（/internal/next-slot-config）から speaker_id → VOICEVOX 設定を引く。"""
    return {
        str(member.get("id")): dict(member.get("voicevox") or {})
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id")
    }


def cast_gender_arg(config: dict) -> str:
    """validate_meta.py --cast-gender 用の `speaker_id=gender` を作る。"""
    pairs = [
        f"{member.get('id')}={member.get('gender')}"
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id") and member.get("gender")
    ]
    return ",".join(pairs)


def estimate_line_sec(line: dict, voices: dict[str, dict] | None = None) -> float:
    """1 行の発話秒を見積もる（`t` を置き直すときに使う）。

    「……」だけの行は TTS せず無音を置く（`pause_silence_sec`）ので、その長さで数える。
    """
    if is_pause_text(line.get("text")):
        return pause_silence_sec(line.get("text"))
    voice = (voices or {}).get(str(line.get("speaker_id"))) or {}
    speed = to_float(voice.get("speedScale"), 1.0) or 1.0
    return max(0.5, effective_chars(line.get("text")) / (SPEECH_RATE_EST_CPS * speed))


def _gap_unit(index: int, text: str) -> float:
    """0〜1 の決定的な擬似乱数（同じ台本なら同じ間になる）。

    `random` を使うと再実行のたびに間が変わり、差分の確認ができなくなる。
    行番号と本文の CRC から作るので、生成し直しても同じ並びになる。
    """
    value = zlib.crc32(f"{index}:{text}".encode("utf-8")) & 0xFFFFFFFF
    return value / 0xFFFFFFFF


def _starts_with(text: str, prefixes: tuple[str, ...]) -> bool:
    return any(text.startswith(prefix) for prefix in prefixes)


def gap_plan_for_pair(
    prev: dict, nxt: dict, index: int = 0, phone: bool = False
) -> tuple[float, float, float]:
    """隣り合う 2 行の「間」を役割から決める → (目標秒, 下限秒, 上限秒)。

    ゆっくりめの平均（`LINE_GAP_TARGET_SEC`）は保ちつつ、全部を同じ秒数にしない。
    相槌は詰め、考え込み・話題転換は伸ばす（2026-12 の試聴レビュー）。
    `phone` は 1 人枠（相手の声が無い）で、相手が話している想定の長めの間を返す。
    """
    prev_text = str(prev.get("text") or "")
    text = str(nxt.get("text") or "")
    same_speaker = (
        bool(prev.get("speaker_id"))
        and str(prev.get("speaker_id")) == str(nxt.get("speaker_id"))
    )
    if is_pause_text(text) or is_pause_text(prev_text):
        # 「……」だけの行はそれ自体が 1.3〜3.2 秒の無音。前後まで長くすると
        # 5 秒以上空いて「止まった」に聞こえるため、短めに詰める。
        low, high, floor = (*GAP_SEC_PAUSE_EDGE, 1.0)
    elif _starts_with(text, THINKING_PREFIXES) or prev_text.rstrip().endswith(("…", "‥")):
        low, high, floor = (*GAP_SEC_THINKING, 3.0)
    elif (
        starts_with_topic_term(text)
        or starts_with_pause_lead(text)
        or _starts_with(text, TOPIC_SWITCH_PREFIXES)
    ):
        low, high, floor = (*GAP_SEC_TOPIC_SWITCH, 2.6)
    elif _starts_with(text, BACKCHANNEL_PREFIXES) and (
        effective_chars(text) <= GAP_BACKCHANNEL_CHARS_MAX
    ):
        low, high, floor = (*GAP_SEC_BACKCHANNEL, 0.9)
    elif same_speaker and not phone:
        # 同じ人の続き（ひとりごと・言い足し）は間を置かない
        low = high = GAP_SEC_SAME_SPEAKER
        floor = GAP_SEC_SAME_SPEAKER * 0.7
    elif phone:
        low, high, floor = (*GAP_SEC_PHONE, 2.5)
    else:
        low, high, floor = (*GAP_SEC_NORMAL, 2.2)
    unit = _gap_unit(index, text)
    target = low if high <= low else low + (high - low) * unit
    if high <= low:
        target += (unit - 0.5) * 2.0 * GAP_JITTER_SEC
    return round(max(RETIME_MIN_GAP_SEC, target), 3), floor, GAP_SEC_MAX


def gap_target_for_pair(
    prev: dict, nxt: dict, index: int = 0, phone: bool = False
) -> float:
    """`gap_plan_for_pair()` の目標秒だけを返す（検査・ログ用）。"""
    return gap_plan_for_pair(prev, nxt, index, phone)[0]


def _beat_topic_switch_gaps(
    gaps: list[float], floors: list[float], lines: list[dict]
) -> list[float]:
    """話題の切り替えの前だけ、間を `SWITCH_PAUSE_MIN_GAP_SEC` 以上へ広げる。

    `lay_out_timeline()` は予算を役割の重みで配るため、行数が多い枠では
    話題転換の間が目標（6〜8 秒）から潰れる（実測 2026-12-13 の smoke-34 は
    t=248 が 5.9 秒で `[WARN] switch_pause=1`）。README の「`t` を 6〜10 秒
    あける」を満たすよう、**合計は変えずに**下限まで余裕のある間（大きい順）
    から借りる。借りきれない（枠が詰まりすぎた）ときはそのまま返す
    （`gap` の分布・`long_gap` の警告は従来どおり）。
    """
    if not gaps:
        return gaps
    # gaps[i] は lines[i] と lines[i+1] の間。切り替えは「次の行」で判定する
    # （`gap_plan_for_pair()` と同じく、行頭の定型句か行頭「……」を見る）。
    marks = [
        index
        for index in range(len(gaps))
        if starts_with_topic_term(lines[index + 1].get("text"))
        or starts_with_pause_lead(lines[index + 1].get("text"))
    ]
    if not marks:
        return gaps
    switches = set(marks)
    for _ in range(len(marks) + 1):
        short = [
            index for index in marks if gaps[index] < SWITCH_PAUSE_MIN_GAP_SEC - 1e-6
        ]
        if not short:
            break
        moved = False
        for index in short:
            need = SWITCH_PAUSE_MIN_GAP_SEC - gaps[index]
            donors = sorted(
                (
                    other
                    for other in range(len(gaps))
                    if other not in switches and gaps[other] - floors[other] > 1e-6
                ),
                key=lambda other: -(gaps[other] - floors[other]),
            )
            for other in donors:
                if need <= 1e-6:
                    break
                take = min(gaps[other] - floors[other], need)
                if take <= 1e-6:
                    continue
                gaps[other] -= take
                gaps[index] += take
                need -= take
                moved = True
        if not moved:
            break
    return gaps


def estimate_speech_sec(lines: list[dict], voices: dict[str, dict] | None = None) -> float:
    """台本の文字数から発話量を見積もる（TTS 前に「無音だらけ」を弾くため）。

    実測 6.4 文字/秒（speedScale≒1.0）を基準に、キャストごとの speedScale で補正する。
    誤差は 1 割程度なので、境界の判断（枠の 8% 未満か）にだけ使う。
    """
    return sum(estimate_line_sec(line, voices) for line in lines)


def _remap_se_along(
    se: list[dict],
    lines: list[dict],
    laid: list[dict],
    lengths: list[float],
    duration: float,
) -> list[dict]:
    """効果音を「何行目の後ろで鳴ったか」だけ保って置き直す（lay_out_timeline 用）。

    `lay_out_timeline` は lines[].t をすべて書き換えるが、se[].t を元のまま残すと
    台詞との対応が崩れ、効果音が文脈と無関係な位置で鳴る（「効果音が唐突」の一因）。
    ここでは元の並びで「何行目の後ろか」を数え、置き直したあとの同じ行間へ移す。
    行間の終わり（次の台詞の直前）へ寄せるので、鳴った直後の行が反応として続く。
    同じ行間へ複数入るときは RETIME_SE_MIN_GAP_SEC 以上離す（重ねて鳴らさない）。
    """
    if not se or not laid or duration <= 0:
        return se
    old_times = [to_float(line.get("t"), 0.0) for line in lines]
    out: list[dict] = []
    used: list[float] = []
    for item in sorted(se, key=lambda entry: to_float(entry.get("t"), 0.0)):
        entry = dict(item)
        t = to_float(item.get("t"), 0.0)
        before = sum(1 for old in old_times if old <= t)  # 何行目の後ろで鳴ったか
        if before <= 0:
            pos = laid[0]["t"] - 2.0
        elif before >= len(laid):
            pos = laid[-1]["t"] + lengths[-1] + 1.0
        else:
            gap_start = laid[before - 1]["t"] + lengths[before - 1]
            gap_end = laid[before]["t"]
            gap = max(0.0, gap_end - gap_start)
            # 「鳴った直後に誰かが反応する」形にしたいので、次の台詞の直前へ寄せる。
            pos = gap_end - min(1.5, gap * 0.4) if gap > 0 else gap_end
        # 効果音どうしは RETIME_SE_MIN_GAP_SEC 以上離す（続けて鳴らさない）。
        # 並び順を保つため、詰まったら後ろへずらす（行に近づきすぎた分は TTS 後の
        # retime_timeline がセリフの区間の外へ寄せ直す）。
        for previous in used:
            if abs(pos - previous) < RETIME_SE_MIN_GAP_SEC - 0.005:
                pos = previous + RETIME_SE_MIN_GAP_SEC
        pos = round(max(0.0, min(pos, duration)), 2)
        used.append(pos)
        entry["t"] = pos
        out.append(entry)
    out.sort(key=lambda entry: to_float(entry.get("t"), 0.0))
    return out


def lay_out_timeline(
    lines: list[dict],
    se: list[dict],
    duration: float,
    voices: dict[str, dict] | None = None,
    phone: bool = False,
    tail_sec: float | None = None,
) -> tuple[list[dict], list[dict], float]:
    """行間の無音が長くなりすぎないように `t` を置き直す（TTS の前）。

    モデルは「11 行喋って 277 秒黙る」山を作る（実測 2026-12-07T06:00 は 1 時間に
    9 個）。ここでは発話長を推定して全行を枠へ並べ直し、**行間の無音を役割ごとの
    上限（`GAP_SEC_MAX` = 30 秒。行数が足りない枠だけは平均まで広がる）に収める**。
    余った時間は**間の重み（`gap_plan_for_pair`）に比例して**配り、足りなければ
    詰める。以前は均等に配っていたため、中央値 3.1〜4.1 秒に対して標準偏差
    0.05〜0.21 秒（＝ほぼ全部同じ秒数）になり、機械的なリズムに聞こえていた。
    今は相槌は詰め、考え込み・話題転換は伸ばす（平均は変えない）。
    効果音は行の並びに追従させる（`_remap_se_along`。se を元の t のまま残すと
    台詞と無関係な位置で鳴る）。

    末尾に残す余韻は `tail_sec` で指定する。指定しないときは固定尺（従来）向けの
    余韻（`EXIT_SEQUENCE_TAIL_MIN_SEC` を下限に、判定側の
    `last_line_allowed_ratio()` と揃える）。完全キュー型は短い余韻
    （`RAW_END_TAIL_SEC`）を渡す。

    戻り値は (lines, se, 置き直した後の最長の無音)。
    """
    if not lines or duration <= 0:
        return lines, se, 0.0
    span = float(duration)
    lead = min(10.0, span * 0.005)
    if tail_sec is None:
        # 固定尺（従来）の余韻。最後の台詞の始まりは `last_line_allowed_ratio()` の
        # 位置までに置き（判定側と同じ式を使う。規則と実装をずらさない）、末尾には
        # 退店シーケンス（`exit_sequence`、約 8 秒）を収める最低
        # `EXIT_SEQUENCE_TAIL_MIN_SEC`（12 秒）を空ける。
        tail = max(
            span * (1.0 - last_line_allowed_ratio(span)),
            min(EXIT_SEQUENCE_TAIL_MIN_SEC, span * 0.5),
        )
    else:
        # 完全キュー型は末尾に短い余韻（`RAW_END_TAIL_SEC`）だけを残す。最後の台詞の
        # あとは、次の枠の頭の場面転換（ドア開け → ベル → ドア閉め）まで間を空けない
        # （公開プレイヤーは退店シーケンスを流さないので、長い余韻は無音に聞こえる）。
        tail = max(0.0, min(float(tail_sec), span * 0.5))
    # 推定誤差（実測との差 1 割）で末尾がはみ出さないよう 8% 長めに見る
    lengths = [estimate_line_sec(line, voices) * 1.08 for line in lines]
    budget = max(0.0, span - lead - tail - sum(lengths))

    plans = [
        gap_plan_for_pair(prev, nxt, index, phone)
        for index, (prev, nxt) in enumerate(zip(lines, lines[1:]))
    ]
    gaps: list[float] = []
    if plans:
        targets = [plan[0] for plan in plans]
        count = max(1, len(plans))
        average = budget / count
        # 長い行が多くて枠に収まらないときは、下限も平均まで下げる（重なりは作らない）
        budget_floor = max(RETIME_MIN_GAP_SEC, min(LINE_GAP_MIN_SEC, average))
        floors = [max(RETIME_MIN_GAP_SEC, min(plan[1], budget_floor)) for plan in plans]
        # 上限は役割の上限（30 秒）。行数が足りず 1 か所に 30 秒超を置くしかない枠だけ
        # 平均まで広げる（そこは `gap_long` / `long_gap` の警告で「行数を増やす」と返す）。
        caps = [max(average, plan[2]) for plan in plans]
        # 1) 枠いっぱいに使うよう、まず比率を合わせる（山が残っていても総量は枠に合わせる）
        total_target = sum(targets)
        scale = budget / total_target if total_target > 0 else 0.0
        gaps = [
            min(max(target * scale, floor), cap)
            for target, floor, cap in zip(targets, floors, caps)
        ]
        # 2) 上限・下限の範囲で、合計が budget になるよう「重みに比例して」配り直す
        #    （均等に配ると全部同じ秒数へ潰れる）。重みは役割の目標秒。
        for _ in range(24):
            diff = budget - sum(gaps)
            if abs(diff) <= 1e-6:
                break
            if diff > 0:
                room = [i for i, gap in enumerate(gaps) if gap < caps[i] - 1e-6]
            else:
                room = [i for i, gap in enumerate(gaps) if gap > floors[i] + 1e-6]
            if not room:
                break
            weights = [targets[i] for i in room]
            total_weight = sum(weights)
            if total_weight <= 1e-9:
                weights = [1.0] * len(room)
                total_weight = float(len(room))
            for i, weight in zip(room, weights):
                gaps[i] = min(caps[i], max(floors[i], gaps[i] + diff * weight / total_weight))
        # 3) 話題の切り替えの前だけは 6 秒を割らない（README の「6〜10 秒あける」）。
        #    合計は変えずに、余裕のある間から借りる。
        gaps = _beat_topic_switch_gaps(gaps, floors, lines)

    out: list[dict] = []
    cursor = lead
    worst = 0.0
    for index, line in enumerate(lines):
        item = dict(line)
        item["t"] = round(cursor, 2)
        out.append(item)
        if index < len(gaps):
            worst = max(worst, gaps[index])
            cursor += lengths[index] + gaps[index]
    return out, _remap_se_along(se, lines, out, lengths, span), worst


def fill_ambience_gaps(
    lines: list[dict],
    se: list[dict],
    duration: float,
    voices: dict[str, dict] | None = None,
    phone: bool = False,
    profile: str = "normal",
) -> tuple[list[dict], int, int]:
    """行が足りない枠の隙間へ「店内の気配」を置く（状態を変えない音だけ）。

    行数が足りない枠は `lay_out_timeline()` でも間を詰めきれず、20〜90 秒の無言が
    残る（実測 2026-12-07 の 01:00〜06:00・10:00。平均 23〜94 秒間隔）。無言そのものは
    「エピソードの切れ目の呼吸」として 20 秒ほどなら自然だが、それを超えると
    「放送が止まった」ように聞こえる。

    隙間の長さで埋め方を変える（2026-12 のレビュー合意）:
      - 20 秒未満 … そのまま（切れ目の呼吸）
      - 20〜120 秒 … 15〜20 秒ごとに環境音を 1 つ
      - 120 秒以上 … 同上で埋めつつ、**ショートエピソードを入れる候補**として数える
        （台詞を足すのは生成側の仕事なので、ここでは数えて返すだけ）

    使うのは `AMBIENCE_SFX`（食器・ページ・お湯・衣擦れ）だけ。ドア・ベル・椅子・
    足音は「誰か来た／出た」という情報になるので、入退店と対応させずに鳴らさない。
    戻り値は `(se, 置いた数, 2 分以上の隙間の数)`。
    """
    if not lines or duration <= 0 or phone:
        return se, 0, 0
    # 隙間の埋め方は時間帯で変える（深夜は 30 秒未満をそのままにし、枠全体で 4 個まで）。
    ambience = scene_ambience(profile)
    gap_min = float(ambience["min_gap"])
    gap_step = float(ambience["step"])
    gap_edge = float(ambience["edge"])
    max_per_gap = int(ambience["max_per_gap"])
    max_per_slot = int(ambience["max_per_slot"])
    # 既存の「気配」は捨ててから置き直す（--from-meta の作り直しで二重に増やさない）
    base = [
        item
        for item in se or []
        if isinstance(item, dict) and not is_ambience_se(item)
    ]
    span = float(duration)
    lengths = [estimate_line_sec(line, voices) for line in lines]
    rows = sorted(
        (
            (to_float(line.get("t"), 0.0), length)
            for line, length in zip(lines, lengths)
        ),
        key=lambda row: row[0],
    )
    line_times = [start for start, _length in rows]
    # 隙間の区間（前の行の終わり → 次の行の頭）。最後の行のあとも 1 つ見る。
    windows: list[tuple[float, float]] = []
    for index, (start, length) in enumerate(rows[:-1]):
        windows.append((start + length, rows[index + 1][0]))
    windows.append((rows[-1][0] + rows[-1][1], span - 1.0))
    # 枠末の退店（`door_*`）より後ろには気配を置かない。閉めたドアのあとに食器の音が
    # 続くと「出ていったのに誰かいる」ように聞こえる（プロンプトも枠末の余韻音は
    # `door_*` より前と指定している）。最後の行のあとの区間だけを縮める。
    door_times = [
        to_float(item.get("t"), 0.0)
        for item in base
        if str(item.get("sound") or "") in EXIT_DOOR_FAMILY
    ]
    if door_times:
        closing = max(door_times)
        tail_start, tail_end = windows[-1]
        # 最終台詞が `door_*` より**後ろ**に始まっている枠（＝閉めた直後に台詞が
        # 残る逆転）も同じ扱いにする。ここを `tail_start <= closing` で見ると、
        # 逆転した枠だけガードが外れ、閉めたドアのあとに気配が続く（実測
        # 2026-12-11: `door_close` 1743.8 秒のあと 1750.9 / 1768.9 / 1786.9）。
        # `closing < tail_start` のときは区間が空になり、下の
        # `gap < gap_min` で置かれない。
        if closing < tail_end:
            windows[-1] = (tail_start, min(tail_end, closing))

    busy = [to_float(item.get("t"), 0.0) for item in base]
    added: list[dict] = []
    short_gaps = 0
    for index, (gap_start, gap_end) in enumerate(windows):
        gap = gap_end - gap_start
        if gap < gap_min:
            continue
        # 最後の行のあとの無言は「退店の余韻」なので、ショートの候補に数えない
        # （数えると、埋め終わった枠でも「2 分以上の隙間が残っています」と出る）。
        if gap >= SHORT_EPISODE_GAP_SEC and index < len(windows) - 1:
            short_gaps += 1
        low = gap_start + gap_edge
        high = gap_end - gap_edge
        if high <= low:
            continue
        wanted = int((high - low) // gap_step) + 1
        for step in range(min(wanted, max_per_gap)):
            if len(added) >= max_per_slot:
                break
            at = round(low + step * gap_step, 2)
            # 既存の効果音・行と重ねない（同じ秒に鳴ると「音が固まった」と聞こえる）
            if any(abs(at - other) < 3.0 for other in busy):
                continue
            if any(abs(at - line_t) < 1.5 for line_t in line_times):
                continue
            sound = AMBIENCE_SFX[len(added) % len(AMBIENCE_SFX)]
            added.append(
                {
                    "t": at,
                    "sound": sound,
                    "label": AMBIENCE_SFX_LABELS[sound],
                    "role": AMBIENCE_ROLE,
                }
            )
            busy.append(at)
    if not added:
        return se, 0, short_gaps
    merged = base + added
    merged.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return merged, len(added), short_gaps


# 効果音の総数上限。base_prompt は「1 時間 36 個・30 分 20 個・20 分 14 個」と指定して
# いるが、`fill_ambience_gaps()` は隙間ごとに最大 6 個を足すため、コード側に上限が無かった。
# 2026-12-13T09:30 は 56 個（台詞 1 行につき 1 個以上）で、ほぼ BGM のように鳴っていた。
# 基準は base_prompt と同じ数字（20 分 14・30 分 20・1 時間 36）。間は線形に補間する。
SFX_COUNT_CAP_ANCHORS: tuple[tuple[float, int], ...] = (
    (1200.0, 14),
    (1800.0, 20),
    (3600.0, 36),
)
# 深夜（quiet）は 1 時間 10〜15 個（`SCENE_SFX_PER_HOUR`）に合わせて上限を下げる。
# 20 分 5・30 分 7・60 分 15。`SFX_COUNT_CAP_ANCHORS` は normal の別名として残す。
SFX_COUNT_CAP_ANCHORS_BY_PROFILE: dict[str, tuple[tuple[float, int], ...]] = {
    "normal": SFX_COUNT_CAP_ANCHORS,
    "quiet": (
        (1200.0, 5),
        (1800.0, 7),
        (3600.0, 15),
    ),
}
SFX_COUNT_MIN = 8  # 20 分未満の短い枠でも最低限は残す（ドア・食器の音）
SFX_COUNT_MIN_BY_PROFILE = {"normal": SFX_COUNT_MIN, "quiet": 4}
# 台詞からこれ以上離れた効果音は「場面に紐づいていない」ので、上限を超えたとき先に落とす
SFX_FAR_FROM_LINE_SEC = 8.0


def sfx_count_cap(duration: float, profile: str = "normal") -> int:
    """枠の長さに対する効果音の総数上限（normal: 20 分 14・30 分 20・60 分 36）。

    深夜（quiet）は 1 時間 10〜15 個に合わせて下げる（20 分 5・30 分 7・60 分 15）。
    """
    name = normalize_scene_profile(profile)
    anchors = SFX_COUNT_CAP_ANCHORS_BY_PROFILE.get(
        name, SFX_COUNT_CAP_ANCHORS_BY_PROFILE["normal"]
    )
    floor = SFX_COUNT_MIN_BY_PROFILE.get(name, SFX_COUNT_MIN)
    span = max(0.0, to_float(duration, 0.0))
    if span <= 0:
        return anchors[-1][1]
    first_sec, first_cap = anchors[0]
    if span <= first_sec:
        return max(floor, int(round(first_cap * span / first_sec)))
    for (a_sec, a_cap), (b_sec, b_cap) in zip(anchors, anchors[1:]):
        if span <= b_sec:
            ratio = (span - a_sec) / (b_sec - a_sec)
            return int(round(a_cap + (b_cap - a_cap) * ratio))
    return anchors[-1][1]


def cap_sfx_count(
    lines: list[dict], se: list[dict], duration: float, profile: str = "normal"
) -> tuple[list[dict], int]:
    """効果音が上限を超えたら、聞こえ方の薄いものから落とす。

    落とす順は「気配（`role: ambience`）→ 台詞から `SFX_FAR_FROM_LINE_SEC` 以上
    離れた音 → 枠の後ろ寄り」。入退店のドア（`EXIT_DOOR_FAMILY`）は締めの手がかり
    なので残す。上限より保護する音が多い枠は、落とせる分だけ落として上限を超えたまま
    返す（ドアを消すと締めが崩れるため）。

    戻り値は (se, 落とした数)。並びは時刻順に直す。
    """
    items = [item for item in (se or []) if isinstance(item, dict)]
    cap = sfx_count_cap(duration, profile)
    overflow = len(items) - cap
    if overflow <= 0:
        return items, 0
    line_times = sorted(
        to_float(line.get("t"), 0.0) for line in (lines or []) if isinstance(line, dict)
    )

    def distance(at: float) -> float:
        return min((abs(at - line_t) for line_t in line_times), default=0.0)

    def rank(item: dict) -> int:
        if str(item.get("sound") or "") in EXIT_DOOR_FAMILY:
            return -1  # 落とさない
        if is_ambience_se(item):
            return 3
        at = to_float(item.get("t"), 0.0)
        return 2 if distance(at) >= SFX_FAR_FROM_LINE_SEC else 1

    candidates = [
        (rank(item), to_float(item.get("t"), 0.0), index)
        for index, item in enumerate(items)
        if rank(item) >= 0
    ]
    candidates.sort(key=lambda row: (row[0], row[1]), reverse=True)
    dropped = {index for _rank, _at, index in candidates[:overflow]}
    kept = [item for index, item in enumerate(items) if index not in dropped]
    kept.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return kept, len(dropped)


def spoken_gaps(
    lines: list[dict], duration: float, voices: dict[str, dict] | None = None
) -> list[dict]:
    """台詞と台詞のあいだに残った無言を、時刻順に返す。

    戻り値は `[{"start", "end", "gap"}, ...]`。`start` は前の行が**発話し終わる**
    秒（最初の行より前は 0 秒）、`end` は次の行が始まる秒。最後の行のあとは
    「退店の余韻」なので含めない（ここを埋めると終わりが濁る）。

    `lay_out_timeline()` は行数が足りない枠では 1 か所に数分の無言を残す
    （実測 2026-12-07T06:00 は 277 秒が 9 か所）。どこが空いているかを秒で出す。
    """
    span = float(duration or 0.0)
    if span <= 0:
        return []
    rows = sorted(
        (
            (to_float(line.get("t"), 0.0), estimate_line_sec(line, voices))
            for line in lines
            if isinstance(line, dict)
        ),
        key=lambda row: row[0],
    )
    gaps: list[dict] = []
    previous_end = 0.0
    for start, length in rows:
        if start - previous_end > 0:
            gaps.append(
                {
                    "start": round(previous_end, 2),
                    "end": round(start, 2),
                    "gap": round(start - previous_end, 2),
                }
            )
        previous_end = max(previous_end, start + length)
    return gaps


def gap_stats(
    lines: list[dict], duration: float, voices: dict[str, dict] | None = None
) -> dict[str, float]:
    """行間の無音の分布（p10・中央値・p90・標準偏差）。

    `spoken_gaps()` の先頭（1 行目より前の余白）は「間」ではないので除く。
    実測 2026-12 の 4 枠は中央値 3.1〜4.1 秒・標準偏差 0.05〜0.21 秒で、
    「ゆっくりめ」の量は足りているが**全部ほぼ同じ秒数**だった。`lay_out_timeline()`
    が役割で配るようになった後も、潰れていないかをここで見る。
    """
    gaps = [
        float(item["gap"])
        for item in spoken_gaps(lines, duration, voices)
        if float(item.get("start") or 0.0) > 0
    ]
    if not gaps:
        return {"count": 0.0, "mean": 0.0, "median": 0.0, "p10": 0.0, "p90": 0.0, "stdev": 0.0}
    ordered = sorted(gaps)
    count = len(ordered)
    mean = sum(ordered) / count

    def quantile(ratio: float) -> float:
        index = min(count - 1, max(0, int(ratio * count)))
        return ordered[index]

    return {
        "count": float(count),
        "mean": round(mean, 3),
        "median": round(ordered[count // 2], 3),
        "p10": round(quantile(0.10), 3),
        "p90": round(quantile(0.90), 3),
        "stdev": round(math.sqrt(sum((gap - mean) ** 2 for gap in ordered) / count), 3),
    }


def pick_short_speakers(
    lines: list[dict],
    cast_ids: list[str],
    start: float,
    end: float,
    window_sec: float = 45.0,
) -> list[str]:
    """小話の話者を 2 人選ぶ（前後の会話の人物を避けて「別の席」に見せる）。

    新しい VOICEVOX 話者は増やさない（`cast` は枠で固定）。前後 45 秒に居る
    人物を避け、足りなければ枠の先頭から埋める。
    """
    near = {
        str(line.get("speaker_id"))
        for line in lines
        if isinstance(line, dict)
        and (
            abs(to_float(line.get("t"), 0.0) - start) <= window_sec
            or abs(to_float(line.get("t"), 0.0) - end) <= window_sec
        )
    }
    picked = [cast_id for cast_id in cast_ids if cast_id not in near][:2]
    for cast_id in cast_ids:
        if len(picked) >= 2:
            break
        if cast_id not in picked:
            picked.append(cast_id)
    return picked[:2]


def spread_short_lines(
    rows: list[dict], start: float, end: float, voices: dict[str, dict] | None = None
) -> list[dict]:
    """小話の行を、決まった窓（start〜end）へ均等に置く。

    小話は窓の長さが先に決まっているので、モデルが返した `t` は使わない
    （絶対秒に直すときの計算違いと、片側に固まる癖の両方を避ける）。
    末尾は `SHORT_FILL_TAIL_SEC` だけ退店の効果音に空け、行が長すぎて窓に
    収まらないときは末尾の行から落とす（重なりを作らない）。
    """
    span = max(1.0, float(end) - float(start))
    keep = [dict(row) for row in rows[:SHORT_FILL_MAX_LINES]]
    lead = min(4.0, span * 0.03)
    tail = min(SHORT_FILL_TAIL_SEC, span * 0.15)
    while True:
        lengths = [estimate_line_sec(row, voices) * 1.05 for row in keep]
        count = max(1, len(keep) - 1)
        budget = span - lead - tail - sum(lengths)
        if budget >= count * RETIME_MIN_GAP_SEC or len(keep) <= 1:
            break
        keep.pop()
    if not keep:
        return []
    lengths = [estimate_line_sec(row, voices) * 1.05 for row in keep]
    count = max(1, len(keep) - 1)
    budget = max(0.0, span - lead - tail - sum(lengths))
    gap = budget / count
    # 間延びは避けたいが、窓の終わりに大きな無言を残すほうが悪い。
    # `SHORT_FILL_GAP_MAX_SEC` で抑えたときの余りが 30 秒を超えるなら、
    # 間を均等に広げて窓を埋める（余りは環境音 1 つでは持たない）。
    if gap > SHORT_FILL_GAP_MAX_SEC and budget - count * SHORT_FILL_GAP_MAX_SEC <= 30.0:
        gap = SHORT_FILL_GAP_MAX_SEC
    gap = max(RETIME_MIN_GAP_SEC, gap)
    out: list[dict] = []
    cursor = start + lead
    for row, length in zip(keep, lengths):
        item = dict(row)
        item["t"] = round(min(cursor, end - tail), 2)
        out.append(item)
        cursor += length + gap
    return out


def short_scene_se(start: float, end: float) -> list[dict]:
    """小話の入店・退店の効果音（ドアの開閉・椅子・足音）を作る。

    `door_bell` / `exit_sequence` は配信ブロックの境界専用なので小話の中では
    使わず、通常の入店・退店として `door_open` / `door_close` を使う。
    退店の 3 音は窓の終わりから数えて置く（直後の台詞が「反応」として続く）。
    `role: short_scene` を付けて、枠の途中のドア開閉の警告・退店の整形から除く。
    """
    span = max(1.0, float(end) - float(start))
    tail = min(SHORT_FILL_TAIL_SEC, span * 0.15)
    effects = [
        {
            "t": round(start + 1.0, 2),
            "sound": "door_open",
            "label": "ドアが開く音（入店）",
            "role": SHORT_SCENE_ROLE,
        },
        {
            "t": round(start + 2.6, 2),
            "sound": "chair_pull",
            "label": "椅子を引く音",
            "role": SHORT_SCENE_ROLE,
        },
    ]
    for index, (sound, back) in enumerate(SHORT_FILL_TAIL_SFX):
        at = round(end - min(back, max(0.4, tail - 0.4 - index * 0.2)), 2)
        label = SHORT_FILL_SFX_LABELS.get(sound, "")
        effects.append(
            {
                "t": at,
                "sound": sound,
                "label": f"{label}（退店）" if label else "",
                "role": SHORT_SCENE_ROLE,
            }
        )
    effects.sort(key=lambda item: item["t"])
    return effects


def parse_short_scene(
    raw: object, cast_ids: list[str], sound_keys: set[str] | None = None
) -> tuple[list[dict], list[dict]] | None:
    """小話の応答（lines / se）を検算する（`t` は窓内の相対秒のまま返す）。

    通せないものは `None`（行が `SHORT_FILL_MIN_LINES` 未満、cast に無い話者だけ、
    など）。入退店と気配の音は `short_scene_se()` が置くので、モデルの se からは
    door / bell / chair / footsteps / ambience を落とす（重ねて鳴らさない）。
    """
    if not isinstance(raw, dict):
        return None
    rows = raw.get("lines")
    if not isinstance(rows, list):
        return None
    lines: list[dict] = []
    pauses = 0
    for item in rows:
        if not isinstance(item, dict):
            continue
        speaker_id = str(item.get("speaker_id") or "")
        text = item.get("text")
        if speaker_id not in cast_ids or not isinstance(text, str):
            continue
        cleaned = re.sub(r"\s+", " ", strip_scene_annotations(text)).strip()[:MAX_TEXT_LEN]
        if not cleaned:
            continue
        if is_pause_text(cleaned):
            # 「……」だけの行は TTS せず無音になる。小話では 3 行まで。
            pauses += 1
            if pauses > 3:
                continue
        lines.append(
            {
                "t": round(max(0.0, to_float(item.get("t"), 0.0)), 2),
                "speaker_id": speaker_id,
                "text": cleaned,
            }
        )
    if len(lines) < SHORT_FILL_MIN_LINES:
        return None
    blocked = set(AMBIENCE_SFX) | {
        "door_open",
        "door_close",
        "door_bell",
        "exit_sequence",
        "chair_pull",
        "footsteps",
    }
    effects: list[dict] = []
    for item in raw.get("se") or []:
        if not isinstance(item, dict):
            continue
        sound = str(item.get("sound") or "").strip()
        if not sound or sound in blocked:
            continue
        if sound_keys and sound not in sound_keys:
            continue
        entry: dict = {"t": round(max(0.0, to_float(item.get("t"), 0.0)), 2), "sound": sound}
        label = item.get("label")
        if isinstance(label, str) and label.strip():
            entry["label"] = label.strip()[:60]
        effects.append(entry)
    lines.sort(key=lambda line: line["t"])
    # 1 人だけで何十行も語る小話は捨てる（実測 2026-12-14 の 07:00 は 1 人が 92 行・
    # 374 秒続き、独白のまま配信された）。話者が 2 人いるのに片方しか喋っていない
    # 小話も同じ（掛け合いになっていない）。`None` を返すと呼び出し側が見送る。
    if len(cast_ids) >= 2 and len({line["speaker_id"] for line in lines}) < 2:
        return None
    longest = 1
    run = 1
    for before, after in zip(lines, lines[1:]):
        run = run + 1 if before["speaker_id"] == after["speaker_id"] else 1
        longest = max(longest, run)
    if longest > SHORT_FILL_RUN_MAX:
        return None
    effects.sort(key=lambda item: item["t"])
    return lines, effects


def build_short_episode_prompt(
    config: dict,
    start: float,
    end: float,
    speakers: list[str],
    previous_tail: str = "",
    next_head: str = "",
) -> str:
    """隙間 1 つを埋める「ショートエピソード」の指示を作る。

    枠全体のプロンプト（人格・文体・禁止語・季節）は `build_prompt` を再利用し、
    そのあとに「この窓だけ・入店から退店まで・行数と文字数」を上書きして足す。
    `t` は窓の先頭からの相対秒で書かせる（絶対秒の計算をさせない）。
    """
    span = max(1.0, float(end) - float(start))
    low = max(SHORT_FILL_MIN_LINES, density_target(span)[0] // 2)
    high = max(low + 4, density_target(span)[1])
    contract = config.get("metaContract") or {}
    skip = {
        "door_open",
        "door_close",
        "door_bell",
        "exit_sequence",
        "chair_pull",
        "footsteps",
        *AMBIENCE_SFX,
    }
    sound_keys = [
        str(key)
        for key in (contract.get("soundKeys") or [])
        if isinstance(key, str) and key and key not in skip
    ]
    block = [
        "【この範囲の担当（隙間のショートエピソード）】",
        f"- いま店内は静かで、台詞が {span:.0f} 秒ほど途切れている。この間に"
        f"**別の席の短い一幕**を 1 つだけ入れる（{start:.0f}〜{end:.0f} 秒 / "
        f"{span / 60:.1f} 分）。",
        "- 前後の会話の続きにしない（話題も人物も切り離す）。ここだけで完結させる。",
        "- 入店 → 短い会話 → 退店 までをこの範囲で終える。",
        f"- 話者は次の {len(speakers)} 人だけ（speaker_id はこの id を使う）: "
        + ", ".join(speakers)
        + "。`lines[].present` は全行この 2 人（人数は変えない）。",
        "- **2 人の掛け合いにする**（1 行ごとに話者を交代し、同じ人が 2 行以上続けて"
        "話さない。1 人の独白・情景の説明だけで尺を埋めない）。",
        "- 動作や情景の説明だけの行（「〜する。」「〜しながら。」）は書かない"
        "（必ず発話にする）。",
        f"- 行数は {low}〜{high} 行。t は**この範囲の先頭からの相対秒**（0〜{span:.0f}）で書く。",
        f"- 1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字（発話 2〜5 秒）。",
        "- 1 行は 1〜2 文まで。1 文目で直前の行に応答し、"
        "2 文目は 1 文目の補足・共感・展開にとどめる（3 文以上にしない）。",
        f"間隔は {_fmt_sec(PROMPT_INTERVAL_MIN_SEC)}〜{_fmt_sec(PROMPT_INTERVAL_MAX_SEC)} 秒前後"
        f"（{_fmt_sec(PROMPT_INTERVAL_HARD_MAX_SEC)} 秒を超えない）。",
        f"- 最初の行は {min(6.0, span * 0.05):.0f} 秒あたり、最後の行は "
        f"{max(10.0, span * 0.10):.0f} 秒あたりまでに置く（末尾は退店の音に空ける）。",
        "- 入退店の効果音と店内の気配はこちらで置くので、**se には入れない**"
        "（ドア・ベル・椅子・足音・食器の気配は不要）。se は必要な音だけ 0〜2 個。",
        "- 締めの挨拶で終わらせない（「お疲れ様でした」「またね」「おやすみ」を最後の行にしない）。"
        "退店の一言（「ごちそうさま」「じゃあ、また」）で終える。",
        "- 「……」だけの行は書かない（間は `t` の間隔と効果音で作る。話題を切り替える行は行頭に「……」を付けてよい）。同じ台詞を言い直して尺を埋めない。",
        "- 出力は "
        '{"lines":[{"t":0,"speaker_id":"...","text":"..."}],"se":[...]} だけ。'
        "sceneNote / cast / attributes は返さない（説明文・コードフェンスも付けない）。",
    ]
    if previous_tail:
        block.append(f"- 直前の会話の最後（同じ人物・同じ話題にしない）: {previous_tail}")
    if next_head:
        block.append(f"- 直後の会話の最初（ここへ自然につなげる）: {next_head}")
    if sound_keys:
        block.append("- se[].sound はこの中から: " + ", ".join(sound_keys))
    return build_prompt(config, include_timeline=False, duration=span) + "\n\n" + "\n".join(block)


def fill_short_episodes(
    meta: dict,
    config: dict,
    model: str,
    api_key: str,
    duration: float | None = None,
    max_scenes: int | None = None,
) -> tuple[dict, int]:
    """2 分以上残った無言を、既存キャストの「入店→会話→退店」1 話で埋める。

    `fill_ambience_gaps()` は 20〜120 秒を店内の気配で埋めるが、2 分を超えると
    気配だけでは「店に誰も居ない」ように聞こえる。ここでは `spoken_gaps()` で
    空いている秒を測り、長い順に `SHORT_FILL_MAX_PER_SLOT` 本まで小話を足す:

      - 話者は既存 cast から 2 人（前後の会話の人物を避ける。VOICEVOX 話者は増やさない）
      - 行の位置は窓へ均等に置き直す（モデルの `t` は使わない）
      - 入店はベル 1 音、退店は椅子・足音・ベル（ドアの開閉は使わない）
      - 差し込んだあと、20 秒以上の無言を気配で埋め直す（小話の内部も対象）

    Gemini を 1 話につき最大 1 回呼ぶ（失敗したら諦めて次の隙間へ。枠は止めない）。
    戻り値は `(meta, 差し込んだ本数)`。`meta` は呼び出し元の辞書を書き換えない。
    """
    lines = [dict(line) for line in (meta.get("lines") or []) if isinstance(line, dict)]
    se = [dict(item) for item in (meta.get("se") or []) if isinstance(item, dict)]
    span = float(duration or to_float(meta.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC) or DEFAULT_SCENARIO_SPAN_SEC)
    if not lines or span <= 0 or is_phone_slot(config):
        return meta, 0
    cast_ids = [str(value) for value in (meta.get("cast") or []) if isinstance(value, str)]
    if len(cast_ids) < 2:
        # 1 人枠（独り言）に会話の小話は入れられない（相手の声が cast に無い）
        return meta, 0
    voices = voice_map(config)
    gaps = [
        gap
        for gap in spoken_gaps(lines, span, voices)
        if gap["gap"] >= SHORT_EPISODE_GAP_SEC
        and gap["start"] >= span * 0.02
        and gap["end"] <= span * 0.90
    ]
    limit = SHORT_FILL_MAX_PER_SLOT if max_scenes is None else max(0, int(max_scenes))
    if max_scenes is None:
        # 無料枠の配分: 差し込みの本数を `GEMINI_SHORT_FILL_MAX` で下げられる（既定 3）
        limit = max(0, int(to_float(env("GEMINI_SHORT_FILL_MAX"), SHORT_FILL_MAX_PER_SLOT)))
    if not gaps or not limit:
        return meta, 0
    chosen = sorted(
        sorted(gaps, key=lambda gap: gap["gap"], reverse=True)[:limit],
        key=lambda gap: gap["start"],
    )
    print(
        f"[INFO] 2 分以上の隙間が {len(gaps)} か所。ショートエピソードを "
        f"{len(chosen)} 本差し込みます（Gemini を最大 {len(chosen)} 回）"
    )
    contract = config.get("metaContract") or {}
    sound_keys = {
        str(key) for key in (contract.get("soundKeys") or []) if isinstance(key, str)
    } or None
    has_present = any(
        isinstance(line.get("present"), list) and line.get("present") for line in lines
    )
    added_scenes = 0
    added_lines = 0
    for gap in chosen:
        start = gap["start"] + SHORT_FILL_EDGE_SEC
        end = min(gap["end"] - SHORT_FILL_EDGE_SEC, start + SHORT_FILL_SPAN_MAX_SEC)
        if end - start < SHORT_EPISODE_GAP_SEC * 0.6:
            continue
        if gemini_slot_budget_exhausted():
            print(
                f"[WARN] short t={start:.0f}-{end:.0f} は作りません（この枠の Gemini 呼び出しが"
                f"上限 {gemini_slot_max_calls()} 回に達しました）"
            )
            break
        speakers = pick_short_speakers(lines, cast_ids, start, end)
        if len(speakers) < 2:
            continue
        before = [line for line in lines if to_float(line.get("t"), 0.0) < start][-2:]
        after = [line for line in lines if to_float(line.get("t"), 0.0) > end][:2]
        prompt = build_short_episode_prompt(
            config,
            start,
            end,
            speakers,
            previous_tail=" / ".join(str(line.get("text") or "") for line in before),
            next_head=" / ".join(str(line.get("text") or "") for line in after),
        )
        try:
            raw, _model = call_gemini_any(prompt, model, api_key, retries=2)
        except GenerateError as err:
            if err.code in LLM_ABORT_CODES:
                raise
            print(
                f"[WARN] short t={start:.0f}-{end:.0f} の生成に失敗（{err.code}）。"
                "この隙間は気配だけで埋めます"
            )
            continue
        parsed = parse_short_scene(raw, cast_ids, sound_keys)
        if not parsed:
            print(
                f"[WARN] short t={start:.0f}-{end:.0f} の行数が足りないため見送ります"
                f"（{SHORT_FILL_MIN_LINES} 行未満）"
            )
            continue
        rows, effects = parsed
        placed = spread_short_lines(rows, start, end, voices)
        if len(placed) < SHORT_FILL_MIN_LINES:
            print(f"[WARN] short t={start:.0f}-{end:.0f} が窓に収まらず見送ります")
            continue
        if has_present:
            # `present` を使っている枠だけ、差し込んだ行にも人数を配る
            # （使っていない旧台本へ片方だけ足すと「最初の行に present が無い」になる）
            for item in placed:
                item["present"] = speakers[:MAX_PRESENT]
        # 鳴った直後にセリフが無い音は落とす（小話の中で孤立した効果音を作らない）
        scene_times = [item["t"] for item in placed]
        effects = [
            item
            for item in effects
            if any(
                item["t"] - 1.0 <= at + start <= item["t"] + SHORT_FILL_SE_REACTION_SEC
                for at in scene_times
            )
        ]
        # 窓の中の古い効果音（前の場面の余韻・気配）は入れ替える
        se = [
            item
            for item in se
            if not (start - 0.5 <= to_float(item.get("t"), 0.0) <= end + 0.5)
        ]
        for item in effects:
            entry = {
                "t": round(start + item["t"], 2),
                "sound": item["sound"],
                "label": item.get("label") or "",
            }
            if not entry["label"]:
                entry.pop("label")
            se.append(entry)
        se.extend(short_scene_se(start, end))
        lines.extend(placed)
        lines.sort(key=lambda line: to_float(line.get("t"), 0.0))
        se.sort(key=lambda item: to_float(item.get("t"), 0.0))
        added_scenes += 1
        added_lines += len(placed)
        print(
            f"[INFO]   short t={start:.0f}-{end:.0f} lines={len(placed)} "
            f"speakers={'+'.join(speakers)}"
        )
    if not added_scenes:
        print("[WARN] ショートエピソードを差し込めませんでした（この枠は薄いまま配信します）")
        return meta, 0
    # 差し込んだ小話の内部（行間）も含めて、20 秒以上の無言を気配で埋め直す
    profile = scene_profile_for(config)
    se, ambience_added, short_left = fill_ambience_gaps(
        lines,
        se,
        span,
        voices,
        phone=is_phone_slot(config),
        profile=profile,
    )
    if ambience_added:
        print(f"[INFO] 差し込み後の環境音 ambience={ambience_added}")
    if short_left:
        print(
            f"[WARN] 差し込み後も 2 分以上の隙間が {short_left} か所残ります"
            f"（1 枠 {SHORT_FILL_MAX_PER_SLOT} 本までの上限）"
        )
    # 小話の入退店の音と気配を足したぶん、総数の上限をもう一度見る
    # （`normalize_meta()` で絞ったあとに差し込むため）
    se, sfx_dropped = cap_sfx_count(lines, se, span, profile=profile)
    if sfx_dropped:
        print(
            f"[INFO] 差し込み後の効果音を上限 {sfx_count_cap(span, profile)} 個へ絞りました "
            f"dropped={sfx_dropped} se={len(se)}"
        )
    print(
        f"[INFO] ショートエピソードを差し込みました scenes={added_scenes} "
        f"lines=+{added_lines}（合計 {len(lines)} 行）"
    )
    return {**meta, "lines": lines, "se": se}, added_scenes


def audit_speech(
    lines: list[dict],
    durations: dict[int, float],
    duration: float,
    voices: dict[str, dict] | None = None,
) -> dict:
    """実測した発話長から「速さ・密度・間延び」を測る（Gemini も VOICEVOX も使わない）。

    cps（1 秒あたりの文字数）は speedScale にほぼ比例する。遅いときは台本を作り直すより
    `speedScale` を上げて TTS だけやり直す方が速く、クォータも消費しない。
    """
    span = max(1.0, float(duration or 0.0))
    speech_sec = sum(max(0.0, float(value)) for value in durations.values())
    # 「……」だけの行は合成せず無音として置くため、速さ（cps）は**声が出ている行**だけで測る
    # （無音の行を分母に入れると、間が多い枠が「ゆっくり喋っている」と誤判定される）。
    voiced_sec = sum(
        max(0.0, float(durations.get(index, 0.0)))
        for index, line in enumerate(lines)
        if not is_pause_text(line.get("text"))
    )
    chars = sum(effective_chars(line.get("text")) for line in lines)
    rows = sorted(
        (
            to_float(line.get("t"), 0.0),
            max(0.0, float(durations.get(index, 0.0))),
        )
        for index, line in enumerate(lines)
    )
    longest_gap = 0.0
    previous_end = 0.0
    for start, length in rows:
        longest_gap = max(longest_gap, max(0.0, start - previous_end))
        previous_end = max(previous_end, start + length)
    return {
        "lines": len(rows),
        "chars": chars,
        "speech_sec": speech_sec,
        "voiced_sec": voiced_sec,
        "cps": (chars / voiced_sec) if voiced_sec > 0.5 else 0.0,
        "coverage": speech_sec / span,
        "longest_gap": longest_gap,
        "tail_silence": max(0.0, span - previous_end) if rows else span,
        "speed_scale": {
            speaker_id: to_float(voice.get("speedScale"), 1.0) or 1.0
            for speaker_id, voice in (voices or {}).items()
        },
    }


def speed_is_slow(audit: dict) -> bool:
    """「やや遅い」判定。行が極端に少ないときは測らない（1 行の長さに引きずられる）。"""
    return (
        int(audit.get("lines") or 0) >= SPEECH_RATE_MIN_SAMPLES
        and 0.0 < float(audit.get("cps") or 0.0) < SPEECH_RATE_MIN_CPS
    )


def bump_voice_speeds(voices: dict[str, dict], factor: float) -> dict[str, dict]:
    """speedScale を持ち上げた voices を返す（SPEED_SCALE_MAX で頭打ち）。

    D1 の speed_scale は書き換えない（毎回 DB の値から同じ倍率で計算する）ので、
    何度生成しても 1 段だけ持ち上がった値に収束する。
    """
    bumped: dict[str, dict] = {}
    for speaker_id, voice in voices.items():
        current = to_float(voice.get("speedScale"), 1.0) or 1.0
        target = min(current * max(1.0, factor), SPEED_SCALE_MAX)
        updated = dict(voice)
        updated["speedScale"] = round(max(current, target), 3)
        bumped[speaker_id] = updated
    return bumped


def log_audit(
    slot: str, audit: dict, retry: bool = False, profile: str = "normal"
) -> None:
    """検査結果を 1 行で出す（セリフ本文は出さない）。"""
    print(
        f"[INFO] slot={slot} stage=audit speech={audit['speech_sec']:.0f}s"
        f" coverage={audit['coverage'] * 100:.1f}% cps={audit['cps']:.2f}"
        f" longest_gap={audit['longest_gap']:.0f}s"
        + (" retry=1" if retry else "")
    )
    if audit["coverage"] < coverage_min(profile):
        print(
            f"[WARN] slot={slot} stage=audit coverage={audit['coverage'] * 100:.1f}%"
            f" < {coverage_min(profile) * 100:.0f}%（発話が少なすぎます）"
        )
    if audit["longest_gap"] > LONG_GAP_WARN_SEC:
        print(
            f"[WARN] slot={slot} stage=audit longest_gap={audit['longest_gap']:.0f}s"
            f" > {LONG_GAP_WARN_SEC:.0f}s（間延び）"
        )
    if audit["tail_silence"] > TAIL_SILENCE_WARN_SEC:
        print(
            f"[WARN] slot={slot} stage=audit tail_silence={audit['tail_silence']:.0f}s"
            f" > {TAIL_SILENCE_WARN_SEC:.0f}s（枠の終わりが長く無音）"
        )


def coverage_hint(
    audit: dict, min_lines: int, duration: float, profile: str = "normal"
) -> str:
    """TTS 後の実測値から台本の作り直しを指示する（--retake-on-audio 用）。"""
    return (
        "\n\n【再指示（合成した音声が薄すぎた）】\n"
        f"- 前回は {audit['lines']} 行・発話 {audit['speech_sec']:.0f} 秒で、"
        f"{duration:.0f} 秒の枠に対して会話が少なすぎました"
        f"（目安 {coverage_min(profile) * 100:.0f}% に対して "
        f"{audit['coverage'] * 100:.1f}%）。\n"
        f"- {min_lines} 行以上に増やし、無音の間隔が {int(LONG_GAP_WARN_SEC)} 秒を超えないようにする。\n"
        "- 相槌・独り言・情景のつぶやきも 1 行として数え、t は枠全体へ均等に置く。"
    )


def clean_dialogue_lines(lines: list[dict], duration: float) -> list[dict]:
    """括弧書きの演出・読み・笑いを落とし、「……」だけの行も落とす。

    LLM は `（ドアが開く）` のような演出や `積読（つんどく）` の読みを
    セリフ欄へ書き、TTS がそのまま読むことがある。字幕にも出したくないため、
    正規化の時点で両方から落とす（`synth_line` でも二重に落とす）。
    **「……」だけの行は 2026-12-12 の v5 で廃止**した（間は `t` の間隔と効果音で
    作る）。プロンプトで禁じても数行は混ざるので（実測 255 行中 2 行）、機械側で
    落とす。行を消した分の間は `lay_out_timeline()` が配り直す。
    """
    cleaned: list[dict] = []
    for line in sorted(lines, key=lambda item: to_float(item.get("t"), 0.0)):
        text = strip_scene_annotations(line.get("text"))
        if not text:
            continue
        if is_pause_text(text):
            continue
        item = dict(line)
        item["text"] = text
        cleaned.append(item)
    return cleaned


def repair_sfx_fit(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], int, int]:
    """動作に合わない効果音を直す（差し替え／無音）。

    `SFX_FIT_RULES`（scenario_quality.py）と `se[].label`（無ければ前後のセリフ）を
    突き合わせ、合う音があれば差し替え、無ければ**その効果音を落とす**（無音）。
    実測 2026-12-06〜07 は「ノートに書き込む音」も「スマホを操作する音」も
    typing（PC のキーボード）で鳴っていた。代替の音が無い動作に別の音を当てると
    「違う音」と分かるため、鳴らさない方を選ぶ（試聴レビューの提案）。

    戻り値は (se, 差し替えた件数, 無音にした件数)。
    """
    fixed = 0
    dropped = 0
    if not se:
        return se, fixed, dropped
    line_rows = [
        (to_float(line.get("t"), 0.0), str(line.get("text") or "")) for line in lines
    ]
    kept: list[dict] = []
    for item in se:
        sound = str(item.get("sound") or "")
        label = str(item.get("label") or "")
        t = to_float(item.get("t"), 0.0)
        # 場面転換専用の音（door_bell / exit_sequence）は通常の効果音として
        # 差し替え・削除しない（境界に機械側が置く）。
        if sound in TRANSITION_SFX:
            kept.append(item)
            continue
        near = " ".join(text for line_t, text in line_rows if abs(line_t - t) <= 8.0)
        finding = sfx_fit_finding(sound, label, near)
        if finding is None:
            kept.append(item)
            continue
        expected = tuple(finding["expected"])  # type: ignore[arg-type]
        if finding["verdict"] == "drop" or not expected:
            dropped += 1
            continue
        item["sound"] = expected[0]
        new_label = sfx_fit_label(expected)
        if new_label:
            item["label"] = new_label
        fixed += 1
        kept.append(item)
    return kept, fixed, dropped


def repair_exit_flow(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], list[dict], int]:
    """15 分チャンクの境目で「全員退店 → 同じ組が再入店」になるのを直す。

    実測 2026-12-07T11:00 は t=935 で 4 人が店を出た直後、t=994 から同じ店で
    会話を再開していた（チャンクごとに場面を完結させていた）。聞き手は店内の
    席にいるため、①枠の途中の退店ドア音、②その前後の別れの挨拶、③退店直後の
    外の描写を落とし、会話を続けたまま次の話題へ移す。
    """
    if not se or duration <= 0:
        return lines, se, 0
    mid_start = duration * 0.08
    mid_end = duration * 0.90

    def at(item: object) -> float:
        return to_float(item.get("t") if isinstance(item, dict) else 0.0, 0.0)

    def sound(item: object) -> str:
        return str(item.get("sound") or "") if isinstance(item, dict) else ""

    # ドアの開閉を 6 秒以内で 1 つの出入りとみなす
    doors = sorted(
        [
            item
            for item in se
            if sound(item) in DOOR_EXIT_SFX
            and not is_short_scene_se(item)
            and mid_start <= at(item) < mid_end
        ],
        key=at,
    )
    clusters: list[list[dict]] = []
    for item in doors:
        if clusters and at(item) - at(clusters[-1][-1]) <= 6.0:
            clusters[-1].append(item)
        else:
            clusters.append([item])

    drop_ranges: list[tuple[float, float]] = []

    def present_of(rows: list[dict]) -> set[str]:
        return {str(value) for row in rows for value in (row.get("present") or [])}

    def same_group_after(start_t: float, end_t: float) -> bool:
        """退店の前後で顔ぶれが変わらない＝同じ組が席に戻ってきた。

        別れの挨拶や椅子の音が無い退出は「新しい客の入店」と区別できないため、
        実際に起きた「出て行った組が同じ枠で会話を再開」（チャンク境界の名残）を
        `present` の比較で拾う。
        """
        before = [
            line
            for line in lines
            if start_t - 60.0 <= to_float(line.get("t"), 0.0) <= start_t
        ]
        after = [
            line
            for line in lines
            if end_t + 15.0 <= to_float(line.get("t"), 0.0) <= end_t + 120.0
        ]
        if not before or not after:
            return False
        before_set, after_set = present_of(before), present_of(after)
        if not before_set or not after_set:
            return False
        return after_set <= before_set

    for cluster in clusters:
        start = at(cluster[0]) - 20.0
        end = at(cluster[-1]) + 30.0
        near_lines = [
            (to_float(line.get("t"), 0.0), str(line.get("text") or ""))
            for line in lines
            if start - 10.0 <= to_float(line.get("t"), 0.0) <= end + 10.0
        ]
        farewell = any(
            any(term in text for term in FAREWELL_TERMS) for _t, text in near_lines
        )
        chair_near = any(
            sound(item) == "chair_pull"
            and not is_short_scene_se(item)
            and start <= at(item) <= end
            for item in se
        )
        resumed = same_group_after(at(cluster[0]), at(cluster[-1]))
        if not (farewell or chair_near or resumed):
            # 途中の入店（新しい客）は残す。会話を止めて外へ出た形だけを直す。
            continue
        drop_ranges.append((at(cluster[0]) - 0.5, at(cluster[-1]) + 0.5))

    if not drop_ranges:
        # 終盤の退店後にセリフが続く場合は、退店の音で終える。
        end_doors = sorted(
            [item for item in se if sound(item) in DOOR_EXIT_SFX and at(item) >= mid_end],
            key=at,
        )
        if end_doors:
            last_exit = at(end_doors[-1])
            lines = [
                line for line in lines if to_float(line.get("t"), 0.0) <= last_exit + 2.0
            ]
        return lines, se, 0

    removed = 0
    kept_se: list[dict] = []
    for item in se:
        t = at(item)
        if is_short_scene_se(item):
            kept_se.append(item)
            continue
        in_cluster = any(start <= t <= end for start, end in drop_ranges)
        cluster_near = any(start - 6.0 <= t <= end + 10.0 for start, end in drop_ranges)
        if in_cluster:
            removed += 1
            continue
        if cluster_near and sound(item) in ("chair_pull", "door_bell", "footsteps"):
            removed += 1
            continue
        kept_se.append(item)

    kept_lines: list[dict] = []
    for line in lines:
        t = to_float(line.get("t"), 0.0)
        text = str(line.get("text") or "")
        near_exit = any(start - 25.0 <= t <= end + 35.0 for start, end in drop_ranges)
        if not near_exit:
            kept_lines.append(line)
            continue
        is_farewell = any(term in text for term in FAREWELL_TERMS)
        is_outside = any(term in text for term in OUTSIDE_SCENE_TERMS)
        if is_farewell or is_outside or is_pause_text(text):
            removed += 1
            continue
        kept_lines.append(line)

    kept_lines.sort(key=lambda item: to_float(item.get("t"), 0.0))
    kept_se.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return kept_lines, kept_se, removed


def repair_exit_linger(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], int]:
    """「そろそろ帰ろう」のあと退店せずに会話が続く箇所から、退店の話を落とす。

    実測（2026-12-08 の第 5 回試聴）は「帰りそうな雰囲気になったのに会話に戻る」。
    一度「帰ろう」「お会計」と言っておいて席に戻ると、着地しかけた話が巻き戻って
    聞こえる。`exit_linger_findings()`（validate_meta.py の警告と同じ判定）で
    予告を見つけ、予告の行と**続けて出る退店の話**（`EXIT_LINGER_DROP_MAX` 行まで）を
    落とす。落とすのは退店の話だけで、そのあとの話題には触らない。

    戻り値は (lines, 落とした行数)。
    """
    if not lines or duration <= 0:
        return lines, 0
    findings = exit_linger_findings(lines, se, duration)
    if not findings:
        return lines, 0
    windows = [
        [to_float(item.get("t"), 0.0), 0]  # [開始秒, その窓で落とした行数]
        for item in findings
        if isinstance(item, dict)
    ]
    if not windows:
        return lines, 0

    def is_departure_talk(text: str) -> bool:
        return any(term in text for term in EXIT_ANNOUNCE_TERMS) or any(
            term in text for term in FAREWELL_TERMS
        )

    kept: list[dict] = []
    removed = 0
    for line in lines:
        t = to_float(line.get("t"), 0.0)
        text = str(line.get("text") or "")
        hit = None
        for window in windows:
            if window[0] <= t <= window[0] + EXIT_LINGER_WINDOW_SEC:
                hit = window
                break
        if hit is None or int(hit[1]) >= EXIT_LINGER_DROP_MAX or not is_departure_talk(text):
            kept.append(line)
            continue
        hit[1] = int(hit[1]) + 1
        removed += 1
    return kept, removed


# 枠の**途中**の「別れの挨拶ラリー → 通常会話」を落とす条件。
# 2026-12-13 の 12 枠では 21:30（11:52〜23:17）/ 22:00 / 22:30 / 01:00 / 01:30 が
# 8〜17 行の別れ挨拶を中盤で繰り返し、そのあと「そういえば…」で会話を再開していた
# （＝退店していないのに退店の挨拶をした「偽の退店」）。締めの検査
# （`farewell_cluster_findings` の scope="tail"）では拾えない位置なので、
# ここで機械的に落としてから並べ直す（`lay_out_timeline()` が間を配り直す）。
MID_FAREWELL_MAX_SEC = 600.0  # 1 か所のラリーとして見る最大の長さ（10 分）
MID_FAREWELL_LEAD_SEC = 45.0  # 検出した開始より手前もラリーに含める（言い出しの 1 行目）
MID_FAREWELL_TALK_RUN = 3  # 通常会話が戻ったとみなす、続けて出る行数
MID_FAREWELL_ACK_SEC = 60.0  # 別れの挨拶からこの秒数以内の相槌もラリー側とみなす
MID_FAREWELL_DOOR_GUARD_SEC = 120.0  # ラリーの近くにドア音があれば本物の退店
MID_FAREWELL_MAX_PASSES = 3  # 1 度で取り切れない入れ子のラリーを繰り返し落とす
# 中盤のラリーでも「別れの挨拶」として落とす語。`FAREWELL_TAIL_TERMS`（締め専用）の
# うち、会話のつなぎにも出る「それでは」「それじゃあ」「お先に」は外す。
# 2026-12-13T00:00 の 29 行は「ありがとうございました」「また明日」だけで出来ていて、
# `farewell_term()` では 1 行も拾えず、検査（ブロッカー）だけが鳴っていた。
MID_FAREWELL_EXTRA_TERMS: tuple[str, ...] = (
    "ありがとうございました",
    "失礼いたします",
    "また明日",
    "またどこかで",
)
# 1 行だけでも「偽の別れ」と確定できる語。`FAREWELL_TERMS` の「お疲れ様」
# 「失礼します」は日常の挨拶でも出るため、単発判定には使わない。ここは
# 締めの言い回しだけに絞る（実測 894 秒の「ではこれで」は 1 行で、
# `farewell_resume_findings()` の 2 行クラスタにも掛からなかった）。
MID_FAREWELL_SOLO_TERMS: tuple[str, ...] = (
    "ではこれで",
    "では、これで",
    "お会いしましょう",
    "また会いましょう",
    "またここで",
    "お待ちしています",
    "お気をつけて",
    "お元気で",
    "ごきげんよう",
    "またの機会",
    "良いお年を",
    "良い年末",
    "良い年の瀬",
    "では、また",
    "ではまた",
    "じゃあ、また",
    "じゃあね",
    "さようなら",
    "さよなら",
    "お先に失礼",
    "また明日",
    "またどこかで",
)
# 単発の別れを拾う位置（枠の最初の挨拶と、本当の締めは除く）。
MID_FAREWELL_SOLO_RATIO = (0.08, 0.90)
# 挨拶の一言として落とす上限の長さ（「ありがとうございました、助かりました」の
# ような通常会話の行は残す）。
MID_FAREWELL_EXTRA_MAX_LEN = 30
# 別れの挨拶のあとに続く「締めの一言」で、上の語彙に無いもの。行を落とす判断に使う。
# 実測 2026-12-13 の 20261212-214546 は「外の風に気をつけてね。」「温かいのをもう一杯、
# 行こう。」「あなたもね。」「忘れないよ、この店のこと。」のように **語彙に無い語**で
# 40 秒ぶん締めを続け、そのあと「そういえば」で会話へ戻っていた（`farewell_resume_findings`
# は拾っていたが `compress_mid_farewell_rallies` は 2 行しか落とせなかった）。
# 最後の別れの挨拶から `MID_FAREWELL_ACK_SEC` 以内の**短い行・この語を含む行**だけを
# ラリーの続きとみなす（長い通常会話は落とさない）。
MID_FAREWELL_FILLER_TERMS: tuple[str, ...] = (
    "気をつけて",
    "気を付けて",
    "行こう",
    "行きましょう",
    "忘れない",
    "楽しかった",
    "お世話",
    "元気で",
    "あなたも",
    "君も",
    "こちらこそ",
    "ありがとう",
    "ごちそう",
    "失礼",
    "先に",
    "寒いから",
    "暖かく",
    "お互い",
    "本当に",
    "いいお店",
    "いい夜",
    "いい一日",
    "ゆっくり",
    "また",
)
MID_FAREWELL_FILLER_MAX_LEN = 30  # これより長い行は通常会話とみなす
MID_FAREWELL_SHORT_LEN = 10  # これ以下の文字数は「短い相槌」とみなす


def mid_farewell_term(text: object) -> str:
    """中盤のラリーで「別れの挨拶」とみなす語を返す（無ければ空文字）。

    `farewell_term()` に `MID_FAREWELL_EXTRA_TERMS` を足した版。ただし足した語は
    **短い一言の行だけ**に効かせる（通常会話の「ありがとうございました」を
    巻き込まない）。
    """
    body = str(text or "")
    term = farewell_term(body)
    if term:
        return term
    if not body or is_pause_text(body):
        return ""
    if len(normalize_line(body)) > MID_FAREWELL_EXTRA_MAX_LEN:
        return ""
    for extra in MID_FAREWELL_EXTRA_TERMS:
        if extra in body:
            return extra
    return ""


def mid_farewell_solo_term(text: object) -> str:
    """1 行だけの別れでも「偽の別れ」と確定できる語を返す（無ければ空文字）。

    `mid_farewell_term()` は「お疲れ様」「失礼します」のような日常の挨拶も
    拾うため、単発の窓を作る判断には使わない。ここでは `MID_FAREWELL_SOLO_TERMS`
    の締めの言い回しだけを、長い語から順に見る。
    """
    body = str(text or "")
    if not body or is_pause_text(body):
        return ""
    if len(normalize_line(body)) > MID_FAREWELL_EXTRA_MAX_LEN:
        return ""
    for term in sorted(MID_FAREWELL_SOLO_TERMS, key=len, reverse=True):
        if term in body:
            return term
    return ""


def mid_farewell_filler(text: object) -> bool:
    """別れのラリーの「締めの一言」（語彙外の言い回し）か。行を落とす判断にだけ使う。

    短い行（`MID_FAREWELL_SHORT_LEN` 文字以下）と、`MID_FAREWELL_FILLER_TERMS` を
    含む `MID_FAREWELL_FILLER_MAX_LEN` 文字以下の行を True にする。長い通常会話
    （「そういえば、新しい豆が入ったらしいよ。」など）は False のまま。
    """
    body = str(text or "")
    if not body or is_pause_text(body):
        return True
    if mid_farewell_term(body):
        return True
    bare = normalize_line(body)
    if len(bare) <= MID_FAREWELL_SHORT_LEN:
        return True
    if len(bare) > MID_FAREWELL_FILLER_MAX_LEN:
        return False
    return any(word in body for word in MID_FAREWELL_FILLER_TERMS)


def mid_farewell_guarded(at: float, doors: list[float]) -> bool:
    """中盤ラリーの窓がドア音（本物の入れ替わり）に近すぎないか。

    `mid_farewell_drop_rows()` と `script_quality_blockers()` で**同じ範囲**を見る。
    片方だけが守ると「機械では落とせないのに毎回作り直させる」空振りになる
    （実測 2026-12-13T00:00 は圧縮 0 行・ブロッカー 1 件で試行を使い切った）。
    """
    start = max(0.0, to_float(at, 0.0) - MID_FAREWELL_LEAD_SEC)
    return any(
        start - 10.0 <= door <= start + MID_FAREWELL_DOOR_GUARD_SEC for door in doors
    )


def mid_farewell_drop_rows(
    rows: list[dict], se: list[dict], span: float
) -> set[int]:
    """中盤の別れラリーとして落とす行の位置を返す（1 巡ぶん）。"""
    # (start, stop, open_ended) の窓。open_ended の窓だけドア音で除外する。
    windows: list[tuple[float, float, bool]] = []
    for finding in farewell_resume_findings(rows, se, limit=10):
        start = max(0.0, to_float(finding.get("t"), 0.0) - MID_FAREWELL_LEAD_SEC)
        after = to_float(finding.get("after"), 0.0)
        stop = after if after > start else start + MID_FAREWELL_MAX_SEC
        windows.append((start, min(span, stop), False))
    for finding in farewell_cluster_findings(rows, limit=10, duration=span):
        if finding.get("scope") != "mid" or finding.get("level") != "warn":
            continue
        start = max(0.0, to_float(finding.get("t"), 0.0) - MID_FAREWELL_LEAD_SEC)
        windows.append((start, min(span, start + MID_FAREWELL_MAX_SEC), True))
    # 1 行だけの偽の別れ（「ではこれで」「お会いしましょう」）。2 行クラスタに
    # ならないため `farewell_resume_findings()` も `farewell_cluster_findings()`
    # も拾わない。単発の締めの言い回しだけを、前 45 秒〜後 60 秒の窓にする
    # （前は言い出しの相槌、後は「気をつけてね」のような締めの一言を落とす）。
    low, high = MID_FAREWELL_SOLO_RATIO
    for line in rows:
        t = to_float(line.get("t"), 0.0)
        if not (span * low <= t <= span * high):
            continue
        if not mid_farewell_solo_term(line.get("text")):
            continue
        start = max(0.0, t - MID_FAREWELL_LEAD_SEC)
        windows.append((start, min(span, t + MID_FAREWELL_ACK_SEC), True))
    if not windows:
        return set()

    doors = [
        to_float(item.get("t"), 0.0)
        for item in (se or [])
        if isinstance(item, dict) and item.get("sound") in EXIT_DOOR_FAMILY
    ]
    drop: set[int] = set()
    for start, stop, open_ended in windows:
        if stop <= start:
            continue
        # すぐ近くにドア音がある塊＝本物の入退店。落とすと「無言で消えた」になる。
        if open_ended and mid_farewell_guarded(start + MID_FAREWELL_LEAD_SEC, doors):
            continue
        last_farewell = start - MID_FAREWELL_ACK_SEC - 1.0
        talk_run = 0
        # 窓の手前は会話。別れの挨拶が出たら False に戻し、そのあと**会話の行**が
        # 戻ったら True へ。締めの一言（短い相槌・語彙外の言い回し）は False の間だけ
        # 落とす（会話が再開したあとの「へえ、飲んでみたいな。」を落とさない）。
        resumed = True
        for index, line in enumerate(rows):
            t = to_float(line.get("t"), 0.0)
            if t < start:
                continue
            text = str(line.get("text") or "")
            if t > stop:
                # 窓の外は通常会話（`after` は「塊のあとの最初の通常会話」）。
                # ここを広げると、ラリーのあとに戻った会話の短い相槌まで
                # 「締めの一言」として落としてしまう（2026-12-13 の点検で
                # 「へえ、飲んでみたいな。」が消えた）。語彙に無い締めの一言は
                # 窓の**中**（最初の別れから `MID_FAREWELL_ACK_SEC` 以内）で
                # `mid_farewell_filler()` が拾う。
                break
            if text and mid_farewell_term(text):
                last_farewell = t
                talk_run = 0
                resumed = False
                drop.add(index)
                continue
            recent = t - last_farewell <= MID_FAREWELL_ACK_SEC
            if text and is_pause_text(text):
                if recent and not resumed:
                    drop.add(index)
                continue
            if recent and not resumed and mid_farewell_filler(text):
                talk_run = 0
                drop.add(index)
                continue
            talk_run += 1
            resumed = True
            # 窓の手前（クラスタ検出より前）の通常会話では閉じない。1 行でも
            # 別れの挨拶を落としたあとに会話が戻ったら閉じる。
            if (
                open_ended
                and talk_run >= MID_FAREWELL_TALK_RUN
                and last_farewell >= start
            ):
                break
    return drop


def compress_mid_farewell_rallies(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], int]:
    """枠の途中の「別れの挨拶ラリー → 通常会話」を落とす。

    中盤で「お疲れ様 → お気をつけて → 失礼します → またね → おやすみなさい」を
    往復し、そのあと話題に戻る枠は、聞き手には**退店したのに席に戻ってきた**ように
    聞こえる（`farewell_resume_findings()` が同じ形を警告する）。プロンプトでも
    「最後のグループの終わり方が出たら同じ枠内で会話を再開しない」としているが、
    生成は 2026-12-13 も再発したため、リトライに頼らず機械的に落とす。

    対象は次の窓だけ（締めの挨拶は残す）:
      - `farewell_resume_findings()` の「別れ → 会話再開」の窓（`after` まで）
      - `farewell_cluster_findings(scope="mid", level="warn")` の窓（1 人枠も含む）

    窓の中では、別れの挨拶と、別れから `MID_FAREWELL_ACK_SEC` 以内の短い相槌
    （「うん」「はい」「では」）を落とす。会話再開の位置が分かっている窓はそこで
    終わり、分からない窓（挨拶の塊だけ）は通常会話が `MID_FAREWELL_TALK_RUN` 行
    続いた時点で閉じる。近くにドア音がある塊は「本物の入れ替わり」なので触らない
    （`group_swap` の担当。会話再開が確認できている窓には掛けない）。

    1 巡では取り切れないことがある（落とした後で次の塊が「最初の別れ」になり、
    `FAREWELL_RESUME_MERGE_SEC` でまとめられていた塊が分かれる）。最大
    `MID_FAREWELL_MAX_PASSES` 巡まで繰り返す（落とす行が無くなれば止まる）。

    戻り値は (lines, 落とした行数)。行の `t` はここでは詰めない
    （`normalize_meta()` の後段 `lay_out_timeline()` が全体を配り直す）。
    """
    if not lines or duration <= 0:
        return lines, 0
    span = max(1.0, to_float(duration, 0.0))
    kept = sorted(
        (line for line in lines if isinstance(line, dict)),
        key=lambda item: to_float(item.get("t"), 0.0),
    )
    if len(kept) < MID_FAREWELL_TALK_RUN:
        return lines, 0
    removed = 0
    for _ in range(MID_FAREWELL_MAX_PASSES):
        drop = mid_farewell_drop_rows(kept, se, span)
        if not drop:
            break
        kept = [line for index, line in enumerate(kept) if index not in drop]
        removed += len(drop)
    if not removed or not kept:
        return lines, 0
    return kept, removed


FAREWELL_TAIL_SEARCH_SEC = 180.0  # 「最初の別れの挨拶」を探す範囲（枠の最後から）
FAREWELL_TAIL_SPAN_SEC = 45.0  # 最初の挨拶から締め終わりまで（これを超えたら落とす）
FAREWELL_TAIL_ACK_LEN = 8  # これ以下の文字数は「短い相槌」とみなす
FAREWELL_TAIL_ACK_PER_SPEAKER = 1  # 締めの窓で同じ話者の短い相槌はこの数まで
FAREWELL_TAIL_MAX_LINES = 10  # 最初の挨拶から最後の行までに残す行数
FAREWELL_TAIL_FILLER_LEN = 18  # 行数が超過したときに落とす「短い締めの一言」の長さ


def trim_farewell_loop(lines: list[dict], duration: float) -> tuple[list[dict], int]:
    """枠の終わりで同じ別れの挨拶を言い直している行を落とす。

    実測（2026-12-08 の第 5 回試聴）は終盤で同じ挨拶が巡り、締めの挨拶で尺を
    増やしているように聞こえた。締めの窓（`FAREWELL_LOOP_WINDOW_SEC`）の中で、
    **同じ一文の `FAREWELL_LOOP_MAX_SAME` 回目まで**を残し、それ以降を落とす
    （別の挨拶・3 人が 1 回ずつ言う形は残す。`farewell_loop_findings()` と同じ窓）。

    判定は `farewell_tail_term()`（締めの窓専用の語彙）に揃える。ここだけ
    `FAREWELL_GREETINGS` / `FAREWELL_TERMS` の総当たりで見ていたため、
    「お気をつけて」「じゃあね」「また明日」のように**検出はされるのに落とせない**
    挨拶があり、同じ一文の 3 回目以降が残っていた（2026-12-11 の点検）。

    2026-12-13: 同じ一文の言い直しだけでは、**違う締めの一言を並べて尺を稼ぐ型**を
    切れない。実測 20261212-214546 は最初の別れの挨拶（1635.8 秒）から最後の行
    （1746 秒）まで 120.9 秒・30 行で、`farewell_tail_term()` が拾えたのは 9 行だけ
    だった（「うん。」「よし。」の連鎖と「本当に楽しかった」の並べが残る）。
    ここでは次の 3 つも落とす:

      - 最初の挨拶から `FAREWELL_TAIL_SPAN_SEC` を超えた行（締めを間延びさせない）
      - 最初の挨拶のあとの、同じ話者の短い相槌（`FAREWELL_TAIL_ACK_LEN` 以下）の 2 回目以降
      - それでも `FAREWELL_TAIL_MAX_LINES` を超えるときの、短い締めの一言
        （最初の 3 行と最後の 1 行は残す）

    戻り値は (lines, 落とした行数)。
    """
    if not lines or duration <= 0:
        return lines, 0
    span = max(1.0, to_float(duration, 0.0) or DEFAULT_SCENARIO_SPAN_SEC)
    start = span - FAREWELL_LOOP_WINDOW_SEC
    ordered = sorted(lines, key=lambda item: to_float(item.get("t"), 0.0))
    # 最初の別れの挨拶（締めの窓より手前でもよい）。ここから先が「締め」。
    first_farewell: float | None = None
    for line in ordered:
        t = to_float(line.get("t"), 0.0)
        if t < span - FAREWELL_TAIL_SEARCH_SEC:
            continue
        text = str(line.get("text") or "")
        if text and not is_pause_text(text) and farewell_tail_term(text):
            first_farewell = t
            break
    # 最初の挨拶のあとに通常会話が戻っている枠は「締め」ではない（中盤の偽の退店は
    # `compress_mid_farewell_rallies()` の担当）。締めの一言（短い行・挨拶）が
    # 6 割未満なら、ここでは何も落とさない（長い会話を巻き込まない）。
    if first_farewell is not None:
        after = [
            line
            for line in ordered
            if to_float(line.get("t"), 0.0) >= first_farewell
            and str(line.get("text") or "").strip()
            and not is_pause_text(line.get("text"))
        ]
        closing = sum(
            1
            for line in after
            if farewell_tail_term(line.get("text"))
            or len(normalize_line(line.get("text"))) <= FAREWELL_TAIL_FILLER_LEN
        )
        if not after or closing / len(after) < 0.6:
            first_farewell = None
    seen: dict[str, int] = {}
    acks: dict[str, int] = {}
    kept: list[dict] = []
    removed = 0
    for line in lines:
        t = to_float(line.get("t"), 0.0)
        text = str(line.get("text") or "")
        if t < start or not text or is_pause_text(text):
            kept.append(line)
            continue
        if first_farewell is not None and t > first_farewell + FAREWELL_TAIL_SPAN_SEC:
            removed += 1
            continue
        term = farewell_tail_term(text)
        if not term:
            if (
                first_farewell is not None
                and t >= first_farewell
                and len(normalize_line(text)) <= FAREWELL_TAIL_ACK_LEN
            ):
                speaker = str(line.get("speaker_id") or "")
                count = acks.get(speaker, 0) + 1
                acks[speaker] = count
                if count > FAREWELL_TAIL_ACK_PER_SPEAKER:
                    removed += 1
                    continue
            kept.append(line)
            continue
        bare = normalize_line(text)
        count = seen.get(bare, 0) + 1
        seen[bare] = count
        if count > FAREWELL_LOOP_MAX_SAME:
            removed += 1
            continue
        kept.append(line)
    # 45 秒に収めても行数が多い（4 秒間隔で 11 行以上）ときは、間の短い締めの
    # 一言を落とす。最初の 3 行（挨拶の言い出し）と最後の 1 行（最後の一言）は残す。
    if first_farewell is not None:
        tail = [
            index
            for index, line in enumerate(kept)
            if to_float(line.get("t"), 0.0) >= first_farewell
            and str(line.get("text") or "").strip()
            and not is_pause_text(line.get("text"))
        ]
        if len(tail) > FAREWELL_TAIL_MAX_LINES:
            protect = set(tail[:3]) | {tail[-1]}
            drop: set[int] = set()
            for index in reversed(tail):
                if len(tail) - len(drop) <= FAREWELL_TAIL_MAX_LINES:
                    break
                if index in protect:
                    continue
                if len(normalize_line(kept[index].get("text"))) <= FAREWELL_TAIL_FILLER_LEN:
                    drop.add(index)
            if drop:
                kept = [line for index, line in enumerate(kept) if index not in drop]
                removed += len(drop)
    return kept, removed


def _join_same_speaker_text(left: str, right: str) -> str:
    """同じ役が続く 2 行の台詞を 1 行へつなぐ（句読点の重複を作らない）。"""
    left = str(left or "").strip()
    right = str(right or "").strip()
    if not left:
        return right
    if not right:
        return left
    if left[-1] in "。！？!?…‥、，,」』）)":
        return left + right
    return left + "。" + right


# 同じ役の 2 行を 1 行へまとめてよい上限（文字）。これを超えると「長い独白」に
# 聞こえるため、結合せず片方を落とす（実測 2026-12-15 の自動結合は 76 文字の
# 行を作り、会話の破綻を長い台詞へ変えているだけだった）。
SAME_SPEAKER_MERGE_MAX_CHARS = 48


def merge_same_speaker_turns(lines: list[dict]) -> tuple[list[dict], int]:
    """2 人以上の枠で、同じ役の連続を直す（短い続きだけ結合・孤立返答は落とす）。

    LLM は「1 行 15〜30 文字・1〜2 文」を守ろうとして、同じ役の 1 ターンを
    複数行へ分割することがある（実測 2026-12-15T10:30 / 11:00 は 2 連が
    30 回前後あり、プロンプトの「1 行ごとに話者を交代」だけでは止まらなかった）。
    ただし単純に全部結合すると、相手の台詞を飛ばした返事（「そうね」「うん」）まで
    長い独白に埋め込んでしまう（2026-12-15T17:00 の冒頭・16:30 の 30 箇所）。

    そこで次の順で直す（話者の連続を確実に消し、長い台詞を作らない）:
      1. 2 行目が返事の書き出し（`starts_with_reply_opener()`）なら、2 行目を落とす
         （直前に自分が話しているのに、相手の台詞へ返事をしている＝孤立返答）。
      2. 1 行目だけが返事の書き出しなら、1 行目を落として 2 行目を残す
         （応答の前に差し込まれた余計な一言を落とす）。
      3. どちらも返事の書き出しでなく、結合後が
         `SAME_SPEAKER_MERGE_MAX_CHARS` 文字以内なら 1 行へまとめる。
      4. 結合すると長すぎる場合は 2 行目を落とす（長い独白にしない）。
      - 2 行目が退店・別れの一言なら、1 行目を落として 2 行目を残す。

    - 1 人枠（電話・独白）は同じ話者が続くのが成立条件なので対象外。
    - `present` が変わる行（組の入れ替わり）はまとめない。
    - 「……」だけの行は数えない（`same_speaker_run_findings()` と同じ）。
    - 先頭の行の `t` を残す（2 行目を残すときも `t` は先頭の行のもの）。

    戻り値は (lines, 直した行数)。
    """
    if not lines:
        return lines, 0
    ordered = sorted(
        (line for line in lines if isinstance(line, dict)),
        key=lambda item: to_float(item.get("t"), 0.0),
    )
    speakers = {
        str(line.get("speaker_id") or "").strip()
        for line in ordered
        if str(line.get("text") or "").strip()
        and not is_pause_text(line.get("text"))
        and str(line.get("speaker_id") or "").strip()
    }
    if len(speakers) <= 1:
        return lines, 0
    out: list[dict] = []
    merged = 0
    run_index: int | None = None
    run_speaker = ""
    run_present: tuple[str, ...] = ()

    def present_key(line: dict) -> tuple[str, ...]:
        raw = line.get("present")
        if not isinstance(raw, list):
            return ()
        return tuple(str(item) for item in raw if isinstance(item, str) and item)

    for line in ordered:
        text = str(line.get("text") or "").strip()
        speaker = str(line.get("speaker_id") or "").strip()
        if not text or not speaker or is_pause_text(text):
            out.append(line)
            continue
        present = present_key(line)
        if (
            run_index is not None
            and speaker == run_speaker
            and not (present and run_present and present != run_present)
        ):
            target = out[run_index]
            first_text = str(target.get("text") or "").strip()
            first_opener = starts_with_reply_opener(first_text)
            second_opener = starts_with_reply_opener(text)
            item = dict(target)
            if farewell_tail_term(text):
                # 2 行目が退店・別れの一言なら、そちらを残す（最後の一言を消さない）。
                item["text"] = text
                out[run_index] = item
                merged += 1
                if present:
                    run_present = present
                continue
            if second_opener:
                # 直前に自分が話しているのに相手へ返事をしている＝孤立返答。
                merged += 1
                if present:
                    run_present = present
                continue
            if first_opener:
                # 応答の前に差し込まれた余計な一言を落とし、2 行目を残す。
                item["text"] = text
                out[run_index] = item
                merged += 1
                if present:
                    run_present = present
                continue
            joined = _join_same_speaker_text(first_text, text)
            if joined and joined[-1] not in "。！？!?…‥」』）)":
                joined += "。"
            if len(joined) <= SAME_SPEAKER_MERGE_MAX_CHARS:
                item["text"] = joined
                out[run_index] = item
            # 長すぎるときは 2 行目を落とす（1 行目の返事を残す）。
            merged += 1
            if present:
                run_present = present
            continue
        out.append(line)
        run_index = len(out) - 1
        run_speaker = speaker
        run_present = present
    if not merged:
        return lines, 0
    return out, merged


def trim_monologue_runs(
    lines: list[dict],
    max_lines: int = MONOLOGUE_RUN_LINES,
    max_sec: float = MONOLOGUE_RUN_SEC,
) -> tuple[list[dict], int]:
    """同じ話者が 1 人で喋り続ける連続を削る（独白の後始末）。

    `monologue_findings()` は検知だけを行い、直すのは**全体の作り直し**
    （`quality_rebuild_affordable()`）だった。呼び出しの残りが少ない枠は
    「作り直しません」となって独白のまま配信される（実測 2026-12-14 の 07:00 は
    1 人で 92 行・374 秒、03:00 は 61 行・269 秒続いた）。ここでは決定的に削る。

    - 判定は `monologue_findings()` と同じ物差し（`max_lines` 行を超え、
      **かつ** `max_sec` 秒以上続いた連続）。短い早口の応酬は削らない。
    - 削るのは連続の**後ろ**（`max_sec` を超えたところから）。前後の文脈は保つ。
    - 「……。」だけの行は数えない（検知側と同じ）。
    - 話者が 1 人しか居ない枠（電話・独り言）は会話にならないので触らない。

    戻り値は (lines, 落とした行数)。
    """
    if not lines or max_lines <= 0 or max_sec <= 0:
        return lines, 0
    speakers = {
        str(line.get("speaker_id") or "").strip()
        for line in lines
        if isinstance(line, dict) and str(line.get("speaker_id") or "").strip()
    }
    if len(speakers) <= 1:
        return lines, 0
    ordered = sorted(
        (line for line in lines if isinstance(line, dict)),
        key=lambda item: to_float(item.get("t"), 0.0),
    )
    drop: set[int] = set()
    previous = ""
    run = 0
    run_start = 0.0
    for index, line in enumerate(ordered):
        text = str(line.get("text") or "")
        speaker = str(line.get("speaker_id") or "").strip()
        if not text.strip() or not speaker or is_pause_text(text):
            continue
        when = to_float(line.get("t"), 0.0)
        if speaker == previous:
            run += 1
        else:
            previous = speaker
            run = 1
            run_start = when
        if run > max_lines and when - run_start >= max_sec:
            drop.add(index)
    if not drop:
        return lines, 0
    kept = [line for index, line in enumerate(ordered) if index not in drop]
    return kept, len(drop)


def slot_requested_text(config: dict | None) -> str:
    """枠のお題・概要・追記指示を 1 つの文字列にまとめる。"""
    if not isinstance(config, dict):
        return ""
    parts = [str(config.get("theme") or ""), str(config.get("brief") or "")]
    prompt = config.get("config")
    if isinstance(prompt, dict):
        parts.extend(
            str(prompt.get(key) or "") for key in ("theme", "brief", "scriptText")
        )
    return "\n".join(part for part in parts if part)


def trim_near_duplicates(
    lines: list[dict],
    window: float = NEAR_DUPLICATE_WINDOW_SEC,
    ratio: float = NEAR_DUPLICATE_RATIO,
    min_chars: int = NEAR_DUPLICATE_MIN_CHARS,
) -> tuple[list[dict], int]:
    """近い時刻にほぼ同じ台詞が続く行を落とす（後ろを落とす）。

    `near_duplicate_findings()` と同じ物差し（正規化後の文字列が一致、または
    `SequenceMatcher` の類似度が `ratio` 以上・`min_chars` 文字以上）。
    """
    if not lines or window <= 0:
        return lines, 0
    threshold = min(1.0, max(0.0, float(ratio)))
    min_len = max(1, int(min_chars))
    kept: list[dict] = []
    recent: list[tuple[float, str]] = []
    removed = 0
    for line in lines:
        if not isinstance(line, dict):
            kept.append(line)
            continue
        text = str(line.get("text") or "").strip()
        bare = normalize_line(text) if text and not is_pause_text(text) else ""
        when = to_float(line.get("t"), 0.0)
        if len(bare) >= min_len:
            recent = [item for item in recent if when - item[0] <= window]
            duplicate = any(
                bare == prev_bare
                or SequenceMatcher(None, bare, prev_bare, autojunk=False).ratio()
                >= threshold
                for _prev_t, prev_bare in recent
            )
            if duplicate:
                removed += 1
                continue
            recent.append((when, bare))
        kept.append(line)
    return (kept, removed) if removed else (lines, 0)


def trim_off_topic_errands(
    lines: list[dict], requested: str = ""
) -> tuple[list[dict], int]:
    """枠のお題に無い家事・買い物・靴の行を落とす。

    お題（`requested`）に同じ語が含まれるときは、その語の行を残す。
    """
    allowed = str(requested or "")
    kept: list[dict] = []
    removed = 0
    for line in lines:
        text = str(line.get("text") or "") if isinstance(line, dict) else ""
        term = off_topic_errand_term(text)
        if term and term not in allowed:
            removed += 1
            continue
        kept.append(line)
    return (kept, removed) if removed else (lines, 0)


def trim_season_mismatch_lines(
    lines: list[dict], config: dict | None
) -> tuple[list[dict], int]:
    """冬の夜明け前に「春」の語が入った行を落とす。"""
    if not isinstance(config, dict):
        return lines, 0
    season = config.get("season")
    forbidden = forbidden_season_terms(
        season if isinstance(season, dict) else None,
        config.get("slot") or "",
    )
    if not forbidden:
        return lines, 0
    kept: list[dict] = []
    removed = 0
    for line in lines:
        text = str(line.get("text") or "") if isinstance(line, dict) else ""
        if any(term in text for term in forbidden):
            removed += 1
            continue
        kept.append(line)
    return (kept, removed) if removed else (lines, 0)


def trim_time_of_day_mismatch_lines(
    lines: list[dict], config: dict | None
) -> tuple[list[dict], int]:
    """昼〜夕方の枠に「夜中」「深夜」が入った行を落とす。"""
    if not isinstance(config, dict):
        return lines, 0
    slot = config.get("slot") or ""
    kept: list[dict] = []
    removed = 0
    for line in lines:
        if isinstance(line, dict) and time_of_day_mismatch_findings(
            [line], slot, limit=1
        ):
            removed += 1
            continue
        kept.append(line)
    return (kept, removed) if removed else (lines, 0)


def trim_bgm_topic_lines(lines: list[dict]) -> tuple[list[dict], int]:
    """流していない店内 BGM・選曲を話題にした行を落とす。"""
    kept: list[dict] = []
    removed = 0
    for line in lines:
        if isinstance(line, dict) and bgm_topic_findings([line], limit=1):
            removed += 1
            continue
        kept.append(line)
    return (kept, removed) if removed else (lines, 0)


def trim_orphan_reply_lines(lines: list[dict]) -> tuple[list[dict], int]:
    """相手の台詞が無い孤立返答のうち、落としても話者の交代を壊さない行を落とす。

    `merge_same_speaker_turns()` のあとに残った「別の話者だが前提の無い返答」
    （例: 25:36 の「そうなんだよねえ。せっかくの休みなのに…」）を対象にする。
    その行を消すと前後の話者が同じ人になってしまう場合は、連続発言を作らないため
    残す（10:04 の「そのまま…」を消すと女性が 2 行続く等）。
    """
    findings = orphan_reply_findings(lines, limit=max(len(lines), 1))
    if not findings:
        return lines, 0
    drop_times = {round(to_float(item.get("t"), -1.0), 1) for item in findings}
    ordered = sorted(
        (line for line in lines if isinstance(line, dict)),
        key=lambda item: to_float(item.get("t"), 0.0),
    )
    spoken = [
        line
        for line in ordered
        if str(line.get("text") or "").strip()
        and not is_pause_text(line.get("text"))
    ]
    drop: set[int] = set()
    for index, line in enumerate(spoken):
        when = round(to_float(line.get("t"), -1.0), 1)
        if when not in drop_times:
            continue
        prev_speaker = (
            str(spoken[index - 1].get("speaker_id") or "")
            if index > 0
            else ""
        )
        next_speaker = (
            str(spoken[index + 1].get("speaker_id") or "")
            if index + 1 < len(spoken)
            else ""
        )
        if prev_speaker and prev_speaker == next_speaker:
            # 消すと前後が同じ話者になる。連続発言を作るほうが害が大きい。
            continue
        drop.add(id(line))
    if not drop:
        return lines, 0
    kept = [
        line
        for line in lines
        if not (isinstance(line, dict) and id(line) in drop)
    ]
    return kept, len(drop)


EXIT_SEQUENCE_SOUNDS: tuple[str, ...] = (
    "chair_pull",
    "footsteps",
    "door_open",
    "door_close",
    EXIT_SEQUENCE_SFX,
)
EXIT_SEQUENCE_LEAD_SEC = 0.8  # 最後の台詞が終わってからシーケンスを鳴らすまで
EXIT_SEQUENCE_BUSY_GAP_SEC = 1.5  # 既存の効果音と重ねない間隔
EXIT_SEQUENCE_END_PAD_SEC = 1.0  # シーケンスのあとに残す最低の余白（秒）
# 最後の台詞のあとに置かれた「終わりの動作音」（`typing` / `page_turn` /
# `cup_put_table` などドア系以外）は、2026-12-17 の【終わり方（場面転換）】で
# 台本が書く終わりの表現。旧実装は台詞のあとの音を全部落としていたため、
# 終わりの動作音が消えて `exit_sequence` だけになっていた。ここでは最大
# `EXIT_ACTION_SE_MAX` 個だけ残し、そのあとに `exit_sequence` を置く。
EXIT_ACTION_SE_MAX = 2
EXIT_ACTION_SE_WINDOW_SEC = 20.0  # 最後の台詞の終わりからこの秒数以内だけ残す
EXIT_ACTION_SE_TAIL_SEC = 2.5  # 残した動作音のあとに取る間（秒）
# 枠の冒頭の入店音（`door_bell`）を置く位置と、既存のベルを尊重する範囲。
ENTRANCE_SEQUENCE_LEAD_SEC = 0.5  # 枠の頭から入店音まで
ENTRANCE_SEQUENCE_GUARD_SEC = 30.0  # 冒頭に既にベルがあるなら足さない
ENTRANCE_SEQUENCE_BUSY_GAP_SEC = 1.0  # 既存の効果音と重ねない間隔
# シナリオ転換専用の効果音の字幕ラベル（通常の店内効果音と区別する）。
TRANSITION_SFX_LABELS: dict[str, str] = {
    "door_bell": "場面転換のベル",
    "exit_sequence": "店のドアが閉まる音",
}


def strip_transition_sfx(se: list[dict]) -> tuple[list[dict], int]:
    """モデルが出力したシナリオ転換専用の効果音（door_bell / exit_sequence）を落とす。

    この 2 つはブロックの境界に機械側が置く専用キーで、通常の店内効果音では
    ない。raw プロンプトでも書かせないが、モデルが混ぜても境界処理で必ず外し、
    境界に置く 1 組（冒頭の door_bell・末尾の exit_sequence）だけにする。
    戻り値は (残した se, 落とした数)。
    """
    items = [item for item in (se or []) if isinstance(item, dict)]
    kept = [
        item
        for item in items
        if str(item.get("sound") or "") not in TRANSITION_SFX
    ]
    return kept, len(items) - len(kept)


def repair_exit_sequence(
    lines: list[dict],
    se: list[dict],
    duration: float,
    voices: dict | None = None,
    fit_end: bool = True,
) -> tuple[list[dict], int]:
    """枠の末尾を「最後の台詞 → 退店シーケンス（`exit_sequence`）」に組み直す。

    完全キュー型への移行（2026-12）で、回の境目は「前の回が退店シーケンスで
    閉めて、次の回が入店音から始まる」流れになった。退店は 1 本の専用音源
    `exit-sequence.m4a`（椅子 → 足音 → ドア開け → ドア閉めの 4 音、約 8 秒）を
    `exit_sequence` として**最後の台詞の直後へ必ず置く**。

    `fit_end=True`（既定）はシーケンスが枠の外へはみ出さない位置までに収める
    （固定尺・デバッグ）。`fit_end=False` は完全キュー型（`raw_block_boundaries()`）
    用で、末尾の余韻（`RAW_END_TAIL_SEC`）が短いぶんシーケンスが尺を少し越える
    ことを許す（raw の `exit_sequence` は公開イベントから落ち、公開の枠の境目は
    次の枠の頭の場面転換に置き換わる。台本ログ・デバッグ再生では鳴る）。

    以前は個別の 4 キー（chair_pull / footsteps / door_open / door_close）を
    2 秒間隔で並べ直していたが、条件を満たさない枠（最後の台詞が終盤 180 秒より
    前・椅子が台詞より前・door_close が無い等）はそのままだった。ここでは
      - 最後の台詞以降にある退店の音（`EXIT_SEQUENCE_SOUNDS`）は一度外す
      - 最後の台詞のあとに台本が置いた終わりの動作音（`typing` / `page_turn` /
        `cup_put_table` など。気配ロールは除く）を最大 `EXIT_ACTION_SE_MAX` 個だけ残す
      - 最後の台詞（と残した動作音）が終わった `EXIT_SEQUENCE_LEAD_SEC` 後に
        `exit_sequence` を 1 件置く
    を行う。最後の台詞より後ろに `door_bell`（別の組の入店）がある枠は、次の組が
    始まっているので触らない。戻り値は (se, 足した数)。
    """
    if not lines or duration <= 0:
        return se, 0
    span = max(1.0, to_float(duration, 0.0))
    spoken = [
        (to_float(line.get("t"), 0.0), line)
        for line in lines
        if isinstance(line, dict) and not is_pause_text(line.get("text"))
    ]
    if not spoken:
        return se, 0
    last_t, last_line = max(spoken, key=lambda row: row[0])
    items = [item for item in (se or []) if isinstance(item, dict)]
    if any(
        str(item.get("sound") or "") == EXIT_DOOR_BELL_SFX
        and to_float(item.get("t"), 0.0) > last_t + 0.05
        for item in items
    ):
        return se, 0
    line_end = last_t + max(0.0, estimate_line_sec(last_line, voices))
    # シーケンス（約 8 秒）が枠の外へはみ出さない位置まで。末尾には余白を残す。
    # `fit_end=False`（完全キュー型）では枠に収める必要が無いので、末尾の余白だけを
    # 残した位置を上限にする（最後の台詞の直後に置く）。
    if fit_end:
        latest = max(1.0, span - EXIT_SEQUENCE_END_PAD_SEC - EXIT_SEQUENCE_DURATION_SEC)
    else:
        latest = max(1.0, span - EXIT_SEQUENCE_END_PAD_SEC)
    # 最後の台詞のあとに置かれた「終わりの動作音」（ドア系・気配ロール以外）を
    # 最大 EXIT_ACTION_SE_MAX 個まで残す（旧実装はここを全部落としていた）。
    tail_actions: list[dict] = []
    for entry in sorted(
        (
            item
            for item in items
            if str(item.get("sound") or "")
            and str(item.get("sound") or "") not in EXIT_SEQUENCE_SOUNDS
            and str(item.get("sound") or "") != EXIT_SEQUENCE_SFX
            and not is_ambience_se(item)
            and line_end < to_float(item.get("t"), 0.0) <= line_end + EXIT_ACTION_SE_WINDOW_SEC
        ),
        key=lambda item: to_float(item.get("t"), 0.0),
    ):
        if len(tail_actions) >= EXIT_ACTION_SE_MAX:
            break
        tail_actions.append(entry)
    tail_action_ids = {id(entry) for entry in tail_actions}
    base: list[dict] = []
    for item in items:
        at = to_float(item.get("t"), 0.0)
        sound = str(item.get("sound") or "")
        if sound == EXIT_SEQUENCE_SFX:
            # 退店シーケンスは機械側が末尾に置く 1 本だけ（途中のものは使わない）
            continue
        if sound in EXIT_SEQUENCE_SOUNDS and at >= last_t - 1.0:
            # 最後の台詞に重なる（直前 1 秒以内）退店の音は、締めのシーケンスへ
            # 組み直すので一度外す（実測 2026-12-15 の椅子は台詞の 0.46 秒前）。
            continue
        if at > line_end:
            # 台詞が終わったあとは、残す終わりの動作音だけを残す
            # （気配・退店の音はシーケンスと重なるので落とす）。
            if id(item) in tail_action_ids:
                base.append(item)
            continue
        base.append(item)
    busy = [to_float(item.get("t"), 0.0) for item in base]
    tail_end = max(
        [line_end]
        + [
            to_float(item.get("t"), 0.0) + EXIT_ACTION_SE_TAIL_SEC
            for item in base
            if id(item) in tail_action_ids
        ]
    )
    at = round(min(max(tail_end + EXIT_SEQUENCE_LEAD_SEC, 0.0), latest), 2)
    while at <= latest and any(
        abs(at - other) < EXIT_SEQUENCE_BUSY_GAP_SEC for other in busy
    ):
        at = round(at + 0.5, 2)
    if at > latest:
        at = latest
    # 残した動作音が `exit_sequence` の位置より後ろへはみ出すなら、その音は残さない
    if tail_action_ids:
        base = [
            item
            for item in base
            if id(item) not in tail_action_ids
            or to_float(item.get("t"), 0.0) + EXIT_ACTION_SE_TAIL_SEC <= at + 0.01
        ]
    rebuilt = sorted(
        base
        + [
            {
                "t": at,
                "sound": EXIT_SEQUENCE_SFX,
                "label": sfx_fit_label((EXIT_SEQUENCE_SFX,)),
            }
        ],
        key=lambda item: to_float(item.get("t"), 0.0),
    )
    return rebuilt, 1


def ensure_entrance_sequence(
    lines: list[dict],
    se: list[dict],
    duration: float,
) -> tuple[list[dict], int]:
    """枠の冒頭に「入店の合図（`door_bell`）」を置く。

    完全キュー型では回の境目が「前の回の退店シーケンス → 次の回の入店」になる。
    生成側の退店シーケンス（`repair_exit_sequence()`）と対になるように、冒頭にも
    入店音を置く。`door_bell` が冒頭 `ENTRANCE_SEQUENCE_GUARD_SEC` 以内に既に
    ある枠は足さない（モデルが置いた入店を重ねない）。置く位置は最初の台詞の
    3 秒前（`lay_out_timeline()` の冒頭余白の内側）。戻り値は (se, 足した数)。
    """
    if not lines or duration <= 0:
        return se, 0
    span = max(1.0, to_float(duration, 0.0))
    items = [item for item in (se or []) if isinstance(item, dict)]
    if any(
        str(item.get("sound") or "") == EXIT_DOOR_BELL_SFX
        and to_float(item.get("t"), 0.0) <= ENTRANCE_SEQUENCE_GUARD_SEC
        for item in items
    ):
        return se, 0
    first_t = min(
        (
            to_float(line.get("t"), 0.0)
            for line in lines
            if isinstance(line, dict) and not is_pause_text(line.get("text"))
        ),
        default=0.0,
    )
    at = round(
        max(ENTRANCE_SEQUENCE_LEAD_SEC, min(first_t - 3.0, span - 3.0)), 2
    )
    busy = [to_float(item.get("t"), 0.0) for item in items]
    while at <= span - 1.0 and any(
        abs(at - other) < ENTRANCE_SEQUENCE_BUSY_GAP_SEC for other in busy
    ):
        at = round(at + 0.5, 2)
    if at > span - 1.0:
        at = round(max(0.0, span - 1.0), 2)
    added = list(items) + [
        {
            "t": at,
            "sound": EXIT_DOOR_BELL_SFX,
            "label": TRANSITION_SFX_LABELS[EXIT_DOOR_BELL_SFX],
        }
    ]
    added.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return added, 1


def prune_stray_door_bells(
    lines: list[dict], se: list[dict]
) -> tuple[list[dict], int]:
    """合図になっていない `door_bell` を落とす（`stray_door_bell_findings()` 準拠）。"""
    items = list(se or [])
    findings = stray_door_bell_findings(
        lines, [item for item in items if isinstance(item, dict)]
    )
    if not findings:
        return items, 0
    drop_ids: set[int] = set()
    for finding in findings:
        target = to_float(finding.get("t"), 0.0)
        for index, item in enumerate(items):
            if index in drop_ids or not isinstance(item, dict):
                continue
            if (
                str(item.get("sound") or "") == EXIT_DOOR_BELL_SFX
                and abs(to_float(item.get("t"), 0.0) - target) < 0.06
            ):
                drop_ids.add(index)
                break
    kept = [item for index, item in enumerate(items) if index not in drop_ids]
    return kept, len(drop_ids)


def reapply_line_repairs(
    meta: dict, duration: float, config: dict | None = None
) -> tuple[dict, int]:
    """追記・小話のあとに、行を落とす整形をやり直す（落とした行数を返す）。

    `normalize_meta()` の整形（中盤の別れラリー・退店の予告・締めの挨拶ループ）は
    **追記より前**に走るため、追記で足した行は検査を通らない。実測 2026-12-13 の
    20261212-214546 は、659.3 秒の「お会計」と 789〜832 秒の別れラリーが
    追記ぶんとして残り、偽の退店として聞こえていた（`compress_mid_farewell_rallies`
    は 2 行しか落とせず、`repair_exit_linger` は追記前の検査で通っていた）。
    ここでは次の 2 つもやり直す（どちらも `normalize_meta()` の時点では無かった行）:

    - 閉めたドアの後ろに残った台詞・効果音（`trim_after_exit_door()`。実測
      2026-12-14 の 05:00 / 03:00 / 03:30 は `door_close` と同じ秒に 1 行残った）
    - 同じ人が何十行も続く独白（`trim_monologue_runs()`）

    行を落とす・まとめる（se の時刻は変えない。並べ直しは `normalize_meta()` 側で済んでいる）。
    """
    if not isinstance(meta, dict) or not duration:
        return meta, 0
    lines = [item for item in (meta.get("lines") or []) if isinstance(item, dict)]
    if len(lines) < 3:
        return meta, 0
    meta_se = meta.get("se")
    se_before = list(meta_se) if isinstance(meta_se, list) else []
    se = [item for item in se_before if isinstance(item, dict)]
    lines, near = trim_near_duplicates(lines)
    lines, errand = trim_off_topic_errands(lines, slot_requested_text(config))
    lines, season = trim_season_mismatch_lines(lines, config)
    lines, time_mismatch = trim_time_of_day_mismatch_lines(lines, config)
    lines, bgm = trim_bgm_topic_lines(lines)
    lines, mid = compress_mid_farewell_rallies(lines, se, duration)
    lines, linger = repair_exit_linger(lines, se, duration)
    lines, loop = trim_farewell_loop(lines, duration)
    lines, se, tail_drop, tail_add = trim_after_exit_door(lines, se, duration)
    lines, mono = trim_monologue_runs(lines)
    lines, same_merged = merge_same_speaker_turns(lines)
    lines, orphan = trim_orphan_reply_lines(lines)
    # 孤立返答を落とした結果、前後が同じ話者になる場合がある。
    # 行を落とす補修のあとにもう一度まとめて、連続発言を残さない。
    lines, same_late = merge_same_speaker_turns(lines)
    same_merged += same_late
    exit_seq = 0
    entrance = 0
    stray = 0
    if config is not None:
        se, entrance = ensure_entrance_sequence(lines, se, duration)
        se, exit_seq = repair_exit_sequence(lines, se, duration)
        se, stray = prune_stray_door_bells(lines, se)
    removed = (
        mid
        + linger
        + loop
        + tail_drop
        + mono
        + same_merged
        + orphan
        + near
        + errand
        + season
        + time_mismatch
        + bgm
    )
    # 行は同じでも se だけ変わった（ドアの後ろの効果音を落とした等）ときも保存する。
    se_changed = 0 if se == se_before else 1
    if (
        not removed
        and not tail_add
        and not entrance
        and not exit_seq
        and not stray
        and not se_changed
    ):
        return meta, 0
    if removed:
        print(
            "[INFO] 整形の内訳"
            f" near_dup={near} off_topic={errand + season + time_mismatch}"
            f" bgm={bgm} mid_farewell={mid} exit_linger={linger}"
            f" farewell_loop={loop} exit_tail={tail_drop}"
            f" monologue={mono} same_speaker={same_merged} orphan={orphan}"
        )
    out = dict(meta)
    out["lines"] = lines
    out["se"] = se
    return out, removed + tail_add + entrance + exit_seq + stray + se_changed


def ensure_exit_door_close(
    lines: list[dict], se: list[dict], duration: float, voices: dict | None = None
) -> tuple[list[dict], int]:
    """締めにドアの閉まる音が無いとき、最後の台詞の後に 1 つ置く。

    実測（2026-12-11 のデバッグ 3 本）は最後のドア音が `door_bell`（入店）のままで、
    `door_close` が一度も鳴らない枠が 2 本あった。ベルだけでは「ドアが閉まっていない」
    ように聞こえるため、別れの挨拶のあとに閉まる音を足して締める
    （判定は `exit_door_findings()` と同じ。置く位置は最後の台詞を**言い終わった**
    1 秒後。台詞の途中でドアが閉まると「閉めたのに喋っている」ように聞こえる）。

    戻り値は (se, 足した数)。
    """
    if not lines or duration <= 0:
        return se, 0
    if not exit_door_findings(lines, se, duration):
        return se, 0
    span = max(1.0, to_float(duration, 0.0))
    spoken = [
        (to_float(line.get("t"), 0.0), line)
        for line in lines
        if isinstance(line, dict) and not is_pause_text(line.get("text"))
    ]
    if not spoken:
        return se, 0
    last_t, last_line = max(spoken, key=lambda row: row[0])
    at = round(min(span - 0.5, last_t + estimate_line_sec(last_line, voices) + 1.0), 2)
    # 既存の効果音と重ねない（同じ秒に鳴ると「音が固まった」と聞こえる）。
    # 埋まっているときは 2 秒ずつ後ろへずらす（枠末の 1 秒手前まで）。
    # ここで「近くにドア系があるから足さない」と判断すると、締めが `door_bell`
    # （入店のベル）のまま終わる枠が直らない（実測 2026-12-11 の 3 本目）。
    busy = [
        to_float(item.get("t"), 0.0) for item in (se or []) if isinstance(item, dict)
    ]
    limit = max(1.0, span - 1.0)
    while at <= limit and any(abs(at - other) < 1.5 for other in busy):
        at = round(at + 2.0, 2)
    if at > limit:
        return se, 0
    added = [item for item in (se or []) if isinstance(item, dict)]
    added.append(
        {
            "t": at,
            "sound": EXIT_DOOR_CLOSE_SFX,
            "label": sfx_fit_label((EXIT_DOOR_CLOSE_SFX,)),
        }
    )
    added.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return added, 1


# 閉めたドアのあとに残った台詞を落とす範囲と行数。これを超えて話が続く枠は、
# 退店の位置そのものが違う（＝最後の台詞のあとへ閉まる音を打ち直す）ので落とさない。
EXIT_TAIL_DROP_SEC = 120.0
EXIT_TAIL_DROP_MAX = 2


def trim_after_exit_door(
    lines: list[dict], se: list[dict], duration: float, voices: dict | None = None
) -> tuple[list[dict], list[dict], int, int]:
    """終盤で閉めたドア（`door_*`）より**後ろ**に残った台詞・効果音を落とす。

    実測（2026-12-11 のデバッグ）は `door_close`（1743.8 秒）の 0.3 秒後に
    「ありがとうございました。」が 1 行残り、そのあとの無言へ環境音が 3 つ
    （1750.9 / 1768.9 / 1786.9）入っていた。閉めた直後に台詞が続くと
    「ドアを閉めたのに喋っている」ように聞こえ、`fill_ambience_gaps()` も
    「最後の台詞のあとの余韻」とみなして気配を足してしまう。

    `exit_door_findings()`（＝`ensure_exit_door_close()` の判定）は「閉まる音が
    あるか」しか見ないため、位置が逆転していても通ってしまう。ここでは
    `lay_out_timeline()` が時刻を確定させた**後**に、終盤（`EXIT_DOOR_TAIL_SEC`）
    の最後の閉まる音より後ろの行と効果音を落とし、締めが閉まる音で終わって
    いなければ `door_close` を足す（置き方は `ensure_exit_door_close()` と同じ）。
    落とすのは閉めた直後の `EXIT_TAIL_DROP_MAX` 行まで。それ以上続く枠は
    「退店の位置が違う」ので行を消さず、閉まる音を最後の台詞のあとへ打ち直す。
    閉めたあとに `door_bell`（入店）が続く枠は別の組の入れ替わりなので触らない。

    戻り値は (lines, se, 落とした台詞の数, 足したドア音の数)。
    """
    if not lines or duration <= 0:
        return lines, se, 0, 0
    span = max(1.0, to_float(duration, 0.0))
    tail_start = span - EXIT_DOOR_TAIL_SEC
    effects = [item for item in (se or []) if isinstance(item, dict)]
    doors = [
        (to_float(item.get("t"), 0.0), str(item.get("sound") or ""))
        for item in effects
        if str(item.get("sound") or "") in EXIT_DOOR_FAMILY
        and not is_short_scene_se(item)
        and to_float(item.get("t"), 0.0) >= tail_start
    ]
    if not doors:
        # 終盤にドアの音が無い枠はここでは触らない（退店そのものが別の検査の担当）。
        return lines, se, 0, 0
    closes = [at for at, sound in doors if is_exit_door_close(sound)]
    if not closes:
        # 閉まる音が無い枠（ベルだけ）。`ensure_exit_door_close()` が先に足すはずだが、
        # ここでも行を落とさずに閉まる音だけ足す（ドアの位置＝最後の台詞のあと）。
        closing = max(at for at, _sound in doors)
    elif any(sound == EXIT_DOOR_BELL_SFX and at > max(closes) + 0.05 for at, sound in doors):
        # 閉めたあとにベル（入店）が続く枠は別の組の入れ替わり。後ろの台詞は新しい客の
        # ものなので落とさない（`exit_tail_trailing_findings()` も同じ条件で見送る）。
        return lines, se, 0, 0
    else:
        closing = max(closes)
    # 1) 閉めた直後に残った台詞を落とす（直後〜`EXIT_TAIL_DROP_SEC` まで・
    #    `EXIT_TAIL_DROP_MAX` 行まで）。それを超える行が続く枠は「退店の位置が
    #    違う」ので消さず、下で閉まる音を最後の台詞のあとへ打ち直す。
    #    閉まる音が無い枠（ベルだけ）は、後ろの台詞が入店した客のものなので落とさない。
    trailing = (
        [
            line
            for line in lines
            if isinstance(line, dict)
            and closing - 0.05
            <= to_float(line.get("t"), 0.0)
            <= closing + EXIT_TAIL_DROP_SEC
        ]
        if closes
        else []
    )
    dropped = len(trailing) if len(trailing) <= EXIT_TAIL_DROP_MAX else 0
    kept_lines = lines
    if dropped:
        kept_lines = [line for line in lines if not any(line is item for item in trailing)]
    # 2) 閉めた後に鳴る効果音（隙間を埋めた気配・余分なドア）を落とす。
    kept_se = [
        item for item in effects if to_float(item.get("t"), 0.0) <= closing + 0.05
    ]
    # 3) 締めが閉まる音で終わっているか（`door_bell` だけで終わる枠・閉まる音が
    #    最終台詞より前にある枠の両方をここで拾う）。
    spoken = [
        (to_float(line.get("t"), 0.0), line)
        for line in kept_lines
        if isinstance(line, dict) and not is_pause_text(line.get("text"))
    ]
    last_end = closing
    if spoken:
        last_t, last_line = max(spoken, key=lambda row: row[0])
        last_end = max(last_end, last_t + estimate_line_sec(last_line, voices))
    # 台詞の途中〜前に鳴っている閉まる音は位置が違う（「閉めたのに喋っている」）。
    # 落としてから、最後の台詞のあとに打ち直す。
    kept_se = [
        item
        for item in kept_se
        if not (
            is_exit_door_close(item.get("sound"))
            and not is_short_scene_se(item)
            and to_float(item.get("t"), 0.0) < last_end - 0.05
        )
    ]
    added = 0
    if not any(
        is_exit_door_close(item.get("sound"))
        and to_float(item.get("t"), 0.0) >= last_end - 0.05
        for item in kept_se
    ):
        limit = max(1.0, span - 1.0)
        at = round(min(limit, last_end + 1.0), 2)
        busy = [to_float(item.get("t"), 0.0) for item in kept_se]
        while at <= limit and any(abs(at - other) < 1.5 for other in busy):
            at = round(at + 2.0, 2)
        if at <= limit:
            kept_se.append(
                {
                    "t": at,
                    "sound": EXIT_DOOR_CLOSE_SFX,
                    "label": sfx_fit_label((EXIT_DOOR_CLOSE_SFX,)),
                }
            )
            kept_se.sort(key=lambda item: to_float(item.get("t"), 0.0))
            added = 1
    # 行は落とさず・閉まる音も足さない枠でも、**ドアのあとに残った効果音**は
    # 落とす（早期 return で `kept_se` を捨てると、`dropped=0, added=0` の枠だけ
    # 元の `se` が返り、`[WARN] exit_tail=line0/se1` が直らない。実測 2026-12-13 の
    # 5 分デバッグは `door_close` 292.0 秒の 0.6 秒後に `chair_pull` が残った）。
    if not dropped and not added and len(kept_se) == len(effects):
        return lines, se, 0, 0
    return kept_lines, kept_se, dropped, added


def align_sfx_cues(
    lines: list[dict], se: list[dict], duration: float
) -> tuple[list[dict], int]:
    """「ベルが鳴った」と言った直後ではなく、話題にした瞬間に鳴らす。

    実測では「ベルの話 → 数秒後にベル」の順になり、会話と音が食い違っていた。
    セリフに効果音の語があれば、同じ音をその行の 0.6 秒前へ寄せる。無ければ
    phone_tap など安全な音だけ新しく置く（BGM は音源が無いので足さない。
    door_bell は場面転換専用なので、通常会話の隙間埋めには足さない）。
    """
    if not lines or duration <= 0:
        return se, 0
    addable = {"phone_vibrate", "phone_tap", "typing", "cup_put", "page_turn"}
    labels = {
        "phone_vibrate": "スマートフォンの振動音",
        "phone_tap": "スマートフォンを操作する音",
        "typing": "キーボードを叩く音",
        "cup_put": "カップを置く音",
        "page_turn": "ページをめくる音",
    }
    changed = 0
    # 追加しすぎると効果音の密度（20〜60 個/時）を超えるため、1 時間あたり 6 個まで
    add_budget = max(2, int(round(duration / 3600.0 * 6)))
    added = 0
    for line in sorted(lines, key=lambda item: to_float(item.get("t"), 0.0)):
        if added >= add_budget:
            break
        line_t = to_float(line.get("t"), 0.0)
        text = str(line.get("text") or "")
        for name, terms in SFX_CUE_TERMS.items():
            # 場面転換専用の音は通常会話の位置合わせで動かさない
            if name in TRANSITION_SFX:
                continue
            if not any(term in text for term in terms):
                continue
            # 「話題にしてから少し遅れて鳴る」を拾えるよう、後ろは 20 秒まで見る
            # （実測のズレは数秒〜十数秒。遠すぎる音は別の出来事なので動かさない）
            candidates = [
                item
                for item in se
                if str(item.get("sound") or "") == name
                and -10.0 <= to_float(item.get("t"), 0.0) - line_t <= 20.0
            ]
            target = max(0.0, line_t - 0.6)
            if candidates:
                item = min(
                    candidates,
                    key=lambda entry: abs(to_float(entry.get("t"), 0.0) - line_t),
                )
                if to_float(item.get("t"), 0.0) > line_t + 0.2:
                    item["t"] = round(target, 2)
                    changed += 1
                continue
            if name not in addable:
                continue
            if any(
                str(item.get("sound") or "") == name
                and abs(to_float(item.get("t"), 0.0) - target) < 2.0
                for item in se
            ):
                continue
            se.append({"t": round(target, 2), "sound": name, "label": labels[name]})
            changed += 1
            added += 1
            if added >= add_budget:
                break
    se.sort(key=lambda item: to_float(item.get("t"), 0.0))
    # 同じ音が 1.5 秒以内に重なるのを避ける
    deduped: list[dict] = []
    for item in se:
        duplicate = any(
            str(prev.get("sound") or "") == str(item.get("sound") or "")
            and abs(to_float(prev.get("t"), 0.0) - to_float(item.get("t"), 0.0)) < 1.5
            for prev in deduped
        )
        if not duplicate:
            deduped.append(item)
    return deduped, changed


def apply_present_timeline(lines: list[dict], cast_ids: list[str]) -> list[dict]:
    """`lines[].present` を継承し、人数が変わった行だけ残す。

    LLM に毎行の人数を書かせると冗長になるため、`present` は「変わった行」に
    だけ入れる。ここで直前の値を継承し、API がそのまま配れる形にする。
    一度も `present` が無い旧台本は、従来どおり cast 全員を表示する。
    """
    has_present = any(
        isinstance(line.get("present"), list) and line.get("present") for line in lines
    )
    if not has_present:
        return lines
    current = list(cast_ids[:MAX_PRESENT])
    out: list[dict] = []
    for line in lines:
        raw = line.get("present")
        if isinstance(raw, list):
            present = [
                str(item) for item in raw if isinstance(item, str) and item in cast_ids
            ]
            present = list(dict.fromkeys(present))[:MAX_PRESENT]
            if present:
                current = present
        item = dict(line)
        item["present"] = current
        out.append(item)
    return out


# =========================================================
# 日本語チェック（校正）— AI は使わない
# =========================================================
# Gemini は「会話を書く」ためだけに呼ぶ。生成後のチェックは、直し方が 1 つに
# 決まる型を `autofix_lines()` で決定的に直し、残りは `validate_meta.py` の警告と
# 外部の比較プロジェクト（誤読の指摘）へ渡す。AI 校正の経路は持たない
# （`PROOFREAD_MODE=suspect` / `full` と `PROOFREAD_API_*` は 2026-12 に廃止）。
_PROOFREAD_LEGACY_WARNED = False


def autofix_proofread(
    meta: dict, args: argparse.Namespace | None = None
) -> tuple[dict, int]:
    """AI を使わず、直し方が決まっている誤字・表記の乱れを直す（唯一の校正パス）。

    `autofix_lines()` は `text` だけを書き換える（`t` / `speaker_id` / `present` は
    動かさない＝タイムコード・話者・同時に居る人物は保つ）。同じ入力なら同じ結果に
    なる決定的な処理で、LLM は 1 回も呼ばない。直したあとに残った疑い（意味の
    取り違え・書きかけの語）は件数だけログに出し、本文は変えない。
    """
    mode = proofread_mode(args)
    if mode == "off":
        return meta, 0
    lines = [line for line in (meta.get("lines") or []) if isinstance(line, dict)]
    if not lines:
        return meta, 0
    _rows, stats = autofix_lines(lines, max_len=MAX_TEXT_LEN)
    fixed = sum(int(count) for count in stats.values())
    remaining = len(proofread_slot(lines))
    if fixed:
        print(
            f"[INFO] stage=proofread autofix {autofix_summary(stats)}"
            f" remaining={remaining} mode={mode}"
        )
    if remaining:
        # 直せない型（「コース」＝コースターの書きかけ等）は規則では直せない。
        # 本文はそのまま配信し、`validate_meta.py` の警告（同じ proofread_issues）と、
        # 外部の比較プロジェクトが出す誤読の指摘（reading_issues）で扱う。
        print(
            f"[WARN] stage=proofread remaining={remaining}（規則では直せない疑い）。"
            "AI 校正は行いません（validate の警告と読みの指摘で扱います）"
        )
    return meta, fixed


def proofread_mode(args: argparse.Namespace | None = None) -> str:
    """日本語チェックの強さ（`rules` / `off`）。AI 校正は行わない。

    - `rules`（既定）: `autofix_lines()` で直し方が 1 つに決まる型だけを決定的に直す。
    - `off`: 何もしない（`--no-proofread` と同じ。機械修正も行わない）。

    `PROOFREAD_MODE` 環境変数か `--proofread-mode` で切り替える（CLI が優先）。
    2026-12 に AI 校正（`suspect` / `full`）を廃止したため、その値が残っている
    環境では `rules` として続行し、黙って挙動が変わらないよう警告を 1 回出す。
    """
    if getattr(args, "no_proofread", False):
        return "off"
    value = str(
        getattr(args, "proofread_mode", "") or env("PROOFREAD_MODE", "")
    ).strip().lower()
    if value in {"off", "none", "no", "-", "0", "false"}:
        return "off"
    if value in {"suspect", "ai", "llm", "full", "all", "always"}:
        global _PROOFREAD_LEGACY_WARNED
        if not _PROOFREAD_LEGACY_WARNED:
            _PROOFREAD_LEGACY_WARNED = True
            print(
                f"[WARN] PROOFREAD_MODE={value} は廃止（AI 校正は行いません）。"
                "rules（機械で直せる型だけ直す）で続行します"
            )
        return "rules"
    return "rules"


_SFX_ALIAS_CACHE: dict[str, str] | None = None


def sfx_alias_map() -> dict[str, str]:
    """廃止キー → 現行キーの対応（`audio-engine.js` の SFX_ALIASES。検証側と同じ）。"""
    global _SFX_ALIAS_CACHE
    if _SFX_ALIAS_CACHE is None:
        _SFX_ALIAS_CACHE = load_sfx_aliases()
    return _SFX_ALIAS_CACHE


def normalize_meta(raw: dict, config: dict, duration_sec: float | None = None) -> dict:
    """cast / attributes / lines / se を契約の形へ整える（厳密判定は validate_meta.py）。"""
    cast = [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
    allowed = [str(member["id"]) for member in cast]
    fallback_labels = {str(member["id"]): str(member.get("name") or member["id"]) for member in cast}

    duration = duration_sec if duration_sec and duration_sec > 0 else to_float(
        config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC
    )
    profile = scene_profile_for(config)

    raw_cast = raw.get("cast")
    cast_ids = [item for item in raw_cast if isinstance(item, str)] if isinstance(raw_cast, list) else []
    cast_ids = [cast_id for cast_id in dict.fromkeys(cast_ids) if cast_id in allowed]
    if not cast_ids:
        cast_ids = allowed

    attributes_raw = raw.get("attributes")
    attributes: dict[str, str] = {}
    if isinstance(attributes_raw, dict):
        for speaker_id in cast_ids:
            value = attributes_raw.get(speaker_id)
            if isinstance(value, str) and value.strip():
                attributes[speaker_id] = value.strip()[:40]
    for speaker_id in cast_ids:
        attributes.setdefault(speaker_id, fallback_labels.get(speaker_id, speaker_id))

    lines_raw = raw.get("lines")
    lines: list[dict] = []
    if isinstance(lines_raw, list):
        for item in lines_raw:
            if not isinstance(item, dict):
                continue
            speaker_id = item.get("speaker_id")
            text = item.get("text")
            if speaker_id not in cast_ids or not isinstance(text, str) or not text.strip():
                continue
            t = round(max(0.0, min(to_float(item.get("t"), 0.0), duration)), 2)
            entry = {
                "t": t,
                "speaker_id": speaker_id,
                "text": re.sub(r"\s+", " ", text).strip()[:MAX_TEXT_LEN],
            }
            present = item.get("present")
            if isinstance(present, list):
                present_ids = [
                    str(value)
                    for value in present
                    if isinstance(value, str) and value in cast_ids
                ][:MAX_PRESENT]
                # 空配列は契約違反（validate_meta.py が ERROR）。cast 外の id だけ
                # 書かれていた行は present を付けない（前の行から引き継ぐ）。
                if present_ids:
                    entry["present"] = present_ids
            # 調子・動きの字幕（読み上げない）。TTS は `text` しか読まない。
            cue = item.get("cue")
            if isinstance(cue, str):
                cue_text = re.sub(r"\s+", " ", cue).strip()[:MAX_CUE_LEN]
                if cue_text:
                    entry["cue"] = cue_text
            lines.append(entry)
    lines.sort(key=lambda line: line["t"])
    # 括弧書きの演出・読みを落とし、「……」の連続を 1 行にまとめる。
    lines = clean_dialogue_lines(lines, duration)
    # 近い時刻の言い直し・枠のお題に無い家事/買い物/靴の話・冬の夜明け前の
    # 「春」の語を落とす（検知は scenario_quality.py と同じ語彙）。
    lines, near_dropped = trim_near_duplicates(lines)
    lines, errand_dropped = trim_off_topic_errands(lines, slot_requested_text(config))
    lines, season_dropped = trim_season_mismatch_lines(lines, config)
    lines, time_mismatch_dropped = trim_time_of_day_mismatch_lines(lines, config)
    lines, bgm_dropped = trim_bgm_topic_lines(lines)

    se_raw = raw.get("se")
    se: list[dict] = []
    # 契約の効果音キー（`metaContract.soundKeys`）に無いキーは検証で ERROR になり、
    # 枠ごと validate_failed で落ちる（実測 2026-12-17T15:00 は sfx:1 で失敗）。
    # 未定義キーは再生側でも無音スキップされる（字幕だけ残る）ので、生成側で落とす。
    # 廃止キー（例: cup_clink）は再生側と同じく現行キーへ読み替える。
    contract = config.get("metaContract") or {}
    sound_keys = {
        str(key)
        for key in (contract.get("soundKeys") or [])
        if isinstance(key, str) and key
    }
    unknown_sounds_dropped = 0
    if isinstance(se_raw, list):
        for item in se_raw:
            if not isinstance(item, dict):
                continue
            sound = item.get("sound")
            if not isinstance(sound, str) or not sound.strip():
                continue
            sound_name = sound.strip()[:40]
            if sound_keys and sound_name not in sound_keys:
                alias = sfx_alias_map().get(sound_name)
                if alias and alias in sound_keys:
                    sound_name = alias
                else:
                    unknown_sounds_dropped += 1
                    continue
            entry = {
                "t": round(max(0.0, min(to_float(item.get("t"), 0.0), duration)), 2),
                "sound": sound_name,
            }
            label = item.get("label")
            if isinstance(label, str) and label.strip():
                entry["label"] = label.strip()[:60]
            se.append(entry)
    se.sort(key=lambda item: item["t"])
    # 字幕に出る説明（`* … *`）から制作側の言葉（「背景音」「環境音」）を落とす。
    labels_fixed = 0
    for item in se:
        if "label" not in item:
            continue
        fixed_label = natural_sfx_label(item.get("sound"), item.get("label"))
        if fixed_label == item["label"]:
            continue
        labels_fixed += 1
        if fixed_label:
            item["label"] = fixed_label
        else:
            item.pop("label", None)
    # 人数（present）を全行へ配ってから退店まわりを見る（顔ぶれの比較に使う）
    lines = apply_present_timeline(lines, cast_ids)
    # 同じ役が続く行を直す（孤立返答は落とし、短い続きだけ 1 行へまとめる）。
    lines, same_merged = merge_same_speaker_turns(lines)
    # 別の話者に残った「前提の無い返答」を落とす（話者の交代を壊さない範囲だけ）。
    lines, orphan_dropped = trim_orphan_reply_lines(lines)
    # 話題・席の組の切り替えに「間」が無いときは、記号の行を差し込まずに
    # `switch_pause_findings()` の警告だけを出す（2026-12-12 に「……」だけの行を
    # 廃止したため。間は `t` の間隔と効果音で作る）。
    se, sfx_fixed, sfx_silent = repair_sfx_fit(lines, se, duration)
    lines, se, repaired_exit = repair_exit_flow(lines, se, duration)
    # 枠の**途中**の「別れの挨拶ラリー → 通常会話」を落とす（偽の退店）。
    # 2026-12-13 の 12 枠で 21:30 / 22:00 / 22:30 / 01:00 / 01:30 が再発した箇所。
    lines, mid_farewell_dropped = compress_mid_farewell_rallies(lines, se, duration)
    # 「帰ろう」と言ったのに退店せず会話が続く予告を落とす
    # （2026-12-08 の第 5 回試聴: 帰りそうな雰囲気になったのに会話に戻る）。
    lines, linger_dropped = repair_exit_linger(lines, se, duration)
    # 枠の終わりで同じ別れの挨拶を言い直している行を落とす（締めの尺稼ぎ）。
    lines, farewell_loop_dropped = trim_farewell_loop(lines, duration)
    se, cue_moves = align_sfx_cues(lines, se, duration)
    # 枠の終盤・末尾の「……。」だけの行を落とす（残り時間を記号で埋めない）
    lines, tail_pauses = trim_tail_pauses(lines, duration)
    # 締めが入店のベル（door_bell）だけで終わっているとき、閉まる音を足して締める
    se, exit_door_added = ensure_exit_door_close(
        lines, se, duration, voice_map(config)
    )
    if (
        sfx_fixed
        or sfx_silent
        or unknown_sounds_dropped
        or repaired_exit
        or mid_farewell_dropped
        or linger_dropped
        or farewell_loop_dropped
        or cue_moves
        or tail_pauses
        or exit_door_added
        or labels_fixed
        or near_dropped
        or errand_dropped
        or season_dropped
        or time_mismatch_dropped
        or bgm_dropped
        or same_merged
        or orphan_dropped
    ):
        print(
            f"[INFO] scenario repair sfx_fit={sfx_fixed} sfx_silent={sfx_silent} "
            f"sfx_unknown={unknown_sounds_dropped} "
            f"exit_flow={repaired_exit} mid_farewell={mid_farewell_dropped} "
            f"exit_linger={linger_dropped} "
            f"farewell_loop={farewell_loop_dropped} sfx_cue={cue_moves} "
            f"tail_pause={tail_pauses} exit_door={exit_door_added} "
            f"sfx_label={labels_fixed} near_dup={near_dropped} "
            f"off_topic={errand_dropped} season_mismatch={season_dropped} "
            f"time_mismatch={time_mismatch_dropped} bgm_topic={bgm_dropped} "
            f"same_speaker_fix={same_merged} orphan_reply={orphan_dropped}"
        )

    lines, se, spread_scale = spread_timeline(lines, se, duration)
    if spread_scale:
        print(
            f"[WARN] 会話が枠の前半に偏っていたため t を枠全体へ再配置しました "
            f"lines={len(lines)} se={len(se)} scale={spread_scale:.2f} "
            f"last_t={lines[-1]['t'] if lines else 0}"
        )

    # 行間の無音が長すぎる（＝喋る→数分黙る山）なら、間を詰めて連続させる。
    lines, se, worst_gap = lay_out_timeline(
        lines, se, duration, voice_map(config), phone=is_phone_slot(config)
    )
    if worst_gap > LONG_GAP_WARN_SEC:
        print(
            f"[INFO] 行間の無音を詰め直しました lines={len(lines)} "
            f"longest_gap={worst_gap:.0f}s（行数が足りないと間は詰めきれません）"
        )
    # 詰めきれずに残った 20 秒以上の無言は、店内の気配（状態を変えない音）で埋める。
    # 2 分以上残った箇所は本来ショートエピソードを入れるので、数えて知らせる。
    se, ambience_added, short_gaps = fill_ambience_gaps(
        lines,
        se,
        duration,
        voice_map(config),
        phone=is_phone_slot(config),
        profile=profile,
    )
    if ambience_added:
        print(
            f"[INFO] 隙間の環境音を置きました ambience={ambience_added} "
            f"（{scene_ambience(profile)['min_gap']:.0f} 秒以上の無言に気配）"
        )
    if short_gaps:
        print(
            f"[WARN] 2 分以上の隙間が {short_gaps} か所あります lines={len(lines)} "
            "（環境音だけでは持たない。ショートエピソードの差し込み対象）"
        )

    # 冒頭の入店音（`door_bell`）を置く（境目の「退店シーケンス → 入店」を対にする）。
    se, entrance_added = ensure_entrance_sequence(lines, se, duration)
    if entrance_added:
        print(f"[INFO] 冒頭の入店音を置きました entrance={entrance_added}")
    # 終盤の退店を「最後の台詞 → 退店シーケンス（exit_sequence）」に組み直す（時刻確定後）。
    se, exit_sequence_added = repair_exit_sequence(
        lines, se, duration, voice_map(config)
    )
    # 閉めたドアのあとに残った台詞・効果音を落とす（時刻が確定した後＝ここが最後）。
    # `exit_door_findings()` は「閉まる音があるか」しか見ないため、位置が逆転した
    # 枠はここで直す。行の時刻は動かさない（並べ直すと全体がずれる）。
    lines, se, tail_dropped, tail_door = trim_after_exit_door(
        lines, se, duration, voice_map(config)
    )
    if tail_dropped or tail_door:
        print(
            f"[INFO] 退店のドアより後ろを整えました dropped={tail_dropped} "
            f"door_close={tail_door}"
        )
    # `merge_same_speaker_turns()` より後にある補修（孤立返答・別れラリー・
    # 締めの挨拶ループ・退店ドアの後ろ）が行を落とした結果、同じ役が隣り合う
    # ことがある。公開前にここで必ずまとめ直す（同じ役の連続を残さない）。
    lines, same_late = merge_same_speaker_turns(lines)
    if same_late:
        print(f"[INFO] 補修のあとに同じ役の連続をまとめました same_speaker_fix={same_late}")

    # 組（顔ぶれ）が全員入れ替わるのに合図の音が無い＝聞き手には「誰が座って
    # いるか」が分からない。`fill_ambience_gaps()` は「来た／出た」の情報になる音を
    # 置かない方針なので、入れ替わりが確定している箇所だけ入店の音を足す
    # （実測 2026-12-13 の smoke-32 は、範囲の指示で組を名指ししたのにショートが
    # 入店の合図を置かず `group_swap=2`（t=456.9 / 1095.4）が残った）。
    se, swap_cues = ensure_group_swap_cues(lines, se, duration)
    if swap_cues:
        print(
            f"[INFO] 組の入れ替わりに入店の音を足しました group_cue={swap_cues} "
            f"se={len(se)}"
        )
    # 合図になっていない入店ベル（組の入れ替わりでも椅子・足音の近くでもない
    # `door_bell`）を落とす（`ensure_group_swap_cues()` が足した合図は残る）。
    se, stray_bells = prune_stray_door_bells(lines, se)
    if exit_sequence_added or stray_bells:
        print(
            f"[INFO] 退店の合図を整えました exit_sequence={exit_sequence_added} "
            f"stray_bell={stray_bells} se={len(se)}"
        )

    # 効果音の総数を上限へ絞る（`fill_ambience_gaps()` が足した気配から先に落とす）
    se, sfx_dropped = cap_sfx_count(lines, se, duration, profile=profile)
    if sfx_dropped:
        print(
            f"[INFO] 効果音を上限 {sfx_count_cap(duration, profile)} 個へ絞りました "
            f"dropped={sfx_dropped} se={len(se)}"
        )

    scene_note = raw.get("sceneNote")
    scene_note = (
        re.sub(r"\s+", " ", scene_note).strip() if isinstance(scene_note, str) else ""
    )
    # 検証は 80 文字以内を ERROR にする（validate_meta.py の SCENE_NOTE_LIMITS）。
    # 以前は 120 文字で切っていたため、81〜120 文字の sceneNote が validate_failed
    # で枠ごと落ちていた。句点があればそこで切り、無ければ 80 文字で切る。
    if len(scene_note) > SCENE_NOTE_MAX_CHARS:
        clipped = scene_note[:SCENE_NOTE_MAX_CHARS]
        stop = clipped.rfind("。")
        scene_note = clipped[: stop + 1] if stop >= 20 else clipped
    # 範囲ごとに生成した枠は sceneNote が最初の範囲のまま残る（`merge_chunks()`）。
    # cast は全範囲の和集合なので「二人」と書いて 3 人が喋る枠が出る。語だけ直す。
    speakers = spoken_cast_count(lines)
    aligned_note = align_scene_note_cast(scene_note, speakers)
    if aligned_note != scene_note:
        print(f"[INFO] sceneNote の人数を実際に話した {speakers} 人へ合わせました")
        scene_note = aligned_note
    # 舞台が店の外（「自宅の古い家電を…」）だと枠が成立しない。人数と同じく語だけ
    # 直す（作り直すと枠まるごとで、`[WARN] premises=1` のまま配信される）。
    fixed_note, fixed_stage = align_scene_note_premises(scene_note)
    if fixed_stage:
        print(f"[INFO] sceneNote の舞台をカフェへ直しました（{fixed_stage}）")
        scene_note = fixed_note

    meta = {
        "sceneNote": scene_note,
        "durationSec": round(duration, 2),
        "cast": cast_ids,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }
    # 実在の企業・サービス名は最後にも一般名詞へ言い換える（raw は
    # `normalize_meta_raw()` の行ループで先に置き換えている）。
    return sanitize_meta_brands(meta)


# 実験モードのブロック結合前の最小トリム。プロンプト（`prompt_raw.txt`）で禁止して
# いるが、モデルは行頭に「……」を付け、末尾を「……。」「では、また」で締める癖が
# 残る（デバッグ 3 本の実測: 行頭の「……」が 3/1/4 行、末尾が「……そうですね。」
# 「…」）。修復ではなく、ブロックを繋ぐ前の機械的な掃除として最小限だけ落とす。
RAW_LEAD_ELLIPSIS_RE = re.compile(r"^[\s　「『（(【*]*[…‥]+\s*")
RAW_TAIL_CLOSING_RE = re.compile(
    r"(おやすみ|お気をつけて|お元気で|ごきげんよう|良い一日|いい一日|穏やかな一日|"
    r"良い夜を|また来|またね|また会|また同じ|また今度|また明日|またどこかで|"
    r"では、?また|じゃあ、?また|お先に|さようなら|さよなら)"
)
RAW_TAIL_ACK_RE = re.compile(
    r"^(そうですね|そうだね|そうですか|そうなんです|なるほど|確かに|たしかに|"
    r"はい|ええ|うん|そうそう|ですよね|そうでしたね)[。、！!]*$"
)
RAW_TAIL_TRIM_MAX = 8
# 末尾が問いかけ・同意を求める形で終わったとき、その行だけを落とす上限。
# 最後の台詞が質問のままだと、返事が来ないまま台本が切れて聞こえる
# （2026-12-20 の 33 本では 8 本が「〜ですか？」「〜か？」で終わっていた）。
RAW_TAIL_QUESTION_MAX = 2
# 問いかけを落とすのは、これ以上行が残る台本だけ（短いデバッグ台本を空にしない）。
RAW_TAIL_QUESTION_MIN_LINES = 10
# 最後の台詞が「…」「...」で途切れているとき、その行を落とす上限。
# 2026-12-23 のアーカイブ 127 枠では 0 件だった（「2026-12-23T11:37 が
# 『すぐ...』で切れている」という指摘は、書き出し側の入力が途中で切れていた
# もので、台本は 112 行・17:30 まで完結していた）。モデルが言いかけたまま
# 返した場合の保険として、末尾だけを機械的に落とす。
RAW_TAIL_DANGLE_MAX = 2
RAW_TAIL_DANGLE_RE = re.compile(r"(?:…|‥|\.{2,}|．{2,})\s*$")
# ナレーション調の行が何行以上続いたら「会話が尽きて説明に切り替わった」とみなすか。
# 1 行だけなら普通の丁寧な発話（「〜を確認します」）と区別が付かないため、
# 連続する塊だけを落とす。2026-12-20T15:29 は末尾 25 行が該当した。
RAW_NARRATION_RUN_MIN = 3
# 落とした結果、これ未満の行数になる短い台本は触らない（空同然にしない）。
RAW_NARRATION_KEEP_MIN = 10
# raw の保存前ハードゲート（`raw_quality_blockers()`）。raw は `validate_meta.py` も
# `script_quality_blockers()` も回さないので、プロンプトで禁じている型のうち
# **機械で確実に分かるものだけ**を見て、1 枠 1 回だけ作り直す。
# 2026-12-24 の 114 枠（`scenario-2026-12-24T0002-2026-12-24T2346.txt`）で較正:
#   同じ話者 3 行以上 = 2 枠 / ト書き 2 行以上 = 0 枠（1 行は 6 枠）/ 末尾の途切れ = 0 枠
#   → 作り直しになるのは 2/114 枠（約 2%）。Gemini の無料枠への影響はほぼ無い。
# 「そういえば」4 回以上は 7 枠（6%）あり、作り直しには重いので WARN のまま
# （`topic_switch_findings()` / `validate_meta.py`）。
# 1 行のト書きを入れない・同じ話者 2 行を入れないのは、raw の実測で自然な形が
# 混ざるため（`RAW_TAIL_DANGLE_MAX` / `tokugaki_findings()` の較正と同じ理由）。
RAW_GATE_SAME_SPEAKER_LINES = 3
RAW_GATE_TOKUGAKI_LINES = 2


def trim_raw_line_text(text: object) -> str:
    """実験モードの 1 行から、行頭の「……」と余分な空白を落とす（空なら空文字）。"""
    body = re.sub(r"\s+", " ", str(text or "")).strip()
    body = RAW_LEAD_ELLIPSIS_RE.sub("", body).strip()
    if not body or is_pause_text(body):
        return ""
    return body


def trim_raw_tail_lines(lines: list[dict]) -> tuple[list[dict], int]:
    """実験モードの台本の末尾から、締めの一言・記号だけの行・問いかけを最小限だけ落とす。

    落とすのは末尾から連続する行だけで、`RAW_TAIL_TRIM_MAX` 行を上限にする。
    途中の具体的な会話には触らない（ブロックの続きへそのまま繋げるため）。
    一番最後の台詞が問いかけ（`looks_like_question()`）のときは、返事が来ないまま
    台本が切れて聞こえるため、その行を `RAW_TAIL_QUESTION_MAX` 行まで落とす
    （会話の途中の問いかけには触らない。残りが `RAW_TAIL_QUESTION_MIN_LINES` 行以下に
    なる短い台本でも落とさない）。末尾が「…」「...」で途切れた行は
    `RAW_TAIL_DANGLE_MAX` 行まで落とす（言いかけたまま終わっている）。
    戻り値は (lines, 落とした行数)。
    """
    kept = list(lines or [])
    removed = 0
    questions = 0
    dangles = 0
    while kept and removed < RAW_TAIL_TRIM_MAX:
        text = str(kept[-1].get("text") or "").strip()
        if not text or is_pause_text(text):
            kept.pop()
            removed += 1
            continue
        if RAW_TAIL_ACK_RE.match(normalize_line(text)):
            kept.pop()
            removed += 1
            continue
        if farewell_tail_term(text) or RAW_TAIL_CLOSING_RE.search(text):
            kept.pop()
            removed += 1
            continue
        if (
            dangles < RAW_TAIL_DANGLE_MAX
            and len(kept) > RAW_TAIL_QUESTION_MIN_LINES
            and RAW_TAIL_DANGLE_RE.search(text)
        ):
            kept.pop()
            removed += 1
            dangles += 1
            continue
        if (
            questions < RAW_TAIL_QUESTION_MAX
            and len(kept) > RAW_TAIL_QUESTION_MIN_LINES
            and looks_like_question(text)
        ):
            kept.pop()
            removed += 1
            questions += 1
            continue
        break
    return kept, removed


def trim_raw_narration_runs(lines: list[dict]) -> tuple[list[dict], int]:
    """ナレーション調の説明行が `RAW_NARRATION_RUN_MIN` 行以上続く塊を落とす。

    2026-12-20T15:29 の実測では、会話が途切れたあと「〜の音が静かに響いています」
    「〜を眺め直します」「〜を確かめました」のような三人称の動作・情景描写が
    話者を変えながら 25 行続いた。プロンプトで禁止したうえで、モデルがそれでも
    書いた場合の保険として、連続する塊だけを機械的に落とす。

    1 行単位では普通の丁寧な発話も混ざる（`is_narration_style_text()` 参照）ため、
    前後の会話に挟まれた 2 行以下の候補は残す。落とした結果が
    `RAW_NARRATION_KEEP_MIN` 行未満になる短い台本も触らない。
    戻り値は (lines, 落とした行数)。
    """
    items = list(lines or [])
    if len(items) < RAW_NARRATION_RUN_MIN:
        return items, 0
    flags = [is_narration_style_text(item.get("text")) for item in items]
    keep = [True] * len(items)
    removed = 0
    index = 0
    while index < len(items):
        if not flags[index]:
            index += 1
            continue
        end = index
        while end < len(items) and flags[end]:
            end += 1
        if end - index >= RAW_NARRATION_RUN_MIN:
            for position in range(index, end):
                keep[position] = False
            removed += end - index
        index = end
    if not removed:
        return items, 0
    kept = [item for item, flag in zip(items, keep) if flag]
    if len(kept) < RAW_NARRATION_KEEP_MIN:
        return items, 0
    return kept, removed


def trim_raw_narration(raw: dict) -> tuple[dict, int]:
    """raw の `lines` からナレーション調の塊を落とす（`trim_raw_narration_runs()`）。"""
    lines = [item for item in (raw.get("lines") or []) if isinstance(item, dict)]
    kept, removed = trim_raw_narration_runs(lines)
    if not removed:
        return raw, 0
    return {**raw, "lines": kept}, removed


# 台詞に混ざった英単語・他言語の文字を落とす下限（短いデバッグ台本を空にしない）。
RAW_ANOMALY_KEEP_MIN = 10


def trim_raw_anomaly_lines(lines: list[dict]) -> tuple[list[dict], int]:
    """台詞に英単語・日本語以外の文字が混ざった行を落とす（raw の保険）。

    2026-12-23 の実測で「舞っている flakes が」「ざわざواした」が残った。
    プロンプトで禁止したうえで、モデルが出した場合に TTS へ渡さないための掃除。
    落とした結果が `RAW_ANOMALY_KEEP_MIN` 行未満になる短い台本は触らない。
    戻り値は (lines, 落とした行数)。
    """
    items = list(lines or [])
    kept = [
        item
        for item in items
        if not (isinstance(item, dict) and text_anomaly_findings([item], limit=1))
    ]
    removed = len(items) - len(kept)
    if not removed or len(kept) < RAW_ANOMALY_KEEP_MIN:
        return items, 0
    return kept, removed


def sanitize_meta_brands(meta: dict) -> dict:
    """台詞と sceneNote に残った実在ブランド名を一般名詞へ置き換える。

    raw 経路は `normalize_meta_raw()` の行ループで先に置き換える（英単語の混入
    として行ごと落とされる前に行うため）。こちらは非 raw（検証・修復を通る経路）の
    最後の掃除。本文はログに出さず、置き換えた件数と実名だけを出す。
    """
    brands: list[str] = []
    lines_out: list[dict] = []
    for line in meta.get("lines") or []:
        if not isinstance(line, dict):
            continue
        text, names = sanitize_brand_text(str(line.get("text") or ""))
        if names:
            brands.extend(names)
            line = {**line, "text": text}
        lines_out.append(line)
    out = {**meta, "lines": lines_out}
    scene_note = out.get("sceneNote")
    if isinstance(scene_note, str) and scene_note:
        fixed, names = sanitize_brand_text(scene_note)
        if names:
            brands.extend(names)
            if len(fixed) > SCENE_NOTE_MAX_CHARS:
                clipped = fixed[:SCENE_NOTE_MAX_CHARS]
                stop = clipped.rfind("。")
                fixed = clipped[: stop + 1] if stop >= 20 else clipped
            out["sceneNote"] = fixed
    if brands:
        unique = ", ".join(list(dict.fromkeys(brands))[:6])
        print(f"[INFO] 実在ブランド名を言い換え: {len(brands)} 件（{unique}）")
    return out


def raw_quality_blockers(meta: dict) -> list[str]:
    """raw 台本の保存前に見る「作り直す価値のある崩れ」（本文を含めない）。

    `resolve_meta_raw()` の試行ループで **1 枠 1 回だけ**作り直す判断に使う。
    raw は `validate_meta.py` と `script_quality_blockers()` を回さないため、
    プロンプト（`scripts/prompt_raw.txt`）で禁じている型のうち、機械で確実に
    分かるものだけを見る:

      1. 同じ話者が `RAW_GATE_SAME_SPEAKER_LINES` 行以上続く（プロンプトは 2 行まで）
      2. 動作の説明（ト書き）が `RAW_GATE_TOKUGAKI_LINES` 行以上混ざる
      3. 最後の行が「…」「、」で途切れている（`trim_raw_tail_lines()` で落とせなかった残り）

    行数・発話量・繰り返し・「そういえば」の多用は**入れない**（raw の実測で
    正常な台本にも出る・作り直しのコストに見合わない）。本文はログに出さない。
    """
    lines = [line for line in (meta.get("lines") or []) if isinstance(line, dict)]
    if not lines:
        return []
    blockers: list[str] = []
    runs = same_speaker_run_findings(
        lines, min_lines=RAW_GATE_SAME_SPEAKER_LINES, limit=1
    )
    if runs:
        first = runs[0]
        blockers.append(
            f"t={to_float(first['t'], 0.0):.0f} から同じ役が {int(first['lines'])} 行"
            "続けて話している（1 行ごとに話者を交代する。1 人枠は除く）"
        )
    tokugakis = tokugaki_findings(lines, limit=RAW_GATE_TOKUGAKI_LINES)
    if len(tokugakis) >= RAW_GATE_TOKUGAKI_LINES:
        blockers.append(
            f"動作の説明（ト書き）がセリフに {len(tokugakis)} 行混ざっている"
            "（動作は効果音と間隔で伝え、セリフにしない）"
        )
    last_text = str(lines[-1].get("text") or "").strip()
    dangling = bool(RAW_TAIL_DANGLE_RE.search(last_text)) or last_text.endswith(
        ("、", "，")
    )
    if last_text and dangling:
        blockers.append("最後の行が途中で途切れている（言い切って終える）")
    return blockers


def raw_quality_retry_hint(blockers: list[str]) -> str:
    """raw の作り直しでプロンプトに足す再指示（セリフ本文を含まない）。"""
    listed = "".join(f"- {item}\n" for item in blockers)
    return (
        "\n\n【再指示（前回の出力で形の崩れがありました。同じ内容で書き直してください）】\n"
        f"{listed}"
        "- 2 人以上の枠では同じ話者を 2 行続けない（1 行ごとに話者を交代し、"
        "直前の行を受けて自分の言葉で返す。1 人枠は除く）。\n"
        "- 動作の説明（「〜を整える。」「〜へ歩き出す。」など）はセリフにしない。"
        "動作は効果音と `t` の間隔で伝える。\n"
        "- 最後の行は言い切る（「…」や読点で終わらせない）。\n"
    )


def normalize_meta_raw(raw: dict, config: dict, duration_sec: float | None = None) -> dict:
    """実験モード（`SCENARIO_RAW_MODE`）の最小整形。修復・整形・校正はしない。

    残すのは配信に必要な契約の形だけ:
      - cast は config の候補から（候補に無い speaker_id の行は落とす）
      - lines は並び順（`t` 昇順。同時刻は元の順）
      - se は sound が文字列のものだけ（許可キー判定・ラベル整形・個数制限はしない）
      - sceneNote は 80 文字で切るだけ（語の置換・人数合わせはしない）

    ブロック結合の前処理としてだけ、最小のトリムを行う:
      - 「……」だけの行を落とす・行頭の「……」を外す
      - ナレーション調の説明行が 3 行以上続く塊を落とす（`trim_raw_narration_runs()`）
      - 台詞に混ざった英単語・日本語以外の文字の行を落とす（`trim_raw_anomaly_lines()`）
      - 店内 BGM・選曲を話題にした行を落とす（`trim_bgm_topic_lines()`）
      - 語の誤変換（「いいんばあ配」「ホームペジ」など）は置き換える（`fix_wording_text()`）
      - 末尾に残った締めの挨拶・祈り・短い相槌を `RAW_TAIL_TRIM_MAX` 行まで落とす
      （本文の修復・別れラリーの削除・効果音の校正などはしない）

    `normalize_meta()` が行う修復（別れラリー・退店・効果音・校正・環境音の追加など）は
    一切通さない。プロンプトだけで品質を作るためのモード。
    """
    cast = [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
    allowed = [str(member["id"]) for member in cast]
    fallback_labels = {
        str(member["id"]): str(member.get("name") or member["id"]) for member in cast
    }
    duration = duration_sec if duration_sec and duration_sec > 0 else to_float(
        config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC
    )

    raw_cast = raw.get("cast")
    cast_ids = (
        [item for item in raw_cast if isinstance(item, str)] if isinstance(raw_cast, list) else []
    )
    cast_ids = [cast_id for cast_id in dict.fromkeys(cast_ids) if cast_id in allowed]
    if not cast_ids:
        cast_ids = allowed

    attributes_raw = raw.get("attributes")
    attributes: dict[str, str] = {}
    if isinstance(attributes_raw, dict):
        for speaker_id in cast_ids:
            value = attributes_raw.get(speaker_id)
            if isinstance(value, str) and value.strip():
                attributes[speaker_id] = value.strip()[:40]
    for speaker_id in cast_ids:
        attributes.setdefault(speaker_id, fallback_labels.get(speaker_id, speaker_id))

    lines: list[dict] = []
    trimmed = 0
    replaced_brands: list[str] = []
    fixed_wordings: list[str] = []
    fixed_periods = 0
    lines_raw = raw.get("lines")
    if isinstance(lines_raw, list):
        for item in lines_raw:
            if not isinstance(item, dict):
                continue
            speaker_id = item.get("speaker_id")
            text = item.get("text")
            if speaker_id not in cast_ids or not isinstance(text, str):
                continue
            text_clean = trim_raw_line_text(text)
            if not text_clean:
                trimmed += 1
                continue
            # 実在の企業・サービス名は TTS へ渡す前に一般名詞へ言い換える（raw は
            # 検証・修復を通らないため、プロンプトの禁止だけでは残る。英単語の混入
            # として行ごと落とされる前に、ここで直す）。
            text_clean, brand_names = sanitize_brand_text(text_clean)
            replaced_brands.extend(brand_names)
            # 語の誤変換（「いいんばあ配」「ホームペジ」＝ 2026-12-23 の実測）だけは
            # raw でも直す。校正（句読点・助詞・括弧）は回さないが、意味の通らない語は
            # 残さない（TTS が別の言葉として読む）。
            text_clean, wording_fixes = fix_wording_text(text_clean)
            fixed_wordings.extend(wording_fixes)
            # 半角ピリオド（「少なくなりました.」＝ 2026-12-24 の実測）も raw では
            # 校正を回さないため残る。日本語の文に混ざるものだけ「。」へ直す。
            text_clean, period_fixes = fix_ascii_period_text(text_clean)
            fixed_periods += period_fixes
            entry = {
                "t": round(max(0.0, min(to_float(item.get("t"), 0.0), duration)), 2),
                "speaker_id": speaker_id,
                "text": text_clean[:MAX_TEXT_LEN],
            }
            present = item.get("present")
            if isinstance(present, list):
                present_ids = [
                    str(value)
                    for value in present
                    if isinstance(value, str) and value in cast_ids
                ][:MAX_PRESENT]
                if present_ids:
                    entry["present"] = present_ids
            cue = item.get("cue")
            if isinstance(cue, str):
                cue_text = re.sub(r"\s+", " ", cue).strip()[:MAX_CUE_LEN]
                if cue_text:
                    entry["cue"] = cue_text
            lines.append(entry)
    lines.sort(key=lambda line: line["t"])
    lines, narration_trimmed = trim_raw_narration_runs(lines)
    lines, anomaly_trimmed = trim_raw_anomaly_lines(lines)
    lines, bgm_trimmed = trim_bgm_topic_lines(lines)
    lines, tail_trimmed = trim_raw_tail_lines(lines)
    if trimmed or narration_trimmed or anomaly_trimmed or bgm_trimmed or tail_trimmed:
        print(
            f"[INFO] raw 最小トリム: ellipsis={trimmed} narration={narration_trimmed}"
            f" anomaly={anomaly_trimmed} bgm={bgm_trimmed} tail={tail_trimmed}"
        )

    se: list[dict] = []
    # 保存 API（/internal/save-script）は未定義の sound を 400 で拒否するため、
    # 音源の無いキーだけは落とす（品質の検査ではなく保存契約の都合）。
    sound_keys = load_sound_keys()
    se_raw = raw.get("se")
    if isinstance(se_raw, list):
        for item in se_raw:
            if not isinstance(item, dict):
                continue
            sound = item.get("sound")
            if not isinstance(sound, str) or not sound.strip():
                continue
            sound_name = sound.strip()[:40]
            if sound_keys and sound_name not in sound_keys:
                alias = sfx_alias_map().get(sound_name)
                if alias and alias in sound_keys:
                    sound_name = alias
                else:
                    continue
            entry = {
                "t": round(max(0.0, min(to_float(item.get("t"), 0.0), duration)), 2),
                "sound": sound_name,
            }
            label = item.get("label")
            if isinstance(label, str) and label.strip():
                entry["label"] = label.strip()[:60]
            se.append(entry)
    se.sort(key=lambda item: item["t"])

    scene_note = raw.get("sceneNote")
    scene_note = re.sub(r"\s+", " ", scene_note).strip() if isinstance(scene_note, str) else ""
    scene_note, scene_brands = sanitize_brand_text(scene_note)
    replaced_brands.extend(scene_brands)
    if len(scene_note) > SCENE_NOTE_MAX_CHARS:
        clipped = scene_note[:SCENE_NOTE_MAX_CHARS]
        stop = clipped.rfind("。")
        scene_note = clipped[: stop + 1] if stop >= 20 else clipped
    if replaced_brands:
        unique_brands = list(dict.fromkeys(replaced_brands))
        print(
            f"[INFO] raw 実名の言い換え: {len(replaced_brands)} 件"
            f"（{', '.join(unique_brands[:6])}）"
        )
    if fixed_wordings:
        print(
            f"[INFO] raw 語の誤変換を修正: {len(fixed_wordings)} 件"
            f"（{', '.join(list(dict.fromkeys(fixed_wordings))[:6])}）"
        )
    if fixed_periods:
        print(f"[INFO] raw 半角ピリオドを「。」へ: {fixed_periods} 件")

    return {
        "sceneNote": scene_note,
        "durationSec": round(duration, 2),
        "cast": cast_ids,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


def raw_lay_out(
    meta: dict,
    duration: float,
    voices: dict[str, dict] | None = None,
    phone: bool = False,
) -> dict:
    """実験モードの機械的な時刻割り当て（`lay_out_timeline()` だけを通す）。

    発話の推定長から行間を配り直し、効果音を行の並びへ追従させる。内容の修復や
    検査はしない（無音の山を作らないためだけのレイアウト）。
    末尾に残すのは短い余韻（`RAW_END_TAIL_SEC`）だけにする（最後の台詞のあとを
    無音で埋めない）。
    """
    lines = list(meta.get("lines") or [])
    se = list(meta.get("se") or [])
    if not lines or duration <= 0:
        return meta
    laid_lines, laid_se, _worst = lay_out_timeline(
        lines, se, duration, voices, phone, tail_sec=RAW_END_TAIL_SEC
    )
    return {**meta, "lines": laid_lines, "se": laid_se}


def raw_block_boundaries(meta: dict, duration: float) -> dict:
    """実験モードのブロック境界（回の始まりと終わり）に機械側で効果音を置く。

    `door_bell` と `exit_sequence` は**シナリオ転換専用**の効果音で、通常の
    店内効果音とは別扱い。`prompt_raw.txt` では書かせないので、台本の境界が
    耳で分かるように、冒頭に `door_bell`（場面転換のベル）、末尾に
    `exit_sequence`（椅子 → 足音 → ドア開け → ドア閉め）を機械側で置く。
    モデルが会話の途中に書いた `door_bell` / `exit_sequence` はここで落とし、
    境界の 1 組だけを残す。ブロック内部の継ぎ目には置かない（同じ回の中で
    人が入れ替わるように聞こえさせない）。
    退店の場面でも台詞の別れの挨拶は書かせない（末尾は音だけで終える）。
    """
    lines = [item for item in (meta.get("lines") or []) if isinstance(item, dict)]
    se = [item for item in (meta.get("se") or []) if isinstance(item, dict)]
    if not lines or duration <= 0:
        return meta
    se, dropped = strip_transition_sfx(se)
    if dropped:
        print(
            f"[INFO] raw 境界: モデルが書いた場面転換音を除去 dropped={dropped}"
        )
    se, _entrance = ensure_entrance_sequence(lines, se, duration)
    # 末尾の余韻は短い（`RAW_END_TAIL_SEC`）ので、シーケンスは枠に収めずに最後の
    # 台詞の直後へ置く（公開イベントからは落ちる。台本ログ・デバッグ再生用）。
    se, _exit = repair_exit_sequence(lines, se, duration, fit_end=False)
    se.sort(key=lambda item: to_float(item.get("t"), 0.0))
    return {**meta, "se": se}


# =========================================================
# 契約チェック（scripts/validate_meta.py を唯一の判定とする）
# =========================================================


def summarize_validate_errors(messages: list[str]) -> str:
    """validate_meta.py の [ERROR] を、本文を含まない種類別の件数に要約する。"""
    categories: dict[str, int] = {}
    for message in messages:
        if message.startswith("lines["):
            key = "line"
        elif message.startswith("se["):
            key = "sfx"
        elif message.startswith("cast") or message.startswith("attributes"):
            key = "cast"
        elif message.startswith("sceneNote"):
            key = "scene"
        elif message.startswith("NG ワード"):
            key = "ng"
        else:
            key = "other"
        categories[key] = categories.get(key, 0) + 1
    return ",".join(f"{key}:{value}" for key, value in sorted(categories.items()))


def is_meta_dense(
    count: int,
    coverage: float,
    min_lines: int,
    profile: str = "normal",
) -> bool:
    """行数と推定発話量が、無音だらけにならない水準か（下限は時間帯で変わる）。"""
    return count >= min_lines and coverage >= coverage_min(profile)


def is_thin_script(count: object, duration: float, profile: str = "normal") -> bool:
    """行数が目安（`density_target` の下限）の `THIN_SCRIPT_RATIO` 未満か。

    「ほぼ無音の枠」を通知・ログで明示するための判定（配信は止めない）。
    30 分枠なら目安 310 行・しきい値 155 行（2026-12-13 に 4〜8 秒/行へ詰めた
    ため。それ以前の目安 250 行・しきい値 125 行ではない）。2026-12-13 の 21:00
    （27 行）や、中盤の別れラリーを落としたあとの 22:00（110 行）が該当する。
    深夜（quiet）は `SCENE_THIN_FLOOR_RATIO`（0.4）へ下げる（30 分 124 行）。
    件数が読めないときは False（誤検知しない）。
    """
    try:
        lines = int(count)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    span = to_float(duration, 0.0)
    if lines <= 0 or span <= 0:
        return False
    return lines < thin_floor(span, profile)


def is_script_too_dense(count: object, duration: float) -> bool:
    """行数が目安（`density_target` の上限）の `DENSE_SCRIPT_RATIO` 倍を超えたか。

    「詰まりすぎ」は 2 つの意味で損をする:
      - 出力トークン（= 費用の 8 割）を目安の 1.25 倍以上使う
      - 行間が 4 秒を切って、「隣の席の会話」ではなく速舌に聞こえる
    プロンプト側で 5.5〜8.5 秒間隔（30 分枠 200〜240 行。検査の目安は 310〜340 行）を
    指定しているので、超えたら**ログで知らせる**（生成は止めない。行を機械的に削ると話が飛ぶ）。
    件数が読めないときは False。
    """
    try:
        lines = int(count)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    span = to_float(duration, 0.0)
    if lines <= 0 or span <= 0:
        return False
    _floor, ceiling = density_target(span)
    return lines > ceiling * DENSE_SCRIPT_RATIO


def is_better_candidate(
    best: tuple[dict, int, float] | None, count: int, coverage: float
) -> bool:
    """検証を通った meta のうち、行数→発話量の順で厚い方を選ぶ。"""
    return best is None or (count, coverage) > (best[1], best[2])


def scene_note_names_pair(note: str) -> bool:
    """sceneNote が「2 人で話している」前提になっているか。

    出演が 1 人の枠で「二人で…」と書かれていると、モデルは相手役の返事まで
    同じ話者に割り当てる（2026-12-13T02:30 の実測）。`meta["cast"]` と
    `sceneNote` の食い違いだけを見る軽い検査（本文は返さない）。
    """
    text = str(note or "")
    if not text:
        return False
    return any(term in text for term in PAIR_SCENE_TERMS)


def script_quality_blockers(
    meta: dict,
    duration: float,
    profile: str = "normal",
    queue: bool = False,
) -> list[str]:
    """作り直す価値のある「締め・組の運びの崩れ」を集める（セリフ本文は含めない）。

    `resolve_meta()` の試行ループで **1 回だけ**作り直す判断に使う。行数・発話量
    （`is_meta_dense()`）は「無音だらけ」を防ぐ検査だが、こちらは**台本の作り**だけを
    見る（挨拶の寄せ集め・偽の退店・周期ループ・音の無い組の入れ替わり・同じ話題の
    やり直し）。ドアの閉まる音は `ensure_exit_door_close()` が機械的に足すので、
    ここには入れない。

    `queue=True` は完全キュー型（尺は台本から決まる。`queue_layout_duration()`）。
    `queue_gates_relaxed()` が有効なときは、固定枠（30 分）前提の 2 つの検査
    （別れの挨拶の合計の 1 時間換算・「ほぼ無音」の下限）では落とさない
    （2026-12-17 の暫定緩和。`QUEUE_RELAXED_GATES=0` で元に戻る）。
    """
    lines = [line for line in (meta.get("lines") or []) if isinstance(line, dict)]
    se = [item for item in (meta.get("se") or []) if isinstance(item, dict)]
    if not lines or duration <= 0:
        return []
    relaxed = bool(queue) and queue_gates_relaxed()
    blockers: list[str] = []
    # 中盤の別れラリーは `compress_mid_farewell_rallies()` が機械的に落とす。
    # 落としきれない塊も、2026-12-14 の較正で**作り直しの対象からは外した**
    # （公開済み 40 本のうち 14 本が「枠の途中で別れの挨拶が 4〜6 行」で落ちた。
    # 4 行の「お疲れ様でした」は自然会話でも出るうえ、機械で落とせない塊を
    # 作り直させると枠が埋まらない）。`warn_script_quality()` の
    # `[WARN] farewell_cluster` には残るので、見たいときはログで追える。

    clusters = farewell_cluster_findings(lines, limit=5, duration=duration)
    tails = [
        item
        for item in clusters
        if item.get("level") == "warn" and item.get("scope") == "tail"
    ]
    if tails:
        first = tails[0]
        blockers.append(
            f"締めの {FAREWELL_CLUSTER_WINDOW_SEC:.0f} 秒に別れの挨拶が"
            f" {int(first['lines'])} 行（{int(first['terms'])} 種類）並んでいる"
        )
    if farewell_resume_findings(lines, se):
        blockers.append("別れの挨拶のあとに同じ組が会話を再開している")
    # 別れの挨拶の使い回し（同じ語を 5 回以上、または 1 時間換算の上限超え）。
    # 締めの挨拶で行数を稼ぐ型は、cluster（短時間に集中）だけでは薄まる。
    greetings = farewell_greeting_findings(lines, duration, limit=1)
    if greetings:
        first = greetings[0]
        same = int(first["lines"])
        total = int(first.get("total") or same)
        allowed = to_float(first.get("limit"), 0.0)
        if relaxed and same <= FAREWELL_GREETING_MAX_SAME:
            # 暫定緩和（完全キュー型）: 1 時間換算の合計だけで落とさない。
            # 8 分の台本では上限が 1.67 回になり、別々の挨拶を 1 回ずつ（1 人 1 行）
            # 並べただけで quality_blocked になっていた。同じ挨拶の連呼
            # （FAREWELL_GREETING_MAX_SAME を超える）だけは残す。
            pass
        elif total > same:
            # 同じ語の連呼ではなく「短い台本に別々の挨拶を並べた」型。合計で判定した
            # ことを書かないと「「お気をつけて」を 1 回使っている」としか読めない。
            blockers.append(
                f"別れの挨拶が合計 {total} 回（一番多い「{first['term']}」が {same} 回）。"
                f"{max(1.0, duration / 60.0):.0f} 分の台本では {allowed:.1f} 回まで"
                "（締めの挨拶で尺を増やしている）"
            )
        else:
            blockers.append(
                f"別れの挨拶「{first['term']}」を {same} 回使っている"
                "（締めの挨拶で尺を増やしている）"
            )
    # A→B→A の話題ピンポン（2 行前の話題へ戻る並びが 4 回以上）。
    pingpongs = topic_pingpong_findings(lines, limit=1)
    if pingpongs:
        first = pingpongs[0]
        blockers.append(
            f"t={to_float(first['t'], 0.0):.0f} から同じ話題へ戻る"
            f"（A→B→A）並びが {int(first['lines'])} 行続いている"
        )
    # 語彙が一致しない話題の散らばり（1〜2 行おきに別の話題へ飛ぶ）。
    # 実測 2026-12-14 の 06:30 は 20 行続き、既存の検査はすべて素通りした。
    scatters = topic_scatter_findings(lines, run=TOPIC_SCATTER_BLOCK_RUN, limit=1)
    if scatters:
        first = scatters[0]
        blockers.append(
            f"t={to_float(first['t'], 0.0):.0f} から {int(first['lines'])} 行、"
            "隣の行と話題がつながっていない（1〜2 行おきに別の話題へ飛んでいる）"
        )
    if exit_resume_findings(lines, se, duration):
        blockers.append("退店したあとに会話が再開している")
    if exit_linger_findings(lines, se, duration):
        blockers.append("「帰ろう」と言ったのに退店していない")
    if cycle_findings(lines):
        blockers.append("同じ数行の並びが周期で回っている")
    # 同じ一文の繰り返しは `cycle_findings()` が拾えない形（周期が揃わない）もある。
    # 実測 2026-12-12T21:30 は「失礼します」等が 34 回で、周期検出は空だった。
    # 3 回程度は自然なので、6 回以上だけを作り直しの対象にする。
    repeats = repeated_line_findings(lines, limit=1)
    if repeats and int(repeats[0].get("count") or 0) >= QUALITY_RETRY_REPEAT_COUNT:
        blockers.append(f"同じ一文を {int(repeats[0]['count'])} 回繰り返している")
    # 同じ役の行の重複（同じ話者が 2 行以上続く・直前とほぼ同じ言い直し）。
    # 生成直後と追記後に `merge_same_speaker_turns()` がまとめるので、ここで
    # 残っている連続は補修できなかった崩れとして作り直し・公開停止にする。
    # 1 人枠は対象外。
    same_runs = same_speaker_run_findings(
        lines, min_lines=SAME_SPEAKER_RUN_BLOCK_LINES, limit=1
    )
    if same_runs:
        first = same_runs[0]
        blockers.append(
            f"t={to_float(first['t'], 0.0):.0f} から同じ役が {int(first['lines'])} 行"
            "続けて話している（1 行ごとに話者を交代する。1 人枠は除く）"
        )
    same_duplicates = same_speaker_near_duplicate_findings(lines, limit=1)
    if same_duplicates:
        first = same_duplicates[0]
        blockers.append(
            f"t={to_float(first['prev_t'], 0.0):.0f} と t={to_float(first['t'], 0.0):.0f} で"
            "同じ役がほぼ同じ台詞を言い直している（直前の行と同じ内容・言い回しを書かない）"
        )
    # 2 人以上の枠で同じ人が長く喋り続ける＝会話が独白になっている
    # （実測 2026-12-12T23:30 は 1 人で 109 行続き、地の文のような行が並んだ）。
    monologues = monologue_findings(
        lines, max_lines=QUALITY_RETRY_MONOLOGUE_LINES, max_sec=120.0, limit=1
    )
    if monologues:
        blockers.append(
            f"同じ話者が {int(monologues[0]['lines'])} 行続けている（会話が独白になっている）"
        )
    # 動作の説明（ト書き）がセリフとして並ぶ＝誰が話しているのか分からない
    # （実測 2026-12-12T23:30 は「〜皿へと戻す。」「〜と歩き出す。」）。
    # 1 行は言い直しで直るので、2 行以上を作り直しの対象にする。
    tokugakis = tokugaki_findings(lines, limit=2)
    if len(tokugakis) >= 2:
        blockers.append(f"動作の説明（ト書き）がセリフに {len(tokugakis)} 行混ざっている")
    # 1 人枠なのに sceneNote が「二人」の会話になっている（相手の返事を同じ話者に
    # 割り当てる原因。実測 2026-12-13T02:30 は出演 1 人で「先輩は〜」「片付け？」）。
    if len(meta.get("cast") or []) == 1 and scene_note_names_pair(str(meta.get("sceneNote") or "")):
        blockers.append("出演が 1 人なのに sceneNote が「二人」の会話になっている")
    # 1 人枠なのに「居ない相手」へ話しかけ、自分でその返事をしている
    # （実測 2026-12-13T02:30 の「ねえ、先輩は〜」「片付け？」/ 00:00 の「君も〜」）。
    if len(meta.get("cast") or []) == 1:
        solos = solo_address_findings(lines, limit=2)
        if len(solos) >= 2:
            blockers.append(
                f"出演が 1 人なのに居ない相手へ呼びかけている（{solos[0]['term']} など）"
            )
        # 1 人枠は電話の相手（声は無い）と話す枠だけ。電話の効果音も「もしもし」も
        # 無いのに 1 人で長く喋るのは、店内の独白で会話が成立していない
        # （実測 2026-12-14T08:00 は出演 1 人・電話の効果音なし・同じ人が 116 行。
        # 既存の `solo_address_findings()` は「隣の席の方」への呼びかけを拾えず、
        # `monologue_findings()` は 1 人枠を対象外にしていたため素通りした）。
        phone_cues = any(
            str(item.get("sound") or "") in ("phone_vibrate", "phone_tap")
            for item in se
            if isinstance(item, dict)
        )
        opening = "".join(str(line.get("text") or "") for line in lines[:3])
        if not phone_cues and "もしもし" not in opening:
            blockers.append(
                "出演が 1 人なのに電話の効果音・通話の書き出しが無い（独白で会話が成立していない）"
            )
    # 効果音が台詞と同じくらいある＝台詞を書かずに音で尺を埋めている
    # （実測 2026-12-13T21:00 は 27 行 / SFX 26。聞こえ方はほぼ無音）。
    if len(se) >= SE_FLOOD_MIN_COUNT and len(se) * 2 >= len(lines):
        blockers.append(
            f"効果音が {len(se)} 個で台詞 {len(lines)} 行と同数（音で尺を埋めている）"
        )
    # 行数が目安の半分未満＝ほぼ無音の枠。TTS の時間を使う前に 1 度だけ厚くする
    # （実測 2026-12-13T21:00 は 27 行。30 分枠の目安は 310 行）。
    # 完全キュー型は尺を台本の行数から決める（`queue_layout_duration()`）ため、
    # 行が長いほど尺が伸びて下限だけが上がる（実測 2026-12-17T18:00 は 65 行で
    # 下限 74 行）。暫定緩和が有効なあいだはこの検査で落とさない。
    if not relaxed and is_thin_script(len(lines), duration, profile):
        blockers.append(
            f"行数が {len(lines)} 行で「ほぼ無音」の下限 "
            f"{thin_floor(duration, profile)} 行未満（ほぼ無音）"
        )
    # 組（顔ぶれ）が入れ替わるのに合図の音が無い＝聞き手に「誰が座っているか」が
    # 分からない。`present` が無い台本も喋っているペアの変化で見る（`group_blocks()`）。
    swaps = group_swap_findings(lines, se)
    if swaps:
        first = swaps[0]
        what = "全員入れ替え" if first.get("swap") else "顔ぶれの増減"
        blockers.append(
            f"t={float(first['t']):.0f} で{what}があるのに合図の音が無い"
        )
    # 同じモチーフ（片付け・靴・看板・スマホ・読書など）を別の組でもう一度やっている
    motifs = motif_repeat_findings(lines)
    if motifs:
        first = motifs[0]
        blockers.append(
            f"同じ話題（{first['motif']}）を {int(first['blocks'])} 組で"
            f" {int(first['lines'])} 行やり直している"
        )
    tails = exit_tail_trailing_findings(lines, se, duration)
    # 1〜2 行の食い込みは `trim_after_exit_door()` が無料で直す（作り直しは無駄）。
    # 3 行以上続く枠は「退店の位置そのものが違う」ので、締めの形として指示し直す。
    if tails and int(tails[0]["lines"]) > EXIT_TAIL_DROP_MAX:
        first = tails[0]
        blockers.append(
            f"閉めたドア（t={float(first['door_t']):.0f}）のあとに台詞が"
            f" {int(first['lines'])} 行続いている"
        )
    return blockers


def quality_rebuild_affordable(episode_count: int) -> bool:
    """締めの崩れを「全体の作り直し」で直す余力が残っているか。

    実測 2026-12-13（30 分・3 範囲・追記 5 回）: 追記で 297 行まで戻したあとに
    `stage=ending` で作り直すと、5〜7 回の呼び出しを使って 247 行まで減り、追記の
    残りも使い切った（採用されたのは 1 回目の 297 行で、作り直しは丸ごと無駄）。
    作り直しは「範囲ごとの生成 + 再生成」で範囲の数 × 2 回ほど使うため、
    **追記 `TOP_UP_RESERVE_CALLS` 回ぶんの余裕を残した**回数があるときだけ行う
    （追記 1 回は +15〜25 行。4 回＝+60〜100 行。作り直しで 197 → 102 行になった
    smoke-37 のあとに、追記の確保枠を 2 → 4 回へ広げた）。
    """
    if llm_backend_is_ollama():
        return True
    return (
        gemini_slot_budget_left()
        >= max(1, int(episode_count)) * 2 + TOP_UP_RESERVE_CALLS
    )


def quality_retry_hint(blockers: list[str]) -> str:
    """台本の崩れを作り直すための指示（セリフ本文を含まない）。"""
    listed = "".join(f"- {item}\n" for item in blockers)
    return (
        "\n\n【再指示（前回の出力は締め・組の運びが崩れています）】\n"
        f"{listed}"
        "- 別れの挨拶は 1 人 1 回ずつ。締めの 2 分半で挨拶を 5 行以上並べない"
        "（「ごちそうさま」「ありがとう」「また来ます」「お気をつけて」「さようなら」程度で終える）。\n"
        "- 別れの挨拶は枠の最後に 1 回だけ。「お疲れ様」「失礼します」「おやすみなさい」"
        "「またね」を中盤で言わない（言ったあとに会話を続けると、退店して戻ってきたように聞こえる）。\n"
        "- 1 人枠は**電話**として書く。冒頭 3 行以内に「もしもし」を入れ、"
        "`se` に `phone_vibrate` か `phone_tap` を 1 つ置く。sceneNote も"
        "「席で誰と電話しているか」が分かる 1 文にする（店内の独白にしない）。"
        "相手の声・返事は書かず、間だけ空ける。"
        "「ねえ、先輩」「君も」「あなたは」のような居ない相手への呼びかけも書かない。\n"
        "- 動作の説明（「カップを丁寧に受け皿へと戻す。」「伝票を端に寄せる。」"
        "「〜と歩き出す。」など）はセリフにしない。動作は効果音と `t` の間隔で伝え、"
        "セリフは話者が口にした言葉だけにする。\n"
        "- 効果音で尺を埋めない。SE は台詞の半分以下（30 分枠で 20 個まで）、"
        "台詞の無い区間を 20〜60 秒に 1 つ置く程度にする。\n"
        "- 同じ一文を 3 回以上繰り返さない。行数を増やすときは新しい話題・小さな出来事で増やす。\n"
        "- 同じ役の行を重複させない。2 人以上の枠では同じ話者が 2 行以上続けて話さない"
        "（1 ターン＝1 行にまとめ、1 行ごとに話者を交代して、直前の行を受けて"
        "自分の言葉で返す。文字数の目安より話者の交代を優先する）。"
        "直前の行と同じ内容・同じ結論・語尾だけ変えた言い直しも書かない"
        "（1 人枠は同じ話者が続いてよい。同じ内容の繰り返しは書かない）。\n"
        "- 一度「帰ろう」「お会計」と言ったら、そのまま退店まで運ぶ。"
        "退店のあとに同じ組の会話を再開しない（別の客は可）。\n"
        "- 退店は door_open → footsteps → door_close の順で閉めて終える"
        "（締めをベルだけで終えない。door_bell はシナリオ転換専用）。\n"
        "- 閉めたドア（door_close）のあとには台詞も効果音も置かない。"
        "最後の台詞は chair_pull より前に置く。\n"
        "- 最後の台詞は尺の終わりに重ねない（尺の終わり 1 秒以内に始まる行は置かない）。\n"
        "- 顔ぶれが変わるとき（入店・席を譲る・合流）は、必ず合図の音を置く"
        "（入店は door_open → footsteps → chair_pull、席の移動は chair_pull → footsteps）。"
        "音の無いまま次の組の会話を始めない。\n"
        "- 組が変わったら話題も変える。同じモチーフ（片付け・道具の手入れ・靴・看板・"
        "スマホ・読書・冬の寒さなど）を別の組でもう一度やらない。\n"
        "- 1 つの話題をこの範囲の間ずっと深める（区切って次の話題へ移らない）。"
        "A→B→A のように前の話題へ戻らない"
        "（2 行前と同じ話題・1 行前は別の話題、を繰り返さない）。\n"
        "- 隣り合う行を無関係な話題にしない。1〜2 行おきに別の話題へ飛ばさず、"
        "相手の言葉を受けて同じ話題の具体へ進める。\n"
        "- 行数を増やすのは新しい話題・小さな出来事で行う。挨拶の言い直しで埋めない。\n"
    )


def validate_meta_file(
    meta_path: Path,
    ng_words: str | None,
    strict: bool = False,
    min_lines: int | None = None,
    cast_gender: str | None = None,
    phone: bool = False,
    profile: str = "normal",
) -> None:
    cmd = [
        sys.executable,
        str(VALIDATE_SCRIPT),
        "--meta",
        str(meta_path),
        "--scene-profile",
        profile,
    ]
    if ng_words:
        cmd += ["--ng-words", ng_words]
    if min_lines:
        cmd += ["--min-lines", str(int(min_lines))]
    if cast_gender:
        cmd += ["--cast-gender", cast_gender]
    if phone:
        cmd.append("--phone")
    if strict:
        cmd.append("--strict")
    result = subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    # 警告・エラーの本文はセリフを含むので出さない。件数と種類だけ残して傾向を見る。
    output_lines = [line.strip() for line in (result.stdout or "").splitlines()]
    warnings = sum(1 for line in output_lines if line.startswith("[WARN]"))
    errors = [line[len("[ERROR]") :].strip() for line in output_lines if line.startswith("[ERROR]")]
    if warnings:
        print(f"[INFO] validate warnings={warnings}（内容はセリフを含むため出しません）")
    if errors:
        # どの契約で落ちたかだけを残す（属性名・効果音名などの本文は出さない）。
        print(f"[INFO] validate errors={len(errors)} categories={summarize_validate_errors(errors)}")
    if result.returncode != 0:
        # 出力にはセリフが含まれうるので、内容はログに出さない
        raise GenerateError(
            "validate_failed", "scripts/validate_meta.py が NG（meta は作業ディレクトリに残置）"
        )


# =========================================================
# VOICEVOX（TTS）
# =========================================================


def ensure_engine(engine_url: str, timeout_sec: float = 120.0) -> None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            if http_request(f"{engine_url}/version", timeout=5.0):
                return
        except GenerateError:
            pass
        time.sleep(2)
    raise GenerateError("voicevox_unavailable", f"{engine_url} に接続できません")


def tts_text(text: str, readings: dict[str, str] | None = None) -> str:
    """TTS へ渡す文字（字幕は漢字のまま・読み辞書を当てたあと）。

    合成（`synth_line`）と整合情報の記録（`audio_manifest_payload`）が
    **同じ文字**を見るよう、置換はこの 1 か所に寄せる。
    """
    return apply_readings(strip_scene_annotations(str(text or "")), readings)


def synth_line(
    engine_url: str,
    text: str,
    voice: dict,
    sample_rate: int,
    cache_dir: Path,
    readings: dict[str, str] | None = None,
) -> bytes:
    """1行ぶんの WAV を返す（同じ入力はキャッシュを使う）。

    `readings` は TTS へ渡す文字だけを置き換える（字幕・台本は漢字のまま）。
    読みを直すとキャッシュキーも変わるため、古い音声は使われない。
    """
    # 旧台本（--rebuild）でも括弧書きの演出を読まないよう、TTS の直前に再確認する。
    text = tts_text(text, readings)
    if not text:
        # 旧台本に「（ドアが開く）」だけの行が残っていても、再構築を止めず無音の間に置く。
        text = "……"
    speaker = int(to_float(voice.get("speakerId"), 0))
    speed = to_float(voice.get("speedScale"), 1.0) or 1.0
    intonation = to_float(voice.get("intonationScale"), 1.0)
    volume = to_float(voice.get("volumeScale"), 1.0) or 1.0

    cache_key = hashlib.sha1(
        json.dumps(
            [text, speaker, speed, intonation, volume, sample_rate], ensure_ascii=False
        ).encode("utf-8")
    ).hexdigest()
    cache_path = cache_dir / f"{cache_key}.wav"
    if cache_path.is_file() and cache_path.stat().st_size > 44:
        return cache_path.read_bytes()

    try:
        query = http_json(
            f"{engine_url}/audio_query?speaker={speaker}&text={urllib.parse.quote(text)}",
            method="POST",
            raw_body=b"",
            timeout=120.0,
        )
    except GenerateError as err:
        raise GenerateError("tts_query_failed", err.code) from None

    query["speedScale"] = speed
    query["intonationScale"] = intonation
    query["volumeScale"] = volume
    query["outputSamplingRate"] = sample_rate
    query["outputStereo"] = False

    try:
        wav = http_request(
            f"{engine_url}/synthesis?speaker={speaker}",
            method="POST",
            payload=query,
            timeout=300.0,
        )
    except GenerateError as err:
        raise GenerateError("tts_failed", err.code) from None

    if len(wav) <= 44:
        raise GenerateError("tts_empty", "音声が空でした")
    cache_path.write_bytes(wav)
    return wav


def silence_wav(seconds: float, sample_rate: int) -> bytes:
    """無音の WAV を返す（`synth_line` と同じ 16bit モノラル形式）。

    「……」だけの行は読む中身が無いので TTS にかけない（`pause_silence_sec`）。
    WAV を返すのは、以降の工程（`wav_to_mono_int16` / 実測長で `t` を引き直す）が
    すべての行に音声がある前提で組まれているため。
    """
    frames = max(1, int(round(max(0.1, float(seconds)) * sample_rate)))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(b"\x00\x00" * frames)
    return buffer.getvalue()


def wav_to_mono_int16(data: bytes, sample_rate: int) -> "np.ndarray":
    with wave.open(io.BytesIO(data), "rb") as handle:
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        rate = handle.getframerate()
        frames = handle.readframes(handle.getnframes())
    if width != 2:
        raise GenerateError("tts_format", "16bit PCM 以外の音声が返りました")
    if rate != sample_rate:
        raise GenerateError("tts_format", f"想定外のサンプリングレート: {rate}Hz")
    samples = np.frombuffer(frames, dtype="<i2")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1).astype("<i2")
    return samples.copy()


def synth_all(
    engine: str,
    lines: list[dict],
    voices: dict[str, dict],
    sample_rate: int,
    work: Path,
    slot: str,
    workers: int,
    readings: dict[str, str] | None = None,
) -> dict[int, bytes]:
    """全行を TTS する（同じ入力はキャッシュ。進捗だけログに出す）。

    「……」だけの行は**合成しない**（無音を置く）。記号だけの行を読ませても
    中身が無いまま尺だけを食い、台本の水増しがそのまま音になるため。
    """
    total = len(lines)
    wavs: dict[int, bytes] = {}
    progress = {"done": 0, "paused": 0}
    lock = threading.Lock()

    def synth(index: int) -> None:
        line = lines[index]
        text = str(line.get("text") or "")
        if is_pause_text(text):
            wavs[index] = silence_wav(pause_silence_sec(text), sample_rate)
            with lock:
                progress["done"] += 1
                progress["paused"] += 1
                done = progress["done"]
            if done % 25 == 0 or done == total:
                print(f"[INFO] slot={slot} stage=tts progress={done}/{total}")
            return
        wavs[index] = synth_line(
            engine,
            text,
            voices.get(str(line.get("speaker_id"))) or {},
            sample_rate,
            work / "tts",
            readings,
        )
        with lock:
            progress["done"] += 1
            done = progress["done"]
        if done % 25 == 0 or done == total:
            print(f"[INFO] slot={slot} stage=tts progress={done}/{total}")

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        list(pool.map(synth, range(total)))
    if progress["paused"]:
        print(
            f"[INFO] slot={slot} stage=tts paused={progress['paused']}"
            "（「……」だけの行は合成せず無音にしました）"
        )
    return wavs


# =========================================================
# 読みの先読み（Gemini・段階導入）
# =========================================================
# TTS の直前に、読みが辞書で固定されていない語（`audit_readings.unpinned_forms`）
# を Gemini へ 1 回だけ聞く。目的は **クォータ消費と修正の効き具合を同じ行に
# 残し、段階を上げ下げする判断材料にすること**。
#   - 既定は `READING_PREPASS=off`（何もしない）。
#   - `record` … 記録だけ。TTS へ渡す文字は変えず、候補・応答・参照辞書との
#     一致・呼び出し回数・トークン数を D1 `reading_prepass`
#     （`POST /internal/reading-prep`）に 1 枠 1 行で残す。
#   - `apply` … 段階 1（枠ローカルの読み適用）は未実装。指定されたら record
#     として動く（警告を 1 回出す）。
# 失敗・クォータ不足・予算切れのときは飛ばして TTS を続ける（配信を止めない）。
DEFAULT_READING_PREPASS = "off"
DEFAULT_READING_PREPASS_MAX_WORDS = 40
DEFAULT_READING_PREPASS_MIN_COUNT = 1
DEFAULT_READING_PREPASS_MIN_CONFIDENCE = 0.6
_READING_PREPASS_WARNED = False
_READING_PREPASS_KANA_RE = re.compile(r"^[ァ-ヶーヴ・]+$")


def reading_prepass_mode() -> str:
    """`READING_PREPASS` のモード（`off` / `record`）。未設定・不明は off。"""
    global _READING_PREPASS_WARNED
    raw = env("READING_PREPASS", DEFAULT_READING_PREPASS).strip().lower()
    if raw in ("", "off", "none", "0", "false", "no", "-"):
        return "off"
    if raw in ("record", "log"):
        return "record"
    if raw == "apply":
        if not _READING_PREPASS_WARNED:
            _READING_PREPASS_WARNED = True
            print("[WARN] READING_PREPASS=apply は未実装（段階 1）のため record で続行します")
        return "record"
    if not _READING_PREPASS_WARNED:
        _READING_PREPASS_WARNED = True
        print(f"[WARN] READING_PREPASS={raw} は不明です（off / record）。off にします")
    return "off"


def reading_prepass_max_words() -> int:
    """1 枠で Gemini に送る候補の上限（`READING_PREPASS_MAX_WORDS`・既定 40）。"""
    value = int(to_float(env("READING_PREPASS_MAX_WORDS"), DEFAULT_READING_PREPASS_MAX_WORDS))
    return max(1, min(200, value))


def reading_prepass_min_count() -> int:
    """候補にする最低出現回数（`READING_PREPASS_MIN_COUNT`・既定 1）。"""
    value = int(to_float(env("READING_PREPASS_MIN_COUNT"), DEFAULT_READING_PREPASS_MIN_COUNT))
    return max(1, min(100, value))


def reading_prepass_candidates(
    lines: list[dict],
    readings: dict[str, str],
    *,
    max_words: int = DEFAULT_READING_PREPASS_MAX_WORDS,
    min_count: int = DEFAULT_READING_PREPASS_MIN_COUNT,
) -> list[dict]:
    """未固定の「漢字＋送り仮名」を、出現回数の多い順に集める（I/O なし）。

    参照は `audit_readings.unpinned_forms()`（読みの割れる漢字だけに絞る）。
    1 文字の語（辞書にできない）と `SKIP_UNKNOWN_WORDS`（文脈依存）は除く。
    """
    from audit_readings import SKIP_UNKNOWN_WORDS, polyphonic_kanji, unpinned_forms

    risky = polyphonic_kanji(readings)
    if not risky:
        return []
    counts: dict[str, int] = {}
    first_line: dict[str, int] = {}
    for index, line in enumerate(lines, start=1):
        text = str(line.get("text") or "")
        for form in unpinned_forms(text, readings, risky):
            if len(form) < 2 or form in SKIP_UNKNOWN_WORDS:
                continue
            counts[form] = counts.get(form, 0) + 1
            first_line.setdefault(form, index)
    ordered = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    result: list[dict] = []
    floor = max(1, min_count)
    for form, count in ordered:
        if count < floor:
            continue
        result.append(
            {
                "word": form,
                "count": count,
                "line": first_line.get(form, 0),
                "readings": list(risky.get(form[0], [])),
            }
        )
        if len(result) >= max(1, max_words):
            break
    return result


READING_PREPASS_PROMPT_HEADER = (
    "次の日本語の語（漢字＋送り仮名）の読みを、カタカナで 1 語ずつ答えてください。\n"
    "これらは音声合成（VOICEVOX）で誤って読まれる可能性があり、読み辞書に無い語だけを並べています。\n"
    "- 対象は下の一覧の語だけ。一覧に無い語は返さない。\n"
    "- 読みはカタカナのみ（長音は「ー」）。ひらがな・ローマ字は使わない。\n"
    "- 文脈で読みが変わる語（例: 明日＝アス/アシタ）は context_dependent を true にし、"
    "代表的な読みを reading に入れる。\n"
    "- 確信が持てない語は confidence を低く（0〜1）。\n"
    '出力は {"readings":[{"word":"表記","reading":"カタカナ",'
    '"context_dependent":false,"confidence":0.0}]} の JSON だけ。\n'
)


def reading_prepass_prompt(candidates: list[dict]) -> str:
    """候補の語だけを並べたプロンプト（I/O なし・台詞は入れない）。"""
    words = "\n".join(f"- {item['word']}" for item in candidates)
    return (
        f"{READING_PREPASS_PROMPT_HEADER}\n"
        f"語の一覧（{len(candidates)} 語）:\n{words}\n"
    )


def summarize_reading_prepass(
    candidates: list[dict],
    response: object,
    *,
    reference_readings: dict[str, str] | None = None,
    min_confidence: float = DEFAULT_READING_PREPASS_MIN_CONFIDENCE,
) -> dict:
    """Gemini の応答を候補と突き合わせ、語ごとの判定と件数を返す（I/O なし）。

    判定（decision）:
      accepted … 候補にあり、カタカナ（ひらがなは寄せる）で、文脈依存でなく、
                 確信度が足り、参照辞書（あれば）の読みと一致＝段階 1 で当ててよい
      context_dependent … 文脈で読みが変わる
      low_confidence … 確信度が min_confidence 未満
      reference_mismatch … 参照辞書の読みと食い違う
      invalid … 読みが空・カタカナでない
      missing … 候補なのに応答に無い
    候補に無い語（unknown）は words に入れず件数だけ数える。
    """
    from audit_readings import normalize_reading

    reference = reference_readings or {}
    candidates_by_word = {str(item.get("word") or ""): item for item in candidates}
    raw = response.get("readings") if isinstance(response, dict) else None
    if not isinstance(raw, list):
        raw = []
    answers: dict[str, dict] = {}
    unknown = 0
    for item in raw:
        if not isinstance(item, dict):
            continue
        word = str(item.get("word") or "").strip()
        if word not in candidates_by_word:
            unknown += 1
            continue
        if word in answers:
            continue  # 同じ語が複数来たら最初の 1 つだけ使う
        answers[word] = item

    entries: list[dict] = []
    counts = {
        "accepted": 0,
        "context_dependent": 0,
        "low_confidence": 0,
        "reference_mismatch": 0,
        "invalid": 0,
        "missing": 0,
    }
    for candidate in candidates:
        word = str(candidate.get("word") or "")
        expected = str(reference.get(word) or "")
        base = {
            "word": word,
            "count": int(to_float(candidate.get("count"), 0)),
            "line": int(to_float(candidate.get("line"), 0)),
            "reference": expected,
        }
        answer = answers.get(word)
        if answer is None:
            entries.append({**base, "reading": "", "decision": "missing", "confidence": 0.0})
            counts["missing"] += 1
            continue
        raw_reading = str(answer.get("reading") or "").strip()
        reading = to_katakana(raw_reading).replace(" ", "").replace("　", "")
        confidence = max(0.0, min(1.0, to_float(answer.get("confidence"), 0.0)))
        context_dep = answer.get("context_dependent") is True
        if not reading or not _READING_PREPASS_KANA_RE.match(reading):
            decision = "invalid"
        elif context_dep:
            decision = "context_dependent"
        elif confidence < min_confidence:
            decision = "low_confidence"
        elif expected and normalize_reading(expected) != normalize_reading(reading):
            decision = "reference_mismatch"
        else:
            decision = "accepted"
        entries.append(
            {
                **base,
                "reading": reading,
                "decision": decision,
                "confidence": round(confidence, 3),
            }
        )
        counts[decision] += 1

    return {
        "candidates": len(candidates),
        "occurrences": sum(int(to_float(item.get("count"), 0)) for item in candidates),
        "sent": len(candidates),
        "returned": len(answers),
        "accepted": counts["accepted"],
        "contextDependent": counts["context_dependent"],
        "rejected": counts["low_confidence"]
        + counts["reference_mismatch"]
        + counts["invalid"],
        "unknown": unknown,
        "words": entries,
    }


def reading_prepass_reference(words: list[str]) -> tuple[dict[str, str], str]:
    """参照辞書（SudachiPy）で語の読みを引く。無い環境では空で返す（任意依存）。"""
    if not words:
        return {}, ""
    try:
        from audit_readings import SudachiReference

        reference = SudachiReference()
    except Exception:  # noqa: BLE001 — SudachiPy は任意依存。無くても先読みは続ける
        return {}, ""
    found: dict[str, str] = {}
    for word in words:
        try:
            tokens = reference.analyze(word)
        except Exception:  # noqa: BLE001 — 1 語の失敗で全体を止めない
            continue
        # 語全体が 1 語として解析できたときだけ参照にする（部分一致は使わない）
        if len(tokens) == 1 and tokens[0].surface == word and tokens[0].reading:
            found[word] = tokens[0].reading
    return found, "sudachi"


def reading_prepass_usage() -> dict[str, dict[str, float]]:
    """この実行で使った Gemini の使用量の写し（差分で先読みぶんを数える）。"""
    return {
        model: {
            "calls": to_float(usage.get("calls"), 0),
            "prompt": to_float(usage.get("prompt"), 0),
            "output": to_float(usage.get("output"), 0),
        }
        for model, usage in _MODEL_USAGE.items()
    }


def reading_prepass_usage_delta(
    before: dict[str, dict[str, float]], after: dict[str, dict[str, float]]
) -> dict:
    """前後の写しから、先読みで消費した呼び出し・トークンを数える（失敗も含む）。"""
    calls = prompt = output = 0.0
    used_model = ""
    biggest = -1.0
    for model in set(before) | set(after):
        old = before.get(model) or {}
        new = after.get(model) or {}
        delta_calls = to_float(new.get("calls"), 0) - to_float(old.get("calls"), 0)
        calls += delta_calls
        prompt += to_float(new.get("prompt"), 0) - to_float(old.get("prompt"), 0)
        output += to_float(new.get("output"), 0) - to_float(old.get("output"), 0)
        if delta_calls > biggest:
            biggest = delta_calls
            used_model = model
    return {
        "calls": int(max(0.0, calls)),
        "promptTokens": int(max(0.0, prompt)),
        "outputTokens": int(max(0.0, output)),
        "model": used_model if biggest > 0 else "",
    }


def reading_prepass_response(data: object) -> dict:
    """先読みの Gemini 応答から `readings` の JSON を取り出す。

    `call_gemini_any()` は**解析済みの JSON（dict）**を返す（`call_gemini()` が
    `parse_json_object()` を通してから返す）。2026-12-18 の実装は生の API 応答
    （`candidates[].content.parts[].text`）前提で `extract_gemini_text()` を
    通していたため、`READING_PREPASS=record` を本番で有効にした 2026-12-24 に
    毎回 `gemini_invalid_json`（本文が空）になっていた。ここで両方の形を受ける。

    生の API 応答（`candidates` を持つ dict）が来たときだけ本文を取り出して読む。
    どちらの形でも `readings` を持たない dict は `gemini_invalid_json` にする。
    """
    if isinstance(data, dict) and isinstance(data.get("candidates"), list):
        parsed = parse_json_object(extract_gemini_text(data))
    elif isinstance(data, dict):
        parsed = data
    else:
        raise GenerateError("gemini_invalid_json", "応答が JSON オブジェクトではありません")
    if "readings" not in parsed:
        raise GenerateError("gemini_invalid_json", "readings がありません")
    return parsed


def run_reading_prepass(
    *,
    slot: str,
    lines: list[dict],
    readings: dict[str, str],
    api: "InternalApi | None" = None,
) -> dict:
    """未固定の読みを Gemini に聞き、記録だけ残す（TTS へ渡す文字は変えない）。

    `READING_PREPASS=off` のときは何もせず `{"mode": "off", "skipped": True}` を返す。
    失敗しても例外にしない（先読みで配信を止めない）。段階 1 の「当てる」処理は
    まだ無い。戻り値は D1 へ送った記録（`saved` は保存できたか）。
    """
    mode = reading_prepass_mode()
    if mode == "off":
        return {"mode": "off", "skipped": True}
    candidates = reading_prepass_candidates(
        lines,
        readings,
        max_words=reading_prepass_max_words(),
        min_count=reading_prepass_min_count(),
    )
    record: dict = {
        "slot": slot,
        "mode": mode,
        "model": "",
        "candidates": len(candidates),
        "occurrences": sum(int(to_float(item.get("count"), 0)) for item in candidates),
        "sent": 0,
        "returned": 0,
        "accepted": 0,
        "contextDependent": 0,
        "rejected": 0,
        "applied": 0,
        "linesChanged": 0,
        "calls": 0,
        "promptTokens": 0,
        "outputTokens": 0,
        "skipReason": None,
        "reference": "",
        "words": [],
    }
    if not candidates:
        record["skipReason"] = "no_candidates"
    elif llm_backend_is_ollama():
        record["skipReason"] = "ollama"
    elif gemini_quota_tight():
        record["skipReason"] = "quota_tight"
    elif gemini_slot_budget_left() <= 0:
        record["skipReason"] = "slot_budget"
    else:
        record["sent"] = len(candidates)
        prompt = reading_prepass_prompt(candidates)
        model = env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
        before = reading_prepass_usage()
        response: dict | None = None
        try:
            data, used_model = call_gemini_any(prompt, model, llm_api_key(), retries=1)
            record["model"] = used_model
            response = reading_prepass_response(data)
        except GenerateError as err:
            record["skipReason"] = "quota_day" if err.code == "gemini_quota_day" else "failed"
            print(f"[WARN] slot={slot} stage=readings mode={mode} error={err.code}")
        except Exception as err:  # noqa: BLE001 — 先読みの失敗で枠を落とさない
            record["skipReason"] = "failed"
            print(f"[WARN] slot={slot} stage=readings mode={mode} error={type(err).__name__}")
        delta = reading_prepass_usage_delta(before, reading_prepass_usage())
        record["calls"] = delta["calls"]
        record["promptTokens"] = delta["promptTokens"]
        record["outputTokens"] = delta["outputTokens"]
        if not record["model"]:
            record["model"] = delta["model"]
        if response is not None:
            reference_readings, reference_name = reading_prepass_reference(
                [str(item.get("word") or "") for item in candidates]
            )
            summary = summarize_reading_prepass(
                candidates, response, reference_readings=reference_readings
            )
            record.update(
                {
                    "returned": summary["returned"],
                    "accepted": summary["accepted"],
                    "contextDependent": summary["contextDependent"],
                    "rejected": summary["rejected"],
                    "reference": reference_name,
                    "words": summary["words"],
                }
            )
    print(
        f"[INFO] slot={slot} stage=readings mode={mode}"
        f" candidates={record['candidates']} sent={record['sent']}"
        f" returned={record['returned']} accepted={record['accepted']}"
        f" context={record['contextDependent']} rejected={record['rejected']}"
        f" calls={record['calls']} tokens_in={record['promptTokens']}"
        f" tokens_out={record['outputTokens']} model={record['model'] or '-'}"
        + (f" skip={record['skipReason']}" if record["skipReason"] else "")
    )
    client = api or internal_api()
    record["saved"] = False
    if client is not None:
        try:
            client.post("reading-prep", record, timeout=30.0)
            record["saved"] = True
        except Exception as err:  # noqa: BLE001 — 記録の失敗で枠を落とさない
            print(f"[WARN] slot={slot} stage=readings record=failed ({type(err).__name__})")
    return record


def prepare_audio(
    *,
    engine: str,
    lines: list[dict],
    voices: dict[str, dict],
    sample_rate: int,
    work: Path,
    slot: str,
    workers: int,
    duration: float,
    speed_fix: bool = True,
    readings: dict[str, str] | None = None,
    profile: str = "normal",
) -> tuple[dict[int, "np.ndarray"], dict[int, float], dict, dict[str, dict]]:
    """TTS → 速さの検査 →（遅ければ speedScale を上げて TTS だけやり直す）。

    戻り値は (サンプル, 実測長, 検査結果, 調整後の voices)。
    Gemini は呼ばないので、この工程は何度やり直してもクォータを消費しない。
    """
    wavs = synth_all(engine, lines, voices, sample_rate, work, slot, workers, readings)
    samples = {index: wav_to_mono_int16(wavs[index], sample_rate) for index in sorted(wavs)}
    durations = {index: item.size / float(sample_rate) for index, item in samples.items()}
    audit = audit_speech(lines, durations, duration, voices)
    log_audit(slot, audit, profile=profile)

    if speed_fix and speed_is_slow(audit):
        factor = min(SPEED_STEP_MAX, SPEECH_RATE_TARGET_CPS / max(audit["cps"], 0.1))
        bumped = bump_voice_speeds(voices, factor)
        if bumped != voices:
            print(
                f"[INFO] slot={slot} stage=speed cps={audit['cps']:.2f} < {SPEECH_RATE_MIN_CPS}"
                f" → speedScale x{factor:.2f} で TTS をやり直します"
            )
            voices = bumped
            wavs = synth_all(
                engine, lines, voices, sample_rate, work, slot, workers, readings
            )
            samples = {index: wav_to_mono_int16(wavs[index], sample_rate) for index in sorted(wavs)}
            durations = {index: item.size / float(sample_rate) for index, item in samples.items()}
            audit = audit_speech(lines, durations, duration, voices)
            log_audit(slot, audit, retry=True, profile=profile)
    return samples, durations, audit, voices


# =========================================================
# ミックス（会話のみ）→ MP3
# =========================================================


def _mix_chunk(
    prepared: list[tuple[int, "np.ndarray"]], chunk_start: int, size: int
) -> "np.ndarray":
    buffer = np.zeros(size, dtype=np.float32)
    chunk_end = chunk_start + size
    for start, samples in prepared:
        if start >= chunk_end:
            break
        end = start + samples.size
        if end <= chunk_start:
            continue
        merge_start = max(start, chunk_start)
        merge_end = min(end, chunk_end)
        buffer[merge_start - chunk_start : merge_end - chunk_start] += samples[
            merge_start - start : merge_end - start
        ]
    return buffer


def build_dialogue_wav(
    clips: list[tuple[float, "np.ndarray"]],
    total_sec: float,
    sample_rate: int,
    out_path: Path,
    gain: float = 1.0,
) -> tuple[float, float]:
    """無音タイムラインに各セリフを絶対秒で置く（チャンク書き出しで省メモリ）。

    セリフ同士が重なると振幅が 1.0 を超えて歪むため、全体のピークを見て
    必要なぶんだけ一律に下げる（TARGET_PEAK 以下に収める）。
    戻り値は (実際の長さ[秒], 適用したゲイン)。
    """
    total_samples = max(int(round(total_sec * sample_rate)), 1)
    prepared: list[tuple[int, "np.ndarray"]] = []
    for offset_sec, samples in clips:
        if samples.size == 0:
            continue
        start = int(round(offset_sec * sample_rate))
        if start >= total_samples:
            continue
        length = min(samples.size, total_samples - start)
        prepared.append((start, samples[:length].astype(np.float32) / 32768.0 * gain))
    prepared.sort(key=lambda item: item[0])

    chunk_samples = CHUNK_SECONDS * sample_rate
    peak = 0.0
    for chunk_start in range(0, total_samples, chunk_samples):
        size = min(chunk_samples, total_samples - chunk_start)
        chunk_peak = float(np.max(np.abs(_mix_chunk(prepared, chunk_start, size))))
        peak = max(peak, chunk_peak)
    scale = TARGET_PEAK / peak if peak > TARGET_PEAK else 1.0

    with wave.open(str(out_path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        for chunk_start in range(0, total_samples, chunk_samples):
            size = min(chunk_samples, total_samples - chunk_start)
            buffer = _mix_chunk(prepared, chunk_start, size)
            if scale != 1.0:
                buffer *= scale
            np.clip(buffer, -1.0, 1.0, out=buffer)
            handle.writeframes((buffer * 32767.0).astype("<i2").tobytes())

    return total_samples / sample_rate, scale


def ffmpeg_bin() -> str:
    return env("FFMPEG_BIN") or shutil.which("ffmpeg") or "ffmpeg"


def require_ffmpeg() -> str:
    """ffmpeg の実体パスを返す。無ければ導入方法を示して落とす。

    GitHub の ubuntu-latest には ffmpeg が入っていない。TTS を回した後に
    `[Errno 2] No such file or directory: 'ffmpeg'` で落ちると 1〜2 分を無駄に
    するため、枠を確保する前（main 冒頭）と --self-check で必ず検証する。
    """
    binary = ffmpeg_bin()
    resolved = binary if os.path.isabs(binary) and os.path.exists(binary) else shutil.which(binary)
    if not resolved:
        raise GenerateError(
            "ffmpeg_missing",
            "ffmpeg が見つかりません（Ubuntu: sudo apt-get install -y ffmpeg / "
            "macOS: brew install ffmpeg / Windows: winget install Gyan.FFmpeg / "
            "任意の実体を指すなら FFMPEG_BIN）",
        )
    return resolved


def run_external(cmd: list[str], error_code: str, timeout: float = 900.0) -> None:
    try:
        if os.name == "nt":
            # .cmd（npx.cmd 等）を CreateProcess で起動できないためシェル経由にする
            subprocess.run(subprocess.list2cmdline(cmd), shell=True, check=True, timeout=timeout)
        else:
            subprocess.run(cmd, check=True, timeout=timeout)
    except subprocess.CalledProcessError as err:
        raise GenerateError(error_code, f"exit={err.returncode}") from None
    except (FileNotFoundError, OSError) as err:
        raise GenerateError(error_code, str(err)) from None
    except subprocess.TimeoutExpired:
        raise GenerateError(error_code, "timeout") from None


def encode_mp3(
    wav_path: Path,
    mp3_path: Path,
    bitrate_kbps: int = 64,
    channels: int = 1,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
) -> None:
    cmd = [
        require_ffmpeg(),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(wav_path),
        "-codec:a",
        "libmp3lame",
        "-b:a",
        f"{max(8, int(bitrate_kbps))}k",
        "-ac",
        str(max(1, int(channels))),
        "-ar",
        str(int(sample_rate)),
        str(mp3_path),
    ]
    run_external(cmd, "ffmpeg_failed")


# R2 へのアップロードは Cloudflare REST API の一時的な 429（Too Many Requests）で
# 落ちることがある（2026-12-24 06:52 UTC の `upload_failed exit=1`）。台本と TTS を
# 作り直さずに済むよう、同じファイルを少し待って送り直す。
R2_UPLOAD_ATTEMPTS = 3
R2_UPLOAD_RETRY_SEC = 15.0


def upload_mp3(mp3_path: Path, key: str, bucket: str, local: bool) -> None:
    """mp3 を R2 へ置く。一時的な失敗（429 等）は少し待ってやり直す。

    wrangler は Cloudflare の REST API を使うため、他の wrangler 実行と重なると
    `429: Too Many Requests` で exit=1 になる（2026-12-24 06:52 UTC の実測）。
    ここで諦めると台本と TTS を作り直すことになるので、REST API の一時的な
    失敗だけは同じファイルを送り直す（`R2_UPLOAD_ATTEMPTS` / `R2_UPLOAD_RETRY_SEC`）。
    """
    npx = shutil.which("npx") or shutil.which("npx.cmd") or "npx"
    cmd = [
        npx,
        "--yes",
        "wrangler@4",
        "r2",
        "object",
        "put",
        f"{bucket}/{key}",
        f"--file={mp3_path}",
        "--content-type=audio/mpeg",
        "--local" if local else "--remote",
    ]
    attempts = max(1, int(env("R2_UPLOAD_ATTEMPTS", str(R2_UPLOAD_ATTEMPTS))))
    wait_sec = max(0.0, float(env("R2_UPLOAD_RETRY_SEC", str(R2_UPLOAD_RETRY_SEC))))
    for attempt in range(1, attempts + 1):
        try:
            run_external(cmd, "upload_failed", timeout=300.0)
            return
        except GenerateError as err:
            if err.code != "upload_failed":
                raise
            if attempt >= attempts:
                # 何回送り直したかが管理画面の詳細（errorDetail）に残るようにしておく
                raise GenerateError(err.code, f"{err.detail}（{attempts}回試行）") from None
            wait = wait_sec * attempt
            print(
                f"[WARN] アップロードに失敗（{err.detail or err.code}）。"
                f"{wait:.0f} 秒後にやり直します（{attempt}/{attempts} 回目）"
            )
            time.sleep(wait)


def audio_manifest_payload(
    *,
    slot: str,
    mp3_key: str,
    mp3_path: Path,
    lines: list[dict],
    readings: dict[str, str] | None = None,
    duration_sec: float | None = None,
) -> dict:
    """`/internal/slot-audio` へ送る「音声と字幕の整合情報」。

    外部の比較ツール（mp3 の文字起こし × 字幕）が
    「どの行を・どんな文字で読ませたか」を引けるように、
    mp3 の実体（サイズ・sha256）と行ごとの TTS 文字を 1 つの JSON にする。
    行番号（`i`）は台本の並び（1 始まり）で、D1 `lines_json` と同じ順。
    """
    data = Path(mp3_path).read_bytes()
    tts_entries: list[dict] = []
    for index, line in enumerate(lines, start=1):
        spoken = tts_text(str(line.get("text") or ""), readings)
        if spoken:
            tts_entries.append({"i": index, "tts": spoken})
    payload: dict = {
        "slot": slot,
        "mp3Key": mp3_key,
        "sizeBytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "durationMs": int(round(max(0.0, float(duration_sec or 0.0)) * 1000)),
        "tts": tts_entries,
    }
    if readings:
        payload["readings"] = dict(readings)
    return payload


def record_audio_manifest(
    api: "InternalApi", *, slot: str, mp3_key: str, mp3_path: Path, lines: list[dict], readings, duration_sec
) -> None:
    """整合情報の記録。失敗しても配信は止めない（比較ツールが使えないだけ）。"""
    payload = audio_manifest_payload(
        slot=slot,
        mp3_key=mp3_key,
        mp3_path=mp3_path,
        lines=lines,
        readings=readings,
        duration_sec=duration_sec,
    )
    try:
        api.post("slot-audio", payload, timeout=120.0)
        print(
            f"[INFO] slot={slot} stage=manifest lines={len(payload['tts'])} "
            f"bytes={payload['sizeBytes']}"
        )
    except Exception as err:  # noqa: BLE001 — 記録の失敗で枠を落とさない
        print(f"[WARN] slot={slot} stage=manifest error={type(err).__name__}")


# =========================================================
# エントリポイント
# =========================================================


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="KIKI-MIMI の1枠を生成する（台本 → 音声 → R2 / D1）"
    )
    parser.add_argument(
        "--slot",
        help="対象枠 YYYY-MM-DDTHH:00 / YYYY-MM-DDTHH:30（JST）。省略時はサーバが未生成の一番早い枠（既定で 2 枠先）を返す",
    )
    parser.add_argument(
        "--from-meta", help="Gemini を使わず、この meta JSON から音声を作る（ローカル検証用）"
    )
    parser.add_argument(
        "--rebuild",
        metavar="SLOT",
        help="D1 slot_scripts の台本から音声だけを作り直す（mp3 自動削除後の復元用）",
    )
    parser.add_argument("--site-base-url", help="SITE_BASE_URL を上書き（既定: .env の値）")
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="本番 API との疎通（INTERNAL_TOKEN・UA 遮断）だけを確認する。生成しない",
    )
    parser.add_argument("--voicevox-url", help="VOICEVOX ENGINE の URL（既定: VOICEVOX_ENGINE_URL）")
    parser.add_argument(
        "--model",
        help=(
            "生成モデル（Gemini の既定: GEMINI_MODEL）。"
            "LLM_BACKEND=ollama のときは Ollama のモデル名（既定: OLLAMA_MODEL）"
        ),
    )
    parser.add_argument(
        "--prompt",
        help="プロンプトを直置きする（D1 の base_prompt を使わない。`{…}` は差し込む）",
    )
    parser.add_argument(
        "--prompt-file", help="直置きするプロンプトをこのファイルから読む（ローカル検証用）"
    )
    parser.add_argument(
        "--prompt-timeline",
        action="store_true",
        help="直置きのプロンプトにも行数・タイムコードの指示を足す（既定は足さない）",
    )
    parser.add_argument("--local-r2", action="store_true", help="wrangler r2 object put --local")
    parser.add_argument("--skip-upload", action="store_true", help="R2 への MP3 配置を行わない")
    parser.add_argument("--no-complete", action="store_true", help="/internal/complete-slot を呼ばない")
    parser.add_argument(
        "--no-manifest",
        action="store_true",
        help="/internal/slot-audio（音声と字幕の整合情報）を記録しない",
    )
    parser.add_argument("--dry-run", action="store_true", help="台本の生成・保存までで止める（音声なし）")
    parser.add_argument("--max-seconds", type=float, help="音声をこの秒数で打ち切る（ローカル検証用）")
    parser.add_argument("--workers", type=int, default=4, help="TTS の並列数（既定: 4）")
    parser.add_argument("--sample-rate", type=int, default=DEFAULT_SAMPLE_RATE)
    parser.add_argument("--voice-gain", type=float, default=1.0)
    parser.add_argument(
        "--no-speed-fix",
        action="store_true",
        help="実測が遅くても speedScale を自動で上げない（既定は自動調整する）",
    )
    parser.add_argument(
        "--retake-on-audio",
        action="store_true",
        help="音声化後の検査で発話量が足りなければ台本を作り直す（Gemini を最大 1 回多く呼ぶ）",
    )
    parser.add_argument("--llm-attempts", type=int, default=2, help="Gemini の試行回数（既定: 2）")
    parser.add_argument(
        "--force-retry",
        action="store_true",
        help="Gemini の枠が残り少なくても、会話量が足りない台本を作り直す（既定は 1 回目で進める）",
    )
    parser.add_argument(
        "--no-proofread",
        action="store_true",
        help="誤字脱字の機械修正もしない（PROOFREAD_MODE=off と同じ）",
    )
    parser.add_argument(
        "--proofread-mode",
        choices=("rules", "off"),
        default="",
        help=(
            "日本語チェックの強さ。rules=機械で直せる型だけ直す（既定・AI は使わない）／"
            "off=何もしない（--no-proofread と同じ・PROOFREAD_MODE でも指定できる）"
        ),
    )
    parser.add_argument(
        "--short-episodes",
        type=int,
        help="1 枠に入れるショートエピソードの本数（既定: 枠の 2 割弱を 5 分で割った数。30 分で 1 本）",
    )
    parser.add_argument(
        "--no-episodes",
        action="store_true",
        help="本編 + ショートの並びを使わず、従来どおり 15 分ずつの等分割で生成する",
    )
    parser.add_argument(
        "--no-short-fill",
        action="store_true",
        help="2 分以上あいた無言へショートエピソードを差し込まない（Gemini を最大 3 回節約）",
    )
    parser.add_argument(
        "--queue-lines",
        type=int,
        default=0,
        help=(
            "完全キュー型（時間指定なし）で 1 回に書く行目標。"
            "0 で通常（本番は 0 のまま）。デバッグは scripts/debug_track.py の --queue で使う"
        ),
    )
    parser.add_argument("--strict-validate", action="store_true", help="警告も NG として扱う")
    parser.add_argument("--work-dir", help="作業ディレクトリ（既定: .tmp/generate/<slot>）")
    parser.add_argument("--keep-work", action="store_true", help="作業ディレクトリを残す")
    parser.add_argument("--meta-out", help="正規化した meta をこのパスにも書き出す")
    parser.add_argument("--no-notify", action="store_true", help="Discord 通知を送らない")
    parser.add_argument(
        "--no-auto-stop",
        action="store_true",
        help="日次クォータ枯渇時の自動停止（maintenance_mode の切替）を行わない",
    )
    return parser.parse_args(argv)


def resolve_gemini_model(args: argparse.Namespace, api_key: str, slot: str) -> str:
    """Gemini のモデルを確定する（宛先が Gemini のときだけ通る）。

    self-check（同じジョブの前ステップ）が確定したモデルがあれば疎通 ping を 1 回節約し、
    日次上限（429 PerDay）に当たったモデルは候補から外す。無料枠の巡回位置も枠ごとに
    ずらす（同じ枠を作り直すと同じ順になる）。
    """
    requested = args.model or env("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    for name in env("GEMINI_MODEL_SKIP").split(","):
        name = name.strip()
        if name:
            mark_model_exhausted(name, "self-check で日次上限（429 PerDay）を検出")
    # 無料枠の配分: 巡回の開始位置を枠ごとにずらす。**疎通（probe）より先**に決める。
    # 以前は probe の後にリセットしていたため、probe は常にプールの先頭
    # （= gemini-3.5-flash-lite）から始まり、それだけで 1 日 48 回ぶん 3.5 に
    # 寄っていた（実測 167 回 / 3.1 は 95 回）。
    reset_gemini_pool_cursor(slot)
    if gemini_pool_enabled():
        pool = gemini_model_pool()
        print(
            f"[INFO] gemini pool={','.join(pool)} start={gemini_pool_start()}"
            f" ratio={gemini_quota_ratio():.2f}"
            f" cap={','.join(str(model_run_cap(name)) for name in pool)}"
        )
    # 本日の使用量（D1 `gemini_usage_daily`）が 90% に達したモデルは使わない
    # → 例: 3.5 が 450/500 になったら、その日は 3.1 だけで回る。
    apply_gemini_day_usage()
    resolved = env("GEMINI_MODEL_RESOLVED")
    if resolved and resolved in gemini_model_chain(requested) and not model_exhausted(resolved):
        # self-check（同じキー・同じジョブ）が確定したモデル。疎通 ping を 1 回節約する。
        model = resolved
        print(f"[INFO] gemini model={model}（self-check の疎通結果を再利用）")
    else:
        model, _version = probe_gemini_model(requested, api_key)
        print(f"[INFO] gemini model={model}")
    return model


def resolve_ollama_model(args: argparse.Namespace, api_key: str) -> str:
    """Ollama のモデルを決め、1 回だけ読み込んで疎通を確かめる。

    ここでモデルをメモリに載せておくと、分割生成の 2 回目以降で再ロードが起きない
    （作り溜めの速度に効く）。キーは使わない（`GEMINI_API_KEY` が無くても動く）。
    """
    model = ollama_model(getattr(args, "model", "") or "")
    resolved = ollama_ping(model)
    print(
        f"[INFO] llm backend=ollama model={model}（{resolved}）url={ollama_url()}"
        f" key={'あり' if api_key else '不要'}"
    )
    return model


def thin_raw_needs_rebuild(
    count: int, pace_min: int, attempt: int, attempts: int
) -> bool:
    """生成本体が薄すぎるとき、追記より全体の作り直しを優先するか。

    `pace_min` の 50% 未満（`TOP_UP_MIN_RAW_RATIO`）しか無い台本は、追記で
    埋めると追記のほうが本体より多くなり、別の話題が交互に混ざる（実測
    2026-12-15 のデバッグは本体 39 行・追記 159 行）。最後の試行だけは
    追記を許す（作り直しの機会が無いため）。
    """
    return (
        attempt < max(1, int(attempts))
        and int(count) < int(round(float(pace_min) * TOP_UP_MIN_RAW_RATIO))
    )


def queue_mode_lines(args: argparse.Namespace | None) -> int:
    """完全キュー型（時間指定なし）の行目標。0 なら通常の時間割りモード。

    `--queue-lines N` を付けたときだけ有効（デバッグは --queue。本番はサーバの
    `durationMode: "scenario"` で `scenario_min_lines()` が下限行数を返す）。
    """
    raw = getattr(args, "queue_lines", 0) if args is not None else 0
    return max(0, int(round(to_float(raw, 0.0))))


def scenario_duration_mode(config: dict) -> bool:
    """本番の完全キュー型（尺はシナリオ次第）で作るか。

    `/internal/next-slot-config` が `durationMode: "scenario"` を返したときだけ真。
    デバッグ（dryRun）と古いサーバは `fixed`（従来どおり時間ベース）。
    内容（時間帯・季節）は従来どおり `slot` / `timeOfDay` / `season` で渡される。
    """
    return str(config.get("durationMode") or "").strip().lower() == "scenario"


def scenario_min_lines(config: dict) -> int:
    """完全キュー型の下限行数（サーバの `minLines`。無ければ既定 100）。"""
    return max(20, int(round(to_float(config.get("minLines"), QUEUE_DEFAULT_LINES))))


def scenario_max_duration(config: dict) -> float:
    """完全キュー型の尺の安全上限（秒）。未設定は MAX_SCENARIO_DURATION_SEC。"""
    value = to_float(config.get("maxDurationSec"), MAX_SCENARIO_DURATION_SEC)
    return value if value > 0 else float(MAX_SCENARIO_DURATION_SEC)


def queue_block_plan(min_lines: int) -> tuple[int, int]:
    """完全キュー型の行目標を「小話ブロック」に割る（数往復で終わるのを防ぐ足場）。"""
    min_lines = max(20, int(min_lines))
    blocks = max(2, (min_lines + QUEUE_BLOCK_LINES - 1) // QUEUE_BLOCK_LINES)
    per_block = max(1, (min_lines + blocks - 1) // blocks)
    return blocks, per_block


def queue_mode_hint(min_lines: int, cast_size: int = 2) -> str:
    """完全キュー型（時間指定なし・1 回で書き切る）の指示。

    秒数・タイムコード・1 分あたりの行数を一切使わず、行数目標（緩め）と
    「会話を混乱させない作り方」だけを指定する。`t` は書かせず、機械側
    （`assign_queue_times()`）が並び順のまま時刻を割り当てる。

    D1 の base_prompt には時間前提の文面が残っているので、この欄で
    **秒数の指示は使わない**と明示して上書きする。さらに基底プロンプトの
    「1つの話題を 8 往復ほど」「短めで終わってよい」「1 グループ 10 分」や、
    「1グループを5〜25分とし」「そのグループで8分以上続ける」
    「季節の話題は15分に1回まで」（2026-12-17 追加）も打ち消す
    （実測: 3.1-flash-lite は基底の終了ルールに従い 38 行で終わった）。
    目標行数を小話ブロックに割り、各ブロックを 1 つの関連する小話として書かせる。
    `cast_size` は人数（既定 2）。1 人枠では独り言の指示に切り替える。
    """
    min_lines = max(20, int(min_lines))
    speakers = max(1, int(cast_size or 2))
    target = min_lines + max(10, int(round(min_lines * 0.2)))
    blocks, per_block = queue_block_plan(min_lines)
    if speakers == 1:
        turn_line = (
            "- 話し手は **1 人だけ**。独り言と店内の物音だけで書き、"
            "居ない相手への呼びかけ・電話の相手の台詞は書かない。"
        )
    else:
        turn_line = (
            f"- 話し手は **{speakers} 人だけ**を使い、基本は交互に話す"
            "（同じ話者が 2〜3 行続くのはかまわない。4 行以上続けない）。"
        )
    return "\n".join(
        [
            "",
            "",
            "【完全キュー型（時間指定なし・1 回で書き切る）】",
            "- この依頼では**時間で区切らない**。上の【タイムコード】や秒数"
            "（0〜…秒）、「1 分あたりの行数」「行の間隔○秒」「無言○秒」の指示は"
            "使わない（この欄の指示が優先）。",
            "- `lines[].t` と `se[].t` は**書かなくてよい**（書いても使わない。"
            "並び順のまま機械側が時刻を割り当てる）。lines と se は会話の順に並べる。",
            f"- 行数は **{min_lines} 行以上**（{target} 行前後を目安にする。上限は無い）。"
            f"話し手は {speakers} 人なので **約 {max(1, min_lines // max(1, speakers))} 往復**。"
            f"**{min_lines} 行に届くまで書き終えない**。"
            "出力は長くなってよい（上限は 65,536 トークン）。途中で要約・省略しない。",
            "- **上の基底プロンプトの次の指示は、この依頼では適用しない**:"
            "「1つの話題を8往復ほど続け」「行数の数字を名指しで合わせない」"
            "「時間は目安。収まるなら短めで終わってよい」「引き延ばしや冗長なやり取りは作らない」"
            "「1 グループの目安（導入→本題→オチ→余韻）」「別の話題へ切り替えてよいのは 1 グループで 1 回まで」"
            "「1グループを5〜25分とし」「そのグループで8分以上続ける」「季節の話題は15分に1回まで」"
            "「話題を増やして尺を埋めない」「同じ話題を同枠内で何度も繰り返さない」。"
            "この依頼では**行数が成果物**なので、数往復で締めずに目標行数まで会話を続ける。"
            "**グループごとにオチ・余韻で締める形にはしない**（1 本の会話として最後まで続ける）。"
            "時間の下限・上限（○分以上続ける・1 グループ○分）は使わない。",
            f"- 書き方: {min_lines} 行を **{blocks} ブロック（1 ブロック約 {per_block} 行）**に分ける。"
            "ブロックは台本の構造ではなく**行数の目安**で、各ブロックは独立した会話ではない。"
            f"同じ店・同じ席・同じ {speakers} 人のまま、軸の話題から連想でつながる"
            "小話を 1 つずつ進める（時間の跳び・場面転換・入退店・席の移動は入れない）。"
            "小話は前の話に出た物・言葉・感覚から連想して入り、無関係な話題へ飛ばさない。"
            "**ブロックの切れ目でも挨拶・お礼・まとめ・「それでは」「ではまた」で仕切らず、"
            "前の小話の最後の具体物に触れて次の小話へ続ける**（切れ目で会話を終わらせない）。"
            "終わりは会話の途中のまま。最後の台詞のあとに動作の効果音を 1〜2 個置いて間で終える"
            "（別れの挨拶・締めの総括・祈りは書かない。このブロックは次のブロックへそのまま続く）。",
            f"- **{min_lines} 行に届く前に会話を終わらせない・締めない・別れの挨拶を書かない。**"
            "書き終える前に `lines` 配列の個数を数え、"
            f"{min_lines} 個未満なら最後の小話を続けてから返す。",
            "- 「ありがとうございます」「そうですね」「なるほど」「失礼します」だけの"
            "短い相槌を単独行にしない（必ず具体的な内容や相手への質問を続ける）。"
            "短いお礼・別れの相槌のラリーで行数を増やさない。"
            "**「……」だけの行・行頭の「……」は使わない（機械側で削除される）**。",
            "- **1 つの場面・1 組のまま**、最初から最後まで書く。場面転換・時間の跳び・"
            "入退店の繰り返し・途中参加・席の移動を入れない。",
            "- この台本は長い配信の 1 ブロック（途中経過）。尺は次のブロックへ繋いで足す。",
            turn_line,
            "- 軸の話題（例: 窓際の席と朝の時間）は最後まで保つ。各ブロックの小話は"
            "軸の話題を深めるもので、**同じ話題を最初からやり直さない**。"
            "脱線しても相手の一言・店内の物から元の話へ戻る。",
            "- **役割を決めたら最後まで変えない**（相談する側・聞き役／設定を手伝う側）。"
            "途中で立場や役割を入れ替えない。",
            "- **中盤で会話を締めない**。別れ・退店の言葉（「失礼します」「お疲れ様」"
            "「お会計」「帰りましょう」「また明日」「お気をつけて」など）は"
            "中盤に 1 行も書かず、最後の 30 行にも書かない"
            "（退店する場面でも最後の挨拶は書かない。終わりは動作音と間で終える）。"
            "「また近いうちに」「そろそろ準備をしよう」で仕切らない。"
            "中盤で一度解散してから「そういえば、さっきの…」と**同じ話題を最初から"
            "やり直さない**（続きは同じ場のまま、直前の行への返事として書く）。",
            "- 1 行は 1〜2 文・"
            f"{LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字。1 文目で直前の行に必ず応答する。"
            "直前に自分が言った台詞と同じ内容・ほぼ同じ言い回しを繰り返さない。",
            "- 最後の 10 行も本編と同じ温度の具体的な雑談にし、早めに締めの空気にしない。"
            "感想の総括（いい時間／贅沢／余裕／心地よい）・時間の価値づけ・"
            "明日や次回への祈りや約束（「穏やかな一日に」「また来よう」）は書かない。"
            "別れの挨拶（「良い一日を」「お気をつけて」"
            "「失礼します」「ありがとうございました」「またね」など）は書かない。"
            "退店する場面でも同じ。最後の台詞は話の途中の具体的な一言"
            "（感想・気づいた事実・つぶやき）で終え、質問・同意を求める形"
            "（「〜ですか」「〜よね」「〜かな」）にはしない"
            "（「……そうですね」「では、また」で終えない）。",
            "- 効果音は台詞で起きた出来事（置く・落とす・めくる・鳴る）に対応させ、"
            "置く間隔は不規則にする（等間隔に並べない）。同じ sound には同じ意味の label を付け、"
            "直前に台詞に無い動作の音を結果だけ置かない。",
            "- 出力は JSON のまま、lines と se を最後まで省略せずに返す（途中で切らない）。",
            f"- 【最重要】`lines` 配列は **{min_lines} 個以上**。"
            f"{blocks} 個の小話を 1 つも省略せず最後の小話まで書き、"
            f"{min_lines} 行未満のまま JSON を閉じるのは失敗（契約違反）。",
        ]
    )


def queue_retry_hint(
    count: int, min_lines: int, blockers: list[str] | None = None
) -> str:
    """完全キュー型で行数が目標に届かなかったときの再指示（追記ではなく書き直し）。

    `blockers` は `script_quality_blockers()` が返した崩れの説明（セリフ本文は
    含まない）。渡されたときは、その崩れも直すよう名指しする。
    """
    min_lines = max(20, int(min_lines))
    target = min_lines + max(10, int(round(min_lines * 0.2)))
    blocks, per_block = queue_block_plan(min_lines)
    done_blocks = max(0, min(blocks, int(count) // max(1, per_block)))
    remaining_blocks = max(1, blocks - done_blocks)
    parts = [
        "",
        "",
        "【再指示（前回の出力は作り直しが必要）】",
        f"- 前回は {int(count)} 行でした（{blocks} ブロック中 約 {done_blocks} ブロックで終了）。"
        f"今回は **{min_lines} 行以上**（{target} 行前後）書くこと。"
        f"**{min_lines} 行に届く前に終わらせるのは失敗**。",
        f"- {min_lines} 行を **{blocks} ブロック（約 {per_block} 行ずつ）**に分け、"
        "同じ店・同じ席・同じ 2 人のまま、軸の話題から連想する小話を 1 ブロック 1 つ進める。"
        f"**残り {remaining_blocks} ブロックも省略せず、{blocks} ブロック全部書く**。"
        "ブロックは行数の目安で、各ブロックは独立した会話ではない。"
        "**ブロックの切れ目でも挨拶・お礼・まとめ・「それでは」「ではまた」で仕切らず、"
        "前の小話の最後の具体物に触れて次の小話へ続ける**（切れ目で会話を終わらせない）。",
        "- 数往復で締めず、直前の行への返事を重ねて目標行数に届くまで往復を増やす。",
        "- 「ありがとうございます」「そうですね」「なるほど」だけの短い相槌を"
        "単独行にしない（具体的な内容や質問を続ける）。"
        "**「……」だけの行で行数を増やさない（機械側で削除される）**。",
        f"- 書き終える前に lines 配列の個数を数え、{min_lines} 個未満なら書き足す。",
        "- 最後の締めは動作の効果音と間だけにし、その前の 5 行は具体の会話を続ける。"
        "別れの挨拶（「失礼します」「お疲れ様」「お気をつけて」「また明日」など）と"
        "退店・会計の言葉は中盤に 1 行も書かない（最後の 30 行にも書かない）。"
        "終わりは【終わり方（場面転換）】の動作音と間で締める。",
        "- 同じ話題のやり直し・別の組・途中での場面転換・退店の繰り返し・同じ台詞の言い直しは入れない。",
        "- 役割（相談する側・聞き役）は最後まで入れ替えず、"
        "中盤で解散・退店の言葉を出さない。",
    ]
    if blockers:
        parts.append(f"- 前回の崩れ: {' / '.join(blockers)}")
    parts.append(f"- 【最重要】`lines` 配列は **{min_lines} 個以上**。{min_lines} 行未満のまま JSON を閉じない。")
    parts.append("- `lines[].t` と `se[].t` は書かなくてよい（並び順だけ）。")
    return "\n".join(parts) + "\n"


QUEUE_CONTINUE_MAX_ROUNDS = 3  # 追記で伸ばす最大の回数（1 枠あたり）
QUEUE_CONTINUE_MIN_GAIN = 8  # 追記 1 回でこれ未満しか増えないなら打ち切る
QUEUE_CONTINUE_TAIL_LINES = 8  # 続きを書かせるときに渡す「直前の台本の末尾」の行数
QUEUE_CONTINUE_TAIL_CHARS = 120  # 1 行を渡すときの上限（長すぎる行でプロンプトを太らせない）


def queue_continue_goal(prev_count: int, min_lines: int) -> int:
    """完全キュー型の追記 1 回で頼む「追加の行数」（不足ぶん＋余裕）。

    モデルは頼んだ本数の 8 割前後しか返さない（実測）ため、不足ぶんに 2 割を足す。
    最低でも 12 行は頼む（1〜2 往復だけ足して終わるのを防ぐ）。
    """
    shortfall = max(0, int(min_lines) - int(prev_count))
    if shortfall <= 0:
        return 0
    return shortfall + max(12, int(round(shortfall * 0.2)))


def queue_continue_prompt(lines: list[dict], min_lines: int) -> str:
    """完全キュー型で行数が足りないとき、**続きの追加ぶんだけ**を頼む指示。

    作り直し（`queue_retry_hint()`）は 1 回の呼び出しで目標行数を書かせ直すため、
    モデルが途中で締めて 100〜150 行で止まる限り何度でも同じ結果になる。
    ここでは直前の台本の末尾を渡し、その続きを必要な行数だけ書かせる。
    秒数・タイムコードは使わない（`t` は機械側が割り当てる）。
    """
    items = [line for line in (lines or []) if isinstance(line, dict)]
    count = len(items)
    min_lines = max(20, int(min_lines))
    shortfall = max(0, min_lines - count)
    ask = queue_continue_goal(count, min_lines)
    parts = [
        "",
        "",
        "【追記（前回の続きを書く）】",
        f"- 前回は {count} 行でした。目標は {min_lines} 行なので **{shortfall} 行足りません**。",
        f"- 今回は**追加の {ask} 行だけ**を返す（前回の行は書かない・繰り返さない）。",
        "上の【完全キュー型】の行数契約は「前回ぶん＋今回の追加ぶん」で満たすものとして読み替える"
        f"（今回は追加の {ask} 行だけでよい）。",
        '- 出力は JSON で `{"lines":[...],"se":[...]}` だけを返す'
        "（`sceneNote` / `cast` / `attributes` は書かない。前回のものを使う）。",
        "- 1 行目は下の「直前の台本の末尾」の最後の行に、具体的な内容で応答して会話を続ける"
        "（挨拶・お礼・まとめ・「それでは」「ではまた」で始めない・締めない）。",
        "- 中盤なので別れ・退店の言葉（「失礼します」「お疲れ様」「お会計」「帰りましょう」"
        "「また明日」「お気をつけて」など）を書かない。最後の 30 行にも書かない。"
        "終わりは締めの挨拶を書かず、会話の途中のまま動作の効果音と間で終える。",
        "- 同じ店・同じ席・同じ 2 人のまま、直前の小話から連想でつながる小話を続ける。"
        "途中の場面転換・時間の跳び・入退店・席の移動・途中参加・別の組は入れない。",
        "- 話し手は 2 人だけ、基本は交互。同じ話者が 2〜3 行続くのはかまわない"
        "（4 行以上続けない）。",
        "- 同じ話題を最初からやり直さない。役割（相談する側・聞き役）を入れ替えない。",
        f"- 1 行は 1〜2 文・{LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字。1 文目で直前の行に応答する。",
        "- 「ありがとうございます」「そうですね」「なるほど」「失礼します」だけの短い相槌を"
        "単独行にしない。**「……」だけの行で行数を増やさない**。",
        "- `lines[].t` と `se[].t` は書かなくてよい（並び順のまま機械側が時刻を割り当てる）。",
        f"- 【最重要】`lines` 配列は **{ask} 個以上**。要約・省略をせず、JSON を最後まで閉じる。",
    ]
    tail: list[str] = []
    for item in items[-max(1, QUEUE_CONTINUE_TAIL_LINES):]:
        text = " ".join(str(item.get("text") or "").split())
        if not text:
            continue
        tail.append(f"{item.get('speaker_id')}: {text[:QUEUE_CONTINUE_TAIL_CHARS]}")
    if tail:
        parts.append("")
        parts.append("【直前の台本の末尾（この続きから書く）】")
        parts.append("\n".join(tail))
    return "\n".join(parts)


def append_continued_lines(meta: dict, cont: dict) -> tuple[dict, int]:
    """完全キュー型の追記（`queue_continue_prompt()` の返り）を台本の末尾へ足す。

    返りは `(まとめた meta, 足した行数)`。`cont` の `sceneNote` / `cast` /
    `attributes` は使わない（最初の生成のものを保つ）。`lines[].t` は消して
    並び順だけ残し、`se[].t` も消す（続きの音は会話の順に均等へ置き直す）。
    空の行・「……」だけの行は足さない（`normalize_meta()` でも落ちるが、
    足した行数として数えない）。
    """
    base_lines = [line for line in (meta.get("lines") or []) if isinstance(line, dict)]
    added: list[dict] = []
    for item in (cont.get("lines") or []):
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        line = {key: value for key, value in item.items() if key != "t"}
        line["text"] = text
        added.append(line)
    base_se = [item for item in (meta.get("se") or []) if isinstance(item, dict)]
    added_se = [
        {key: value for key, value in item.items() if key != "t"}
        for item in (cont.get("se") or [])
        if isinstance(item, dict)
    ]
    out = dict(meta)
    out["lines"] = base_lines + added
    out["se"] = base_se + added_se
    return out, len(added)


def continue_queue_raw(
    raw: dict,
    prompt: str,
    model: str,
    api_key: str,
    min_lines: int,
    max_rounds: int = QUEUE_CONTINUE_MAX_ROUNDS,
) -> tuple[dict, str]:
    """完全キュー型の生成が行数に届かないとき、続きを追記で頼んで伸ばす。

    `prompt` は台本の作り方（cast・属性・NG ワード・完全キュー型の指示）を含む
    土台のプロンプト。`queue_continue_prompt()` を足して呼ぶ。1 回で目標に
    届いたとき・伸びが `QUEUE_CONTINUE_MIN_GAIN` 未満のとき・呼び出しの枠が
    尽きたときは止める。返り値は `(まとめた raw, 実際に使った model)`。
    """
    merged = raw if isinstance(raw, dict) else {}
    count = len([line for line in (merged.get("lines") or []) if isinstance(line, dict)])
    rounds = 0
    while count < int(min_lines) and rounds < max(0, int(max_rounds)):
        if gemini_slot_budget_exhausted():
            print(
                "[WARN] 完全キュー型: 追記を止めます（この枠の呼び出しが上限"
                f" {gemini_slot_max_calls()} 回に達しました・lines={count}/{min_lines}）"
            )
            break
        rounds += 1
        lines = [line for line in (merged.get("lines") or []) if isinstance(line, dict)]
        try:
            cont, model = call_gemini_any(
                prompt + queue_continue_prompt(lines, min_lines), model, api_key
            )
        except GenerateError as err:
            if err.code in LLM_ABORT_CODES:
                raise
            print(
                f"[WARN] 完全キュー型: 追記 {rounds} 回目に失敗（{err.code}）。"
                f"ここまでの {count} 行で続けます"
            )
            break
        merged, added = append_continued_lines(merged, cont)
        count += added
        print(
            f"[INFO] 完全キュー型: 追記 {rounds} 回目 lines=+{added}"
            f"（{count}/{min_lines}）"
        )
        if added < QUEUE_CONTINUE_MIN_GAIN:
            print(
                f"[WARN] 完全キュー型: 追記で {added} 行しか増えませんでした"
                f"（{QUEUE_CONTINUE_MIN_GAIN} 行未満）。追記を止めます"
            )
            break
    return merged, model


def queue_layout_duration(
    lines: list[dict],
    voices: dict[str, dict] | None = None,
    max_duration: float = DEFAULT_SCENARIO_SPAN_SEC,
) -> float:
    """完全キュー型の台本（秒数の指定なし）から、自然な尺を決める。

    `t` を指定させないので、行数と発話の見積もり（`estimate_line_sec()`）に
    間の目安を足して尺にする。長い無言を作らず、枠の尺は上限として使う。
    """
    items = [line for line in (lines or []) if isinstance(line, dict)]
    cap = float(max_duration) if max_duration else DEFAULT_SCENARIO_SPAN_SEC
    if not items:
        return round(max(60.0, min(cap, DEFAULT_SCENARIO_SPAN_SEC)), 2)
    speech = sum(estimate_line_sec(line, voices) for line in items) * 1.08
    gaps = max(0, len(items) - 1) * QUEUE_GAP_MEAN_SEC
    # `lay_out_timeline()` と同じ式で、最初の行の前の余白（尺の 0.5%・最大 10 秒）と
    # 末尾の余韻（`RAW_END_TAIL_SEC` 1.5 秒）を自然尺に含める。退店シーケンス
    # （`exit_sequence`）は公開イベントから落ちるので尺には数えない。
    base = speech + gaps + RAW_END_TAIL_SEC
    lead = min(10.0, base * 0.005)
    natural = base + lead
    return round(max(60.0, min(cap, natural)), 2)


def assign_queue_times(raw: dict, duration: float) -> dict:
    """完全キュー型の出力（`t` なしの並び順）へ仮の `t` を置く。

    モデルには秒数を書かせない。`normalize_meta()` は `t` で並べ替え・区間の
    判定をするため、**並び順を保ったまま** 0〜duration へ均等に置いて渡す
    （最終的な時刻は `normalize_meta()` 内の `lay_out_timeline()` が決める）。
    `se` に時刻らしい値が入っていれば、その比率を保って会話の途中へ置く。
    """
    out = dict(raw)
    span = max(1.0, float(duration))
    raw_lines = raw.get("lines") if isinstance(raw.get("lines"), list) else []
    lines = [item for item in raw_lines if isinstance(item, dict)]
    line_step = span / max(1, len(lines) + 1)
    out["lines"] = [
        dict(item, t=round(line_step * (index + 1), 2))
        for index, item in enumerate(lines)
    ]
    raw_se = raw.get("se") if isinstance(raw.get("se"), list) else []
    se_items = [item for item in raw_se if isinstance(item, dict)]
    given = [to_float(item.get("t"), -1.0) for item in se_items]
    top = max(given) if given else -1.0
    if se_items and top > 0:
        out["se"] = [
            dict(
                item,
                t=round(
                    min(span - 1.0, max(1.0, (max(0.0, value) / top) * span)), 2
                ),
            )
            for item, value in zip(se_items, given)
        ]
    else:
        se_step = span / max(1, len(se_items) + 1)
        out["se"] = [
            dict(item, t=round(se_step * (index + 1), 2))
            for index, item in enumerate(se_items)
        ]
    return out


def resolve_meta_raw(
    args: argparse.Namespace,
    config: dict,
    work: Path,
    extra_hint: str = "",
    api_key: str | None = None,
) -> tuple[dict, str, tuple[float, float] | None]:
    """実験モード（`SCENARIO_RAW_MODE`）の台本生成。

    `resolve_meta()` から委譲される。プロンプトは `scripts/prompt_raw.txt`
    （`--prompt` / `--prompt-file` があればそちら）を使い、分割・追記・
    行数作り直し・品質ゲート（`script_quality_blockers()`）・`validate_meta.py`
    は回さない。1 回の呼び出しで最後まで書かせ、尺は台本から逆算（完全キュー型）
    または枠の尺のまま（固定尺）にする。

    例外は保存前のハードゲート `raw_quality_blockers()` だけで、機械で確実に
    分かる 3 型（同じ話者 3 行以上・ト書き 2 行以上・末尾の途切れ）に当たった
    ときは **1 枠 1 回だけ** 再指示を足して作り直す（2026-12-24 の 114 枠では
    2 枠＝約 2% が該当）。作り直せないときは WARN を残してそのまま返す。

    デバッグの指定はプロンプトへ渡す: `--minutes` の尺（行数の目安）、
    `--members` の人数（cast 全員が発言）、`--theme` のお題、
    `--queue-lines` の行目標、直置きプロンプトと `--prompt-timeline` の補足。
    """
    meta_path = work / "meta.json"
    profile = scene_profile_for(config)
    voices = voice_map(config)
    cast_members = [
        member for member in (config.get("cast") or []) if isinstance(member, dict) and member.get("id")
    ]
    phone_slot = len(cast_members) == 1
    slot_duration = to_float(args.max_seconds, 0.0) or to_float(
        config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC
    )
    scenario_mode = scenario_duration_mode(config)
    # 完全キュー型の行目標: デバッグの `--queue-lines`、本番は `minLines`。
    # プロンプトの【長さと分量】へ渡し、尺は行数から逆算する。
    queue_lines = queue_mode_lines(args) or (scenario_min_lines(config) if scenario_mode else 0)

    if args.from_meta:
        meta = normalize_meta_raw(load_meta_file(Path(args.from_meta)), config, args.max_seconds)
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        print("[INFO] raw モード: --from-meta（整形のみ・検証なし）")
        return meta, "manual", None

    base_override = prompt_override_text(args)
    if base_override:
        # 直置きでもデバッグの指定（行数・タイムコード補足の有無・完全キュー型の
        # 行目標）を反映する。補足は `--prompt-timeline`（デバッグ画面の既定 ON）の
        # ときだけ足し、完全キュー型では秒数の補足を出さず行目標だけを足す。
        prompt = build_prompt(
            config,
            include_timeline=bool(getattr(args, "prompt_timeline", False)) and not queue_lines,
            duration=slot_duration,
            base=base_override,
        )
        if queue_lines:
            cast_size = len(
                [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
            ) or 2
            prompt += queue_mode_hint(queue_lines, cast_size)
        print(f"[INFO] raw モード: 直置きプロンプト（{len(prompt)} 文字・1 回生成・検証なし）")
    else:
        prompt = build_raw_prompt(config, slot_duration, queue_lines)
        print(
            f"[INFO] raw モード: {RAW_PROMPT_FILE.name}（{len(prompt)} 文字"
            "・D1 の base_prompt は使わない・1 回生成・検証なし）"
        )

    api_key = llm_api_key(api_key)
    if llm_backend_is_ollama():
        model = resolve_ollama_model(args, api_key)
    else:
        model = resolve_gemini_model(args, api_key, str(config.get("slot") or args.slot or ""))

    attempts = max(1, args.llm_attempts)
    last_error: GenerateError | None = None
    # raw のハードゲートで作り直したか（1 枠 1 回だけ。`raw_quality_blockers()`）。
    gate_retried = False
    for attempt in range(1, attempts + 1):
        try:
            raw = generate_raw_meta(
                prompt,
                model,
                api_key,
                slot_duration,
                extra_hint,
                [(0.0, round(slot_duration, 2), "major", 1, 1)],
                cast_size=len(config.get("cast") or []),
                profile=profile,
            )
        except GenerateError as err:
            # API エラー・JSON 不正は同じプロンプトでやり直す（プロンプトは変えない）。
            last_error = err
            if err.code in LLM_ABORT_CODES or attempt >= attempts:
                raise
            if gemini_outage_exhausted(err):
                # 全モデル 5xx は `call_gemini_any()` が予算の範囲で待ち直したうえでの
                # 失敗（2026-12-22T01:02 の 503）。ここで同じだけ待つと時間と予算を
                # 二重に使うので、やり直さず failed 記録・通知に回す。
                raise
            print(f"[WARN] raw 生成に失敗（{err.code}）。{attempt}/{attempts} 回目をやり直します")
            time.sleep(3 * attempt)
            continue

        raw_lines = [item for item in (raw.get("lines") or []) if isinstance(item, dict)]
        # 秒数はモデルに書かせない（書かれていても捨てて、並び順だけを使う）。
        raw = {
            **raw,
            "lines": [{k: v for k, v in item.items() if k != "t"} for item in raw_lines],
            "se": [
                {k: v for k, v in item.items() if k != "t"}
                for item in (raw.get("se") or [])
                if isinstance(item, dict)
            ],
        }
        # ナレーション調の塊は尺を逆算する前に落とす（残した行数で duration を
        # 決めるため。normalize_meta_raw() の後半トリムだけで落とすと、消した行の
        # ぶん尺だけが残って行間が間延びする）。
        raw, narration_removed = trim_raw_narration(raw)
        if narration_removed:
            print(f"[INFO] raw ナレーション調トリム: {narration_removed} 行を落としました")
        raw_lines = [item for item in (raw.get("lines") or []) if isinstance(item, dict)]
        # 完全キュー型: 1 ブロックが短すぎる（目標の 7 割未満）ときは、丸ごと
        # 書き直さず続きの追加ぶんだけを追記で頼む。実測 2026-12-17 のデバッグで
        # 100 行目標に対して 39 行（331 秒）で終わり、下限 70 行を下回った。
        if queue_lines:
            line_count = len(raw_lines)
            floor = raw_queue_floor(queue_lines)
            if line_count < floor:
                print(
                    f"[INFO] raw 完全キュー型: lines={line_count}/{queue_lines}"
                    f"（下限 {floor} 行未満）。続きを追記で伸ばします"
                )
                raw, model = continue_queue_raw(
                    raw,
                    prompt,
                    model,
                    api_key,
                    queue_lines,
                    max_rounds=RAW_QUEUE_CONTINUE_MAX_ROUNDS,
                )
                # 追記でもナレーション調が続いた場合に備えて、もう一度落とす。
                raw, narration_removed = trim_raw_narration(raw)
                if narration_removed:
                    print(
                        "[INFO] raw ナレーション調トリム: 追記から"
                        f" {narration_removed} 行を落としました"
                    )
                raw_lines = [
                    item for item in (raw.get("lines") or []) if isinstance(item, dict)
                ]
        if scenario_mode or queue_lines:
            # 完全キュー型（デバッグの --queue も含む）は時間の指定が無いので、
            # 枠の尺（--minutes）ではなく安全上限（maxDurationSec）を行数から逆算した
            # 尺の上限にする（実測: 15 分の上限のままだと 200 行が 4.5 秒/行に潰れる）。
            cap = scenario_max_duration(config)
            if args.max_seconds:
                cap = min(cap, float(args.max_seconds))
            duration = queue_layout_duration(raw_lines, voices, max_duration=cap)
            mode_label = "尺は台本から逆算"
        else:
            duration = slot_duration
            mode_label = "尺は枠のまま"
        raw = assign_queue_times(raw, duration)
        meta = normalize_meta_raw(raw, config, duration)
        meta = raw_lay_out(meta, duration, voices=voices, phone=phone_slot)
        meta = raw_block_boundaries(meta, duration)
        # 保存前のハードゲート（`raw_quality_blockers()`）。`validate_meta.py` と
        # `script_quality_blockers()` は回さないが、プロンプトで禁じている型の
        # うち機械で確実に分かるもの（同じ話者 3 行以上・ト書き 2 行以上・末尾の
        # 途切れ）だけは、1 枠 1 回に限って作り直す。作り直せないとき
        # （試行回数の残りが無い・クォータが苦しい）は WARN を残して配信する
        # （raw は「枠を落とさない」方針。ログと日次レポートの見張りで追う）。
        blockers = [] if gate_retried else raw_quality_blockers(meta)
        if blockers and attempt < attempts and (
            llm_backend_is_ollama() or not gemini_quota_tight()
        ):
            gate_retried = True
            print(
                f"[WARN] raw 品質ゲート: {' / '.join(blockers)}。"
                f"作り直します（{attempt}/{attempts} 回目）"
            )
            extra_hint = extra_hint + raw_quality_retry_hint(blockers)
            time.sleep(3 * attempt)
            continue
        if blockers:
            print(
                f"[WARN] raw 品質ゲート: {' / '.join(blockers)}"
                "（作り直しません: 試行回数の残りが無い／クォータが苦しい）"
            )
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        print(
            f"[INFO] raw 台本 lines={len(meta.get('lines') or [])}"
            f" se={len(meta.get('se') or [])} duration={duration:.0f}s"
            f"（{mode_label}・検証なし）"
        )
        return meta, "llm", None

    raise last_error or GenerateError("gemini_failed")


def resolve_meta(
    args: argparse.Namespace,
    config: dict,
    work: Path,
    extra_hint: str = "",
    api_key: str | None = None,
) -> tuple[dict, str, tuple[float, float] | None]:
    """meta を用意して検証する（Gemini 生成 or --from-meta）。

    `extra_hint` は TTS 後の検査（--retake-on-audio）から渡す作り直しの指示。
    `api_key` を渡すと `GEMINI_API_KEY` の代わりにそれを使う（デバッグの台本生成が
    `.env` の開発用キーで走らせるため）。戻り値の 3 つ目は「お題を持つ範囲」
    `(start, end)`（お題の無い枠・`--from-meta` は None）。

    実験モード（`SCENARIO_RAW_MODE`・既定 ON）では `resolve_meta_raw()` へ委譲する
    （検証・修復・追記なし。`SCENARIO_RAW_MODE=0` で従来の全工程へ戻る）。
    """
    if scenario_raw_mode():
        return resolve_meta_raw(args, config, work, extra_hint=extra_hint, api_key=api_key)
    meta_path = work / "meta.json"
    prompt_config = config.get("config") or {}
    ng_words = prompt_config.get("ngWords")
    # slot_scripts.source に残す生成元（差し込み枠は後から監査できるようにする）
    plan_kind = str((config.get("plan") or {}).get("kind") or "")
    generated_source = "theme" if plan_kind == "theme" else "script" if plan_kind == "script" else "llm"
    slot_duration = to_float(args.max_seconds, 0.0) or to_float(
        config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC
    )
    duration = slot_duration
    # 検査（警告）と追記の判断は、どちらも自然なペース（normal は 1 行 7.5〜9 秒）の
    # 目安を使う。旧 `density_target()`（30 分 310〜340 行）は 4〜8 秒時代の詰めた
    # 目安で、5.5〜8.5 秒へ移したあとに 200〜240 行の正常な台本まで「310 行未満」と
    # 警告していた。310 行は「ほぼ無音」の判定（`is_thin_script()`）にだけ残す。
    profile = scene_profile_for(config)
    # 完全キュー型は時間で区切らず、行数の下限だけで判定する。
    #   - デバッグ: `--queue-lines N`（`scripts/debug_track.py --queue`）
    #   - 本番: サーバの `durationMode: "scenario"`（尺はシナリオ次第。下限は `minLines`）
    # どちらでもないときは、今までどおり時間の目安（`pace_min`）を使う。
    scenario_mode = scenario_duration_mode(config)
    queue_lines = queue_mode_lines(args) or (scenario_min_lines(config) if scenario_mode else 0)
    pace_min, pace_max = pacing_target(duration, profile)
    min_lines = queue_lines if queue_lines else pace_min
    cast_gender = cast_gender_arg(config)
    voices = voice_map(config)
    phone_slot = is_phone_slot(config)

    def write_and_validate(meta: dict) -> dict:
        meta_path.write_text(
            json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        validate_meta_file(
            meta_path,
            ng_words,
            strict=args.strict_validate,
            min_lines=min_lines,
            cast_gender=cast_gender,
            phone=phone_slot,
            profile=profile,
        )
        return meta

    if args.from_meta:
        meta = normalize_meta(load_meta_file(Path(args.from_meta)), config, args.max_seconds)
        return write_and_validate(meta), "manual", None

    api_key = llm_api_key(api_key)
    if llm_backend_is_ollama():
        # 後付けのバイパス: 宛先がローカルの Ollama のときは、モデル一覧・無料枠の配分・
        # `GEMINI_MODEL_RESOLVED` を使わない（Gemini 側の手順は resolve_gemini_model に残す）。
        model = resolve_ollama_model(args, api_key)
    else:
        model = resolve_gemini_model(args, api_key, str(config.get("slot") or args.slot or ""))
    # 枠を「本編 + ショートエピソード」の並びへ分ける（同じ枠なら毎回同じ並び）。
    # --no-episodes のときは従来の 15 分等分割へ戻せるようにしておく。
    if queue_lines:
        # 完全キュー型: 時間で区切らず、1 回の呼び出しで最後まで書く（範囲の境目で
        # 締めてしまう「会話のやり直し」を作らない）。
        episode_list = [(0.0, round(duration, 2), "major", 1, 1)]
        print(
            f"[INFO] 完全キュー型: 時間分割なし・1 回生成"
            f"（目標 {queue_lines} 行以上・追記なし）"
        )
    elif getattr(args, "no_episodes", False):
        windows = chunk_windows(duration)
        episode_list = [
            (start, end, "major", index, len(windows))
            for index, (start, end) in enumerate(windows, 1)
        ]
    else:
        episode_list = episode_plan(
            duration,
            str(config.get("slot") or args.slot or ""),
            getattr(args, "short_episodes", None),
        )
    # お題（slot_plans.kind='theme'）を持つ枠は、その範囲を戻り値で返す（お題を
    # 分割しないので枠全体。台本を直置きした枠・お題なしの枠は None）。
    plan_config = prompt_config
    theme = str(plan_config.get("theme") or "").strip()
    script_text = str(plan_config.get("scriptText") or "").strip()
    topic_window: tuple[float, float] | None = None
    if theme and not script_text:
        topic_window = (0.0, float(duration))
    # 直置きプロンプト（`--prompt` / `--prompt-file`）があれば、D1 の base_prompt は使わない。
    # 貼った本文が出力契約を持つ前提なので、行数・秒数の補足は既定で足さない
    # （`--prompt-timeline` を付けたときだけ足す）。
    base_override = prompt_override_text(args)
    if base_override:
        print(f"[INFO] prompt=直置き（{len(base_override)} 文字・D1 の base_prompt は使わない）")
        include_timeline = len(episode_list) <= 1 and bool(
            getattr(args, "prompt_timeline", False)
        )
    else:
        include_timeline = len(episode_list) <= 1
    if queue_lines:
        # 完全キュー型は秒数を渡さない（`timeline_hint()` を足さず、
        # `queue_mode_hint()` で D1 のテンプレートの時間指定も上書きする）。
        include_timeline = False
    prompt = build_prompt(
        config,
        include_timeline=include_timeline,
        duration=duration,
        base=base_override or None,
    )
    if queue_lines:
        cast_size = len(
            [m for m in (config.get("cast") or []) if isinstance(m, dict) and m.get("id")]
        ) or 2
        prompt += queue_mode_hint(queue_lines, cast_size)
    # 場面転換の型（`{ending_type}`）をログに残す（どの型で作ったかを追えるように）。
    # テンプレートが `{ending_type}` を持たない（旧プロンプト）ときは出さない。
    if "{ending_type}" in str(prompt_config.get("basePrompt") or ""):
        ending_kind = ending_type_for_config(config)
        print(
            f"[INFO] 場面転換の型: {ending_kind}"
            f"（{ENDING_TYPES[ending_kind]['label']}）"
        )
    if len(episode_list) > 1:
        short_total = sum(
            1 for segment in episode_list if len(segment) > 2 and segment[2] == "short"
        )
        print(
            f"[INFO] gemini episodes={len(episode_list)}"
            f"（本編 {len(episode_list) - short_total} + ショート {short_total} /"
            f" {duration / 60:.0f} 分）"
        )
        for segment in episode_list:
            print(
                f"[INFO]   {segment[2]:5s} {segment[0]:7.0f}-{segment[1]:7.0f}"
                f"（{segment[3]}/{segment[4]}）"
            )

    last_error: GenerateError | None = None
    attempts = max(1, args.llm_attempts)
    dense_hint = extra_hint
    base_hint = extra_hint
    # 締めの崩れ（別れの挨拶の寄せ集め等）で作り直すのは 1 枠 1 回まで
    quality_retried = False
    # 検証は通ったが行数・会話量が足りない meta。次の試行が契約エラーで落ちても、
    # 「無音の枠」よりは「薄いが成立している枠」を配信する（D1 の 11:00 失敗対策）。
    best_valid: tuple[dict, int, float] | None = None
    for attempt in range(1, attempts + 1):
        # 完全キュー型は「別モデルが枯渇した」だけで止めない（使えるモデルが
        # 残っていれば書き直せる）。通常は従来どおり `gemini_quota_tight()`。
        quota_stop = (
            not gemini_retry_available() if queue_lines else gemini_quota_tight()
        )
        if (
            attempt > 1
            and best_valid is not None
            and not getattr(args, "force_retry", False)
            and (
                quota_stop
                or gemini_slot_budget_left()
                < len(episode_list) + TOP_UP_RESERVE_CALLS
            )
        ):
            # 枠が残り少ない／全部作り直すと枠を超えそうなときは、1 回目の台本で進める。
            # （作り直しは 6 範囲ぶん＝10 回前後の呼び出しを追加で使うため。追記の
            # 確保枠 `TOP_UP_RESERVE_CALLS` も残す）
            print(
                "[WARN] Gemini の枠が残り少ないため、作り直しを止めて"
                "今の台本で進めます（無料枠を枯らさないため）"
            )
            log_gemini_usage("script")
            break
        try:
            raw = generate_raw_meta(
                prompt,
                model,
                api_key,
                duration,
                dense_hint,
                episode_list,
                cast_size=len(config.get("cast") or []),
                profile=profile,
            )
            if queue_lines:
                # 完全キュー型: 行数が目標に届かないときは、丸ごと書き直す前に
                # 「続きの追加ぶんだけ」を追記で頼んで伸ばす（`continue_queue_raw()`）。
                # 作り直しは 1 回で 200 行を書かせ直すため、モデルが途中で締めて
                # 100〜150 行で止まると何度でも同じ行数に戻る（尺不足の主因）。
                raw, model = continue_queue_raw(
                    raw, prompt, model, api_key, queue_lines
                )
                # 完全キュー型: モデルは `t` を書かない（並び順だけ）。行数から自然な尺を
                # 逆算し、並び順を保ったまま仮の `t` を置いてから整える。
                raw_lines = [
                    item for item in (raw.get("lines") or []) if isinstance(item, dict)
                ]
                duration = queue_layout_duration(
                    raw_lines,
                    voices,
                    max_duration=scenario_max_duration(config) if scenario_mode else slot_duration,
                )
                print(
                    f"[INFO] gemini queue lines={len(raw_lines)}/{queue_lines}"
                    f" → duration={duration:.0f}s（秒数は機械側で割り当て）"
                )
                raw = assign_queue_times(raw, duration)
                meta = normalize_meta(raw, config, duration)
            else:
                meta = normalize_meta(
                    raw,
                    config,
                    args.max_seconds,
                )
            meta = write_and_validate(meta)
            # 2 分以上あいた無言は、既存キャストの「入店→会話→退店」1 話で埋める
            # （環境音だけでは「店に誰も居ない」ように聞こえる。Gemini を隙間 1 つにつき最大 1 回）。
            if not getattr(args, "no_short_fill", False) and not queue_lines:
                meta, short_filled = fill_short_episodes(
                    meta, config, model, api_key, duration
                )
                if short_filled:
                    meta = write_and_validate(meta)
            # 誤字脱字・表記の乱れを**AI を使わずに**直す（唯一の校正パス。呼び出し 0 回）
            meta, autofix_fixed = autofix_proofread(meta, args)
            if autofix_fixed:
                meta = write_and_validate(meta)
            # 修復（別れの挨拶の寄せ集めの整理など）で行数が減る。生成の直後に追記すると
            # その整理で削られるため、**整形のあと**に足りない行を追記で埋める
            # （実測 2026-12-13: 追記で 290 行 → 整形で 209 行）。目標は
            # `top_up_goal()`（`pace_min` + 余裕）で、整形で減ったときは 2 周目を
            # 回して**全体の作り直しの前に**戻す（smoke-37: 追記 207 → 整形 197 →
            # 作り直し 102 行。作り直しの 8 回が丸ごと無駄になった）。
            lines_before_gaps = len(meta.get("lines") or [])
            if queue_lines:
                # 完全キュー型は「後から行を挿入しない」（整形のあとに足すと並びが
                # 崩れる）。行数の不足は生成直後の `continue_queue_raw()` で
                # 続きを書かせて埋め、それでも足りなければ次の試行で丸ごと
                # 書き直す（`queue_retry_hint()`）。
                top_up_added = 0
                print(
                    f"[INFO] 完全キュー型: 追記なし lines={lines_before_gaps}/{queue_lines}"
                )
            else:
                # 生成本体が薄すぎる枠は、追記で埋めずに作り直す（追記が別の話題を
                # 並べて混線するのを防ぐ）。作り直しの余力があるときだけ。
                thin_raw = thin_raw_needs_rebuild(
                    lines_before_gaps, pace_min, attempt, attempts
                )
                retry_affordable = (
                    attempt < attempts
                    and (
                        llm_backend_is_ollama()
                        or (
                            not gemini_quota_tight()
                            and gemini_slot_budget_left()
                            >= len(episode_list) + TOP_UP_RESERVE_CALLS
                        )
                    )
                )
                if thin_raw and retry_affordable:
                    print(
                        "[WARN] 生成が薄すぎるため追記で埋めずに作り直します"
                        f"（lines={lines_before_gaps}/{pace_min}・{attempt}/{attempts} 回目）"
                    )
                    meta, repaired = reapply_line_repairs(meta, duration, config=config)
                    if repaired:
                        meta = write_and_validate(meta)
                    top_up_added = 0
                else:
                    meta, top_up_added = fill_line_gaps(
                        meta,
                        duration,
                        pace_min,
                        pace_max,
                        model,
                        api_key,
                        validate=write_and_validate,
                        profile=profile,
                        config=config,
                    )
            if top_up_added:
                print(f"[INFO] 追記で {top_up_added} 行を足しました")
            # 追記は `lay_out_timeline()` の**あと**に走るため、足した行の `t` は
            # 既存の行間へ寄せただけ（追記後にレイアウトし直さないと、隙間が
            # 偏ったまま・追記ぶんだけ後半が詰まったままになる）。行数が動いた
            # 枠だけ並べ直し、そのあと追記ぶんにも校正をかける。
            if top_up_added or len(meta.get("lines") or []) != lines_before_gaps:
                laid_lines, laid_se, longest_gap = lay_out_timeline(
                    list(meta.get("lines") or []),
                    list(meta.get("se") or []),
                    duration,
                    voices,
                    phone_slot,
                )
                meta = write_and_validate(dict(meta, lines=laid_lines, se=laid_se))
                print(
                    "[INFO] 追記のあとに並べ直しました"
                    f"（最長の無言 {longest_gap:.0f} 秒）"
                )
                # 追記ぶんは `autofix_proofread()` の**前**に生成されているため、
                # ここでもう一度通す（誤字・表記の乱れを残さない。呼び出し 0 回）。
                meta, topped_fixed = autofix_proofread(meta, args)
                if topped_fixed:
                    meta = write_and_validate(meta)
                    print(f"[INFO] 追記のあとに校正しました（{topped_fixed} 行）")
            # 追記・独白の削除で生まれた 20 秒以上の無言を、店内の気配で埋め直す。
            # `fill_ambience_gaps()` は `normalize_meta()` の時点で走るため、そのあとに
            # 台詞が減った区間は無音のまま残る（実測 2026-12-14 の 07:00 は独白 92 行を
            # 削ったあと 5 分ほど無音になった）。呼び出しは使わない。行数が動いた枠だけ
            # やり直す（動いていなければ `normalize_meta()` の結果のまま）。
            if len(meta.get("lines") or []) != lines_before_gaps:
                se_before = list(meta.get("se") or [])
                se_refilled, _ambience, _left = fill_ambience_gaps(
                    list(meta.get("lines") or []),
                    se_before,
                    duration,
                    voices,
                    phone=phone_slot,
                    profile=profile,
                )
                if se_refilled != se_before:
                    se_refilled, _ = cap_sfx_count(
                        list(meta.get("lines") or []),
                        se_refilled,
                        duration,
                        profile=profile,
                    )
                    if se_refilled != se_before:
                        meta = write_and_validate(dict(meta, se=se_refilled))
                        print("[INFO] 追記のあとの隙間へ環境音を置き直しました")
            # 追記・ショートの差し込みで組（顔ぶれ）が入れ替わった箇所にも、入店の
            # 合図を足す（`normalize_meta()` の時点では存在しなかった入れ替わり）。
            group_se, group_cues = ensure_group_swap_cues(
                list(meta.get("lines") or []), list(meta.get("se") or []), duration
            )
            if group_cues:
                # 足したぶんは上限を超えうる（`door_bell` は `cap_sfx_count()` が
                # 落とさない音なので、気配のほうを絞って数に収める）。
                capped_se, _ = cap_sfx_count(
                    list(meta.get("lines") or []),
                    group_se,
                    duration,
                    profile=profile,
                )
                meta = write_and_validate(dict(meta, se=capped_se))
                print(
                    f"[INFO] 追記のあとの組の入れ替わりに入店の音を足しました"
                    f" group_cue={group_cues}"
                )
            # この枠の Gemini 呼び出し回数（ログから無料枠の消費を逆算できるようにする）
            print(f"[INFO] gemini slot {log_gemini_slot_budget('script')}")
        except GenerateError as err:
            if err.code in (
                "gemini_unauthorized",
                "gemini_model_not_found",
                "missing_config",
                "missing_env",
            ):
                raise
            if gemini_outage_exhausted(err):
                # raw モードと同じ理由（待ち直しは `call_gemini_any()` 側で済み）。
                raise
            last_error = err
            if attempt < attempts:
                time.sleep(3 * attempt)
            continue

        # 行数が足りない・発話量が少なすぎる枠は「無音だらけ」になる。
        # 音声を作る前に（＝TTS の時間を使う前に）指示を強めて 1 度だけ作り直す。
        lines = list(meta.get("lines") or [])
        count = len(lines)
        est_coverage = estimate_speech_sec(lines, voices) / max(1.0, duration)
        if queue_lines:
            # 完全キュー型: 時間の目安（`pace_min` / 発話量）ではなく、指定した行目標で
            # 判定する。目標に届かなくても「緩め」なので、行の追記はせずにそのまま返す
            # （再試行する余力があるときは、追記ではなく全書き直しで 1 回だけ頼む）。
            if is_better_candidate(best_valid, count, float(count)):
                best_valid = (meta, count, float(count))
            if count < queue_lines:
                print(
                    f"[WARN] 完全キュー型: lines={count}/{queue_lines}"
                    "（目標未満・追記なしでこのまま使います）"
                )
                if (
                    attempt < attempts
                    and not getattr(args, "force_retry", False)
                    and gemini_retry_available()
                ):
                    dense_hint = base_hint + queue_retry_hint(count, queue_lines)
                    print(
                        f"[INFO] 完全キュー型: 全書き直しで再試行します"
                        f"（{attempt}/{attempts} 回目）"
                    )
                    time.sleep(2 * attempt)
                    continue
            final_blockers = script_quality_blockers(
                meta, duration, profile, queue=True
            )
            if (
                final_blockers
                and attempt < attempts
                and not getattr(args, "force_retry", False)
                and gemini_retry_available()
            ):
                # 行数は足りていても、締め・再開・重複などの崩れが残るときは
                # 追記で直さず、崩れを名指しして全書き直しを 1 回だけ頼む。
                dense_hint = base_hint + queue_retry_hint(
                    count, queue_lines, blockers=final_blockers
                )
                print(
                    f"[WARN] 完全キュー型: 崩れあり（{' / '.join(final_blockers)}）・"
                    f"全書き直しで再試行します（{attempt}/{attempts} 回目）"
                )
                time.sleep(2 * attempt)
                continue
            if final_blockers:
                raise GenerateError("quality_blocked", " / ".join(final_blockers))
            print(
                f"[INFO] 完全キュー型 lines={count}/{queue_lines}"
                f" duration={duration:.0f}s（時間分割なし・追記なし）"
            )
            if topic_window is not None:
                topic_window = (0.0, float(duration))
            return meta, generated_source, topic_window
        if is_script_too_dense(count, duration):
            # 生成は止めない（行を削ると話が飛ぶ）。次回のプロンプト／D1 の
            # base_prompt を直すための手がかりとして行数だけ残す。
            _floor, _ceiling = density_target(duration)
            print(
                f"[WARN] stage=density lines={count} は目安 {_floor}〜{_ceiling} 行を超過"
                "（出力トークンの浪費・速舌。base_prompt の間隔指定を確認）"
            )
        if is_better_candidate(best_valid, count, est_coverage):
            best_valid = (meta, count, est_coverage)
        # 行数が足りていても「締めが崩れている」枠は聞き苦しい（別れの挨拶の
        # 寄せ集め・退店後の再開・周期ループ）。1 回だけ指示を足して作り直す。
        # Gemini の無料枠が残り少ないときは作り直さない（`gemini_quota_tight()`）。
        blockers = (
            [] if quality_retried else script_quality_blockers(meta, duration, profile)
        )
        if blockers and count < pace_min:
            # 行数が足りない枠は、まず行数を増やす（全体の作り直しは 3〜6 回の
            # 呼び出しを使うわりに行数が増えない。追記のほうが 1 回で 60 行前後）。
            print(
                "[INFO] 行数が足りないため、締めの作り直しより行数の追記を優先します"
                f"（{' / '.join(blockers)}）"
            )
        if (
            blockers
            and count >= pace_min
            and attempt < attempts
            and (llm_backend_is_ollama() or not gemini_quota_tight())
        ):
            if not quality_rebuild_affordable(len(episode_list)):
                # 作り直しは範囲の数だけ呼び出しを使う。追記で行数を戻したあとに
                # 作り直すと、行数も減って追記の残りも無くなる（実測 297 → 247）。
                # 締めの崩れはログに残して、いまの台本で進める。
                print(
                    "[WARN] stage=ending 締めの崩れは残りますが、"
                    "この枠の呼び出しの残りが少ないため作り直しません"
                    f"（残り {gemini_slot_budget_left()} 回 / {' / '.join(blockers)}）"
                )
            else:
                quality_retried = True
                print(
                    f"[WARN] stage=ending 締めに崩れがあります（{' / '.join(blockers)}）。"
                    f"作り直します（{attempt}/{attempts} 回目）"
                )
                dense_hint = base_hint + quality_retry_hint(blockers)
                time.sleep(3 * attempt)
                continue
        if is_meta_dense(count, est_coverage, pace_min, profile):
            # ここが publish の最終ゲート。`blockers` は作り直しの**きっかけ**で、
            # 作り直しの残りが無い・クォータが苦しい・1 人枠の独白などは
            # そのまま return していた（実測 2026-12-14T07:30 / 08:30 は
            # 部分的な組の増減に合図が無いまま、08:00 は 1 人の独白のまま
            # 公開された）。構造の崩れが残る台本は音声を作らずに失敗させる。
            final_blockers = script_quality_blockers(meta, duration, profile)
            if final_blockers:
                raise GenerateError(
                    "quality_blocked", " / ".join(final_blockers)
                )
            return meta, generated_source, topic_window
        short_by: list[str] = []
        if count < pace_min:
            short_by.append(f"lines={count}/{pace_min}")
        if est_coverage < coverage_min(profile):
            short_by.append(
                f"est_coverage={est_coverage * 100:.1f}%"
                f" < {coverage_min(profile) * 100:.0f}%"
            )
        print(
            f"[WARN] 会話量が不足しています {' / '.join(short_by)}"
            f"（{attempt}/{attempts} 回目）"
        )
        hint_silence_min, hint_silence_max = _silence_range(
            PROMPT_INTERVAL_MIN_SEC, PROMPT_INTERVAL_MAX_SEC
        )
        dense_hint = (
            "\n\n【再指示（前回の出力は行数・会話量が不足）】\n"
            f"- 前回は {count} 行・推定 {est_coverage * 100:.1f}% でした。"
            f"{pace_min} 行前後まで、**同じ話題の中**で相手の返事を増やすこと。\n"
            f"- 1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字。相槌・ため息・独り言・情景のつぶやきも 1 行として数える。\n"
            f"- 行の間隔（1 行の頭から次の行の頭まで）は {_fmt_sec(PROMPT_INTERVAL_MIN_SEC)}〜{_fmt_sec(PROMPT_INTERVAL_MAX_SEC)} 秒前後"
            f"（無言は {hint_silence_min}〜{hint_silence_max} 秒）。{_fmt_sec(PROMPT_INTERVAL_HARD_MAX_SEC)} 秒を超える無言を作らない"
            "（数分の無言は「放送が止まった」ように聞こえる）。\n"
            "- 増やすのは新しい行（いまの話題の具体を深掘りする・相手に問い返す）。**新しい話題を出さない**。"
            "同じ台詞や別れの挨拶を言い直して行数を増やさない。\n"
            "- 会話の往復（相手の返事）を必ず入れ、t は最初から最後まで均等に置く。\n"
            "- 増やすのは新しい行であって、1 人だけの独白へ切り替えない"
            "（店内の会話のまま。帰り道・自宅・就寝の情景は書かない）。\n"
            "- 行数を増やすときも契約は変えない: cast の speaker_id と attributes は固定、"
            f"t は 0〜{int(round(duration))} 秒、se はプロンプトにある有効なキーだけを使う。"
        )
        if attempt < attempts:
            time.sleep(3 * attempt)

    if best_valid is not None:
        # 最後の試行が契約エラーでも、検証を通った最も厚い meta を採用する。
        meta, count, est_coverage = best_valid
        # 厚さだけでは公開しない。締め・組・独白の崩れが残るなら失敗させる
        # （publish の最終ゲート。上の return と同じ）。
        final_blockers = script_quality_blockers(
            meta, duration, profile, queue=bool(queue_lines)
        )
        if final_blockers:
            raise GenerateError("quality_blocked", " / ".join(final_blockers))
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        if queue_lines:
            print(
                f"[WARN] 完全キュー型: lines={count}/{queue_lines}"
                "（目標未満のまま採用・追記なし）"
            )
        else:
            print(
                f"[WARN] 会話量が不足したまま採用します lines={count}"
                f" est_coverage={est_coverage * 100:.1f}%"
            )
        return meta, generated_source, topic_window
    raise last_error or GenerateError("gemini_failed")


def rebuild_from_archive(args: argparse.Namespace, api: "InternalApi") -> int:
    """台本アーカイブ（D1 slot_scripts）から音声だけを作り直す。

    R2 の `audio/{slot}.mp3` は容量対策で 1 日ほどで自動削除する（docs/OVERVIEW.md §7）。
    会話を戻したいときは、このモードで台本・キャスト・VOICEVOX パラメータを
    `POST /internal/slot-script` から読み、TTS → ミックス → R2 → complete-slot を
    やり直す。Gemini を呼ばないので、クォータやモデル廃止の影響を受けない。
    """
    slot = str(args.rebuild or "").strip()
    if not SLOT_RE.match(slot):
        raise GenerateError("invalid_slot", "slot は YYYY-MM-DDTHH:00 / YYYY-MM-DDTHH:30 形式で指定してください")

    print(f"[INFO] slot={slot} stage=archive")
    data = api.post("slot-script", {"slot": slot}, timeout=90.0)
    if data.get("ok") is False:
        raise GenerateError("archive_failed", str(data.get("error") or "not_found"))

    meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
    lines = meta.get("lines") if isinstance(meta.get("lines"), list) else []
    if not lines:
        raise GenerateError("no_lines", "slot_scripts に lines がありません")
    voices = data.get("voices") if isinstance(data.get("voices"), dict) else {}
    cast_ids = meta.get("cast") or data.get("castIds") or []
    print(f"[INFO] slot={slot} stage=archive lines={len(lines)} cast={len(cast_ids)}")

    engine = args.voicevox_url or env("VOICEVOX_ENGINE_URL", "http://127.0.0.1:50021")
    work = (
        Path(args.work_dir)
        if args.work_dir
        else REPO_ROOT / ".tmp" / "rebuild" / slot.replace(":", "-")
    )
    (work / "tts").mkdir(parents=True, exist_ok=True)

    sample_rate = int(args.sample_rate)
    ensure_engine(engine)

    # 実測した発話長で t を引き直す（台本の t と音声の位置を一致させる）。
    # 復元は「元の音声に合わせる」ため、速さの自動調整はしない（--no-speed-fix 相当）。
    # 読み辞書は D1 の上書き（slot-script が返す）＋既定。復元でも同じ読みになる。
    readings = merge_readings(data.get("readings"))
    duration_span = float(meta.get("durationSec") or data.get("durationSec") or 0.0)
    # 復元でも、発話量の警告は枠の時間帯（深夜は 6%）に合わせる。
    profile = scene_profile_for({"slot": slot})
    samples_by_index, durations, _audit, _voices = prepare_audio(
        engine=engine,
        lines=lines,
        voices=voices,
        sample_rate=sample_rate,
        work=work,
        slot=slot,
        workers=args.workers,
        duration=duration_span,
        speed_fix=False,
        readings=readings,
        profile=profile,
    )
    retimed_lines, retimed_se, moved, overlapped = retime_timeline(
        lines,
        list(meta.get("se") or []),
        durations,
        duration_span,
    )
    if overlapped:
        print(
            f"[WARN] slot={slot} stage=retime overlapped={overlapped}"
            "（枠の終端が詰まりすぎています）"
        )
    if moved:
        meta = {**meta, "lines": retimed_lines, "se": retimed_se}
        lines = retimed_lines
        # 復元後の音声と字幕がずれないよう、台本も直した t で保存し直す（冪等）
        resave = api.post(
            "save-script",
            {"slot": slot, "source": str(data.get("source") or "retime"), "meta": meta},
            timeout=120.0,
        )
        if resave.get("ok") is False:
            raise GenerateError("save_script_failed", str(resave.get("error") or ""))
        print(f"[INFO] slot={slot} stage=retime moved={moved} lines={len(lines)}")

    clips = [
        (float(line.get("t") or 0.0), samples_by_index[index])
        for index, line in enumerate(lines)
    ]
    last_end = max(
        (offset + samples.size / sample_rate for offset, samples in clips), default=0.0
    )
    total_sec = max(float(meta.get("durationSec") or data.get("durationSec") or 0.0), last_end)
    if args.max_seconds:
        total_sec = min(total_sec, float(args.max_seconds))

    wav_path = work / f"{slot.replace(':', '-')}.wav"
    mp3_path = work / f"{slot.replace(':', '-')}.mp3"

    duration, mix_gain = build_dialogue_wav(
        clips, total_sec, sample_rate, wav_path, gain=args.voice_gain
    )
    encode_mp3(wav_path, mp3_path, REBUILD_BITRATE_KBPS, REBUILD_CHANNELS, sample_rate)
    print(f"[INFO] slot={slot} stage=audio duration={duration:.1f}s mix_gain={mix_gain:.2f}")

    mp3_key = f"audio/{slot}.mp3"
    if not args.skip_upload:
        upload_mp3(mp3_path, mp3_key, env("R2_BUCKET", "kikimimi-media"), args.local_r2)
        print(f"[INFO] slot={slot} stage=upload key={mp3_key}")

    # 音声と字幕の整合情報（mp3 の実体＋行ごとの TTS 文字）を D1 に残す。
    # 外部の比較ツールは GET /internal/audit-manifest で同じ行番号から引ける。
    if not args.skip_upload and not args.no_manifest:
        record_audio_manifest(
            api,
            slot=slot,
            mp3_key=mp3_key,
            mp3_path=mp3_path,
            lines=lines,
            readings=readings,
            duration_sec=duration,
        )

    if not args.no_complete:
        api.post(
            "complete-slot",
            {
                "slot": slot,
                "status": "done",
                "mp3Key": mp3_key,
                "metaKey": f"meta/{slot}.json",
                "logKey": f"logs/{slot[:10]}/{slot}.txt",
                "castIds": cast_ids,
                "durationSec": int(round(duration)),
                "isSponsor": False,
            },
            timeout=60.0,
        )

    if not args.keep_work:
        shutil.rmtree(work, ignore_errors=True)

    print(f"[INFO] slot={slot} status=rebuilt")
    return 0


def handle_failure(
    args: argparse.Namespace,
    api: "InternalApi | None",
    slot: str | None,
    err: GenerateError,
) -> int:
    """失敗の後始末（枠を failed に・クォータ判定・Discord 通知）をまとめて行う。

    `main()` の `except GenerateError` と `except Exception` の両方から呼ぶ。
    例外の種類が違っても「D1 が failed にならない」「通知が出ない」を起こさない。
    """
    print(f"[ERROR] slot={slot or '-'} status=failed code={err.code}", file=sys.stderr)
    if err.detail:
        print(f"[ERROR] detail={err.detail[:200]}", file=sys.stderr)
    # 失敗したときも、どのモデルに何回使ったかを残す（無料枠の残りの手がかり）
    log_gemini_usage("failed")
    # 復元（--rebuild）の失敗で、配信中の枠を failed に落とさない
    slot_marked_failed = False
    if api is not None and slot and not args.no_complete and not args.rebuild:
        try:
            # detail も残す（どの検査で落ちたか）。失敗時は R2 のログを上げないので、
            # ここが無いと D1 には code しか残らず、原因を後から追えない。
            payload: dict = {"slot": slot, "status": "failed", "errorCode": err.code}
            if err.detail:
                payload["errorDetail"] = err.detail[:300]
            api.post("complete-slot", payload, timeout=30.0)
            slot_marked_failed = True
        except Exception:  # 失敗通知自体の失敗は握りつぶす
            pass

    # quality_blocked は「その枠だけが品質ゲートで落ちた」失敗。D1 に failed を書けたら
    # ワークフローへ QUALITY_BLOCKED=1 を渡し、失敗直後でも次の未生成枠へ連鎖させる
    # （次枠は stock の 60 分待ち時間が飛ばすので、同じ枠を作り直さない）。
    # クォータ・TTS・ネットワークなど環境全体に響く失敗では渡さない（同じ失敗を繰り返さない）。
    if (
        slot_marked_failed
        and err.code == "quality_blocked"
        and not args.dry_run
        and not args.rebuild
    ):
        set_github_env("QUALITY_BLOCKED", "1")

    # クォータ枯渇は「毎分（次枠で自然回復）」と「日次（その日はもう無理）」で扱いを分ける。
    # `gemini_quota_day` は日次上限そのもの（本文に PerDay が無い場合もある）ので明示的に扱う。
    if err.code == "gemini_quota_day":
        kind = "daily_quota"
    else:
        kind = quota_kind(err.detail) if err.code in QUOTA_CODES else "error"
    stopped = False
    until = ""
    if kind == "daily_quota" and api is not None and slot and not args.no_auto_stop:
        until = next_quota_reset_iso()
        stopped = auto_stop_maintenance(api, slot, until)

    if not args.no_notify and notify_alert(build_alert_message(slot, err, kind, stopped, until)):
        # ワークフロー側の failure 通知と二重に送らない
        mark_alert_sent()
    # 使った回数は失敗でも消費しているので、D1 の当日合計へ足す（差分だけ）。
    # 枠の状態（complete-slot）を確定させた後に回す（こちらが遅くても failed は残る）。
    # ローカルの試走（--dry-run）は開発用キーのことがあるので台帳に混ぜない。
    if not args.dry_run:
        sync_gemini_usage(api, slot or "")
    return 1


def main(argv: list[str] | None = None) -> int:
    load_dotenv(REPO_ROOT / ".env")
    args = parse_args(list(argv) if argv is not None else sys.argv[1:])

    if args.self_check:
        return self_check(args)

    api: InternalApi | None = None
    slot: str | None = args.slot
    try:
        if np is None:
            raise GenerateError(
                "missing_dependency", "numpy が必要です（pip install -r scripts/requirements.txt）"
            )

        # 枠を確保（attempts 消費）する前に、音声ミックスの前提を検証する
        if not args.dry_run:
            print(f"[INFO] ffmpeg={require_ffmpeg()}")

        site = args.site_base_url or require_env("SITE_BASE_URL")
        api = InternalApi(site, require_env("INTERNAL_TOKEN"))
        engine = args.voicevox_url or env("VOICEVOX_ENGINE_URL", "http://127.0.0.1:50021")

        # 台本からの音声復元（--rebuild）は next-slot-config / Gemini を使わない
        if args.rebuild:
            slot = str(args.rebuild)
            return rebuild_from_archive(args, api)

        config = fetch_config(api, slot)
        slot = str(config.get("slot") or slot or "")
        if not slot:
            raise GenerateError("config_failed", "slot を特定できません")
        delivery = config.get("delivery") or {}
        # 時間帯の込み具合（normal / quiet）。生成・検査・音声の警告で同じ値を使う。
        profile = scene_profile_for(config)
        print(
            f"[INFO] slot={slot} stage=config attempts={config.get('attempts')}"
            f" scene_profile={profile}"
        )

        if config.get("alreadyGenerated"):
            print(f"[INFO] slot={slot} status=skip already_generated")
            return 0

        # 別の 1 本（台本＋音声）を生成中。1 本の音声作成中は次のシナリオの台本を作らない
        # （next-slot-config が進行中の 1 本を見て generationInProgress: true を返す）。
        # next-slot-config は枠も attempts も消費せずに返しているので、何も書かずに終わる。
        if config.get("generationInProgress"):
            print(f"[INFO] slot={slot} status=skip generation_in_progress")
            return 0

        # 旧 5 値版のサーバーだけが返す（現行の next-slot-config は待ち時間中の枠を
        # 飛ばして先の枠を返すので retryBlocked: true を返さない）。
        # 念のため互換として残す（同じ枠を作り直しても同じ検査で落ちるため）。
        # 管理画面の「作成」は枠を明示するので、この待ち時間は効かない。
        if config.get("retryBlocked"):
            print(f"[INFO] slot={slot} status=skip retry_blocked")
            return 0

        # 自動生成の停止（管理画面の「自動生成を止める」= system_configs.generation_paused、
        # またはクォータ枯渇の自動停止 = generation_hold_until の期限内）。
        # Gemini のポリシー違反・障害などで台本を作らない間の切り替え。公開・配信はそのまま。
        # ここへ来るのは next-slot-config を直接叩いた場合（ワークフローは手前でスキップする）。
        # ※ 公開ページの停止（maintenance_mode）では止めない。止めている間も用意しておく。
        if config.get("generationPaused") or str(config.get("status") or "") == "generation_paused":
            print(f"[INFO] slot={slot} status=skip generation_paused")
            return 0

        plan = config.get("plan") or {}
        plan_kind = str(plan.get("kind") or "")

        # 休止枠（slot_plans.kind='rest'）: 生成せず、complete-slot も呼ばない
        if plan_kind == "rest":
            print(f"[INFO] slot={slot} status=skip rest")
            return 0

        # 案件枠は音声を作らない（事前に用意した MP3 を確定するだけ）
        if config.get("skipGeneration"):
            if not args.no_complete:
                api.post(
                    "complete-slot",
                    {
                        "slot": slot,
                        "status": "done",
                        "mp3Key": delivery.get("mp3Key"),
                        "metaKey": delivery.get("metaKey"),
                        "isSponsor": True,
                        "durationSec": int(to_float(config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC)),
                    },
                )
            print(f"[INFO] slot={slot} status=done sponsor=true")
            return 0

        if plan_kind:
            print(f"[INFO] slot={slot} stage=plan kind={plan_kind}")

        work = (
            Path(args.work_dir)
            if args.work_dir
            else REPO_ROOT / ".tmp" / "generate" / slot.replace(":", "-")  # Windows は ':' 不可
        )
        (work / "tts").mkdir(parents=True, exist_ok=True)

        def write_meta_copies(current: dict) -> None:
            """作業ディレクトリ・--meta-out の控えを最新化する（--keep-work で中身を見られる）。"""
            text = json.dumps(current, ensure_ascii=False, indent=2)
            (work / "meta.json").write_text(text, encoding="utf-8")
            if args.meta_out:
                meta_out = Path(args.meta_out)
                meta_out.parent.mkdir(parents=True, exist_ok=True)
                meta_out.write_text(text, encoding="utf-8")

        def save_script(current: dict, source_name: str) -> dict:
            """台本（meta/log）は API 側が D1 slot_scripts と R2 へ保存する。"""
            saved = api.post(
                "save-script",
                {"slot": slot, "source": source_name, "meta": current},
                timeout=120.0,
            )
            if saved.get("ok") is False:
                raise GenerateError("save_script_failed", str(saved.get("error") or ""))
            print(
                f"[INFO] slot={slot} stage=save line_count={saved.get('lineCount')} "
                f"sfx_count={saved.get('sfxCount')}"
            )
            return saved

        # Gemini の待ち時間（1 リクエスト）と生成フェーズの予算を張る。
        # 台本生成の前に置くことで、`--retake-on-audio` の作り直しも同じ予算に収まる。
        # 予算を超えたら `gemini_timeout` で failed にし、:25 の再試行に回す。
        start_gemini_budget()
        budget_left = gemini_budget_left()
        if budget_left is not None:
            print(
                f"[INFO] slot={slot} stage=gemini timeout={gemini_timeout_sec():.0f}s"
                f" budget={budget_left:.0f}s"
            )

        meta, source, _topic_window = resolve_meta(args, config, work)
        # 無料枠の使用量を 1 行残す（どのモデルに何回・何トークン使ったかを CI から確認できる）
        log_gemini_usage("script")
        # 当日の合計を D1 に足す（この後 TTS が長いので、ここで一度確定させておく。
        # 終了時にも差分だけ送るので、音声づくりの作り直しで増えたぶんも拾える）
        if not args.dry_run:
            sync_gemini_usage(api, slot)
        # 行数が目安の半分未満（ほぼ無音）なら、通知だけでなく Actions のログにも残す
        # （Discord を見落としても `status=thin` で検索できるようにする）。
        meta_duration = to_float(meta.get("durationSec"), 0.0) or DEFAULT_SCENARIO_SPAN_SEC
        if is_thin_script(len(meta.get("lines") or []), meta_duration, profile):
            print(
                f"[WARN] slot={slot} status=thin lines={len(meta.get('lines') or [])}"
                f"（「ほぼ無音」の下限 {thin_floor(meta_duration, profile)} 行）。"
                "このまま配信します"
            )
        # 生成後の偏り（sceneNote のテンプレ化・季節語の寄り）を件数だけで記録する
        warn_scenario_quality(meta, config)
        write_meta_copies(meta)
        save = save_script(meta, source)
        meta_key = str(save.get("metaKey") or delivery.get("metaKey") or f"meta/{slot}.json")
        log_key = save.get("logKey")

        # 通知は音声の配置と broadcast_logs の確定が済んでから送る（下の complete-slot 後）。
        # 台本を保存した直後に「生成完了」を送ると、まだ音声が無い枠を完了と誤って知らせる
        # （実測: 台本の保存 20:27:50 → 音声の完成 20:33:17）。
        if args.dry_run:
            if not args.no_notify and immediate_topic_notify_enabled():
                notify_topic_created(config, meta, save, slot, True)
            print(f"[INFO] slot={slot} status=dry_run")
            return 0

        lines = meta.get("lines") or []
        if not lines:
            raise GenerateError("no_lines", "lines が空です")

        tts_settings = (config.get("config") or {}).get("tts") or {}
        bitrate = int(to_float(tts_settings.get("bitrateKbps"), 64))
        channels = int(to_float(tts_settings.get("channels"), 1))
        sample_rate = int(args.sample_rate)

        ensure_engine(engine)
        voices = voice_map(config)
        # 読みの上書き（D1 `tts_readings`）＋既定辞書。TTS へ渡す文字だけに効く。
        raw_readings = (config.get("config") or {}).get("readings")
        readings = merge_readings(raw_readings)
        if raw_readings:
            print(f"[INFO] slot={slot} stage=tts readings={len(readings)}")
        duration_span = float(meta.get("durationSec") or 0.0)
        # 音声の聞き直し（--retake-on-audio）で作り直すときも、追記と同じ
        # 自然なペース（200〜240 行）を求める（310 行を頼むと 5.5〜8.5 秒契約とずれる）。
        min_lines, _max_lines = pacing_target(
            duration_span or DEFAULT_SCENARIO_SPAN_SEC, profile
        )

        # 読みの先読み（`READING_PREPASS=record` のときだけ）。TTS の前に 1 回だけ
        # Gemini に聞き、D1 `reading_prepass` へ記録する。TTS へ渡す文字は変えない。
        # --rebuild / dry_run はここへ来る前に終わるので Gemini を呼ばない。
        run_reading_prepass(slot=slot, lines=lines, readings=readings)

        # TTS → 実測の検査 →（遅ければ speedScale を上げて TTS だけやり直す）。
        # --retake-on-audio のときだけ、それでも会話量が足りない場合に台本を作り直す
        # （Gemini を 1 回多く呼ぶ。既定は音声側の調整だけで完結させ、クォータを増やさない）。
        retakes = 0
        while True:
            samples_by_index, durations, audit, voices = prepare_audio(
                engine=engine,
                lines=lines,
                voices=voices,
                sample_rate=sample_rate,
                work=work,
                slot=slot,
                workers=args.workers,
                duration=duration_span,
                speed_fix=not args.no_speed_fix,
                readings=readings,
                profile=profile,
            )
            if not (
                args.retake_on_audio
                and not args.from_meta
                and not scenario_raw_mode()
                and retakes < 1
                and audit["coverage"] < coverage_min(profile)
            ):
                break
            retakes += 1
            print(
                f"[WARN] slot={slot} stage=retake reason=coverage"
                f" coverage={audit['coverage'] * 100:.1f}% → 台本を作り直します"
            )
            meta, source, _topic_window = resolve_meta(
                args,
                config,
                work,
                extra_hint=coverage_hint(audit, min_lines, duration_span, profile),
            )
            write_meta_copies(meta)
            save = save_script(meta, source)
            meta_key = str(save.get("metaKey") or meta_key)
            log_key = save.get("logKey") or log_key
            lines = meta.get("lines") or []
            if not lines:
                raise GenerateError("no_lines", "lines が空です")
            duration_span = float(meta.get("durationSec") or duration_span)

        # 実測した発話長で t を引き直す（重なった声・字幕のズレをここで解消する）
        retimed_lines, retimed_se, moved, overlapped = retime_timeline(
            lines,
            list(meta.get("se") or []),
            durations,
            duration_span,
        )
        if overlapped:
            print(
                f"[WARN] slot={slot} stage=retime overlapped={overlapped}"
                "（枠の終端が詰まりすぎています）"
            )
        if moved:
            meta = {**meta, "lines": retimed_lines, "se": retimed_se}
            lines = retimed_lines
            # 音声と字幕の基準を一致させるため、台本も直した t で保存し直す（冪等）
            save_script(meta, source)
            write_meta_copies(meta)
            print(
                f"[INFO] slot={slot} stage=retime moved={moved} lines={len(lines)} "
                f"se={len(retimed_se)}"
            )

        clips = [
            (float(line.get("t") or 0.0), samples_by_index[index])
            for index, line in enumerate(lines)
        ]
        last_end = max(
            (offset + samples.size / sample_rate for offset, samples in clips), default=0.0
        )
        total_sec = max(float(meta.get("durationSec") or 0.0), last_end)
        if args.max_seconds:
            total_sec = min(total_sec, float(args.max_seconds))

        wav_path = work / f"{slot.replace(':', '-')}.wav"
        mp3_path = work / f"{slot.replace(':', '-')}.mp3"

        duration, mix_gain = build_dialogue_wav(
            clips, total_sec, sample_rate, wav_path, gain=args.voice_gain
        )
        encode_mp3(wav_path, mp3_path, bitrate, channels, sample_rate)
        print(
            f"[INFO] slot={slot} stage=audio duration={duration:.1f}s mix_gain={mix_gain:.2f}"
        )


        mp3_key = str(delivery.get("mp3Key") or f"audio/{slot}.mp3")
        if not args.skip_upload:
            upload_mp3(mp3_path, mp3_key, env("R2_BUCKET", "kikimimi-media"), args.local_r2)
            print(f"[INFO] slot={slot} stage=upload key={mp3_key}")

        # 音声と字幕の整合情報（mp3 の実体＋行ごとの TTS 文字）を D1 に残す。
        # 外部の比較ツールは GET /internal/audit-manifest で同じ行番号から引ける。
        if not args.skip_upload and not args.no_manifest:
            record_audio_manifest(
                api,
                slot=slot,
                mp3_key=mp3_key,
                mp3_path=mp3_path,
                lines=lines,
                readings=readings,
                duration_sec=duration,
            )

        if not args.no_complete:
            api.post(
                "complete-slot",
                {
                    "slot": slot,
                    "status": "done",
                    "mp3Key": mp3_key,
                    "metaKey": meta_key,
                    "logKey": log_key,
                    "castIds": meta.get("cast") or [],
                    "durationSec": int(round(duration)),
                    "isSponsor": False,
                },
                timeout=60.0,
            )

        # 次の枠の話題が偏らないよう、この枠で使った本題を履歴へ書き戻す
        # （次回 `/internal/next-slot-config` の `topicHistory` として渡り、
        #   `pick_for_slot()` が同じ種を 24 グループのあいだ避ける）。
        # 実験モードは話題の種を使わないので書き戻さない。
        if not scenario_raw_mode():
            remember_topic_picks(
                api,
                config,
                to_float(args.max_seconds, 0.0)
                or to_float(config.get("durationSec"), DEFAULT_SCENARIO_SPAN_SEC),
            )

        if not args.keep_work:
            shutil.rmtree(work, ignore_errors=True)

        # 音声の配置と broadcast_logs の確定が済んだ。通常は日次レポートへ集約するため
        # 枠ごとの Discord 通知は送らない（緊急通知は handle_failure が即時に送る）。
        if not args.no_notify and immediate_topic_notify_enabled():
            notify_topic_created(config, meta, save, slot, False)
        # 台本づくりの後に増えたぶん（TTS の作り直しなど）を D1 へ足す（差分だけ）
        if not args.dry_run:
            sync_gemini_usage(api, slot)
        print(f"[INFO] slot={slot} status=done")
        return 0
    except GenerateError as err:
        return handle_failure(args, api, slot, err)
    except KeyboardInterrupt:
        print(f"[ERROR] slot={slot or '-'} status=aborted", file=sys.stderr)
        return 130
    except Exception as err:
        # 想定外の例外（生の TimeoutError・MemoryError など）でも、枠を failed にして
        # 通知する。2026-12-08T10:00 は読み取りタイムアウトが `GenerateError` でない
        # ためここをすり抜け、D1 も Discord も更新されないまま run が落ちた。
        traceback.print_exc()
        return handle_failure(
            args,
            api,
            slot,
            GenerateError("unexpected_error", f"{type(err).__name__}: {err}"),
        )


if __name__ == "__main__":
    sys.exit(main())
