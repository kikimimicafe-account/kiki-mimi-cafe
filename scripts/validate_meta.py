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
    REPEATED_TOPIC_TERMS,
    SEASON_PHRASE,
    SEASON_PHRASE_LINES_MAX,
    SEASON_TERMS,
    SEASON_TERMS_PER_HOUR_MAX,
    repeated_scene_phrases,
    season_term_count,
)

DEFAULT_DURATION_SEC = 3600
SCENE_NOTE_LIMITS = (10, 80)  # これより短い/長いと脚注として不自然
SCENE_NOTE_IDEAL = (20, 60)
# 効果音の密度（1 時間あたり）。枠の長さに比例させて見る（30 分未満は判定しない）。
# 実測（2026-12-07T08:00）は 43 個/時で、試聴では「効果音が少なく、鳴っても気づかない」
# との指摘があった。下限は「隣の席が静かすぎない」、上限は「耳につかない」線。
SFX_PER_HOUR = (20, 60)
# 1 行の長さ（短すぎると相槌だけになり、長すぎると VOICEVOX が間延びする）
LINE_TEXT_LIMITS = (2, 120)
LINE_TEXT_IDEAL = (6, 45)
# 属性名と性別の食い違い（男性キャラに「女子高生」等）は画面にそのまま出るため機械的に見る。
# 誤検知で枠を落とさないよう警告に留め、--strict（CI）でだけ NG にする。
# 家族（兄・妹・母・父など）は話者本人の性別を決めないので比較しない（「兄の店を手伝う」等）。
GENDER_NG_TERMS = {
    "male": ("女子", "女性", "彼女", "お母さん", "ママ", "主婦", "女の子", "女子高生", "女子大生", "OL"),
    "female": ("男子", "男性", "彼氏", "お父さん", "パパ", "男の子", "男子高生", "男子学生"),
}

# ---------------------------------------------------------------
# 構成のチェック（試聴レビューの指摘を機械的に見る）
# ---------------------------------------------------------------
# 退場の合図。これ以降にセリフがあると「帰る宣言のあと会話が続く」枠になる。
# scripts/generate.py の EXIT_SFX と同じ定義（プロンプトの指示と検証を揃える）。
EXIT_SFX = ("chair_pull", "door_open", "door_close")
# 屋内の効果音。1 人（電話）の枠＝屋外では鳴らさない（generate.py の INDOOR_SFX と同じ）。
INDOOR_SFX = (
    "cup_put",
    "cup_put_table",
    "pour_water",
    "ice_glass",
    "page_turn",
    "typing",
    "coffee_grinder",
    "espresso_machine",
    "coffee_brew",
    "chair_pull",
    "door_close",
)
# 1 人（電話）の枠で、通話だと分かる手がかり（冒頭 10 行に必要）
PHONE_STRONG_CUES = ("もしもし", "電話", "受話器", "通話", "留守番電話")
# 背景の作業音（マスターがコーヒーを淹れている）。鳴ったことに誰も反応しなくてよい。
# scripts/generate.py の BACKGROUND_SFX と同じ定義。
BACKGROUND_SFX = ("coffee_brew",)
# 客の動作として置く音。1 枠に 1 回も無い音があると「効果音が鳴っていない」と感じる。
ACTION_SFX = ("cup_put", "cup_put_table", "pour_water", "page_turn", "typing", "phone_vibrate", "ice_glass", "footsteps")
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
# 「……」だけの行（間）の最低数
PAUSE_TEXT_RE = re.compile(r"^[\s…‥。、，．,.・！？!?ー~〜\-—―:;：；「」『』（）()]*$")
MIN_PAUSES = 3
# 「帰る宣言」が早すぎないか（枠のこの割合より前に出たら警告）
EXIT_ANNOUNCE_TERMS = ("お会計", "帰りましょう", "帰ろうか", "そろそろ行こう", "出ようか", "帰ります")
EXIT_ANNOUNCE_RATIO = 0.9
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


def parse_cast_gender(raw: str | None) -> dict[str, str]:
    """`--cast-gender young_man=male,plain_woman=female` を辞書にする。"""
    mapping: dict[str, str] = {}
    for chunk in (raw or "").split(","):
        if "=" not in chunk:
            continue
        speaker_id, gender = chunk.split("=", 1)
        speaker_id = speaker_id.strip()
        gender = gender.strip().lower()
        if speaker_id and gender in GENDER_NG_TERMS:
            mapping[speaker_id] = gender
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
        help="speaker_id=gender のカンマ区切り（例: young_man=male,plain_woman=female）。属性名の性別整合を見る",
    )
    parser.add_argument(
        "--phone",
        action="store_true",
        help="1人（電話）の枠として見る。屋内の効果音（cup_put 等）と通話の手がかり不足を警告する",
    )
    parser.add_argument(
        "--repeat-topics",
        nargs="*",
        help=f"使い回しを見る話題（未指定なら {'/'.join(REPEATED_TOPIC_TERMS)}）",
    )
    parser.add_argument("--strict", action="store_true", help="警告もエラーとして扱う（CI 用）")
    args = parser.parse_args()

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
    cast_gender = parse_cast_gender(args.cast_gender)
    for speaker_id, label in labels.items():
        gender = cast_gender.get(speaker_id)
        if not gender:
            continue
        hits = [term for term in GENDER_NG_TERMS[gender] if term in label]
        if hits:
            warnings.append(
                f"attributes[{speaker_id}]（{label}）が性別（{gender}）と合いません（{', '.join(hits)}）"
            )

    # --- lines --------------------------------------------------------
    lines = meta.get("lines")
    if not isinstance(lines, list) or not lines:
        errors.append("lines が空です")
        lines = []

    previous_t = -1.0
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
        if not isinstance(text, str) or not text.strip():
            errors.append(f"lines[{index}] の text が空です")
        else:
            texts.append(text)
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
        if not 0 <= t <= duration:
            errors.append(f"se[{index}] の t（{t}）が枠外です（0〜{duration:.0f} 秒）")

    # --- se の密度・偏り・背景の淹れる音 ---------------------------------
    se_items = [item for item in se if isinstance(item, dict)]
    line_times = [as_number(line.get("t"), 0.0) for line in lines if isinstance(line, dict)]
    sounds = [str(item.get("sound") or "") for item in se_items]
    if se_items and duration >= 1800:  # 30 分未満は件数がぶれるので見ない
        per_hour = len(se_items) * 3600.0 / duration
        if not SFX_PER_HOUR[0] <= per_hour <= SFX_PER_HOUR[1]:
            warnings.append(
                f"se が 1 時間あたり {per_hour:.0f} 個。{SFX_PER_HOUR[0]}〜{SFX_PER_HOUR[1]} 個が目安"
                "（少ないと『隣の席が静かすぎる』、多いと効果音が耳につく）"
            )
        # 同じ音ばかり鳴っていないか（cup_put / chair_pull に偏る事例があった）
        counts = Counter(sounds)
        top_sound, top_count = counts.most_common(1)[0]
        if len(se_items) >= 8 and top_count / len(se_items) > SFX_DOMINANT_RATIO:
            warnings.append(
                f"効果音が {top_sound} に偏っています（{len(se_items)} 個中 {top_count} 個）。"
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
            low, high = BREW_PER_HOUR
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

    # 1人（電話）の枠に屋内の効果音が入っていないか（店内か外か分からなくなる）
    if args.phone:
        indoor = [
            f"{item.get('sound')}(t={as_number(item.get('t'), 0):.0f})"
            for item in se_items
            if str(item.get("sound") or "") in INDOOR_SFX
        ]
        if indoor:
            warnings.append(
                "1人（電話）の枠に屋内の効果音があります（"
                + ", ".join(indoor)
                + "）。足音・ドア・通知音だけにする"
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

    pauses = sum(1 for text in line_texts if PAUSE_TEXT_RE.match(text))
    if line_texts and pauses < MIN_PAUSES:
        warnings.append(f"「……」だけの行が {pauses} 行（1 枠に {MIN_PAUSES} 回以上ほしい）")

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
