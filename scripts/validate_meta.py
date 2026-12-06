#!/usr/bin/env python3
"""meta/{slot}.json の契約チェック（シナリオ生成の二重チェック用）

プロンプトの禁止事項だけに頼らず、生成された JSON を機械的に検証する。
効果音キーは public/js/audio-engine.js の SFX_FILES から読むので、
キーを増やしたときにこのスクリプトの更新は不要。

使い方:
    python scripts/validate_meta.py --meta .tmp/meta.json
    python scripts/validate_meta.py --meta meta.json --ng-words-file seed/ng_words.json
    python scripts/validate_meta.py --meta meta.json --ng-words "差別,ヘイト,死ね"
    python scripts/validate_meta.py --meta - --strict        # 標準入力から読む

終了コード: 0 = OK（警告のみ） / 1 = 契約違反あり / 2 = 入力エラー
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENGINE_PATH = ROOT / "public" / "js" / "audio-engine.js"

DEFAULT_DURATION_SEC = 3600
SCENE_NOTE_LIMITS = (10, 80)  # これより短い/長いと脚注として不自然
SCENE_NOTE_IDEAL = (20, 60)
SFX_IDEAL = (10, 20)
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


def load_sound_keys() -> set[str]:
    """audio-engine.js の SFX_FILES（キー → ファイル名）から有効な sound 名を読む"""
    try:
        text = ENGINE_PATH.read_text(encoding="utf-8")
    except OSError:
        return set()
    block = re.search(r"const SFX_FILES\s*=\s*\{(.*?)\};", text, re.S)
    if not block:
        return set()
    return set(re.findall(r"([A-Za-z0-9_]+)\s*:\s*'", block.group(1)))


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
            errors.append(f"se[{index}] の sound（{sound}）が未定義です（有効: {', '.join(sorted(sound_keys))}）")
        if not 0 <= t <= duration:
            errors.append(f"se[{index}] の t（{t}）が枠外です（0〜{duration:.0f} 秒）")
    if se and not SFX_IDEAL[0] <= len(se) <= SFX_IDEAL[1]:
        warnings.append(f"se が {len(se)} 個。1時間あたり {SFX_IDEAL[0]}〜{SFX_IDEAL[1]} 個が目安")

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
