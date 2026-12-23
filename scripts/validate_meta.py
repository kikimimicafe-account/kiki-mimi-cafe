#!/usr/bin/env python3
"""meta/{slot}.json の契約チェック（シナリオ生成の二重チェック用）

プロンプトの禁止事項だけに頼らず、生成された JSON を機械的に検証する。
効果音キーは public/js/audio-engine.js の SFX_FILES から読むので、
キーを増やしたときにこのスクリプトの更新は不要。

使い方:
    python scripts/validate_meta.py --meta .tmp/meta.json
    python scripts/validate_meta.py --meta meta.json --ng-words-file seed/ng_words.json
    python scripts/validate_meta.py --meta meta.json --ng-words "差別,ヘイト,死ね"
    python scripts/validate_meta.py --meta meta.json --phone       # 1人（電話）の枠として屋内SEを見る
    python scripts/validate_meta.py --meta meta.json --repeat-topics 充電 積読 肉まん
    python scripts/validate_meta.py --meta - --strict        # 標準入力から読む

終了コード: 0 = OK（警告のみ） / 1 = 契約違反あり / 2 = 入力エラー
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENGINE_PATH = ROOT / "public" / "js" / "audio-engine.js"

# 季節語・定番の言い回し・使い回しの話題は generate.py と同じ定義を使う
sys.path.insert(0, str(Path(__file__).resolve().parent))
from scenario_quality import (  # noqa: E402
    AMBIENCE_SFX,
    BGM_TERMS,
    EXIT_ANNOUNCE_TERMS,
    FAREWELL_TERMS,
    MAX_CONSECUTIVE_PAUSES,
    OUTSIDE_SCENE_TERMS,
    PAUSE_LINES_PER_HOUR_MAX,
    PAUSE_TEXT_RE,
    REPEATED_TOPIC_TERMS,
    SEASON_PHRASE,
    SEASON_PHRASE_LINES_MAX,
    SEASON_TERMS,
    SEASON_TERMS_PER_HOUR_MAX,
    SHORT_EPISODE_GAP_SEC,
    TAIL_PAUSE_GUARD_SEC,
    brand_name_findings,
    contact_findings,
    cycle_findings,
    door_pair_findings,
    exit_departure_findings,
    exit_linger_findings,
    farewell_loop_findings,
    exit_resume_findings,
    farewell_greeting_findings,
    farewell_resume_findings,
    first_appearance_cue_findings,
    group_segment_findings,
    group_swap_findings,
    is_ambience_se,
    is_short_scene_se,
    is_pause_text,
    long_gap_findings,
    missing_sfx_label_findings,
    monologue_findings,
    motif_repeat_findings,
    narration_findings,
    near_duplicate_findings,
    normalize_scene_profile,
    outdoor_scene_findings,
    premises_findings,
    promise_conflict_findings,
    proofread_slot,
    repeated_line_findings,
    repeated_scene_phrases,
    long_sentence_findings,
    same_speaker_near_duplicate_findings,
    same_speaker_run_findings,
    scene_brew_per_hour,
    scene_sfx_per_hour,
    season_term_count,
    self_answer_findings,
    sfx_fit_finding,
    sfx_label_findings,
    solo_address_findings,
    speaker_not_in_present_findings,
    switch_pause_findings,
    tail_pause_findings,
    text_anomaly_findings,
    topic_concentration,
    topic_slot_findings,
    topic_switch_findings,
    tokugaki_findings,
)

DEFAULT_DURATION_SEC = 1500
SCENE_NOTE_LIMITS = (10, 80)  # これより短い/長いと脚注として不自然
SCENE_NOTE_IDEAL = (20, 60)
# 効果音の密度（1 時間あたり）。尺に比例させて見る（25 分未満は判定しない）。
# 実測（2026-12-07T08:00）は 43 個/時で、試聴では「効果音が少なく、鳴っても気づかない」
# との指摘があった。下限は「隣の席が静かすぎない」、上限は「耳につかない」線。
SFX_PER_HOUR = (20, 60)
# 1 行の長さ（短すぎると相槌だけになり、長すぎると VOICEVOX が間延びする）
LINE_TEXT_LIMITS = (2, 120)
LINE_TEXT_IDEAL = (6, 45)
# 調子・動きの字幕（`lines[].cue`）。読み上げないが字幕の行が伸びるので長さを見る。
MAX_CUE_LEN = 12
# 属性名と性別の食い違い（男性キャラに「女子高生」等）は画面にそのまま出るため機械的に見る。
# 誤検知で枠を落とさないよう警告に留め、--strict（CI）でだけ NG にする。
# 家族（兄・妹・母・父など）は話者本人の性別を決めないので比較しない（「兄の店を手伝う」等）。
# NOTE: 識別子に `gender` を使うと CodeQL の py/clear-text-logging-sensitive-data が
# 「private な値を print している」と誤検知する（名前が正規表現 `gender` に一致するため。
# ここで扱うのは characters.json の male/female の区分だけで個人情報ではない）。
# そのためコード内では性別を `role` と呼ぶ。--cast-gender の引数名と出力文言は変えない。
ROLE_NG_TERMS = {
    "male": ("女子", "女性", "彼女", "お母さん", "ママ", "主婦", "女の子", "女子高生", "女子大生", "OL"),
    "female": ("男子", "男性", "彼氏", "お父さん", "パパ", "男の子", "男子高生", "男子学生"),
}

# ---------------------------------------------------------------
# 構成のチェック（試聴レビューの指摘を機械的に見る）
# ---------------------------------------------------------------
# 退場の合図。これ以降にセリフがあると「帰る宣言のあと会話が続く」枠になる。
# scripts/generate.py の EXIT_SFX と同じ定義（プロンプトの指示と検証を揃える）。
EXIT_SFX = ("chair_pull", "door_open", "door_close", "exit_sequence")
# 実際に店を出たと分かる音（chair_pull は席で立つだけのこともある）
# `exit_sequence` は退店の一連の音（椅子・足音・ドア開け・ドア閉めを 1 本に収録）。
DOOR_EXIT_SFX = ("door_open", "door_close", "exit_sequence")
# 屋内の効果音。1 人（電話）の枠も**店内の席から話す**ので、こちらが正しい
# （generate.py の INDOOR_SFX と同じ定義）。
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
    # 2026-12 追加（generate.py の INDOOR_SFX と同じ定義）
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
# 1 人（電話）の枠で、通話だと分かる手がかり（冒頭 10 行に必要）
PHONE_STRONG_CUES = ("もしもし", "電話", "受話器", "通話", "留守番電話")
# 背景の作業音（マスターがコーヒーを淹れている）。鳴ったことに誰も反応しなくてよい。
# scripts/generate.py の BACKGROUND_SFX と同じ定義。
BACKGROUND_SFX = ("coffee_brew",)
# 客の動作として置く音。1 枠に 1 回も無い音があると「効果音が鳴っていない」と感じる。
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
    # 2026-12 追加（generate.py の ACTION_SFX と同じ定義）
    "put_item",
    "bag_open",
    "bag_put",
    "zipper",
    "cup_stir",
    "paper_rustle",
    # 2026-12 追加（ペンの筆記に客が反応する場面）
    "pen_write",
    "pen_click",
)
# 背景の淹れる音の目安（1 時間あたり）。generate.py の BREW_PER_HOUR と同じ。
BREW_PER_HOUR = (3, 6)
# 同じ効果音が SE 全体のこの割合を超えたら「偏り」とみなす
SFX_DOMINANT_RATIO = 0.35
# 退場の効果音とみなす位置（枠のこの割合以降に鳴ったもの）。途中の入店音と区別する。
EXIT_SFX_RATIO = 0.85
EXIT_TALK_GRACE_SEC = 2.0  # 効果音と同時に置いた「あ、すみません」等は許す
# 効果音の直後に反応（セリフ）があるか。反応が無いと「唐突に鳴った」と聞こえる。
SE_REACTION_SEC = 8.0
# 相槌だけの行が何回続いたら単調とみなすか
BACKCHANNEL_TERMS = (
    "うん",
    "うんうん",
    "へえ",
    "ふーん",
    "ふうん",
    "そう",
    "そうですね",
    "そうか",
    "はい",
    "え",
    "あ",
    "ああ",
    "なるほど",
    "たしかに",
)
BACKCHANNEL_RUN_LIMIT = 2  # 3 連続から警告（2 連続までは自然）
# v5（2026-12-12）で「……」だけの行は書かせない方針へ変えたため、最低数の
# 要求（旧 MIN_PAUSES = 3）は外した。上限・連続の警告だけを残す。
# 「帰る宣言」が早すぎないか（枠のこの割合より前に出たら警告）。
# 語の一覧は scripts/scenario_quality.py の EXIT_ANNOUNCE_TERMS を共有する
# （generate.py のプロンプトと同じ語で見る）。
EXIT_ANNOUNCE_RATIO = 0.9
# 退店の直前によく出る言葉（generate.py と同じ定義を scenario_quality.py から読む）
# 1 つの会話に同時に居る人数の上限（UI も 4 名まで）
MAX_PRESENT = 4
# 使い回しが目立つ話題（1 枠でこの行数を超えたら警告）。
# 語の一覧は scripts/scenario_quality.py と共有する（generate.py も同じ語を使う）。
REPEATED_TOPIC_MAX_LINES = 2


def load_sound_keys() -> set[str]:
    """audio-engine.js の SFX_FILES（キー → ファイル名）と SFX_SEQUENCES（合成キー）から
    有効な sound 名を読む。合成キー（coffee_brew = ミル → エスプレッソ）も
    1 つの sound 名として scenario から使える。"""
    try:
        text = ENGINE_PATH.read_text(encoding="utf-8")
    except OSError:
        return set()
    keys: set[str] = set()
    block = re.search(r"const SFX_FILES\s*=\s*\{(.*?)\};", text, re.S)
    if block:
        keys |= set(re.findall(r"([A-Za-z0-9_]+)\s*:\s*'", block.group(1)))
    seq = re.search(r"const SFX_SEQUENCES\s*=\s*\{(.*?)\n  \};", text, re.S)
    if seq:
        keys |= set(re.findall(r"([A-Za-z0-9_]+)\s*:\s*\[", seq.group(1)))
    return keys


def load_sfx_aliases() -> dict[str, str]:
    """audio-engine.js の SFX_ALIASES（廃止キー → 現行キー）を読む。

    配信済みの枠には廃止キー（例: cup_clink）が残っている。フロントは alias で
    鳴らすため、検証では **エラーにせず警告** にして生成を止めない。
    """
    try:
        text = ENGINE_PATH.read_text(encoding="utf-8")
    except OSError:
        return {}
    block = re.search(r"const SFX_ALIASES\s*=\s*\{(.*?)\};", text, re.S)
    if not block:
        return {}
    return {
        matched.group(1): matched.group(2)
        for matched in re.finditer(r"([A-Za-z0-9_]+)\s*:\s*'([^']+)'", block.group(1))
    }


def parse_ng_words(args: argparse.Namespace) -> list[str]:
    raw = ""
    if args.ng_words_file:
        try:
            raw = Path(args.ng_words_file).read_text(encoding="utf-8")
        except OSError as err:
            print(f"NG ワードファイルを読めません: {err}", file=sys.stderr)
            return []
    elif args.ng_words:
        raw = args.ng_words
    if not raw.strip():
        return []

    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, list):
        return [str(word).strip() for word in parsed if str(word).strip()]
    return [word.strip() for word in re.split(r"[,\n]", raw) if word.strip()]


def sfx_per_hour_warning(
    profile: object, se_count: int, duration: float
) -> str | None:
    """効果音の密度がプロファイルの目安から外れたら警告文を返す。

    25 分未満は件数がぶれるので判定しない。`scene_profile=quiet` は
    1 時間 10〜15 個（`scenario_quality.SCENE_SFX_PER_HOUR`）。
    """
    if se_count <= 0 or duration < 1500:
        return None
    per_hour = se_count * 3600.0 / duration
    sfx_low, sfx_high = scene_sfx_per_hour(profile)
    if sfx_low <= per_hour <= sfx_high:
        return None
    name = normalize_scene_profile(profile)
    return (
        f"se が 1 時間あたり {per_hour:.0f} 個。"
        f"{sfx_low}〜{sfx_high} 個が目安"
        f"（scene_profile={name}。少ないと『隣の席が静かすぎる』、"
        "多いと効果音が耳につく）"
    )


def parse_cast_roles(raw: str | None) -> dict[str, str]:
    """`--cast-gender young_man=male,plain_woman=female` を辞書にする。"""
    mapping: dict[str, str] = {}
    for chunk in (raw or "").split(","):
        if "=" not in chunk:
            continue
        speaker_id, role = chunk.split("=", 1)
        speaker_id = speaker_id.strip()
        role = role.strip().lower()
        if speaker_id and role in ROLE_NG_TERMS:
            mapping[speaker_id] = role
    return mapping


def read_meta(path: str) -> dict:
    raw = sys.stdin.read() if path == "-" else Path(path).read_text(encoding="utf-8")
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("meta は JSON オブジェクトである必要があります")
    return parsed


def as_number(value: object, fallback: float) -> float:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback
    return number if number == number else fallback  # NaN 除外


def main() -> int:
    parser = argparse.ArgumentParser(description="meta/{slot}.json の契約チェック")
    parser.add_argument("--meta", required=True, help="meta JSON のパス（- で標準入力）")
    parser.add_argument("--ng-words", help="NG ワード（JSON 配列 or カンマ区切り）")
    parser.add_argument("--ng-words-file", help="NG ワードのファイル（JSON 配列 or 1行1語）")
    parser.add_argument("--sound-keys", nargs="*", help="有効な効果音キー（未指定なら audio-engine.js から読む）")
    parser.add_argument("--min-lines", type=int, help="この行数を下回ったら警告する（枠の長さに応じて生成側が渡す）")
    parser.add_argument(
        "--cast-gender",
        dest="cast_roles",
        help="speaker_id=gender のカンマ区切り（例: young_man=male,plain_woman=female）。属性名の性別整合を見る",
    )
    parser.add_argument(
        "--phone",
        action="store_true",
        help="1人（電話）の枠として見る。通話の手がかり不足と、歩きながらの通話（足音）を警告する",
    )
    parser.add_argument(
        "--repeat-topics",
        nargs="*",
        help=f"使い回しを見る話題（未指定なら {'/'.join(REPEATED_TOPIC_TERMS)}）",
    )
    parser.add_argument(
        "--scene-profile",
        choices=("normal", "quiet"),
        default="normal",
        help="時間帯の込み具合。quiet は効果音の目安を 10〜15 個/時にする",
    )
    parser.add_argument("--strict", action="store_true", help="警告もエラーとして扱う（CI 用）")
    args = parser.parse_args()
    profile = normalize_scene_profile(args.scene_profile)

    try:
        meta = read_meta(args.meta)
    except (OSError, ValueError, json.JSONDecodeError) as err:
        print(f"meta を読めません: {err}", file=sys.stderr)
        return 2

    errors: list[str] = []
    warnings: list[str] = []

    duration = as_number(meta.get("durationSec"), DEFAULT_DURATION_SEC)
    if duration <= 0:
        duration = DEFAULT_DURATION_SEC

    # --- sceneNote（入店時に脚注として流れる1行）-------------------------
    scene_note = meta.get("sceneNote")
    if not isinstance(scene_note, str) or not scene_note.strip():
        errors.append("sceneNote がありません（30〜50文字の1文が必要）")
    else:
        length = len(scene_note.strip())
        low, high = SCENE_NOTE_LIMITS
        if not low <= length <= high:
            errors.append(f"sceneNote の長さが {length} 文字（{low}〜{high} 文字に収める）")
        elif not SCENE_NOTE_IDEAL[0] <= length <= SCENE_NOTE_IDEAL[1]:
            warnings.append(f"sceneNote が {length} 文字。{SCENE_NOTE_IDEAL[0]}〜{SCENE_NOTE_IDEAL[1]} 文字が目安")

        # 定番の書き出し（D1 実測で「温かい飲み物」10/16 枠・「静かなカフェ」9/16 枠）
        phrases = repeated_scene_phrases(scene_note)
        if phrases:
            warnings.append(
                "sceneNote に定番の言い回しがあります（" + "／".join(phrases)
                + "）。関係・用事・場所の変化で書く"
            )
        # 季節を sceneNote の主役にしない（3 語以上で警告）
        season_words = [term for term in SEASON_TERMS if term in scene_note]
        if len(season_words) >= 3:
            warnings.append(
                "sceneNote に季節語が " + str(len(season_words)) + " 語あります（"
                + "／".join(season_words)
                + "）。sceneNote は関係と用事で書く"
            )

    # --- cast / attributes（枠内で属性を固定する）------------------------
    cast = meta.get("cast")
    cast_ids: list[str] = []
    if isinstance(cast, list):
        cast_ids = [item for item in cast if isinstance(item, str) and item.strip()]
    if not cast_ids:
        errors.append("cast が空です（1人以上の speaker_id が必要）")

    attributes = meta.get("attributes")
    if not isinstance(attributes, dict):
        attributes = {}
        if cast_ids:
            errors.append("attributes がありません（cast 全員の属性名を入れる）")

    labels: dict[str, str] = {}
    for speaker_id in cast_ids:
        label = attributes.get(speaker_id)
        if not isinstance(label, str) or not label.strip():
            errors.append(f"attributes に {speaker_id} の属性名がありません")
            continue
        labels[speaker_id] = label.strip()
    if len(set(labels.values())) != len(labels):
        warnings.append("同じ属性名が複数のキャストに付いています（聞き分けが難しくなる）")

    # --- 属性名と性別（男性キャラに「女子高生」等が付いていないか）--------
    cast_roles = parse_cast_roles(args.cast_roles)
    for speaker_id, label in labels.items():
        role = cast_roles.get(speaker_id)
        if not role:
            continue
        hits = [term for term in ROLE_NG_TERMS[role] if term in label]
        if hits:
            warnings.append(
                f"attributes[{speaker_id}]（{label}）が性別（{role}）と合いません（{', '.join(hits)}）"
            )

    # --- lines --------------------------------------------------------
    lines = meta.get("lines")
    if not isinstance(lines, list) or not lines:
        errors.append("lines が空です")
        lines = []

    previous_t = -1.0
    present_seen = False
    texts: list[str] = [scene_note] if isinstance(scene_note, str) else []
    for index, line in enumerate(lines):
        if not isinstance(line, dict):
            errors.append(f"lines[{index}] がオブジェクトではありません")
            continue
        speaker_id = line.get("speaker_id")
        text = line.get("text")
        t = as_number(line.get("t"), -1)
        if not isinstance(speaker_id, str) or speaker_id not in cast_ids:
            errors.append(f"lines[{index}] の speaker_id（{speaker_id}）が cast にありません")
        present = line.get("present")
        if present is not None:
            if not isinstance(present, list) or not present:
                errors.append(f"lines[{index}] の present は空でない配列にしてください")
            else:
                present_seen = True
                if len(present) > MAX_PRESENT:
                    errors.append(
                        f"lines[{index}] の present が {len(present)} 人（最大 {MAX_PRESENT} 人）"
                    )
                unknown_present = [
                    str(item) for item in present if not isinstance(item, str) or item not in cast_ids
                ]
                if unknown_present:
                    errors.append(
                        f"lines[{index}] の present に cast 外の id があります（{', '.join(unknown_present)}）"
                    )
        if not isinstance(text, str) or not text.strip():
            errors.append(f"lines[{index}] の text が空です")
        else:
            texts.append(text)
            # 括弧書きの演出・読みが残っていると TTS がそのまま読む
            if re.search(r"[（(][^（）()]{1,80}[）)]", text):
                warnings.append(
                    f"lines[{index}] に括弧書きが残っています（TTS が演出まで読む）"
                )
            length = len(text.strip())
            if not LINE_TEXT_LIMITS[0] <= length <= LINE_TEXT_LIMITS[1]:
                warnings.append(
                    f"lines[{index}] が {length} 文字（{LINE_TEXT_LIMITS[0]}〜{LINE_TEXT_LIMITS[1]} 文字に収めたい）"
                )
            elif not LINE_TEXT_IDEAL[0] <= length <= LINE_TEXT_IDEAL[1]:
                warnings.append(
                    f"lines[{index}] が {length} 文字。{LINE_TEXT_IDEAL[0]}〜{LINE_TEXT_IDEAL[1]} 文字が目安"
                )
        if not 0 <= t <= duration:
            errors.append(f"lines[{index}] の t（{t}）が枠外です（0〜{duration:.0f} 秒）")
        elif t < previous_t:
            warnings.append(f"lines[{index}] の t が前の行より前です（並べ替えて再生される）")
        previous_t = max(previous_t, t)
        line_attribute = line.get("attribute")
        if isinstance(line_attribute, str) and line_attribute.strip():
            expected = labels.get(speaker_id if isinstance(speaker_id, str) else "")
            if expected and line_attribute.strip() != expected:
                errors.append(
                    f"lines[{index}] の属性（{line_attribute.strip()}）が枠の attributes（{expected}）と違います"
                )
        # 調子・動きの字幕（読み上げない）。長いと字幕の行が伸びるので警告に留める。
        cue = line.get("cue")
        if cue is not None:
            if not isinstance(cue, str):
                warnings.append(
                    f"lines[{index}] の cue は文字列にしてください（字幕にだけ添える調子・動き）"
                )
            else:
                cue_text = cue.strip()
                if not cue_text:
                    warnings.append(f"lines[{index}] の cue が空です（付けるなら「小声で」など）")
                elif len(cue_text) > MAX_CUE_LEN:
                    warnings.append(
                        f"lines[{index}] の cue が {len(cue_text)} 文字"
                        f"（{MAX_CUE_LEN} 文字以内。字幕の行が伸びる）"
                    )

    if present_seen and lines and not isinstance(lines[0].get("present"), list):
        warnings.append(
            "最初の行に present がありません（途中入店の聞き手に人数が出るまで時間がかかる）"
        )

    # --- 時間の散らばり（冒頭に固まると枠の大半が無音になる）----------------
    if lines and duration > 0:
        last_t = max(as_number(line.get("t"), 0) for line in lines if isinstance(line, dict))
        if last_t < duration * 0.5:
            warnings.append(
                f"会話が枠の前半に偏っています（最後の行 t={last_t:.0f} / 枠 {duration:.0f} 秒）"
            )

    # --- 行数（少ないと t を引き伸ばされて「ほぼ無音」の枠になる）------------
    if lines and args.min_lines and len(lines) < args.min_lines:
        warnings.append(
            f"行数が {len(lines)} 行（{duration:.0f} 秒の枠は {args.min_lines} 行以上にしたい）"
        )

    # --- se -----------------------------------------------------------
    sound_keys = set(args.sound_keys or []) or load_sound_keys()
    sfx_aliases = load_sfx_aliases()
    se = meta.get("se")
    if not isinstance(se, list):
        errors.append("se が配列ではありません")
        se = []
    for index, item in enumerate(se):
        if not isinstance(item, dict):
            errors.append(f"se[{index}] がオブジェクトではありません")
            continue
        sound = item.get("sound")
        t = as_number(item.get("t"), -1)
        if not isinstance(sound, str) or not sound.strip():
            errors.append(f"se[{index}] の sound が空です")
        elif sound_keys and sound not in sound_keys:
            alias = sfx_aliases.get(sound)
            if alias and alias in sound_keys:
                warnings.append(
                    f"se[{index}] の sound（{sound}）は廃止キーです"
                    f"（{alias} として鳴ります）。台本は {alias} に直す"
                )
            else:
                errors.append(f"se[{index}] の sound（{sound}）が未定義です（有効: {', '.join(sorted(sound_keys))}）")
        label = str(item.get("label") or "")
        # 隙間を埋める「店内の気配」（role: ambience）は、遠くの席の物音なので
        # 誰も反応しないのが正しい。動作の一致・反応の判定から外す。
        if is_ambience_se(item):
            if not 0 <= t <= duration:
                errors.append(f"se[{index}] の t（{t}）が枠外です（0〜{duration:.0f} 秒）")
            continue
        # 動作に合わない効果音（手書きに typing、スマホに typing など）。
        # 音源の無い動作は「鳴らさない（無音）」が正しい。
        near_text = " ".join(
            str(line.get("text") or "")
            for line in lines
            if isinstance(line, dict)
            and abs(as_number(line.get("t"), 0.0) - t) <= 8.0
        )
        fit = sfx_fit_finding(str(sound or ""), label, near_text)
        if fit is not None:
            expected = tuple(fit["expected"])
            if fit["verdict"] == "drop" or not expected:
                warnings.append(
                    f"se[{index}] の効果音（{sound}）は動作に合いません"
                    f"（「{fit['cue']}」に鳴らす音源が無い）。この効果音は置かない（無音にする）"
                )
            else:
                warnings.append(
                    f"se[{index}] は「{fit['cue']}」に {sound} が付いています。"
                    f"{expected[0]} にする（当てはまらない音は置かない）"
                )
        if not 0 <= t <= duration:
            errors.append(f"se[{index}] の t（{t}）が枠外です（0〜{duration:.0f} 秒）")

    # --- se の密度・偏り・背景の淹れる音 ---------------------------------
    se_items = [item for item in se if isinstance(item, dict)]
    line_times = [as_number(line.get("t"), 0.0) for line in lines if isinstance(line, dict)]
    # 隙間埋めの「気配」（role: ambience）は台詞に紐づかないので、偏り・動作音の
    # 判定から外す（密度＝鳴っている音の量なので、そちらには数える）。
    audible = [item for item in se_items if not is_ambience_se(item)]
    sounds = [str(item.get("sound") or "") for item in audible]
    if se_items and duration >= 1500:  # 25 分未満は件数がぶれるので見ない
        density_warning = sfx_per_hour_warning(profile, len(se_items), duration)
        if density_warning:
            warnings.append(density_warning)
        # 同じ音ばかり鳴っていないか（cup_put / chair_pull に偏る事例があった）
        counts = Counter(sounds)
        if sounds:
            top_sound, top_count = counts.most_common(1)[0]
            if len(sounds) >= 8 and top_count / len(sounds) > SFX_DOMINANT_RATIO:
                warnings.append(
                    f"効果音が {top_sound} に偏っています（{len(sounds)} 個中 {top_count} 個）。"
                    "場面に合う別の音（typing / ice_glass / page_turn など）も混ぜる"
                )
        # 客の動作音がまったく無い枠（「効果音の一部が鳴っていない」と感じられる）
        if not args.phone:
            missing = [sound for sound in ACTION_SFX if sound not in counts]
            if len(missing) == len(ACTION_SFX):
                warnings.append(
                    "客の動作の効果音（cup_put / page_turn / typing など）が 1 つもありません。"
                    "動作に紐づく音を入れる"
                )
            # 背景でマスターがコーヒーを淹れている音（ミル → エスプレッソ）
            brew = counts.get("coffee_brew", 0) + counts.get("coffee_grinder", 0)
            low, high = scene_brew_per_hour(profile)
            want = low * duration / 3600.0
            if brew == 0:
                warnings.append(
                    "背景の淹れる音（coffee_brew = ミル → エスプレッソ）が 1 回もありません。"
                    f"1 時間に {low}〜{high} 回、会話の途中に置く"
                )
            elif brew < want:
                warnings.append(
                    f"背景の淹れる音（coffee_brew）が {brew} 回。1 時間に {low}〜{high} 回が目安"
                )

    # --- 効果音の位置と反応（唐突に鳴らないか）----------------------------

    # 退場の効果音（枠の終盤の chair_pull / door_open 等）のあとに会話が続く
    exit_times = [
        as_number(item.get("t"), 0.0)
        for item in se_items
        if str(item.get("sound") or "") in EXIT_SFX
        and as_number(item.get("t"), 0.0) >= duration * EXIT_SFX_RATIO
    ]
    if exit_times and line_times:
        last_exit = max(exit_times)
        after = [t for t in line_times if t > last_exit + EXIT_TALK_GRACE_SEC]
        if after:
            warnings.append(
                f"退場の効果音（t={last_exit:.0f}）のあとにセリフが {len(after)} 行あります"
                "（最後は退場の音で終える）"
            )

    # 枠の途中で店を出ていないか（チャンクごとに場面を完結させると起こる）
    mid_exits = [
        as_number(item.get("t"), 0.0)
        for item in se_items
        if str(item.get("sound") or "") in DOOR_EXIT_SFX
        and not is_short_scene_se(item)
        and duration * 0.08 <= as_number(item.get("t"), 0.0) < duration * 0.90
    ]
    if mid_exits:
        warnings.append(
            f"枠の途中でドアの開閉が {len(mid_exits)} 回あります"
            "（全員退店は最後の 1 回だけ。チャンク境界で場面を完結させない）"
        )

    # 退店直後の「外の描写」（聞き手は店内の席にいる）
    if mid_exits:
        outside_lines = []
        for line in lines:
            if not isinstance(line, dict):
                continue
            text = str(line.get("text") or "")
            t = as_number(line.get("t"), 0.0)
            hit = next((term for term in OUTSIDE_SCENE_TERMS if term in text), "")
            if hit and any(0 <= t - exit_t <= 60.0 for exit_t in mid_exits):
                outside_lines.append(f"t={t:.0f}:{hit}")
        if outside_lines:
            warnings.append(
                "退店のあとに店の外の描写があります（"
                + ", ".join(outside_lines[:4])
                + "）。聞き手は店内の席にいる"
            )

    # 実際には流していない BGM・店内音楽を話題にしていないか
    bgm_lines = [
        f"t={as_number(line.get('t'), 0):.0f}"
        for line in lines
        if isinstance(line, dict)
        and any(term in str(line.get("text") or "") for term in BGM_TERMS)
    ]
    if bgm_lines:
        warnings.append(
            "店内 BGM・有料音楽を話題にしています（"
            + ", ".join(bgm_lines[:4])
            + "）。実際に鳴る環境音の話にする"
        )

    # 台詞に英単語・日本語以外の文字が混ざっていないか（2026-12-23 の実測。
    # 「舞っている flakes が」「ざわざواした」は TTS が読めず字幕も壊れて見える）
    anomaly_lines = [
        f"t={as_number(line.get('t'), 0):.0f}"
        for line in lines
        if isinstance(line, dict) and text_anomaly_findings([line], limit=1)
    ]
    if anomaly_lines:
        warnings.append(
            "台詞に英単語・日本語以外の文字が混ざっています（"
            + ", ".join(anomaly_lines[:4])
            + "）。台詞は日本語だけで書く"
        )

    # 実在の企業・サービス名が残っていないか（raw 経路は生成時に一般名詞へ
    # 言い換えるが、一覧に無い実名は残る。2026-12-23 のアーカイブで Suica・無印）
    brand_hits = brand_name_findings([line for line in lines if isinstance(line, dict)])
    if brand_hits:
        brand_names = ", ".join(str(item.get("name") or "") for item in brand_hits[:4])
        warnings.append(
            "実在の企業・サービス名が台詞に出ています（"
            + brand_names
            + "）。一般名詞に言い換える（例: 近所の喫茶店・動画サイト・交通系ICカード）"
        )

    # 1人（電話）の枠も店内の席から話す。歩きながらの通話（足音）だけを警告する
    if args.phone:
        walking = [
            f"footsteps(t={as_number(item.get('t'), 0):.0f})"
            for item in se_items
            if str(item.get("sound") or "") == "footsteps"
        ]
        if walking:
            warnings.append(
                "1人（電話）の枠に足音があります（"
                + ", ".join(walking)
                + "）。席に座ったままの通話にして、店内の音（cup_put / page_turn / phone_tap）にする"
            )
        # 店内に居ることが分かる動作音が 1 つも無いと、外を歩きながら話しているように聞こえる
        if se_items and not any(
            str(item.get("sound") or "") in INDOOR_SFX for item in se_items
        ):
            warnings.append(
                "1人（電話）の枠に店内の効果音（cup_put / page_turn / phone_tap など）がありません。"
                "席に座っていることが分かる音を 1 つ入れる（舞台は店内）"
            )

        # 通話の手がかりが冒頭にあるか（無いと「独り言」に聞こえる）。
        # D1 実測では 3 つの 1 人枠のうち 2 つが「もしもし」無しの独り言だった。
        opening = [str(line.get("text") or "") for line in lines if isinstance(line, dict)][:10]
        if not any(cue in text for cue in PHONE_STRONG_CUES for text in opening):
            warnings.append(
                "1人（電話）の枠なのに、冒頭 10 行に「もしもし」「電話」など通話の手がかりがありません"
                "（独り言に聞こえる）"
            )

    # 鳴った直後に誰も反応していない効果音
    if line_times:
        last_line_t = max(line_times)
        orphans = []
        for item in se_items:
            # 隙間埋めの「気配」は遠くの席の物音なので、反応の行が無いのが正しい
            if is_ambience_se(item):
                continue
            t = as_number(item.get("t"), -1)
            if t < 0:
                continue
            # 退場の音は「最後に鳴って終わる」ので、反応の行が無いのが正しい
            if str(item.get("sound") or "") in EXIT_SFX and t > last_line_t:
                continue
            # 背景の淹れる音（マスターの作業音）は店の空気なので、反応させないのが正しい
            if str(item.get("sound") or "") in BACKGROUND_SFX:
                continue
            if not any(t - 1.0 <= line_t <= t + SE_REACTION_SEC for line_t in line_times):
                orphans.append(f"{item.get('sound')}(t={t:.0f})")
        if orphans:
            warnings.append(
                f"効果音 {len(orphans)} 個がセリフから離れています（{', '.join(orphans[:5])}）。"
                "鳴った直後に誰かが反応する形にする"
            )

    # ドアの開閉が同時に鳴っていないか（13:00 の 12:27 / 18:00 の 01:55 で発生）。
    # 「開いてすぐ閉じた」は人来た情報として矛盾し、誰も反応しないと空間が崩れる。
    simultaneous = door_pair_findings(se_items)
    if simultaneous:
        places = ", ".join(f"{item['sounds']}(t={item['t']:.0f})" for item in simultaneous[:3])
        warnings.append(
            f"ドアの開閉が同じ秒に鳴っています（{places}）。開閉は 1 往復ずつ離して置き、"
            "入店なら直後に誰かが反応する形にする"
        )
    # 隙間埋めに使ってよい音（状態を変えない音）だけか
    state_changing = [
        str(item.get("sound") or "")
        for item in se_items
        if is_ambience_se(item) and str(item.get("sound") or "") not in AMBIENCE_SFX
    ]
    if state_changing:
        warnings.append(
            f"隙間埋め（role: ambience）に {', '.join(sorted(set(state_changing)))} が入っています。"
            "ドア・ベル・椅子・足音は入退店の情報になるので、環境音（"
            + " / ".join(AMBIENCE_SFX)
            + "）だけにする"
        )

    # --- 会話の呼吸（相槌の連続・「間」の数）------------------------------
    line_texts = [str(line.get("text") or "") for line in lines if isinstance(line, dict)]

    # 季節の話題に寄っていないか（D1 実測の上位は 90 語/時を超えていた）
    if line_texts and duration > 0:
        season_per_hour = season_term_count("\n".join(line_texts)) * 3600.0 / duration
        if season_per_hour > SEASON_TERMS_PER_HOUR_MAX:
            warnings.append(
                f"季節語が 1 時間あたり {season_per_hour:.0f} 語（目安 {SEASON_TERMS_PER_HOUR_MAX} 以下）。"
                "季節は背景に留め、時期を問わない話題を混ぜる"
            )
        phrase_lines = sum(1 for text in line_texts if SEASON_PHRASE in text)
        if phrase_lines > SEASON_PHRASE_LINES_MAX:
            warnings.append(
                f"「{SEASON_PHRASE}」が {phrase_lines} 行（{SEASON_PHRASE_LINES_MAX} 行まで）。"
                "飲み物の言い回しを変える"
            )

    run_term = ""
    run_len = 0
    for text in line_texts:
        bare = re.sub(r"[\s…‥。、，．,.・！？!?ー~〜\-—―:;：；「」『』（）()]", "", text)
        term = next((word for word in BACKCHANNEL_TERMS if bare == word), "")
        if term and term == run_term:
            run_len += 1
        else:
            run_term, run_len = term, 1
        if run_term and run_len == BACKCHANNEL_RUN_LIMIT + 1:
            warnings.append(f"相槌「{run_term}」が {run_len} 回続いています（単調に聞こえる）")
            run_term, run_len = "", 0  # 同じ連続で何度も出さない

    pauses = sum(1 for text in line_texts if is_pause_text(text))
    if line_texts and duration > 0:
        max_pauses = max(
            3, int(round(PAUSE_LINES_PER_HOUR_MAX * duration / 3600.0))
        )
        if pauses > max_pauses:
            warnings.append(
                f"「……」だけの行が {pauses} 行（1 時間あたり {PAUSE_LINES_PER_HOUR_MAX} 行まで）。"
                "間を記号で埋めすぎない"
            )
    pause_run = 0
    for text in line_texts:
        if is_pause_text(text):
            pause_run += 1
            if pause_run > MAX_CONSECUTIVE_PAUSES:
                warnings.append(
                    f"「……」だけの行が {pause_run} 行連続しています（連続させない）"
                )
                pause_run = 0
        else:
            pause_run = 0

    # --- 「帰る宣言」が早すぎないか -------------------------------------
    if duration > 0:
        for line in lines:
            if not isinstance(line, dict):
                continue
            text = str(line.get("text") or "")
            t = as_number(line.get("t"), 0.0)
            hit = next((word for word in EXIT_ANNOUNCE_TERMS if word in text), "")
            if hit and t < duration * EXIT_ANNOUNCE_RATIO:
                warnings.append(
                    f"「{hit}」が枠の途中（t={t:.0f}）にあります（会計・退場は最後に一度だけ）"
                )
                break

    # --- 「帰る宣言」のあと退店せずに会話が続く（引き延ばし）-------------
    lint_lines = [line for line in lines if isinstance(line, dict)]
    lingers = exit_linger_findings(lint_lines, se_items, duration)
    if lingers:
        first = lingers[0]
        warnings.append(
            f"「{first['term']}」のあと {first['sec']:.0f} 秒・{first['lines']} 行"
            " 退店せずに会話が続いています（予告したら立ち上がる動作と最後の一言だけにする）"
        )

    # --- 最後の door_close の直前に椅子・足音が無い（いきなり閉まる）--------
    departures = exit_departure_findings(lint_lines, se_items, duration)
    if departures:
        first = departures[0]
        missing = "・".join(str(item) for item in first["missing"])
        warnings.append(
            f"t={float(first['door_t']):.0f} の閉まる音の直前に {missing} がありません"
            f"（最後の台詞 t={float(first['last_line_t']):.0f} の"
            f" {float(first['gap']):.0f} 秒後）。最後の一言 → 椅子 → 足音 → ドアの順にする"
        )

    # --- 枠の終わりの別れの挨拶ループ（締めの挨拶で尺を増やしている）------
    loops = farewell_loop_findings(lint_lines, duration)
    if loops:
        first = loops[0]
        warnings.append(
            f"枠の終わり（t={first['t']:.0f} から）に別れの挨拶が {first['lines']} 行あり、"
            f"同じ一文を {first['same']} 回言っています（締めの挨拶で尺を増やさない）"
        )

    # --- 同じ数行の並びが周期で回っていないか（別れの挨拶ループの本体）------
    cycles = cycle_findings(lint_lines)
    if cycles:
        first = cycles[0]
        warnings.append(
            f"t={first['t']:.0f} から {first['lines']} 行が {first['period']} 行の周期で"
            "くり返されています（「はい→失礼します→またね」のような機械的なループ）。"
            "1 周で終えて退店の動作へ進める"
        )

    # --- 別れの挨拶のあとに同じ組が会話へ戻っていないか（偽の退店）----------
    resumes = farewell_resume_findings(lint_lines, se_items)
    if resumes:
        first = resumes[0]
        warnings.append(
            f"t={first['t']:.0f} で別れの挨拶（{first['lines']} 行）をしたあと、"
            f"t={first['after']:.0f} から同じ組が会話を再開しています"
            "（別れの挨拶をしたら同じ組は退場させる）"
        )

    # --- 店内の枠に屋外の情景（信号・横断歩道など）-----------------------
    if not args.phone:
        outdoors = outdoor_scene_findings(lint_lines)
        if outdoors:
            detail = ", ".join(f"t={item['t']:.0f}:{item['term']}" for item in outdoors)
            warnings.append(
                f"店内の枠に屋外の情景があります（{detail}）。"
                "聞き手は店内の席なので、信号・横断歩道・クラクションは出さない"
            )

    # --- 舞台そのものが店の外になっていないか（sceneNote・効果音の label）--
    premises = premises_findings(meta.get("sceneNote"), se_items)
    if premises:
        detail = ", ".join(f"{item['where']}:{item['term']}" for item in premises[:3])
        warnings.append(
            f"舞台が店の外になっています（{detail}）。"
            "sceneNote も効果音の label もカフェの店内（席）に固定する"
        )

    # --- セリフに混ざる地の文（情景の描写）--------------------------------
    narrations = narration_findings(lint_lines)
    if narrations:
        detail = ", ".join(f"t={item['t']:.0f}:{item['tail']}" for item in narrations[:3])
        warnings.append(
            f"情景の描写（地の文）がセリフに混ざっています（{detail}）。"
            "情景は sceneNote にだけ書き、セリフは誰かが口にした言葉にする"
        )

    # --- セリフに混ざるト書き（動作の説明）--------------------------------
    tokugakis = tokugaki_findings(lint_lines)
    if tokugakis:
        detail = ", ".join(f"t={item['t']:.0f}:{item['tail']}" for item in tokugakis[:3])
        warnings.append(
            f"動作の説明（ト書き）がセリフに混ざっています（{detail}）。"
            "動作は書かず、話者が口にした言葉だけを並べる"
        )

    # --- 1 人枠なのに居ない相手へ呼びかけている----------------------------
    if len(meta.get("cast") or []) <= 1:
        solos = solo_address_findings(lint_lines)
        if solos:
            detail = ", ".join(f"t={item['t']:.0f}:{item['term']}" for item in solos[:3])
            warnings.append(
                f"出演が 1 人の枠で居ない相手へ呼びかけています（{detail}）。"
                "独り言なら相手の返事も書かない（呼びかけ・相槌を混ぜない）"
            )

    # --- 身体接触（音のしない動作は字幕だけで浮く）------------------------
    contacts = contact_findings(lint_lines)
    if contacts:
        detail = ", ".join(f"t={item['t']:.0f}:{item['term']}" for item in contacts[:3])
        warnings.append(
            f"身体接触の描写があります（{detail}）。"
            "肩を叩く・手を握る・腕を組む等は書かず、退店は動作と一言だけにする"
        )

    # --- 約束の時期の食い違い（週末 → 来週）------------------------------
    conflicts = promise_conflict_findings(lint_lines)
    if conflicts:
        first = conflicts[0]
        warnings.append(
            f"約束の時期が食い違っています（t={first['t']:.0f}: "
            f"「{first['a']}」の {first['gap']:.0f} 秒後に「{first['b']}」）。"
            "同じ会話では時期を 1 つに決める"
        )

    # --- 効果音の説明（字幕に出る）が制作側の言葉になっていないか ----------
    labels = sfx_label_findings(se_items)
    if labels:
        detail = ", ".join(f"t={item['t']:.0f}:{item['label']}" for item in labels[:3])
        warnings.append(
            f"効果音の説明に制作側の言葉があります（{detail}）。"
            "字幕にそのまま出るので「〜音」の短い形にする（「背景音」「環境音」は使わない）"
        )
    missing_labels = missing_sfx_label_findings(se_items, limit=99)
    if missing_labels:
        sounds = ", ".join(sorted({str(item["sound"]) for item in missing_labels})[:5])
        warnings.append(
            f"効果音の説明（label）が無いものが {len(missing_labels)} 個あります（{sounds}）。"
            "字幕では「物音」になるため、短い説明を付ける"
        )

    # --- 席の組が音も無しに入れ替わっていないか（唐突な交代）---------------
    swaps = group_swap_findings(lint_lines, se_items)
    if swaps:
        first = swaps[0]
        kind = "全員入れ替え" if first.get("swap") else "増減"
        warnings.append(
            f"t={first['t']:.0f} で組が入れ替わっています（{kind} "
            f"+{int(first['added'])}/-{int(first['removed'])} 人・動作の音なし）。"
            "`present` を変える行の前後に入店（door_open）か椅子（chair_pull）の音を置く"
        )

    # --- 話者がその行の present に居ない（居ない人が喋っている）------------
    missing_present = speaker_not_in_present_findings(lint_lines)
    if missing_present:
        detail = ", ".join(
            f"t={float(item['t']):.0f}:{item['speaker']}" for item in missing_present[:3]
        )
        warnings.append(
            f"話している人がその行の present に居ません（{detail}）。"
            "話す人は必ずその行の present に入れる"
        )

    # --- 範囲の途中で初めて席に現れた人物に入店・着席の合図が無い -----------
    firsts = first_appearance_cue_findings(lint_lines, se_items)
    if firsts:
        detail = ", ".join(
            f"t={float(item['t']):.0f}:{item['speaker']}" for item in firsts[:3]
        )
        warnings.append(
            f"途中で初めて席に現れた人物に合図の音がありません（{detail}）。"
            "入店（door_open）か椅子（chair_pull）の音を前後 30 秒に置く"
        )

    # --- 組をまたいだ話題の使い回し -------------------------------------
    # 1 つの組の中の繰り返し（上）とは別に、組が変わっても同じモチーフを
    # やり直していないかを見る（片付け・道具の手入れ・靴・看板・スマホ・読書など）。
    motifs = motif_repeat_findings(lint_lines)
    if motifs:
        first = motifs[0]
        warnings.append(
            f"同じ話題（{first['motif']}）が {int(first['blocks'])} 組で"
            f" {int(first['lines'])} 行やり直されています。組が変わったら話題も変える"
        )

    # --- 使い回しの話題 -------------------------------------------------
    repeat_terms = [word for word in (args.repeat_topics or []) if word] or list(
        REPEATED_TOPIC_TERMS
    )
    for term in repeat_terms:
        hits = sum(1 for text in texts if term in text)
        if hits > REPEATED_TOPIC_MAX_LINES:
            warnings.append(
                f"「{term}」が {hits} 行で出てきます"
                f"（{REPEATED_TOPIC_MAX_LINES} 行まで。使うなら役割を変える）"
            )

    # --- 校正（誤字脱字の疑い）------------------------------------------
    proof = proofread_slot([line for line in lines if isinstance(line, dict)])
    if proof:
        kinds = Counter(str(item.get("kind") or "") for item in proof)
        detail = "／".join(f"{kind}={count}" for kind, count in kinds.most_common())
        where = ", ".join(f"t={as_number(item.get('t'), 0.0):.0f}" for item in proof[:4])
        warnings.append(
            f"誤字脱字の疑いが {len(proof)} 件あります（{detail}・{where}）。"
            "同じ語の二重・句読点の連続・括弧の不一致・接続の重なりを直す"
        )

    # --- 同じ語の繰り返し（同じ話題の引き延ばし）------------------------
    topics = topic_concentration([line for line in lines if isinstance(line, dict)])
    if topics:
        detail = ", ".join(f"{item['word']}×{item['lines']}" for item in topics[:3])
        warnings.append(
            f"同じ時間帯に同じ語が繰り返されています（{detail}）。"
            "1 つの話題は 3〜5 分で着地させ、切り口か相手を変える"
        )
    slot_topics = topic_slot_findings([line for line in lines if isinstance(line, dict)])
    if slot_topics:
        detail = ", ".join(f"{item['word']}×{item['lines']}" for item in slot_topics[:3])
        warnings.append(
            f"枠全体で同じ語が繰り返されています（{detail}）。"
            "話題を 3〜5 分で切り替え、同じ話を引き延ばさない"
        )

    # --- 枠の終わりを「……」で埋めていないか ---------------------------
    tail_pauses = tail_pause_findings(
        [line for line in lines if isinstance(line, dict)], duration
    )
    if tail_pauses:
        last = "末尾" if any(item.get("last") for item in tail_pauses) else "終盤"
        warnings.append(
            f"枠の{last}（最後の {int(TAIL_PAUSE_GUARD_SEC)} 秒）に「……」だけの行が"
            f" {len(tail_pauses)} 行あります（残り時間を記号で埋めない。会話で終える）"
        )

    # --- 退店した組が同じ枠で会話を再開していないか ----------------------
    resumes = exit_resume_findings(
        [line for line in lines if isinstance(line, dict)], se_items, duration
    )
    if resumes:
        first = resumes[0]
        warnings.append(
            f"t={as_number(first.get('t'), 0.0):.0f} で退店した組が"
            f" t={as_number(first.get('after'), 0.0):.0f} から会話を再開しています"
            "（同じ枠で再入店させない）"
        )

    # --- 同じ一文の繰り返し（別れの挨拶ループ）---------------------------
    # 実測 2026-12-07 の 21:00 は「お疲れ様でした。」×18、「失礼します。」×16、
    # 「おやすみなさい。」×13 で終盤を埋めていた。話題の偏りでは拾えない。
    repeats = repeated_line_findings([line for line in lines if isinstance(line, dict)])
    if repeats:
        detail = ", ".join(f"×{int(item['count'])}" for item in repeats[:3])
        where = ", ".join(f"t={as_number(item['first_t'], 0.0):.0f}" for item in repeats[:3])
        warnings.append(
            f"同じ一文が繰り返されています（{detail} / {where}）。"
            "同じ台詞を並べて尺を埋めない（1 回ずつ言えば足りる）"
        )

    # --- 短い間の「ほぼ同じ台詞」（完全一致の言い直し）----------------------
    duplicates = near_duplicate_findings(lint_lines)
    if duplicates:
        detail = ", ".join(
            f"t={float(item['prev_t']):.0f}→{float(item['t']):.0f}"
            f"（{float(item['ratio']):.2f}）"
            for item in duplicates[:3]
        )
        warnings.append(
            f"短い間にほぼ同じ台詞が {len(duplicates)} 組あります（{detail}）。"
            "同じことを言い直さず、相手の言葉を受けて進める"
        )

    # --- 同じ役の行の重複（同じ話者が続けて話す・言い直し）------------------
    # 1 人枠（話者が 1 人だけ）は同じ話者が続くのが成立条件なので対象外。
    same_runs = same_speaker_run_findings(lint_lines)
    if same_runs:
        detail = ", ".join(
            f"t={float(item['t']):.0f}（{int(item['lines'])} 行・{item['speaker']}）"
            for item in same_runs[:3]
        )
        warnings.append(
            f"同じ役が続けて話しています（{detail}）。2 人以上の枠では 1 行ごとに"
            "話者を交代する（1 人枠は除く）"
        )
    same_duplicates = same_speaker_near_duplicate_findings(lint_lines)
    if same_duplicates:
        detail = ", ".join(
            f"t={float(item['prev_t']):.0f}→{float(item['t']):.0f}"
            for item in same_duplicates[:3]
        )
        warnings.append(
            f"同じ役がほぼ同じ台詞を言い直しています（{detail}）。"
            "直前の行と同じ内容・言い回しを繰り返さない"
        )

    # --- 1 行に 3 文以上（v15: 1 行は 1〜2 文まで）---------------------------
    long_sentences = long_sentence_findings(lint_lines)
    if long_sentences:
        detail = ", ".join(
            f"t={float(item['t']):.0f}（{int(item['sentences'])} 文）"
            for item in long_sentences[:3]
        )
        warnings.append(
            f"1 行に 3 文以上入っている行があります（{detail}）。"
            "1 行は 1〜2 文までにし、2 文目は 1 文目の補足・共感・展開にとどめる"
        )

    # --- 同じ話者が自分の問いに自分で答えている -----------------------------
    self_answers = self_answer_findings(lint_lines)
    if self_answers:
        detail = ", ".join(
            f"t={float(item['t']):.0f}:{item['term']}" for item in self_answers[:3]
        )
        warnings.append(
            f"同じ話者が自分の問いに自分で答えています（{detail}）。"
            "問いかけたら相手の行を挟む"
        )

    # --- 別れの挨拶の使い回し -------------------------------------------
    greetings = farewell_greeting_findings(
        [line for line in lines if isinstance(line, dict)], duration
    )
    if greetings:
        detail = ", ".join(f"{item['term']}×{int(item['lines'])}" for item in greetings[:3])
        warnings.append(
            f"別れの挨拶が繰り返されています（{detail}）。"
            "1 人が 1 回ずつにし、締めたあと会話を再開しない"
        )

    # --- 話題の切り替え定型句の多用 -------------------------------------
    switches = topic_switch_findings(
        [line for line in lines if isinstance(line, dict)], duration
    )
    if switches:
        detail = ", ".join(
            f"{item['term']}×{int(item['lines'])}({float(item['per_hour']):.1f}/時)"
            for item in switches[:3]
        )
        warnings.append(
            f"話題の切り替えが定型句に寄っています（{detail}）。"
            "相手の発言・効果音・目の前の物から入る切り替えも混ぜる"
        )

    # --- 話題・組の切り替えの直前に「間」が無い（唐突な切り替え）--------
    beats = switch_pause_findings(
        [line for line in lines if isinstance(line, dict)], se_items
    )
    if beats:
        first = beats[0]
        kind = "組の入れ替え" if first.get("kind") == "group" else "話題の切り替え"
        warnings.append(
            f"t={float(first['t']):.0f} の{kind}の前に「……」が {int(first['pauses'])} 行しかありません"
            f"（同種 {len(beats)} か所）。切り替えの前は「……。」だけの行を 2〜3 行置く"
        )

    # --- 同じ組が居続ける（席の回転率）----------------------------------
    segments = group_segment_findings([line for line in lines if isinstance(line, dict)])
    if segments:
        first = segments[0]
        warnings.append(
            f"t={float(first['t']):.0f} から同じ組が {int(first['sec']) // 60} 分居続けています。"
            "組の入れ替えは 1 枠 2〜3 回（15〜25 分ごと）にし、20 分を超えたら椅子・入店の音で交代する"
        )

    # --- 1 人だけが喋り続けている（独白で尺を稼ぐ）----------------------
    monologues = monologue_findings([line for line in lines if isinstance(line, dict)])
    if monologues:
        first = monologues[0]
        warnings.append(
            f"t={float(first['t']):.0f} から {first['speaker']} が 1 人で "
            f"{int(first['lines'])} 行（{int(first['sec'])} 秒）話しています（独白）。"
            "相方に振る・相槌を挟むなど会話に戻し、1 人で 4 行以上続けない"
        )

    # --- 行間（無言）が長すぎないか -------------------------------------
    # 20〜120 秒は generate.py が隙間へ店内の気配（role: ambience）を置いて埋める。
    # 2 分以上は環境音では持たない（ショートエピソードを入れる）ので、そこだけ警告する。
    gaps = long_gap_findings(
        [line for line in lines if isinstance(line, dict)],
        SHORT_EPISODE_GAP_SEC,
        limit=99,
    )
    if gaps:
        first = gaps[0]
        warnings.append(
            f"無言が {float(first['gap_sec']):.0f} 秒空く箇所が {len(gaps)} か所あります"
            f"（t={as_number(first['t'], 0.0):.0f} のあと）。"
            "2 分以上は環境音では持たないので、その間をショートエピソードで埋める"
            "（20〜120 秒は店内の気配の効果音で足りる）"
        )

    # --- NG ワード（プロンプトの禁止事項の二重チェック）------------------
    ng_words = parse_ng_words(args)
    for word in ng_words:
        if any(word in text for text in texts):
            errors.append(f"NG ワード「{word}」がセリフまたは sceneNote に含まれています")

    # --- レポート -------------------------------------------------------
    target = args.meta if args.meta != "-" else "(stdin)"
    print(f"[meta] {target}")
    print(f"  cast={len(cast_ids)} / lines={len(lines)} / se={len(se)} / ng_words={len(ng_words)}")
    for message in errors:
        print(f"  [ERROR] {message}")
    for message in warnings:
        print(f"  [WARN]  {message}")

    if errors:
        print(f"結果: NG（{len(errors)} 件のエラー）")
        return 1
    if warnings and args.strict:
        print(f"結果: NG（--strict: {len(warnings)} 件の警告）")
        return 1
    print("結果: OK" + (f"（警告 {len(warnings)} 件）" if warnings else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
