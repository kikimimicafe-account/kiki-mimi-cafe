#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""台本の品質まわりで共有する純粋関数（読み辞書・季節語・sceneNote の重複）。

ここには I/O を持たせない（generate.py / validate_meta.py / チェックスクリプトの
3 か所から同じ判定を使うため）。VOICEVOX の読み間違いは「字幕の文字」ではなく
**TTS へ渡す文字だけ**を置き換えて直す（字幕は元の漢字のまま）。

読み辞書の足し方:
  - 実際に聞き取って違和感のあった語だけを DEFAULT_READINGS に足す
    （推測で漢字を総なめしない。誤った読みを固定すると、かえって不自然になる）。
  - 運用中に直したいときは D1 `system_configs.tts_readings` に JSON を入れる
    （例: {"珈琲":"コーヒー","焙煎":"バイセン"}）。既定値より優先される。
"""

from __future__ import annotations

import json
import re
import unicodedata

# ---------------------------------------------------------------
# VOICEVOX の読み（TTS 入力だけを置き換える）
# ---------------------------------------------------------------
# カフェ・季節・日常で読み違いが出やすい語。値はカタカナ（ひらがなも自動変換）。
# 「淹れる」「焙煎」「珈琲」のような店の語は、字幕では漢字のまま読ませたいので
# ここでだけ読みを固定する。
DEFAULT_READINGS: dict[str, str] = {
    # 店・珈琲
    "珈琲店": "コーヒーテン",
    "珈琲": "コーヒー",
    "焙煎": "バイセン",
    "深煎り": "フカイリ",
    "中煎り": "ナカイリ",
    "浅煎り": "アサイリ",
    "淹れる": "イレル",
    "淹れ": "イレ",
    "蒸らす": "ムラス",
    "蒸らし": "ムラシ",
    "漉す": "コス",
    "抽出": "チュウシュツ",
    "湯気": "ユゲ",
    "湯呑み": "ユノミ",
    "急須": "キュウス",
    "魔法瓶": "マホウビン",
    "角砂糖": "カクザトウ",
    "生クリーム": "ナマクリーム",
    "生菓子": "ナマガシ",
    "微糖": "ビトウ",
    "無糖": "ムトウ",
    "芳醇": "ホウジュン",
    "酸味": "サンミ",
    "苦味": "ニガミ",
    "渋味": "シブミ",
    "風味": "フウミ",
    "産地": "サンチ",
    "農園": "ノウエン",
    "発酵": "ハッコウ",
    "喫茶": "キッサ",
    "純喫茶": "ジュンキッサ",
    "常連客": "ジョウレンキャク",
    "常連": "ジョウレン",
    "伝票": "デンピョウ",
    "相席": "アイセキ",
    "満席": "マンセキ",
    "空席": "クウセキ",
    "禁煙": "キンエン",
    "分煙": "ブンエン",
    "充電": "ジュウデン",
    "鞄": "カバン",
    # 季節・天気
    "土砂降り": "ドシャブリ",
    "時雨": "シグレ",
    "夕立": "ユウダチ",
    "湿気": "シッケ",
    "冷気": "レイキ",
    "暖房": "ダンボウ",
    "冷房": "レイボウ",
    "加湿": "カシツ",
    "花粉": "カフン",
    "猛暑": "モウショ",
    "残暑": "ザンショ",
    "台風": "タイフウ",
    "梅雨": "ツユ",
    "紅葉": "コウヨウ",
    "落ち葉": "オチバ",
    "初雪": "ハツユキ",
    "冬至": "トウジ",
    "大晦日": "オオミソカ",
    "元日": "ガンジツ",
    "正月": "ショウガツ",
    "年末": "ネンマツ",
    "忘年会": "ボウネンカイ",
    "初詣": "ハツモウデ",
    "鏡餅": "カガミモチ",
    "節分": "セツブン",
    "街路樹": "ガイロジュ",
    "木枯らし": "コガラシ",
    "金木犀": "キンモクセイ",
    "紫陽花": "アジサイ",
    "秋刀魚": "サンマ",
    "南瓜": "カボチャ",
    "炬燵": "コタツ",
    "土鍋": "ドナベ",
    "湯豆腐": "ユドウフ",
    "雑炊": "ゾウスイ",
    # 日常（読み違いが起きやすい語）
    "一息": "ヒトイキ",
    "一区切り": "ヒトクギリ",
    "一休み": "ヒトヤスミ",
    "一通り": "ヒトオリ",
    "一安心": "ヒトアンシン",
    "合間": "アイマ",
    "人混み": "ヒトゴミ",
    "夕暮れ": "ユウグレ",
    "朝方": "アサガタ",
    "夜更かし": "ヨフカシ",
    "夜明け": "ヨアケ",
    "日向ぼっこ": "ヒナタボッコ",
    "木漏れ日": "コモレビ",
    "息抜き": "イキヌキ",
    "居心地": "イゴコチ",
    "飲み心地": "ノミゴコチ",
    "舌触り": "シタザワリ",
    "喉越し": "ノドゴシ",
    "後味": "アトアジ",
    "口当たり": "クチアタリ",
    "行方": "ユクエ",
    "眼鏡": "メガネ",
    "足元": "アシモト",
    "手袋": "テブクロ",
}

READINGS_LIMIT = 500
_KATAKANA_RE = re.compile(r"^[ァ-ヶー・]+$")


def to_katakana(value: str) -> str:
    """ひらがなをカタカナへ寄せる（辞書の値を書きやすくするため）。"""
    out = []
    for char in str(value or ""):
        code = ord(char)
        if 0x3041 <= code <= 0x3096:  # ぁ〜ゖ
            out.append(chr(code + 0x60))
        else:
            out.append(char)
    return "".join(out)


def parse_readings(raw: object) -> dict[str, str]:
    """D1 の `tts_readings`（JSON 文字列 or dict）を安全に辞書へ直す。

    値が空・カタカナ以外の項目は捨てる（誤った読みを固定しない）。
    """
    data: object = raw
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return {}
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            return {}
    if not isinstance(data, dict):
        return {}

    readings: dict[str, str] = {}
    for key, value in data.items():
        if len(readings) >= READINGS_LIMIT:
            break
        word = str(key or "").strip()
        if not word:
            continue
        # 字幕側の表記を壊さないよう、1 文字の置換は許可しない（誤爆しやすい）
        if len(word) < 2:
            continue
        reading = to_katakana(str(value or "").strip())
        if not reading or not _KATAKANA_RE.match(reading):
            continue
        readings[word] = reading
    return readings


def merge_readings(*sources: object) -> dict[str, str]:
    """既定辞書＋D1 の上書きをまとめる（後ろの引数が優先）。"""
    merged = dict(DEFAULT_READINGS)
    for source in sources:
        merged.update(parse_readings(source))
    return merged


def apply_readings(text: str, readings: dict[str, str] | None = None) -> str:
    """TTS へ渡す文字だけ読みを置き換える（字幕・台本は変えない）。

    置換は 1 回だけ・長い語から一致させる。置換結果をもう一度走査しないので
    `{"A": "B", "B": "C"}` のような連鎖は起きない。
    """
    if not text or not readings:
        return text
    keys = sorted((key for key in readings if key), key=len, reverse=True)
    if not keys:
        return text
    pattern = re.compile("|".join(re.escape(key) for key in keys))
    return pattern.sub(lambda matched: readings[matched.group(0)], text)


# ---------------------------------------------------------------
# 季節・話題の偏り（プロンプトと検証で同じ語を使う）
# ---------------------------------------------------------------
# 季節を「説明」ではなく「背景」に留めるための語。1 時間あたりの密度を見る。
SEASON_TERMS: tuple[str, ...] = (
    "冬",
    "春",
    "夏",
    "秋",
    "寒",
    "冷え",
    "暖",
    "温か",
    "暑",
    "コート",
    "マフラー",
    "手袋",
    "イルミネーション",
    "年末",
    "忘年会",
    "クリスマス",
    "正月",
    "雪",
    "息が白",
    "ホット",
    "アイス",
    "冷房",
    "暖房",
    "衣替え",
    "梅雨",
    "桜",
    "蝉",
    "金木犀",
    "秋刀魚",
)

# sceneNote で実際に繰り返された書き出し（D1 実測 2026-12-06〜07: 16 枠中
# 「温かい飲み物」10・「静かなカフェ」9・「冬」10）。テンプレ化を避ける。
SCENE_NOTE_TEMPLATES: tuple[str, ...] = (
    "静かなカフェ",
    "温かい飲み物",
    "冬の朝",
    "冬の夜",
    "年の瀬",
    "ぼんやり",
    "穏やかな",
    "窓際",
)

# 1 枠で使い回すと目立つ話題（D1 実測: 16 枠中 13 枠に登場した語を含む）。
REPEATED_TOPIC_TERMS: tuple[str, ...] = (
    "充電",
    "積読",
    "肉まん",
    "おでん",
    "歩幅",
    "コンビニ",
)

# 時期を問わず使える話題の種。季節の種（D1 topic_seeds）だけに寄らないよう、
# プロンプトで「半分以上はこちらから」と指示する。
EVERGREEN_TOPICS: tuple[str, ...] = (
    "買ったまま使っていないものの話",
    "スマホの通知が増える理由",
    "道で見かけた看板や店名の話",
    "子どもの頃の呼び名やあだ名",
    "苦手な家事の段取り",
    "財布や鞄の底にたまるレシート",
    "駅のホームで聞こえた短い会話",
    "傘や手袋の置き忘れ",
    "靴紐がほどける瞬間の話",
    "定期的に思い出す小さな失敗",
    "引き出しの奥の小物の話",
    "予定を立てすぎてしまう癖",
    "同じ道でも違って見える理由",
    "名前の由来を聞かれたときの話",
    "最近覚えた言い間違い",
    "写真フォルダを整理しない話",
    "目覚ましの音を変えた話",
    "椅子の座り心地と作業の話",
    "店のBGMが耳に残る話",
    "メニューを決めるまでの時間",
)

SCENE_NOTE_SIMILARITY_MAX = 0.62
# 1 時間あたりの季節語（重複して数える）。D1 実測 16 枠の平均は約 29/時、
# 上位は 90/時を超えていた。50/時を超えたら「季節の話題に寄っている」と見る。
SEASON_TERMS_PER_HOUR_MAX = 50
# 「温かい飲み物」のような定番の飲み物表現が同じ枠に何行出たか。
SEASON_PHRASE = "温かい飲み物"
SEASON_PHRASE_LINES_MAX = 3


def season_term_count(text: str) -> int:
    """季節語のおおよその出現数（重複して数える）。"""
    body = str(text or "")
    return sum(body.count(term) for term in SEASON_TERMS)


def _bigrams(text: str) -> set[str]:
    normalized = unicodedata.normalize("NFKC", str(text or ""))
    normalized = re.sub(r"[\s、。，．,.・!?！？「」『』（）()ー~〜\-—―:;：；]+", "", normalized)
    if len(normalized) < 2:
        return set()
    return {normalized[index : index + 2] for index in range(len(normalized) - 1)}


def scene_note_similarity(left: str, right: str) -> float:
    """sceneNote 同士の似かた（文字 2-gram の Jaccard）。0〜1。"""
    a = _bigrams(left)
    b = _bigrams(right)
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def most_similar_scene_note(note: str, recent_notes: list[str]) -> tuple[float, str]:
    """直近の sceneNote との最大類似度と、その相手（空なら (0, "")）。"""
    best = 0.0
    best_note = ""
    for candidate in recent_notes or []:
        score = scene_note_similarity(note, candidate)
        if score > best:
            best = score
            best_note = str(candidate or "")
    return best, best_note


def repeated_scene_phrases(note: str) -> list[str]:
    """sceneNote に残っている定番の言い回しを返す。"""
    body = str(note or "")
    return [phrase for phrase in SCENE_NOTE_TEMPLATES if phrase in body]
