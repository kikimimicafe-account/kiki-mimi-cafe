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
from collections.abc import Callable
from difflib import SequenceMatcher

# ---------------------------------------------------------------
# 店の込み具合（scene profile: normal / quiet）
# ---------------------------------------------------------------
# 同じ台本でも、夕方のにぎわいと深夜の静けさでは「自然な会話量」が違う。
# 時間帯（API の timeOfDay と同じ 21:00〜04:59 を深夜とする）から
# `normal` / `quiet` を決め、次の 4 つをプロファイル別に持つ:
#   ① 行の間隔と行数目安（`pacing_target()`）
#   ② 効果音の密度（1 時間あたり。quiet は 10〜15 個）
#   ③ 薄すぎ判定の下限（`thin_floor()`）
#   ④ 発話量の下限（`coverage_min()`）と隙間の環境音の置き方
# 値は generate.py / validate_meta.py / チェックスクリプトで共有する。
SCENE_PROFILES = ("normal", "quiet")
DEFAULT_SCENE_PROFILE = "normal"
QUIET_START_HOUR = 21
QUIET_END_HOUR = 5

# 1 行あたりの秒数目安（詰めた側・広げた側）。`pacing_target()` の逆算に使う。
# normal: 7.5〜9.0 秒 -> 30 分で 200〜240 行
# quiet:  8.0〜11.0 秒 -> 30 分で 164〜225 行（間を長めに取り、声数を減らす）
SCENE_PACE_LINE_SEC: dict[str, tuple[float, float]] = {
    "normal": (7.5, 9.0),
    "quiet": (8.0, 11.0),
}
# 1 行の頭から次の行の頭までの間隔（最小・最大・上限）。
# 2026-12-15: 通常は最小 +0.5 / 最大 -0.5 秒へ絞り、上限は維持する。
SCENE_PACE_INTERVAL: dict[str, tuple[float, float, float]] = {
    "normal": (5.5, 8.5, 10.0),
    "quiet": (8.5, 10.5, 13.0),
}
SCENE_PACE_MEAN: dict[str, float] = {"normal": 7.5, "quiet": 9.5}
# 効果音の密度（1 時間あたり）。quiet は「隣の席が静かすぎない」下限も下げる。
SCENE_SFX_PER_HOUR: dict[str, tuple[int, int]] = {
    "normal": (20, 60),
    "quiet": (10, 15),
}
# 背景でコーヒーを淹れる音の回数（1 時間あたり）。
SCENE_BREW_PER_HOUR: dict[str, tuple[int, int]] = {
    "normal": (3, 6),
    "quiet": (2, 3),
}
# 行数が密度の目安（`density_target()`）のこの割合未満なら「ほぼ無音」。
SCENE_THIN_FLOOR_RATIO: dict[str, float] = {"normal": 0.5, "quiet": 0.4}
# 発話量（発話秒 ÷ 枠）の下限。quiet は行数が少ないぶん下限も下げる。
SCENE_COVERAGE_MIN: dict[str, float] = {"normal": 0.08, "quiet": 0.06}
# 隙間の環境音（`fill_ambience_gaps()`）。min_gap 秒以上の無言へ、
# step 秒間隔で最大 max_per_gap 個・1 枠 max_per_slot 個まで置く。
SCENE_AMBIENCE: dict[str, dict[str, float]] = {
    "normal": {
        "min_gap": 20.0,
        "step": 18.0,
        "edge": 5.0,
        "max_per_gap": 6,
        "max_per_slot": 12,
    },
    "quiet": {
        "min_gap": 30.0,
        "step": 24.0,
        "edge": 6.0,
        "max_per_gap": 4,
        "max_per_slot": 4,
    },
}


def normalize_scene_profile(value: object) -> str:
    """`normal` / `quiet` 以外（空・auto・古い値）は既定へ寄せる。"""
    name = str(value or "").strip().lower()
    return name if name in SCENE_PROFILES else DEFAULT_SCENE_PROFILE


def scene_profile(slot: object = "", time_of_day: object = "", explicit: object = "") -> str:
    """枠の時間帯から `normal` / `quiet` を決める（`SCENE_PROFILE` が最優先）。

    `explicit` に `normal` / `quiet` が入っていればそれを使う（`auto` は時間帯から）。
    API の `timeOfDay` は 21:00〜04:59 を `night` にするので、まずそれを見る。
    `timeOfDay` が無いときは枠（`2026-12-14T23:30`）の時だけを見る。
    深夜を「静かな時間帯」として扱い、効果音・行数を控えめにする。
    """
    name = str(explicit or "").strip().lower()
    if name in SCENE_PROFILES:
        return name
    of_day = str(time_of_day or "").strip().lower()
    if of_day:
        # API が時間帯を返したら枠の時刻より優先する（`daytime` の 23:30 は normal）。
        return "quiet" if of_day == "night" else DEFAULT_SCENE_PROFILE
    match = re.match(r"^\d{4}-\d{2}-\d{2}[T ](\d{2})", str(slot or "").strip())
    if match:
        hour = int(match.group(1))
        if hour >= QUIET_START_HOUR or hour < QUIET_END_HOUR:
            return "quiet"
    return DEFAULT_SCENE_PROFILE


def scene_pace_line_sec(profile: object = "") -> tuple[float, float]:
    return SCENE_PACE_LINE_SEC[normalize_scene_profile(profile)]


def scene_pace_interval(profile: object = "") -> tuple[float, float, float]:
    return SCENE_PACE_INTERVAL[normalize_scene_profile(profile)]


def scene_pace_mean(profile: object = "") -> float:
    return SCENE_PACE_MEAN[normalize_scene_profile(profile)]


def scene_sfx_per_hour(profile: object = "") -> tuple[int, int]:
    return SCENE_SFX_PER_HOUR[normalize_scene_profile(profile)]


def scene_brew_per_hour(profile: object = "") -> tuple[int, int]:
    return SCENE_BREW_PER_HOUR[normalize_scene_profile(profile)]


def scene_thin_floor_ratio(profile: object = "") -> float:
    return SCENE_THIN_FLOOR_RATIO[normalize_scene_profile(profile)]


def scene_coverage_min(profile: object = "") -> float:
    return SCENE_COVERAGE_MIN[normalize_scene_profile(profile)]


def scene_ambience(profile: object = "") -> dict[str, float]:
    return SCENE_AMBIENCE[normalize_scene_profile(profile)]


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
    # 「行」は単独だと「くだり」と読まれる（「行こっか」→「くだりこっか」）。
    # 「銀行」など他の「行」を巻き込まないよう、活用形をまるごと固定する。
    # 長い語から一致するので「行こう」と「行こ」は併記してよい。
    # 2026-12-09 の試聴（12-09T06:00 の枠）で「行こう。」が「エコオ」と聞こえたため、
    # 文末の「行こう」は長音を「オオ」で明示する（「行こうか」は正しく読めたのでそのまま）。
    "行こっか": "イコッカ",
    "行こうか": "イコウカ",
    "行っとく": "イットク",
    "行っとこ": "イットコ",
    "行こう": "イコオ",
    "行こ": "イコ",
    "眼鏡": "メガネ",
    "足元": "アシモト",
    "手袋": "テブクロ",
    # 誤読（2026-12 の試聴で確認）。VOICEVOX は「焦る」をコゲル、「一興」をイチオコ、
    # 「続き」をゾクキと読む（「焦げる」「一行」「連続」の読みに引っ張られる）。
    # 「焦れったい（ジレッタイ）」「焦らす（ジラス）」は正しく読めるので固定しない
    # （「焦ら」を置くと ジラス まで アセラ に壊れる）。長い語から一致するので
    # 「焦らない」と「焦らな」は併記してよい。
    "焦らない": "アセラナイ",
    "焦らな": "アセラナ",
    "焦る": "アセル",
    "焦り": "アセリ",
    "焦っ": "アセッ",
    "一興": "イッキョウ",
    "続き": "ツヅキ",
    "続く": "ツヅク",
    "続け": "ツヅケ",
    "続い": "ツヅイ",
    # 誤読（2026-12-07 の試聴で確認）。「得」をエ、「歩き出そう」をアルキデソウ、
    # 「空いて」をアイテと読む（「得る」＝エル、「開いて」＝アイテ に引っ張られる）。
    # 「得」単独は「得る（エル）」「得点（トクテン）」が混在するので固定しない
    # （送り仮名まで含めた形だけを置く）。
    "得した": "トクシタ",
    "得して": "トクシテ",
    "得する": "トクスル",
    "歩き出す": "アルキダス",
    "歩き出そ": "アルキダソ",
    "歩き出し": "アルキダシ",
    # 「空いて」は「席が空いている（スイテ）」。ドアの「開いて（アイテ）」は
    # 漢字が違うので巻き込まない。
    "空いて": "スイテ",
    "空いた": "スイタ",
    # 誤読（2026-12-07 の継続観察で確認）。「気取りすぎ」をケドリすぎ、「はは、」を
    # ワワ、と読む（「気」＝ケ＋「取り」＝ドリ の連濁／「は」を助詞と誤認する）。
    # 「気取り」だけを置くと「空気取り入れ」「湿気取り」まで壊れるので、
    # よく出る形（送り仮名・接頭辞まで含めた形）だけを固定する。
    "気取りすぎ": "キドリスギ",
    "気取り屋": "キドリヤ",
    "お気取り": "オキドリ",
    "気取りのない": "キドリノナイ",
    "気取る": "キドル",
    "気取った": "キドッタ",
    "気取って": "キドッテ",
    "気取ら": "キドラ",
    # 笑いの「はは」は助詞の「は」と誤認されて「わわ」になる。
    # 「母は話す」のような助詞＋語頭の「は」を巻き込まないよう、促音・句読点まで
    # 含めた笑いの形だけを固定する（「あはは」は末尾の「はは」も一緒に置き換わる）。
    "あはは": "アハハ",
    "ははは": "ハハハ",
    "ははっ": "ハハッ",
    "はは、": "ハハ、",
    "はは。": "ハハ。",
    # 誤読（2026-12-07 の第 2 回試聴で確認）。「角」をカク、「出た」をシュッタ、
    # 「同じ人」をドウジジンと読む（「角砂糖」「出発」「同じ」の読みに引っ張られる）。
    # 「角」単独は「角砂糖（カクザトウ）」「角度（カクド）」と衝突するため固定しない。
    # 角と分かる形（指示語＋角／曲がり角）だけを置く。長い語から一致するので
    # 「あそこの角」と「この角」は併記してよい。
    "あそこの角": "アソコノカド",
    "この角": "コノカド",
    "その角": "ソノカド",
    "あの角": "アノカド",
    "曲がり角": "マガリカド",
    "角を曲が": "カドヲマガ",
    "角を左": "カドヲヒダリ",
    "角を右": "カドヲミギ",
    # 「出た」は「飛び出た（トビデタ）」「駆け出た（カケデタ）」でも同じ読みなので
    # 固定してよい（「出」をシュツと読むのは「出発」「出席」のような漢語だけ）。
    "出た": "デタ",
    # 「同じ」の連濁で「人」まで濁る（オナジヒト → ドウジジン）。
    # 「同じ」単独は正しく読めるので、人まで含めた形だけを固定する。
    "同じ人たち": "オナジヒトタチ",
    "同じ人": "オナジヒト",
    # 誤読（2026-12-08 の継続観察で確認）。「隣の方」をトナリノホウ、「お腹」をオハラ、
    # 「秋の分」をアキノワカ、「歩こっか」をフコッカ、「入ろっか」をニュウロッカと読む
    # （「方」＝ホウ、「腹」＝ハラ、「分」＝ワカ、「歩」＝フ、「入」＝ニュウ の漢語読みに
    # 引っ張られる）。「方」は「〜のほう（方向）」と読むのが正しい場合もあるので、
    # 人を指すと分かる形（「隣の方」）だけを固定する（「この方向」を壊さないため）。
    "隣の方": "トナリノカタ",
    "秋の分": "アキノブン",
    "お腹": "オナカ",
    # 「歩こっか」「入ろっか」は促音の口語（「行こっか」と同じ形）。送り仮名まで
    # 含めた形だけを置く（「歩こう」「入ろう」は正しく読めるので固定しない）。
    "歩こっか": "アルコッカ",
    "入ろっか": "ハイロッカ",
    # 誤読（2026-12-07 の試聴で確認）。「カップも空になりそう」を「カップもソラに…」、
    # 「一番楽みたい」を「イチバンタノシみたい」と読む（「空」＝ソラ、「楽」＝タノシ の
    # 名詞・形容詞の読みに引っ張られる）。「空に」単独は「空（そら）に浮かぶ」と紛れる
    # ので置かず、器が空く形と「空にな（＝そらになる、とは言わない）」だけを固定する。
    "カップも空": "カップモカラ",
    "カップが空": "カップガカラ",
    "カップは空": "カップハカラ",
    "グラスも空": "グラスモカラ",
    "グラスが空": "グラスガカラ",
    "お皿も空": "オサラモカラ",
    "空にな": "カラニナ",
    "空っぽ": "カラッポ",
    # 「楽みたい」「楽すぎ」は「楽しい」の語幹ではなく「楽（らく）＋みたい／すぎ」。
    # VOICEVOX は「たのしみたい」と読むため送り仮名まで含めた形を固定する
    # （台本側でも「楽みたい」と書かせない。意味が「楽しい」なら「楽しいみたい」）。
    "楽みたい": "ラクミタイ",
    "楽すぎ": "ラクスギ",
    # 誤読（2026-12-08 の第 2 回試聴で確認）。「宝物」をホウモツ、「お家」をオイエ、
    # 「オレンジ色」をオレンジショク、「盛り上がる」をジョウリアガル、
    # 「お腹空いちゃった」をオハラアイチャッタと読む（漢語読み・名詞読みに引っ張られる）。
    # 「空いちゃった」単独は「席が空いちゃった（アいちゃった）」が正しいので置かない
    # （お腹と分かる形だけを固定する）。「盛り上がる」は「ジョウ」と読む漢語が無いので
    # 送り仮名まで含めた形をそのまま固定してよい。
    "宝物": "タカラモノ",
    "お家": "オウチ",
    "オレンジ色": "オレンジイロ",
    "盛り上がる": "モリアガル",
    "盛り上がっ": "モリアガッ",
    "盛り上がり": "モリアガリ",
    "お腹空いちゃった": "オナカスイチャッタ",
    "お腹すいちゃった": "オナカスイチャッタ",
    # 「ごちそうさました」は口語の縮約（ごちそうさまでした）。VOICEVOX は「で」を
    # 補ったり「さますした」に寄せたりするので、縮約の形ごと固定する
    # （2026-12-08 の試聴で「ごちそうさました」の読みが揺れた）。
    "ごちそうさました": "ゴチソウサマシタ",
    # 誤読（2026-12-08 の第 3 回試聴で確認）。語頭の「イ／ウ」が「エ／オ」に寄る
    # （一緒→エッショ、嬉しい→オレシイ、一番→エチバン、一瞬→エッシュン、
    # 椅子→エス、上着→オワギ、一気→エッキ、意地→エジ、意味→エミ、意識→エシキ）、
    # 促音・濁音が落ちる（夜風→ヨルカゼ、日暮らし→ヒクラシ、埋まら→ウズマラ）、
    # 漢語読みに引っ張られる（何色→ナンショク、街中→マチチュウ、
    # 時間帯→ジカンオビ、入店→イレテン、朝型→チョオガタ、調べ物→シラベブツ）。
    # 1 文字の「意」「一」を置くと「意見（イケン）」「一般（イッパン）」まで
    # 巻き込むため、送り仮名・複合語まで含めた形だけを固定する。
    "一緒": "イッショ",
    "一番": "イチバン",
    "一瞬": "イッシュン",
    "一気": "イッキ",
    "受け取っ": "ウケトッ",
    "受け取る": "ウケトル",
    "受け取り": "ウケトリ",
    "嬉し": "ウレシ",
    "夜中": "ヨナカ",
    "夜風": "ヨカゼ",
    "打ち合わせ": "ウチアワセ",
    "いざという時": "イザトイウトキ",
    "埋める": "ウメル",
    "埋め": "ウメ",
    "埋まり": "ウマリ",
    "埋まら": "ウマラ",
    "椅子": "イス",
    "何色": "ナニイロ",
    "上着": "ウワギ",
    "動かし": "ウゴカシ",
    "小人": "コビト",
    "意味": "イミ",
    "意地": "イジ",
    "意識": "イシキ",
    "羨まし": "ウラヤマシ",
    "最近": "サイキン",
    "街中": "マチジュウ",
    "時間帯": "ジカンタイ",
    "入店": "ニュウテン",
    "日暮らし": "ヒグラシ",
    "朝型": "アサガタ",
    "調べ物": "シラベモノ",
    "目覚まし時計": "メザマシドケエ",
    # 「十分」は時間の「ジュップン」と衝突する（「十分待って」）。意味が
    # 「足りている（ジュウブン）」と分かる形だけを固定する。
    "十分だ": "ジュウブンダ",
    "十分です": "ジュウブンデス",
    "十分な": "ジュウブンナ",
    "十分に": "ジュウブンニ",
    "十分の": "ジュウブンノ",
    # 2026-12-08 の第 4 回試聴（12-07T01:00 の枠）で確認。長音・促音・濁点が落ちる型と、
    # 「で」が抜ける型（伝聞の「〜んだって」に引っ張られる）。
    #   大掃除→オオソージ／包める→クルメル／植え込み→オエコミ／精一杯→セイッパイ／
    #   呼んでこようか→ヨンコヨーカ（1 語ずつ固定する。1 文字の語は置かない）。
    "大掃除": "オオソオジ",
    "包める": "ツツメル",
    "包め": "ツツメ",
    "植え込み": "ウエコミ",
    "精一杯": "セエイッパイ",
    "精いっぱい": "セエイッパイ",
    "呼んでこよう": "ヨンデコヨウ",
    # 誤読（2026-12-08 の第 5 回試聴で確認）。「そういう風」をソウイウカゼ、
    # 「何する」をナンスル と読む（「風」＝カゼ、「何色」＝ナンショク の型に引っ張られる）。
    # 「風」単独は「風が強い」と衝突するので固定しない（「そういう風」の形だけ）。
    "そういう風": "ソウイウフウ",
    # 「何」単独は「何色（ナニイロ）」「何度（ナンド）」と衝突するため、
    # する形（＝ナニ＋する）だけを置く。何してる＞何して の長い語から一致する。
    "何してる": "ナニシテル",
    "何して": "ナニシテ",
    "何する": "ナニスル",
    # 誤読（2026-12-09 の試聴で確認・枠 2026-12-09T06:00。同じ枠の複数行で再現）。
    #   動き始める→オゴキハジメル（「街も動き始める」＝連濁と語頭の「ウ」が落ちる）、
    #   持ち心地→モチココチ（濁点が落ちる）、持ち手→モチシュ（漢語読み）、
    #   飲み頃→ノミコロ（連濁が落ちる）。
    # 「動き」「手」「頃」1 文字は正しく読める語（動き出す・手伝う・頃合い）と衝突する
    # ため登録せず、複合語のまま固定する。「持ち帰り」「乗り心地」は正しく読めるので置かない。
    "動き始める": "ウゴキハジメル",
    "動き始め": "ウゴキハジメ",
    "持ち心地": "モチゴコチ",
    "持ち手": "モチテ",
    "飲み頃": "ノミゴロ",
    # 誤読（2026-12-09 の誤読レビューで確認）。
    #   何にも→ナンニモ（「何」が「ナン」と読めない）、回し車→マワシグルマ（「車」＝シャ）、
    #   大型犬→オオガタケン／小型犬→コガタケン（「大」＝ダイ、「小」＝ショウ）。
    # 「行こう（イコオ）」「入店（ニュウテン）」「動かし（ウゴカシ）」は登録済み。指摘の
    # 音声は登録より前に生成した mp3（字幕は正しい）なので、聞き直して直すときは
    # その枠を作り直す（読み辞書は合成時にしか効かない）。
    # 「今日は」は**行全体がその語のときだけ**「コンニチハ」（`WHOLE_LINE_READINGS`）。
    # 「今日は寒いね」の「今日は」は「キョオワ」で正しいので、部分一致では置き換えない。
    "何にも": "ナンニモ",
    "回し車": "マワシグルマ",
    "大型犬": "オオガタケン",
    "小型犬": "コガタケン",
    # 誤読（2026-12-09 の実データ監査で確認・第 1 バッチ）。
    # 本番 D1 の 64 枠 31,834 行を VOICEVOX 0.25.1 の `/audio_query` に読ませ、
    # 「辞書に無い漢字語」のモーラが SudachiPy／IPADic の読みと食い違った語を
    # 出現数の多い順に拾ったもの（`.tmp/mine_readings.py`）。1 回の登録は 20 語まで。
    #   紙を含む複合語が「シ」と読まれる…背表紙→セヒョオシ／包み紙→ツツミシ／裏紙→ウラシ
    #   連濁が落ちる…靴底→クツソコ／終わり頃→オワリコロ
    #   和語を漢語読みする…色味→イロアジ／平積み→タイラズミ／早歩き→サアルキ／
    #     汚れる→ケガレル／お守り→オモリ／助かる→スケカル／中敷き→チュウジキ／
    #     火傷→カショオ
    #   語頭のイがエに寄る…定位置（→テエエチ。位置＝イチがエチになる）
    #   数詞が崩れる…一仕事→イチシゴト／大仕事→ダイシゴト／数分間→スウフンケン／
    #     一目で→イチモク
    #   動詞の口語形…帰ろっ→キロッカ／乗ろっ→ジョオロッカ（行こっか・歩こっか・
    #     入ろっかと同じ型）
    # 「紙」「味」「場」の 1 文字は正しく読める語（紙皿・味見・会場）と衝突するので
    # 置かず、複合語のまま固定する。数詞も「一目置く（イチモク）」のように漢語読みが
    # 正しい形があるため、意味が 1 つに決まる形（一目で）だけを置く。
    # 「売り場」は「手帳売り場」で ウ→オ に畳まれ（テチョオオリバ）、ウリバと書いても
    # 同じモーラになるため直せない（登録しない。直すなら台本側で「売り場」を言い換える）。
    "背表紙": "セビョウシ",
    "包み紙": "ツツミガミ",
    "裏紙": "ウラガミ",
    "靴底": "クツゾコ",
    "終わり頃": "オワリゴロ",
    "色味": "イロミ",
    "平積み": "ヒラズミ",
    "早歩き": "ハヤアルキ",
    "汚れる": "ヨゴレル",
    "お守り": "オマモリ",
    "助かる": "タスカル",
    "中敷き": "ナカジキ",
    "火傷": "ヤケド",
    # 定位置＝テイイチ。値を「テエイチ」にすると VOICEVOX は同じ「テエエチ」（位置＝エチ）
    # と読むため直らない（表記はテイイチのまま置く）。
    "定位置": "テイイチ",
    "一仕事": "ヒトシゴト",
    "大仕事": "オオシゴト",
    "数分間": "スウフンカン",
    "一目で": "ヒトメデ",
    "帰ろっ": "カエロッ",
    "乗ろっ": "ノロッ",
}

# 行全体がこの語だけのときに読みを固定する語（部分一致で置き換えると普通の文が壊れる）。
# 「今日は」は話題の取り立て（キョオワ）とあいさつ（コンニチハ）の両方があるため、
# **あいさつだけの行**に限ってコンニチハにする。字幕は漢字のまま。
WHOLE_LINE_READINGS: dict[str, str] = {
    "今日は": "コンニチハ",
    "今晩は": "コンバンハ",
    "こんばんは": "コンバンハ",
    "こんにちは": "コンニチハ",
}

READINGS_LIMIT = 500
_KATAKANA_RE = re.compile(r"^[ァ-ヶー・]+$")


def katakana_only_readings(readings: dict[str, str] | None = None) -> list[str]:
    """カタカナだけで書かれたキーを返す（＝辞書に入れても意味が無い語）。

    実測（2026-12-08 の第 4 回試聴）で「コースー」と聞こえた箇所は、**字幕も
    「コース」**だった。つまり TTS の読み違いではなく、台本の語の選び方（誤字・
    書きかけ）の問題で、読み辞書では直せない。カタカナは VOICEVOX がそのまま読むため、
    カタカナだけの語を固定しても読みは変わらない（直したつもりで台本の誤りが残る）。

    なお**ひらがなだけの語（`あはは`→`アハハ`・`ごちそうさました`）は対象外**。
    これは表記をカタカナへ寄せることで「は」を助詞と誤認させないための指定で、
    辞書として意味がある（`あはは` が無いと「わわ」と読まれる）。
    """
    table = DEFAULT_READINGS if readings is None else readings
    return [key for key in table if _KATAKANA_RE.match(key)]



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

    行全体があいさつ（`WHOLE_LINE_READINGS`）のときは、その行だけ読みに置き換える。
    「今日は」は話題の取り立て（キョオワ）とあいさつ（コンニチハ）の両方があるため、
    部分一致では置き換えない（「今日は寒いね」をコンニチハにすると壊れる）。
    """
    if not text:
        return text
    bare = normalize_line(text)
    if bare in WHOLE_LINE_READINGS:
        reading = WHOLE_LINE_READINGS[bare]
        return reading + "。" if str(text).rstrip().endswith(("。", "！", "？", "!")) else reading
    if not readings:
        return text
    keys = sorted((key for key in readings if key), key=len, reverse=True)
    if not keys:
        return text
    pattern = re.compile("|".join(re.escape(key) for key in keys))
    return pattern.sub(lambda matched: readings[matched.group(0)], text)


# ---------------------------------------------------------------
# セリフの整形（括弧書きの演出・「……」の連続）
# ---------------------------------------------------------------
# 字幕と TTS の両方から落とす括弧書き。朗読用の読み（積読（つんどく））や
# 笑い（（笑））、演出（（ドアが開く））がそのまま音声になるのを防ぐ。
_PAREN_RE = re.compile(r"[（(][^（）()]{0,80}[）)]")
_NOTE_RE = re.compile(r"^[※＊*]\s*[^。\n]{0,80}$")
PAUSE_TEXT_RE = re.compile(r"^[\s…‥。、，．,.・！？!?ー~〜\-—―:;：；「」『』（）()]*$")
# 「……」だけの行は 1 枠に 18 回まで。**話題・組の切り替えでは 2〜3 行続けてよい**
# （2026-12-08 の試聴: 同じ組のまま話題が変わると唐突。切り替えの前に「……。」を
# 3 回ほど挟むと、隣の席の会話として自然に聞こえる）。連続は 3 行まで・それ以外は 1 行。
PAUSE_LINES_PER_HOUR_MAX = 18
MAX_CONSECUTIVE_PAUSES = 3


def strip_scene_annotations(text: object) -> str:
    """セリフから括弧書きの演出・読み・笑いを落とす。

    例: 「積読（つんどく）ってやつですね。」→「積読ってやつですね。」
        「（ドアが開く）」→ 空文字（行ごと落とす）
    """
    body = str(text or "")
    body = _PAREN_RE.sub("", body)
    body = _NOTE_RE.sub("", body.strip())
    return re.sub(r"\s+", " ", body).strip(" 　")


def is_pause_text(text: object) -> bool:
    """「……」など、記号だけでできた「間」の行か。"""
    return bool(PAUSE_TEXT_RE.match(str(text or "")))


# 行頭（括弧・空白を除く）の「……」は話題の切り替えの目印（v15）。
# 記号だけの行は v5 以降も書かせない（間は `t` と効果音で作る）。
PAUSE_LEAD_RE = re.compile(r"^[\s　「『（(【*]*[…‥]")
# 1 行に置いてよい文の数（v15: 1 行 2 文まで。2 文目は 1 文目の補足・共感・展開）。
MAX_SENTENCES_PER_LINE = 2
_SENTENCE_END_RE = re.compile(r"[。！？!?]+")


def starts_with_pause_lead(text: object) -> bool:
    """行頭（括弧・空白を除く）が「……」で始まるか（話題の切り替えの目印）。"""
    return bool(PAUSE_LEAD_RE.match(str(text or "")))


def sentence_count(text: object) -> int:
    """台詞の文の数（「。」「！」「？」で区切って数える）。「……」だけの行は 0。"""
    body = str(text or "").strip()
    if not body or is_pause_text(body):
        return 0
    return len([part for part in _SENTENCE_END_RE.split(body) if part.strip()])


def long_sentence_findings(
    lines: list[dict],
    max_sentences: int = MAX_SENTENCES_PER_LINE,
    limit: int = 4,
) -> list[dict[str, object]]:
    """1 行に 3 文以上入っている行を返す（`[{"t", "sentences"}]`・早い順）。

    v15 のプロンプトは「1 行は 1〜2 文まで。1 文目で直前の行に必ず応答し、
    2 文目は 1 文目の補足・共感・展開にとどめる（3 文以上は書かない）」。
    2 文までは会話として自然なので警告しない。本文は返さない（ログに会話を出さない）。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        count = sentence_count(line.get("text"))
        if count <= max_sentences:
            continue
        found.append(
            {"t": round(to_sec(line.get("t")), 1), "sentences": count}
        )
        if len(found) >= limit:
            break
    return found


# 店の外・移動中の描写（聞き手は店内の席にいる）
OUTSIDE_SCENE_TERMS: tuple[str, ...] = (
    "外の風",
    "外は",
    "外も",
    "外に出",
    "店を出",
    "歩きながら",
    "街の灯り",
    "帰り道",
    "歩いて帰",
    "信号待ち",
    "駅まで",
    "駅前",
    "夜風",
)

# 店内の枠に出てはいけない「屋外の情景」（聞き手は店内の席にいる）。
# 実測（2026-12-07 の第 2 回試聴）は店内の会話なのに「信号が変わった」が同じ会話に
# 2 回出た。`OUTSIDE_SCENE_TERMS` は退店後の描写を見るが、こちらは**店内の枠**で
# 屋外の景色・音を持ち込んでいないかを見る（`validate_meta.py` が警告に使う）。
OUTDOOR_SCENE_TERMS: tuple[str, ...] = (
    "信号",
    "横断歩道",
    "交差点",
    "クラクション",
    "車道",
    "歩道",
    "踏切",
    "道路の向こう",
    # 実測（2026-12-07T08:00〜09:00 / meta-13）の追加分。店内の会話なのに
    # 「駅前を歩いてきた」「遠くで電車の音が聞こえる」「窓の外を眺めていると、
    # 通学途中の学生さんたちが足早に歩いていくのが見えます」のような
    # **店の外の情景描写**が入り込んでいた。窓の外は「雨・灯り・人の気配」まで。
    "駅前",
    "駅を出",
    "駅まで",
    "一駅",
    "電車の音",
    "バス停",
    "街の音",
    "街路樹",
    "街の景色",
    "窓の外を眺",
    "足早に歩いて",
    "駐車場",
    "コンビニの前",
)

# 実際には流していない BGM・店内音楽を話題にしない（鳴っている音と食い違う）。
# 2026-12-13 の 5 枠は「ＢＧＭ、少し曲調が変わりましたね」「かかっている曲」
# 「サントラ」が残った（全角の「ＢＧＭ」は素の `in` では拾えない）。
# 趣味の「音楽」「ピアノ」「ジャズ」は禁止ではないので、店内の音を指す語だけにする。
BGM_TERMS: tuple[str, ...] = (
    "BGM",
    "ＢＧＭ",
    "店内のBGM",
    "店のBGM",
    "店内音楽",
    "背景音楽",
    "環境音楽",
    "店内の音楽",
    "店の音楽",
    "店内に流れる",
    "店に流れる",
    "店内の曲",
    "有線",
    "音楽が流れ",
    "曲が流れ",
    "流れている曲",
    "流れている音楽",
    "かかっている曲",
    "曲調",
    "サントラ",
    "選曲",
)

# 効果音の直前に「その音が話題になる」語。生成後の位置合わせに使う。
# door_bell / exit_sequence は場面転換専用なので含めない（機械側が境界に置く）。
SFX_CUE_TERMS: dict[str, tuple[str, ...]] = {
    "phone_vibrate": ("バイブが鳴", "スマホが震", "通知が鳴", "着信が鳴"),
    "phone_tap": ("スマホを操作", "スマホをいじ", "画面をタップ", "端末を操作"),
    "typing": ("キーボードを叩", "キーボードの音", "タイプ音", "パソコンを打"),
    "cup_put": ("カップを置", "ソーサーに置"),
    "page_turn": ("ページをめく", "本をめく"),
    "footsteps": ("足音", "歩き出"),
    # 2026-12 追加（音源を足した動作）。セリフで動作を話題にしたら、その直前〜直後に鳴らす。
    "put_item": ("物を置", "スマホを置", "鍵を置"),
    "bag_open": ("鞄を開", "バッグを開", "リュックを開"),
    "bag_put": ("鞄を置", "バッグを置"),
    "zipper": ("ファスナー", "チャック"),
    "cup_stir": ("かき混ぜ", "混ぜ"),
    "paper_rustle": ("紙を広げ", "包みを開"),
    # 2026-12 追加（ペン・レジ）。手書きは「音源が無い」から専用の音へ変わった。
    # 「サイン」単独は「デザイン」にも当たるため、動詞の形で拾う。
    "pen_write": ("ペンで書", "ペンを走", "ノートに書", "手帳に書", "メモを取", "サインを", "サインする", "署名", "書き込"),
    "pen_click": ("ペンを置", "ペン先", "ペンでノック"),
    "register_open": ("レジ", "会計", "お勘定"),
}

# ---------------------------------------------------------------
# 退店の一連の音（椅子 → 足音 → ドア開け → ドア閉め）を収めた専用キー。
# 音源の中に閉まる音が入っているので、`EXIT_DOOR_CLOSE_SFX` と同じく
# 「締めの閉まる音」として扱う（`is_exit_door_close()`）。
# `SFX_FIT_RULES` の「ドア」の行から参照するため、定義はここに置く。
EXIT_SEQUENCE_SFX = "exit_sequence"

# シナリオ転換（配信ブロックの境目）専用の効果音。通常の店内効果音とは別扱い。
#   door_bell      … ブロックの始まり（前のブロックからの場面転換）
#   exit_sequence  … ブロックの終わり（退店シーケンス）
# どちらもモデルには出力させず、生成側（raw_block_boundaries）が境界にだけ置く。
TRANSITION_SFX: tuple[str, ...] = ("door_bell", EXIT_SEQUENCE_SFX)

# 効果音の適否（動作に合わない音は「無音」にする）
# ---------------------------------------------------------------
# 左の語が `se[].label`（無ければ前後のセリフ）に出たら、右のキーを期待する。
# 右が空の動作は**鳴らす音が無い**ので、効果音を置かない（無音にする）。
#
# 実測 2026-12-06〜07 のレポートでは「ノートに書き込む音」「スマホを操作する音」が
# どちらも typing（PC のキーボード）で鳴っていた。代替の音を無理に当てると
# 「その動作の音ではない」と分かるため、**当てはまらないときは無音を選ぶ**方針に
# した（試聴レビューの提案）。ここは generate.py（生成後の修復）と
# validate_meta.py（警告）で同じ表を使う。
SFX_FIT_RULES: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    # 手書き・メモを取る動作。2026-12 に筆記音（pen_write）を用意したので、
    # これまで無音にしていた typing は pen_write へ差し替える。
    (
        (
            "ノートに書",
            "手帳に書",
            "メモを取",
            "メモを書",
            "書き込",
            "書きつけ",
            "ペンを走",
            "鉛筆",
            "シャープペン",
            "万年筆",
            "手書き",
            "サインを",
            "サインする",
            "署名",
        ),
        ("pen_write",),
    ),
    # ペンを置く・ノックする（筆記とは別の「カチッ」。ドアのノックと混ざらないよう
    # 「ノック」単独では拾わない）
    (("ペンを置", "ペン先", "ペンを回", "ペンをノック", "ペンでノック"), ("pen_click",)),
    # レジ（会計）。店主が打つ場面と、客が会計を済ませた直後
    (("レジ", "お会計", "会計を", "お勘定", "釣り銭"), ("register_open",)),
    # スマホの操作は画面のタップ（キーボードの音ではない）
    (
        ("スマホ", "スマートフォン", "携帯", "端末を操作", "画面をタップ", "タップ操作", "フリック"),
        ("phone_tap",),
    ),
    (("キーボード", "タイプ", "パソコンを打", "PC で入力", "打ち込"), ("typing",)),
    (("通知", "振動", "バイブ", "震え"), ("phone_vibrate",)),
    (("ページをめく", "本をめく", "本を開", "ページを開", "めくる"), ("page_turn",)),
    (("カップを置", "ソーサーに置"), ("cup_put", "cup_put_table")),
    (("氷", "グラスに氷"), ("ice_glass",)),
    (("お湯を注", "ポット", "注ぐ"), ("pour_water",)),
    (("椅子を引", "席を立", "立ち上が", "腰を上げ"), ("chair_pull",)),
    (("歩き出", "歩いて", "足音"), ("footsteps",)),
    (
        (
            "上着",
            "コート",
            "マフラー",
            "膝に掛",
            "膝に置",
            "衣擦れ",
            "袖を通",
            "座り直",
            "布",
        ),
        ("cloth_rustle", "cloth_fall"),
    ),
    # 場面転換専用の door_bell は通常の効果音として要求しない（右は「ドア」の
    # 合図として許容するだけ。修復で新しく置くこともない）。
    (
        ("ドア", "扉", "入ってき", "出て行"),
        ("door_open", "door_close", "door_bell", EXIT_SEQUENCE_SFX),
    ),
    (("豆を挽", "ミル"), ("coffee_grinder", "coffee_brew")),
    (("エスプレッソ", "抽出", "蒸気"), ("espresso_machine", "coffee_brew")),
    # 2026-12 追加。手元の動作（物を置く・鞄・ファスナー・混ぜる・紙）に専用の音源を
    # 用意したので、`typing` や `page_turn` で代用させない（代用は「違う音」と分かる）。
    # 手がかりは「対象＋動詞」まで含める（「上着を置く」を put_item に取られないため）。
    (("物を置", "スマホを置", "携帯を置", "鍵を置", "財布を置", "メガネを置"), ("put_item",)),
    (("鞄を開", "カバンを開", "バッグを開", "リュックを開", "鞄から出", "財布を出"), ("bag_open",)),
    (("鞄を置", "カバンを置", "バッグを置", "リュックを置", "鞄を下ろ"), ("bag_put",)),
    (("ファスナー", "チャック", "ジッパー"), ("zipper",)),
    (("かき混ぜ", "混ぜ", "スプーンで"), ("cup_stir",)),
    (
        ("紙を広げ", "包みを開", "紙袋を開", "ラッピングを開", "紙をくしゃ", "メモを破"),
        ("paper_rustle",),
    ),
)

# 手がかり語と動詞が離れて書かれる動作（「スマートフォンをテーブルに置く音」）は
# 上の表では拾えないため、**対象＋動詞の両方が出たら無音**という規則を持つ。
# ここに載る動作は、鳴らす音源が無い（似た音で代用すると「違う音」と分かる）。
SFX_FIT_SILENT: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    # スマホを伏せる・しまう（置く音は put_item があるので、そちらへ差し替える）
    (("スマホ", "スマートフォン", "携帯", "端末"), ("伏せ", "しま")),
)

# 「物を置く」は対象と動詞が離れて書かれる（「スマートフォンをテーブルに置く音」）。
# `SFX_FIT_RULES` の手がかり語（対象＋動詞）では拾いきれないため、**対象＋「置」**で
# `put_item` と判定する。上着・カップ・鞄は専用の音があるので対象から外す。
SFX_FIT_PUT_ITEMS: tuple[str, ...] = (
    "スマホ",
    "スマートフォン",
    "携帯",
    "端末",
    "鍵",
    "財布",
    "メガネ",
    "眼鏡",
    "手帳",
    "ノート",
    "本",
)


def sfx_put_cue(text: object) -> str:
    """「物を置く」の手がかり（対象の語）を返す（無ければ空文字）。"""
    body = str(text or "")
    if not body or "置" not in body:
        return ""
    return next((item for item in SFX_FIT_PUT_ITEMS if item in body), "")


def sfx_silent_cue(*texts: object) -> str:
    """「音源が無い動作」の手がかりを返す（無ければ空文字）。"""
    for text in texts:
        body = str(text or "")
        if not body:
            continue
        for subjects, verbs in SFX_FIT_SILENT:
            subject = next((word for word in subjects if word in body), "")
            verb = next((word for word in verbs if word in body), "")
            if subject and verb:
                return f"{subject}…{verb}"
    return ""


# `label` が無い効果音で、前後のセリフから動作を推測してよい手がかり。
# 実際に取り違えが起きた動作（手書き・スマホ・キーボード）だけに絞る。他の語まで
# 見ると、たまたま近くにある別の動作の音を巻き込む。
SFX_FIT_NEAR_CUES: tuple[str, ...] = (
    "スマホ",
    "スマートフォン",
    "携帯",
    "ノートに書",
    "手帳に書",
    "メモを取",
    "書き込",
    "キーボード",
)
# `label` が無いときの推測で、差し替え先として認めるキー（この 2 つ以外は無音にする）
SFX_FIT_NEAR_KEYS: tuple[str, ...] = ("phone_tap", "typing")


def sfx_cue(text: object) -> tuple[str, tuple[str, ...]]:
    """動作の手がかり語と、そこで鳴らすべき効果音キーを返す。

    見つからなければ `("", ())`。複数の語が当たるときは、より長い語（具体的な
    動作）を優先する（「ノートに書き込む」は「書き込」ではなく「ノートに書」）。
    """
    body = str(text or "")
    best: tuple[str, tuple[str, ...]] = ("", ())
    if not body:
        return best
    for cues, keys in SFX_FIT_RULES:
        for cue in cues:
            if cue and cue in body and len(cue) > len(best[0]):
                best = (cue, keys)
    return best


def sfx_fit_finding(sound: str, label: str = "", near_text: str = "") -> dict | None:
    """効果音が動作に合っているかを見る（合っている／判断できないときは None）。

    戻り値は `{"cue", "expected", "sound", "verdict"}`。`verdict` は
    `"replace"`（別の音へ差し替える）か `"drop"`（鳴らす音が無いので無音にする）。
    `label` を優先し、`label` が空のときだけ `near_text` を見る。
    """
    name = str(sound or "")
    if not name:
        return None
    # 場面転換専用の音は通常の動作に合わせて直さない（境界に機械側が置く）。
    if name in TRANSITION_SFX:
        return None
    # `label` が無いときだけ、前後のセリフから動作を推測する（手がかりは絞る）
    near = "" if label else str(near_text or "")
    near_allowed = bool(near) and any(term in near for term in SFX_FIT_NEAR_CUES)
    # 「スマホを置く」のような、鳴らす音源が無い動作（対象＋動詞で判定）
    silent = sfx_silent_cue(label) or (sfx_silent_cue(near) if near_allowed else "")
    if silent:
        return {"cue": silent, "expected": (), "sound": name, "verdict": "drop"}
    # 物を置く（対象＋「置」）。手がかり語の表より先に見る（「スマートフォンを置く」は
    # 対象の語だけを見ると `phone_tap`（操作音）に化けるため）
    put_cue = sfx_put_cue(label) or (sfx_put_cue(near) if near_allowed else "")
    if put_cue:
        if name == "put_item":
            return None
        return {"cue": put_cue, "expected": ("put_item",), "sound": name, "verdict": "replace"}
    cue, expected = sfx_cue(label)
    if not cue and near_allowed:
        cue, expected = sfx_cue(near)
        # 近くのセリフからの推測は、取り違えが実際に起きた動作だけに限る
        # （無音にする判断まではしない。近くに別の動作があるだけかもしれない）
        if not expected or not set(expected) <= set(SFX_FIT_NEAR_KEYS):
            return None
    if not cue:
        return None
    if name in expected:
        return None
    return {
        "cue": cue,
        "expected": expected,
        "sound": name,
        "verdict": "replace" if expected else "drop",
    }


# 差し替え時のラベル（`label` を書き換えると字幕の「* … *」も揃う）
SFX_FIT_LABELS: dict[str, str] = {
    "phone_tap": "スマートフォンを操作する音",
    "typing": "キーボードを叩く音",
    "phone_vibrate": "スマートフォンの振動音",
    "page_turn": "ページをめくる音",
    "cup_put": "カップを置く音",
    "cup_put_table": "カップをテーブルに置く音",
    "ice_glass": "氷がグラスに入る音",
    "pour_water": "お湯を注ぐ音",
    "chair_pull": "椅子を引く音",
    "footsteps": "足音",
    "cloth_rustle": "衣擦れの音",
    "cloth_fall": "布が落ちる音",
    "door_bell": "場面転換のベル",
    "door_open": "ドアが開く音",
    "door_close": "ドアが閉まる音",
    "coffee_grinder": "豆を挽く音",
    "espresso_machine": "エスプレッソの抽出音",
    "coffee_brew": "コーヒーを淹れる音",
    # 2026-12 追加（functions/_lib/sfx.ts の SFX_LABEL_TEXT と同じ表）
    "put_item": "物を置く音",
    "bag_open": "鞄を開ける音",
    "bag_put": "鞄を置く音",
    "zipper": "ファスナーの音",
    "cup_stir": "スプーンで混ぜる音",
    "paper_rustle": "紙を広げる音",
    "pen_write": "ペンで書く音",
    "pen_click": "ペンを置く音",
    "register_open": "レジを開ける音",
    "exit_sequence": "店のドアが閉まる音",
}


def sfx_fit_label(keys: tuple[str, ...]) -> str:
    """差し替え先のキーから、`se[].label` に置く短い説明を返す（無音なら空）。"""
    return SFX_FIT_LABELS.get(keys[0], "") if keys else ""


# 字幕にそのまま出る「* … *」の説明（`functions/api/current.ts` が `se[].label` を
# そのまま表示する）。「背景音」「環境音」「BGM」のような**制作側の言葉**は、
# 台本の演出指示に見えて、隣の席の会話の字幕としては浮く。
# 実測（2026-12-07 の配信）は「コーヒーを淹れる背景音」が字幕に出ていた。
SFX_META_LABEL_TERMS: tuple[str, ...] = (
    "背景音",
    "背景",
    "環境音",
    "環境",
    "BGM",
    "店内音",
    "店内の音",
)


def sfx_label_findings(se: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """制作側の言葉（背景音・環境音など）が `se[].label` に残っていないか。

    戻り値は `[{"t", "sound", "label"}]`（早い順・`limit` 件まで）。
    """
    found: list[dict[str, object]] = []
    for item in sorted(
        (entry for entry in (se or []) if isinstance(entry, dict)),
        key=lambda entry: to_sec(entry.get("t")),
    ):
        label = str(item.get("label") or "")
        if not label:
            continue
        if not any(word in label for word in SFX_META_LABEL_TERMS):
            continue
        found.append(
            {
                "t": round(to_sec(item.get("t")), 1),
                "sound": str(item.get("sound") or ""),
                "label": label[:24],
            }
        )
        if len(found) >= limit:
            break
    return found


def natural_sfx_label(sound: object, label: object = "") -> str:
    """字幕に出す効果音の説明を、短い「〜音」へ直す（メタ表現なら既定の説明）。

    「コーヒーを淹れる背景音」→「コーヒーを淹れる音」。元の説明が自然なら
    そのまま返す（生成側の言い回しを消さない）。
    """
    text = str(label or "").strip()
    if not text:
        return ""
    if not any(word in text for word in SFX_META_LABEL_TERMS):
        return text
    return SFX_FIT_LABELS.get(str(sound or ""), "")


def missing_sfx_label_findings(
    se: list[dict], limit: int = 8
) -> list[dict[str, object]]:
    """`se[].label`（字幕に出る短い説明）が無い効果音を返す。

    `ensure_group_swap_cues()` などが後から足す SE は `sound` だけを持つため、
    字幕では `FALLBACK_SFX_LABEL`（プレイヤー側の「物音」）になり、何の音か
    分からなくなる。ここでは**警告だけ**を出し、修復は実データを見てから行う。

    戻り値は `[{"t", "sound"}]`（早い順・`limit` 件まで）。本文は返さない。
    """
    found: list[dict[str, object]] = []
    for item in sorted(
        (entry for entry in (se or []) if isinstance(entry, dict)),
        key=lambda entry: to_sec(entry.get("t")),
    ):
        sound = str(item.get("sound") or "").strip()
        if not sound:
            continue
        label = str(item.get("label") or "").strip()
        if label:
            continue
        found.append({"t": round(to_sec(item.get("t")), 1), "sound": sound})
        if len(found) >= limit:
            break
    return found


# 時間帯ごとの話題プール（同じ話題が短時間に重なるのを避ける）
TIME_OF_DAY_TOPICS: dict[str, tuple[str, ...]] = {
    "morning": (
        "朝の支度でいつも省いてしまうこと",
        "眠気覚ましに効く小さな習慣",
        "朝の道で見かける同じ人",
        "トーストやおにぎりの食べ方",
        "一日の予定を決めすぎる癖",
    ),
    "daytime": (
        "昼休みにスマホで見てしまうもの",
        "午後の眠気との付き合い方",
        "買い物リストを忘れる理由",
        "ランチの店を決めるまでの時間",
        "仕事の合間に見つけた小さな発見",
    ),
    "evening": (
        "帰り道に寄りたくなる店",
        "夕方の空の色と写真の話",
        "今日あった小さな失敗",
        "夕食の献立を決めるまで",
        "一日の区切りに飲むもの",
    ),
    "night": (
        "夜更かししてしまう理由",
        "静かな時間に聞こえる生活音",
        "寝る前に考えてしまうこと",
        "深夜のコンビニの空気",
        "明日に回してしまう家事",
    ),
}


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

# 12〜2 月の夜明け前（0〜5 時台）に「春」を先取りする語を書かない。
# 実測 2026-12-15 の 04:00 は「春に向かう時期」「春物のコート」「芽吹く頃」が
# 並び、冬の深夜の空気と食い違っていた（03:30 / 04:30 にも「春」「桜」が 1 行）。
WINTER_PREDAWN_FORBIDDEN_TERMS: tuple[str, ...] = (
    "春物",
    "春服",
    "春先",
    "芽吹",
    "桜",
    "新緑",
    "春",
)


def _slot_hour_month(slot: object) -> tuple[int | None, int | None]:
    """`2026-12-15T04:00` から (時, 月) を取り出す（読めなければ None）。"""
    match = re.match(
        r"\s*(\d{4})-(\d{1,2})-\d{1,2}[T ](\d{1,2}):",
        str(slot or ""),
    )
    if not match:
        return None, None
    return int(match.group(3)), int(match.group(2))


def forbidden_season_terms(
    season: dict | None = None, slot: object = ""
) -> tuple[str, ...]:
    """その枠で使わない季節語を返す（いまは冬の夜明け前の「春」だけ）。"""
    month: int | None = None
    if isinstance(season, dict):
        try:
            month = int(season.get("month"))  # type: ignore[arg-type]
        except (TypeError, ValueError):
            month = None
    hour, slot_month = _slot_hour_month(slot)
    if month is None:
        month = slot_month
    if hour is None:
        return ()
    if month in (12, 1, 2) and 0 <= hour < 6:
        return WINTER_PREDAWN_FORBIDDEN_TERMS
    return ()


def season_mismatch_findings(
    lines: list[dict],
    season: dict | None = None,
    slot: object = "",
    limit: int = 10,
) -> list[dict[str, object]]:
    """冬の夜明け前に「春」の語が混ざっていないかを返す。

    戻り値は `[{"t", "term", "sample"}]`（早い順・`limit` 件まで）。
    `sample` は 12 文字まで（ログに全文を出さない方針）。
    """
    forbidden = forbidden_season_terms(season, slot)
    if not forbidden:
        return []
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    found: list[dict[str, object]] = []
    for line in rows:
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        term = next((word for word in forbidden if word in text), "")
        if not term:
            continue
        found.append(
            {
                "t": round(to_sec(line.get("t")), 1),
                "term": term,
                "sample": text[:12],
            }
        )
        if len(found) >= limit:
            break
    return found


# 時間帯の食い違い（実測 2026-12-15T17:00 の 17:09 に「夜中の空気」）。
# 季節の語（`season_mismatch_findings()`）と同じく、明るい時間帯に
# 「夜中」「深夜」と書かない。`夜道` は冬の夕方以降なら成立するため入れない。
NIGHT_TIME_TERMS: tuple[str, ...] = (
    "夜中",
    "深夜",
    "真夜中",
    "夜更け",
    "深夜帯",
)


def time_of_day_mismatch_findings(
    lines: list[dict],
    slot: object = "",
    limit: int = 10,
) -> list[dict[str, object]]:
    """昼〜夕方の枠に「夜中」「深夜」の語が混ざっていないかを返す。

    戻り値は `[{"t", "term", "sample"}]`（早い順・`limit` 件まで）。
    `sample` は 12 文字まで（ログに全文を出さない方針）。
    """
    match = re.match(r"^\d{4}-\d{2}-\d{2}[T ](\d{2})", str(slot or "").strip())
    if not match:
        return []
    hour = int(match.group(1))
    # 22 時〜翌 4 時台は「夜中」「深夜」が成立する。5〜21 時台だけを見る。
    if hour >= 22 or hour < 5:
        return []
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    found: list[dict[str, object]] = []
    for line in rows:
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        term = next((word for word in NIGHT_TIME_TERMS if word in text), "")
        if not term:
            continue
        found.append(
            {
                "t": round(to_sec(line.get("t")), 1),
                "term": term,
                "sample": text[:12],
            }
        )
        if len(found) >= limit:
            break
    return found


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


def to_sec(value: object) -> float:
    """`t` などの数値を安全に float へ（欠け・文字列でも 0.0）。"""
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


# ---------------------------------------------------------------
# 校正（誤字脱字の疑い）
# ---------------------------------------------------------------
# 形態素解析を使わず、**打ち間違いだと分かる形**だけを拾う（誤検知で枠を落とさない）。
# 生成後の修復（generate.py）と警告（validate_meta.py）で同じ判定を使う。
PROOFREAD_MAX_FINDINGS = 8
_KANJI_RE = re.compile(r"[一-龠々〆ヶ]")
_DUP_UNIT_RE = re.compile(r"(.+?)\1")
_DUP_PUNCT_RE = re.compile(r"[、，,]{2,}|[。．.]{2,}|[、，,][。．.]")
# 日本語の文に混ざる半角ピリオド（実測 2026-12-24T03:02「少なくなりました.」）。
# 直前が日本語の文字のときだけ拾う（数字の小数点「1.5」・英字の略語「Ver.2」・
# URL の「.com」は触らない）。TTS が「ドット」と読むうえ、字幕だけ半角で浮く。
_ASCII_PERIOD_RE = re.compile(r"(?<=[ぁ-んァ-ヶー一-龠々〆])\.(?![0-9A-Za-z])")
# 助詞の重複。日本語として成立しない組み合わせだけ（「のの字」「ととのう」のような
# 実在する語を巻き込まないよう、の・と・は・も・や・か は見ない）。
_PARTICLE_DUP_RE = re.compile(r"(をを|がが|にに|でで|へへ)")
# 文法の崩れ（2026-12-08 の聞き取りレビュー）。形態素解析を使わず、
# **言い間違いだと分かる形**だけを拾う（話し言葉の省略・方言は対象外）。
#   - 「気のせいかもしれないだけど」: 接続の重なり（正しくは「かもしれないけど」）
#   - 「ペースが忘れた」: 無生物を「が」で受ける助詞の誤り（正しくは「ペースを忘れた」）
# 「〜ただけど」は方言として使う人がいるため、`だけど` 単独では拾わない
# （直前が ない／でしょう／だろう／ます のときだけ）。
_GRAMMAR_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(ない|でしょう|だろう|ます)だけど"), "だけど"),
    (
        re.compile(
            r"(ペース|財布|傘|約束|時間|名前|鍵|スマホ|携帯|定期|切符|チケット|本|資料|メモ)が忘れ"
        ),
        "が忘れ",
    ),
    # 「ごちそうさましたかった」: 縮約形に「かった」を足した形（正しくは
    # 「ごちそうさまでした」か「ごちそうさまでしたかった」）。2026-12-08 の試聴で
    # 実際に 1 行出た。縮約形そのもの（ごちそうさました）は話し言葉として成立する
    # ため拾わない。
    (re.compile(r"ごちそうさましたかっ"), "ごちそうさましたかっ"),
)
_BRACKET_PAIRS = (("「", "」"), ("『", "』"), ("（", "）"), ("(", ")"))
_TERMINAL_PUNCT = "、，,"
# 語の選び方の崩れ（2026-12-07 の聞き取り）。「一番楽みたい」は「楽しい」の語幹を
# 使った形で、VOICEVOX は「たのしみたい」と読み、意味が「楽しみたい」に化ける
# （読み辞書でも ラクミタイ に固定するが、字幕も「楽しいみたい／楽しそう」に直す）。
# 2026-12-23 のアーカイブで、モデルが語を壊した行が 2 つ残った（どちらも意味が
# 通らず、TTS が読むと別の言葉になる）。実測の型なので、そのまま置き換え先を持つ:
#   - 「いいんばあ配」…「いい塩梅」の誤変換（2026-12-23T14:47）
#   - 「ホームペジ」…「ホームセンター」の誤変換（2026-12-23T11:54）
# 本文はログに出さないので、`sample` にもならないよう登録語だけを持つ。
_WORDING_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"楽みたい"), "楽みたい"),
    (re.compile(r"いいんばあ配"), "いいんばあ配"),
    (re.compile(r"ホームペジ"), "ホームペジ"),
    # 2026-12-24 のアーカイブ（114 枠）で実測した誤変換。どれも意味が通らず
    # TTS が別の言葉として読む型なので、置き換え先をそのまま持つ:
    #   - 「香りのつちついたペン」…「香りのついたペン」（2026-12-24T00:02）
    #   - 「勇気はいりるけれど」…「勇気はいるけれど」（2026-12-24T03:15）
    #   - 「ちょっといびきが効いた形」…「ちょっといびつな形」（2026-12-24T05:16）
    (re.compile(r"つちついた"), "つちついた"),
    (re.compile(r"はいりる"), "はいりる"),
    (re.compile(r"いびきが効いた"), "いびきが効いた"),
)


def proofread_issues(text: object) -> list[dict[str, str]]:
    """明らかな誤字脱字の疑いを返す（`kind` と抜粋だけ。本文は持ち出さない）。

    - `dup_phrase`: 同じ語の二重（「今日は今日は」）
    - `dup_punct`: 句読点の連続（「、、」「。。」「、。」）
    - `trailing_comma`: 文末が読点（「〜です、」）
    - `ascii_period`: 日本語の文に混ざる半角ピリオド（「少なくなりました.」）
    - `brackets`: 括弧の開閉が合っていない
    - `particle`: 助詞の重複（「をを」「がが」「にに」「でで」「へへ」）
    - `grammar`: 接続の重なり（「ないだけど」）・無生物の「が忘れ」
    - `wording`: 形容詞の語幹だけの「楽みたい」（正しくは「楽しいみたい」）
    """
    body = str(text or "")
    findings: list[dict[str, str]] = []
    if not body.strip():
        return findings

    for match in _DUP_UNIT_RE.finditer(body):
        unit = match.group(1)
        # 「あのね、あのね」のような言い直しは文末が読点で切れるので除外する
        if unit[-1:] in _TERMINAL_PUNCT or unit[-1:] in "。．.":
            continue
        # 「いろいろ」「ますます」のような畳語は 2 文字なので拾わない
        if len(unit) >= 4 or (len(unit) >= 3 and _KANJI_RE.search(unit)):
            findings.append({"kind": "dup_phrase", "sample": match.group(0)[:24]})
    for match in _DUP_PUNCT_RE.finditer(body):
        findings.append({"kind": "dup_punct", "sample": match.group(0)[:8]})
    if body.rstrip()[-1:] in _TERMINAL_PUNCT:
        findings.append({"kind": "trailing_comma", "sample": body[-12:]})
    if _ASCII_PERIOD_RE.search(body):
        findings.append({"kind": "ascii_period", "sample": "."})
    for opener, closer in _BRACKET_PAIRS:
        if body.count(opener) != body.count(closer):
            findings.append({"kind": "brackets", "sample": body[:24]})
            break
    for match in _PARTICLE_DUP_RE.finditer(body):
        findings.append({"kind": "particle", "sample": match.group(0)})
    for pattern, sample in _GRAMMAR_PATTERNS:
        match = pattern.search(body)
        if match:
            findings.append({"kind": "grammar", "sample": sample})
    for pattern, sample in _WORDING_PATTERNS:
        match = pattern.search(body)
        if match:
            findings.append({"kind": "wording", "sample": sample})
    return findings


def proofread_slot(
    lines: list[dict], limit: int = PROOFREAD_MAX_FINDINGS
) -> list[dict[str, object]]:
    """セリフ全体の校正所見（`t` / `kind` / `sample`）。上限までで打ち切る。"""
    found: list[dict[str, object]] = []
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        for issue in proofread_issues(line.get("text")):
            found.append({"t": to_sec(line.get("t")), **issue})
            if len(found) >= limit:
                return found
    return found


# ---------------------------------------------------------------
# AI を使わない自動修正（2026-12 追加）
# ---------------------------------------------------------------
# `proofread_issues()` が拾う型のうち、**直し方が 1 つに決まるもの**は、AI を
# 呼ばずにここで直す。Gemini の無料枠（RPD）は「会話の生成」にだけ使いたいので、
# 日本語チェック（誤字脱字・表記の乱れ）は既定で機械処理だけで完結させる。
#
#   - `dup_punct`      「、、」「。。」「、。」→ 1 つに寄せる
#   - `trailing_comma` 文末の読点 → 「。」
#   - `particle`       「をを」「がが」→ 1 文字に寄せる
#   - `brackets`       閉じ忘れは文末で閉じる／対応しない閉じ括弧は落とす
#   - `dup_phrase`     「今日は今日は」→ 1 回に寄せる（`proofread_issues` が拾う形だけ）
#   - `wording`        「楽みたい」→「楽しいみたい」
#   - `ascii_period`   日本語に混ざる半角ピリオド「少なくなりました.」→「。」
#   - `grammar`        「ないだけど」→「ないけど」「ペースが忘れ」→「ペースを忘れ」
#
# 空白の連続・前後の空白もついでに寄せる（種類としては数えない）。
#
# 決定的（同じ入力なら毎回同じ結果）なので、リテイクの原因にならず再現もできる。
# 直せない型（意味の取り違え・書きかけの語）は残し、件数だけログに出す
# （`validate_meta.py` の警告と、外部の誤読の指摘で扱う）。
AUTOFIX_WORDING: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"楽みたい"), "楽しいみたい"),
    (re.compile(r"いいんばあ配"), "いい塩梅"),
    (re.compile(r"ホームペジ"), "ホームセンター"),
    (re.compile(r"つちついた"), "ついた"),
    (re.compile(r"はいりる"), "はいる"),
    (re.compile(r"いびきが効いた"), "いびつな"),
)
# `_GRAMMAR_PATTERNS` と同じ語を直す（片方だけ増やさない。CI が対応を検査する）。
# `_GRAMMAR_PATTERNS` は「疑い」の検出用で、こちらは「置き換え後」を持つ。
AUTOFIX_GRAMMAR: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(ない|でしょう|だろう|ます)だけど"), r"\1けど"),
    (
        re.compile(
            r"(ペース|財布|傘|約束|時間|名前|鍵|スマホ|携帯|定期|切符|チケット|本|資料|メモ)が忘れ"
        ),
        r"\1を忘れ",
    ),
    (re.compile(r"ごちそうさましたかっ"), "ごちそうさまでしたかっ"),
)
_OPENERS = {opener: closer for opener, closer in _BRACKET_PAIRS}
_CLOSERS = {closer: opener for opener, closer in _BRACKET_PAIRS}


def _collapse_punct(match: re.Match[str]) -> str:
    """句読点の連続を 1 つに寄せる（文末側が句点なら句点を残す）。"""
    return "。" if match.group(0)[-1:] in "。．." else "、"


def _close_brackets(body: str) -> str:
    """開き括弧の閉じ忘れを閉じ、対応する開き括弧が無い閉じ括弧を落とす。

    文末が句点のときは**句点の前**で閉じる（「「積読ですね。」」にしない）。
    入れ子（「『…』」）は内側から順に閉じる。
    """
    out: list[str] = []
    stack: list[str] = []
    for char in body:
        if char in _OPENERS:
            stack.append(char)
            out.append(char)
            continue
        if char in _CLOSERS:
            if stack and stack[-1] == _CLOSERS[char]:
                stack.pop()
                out.append(char)
            continue  # 対応しない閉じ括弧は落とす
        out.append(char)
    text = "".join(out)
    if not stack:
        return text
    suffix = ""
    if text.endswith("。"):
        text, suffix = text[:-1], "。"
    return text + "".join(_OPENERS[opener] for opener in reversed(stack)) + suffix


def _fix_dup_phrase(body: str) -> str:
    """同じ語の二重を 1 回に寄せる（`proofread_issues` が拾う形だけ）。"""

    def replace(match: re.Match[str]) -> str:
        unit = match.group(1)
        # 「あのね、あのね」のような言い直しは文末が読点で切れる（検出と同じ除外）
        if unit[-1:] in _TERMINAL_PUNCT or unit[-1:] in "。．.":
            return match.group(0)
        # 「いろいろ」「ますます」のような畳語は 2 文字なので触らない（検出と同じ線）
        if len(unit) >= 4 or (len(unit) >= 3 and _KANJI_RE.search(unit)):
            return unit
        return match.group(0)

    return _DUP_UNIT_RE.sub(replace, body)


def fix_wording_text(text: object) -> tuple[str, list[str]]:
    """語の選び方の崩れ（`AUTOFIX_WORDING`）だけを機械的に直す（raw 経路用）。

    実験モード（`SCENARIO_RAW_MODE`）は校正（`autofix_text`）を回さないが、
    「いいんばあ配」「ホームペジ」のような**語の誤変換**は残すと意味が通らず
    TTS も別の言葉として読むため、`normalize_meta_raw()` の行ループから
    ここだけ呼ぶ（句読点・助詞・括弧など、直し方が複数あり得る型は触らない）。

    戻り値は `(直した文, 置き換えた語の並び)`。
    """
    body = re.sub(r"\s+", " ", str(text or "")).strip()
    if not body:
        return "", []
    replaced: list[str] = []
    for pattern, replacement in AUTOFIX_WORDING:
        fixed = pattern.sub(replacement, body)
        if fixed != body:
            replaced.append(replacement)
            body = fixed
    return body, replaced


def fix_ascii_period_text(text: object) -> tuple[str, int]:
    """日本語の文に混ざる半角ピリオドだけを「。」へ直す（raw 経路用）。

    実験モード（`SCENARIO_RAW_MODE`）は校正（`autofix_text`）を回さないため、
    実測 2026-12-24T03:02 の「少なくなりました.」のような半角ピリオドがそのまま
    字幕と TTS へ渡っていた（TTS は「ドット」と読む）。数字の小数点（1.5）と
    英字の略語（Ver.2）は `_ASCII_PERIOD_RE` の対象外なので触らない。

    戻り値は `(直した文, 置き換えた件数)`。
    """
    body = str(text or "")
    if not body:
        return "", 0
    fixed, count = _ASCII_PERIOD_RE.subn("。", body)
    return fixed, count


def autofix_text(text: object) -> tuple[str, list[str]]:
    """AI を使わず、直し方が決まっている誤字・表記の乱れを直す。

    戻り値は `(直した文, 直した種類の並び)`。直せない型（意味の取り違え・
    書きかけの語）は残す（`proofread_issues` で確認できる）。
    """
    body = re.sub(r"\s+", " ", str(text or "")).strip()
    kinds: list[str] = []
    if not body:
        return "", kinds

    steps: tuple[tuple[str, Callable[[str], str]], ...] = (
        ("dup_punct", lambda value: _DUP_PUNCT_RE.sub(_collapse_punct, value)),
        ("particle", lambda value: _PARTICLE_DUP_RE.sub(lambda m: m.group(1)[0], value)),
        ("brackets", _close_brackets),
        ("dup_phrase", _fix_dup_phrase),
        ("ascii_period", lambda value: _ASCII_PERIOD_RE.sub("。", value)),
    )
    for kind, fix in steps:
        fixed = fix(body)
        if fixed != body:
            kinds.append(kind)
            body = fixed

    for pattern, replacement in AUTOFIX_WORDING + AUTOFIX_GRAMMAR:
        fixed = pattern.sub(replacement, body)
        if fixed != body:
            kinds.append("wording" if (pattern, replacement) in AUTOFIX_WORDING else "grammar")
            body = fixed

    # 文末の読点は「。」へ（句読点の連続を寄せたあとに行う）
    stripped = body.rstrip()
    if stripped[-1:] in _TERMINAL_PUNCT:
        body = stripped[:-1].rstrip() + "。"
        kinds.append("trailing_comma")

    body = re.sub(r"\s+", " ", body).strip()
    return body, kinds


def autofix_lines(
    lines: list[dict], max_len: int = 400
) -> tuple[list[dict], dict[str, int]]:
    """台本の各行に `autofix_text` を当てる（text 以外は触らない）。

    戻り値は `(lines, 種類別の件数)`。`lines` の dict はその場で書き換える
    （`t` / `speaker_id` / `present` は変えない＝タイムコードと話者は動かさない）。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    stats: dict[str, int] = {}
    limit = max(1, int(max_len))
    for line in rows:
        before = str(line.get("text") or "")
        if not before.strip():
            continue
        fixed, kinds = autofix_text(before)
        fixed = fixed[:limit]
        if not fixed or fixed == before:
            continue
        line["text"] = fixed
        for kind in kinds:
            stats[kind] = stats.get(kind, 0) + 1
    return rows, stats


def autofix_summary(stats: dict[str, int]) -> str:
    """`autofix_lines` の結果をログ用の 1 行にする（`fixed=3 dup_punct=2,…`）。"""
    rows = [(kind, int(count)) for kind, count in (stats or {}).items() if int(count)]
    if not rows:
        return ""
    total = sum(count for _kind, count in rows)
    detail = ",".join(f"{kind}={count}" for kind, count in sorted(rows))
    return f"fixed={total} {detail}"


# ---------------------------------------------------------------
# 枠の終わりの「間」埋め（「……。」で水増ししない）
# ---------------------------------------------------------------
# 実測 2026-12-07T09:00 は最後の 2 分が「……。」だけの行と情景の呟きで埋まり、
# 会話が終わったあとに尺を合わせているように聞こえた。末尾の記号だけの行は落とす。
TAIL_PAUSE_GUARD_SEC = 90.0


def tail_pause_findings(
    lines: list[dict], duration: float, guard: float = TAIL_PAUSE_GUARD_SEC
) -> list[dict[str, object]]:
    """枠の終盤・末尾にある「……」だけの行（＝無音埋め）を返す。"""
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    if not rows:
        return []
    span = max(1.0, to_sec(duration) or 3600.0)
    guard_start = span - max(0.0, float(guard))
    found: list[dict[str, object]] = []
    for index, line in enumerate(rows):
        if not is_pause_text(line.get("text")):
            continue
        t = to_sec(line.get("t"))
        if index == len(rows) - 1 or t >= guard_start:
            found.append({"t": t, "last": index == len(rows) - 1})
    return found


def trim_tail_pauses(
    lines: list[dict], duration: float, guard: float = TAIL_PAUSE_GUARD_SEC
) -> tuple[list[dict], int]:
    """枠の終盤と末尾の「……」だけの行を落とす。戻り値は (lines, 落とした行数)。"""
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    if not rows:
        return rows, 0
    span = max(1.0, to_sec(duration) or 3600.0)
    guard_start = span - max(0.0, float(guard))
    kept: list[dict] = []
    dropped = 0
    for line in rows:
        if is_pause_text(line.get("text")) and to_sec(line.get("t")) >= guard_start:
            dropped += 1
            continue
        kept.append(line)
    # 末尾が「……」だけの行で終わらないようにする（残り時間を記号で埋めない）
    while kept and is_pause_text(kept[-1].get("text")):
        kept.pop()
        dropped += 1
    return kept, dropped


# ---------------------------------------------------------------
# 食事のテンポ（運ばれてくる → いただきます → ごちそうさま）
# ---------------------------------------------------------------
# 実測 2026-12-07T01:00（12-08 の聞き取り）は「料理が運ばれてくる → 食べ始める →
# ごちそうさま」が 1 分ほどで片付き、食べている間が丸ごと抜けていた。注文から
# 食べ終わりまでは会話が数分続くのが自然なので、**短すぎる間だけ**を拾う
# （料理が出ているかどうか自体は判定しない）。
MEAL_MIN_GAP_SEC = 150.0
_MEAL_START_RE = re.compile(
    r"(いただきます|運ばれて|運んでき|持ってきて|持ってきまし|届きました|届いて|"
    r"食べ始め|食べはじめ)"
)
_MEAL_END_RE = re.compile(r"(ごちそうさま|ご馳走様|食べ終わ|食べおわ|お会計)")


def meal_pacing_findings(
    lines: list[dict], min_gap: float = MEAL_MIN_GAP_SEC
) -> list[dict[str, object]]:
    """「食べ始め → ごちそうさま」が短すぎる箇所を返す（`start` / `end` / `gap`）。

    食事の話が出ていない枠では空。`start` は最初の「いただきます／運ばれて」、
    `end` はそのあとの「ごちそうさま／食べ終わ」の秒。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    if not rows:
        return []
    gap_min = max(0.0, float(min_gap))
    found: list[dict[str, object]] = []
    start: float | None = None
    for line in rows:
        text = str(line.get("text") or "")
        t = to_sec(line.get("t"))
        if _MEAL_START_RE.search(text):
            if start is None:
                start = t
            continue
        if _MEAL_END_RE.search(text) and start is not None:
            gap = t - start
            if gap < gap_min:
                found.append({"start": start, "end": t, "gap": gap})
            start = None
    return found


# ---------------------------------------------------------------
# 「……」だけの行は合成しない（無音として置く）
# ---------------------------------------------------------------
# 実測 2026-12-07T19:00 は発話 856 行のうち 315 行が「……。」「…….」だけで、
# うち 167 行（約 8.5 分）が連続していた。記号だけの行は**読む中身が無い**のに、
# そのまま TTS にかけると尺だけを食い、台本の水増しがそのまま音になる。
# 行は残し（字幕の「間」としては見せる）、合成せず一定の無音を置く。
PAUSE_SILENCE_BASE_SEC = 1.3
PAUSE_SILENCE_PER_MARK_SEC = 0.3
PAUSE_SILENCE_MAX_SEC = 3.2


def pause_silence_sec(text: object) -> float:
    """「……」だけの行に置く無音の長さ（記号の数で少しだけ伸ばす）。0.0 なら通常の行。"""
    if not is_pause_text(text):
        return 0.0
    marks = sum(1 for char in str(text or "") if char in "…‥。.．")
    silence = PAUSE_SILENCE_BASE_SEC + PAUSE_SILENCE_PER_MARK_SEC * max(1, marks)
    return round(min(PAUSE_SILENCE_MAX_SEC, silence), 2)


# ---------------------------------------------------------------
# 退店 → 同じ組が再開（15 分チャンクの境目の名残）
# ---------------------------------------------------------------
# チャンクごとに場面を完結させると「全員退店 → 次の範囲で同じ組が席に戻る」になる
# （実測 2026-12-07T11:00 は t=935 で退店、t=994 から同じ店で会話を再開）。
EXIT_DOOR_SFX: tuple[str, ...] = ("door_open", "door_close")
EXIT_DOOR_CLUSTER_SEC = 8.0  # この秒数以内のドア音は 1 回の出入りとみなす
EXIT_FAREWELL_WINDOW_SEC = 90.0  # 退店の何秒前までの別れの挨拶を手がかりにするか
EXIT_RESUME_AFTER_SEC = 20.0  # 退店からこの秒数より後にセリフがあれば「再開」
EXIT_RESUME_MIN_LINES = 2  # 再開とみなす最小行数
EXIT_MID_RATIO = (0.08, 0.90)  # 枠の途中とみなす位置（端の退店は正しい）
# 退店の直前によく出る言葉（generate.py / validate_meta.py もここから読む）。
FAREWELL_TERMS: tuple[str, ...] = (
    "お会計",
    "帰りましょう",
    "帰ろうか",
    "そろそろ行こう",
    "出ようか",
    "帰ります",
    "お疲れ様",
    "お疲れさま",
    "失礼します",
    "お邪魔しました",
    "また来ます",
    # 2026-12-17: 「ごちそうさま」は食事の終わりの言葉で、別れの挨拶ではない。
    # 品質チェックの対象から外す（食事の場面で普通に出る語を「締めの挨拶」と
    # 数えると、食べてから店内の会話へ戻るだけの枠まで作り直しになっていた）。
    "じゃあ、行きますか",
    "立ちますか",
    # 2026-12-11 追加。締めの一言なのに語彙に無く、別れの挨拶が素通りしていた
    # （デバッグ 4 人枠は最後の 150 秒に別れの挨拶が 15 行並んでいた）。
    # ここは `repair_exit_linger()` が**行を落とす**判断にも使うため、
    # 日常会話に混ざる「では」「また」のような短い語は入れない（下の CLOSING 側）。
    "さようなら",
    "さよなら",
    "お先に失礼",
    "またの機会",
)
# 締めの一言（別れの挨拶そのもの）。`FAREWELL_TERMS` は「退店の予告（お会計・
# 帰りましょう）」との兼用で、行を落とす判断にも使う。こちらは**締めかどうか**を
# 見るためだけの語彙で、「では、また」「お気をつけて」のような言い回しを足す。
# `farewell_term()` が 3 つの表をまとめて最長一致で返す。
FAREWELL_CLOSING_TERMS: tuple[str, ...] = (
    "さようなら",
    "さよなら",
    "お気をつけて",
    "お先に失礼",
    "お元気で",
    "ごきげんよう",
    "またの機会",
    "良いお年を",
    "良い年の瀬",
    "良い年末",
    "では、また",
    "ではまた",
    "じゃあ、また",
    "じゃあね",
    "また来てください",
    "では。",
    # 2026-12-14 追加。実測の偽の別れ（786 / 894 / 1239 秒）は「ではこれで」
    # 「お会いしましょう」「またここで」「お待ちしています」で、語彙に無いため
    # `farewell_term()` が空になり、`farewell_resume_findings()` も
    # `compress_mid_farewell_rallies()` も素通りしていた。
    "ではこれで",
    "では、これで",
    "お会いしましょう",
    "また会いましょう",
    "またここで",
    "お待ちしています",
)
# 締めの窓（枠の最後 150〜180 秒）でだけ別れの挨拶とみなす語。`FAREWELL_CLOSING_TERMS`
# は枠の**途中**の判定（偽の退店・挨拶の合計・`repair_exit_linger()`）にも使うため、
# 「それでは」「お先に」のような会話のつなぎにも出る語はこちらへ分ける
# （2026-12-11 のデバッグ 4 人枠は最後の 150 秒に「ありがとうございました」
# 「また明日」を並べていたが、語彙に無く素通りしていた）。
FAREWELL_TAIL_TERMS: tuple[str, ...] = (
    "ありがとうございました",
    "失礼いたします",
    "お先に",
    "また明日",
    "またどこかで",
    "それじゃあ",
    "それでは",
)


def farewell_term(text: object) -> str:
    """別れの挨拶とみなす語を返す（無ければ空文字）。

    入れ子の挨拶（「おやすみなさい」⊃「おやすみ」、「お疲れさまでした」⊃
    「お疲れさま」）を二重に数えないよう、**最長一致**を選ぶ。同じ長さなら行頭に
    近い方（「さようなら、また来ますね」は「さようなら」）。表は
    `FAREWELL_GREETINGS`（締めの挨拶）/ `FAREWELL_TERMS`（退店の予告）/
    `FAREWELL_CLOSING_TERMS`（締めの言い回し）の 3 つをまとめて見る。
    """
    body = str(text or "")
    if not body or is_pause_text(body):
        return ""
    best = ""
    best_at = 0
    for term in FAREWELL_GREETINGS + FAREWELL_TERMS + FAREWELL_CLOSING_TERMS:
        at = body.find(term)
        if at < 0:
            continue
        if not best or len(term) > len(best) or (len(term) == len(best) and at < best_at):
            best, best_at = term, at
    return best


def farewell_tail_term(text: object) -> str:
    """締めの窓（枠の最後）でだけ別れの挨拶とみなす語を返す（無ければ空文字）。

    `farewell_term()` に `FAREWELL_TAIL_TERMS` を足した版。使うのは**枠の終盤しか
    見ない検査**だけ（`farewell_cluster_findings()` / `exit_door_findings()` と
    `generate.py` の `trim_farewell_loop()`）。「それでは」「お先に」は会話の
    つなぎにも出るため、枠の途中を見る検査（`farewell_resume_findings()` /
    `farewell_greeting_findings()` / `exit_linger_findings()`）には使わない
    （「それじゃあ、次は…」を偽の退店と数えないため）。
    """
    body = str(text or "")
    if not body or is_pause_text(body):
        return ""
    best = farewell_term(body)
    for term in FAREWELL_TAIL_TERMS:
        if term in body and len(term) > len(best):
            best = term
    return best


def exit_resume_findings(
    lines: list[dict], se: list[dict], duration: float
) -> list[dict[str, object]]:
    """「退店の音 → 同じ組が会話を再開」を検出する（入店と区別する）。

    `present`（その行の時点で席にいる cast）があれば、退店の前後で顔ぶれが
    変わっていないことまで見て「新しい客の入店」と区別する。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    effects = [item for item in (se or []) if isinstance(item, dict)]
    span = max(1.0, to_sec(duration) or 3600.0)
    if not rows or not effects:
        return []

    doors = sorted(
        (
            item
            for item in effects
            if str(item.get("sound") or "") in EXIT_DOOR_SFX
            and not is_short_scene_se(item)
        ),
        key=lambda item: to_sec(item.get("t")),
    )
    clusters: list[list[dict]] = []
    for item in doors:
        if (
            clusters
            and to_sec(item.get("t")) - to_sec(clusters[-1][-1].get("t"))
            <= EXIT_DOOR_CLUSTER_SEC
        ):
            clusters[-1].append(item)
        else:
            clusters.append([item])

    low, high = EXIT_MID_RATIO
    found: list[dict[str, object]] = []
    for cluster in clusters:
        exit_t = to_sec(cluster[-1].get("t"))
        if not span * low <= exit_t < span * high:
            continue
        before = [line for line in rows if to_sec(line.get("t")) <= exit_t]
        after = [
            line for line in rows if to_sec(line.get("t")) >= exit_t + EXIT_RESUME_AFTER_SEC
        ]
        if len(after) < EXIT_RESUME_MIN_LINES:
            continue
        # 別れの挨拶が無い退出は「新しい客の入店」の可能性が高い
        farewell = any(
            any(term in str(line.get("text") or "") for term in FAREWELL_TERMS)
            for line in before
            if exit_t - EXIT_FAREWELL_WINDOW_SEC <= to_sec(line.get("t"))
        )
        if not farewell:
            continue
        # 顔ぶれが変わっていない（＝同じ組が戻ってきた）ことを確かめる
        before_present = {
            str(value) for line in before[-6:] for value in (line.get("present") or [])
        }
        after_present = {
            str(value) for line in after[:6] for value in (line.get("present") or [])
        }
        if before_present and after_present and not after_present <= before_present:
            continue
        found.append(
            {"t": exit_t, "after": to_sec(after[0].get("t")), "lines": len(after)}
        )
    return found


# ---------------------------------------------------------------
# 「帰る宣言」のあと、退店せずに会話が続く（引き延ばし）
# ---------------------------------------------------------------
# 実測（2026-12-07 の第 2 回試聴）は「テーブルを離れる準備を始めた」あとに
# 15 分以上話し続け、「店を出る」と言いながら出ない枠があった。着地しかけた
# 会話を巻き戻すと、聞き手には「終わらない一人語り」に聞こえる。
# `FAREWELL_TERMS` は別れの挨拶（退店の直前）を見るが、こちらは**退店の予告**の
# あとにドアの音が来ないまま続く長さを見る（generate.py / validate_meta.py が共有）。
EXIT_ANNOUNCE_TERMS: tuple[str, ...] = (
    "お会計",
    "帰りましょう",
    "帰ろうか",
    # 2026-12-08 の第 5 回試聴「帰りそうな雰囲気になったのに会話に戻る」は、
    # 「帰ろうか」より柔らかい言い方（「帰ろうかな」「そろそろ帰る」）で始まっていた。
    # 予告の語を広げるのは「退店の話」を落とす判定にだけ効かせ、
    # ドアの音の有無（`exit_linger_findings()` の 6 行・120 秒）で誤検知を抑える。
    "帰ろうかな",
    "帰るね",
    "そろそろ帰る",
    "もう帰ろ",
    "そろそろ行こう",
    "出ようか",
    "帰ります",
    "そろそろ出",
    "出る準備",
    "帰る準備",
    "立ち上がろう",
    # 2026-12-13: 「お会計」の仲間と、席を立つ直前の柔らかい予告も拾う
    # （実測 20261212-214546 は 659 秒の「お会計にしようか」のあと 8 分続いた）。
    "お勘定",
    "会計にし",
    "帰るわ",
    "帰るよ",
    "そろそろ帰ろ",
    "そろそろ失礼",
    "席を立",
    "店を出よう",
    "じゃあ行こう",
    "もう行かなきゃ",
)
# 予告の行から何秒ぶんを「退店の話」とみなすか（generate.py の
# `repair_exit_linger()` が予告を落とす範囲。返事の「そろそろだね」まで拾う）。
# 2026-12-13: 30 → 60 秒。実測の 659 秒の「お会計」は、返事が 40 秒ほど後ろに
# あり、30 秒では落とせなかった（1 行だけ落ちて予告が残り、偽の退店に見えた）。
EXIT_LINGER_WINDOW_SEC = 60.0
# 1 か所で落とす行数の上限（予告＋返事の 2 行まで。会話まで巻き込まない）。
EXIT_LINGER_DROP_MAX = 2
# 予告のあと退店までの行数と秒数の両方がこれを超えたら「引き延ばし」とみなす
# （片方だけだと相槌や長い 1 行で誤検知する）。
EXIT_LINGER_MAX_LINES = 6
EXIT_LINGER_MAX_SEC = 120.0
EXIT_LINGER_MERGE_SEC = 60.0  # 近い予告（「お会計」「じゃあ行こう」）は 1 回と数える


def exit_linger_findings(
    lines: list[dict], se: list[dict], duration: float
) -> list[dict[str, object]]:
    """「そろそろ出よう」のあと退店せずに会話が続く箇所を返す。

    戻り値は `[{"t", "term", "lines", "sec"}]`（早い順）。`t` は予告の時刻、
    `lines` は予告から退店（ドアの音）までの行数、`sec` はその経過秒数。
    ドアの音が来ないまま枠が終わる場合は枠の終わりまでを測る。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if not rows:
        return []
    span = max(1.0, to_sec(duration) or 3600.0)
    doors = sorted(
        to_sec(item.get("t"))
        for item in (se or [])
        if isinstance(item, dict) and str(item.get("sound") or "") in EXIT_DOOR_SFX
    )
    found: list[dict[str, object]] = []
    last_t = -1e9
    for line in rows:
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        term = next((word for word in EXIT_ANNOUNCE_TERMS if word in text), "")
        if not term:
            continue
        announce_t = to_sec(line.get("t"))
        if announce_t - last_t < EXIT_LINGER_MERGE_SEC:
            continue
        exit_t = next((door for door in doors if door > announce_t), span)
        after = [item for item in rows if announce_t < to_sec(item.get("t")) < exit_t]
        line_count = len(after)
        elapsed = max(0.0, exit_t - announce_t)
        if line_count < EXIT_LINGER_MAX_LINES or elapsed < EXIT_LINGER_MAX_SEC:
            continue
        last_t = announce_t
        found.append(
            {
                "t": round(announce_t, 1),
                "term": term,
                "lines": line_count,
                "sec": round(elapsed, 1),
            }
        )
    return found


def outdoor_scene_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """店内の枠に屋外の情景（信号・横断歩道など）が出ていないか。

    戻り値は `[{"t", "term"}]`（早い順・`limit` 件まで）。電話（屋外）の枠では
    使わない（呼び出し側が `phone` を見て分岐する）。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        term = next((word for word in OUTDOOR_SCENE_TERMS if word in text), "")
        if not term:
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "term": term})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# セリフに混ざる「地の文」（情景の描写）
# ---------------------------------------------------------------
# 実測（2026-12-07T08:00〜09:00 / meta-13）は、話者が誰も居ない情景描写
# （「冷たい空気が入ってくる。」「風が通り過ぎる。」「遠くで電車の音がかすかに
# 聞こえる。」「静かな店内に、穏やかな風が通り抜ける。」）が**セリフとして**
# 並んだ。字幕で読むと、登場人物が口にした言葉と区別が付かない。
# 「いい匂いがする」のような普通の感想まで巻き込まないよう、
# **情景動詞で文が終わり、終助詞・一人称・問いかけが無い行**だけを拾う。
NARRATION_TAILS: tuple[str, ...] = (
    "聞こえる。",
    "聞こえてくる。",
    "見える。",
    "見えてくる。",
    "入ってくる。",
    "入ってきた。",
    "通り過ぎる。",
    "通り抜ける。",
    "漂う。",
    "漂ってくる。",
    "広がる。",
    "包み込む。",
    "近づいてくる。",
    "遠ざかる。",
    "立ちのぼる。",
    "降りそそぐ。",
    "残っている。",
)
# 話し言葉の手がかり（終助詞・呼びかけ・問いかけ）。1 つでもあれば会話とみなす。
_SPOKEN_TAIL_RE = re.compile(
    r"(ね|よ|な|か|さ|ねえ|よね|かな|けど|のに|だよ|ですよ|ますよ|っけ|でしょ|もん)[。！？!?」]?$"
)
_FIRST_PERSON_RE = re.compile(r"(私|わたし|俺|僕|ぼく|自分|こちら)")
NARRATION_MAX_LEN = 40


def narration_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """地の文（情景の描写）がセリフとして混ざっていないか。

    戻り値は `[{"t", "tail"}]`（早い順・`limit` 件まで）。本文は持ち出さない。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        if len(text) > NARRATION_MAX_LEN:
            continue
        if _SPOKEN_TAIL_RE.search(text) or _FIRST_PERSON_RE.search(text):
            continue
        if not text.endswith(NARRATION_TAILS):
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "tail": text[-6:]})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# ト書き（動作の説明がセリフとして並ぶ）
# ---------------------------------------------------------------
# `narration_findings()` は「情景動詞で終わる行」だけを見る。2026-12-13T23:30 は
# 「カップを丁寧に受け皿へと戻す。」「伝票を端に寄せる。」のような**動作の説明**が
# セリフとして並び、誰が話しているのか分からない行が混ざっていた（話者は 1 人で
# 109 行続いた）。ここでは「動作動詞で終わり、問いかけ・終助詞の無い行」を拾う。
# 口語（「コーヒー注ぐ。」）を巻き込まないよう、目的語・主語の助詞（を／が）を
# 含む行だけを対象にする。
TOKUGAKI_TAILS: tuple[str, ...] = (
    "戻す。",
    "戻した。",
    "置く。",
    "置いた。",
    "寄せる。",
    "寄せた。",
    "重ねる。",
    "重ねた。",
    "広げる。",
    "広げた。",
    "丸める。",
    "丸めた。",
    "外す。",
    "外した。",
    "渡す。",
    "渡した。",
    "手渡す。",
    "手渡した。",
    "受け取る。",
    "受け取った。",
    "取り出す。",
    "取り出した。",
    "書き込む。",
    "書き込んだ。",
    "差し出す。",
    "差し出した。",
    "拭く。",
    "拭いた。",
    "片付ける。",
    "片づける。",
    "片付けた。",
    "しまう。",
    "しまった。",
    "立てる。",
    "立てた。",
    "開ける。",
    "開けた。",
    "閉める。",
    "閉めた。",
    "運ぶ。",
    "運んだ。",
    "手に取る。",
    "手に取った。",
    "見つめる。",
    "見つめた。",
    "うなずく。",
    "うなずいた。",
    "頷く。",
    "頷いた。",
    "微笑む。",
    "微笑んだ。",
    "息をつく。",
    "息を吐く。",
    "伸びをする。",
    "歩き出す。",
    "歩き出した。",
    "立ち上がる。",
    "立ち上がった。",
    "席を立つ。",
    "席を立った。",
    "傾ける。",
    "傾けた。",
    "混ぜる。",
    "混ぜた。",
    "注ぐ。",
    "注いだ。",
    "書き留める。",
    "めくる。",
    "めくった。",
    "たたむ。",
    "たたんだ。",
    "整える。",
    "整えた。",
    "顔を上げる。",
    "顔を上げた。",
    "腕を組む。",
    "腕を組んだ。",
    "首をかしげる。",
    "首を振る。",
    "首を振った。",
    "肩をすくめる。",
)
TOKUGAKI_MAX_LEN = 40
# 「〜てしまう。」は口語でも普通に出る（「気づくと机の上が埋まってしまう。」）ので、
# 動作の説明とはみなさない。
TOKUGAKI_SPEECH_TAILS: tuple[str, ...] = (
    "てしまう。",
    "でしまう。",
    "ちゃう。",
    "じゃう。",
)


def tokugaki_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """動作の説明（ト書き）がセリフとして混ざっていないか。

    戻り値は `[{"t", "tail"}]`（早い順・`limit` 件まで）。本文は末尾 6 文字まで
    だけを持たせる（ログに会話を出さない方針）。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        if len(text) > TOKUGAKI_MAX_LEN:
            continue
        if _SPOKEN_TAIL_RE.search(text) or "？" in text or "?" in text:
            continue
        if text.endswith(TOKUGAKI_SPEECH_TAILS):
            continue
        if not text.endswith(TOKUGAKI_TAILS):
            continue
        if "を" not in text and "が" not in text:
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "tail": text[-6:]})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# ナレーション調（丁寧形の三人称描写）がセリフに混ざる
# ---------------------------------------------------------------
# 2026-12-20T15:29 の実測: 会話が途切れた 12:31 以降の 25 行が、
# 「〜の音が静かに響いています」「〜を眺め直します」「〜を確かめました」の
# ように、話者を変えながら店内の動作・音を説明する**ナレーション**になった。
# 既存の `narration_findings()` / `tokugaki_findings()` は句点で終わる常体
# （「〜戻す。」）だけを見ており、丁寧形の「〜ます／〜ました」は拾えなかった。
# 1 行だけなら普通の丁寧な発話と区別が付かないため、検出は行単位にし、
# 消す・警告する側で「3 行以上続く塊」に限定する（generate.py 側）。
NARRATION_STYLE_MIN_LEN = 12
NARRATION_STYLE_MAX_LEN = 80
NARRATION_STYLE_TAIL_RE = re.compile(r"(ます|ました|ようです)[。．]?$")
_NARRATION_STYLE_HEAD_RE = re.compile(
    r"^(そう|でも|いや|うん|ええ|なるほど|確か|たしか|だって|だから|"
    r"ところで|そういえば|それでは|じゃあ|では|あの|えっと|まあ|"
    r"もちろん|やっぱり|というか|ただ|ちょっと)"
)


def is_narration_style_text(text: object) -> bool:
    """1 行が「ナレーション調の三人称描写」に見えるか。

    「〜ます／〜ました／〜ようです」で終わり、目的語・主語の助詞（を／が）を
    含み、終助詞・問いかけ・一人称・会話らしい書き出しを持たない行を候補にする。
    普通の丁寧な発話（「その予定を確認しますね」）は終助詞で外れる。
    """
    body = str(text or "").strip()
    if not body or is_pause_text(body):
        return False
    if len(body) < NARRATION_STYLE_MIN_LEN or len(body) > NARRATION_STYLE_MAX_LEN:
        return False
    if "？" in body or "?" in body:
        return False
    if _SPOKEN_TAIL_RE.search(body) or _FIRST_PERSON_RE.search(body):
        return False
    if _NARRATION_STYLE_HEAD_RE.match(body):
        return False
    if not NARRATION_STYLE_TAIL_RE.search(body):
        return False
    return "を" in body or "が" in body


def narration_style_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """ナレーション調の行を返す（早い順・`limit` 件まで、本文は末尾 6 文字だけ）。

    行単位では普通の丁寧な発話も混ざるため、単独の行を警告・削除する用途では
    使わない。`generate.py` の `trim_raw_narration_runs()` が連続 3 行以上を塊で扱う。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "").strip()
        if not is_narration_style_text(text):
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "tail": text[-6:]})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# 1 人枠で「居ない相手」に話しかける
# ---------------------------------------------------------------
# 出演が 1 人の枠は独り言（モノローグ）だが、モデルは相手役を想像して
# 「ねえ、先輩はそういう時ってどうしてるの？」「先輩のアドバイスのおかげだな」と
# **居ない相手**に話しかけ、さらに自分でその返事をする（2026-12-13T02:30）。
# 呼びかけの形（先輩・君・あなた・お前・名前＋さん・「ねえ、」）だけを拾う。
# 「お客さんが少ない」のような三人称は拾わない（「さん」は読点・句点・行末の
# 直後に限る）。
SOLO_ADDRESS_RE = re.compile(
    r"(先輩|せんぱい|後輩|君|きみ|あなた|お前|おまえ|そっち)"
    r"(?=[、。！？!?]|は|の|も|に|と|$)"
    r"|[^\s]{1,4}さん(?=[、。！？!?]|$)"
    r"|(?:^|[。！!？?、])ねえ、"
)


def solo_address_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """1 人枠のセリフが「居ない相手」に向いていないか。

    戻り値は `[{"t", "term"}]`（早い順・`limit` 件まで）。本文は持ち出さない。
    呼びかけの語だけを返す（ログに会話を出さない方針）。
    """
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        hit = SOLO_ADDRESS_RE.search(text)
        if not hit:
            continue
        term = hit.group(1) or (hit.group(0).strip("。！!？?、") or "ねえ")
        found.append({"t": round(to_sec(line.get("t")), 1), "term": term})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# 身体接触（男性同士でも「べたべた」して見える）
# ---------------------------------------------------------------
# 実測（2026-12-07 の試聴）は、退店前のやり取りが丁寧すぎ、肩を叩く・手を取る
# ような接触が並んだ。聞き手は隣の席なので、接触は「音のしない動作」として
# 字幕だけで伝わる（効果音も無い）。動作の音が無い接触は書かせない。
CONTACT_TERMS: tuple[str, ...] = (
    "肩を叩",
    "肩をポン",
    "肩に手",
    "手を握",
    "手を取",
    "手を引き",
    "ハグ",
    "抱きしめ",
    "抱き寄せ",
    "腕を組",
    "背中を叩",
    "頭を撫",
    "もたれかか",
    "寄りかか",
)


def contact_findings(lines: list[dict], limit: int = 4) -> list[dict[str, object]]:
    """身体接触の描写を返す（`[{"t", "term"}]`・早い順・`limit` 件まで）。"""
    found: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        term = next((word for word in CONTACT_TERMS if word in text), "")
        if not term:
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "term": term})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# 約束の時期の食い違い（「週末にまた来よう」→「また来週」）
# ---------------------------------------------------------------
# 実測（2026-12-07 の試聴）は、同じ会話の中で「週末にまた来ようか」と言った直後に
# 「来週も来ようかな」と別の時期を約束していた。聞き手には矛盾として届く。
PROMISE_TIME_TERMS: tuple[str, ...] = (
    "今週末",
    "週末",
    "来週",
    "再来週",
    "明日",
    "明後日",
    "来月",
)
PROMISE_MARKERS: tuple[str, ...] = (
    "来よう",
    "来よっか",
    "来ます",
    "行こう",
    "行こっか",
    "会おう",
    "会いましょう",
    "また来",
    "また行こ",
    "寄ろう",
)
PROMISE_CONFLICT_WINDOW_SEC = 600.0


def promise_conflict_findings(
    lines: list[dict], window_sec: float = PROMISE_CONFLICT_WINDOW_SEC
) -> list[dict[str, object]]:
    """近い時刻に「週末」と「来週」の約束が並んでいないか。

    戻り値は `[{"t", "a", "b", "gap"}]`（早い順・最初の 1 件）。
    `a` / `b` は食い違った時期の語、`gap` は 2 行の間隔（秒）。
    """
    hits: list[dict[str, object]] = []
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        time_term = next((word for word in PROMISE_TIME_TERMS if word in text), "")
        if not time_term:
            continue
        if not any(marker in text for marker in PROMISE_MARKERS):
            continue
        hits.append({"t": round(to_sec(line.get("t")), 1), "term": time_term})

    week_end = {"今週末", "週末"}
    next_week = {"来週", "再来週"}
    for index, first in enumerate(hits):
        for second in hits[index + 1 :]:
            gap = float(second["t"]) - float(first["t"])  # type: ignore[arg-type]
            if gap > window_sec:
                break
            pair = {str(first["term"]), str(second["term"])}
            if not (pair & week_end and pair & next_week):
                continue
            return [
                {
                    "t": first["t"],
                    "a": first["term"],
                    "b": second["term"],
                    "gap": round(gap, 1),
                }
            ]
    return []



# ---------------------------------------------------------------
# 席の組の入れ替わり（唐突な交代）
# ---------------------------------------------------------------
# 実測（2026-12-08 の継続観察）は `present` が入れ替わる直前に同じやり取りが
# ループし、交代の音も挨拶も無いまま別の組の会話が始まった（「唐突」）。
# 人が増える／減るときは、その前後に**動作の音**を要求する。
GROUP_SWAP_SFX_WINDOW_SEC = 30.0  # 交代の行の何秒前まで音を探すか
GROUP_SWAP_SFX_GRACE_SEC = 10.0  # 交代の行の直後に鳴る音も許す
# シナリオ内で人が増える・入れ替わる合図は door_open（door_bell は
# ブロックの場面転換専用にしたため、通常効果音として使わない）。
ENTRY_SFX: tuple[str, ...] = ("door_open",)
CHANGE_SFX: tuple[str, ...] = ("door_open", "chair_pull", "footsteps")
# 合図の無い全員入れ替えへ足す入店の音（`ensure_group_swap_cues()`）。
# 新しい組の最初の行の `GROUP_SWAP_CUE_LEAD_SEC` 秒前に置く。既存の音と
# `GROUP_SWAP_CUE_MIN_GAP_SEC` 秒以内で重なるときは 1.5 秒ずつ前へずらす
# （`GROUP_SWAP_CUE_TRIES` 回まで。`GROUP_SWAP_SFX_WINDOW_SEC` の内側に収まる）。
GROUP_SWAP_CUE_LEAD_SEC = 1.5
GROUP_SWAP_CUE_STEP_SEC = 1.5
GROUP_SWAP_CUE_TRIES = 8
GROUP_SWAP_CUE_MIN_GAP_SEC = 1.5
# 組（同時に喋っている顔ぶれ）の区切り。`present` があればその増減で切り、
# 無ければ「同時に喋っている上位 2 人（ペア）」が変わるところで切る。
# 実測 2026-12-12 のデバッグ 2 本（021806 / 022101）は、台本をテキストで保存する
# 経路を通ると `present` が落ちるため、席を譲る・入店して顔ぶれが変わるところ
# （021806 の 236.8 秒・022101 の 438.3 秒）を誰も見ていなかった。ペアの変化で
# 推定すれば、本番 5 枠では誤検知 0・デバッグ 2 本では問題の箇所だけを拾える。
GROUP_BLOCK_WINDOW_SEC = 90.0  # ペア判定に使う前後の幅（秒）
GROUP_BLOCK_MIN_ROWS = 4  # これ未満の塊は「つなぎの一言」とみなして組にしない
GROUP_BLOCK_MERGE_SEC = 300.0  # 同じ顔ぶれが戻ってきたら 1 つの組にまとめる


def _speaker_pairs(rows: list[dict]) -> list[frozenset[str]]:
    """行ごとに「同時に喋っている上位 2 人」を返す（`group_blocks()` の推定用）。"""
    timestamps = [to_sec(line.get("t")) for line in rows]
    out: list[frozenset[str]] = []
    for at in timestamps:
        counts: dict[str, int] = {}
        for line, when in zip(rows, timestamps):
            if at - GROUP_BLOCK_WINDOW_SEC <= when < at + GROUP_BLOCK_WINDOW_SEC:
                name = str(line.get("speaker_id") or "")
                if name:
                    counts[name] = counts.get(name, 0) + 1
        ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
        out.append(frozenset(name for name, _count in ranked[:2]))
    return out


def group_blocks(
    lines: list[dict], min_rows: int = GROUP_BLOCK_MIN_ROWS
) -> list[dict[str, object]]:
    """台本を「組（同時に喋っている顔ぶれ）」の区間に分ける。

    戻り値は `[{"start", "end", "members", "lines"}]`（早い順・`min_rows` 行以上の
    区間だけ）。`lines[].present` があればその増減で切り、無ければ同時に喋って
    いる上位 2 人（ペア）が変わるところで切る（`speaker_id` だけで推定するので、
    テキストから戻した台本＝`present` の無い台本でも同じように組が見える）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if len(rows) < min_rows:
        return []
    has_present = any(
        isinstance(line.get("present"), list) and line.get("present") for line in rows
    )
    blocks: list[dict[str, object]] = []
    current: dict[str, object] | None = None
    if has_present:
        inherited: frozenset[str] = frozenset()
        for line in rows:
            present = line.get("present")
            if isinstance(present, list):
                value = frozenset(
                    str(item) for item in present if isinstance(item, str) and item
                )
                if value:
                    inherited = value
            members = inherited
            at = to_sec(line.get("t"))
            if current is None or current["members"] != members:
                current = {"start": at, "end": at, "members": members, "lines": []}
                blocks.append(current)
            current["end"] = at
            rows_in: list = current["lines"]  # type: ignore[assignment]
            rows_in.append(line)
    else:
        pairs = _speaker_pairs(rows)
        previous: frozenset[str] | None = None
        for line, pair in zip(rows, pairs):
            at = to_sec(line.get("t"))
            if current is None or pair != previous:
                current = {"start": at, "end": at, "members": pair, "lines": []}
                blocks.append(current)
            current["end"] = at
            rows_in = current["lines"]  # type: ignore[assignment]
            rows_in.append(line)
            previous = pair
    kept: list[dict[str, object]] = []
    for block in blocks:
        block_rows = block["lines"]
        if not isinstance(block_rows, list) or len(block_rows) < min_rows:
            continue
        if (
            kept
            and kept[-1]["members"] == block["members"]
            and to_sec(block["start"]) - to_sec(kept[-1]["end"])
            <= GROUP_BLOCK_MERGE_SEC
        ):
            # 同じペアが戻ってきただけ（間延び・言い直し）は 1 つの組にまとめる
            kept[-1]["end"] = block["end"]
            merged = kept[-1]["lines"]
            if isinstance(merged, list):
                merged.extend(block_rows)
            continue
        kept.append(
            {
                "start": block["start"],
                "end": block["end"],
                "members": block["members"],
                "lines": list(block_rows),
            }
        )
    return kept


def speaker_not_in_present_findings(
    lines: list[dict], limit: int = 4
) -> list[dict[str, object]]:
    """`lines[].present` に話者が入っていない行を返す。

    `present` は「その行の時点で席に居る人」なので、`speaker_id` が入っていない
    台本は、聞き手には**居ないはずの人物が喋っている**ように聞こえる。
    `apply_present_timeline()` が全行へ配る前の生データや、古い台本の監査用。

    戻り値は `[{"t", "speaker", "present"}]`（早い順・`limit` 件まで）。
    `present` が無い台本（全行に `present` が無い）は判定しない（空を返す）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if not any(
        isinstance(line.get("present"), list) and line.get("present") for line in rows
    ):
        return []
    found: list[dict[str, object]] = []
    for line in rows:
        present = line.get("present")
        if not isinstance(present, list) or not present:
            continue
        names = {
            str(item) for item in present if isinstance(item, str) and str(item).strip()
        }
        speaker = str(line.get("speaker_id") or "").strip()
        if not speaker or speaker in names:
            continue
        found.append(
            {
                "t": round(to_sec(line.get("t")), 1),
                "speaker": speaker,
                "present": sorted(names),
            }
        )
        if len(found) >= limit:
            break
    return found


FIRST_APPEARANCE_SKIP_SEC = 60.0  # 枠の冒頭は「最初から居る組」なので見ない
FIRST_APPEARANCE_WINDOW_SEC = 30.0  # 初出の前後どこまで合図の音を探すか


def first_appearance_cue_findings(
    lines: list[dict],
    se: list[dict],
    skip_sec: float = FIRST_APPEARANCE_SKIP_SEC,
    window_sec: float = FIRST_APPEARANCE_WINDOW_SEC,
    limit: int = 4,
) -> list[dict[str, object]]:
    """枠の途中で初めて席に現れた人物に、入店・着席の合図が無い箇所を返す。

    `present` があればその増減で「初めて席に現れた」時点を決める。無い台本は
    その話者の最初の台詞を使う（テキストから戻した台本の監査用）。
    初出の前後 `window_sec` 秒に `chair_pull` / `footsteps` / `door_*` が無ければ、
    聞き手には「音も無しに人が増えた」ように聞こえる。

    戻り値は `[{"t", "speaker", "sfx"}]`（早い順・`limit` 件まで）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if not rows:
        return []
    effects = [
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
    ]
    has_present = any(
        isinstance(line.get("present"), list) and line.get("present") for line in rows
    )
    skip = max(0.0, float(skip_sec))
    window = max(0.0, float(window_sec))
    firsts: list[tuple[float, str]] = []
    seen: set[str] = set()
    if has_present:
        current: set[str] = set()
        for line in rows:
            raw = line.get("present")
            if isinstance(raw, list):
                value = {str(item) for item in raw if isinstance(item, str) and item}
                if value:
                    current = value
            added = current - seen
            if added:
                at = to_sec(line.get("t"))
                for speaker in sorted(added):
                    if at >= skip:
                        firsts.append((at, speaker))
                seen |= current
    else:
        for line in rows:
            speaker = str(line.get("speaker_id") or "").strip()
            if not speaker or speaker in seen:
                continue
            seen.add(speaker)
            at = to_sec(line.get("t"))
            if at >= skip:
                firsts.append((at, speaker))
    found: list[dict[str, object]] = []
    for at, speaker in firsts:
        hit = next(
            (
                sound
                for when, sound in effects
                if sound in CHANGE_SFX and abs(when - at) <= window
            ),
            "",
        )
        if hit:
            continue
        found.append(
            {"t": round(at, 1), "speaker": speaker, "sfx": hit}
        )
        if len(found) >= limit:
            break
    return found


def group_swap_findings(
    lines: list[dict], se: list[dict], limit: int = 4
) -> list[dict[str, object]]:
    """組（顔ぶれ）が入れ替わるのに合図の音が無い箇所を返す（唐突な入れ替わり）。

    戻り値は `[{"t", "added", "removed", "swap", "sfx", "gap"}]`（早い順・`limit` 件
    まで）。`added` / `removed` は増減した人数、`swap` は共通のメンバーが居ない
    全員入れ替え、`sfx` は窓の中で見つかった音（無ければ空文字）、`gap` は前の組の
    最後の台詞からの秒数。全員入れ替えのときは椅子だけでは「別の組が来た」と
    分からないので入店の音（`ENTRY_SFX`）を要求する。

    組は `group_blocks()` が決める。`present` が無い台本でも、喋っているペアが
    入れ替わっていれば拾える（テキストから戻した台本の「席を譲る・入店」）。
    """
    blocks = group_blocks(lines)
    if len(blocks) < 2:
        return []
    effects = [
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
    ]

    def sounds_between(start: float, end: float, names: tuple[str, ...]) -> str:
        for at, name in effects:
            if name in names and start <= at <= end:
                return name
        return ""

    found: list[dict[str, object]] = []
    for previous, current in zip(blocks, blocks[1:]):
        before = previous["members"]
        after = current["members"]
        if not isinstance(before, frozenset) or not isinstance(after, frozenset):
            continue
        added = after - before
        removed = before - after
        if not added and not removed:
            continue
        # 全員入れ替え（前の組と共通のメンバーが居ない）は入店の音を要求する。
        # 退席だけのときは、**前の組の最後の台詞の側**に足音があるかを見る
        # （新しい組の最初の行の直前だけを見ると、60 秒後に次の組が始まる枠で
        # 「退出の合図が無い」を見落とす。実測 2026-12-14T07:30 は 17:40 に
        # 女性が消え、17:52 から男性の 30 行が続いた）。
        swap = bool(added and removed and not (before & after))
        at = to_sec(current["start"])
        prev_end = to_sec(previous["end"])
        if swap:
            names = ENTRY_SFX
            window_start, window_end = (
                at - GROUP_SWAP_SFX_WINDOW_SEC,
                at + GROUP_SWAP_SFX_GRACE_SEC,
            )
        elif removed and not added:
            names = CHANGE_SFX
            window_start, window_end = (
                prev_end - GROUP_SWAP_SFX_WINDOW_SEC,
                prev_end + GROUP_SWAP_SFX_GRACE_SEC,
            )
        else:
            names = CHANGE_SFX
            window_start, window_end = (
                at - GROUP_SWAP_SFX_WINDOW_SEC,
                at + GROUP_SWAP_SFX_GRACE_SEC,
            )
        hit = sounds_between(window_start, window_end, names)
        if hit:
            continue
        found.append(
            {
                "t": round(at, 1),
                "added": len(added),
                "removed": len(removed),
                "swap": swap,
                "sfx": hit,
                "gap": round(at - prev_end, 1),
                "prev_end": round(prev_end, 1),
            }
        )
        if len(found) >= limit:
            break
    return found


def ensure_group_swap_cues(
    lines: list[dict],
    se: list[dict] | None = None,
    duration: float = 0.0,
    limit: int = 8,
) -> tuple[list[dict], int]:
    """合図の音の無い「組の変化」へ音を足す（決定的な修復）。

    `group_swap_findings()` が見つけた組の変化へ、種類に応じた音を置く:

    - **全員入れ替え**（前の組と共通のメンバーが居ない）:
      新しい組の最初の行の `GROUP_SWAP_CUE_LEAD_SEC` 秒前に `door_open`
      （`door_bell` は場面転換専用で、通常会話の合図には使わない）。
    - **途中参加**（added のみ）: 最初の行の直前に `chair_pull`（椅子を引く音）。
    - **途中退席**（removed のみ）: **前の組の最後の台詞の 1 秒後**に `footsteps`。
      新しい組の最初の行の直前だけを見ると、退席から次の組まで間が空く枠で
      合図を置けない（実測 2026-12-14T07:30 は 17:40 に女性が消え、17:52 から
      男性の 30 行が続いた。`present` の変化は正しいが、`door_bell` だけを
      全員入れ替えに限定していたため `group_swap=1` が残った）。

    台詞の時刻は動かさない（`se` を返すだけ）。既に窓の中に音がある箇所は
    `group_swap_findings()` が返さないため、2 回かけても増えない
    （`--from-meta` の作り直し・追記のあとの整形で二重にならない）。
    戻り値は (se, 足した数)。`duration` を渡すと枠の外（負の時刻・末尾 1 秒以内）
    には置かない。
    """
    items = [dict(item) for item in (se or []) if isinstance(item, dict)]
    issues = group_swap_findings(lines, items, limit=max(1, limit))
    if not issues:
        return items, 0
    span = max(0.0, to_sec(duration))
    busy = [to_sec(item.get("t")) for item in items]
    added = 0
    for item in issues:
        at = to_sec(item.get("t"))
        if item.get("swap"):
            sound = ENTRY_SFX[0]
            base = at - GROUP_SWAP_CUE_LEAD_SEC
            direction = -1
        elif int(item.get("added") or 0) > 0:
            sound = "chair_pull"
            base = at - GROUP_SWAP_CUE_LEAD_SEC
            direction = -1
        else:
            sound = "footsteps"
            base = to_sec(item.get("prev_end")) + 1.0
            direction = 1
        placed: float | None = None
        for _try in range(GROUP_SWAP_CUE_TRIES):
            candidate = round(base + direction * GROUP_SWAP_CUE_STEP_SEC * _try, 2)
            if candidate < 0.0:
                continue
            if span and candidate > span - 1.0:
                continue
            if any(abs(candidate - other) < GROUP_SWAP_CUE_MIN_GAP_SEC for other in busy):
                continue
            placed = candidate
            break
        if placed is None:
            continue
        items.append({"t": placed, "sound": sound})
        busy.append(placed)
        added += 1
    if added:
        items.sort(key=lambda item: to_sec(item.get("t")))
    return items, added


# ---------------------------------------------------------------
# 合図になっていない入店ベル（`door_bell`）の取りこぼし
# ---------------------------------------------------------------
# 実測 2026-12-15 の 03:30 は 2 人の組が最後まで居るのに `door_bell` が 6 回
# （417.8 / 687.7 / 930.1 / 1213.9 / 1457.8 / 1701.6 秒）鳴っていた。組の
# 入れ替わりでも椅子・足音の近くでもないベルは「誰かが入ってきた」と誤解させ、
# 退店の締めにも被る。ここでは「本物の合図」だけを残し、それ以外を返す。
DOOR_BELL_MOTION_WINDOW_SEC = 20.0  # 椅子・足音の近くなら入店の合図
DOOR_BELL_MIN_GAP_SEC = 25.0  # この間隔より近いベルは重複
DOOR_BELL_OPENING_SEC = 30.0  # 枠の冒頭は最初の入店として残す


def stray_door_bell_findings(
    lines: list[dict],
    se: list[dict],
    limit: int = 20,
) -> list[dict[str, object]]:
    """入店・退店の合図になっていない `door_bell` を返す。

    残すのは ①枠の冒頭 30 秒以内 ②椅子（`chair_pull`）・足音（`footsteps`）の
    前後 20 秒以内 ③組（顔ぶれ）が入れ替わる行の直前 30 秒以内（`group_blocks()`
    の境界）だけ。残したベル同士が 25 秒以内なら後ろを重複として落とす。

    戻り値は `[{"t", "sound", "reason"}]`（`reason` は `stray` / `duplicate`）。
    """
    effects = sorted(
        (
            (to_sec(item.get("t")), item)
            for item in (se or [])
            if isinstance(item, dict)
        ),
        key=lambda row: row[0],
    )
    bells = [
        (at, item)
        for at, item in effects
        if str(item.get("sound") or "") == EXIT_DOOR_BELL_SFX
    ]
    if not bells:
        return []
    motion = [
        at
        for at, item in effects
        if str(item.get("sound") or "")
        in ("chair_pull", "footsteps", EXIT_SEQUENCE_SFX)
    ]
    boundaries: list[float] = []
    blocks = group_blocks(lines) if lines else []
    for index in range(1, len(blocks)):
        previous = blocks[index - 1]
        current = blocks[index]
        if previous.get("members") != current.get("members"):
            boundaries.append(to_sec(current.get("start")))
    found: list[dict[str, object]] = []
    kept_times: list[float] = []
    for at, _item in bells:
        keep = (
            at <= DOOR_BELL_OPENING_SEC
            or any(abs(at - other) <= DOOR_BELL_MOTION_WINDOW_SEC for other in motion)
            or any(
                boundary - GROUP_SWAP_SFX_WINDOW_SEC
                <= at
                <= boundary + GROUP_SWAP_CUE_LEAD_SEC
                for boundary in boundaries
            )
        )
        reason = ""
        if not keep:
            reason = "stray"
        elif any(abs(at - previous) < DOOR_BELL_MIN_GAP_SEC for previous in kept_times):
            reason = "duplicate"
        if reason:
            found.append(
                {
                    "t": round(at, 1),
                    "sound": EXIT_DOOR_BELL_SFX,
                    "reason": reason,
                }
            )
            if len(found) >= limit:
                break
        else:
            kept_times.append(at)
    return found


# ---------------------------------------------------------------
# 同じモチーフ（話題の型）を別の組でもう一度やっていないか
# ---------------------------------------------------------------
# 実測 2026-12-12 のデバッグ 2 本は、1 枠の中で「片付け・引き出し・小物」「靴・歩幅」
# 「看板の字体」「スマホの通知・充電」「積読・本」が、組が変わっても同じ形で
# 再登場していた（021806 / 022101）。語の偏り（`topic_concentration`）は「同じ組が
# 同じ語を続ける」ことしか見ないため、組をまたぐ再登場は素通りしていた。
#
# ここは語を「モチーフ」にまとめて数える。判定は**組ごと**に 3 行以上出た
# モチーフが 2 組以上あるか（本番 5 枠では 0 件、デバッグ 2 本では 6 件）。
# 組の分割は `group_blocks()`（`present` が無ければペアの変化で推定）。
MOTIF_BUCKETS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "道具の手入れ",
        (
            "ペンケース",
            "万年筆",
            "手帳",
            "付箋",
            "文房具",
            "筆箱",
            "ボールペン",
            "シャープペン",
            "鉛筆",
        ),
    ),
    ("靴・歩き方", ("靴", "歩幅", "歩き方", "靴擦れ", "ヒール", "スニーカー", "インソール")),
    (
        "片付け・整理",
        (
            "整理",
            "片付",
            "引き出し",
            "小物",
            "収納",
            "一軍",
            "断捨離",
            "仕分け",
        ),
    ),
    ("看板・店の外観", ("看板", "字体", "フォント", "ロゴ", "店構え", "のれん", "暖簾", "外観")),
    ("スマホ・通知", ("スマホ", "スマートフォン", "通知", "充電", "バッテリー", "アプリ", "着信")),
    ("読書・本", ("積読", "短編集", "読書", "本屋", "栞", "文庫", "新刊", "表紙")),
    ("冬・イルミネーション", ("イルミネーション", "電飾", "夕暮れ", "冷え込", "街灯", "冬の寒さ")),
    ("コート・服装", ("コート", "上着", "マフラー", "厚手", "重ね着", "ニット", "手袋")),
    ("写真・アルバム", ("写真", "アルバム", "フィルム", "現像")),
)
MOTIF_MIN_LINES_PER_BLOCK = 3  # 1 つの組でこの行数以上出たら「その組の話題」
MOTIF_MIN_BLOCKS = 2  # この組数以上で繰り返したら「同じ話をやり直している」


def motif_repeat_findings(
    lines: list[dict], limit: int = 4
) -> list[dict[str, object]]:
    """同じモチーフ（話題の型）が別の組でもう一度出ている箇所を返す。

    戻り値は `[{"motif", "lines", "blocks", "first_t"}]`（組数の多い順・`limit` 件
    まで）。`motif` は `MOTIF_BUCKETS` の見出し、`lines` は数えた行数の合計、
    `blocks` は `MOTIF_MIN_LINES_PER_BLOCK` 行以上あった組の数、`first_t` は
    最初に出た組の開始秒。1 つの組が同じ語を繰り返すだけなら
    `topic_concentration()` / `topic_slot_findings()` の担当で、ここでは見ない。
    """
    blocks = group_blocks(lines)
    if len(blocks) < MOTIF_MIN_BLOCKS:
        return []
    found: list[dict[str, object]] = []
    for label, terms in MOTIF_BUCKETS:
        used: list[tuple[int, int]] = []
        for index, block in enumerate(blocks):
            rows = block.get("lines")
            if not isinstance(rows, list):
                continue
            hits = sum(
                1
                for line in rows
                if isinstance(line, dict)
                and any(term in str(line.get("text") or "") for term in terms)
            )
            if hits >= MOTIF_MIN_LINES_PER_BLOCK:
                used.append((index, hits))
        if len(used) < MOTIF_MIN_BLOCKS:
            continue
        first = blocks[used[0][0]]
        found.append(
            {
                "motif": label,
                "lines": sum(hits for _index, hits in used),
                "blocks": len(used),
                "first_t": round(to_sec(first.get("start")), 1),
            }
        )
    found.sort(
        key=lambda item: (
            -int(item["blocks"]),  # type: ignore[arg-type]
            -int(item["lines"]),  # type: ignore[arg-type]
            str(item["motif"]),
        )
    )
    return found[:limit]


# 「同じグループが同じ話題を続けている」という指摘は、語の偏りとして現れる。
# 実測（2026-12-07T14:00 の 640 行）は 15 分窓で「アルバム」6 行・「ページ」5 行が
# 最大だったため、しきい値は 8 行（窓の 5% 前後）に置く。誤検知で枠を落とさないよう
# 警告に留める。
TOPIC_WINDOW_SEC = 900.0  # 15 分ごとに見る
TOPIC_WORD_MIN_LINES = 8  # 1 つの語が同じ窓でこの行数以上に出たら「同じ話題」
TOPIC_SLOT_MIN_LINES = 20  # 枠全体でも見る（この行数以上かつ…）
TOPIC_SLOT_RATIO = 0.06  # …内容語を含む行のこの割合以上なら「同じ話題を引き延ばしている」
_TOPIC_WORD_RE = re.compile(r"[一-龠]{2,}|[ァ-ヶー]{2,}")
# 話題ではないが頻出する語（漢字・カタカナだけを拾うので、ひらがなは元から対象外）
TOPIC_STOP_WORDS: frozenset[str] = frozenset(
    {
        "時間",
        "最近",
        "今日",
        "明日",
        "昨日",
        "自分",
        "本当",
        "一緒",
        "大丈夫",
        "気持",
        "感じ",
        "気分",
        "面白",
        "普通",
        "全部",
        "一番",
        "最後",
        "最初",
    }
)


def topic_words(text: object) -> set[str]:
    """話題を見るときの内容語（2 文字以上の漢字・カタカナ）を返す。"""
    return {
        word for word in _TOPIC_WORD_RE.findall(str(text or "")) if word not in TOPIC_STOP_WORDS
    }


def topic_concentration(
    lines: list[dict],
    window: float = TOPIC_WINDOW_SEC,
    min_lines: int = TOPIC_WORD_MIN_LINES,
) -> list[dict[str, object]]:
    """同じ語が同じ時間窓に何行出たかを数え、しきい値を超えたものだけ返す。

    戻り値は `[{"window": 窓の開始秒, "word": 語, "lines": 行数}]`（行数の多い順）。
    """
    rows = [
        (to_sec(line.get("t")), topic_words(line.get("text")))
        for line in (lines or [])
        if isinstance(line, dict)
    ]
    rows = [(t, words) for t, words in rows if words]
    if not rows:
        return []
    span = max(window, 1.0)
    found: list[dict[str, object]] = []
    start = 0.0
    last = max(t for t, _words in rows)
    while start <= last:
        counts: dict[str, int] = {}
        for t, words in rows:
            if not start <= t < start + span:
                continue
            for word in words:
                counts[word] = counts.get(word, 0) + 1
        for word, count in counts.items():
            if count >= min_lines:
                found.append({"window": start, "word": word, "lines": count})
        start += span
    # 同数のときも並びを固定する（set の走査順に依存させない）
    found.sort(key=lambda item: (-int(item["lines"]), str(item["word"])))  # type: ignore[arg-type]
    return found[:5]


# A→B→A の話題ピンポン（2 行前と同じ話題へ戻り、1 行前とは別の話題）が
# 何行続いたら「交互の混在」とみなすか。3 行は会話の揺り戻しとして自然なので、
# 4 行（A B A B A の 5 行のうち 4 回の戻り）から拾う。
TOPIC_PINGPONG_RUN = 4


def topic_pingpong_findings(
    lines: list[dict],
    run: int = TOPIC_PINGPONG_RUN,
    limit: int = 3,
) -> list[dict[str, object]]:
    """A→B→A の話題ピンポン（2 行前の話題へ戻る並び）を返す。

    戻り値は `[{"t", "lines"}]`（早い順・`limit` 件まで）。`t` は交互の開始秒、
    `lines` は「2 行前と同じ話題・1 行前とは別の話題」が続いた回数。
    本文は返さない（ログに会話を出さない方針）。

    `topic_switch_findings()` は「そういえば」などの**行頭の定型句**しか見ない
    ため、定型句なしで watercolor ↔ cleaning を往復する形は素通りする
    （2026-12-14 の実測 27→72→189 秒）。ここでは内容語（漢字・カタカナ）の
    一致だけを見る。各行に複数の話題語がある場合は「直前とも 2 行前とも一致」に
    なるため、ピンポンとは数えない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if len(rows) < 3:
        return []
    words = [topic_words(row.get("text")) for row in rows]
    need = max(2, int(run))
    found: list[dict[str, object]] = []
    start = 0
    streak = 0
    for index in range(2, len(rows)):
        current, previous, before = words[index], words[index - 1], words[index - 2]
        near = current & previous
        far = current & before
        if current and previous and before and not near and far:
            if streak == 0:
                start = index - 2
            streak += 1
            continue
        if streak >= need:
            found.append(
                {
                    "t": round(to_sec(rows[start].get("t")), 1),
                    "lines": streak,
                }
            )
            if len(found) >= limit:
                return found
        streak = 0
    if streak >= need and len(found) < limit:
        found.append(
            {
                "t": round(to_sec(rows[start].get("t")), 1),
                "lines": streak,
            }
        )
    found.sort(key=lambda item: float(item["t"]))
    return found[:limit]


# 隣り合う行が内容語でつながらない状態が何行続いたら「話題の散らばり」と
# みなすか。実測 2026-12-14 の 7 枠は 9〜27 行（06:30 の電車の遅延とパン屋が
# 1〜2 行おきに入れ替わる箇所が 27 行、04:00 / 05:30 が 21 行）。8 行から
# 警告し、20 行からは `generate.py` の作り直しゲートに回す。
TOPIC_SCATTER_RUN = 8


def topic_scatter_findings(
    lines: list[dict],
    run: int = TOPIC_SCATTER_RUN,
    limit: int = 3,
) -> list[dict[str, object]]:
    """隣の行と内容語が重ならない並び（話題が毎行入れ替わる）を返す。

    `topic_pingpong_findings()` は「2 行前と同じ語へ戻る」形を見るが、実測の
    06:30 は電車の遅延とパン屋を **別の語彙** で交互に話しており、語の一致が
    無いため素通りした（`topic_words()` は「電車」「パン屋」のような語しか
    見ない）。ここでは「両方に内容語があるのに、隣の行と 1 語も共有しない」が
    `run` 行続く区間を拾う。相槌だけの行（内容語なし）は会話のつなぎなので
    連続を切る。

    戻り値は `[{"t", "lines"}]`（早い順・`limit` 件まで）。本文は返さない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    words = [topic_words(row.get("text")) for row in rows]
    need = max(2, int(run))
    found: list[dict[str, object]] = []
    start = 0
    streak = 0
    for index in range(1, len(rows)):
        current, previous = words[index], words[index - 1]
        if current and previous and not (current & previous):
            if streak == 0:
                start = index - 1
            streak += 1
            continue
        if streak >= need:
            found.append(
                {"t": round(to_sec(rows[start].get("t")), 1), "lines": streak}
            )
            if len(found) >= limit:
                return found
        streak = 0
    if streak >= need and len(found) < limit:
        found.append(
            {"t": round(to_sec(rows[start].get("t")), 1), "lines": streak}
        )
    found.sort(key=lambda item: float(item["t"]))
    return found[:limit]


def topic_slot_findings(
    lines: list[dict],
    min_lines: int = TOPIC_SLOT_MIN_LINES,
    ratio: float = TOPIC_SLOT_RATIO,
) -> list[dict[str, object]]:
    """枠全体で同じ語が繰り返されていないか（15 分窓に散らばった同じ話題）。

    窓ごとには濃くないが 1 時間ずっと同じ語が出ている枠（写真の話を延々とする等）を
    拾う。行数と割合の両方を見て、長い枠でだけ発火しないよう `min_lines` を置く。
    """
    rows = [
        topic_words(line.get("text"))
        for line in (lines or [])
        if isinstance(line, dict)
    ]
    rows = [words for words in rows if words]
    if not rows:
        return []
    counts: dict[str, int] = {}
    for words in rows:
        for word in words:
            counts[word] = counts.get(word, 0) + 1
    threshold = max(min_lines, int(len(rows) * ratio))
    found = [
        {"word": word, "lines": count}
        for word, count in counts.items()
        if count >= threshold
    ]
    # 同数のときも並びを固定する（set の走査順に依存させない）
    found.sort(key=lambda item: (-int(item["lines"]), str(item["word"])))  # type: ignore[arg-type]
    return found[:5]


# ---------------------------------------------------------------
# 隙間を埋める環境音（状態を変えない音だけ）
# ---------------------------------------------------------------
# 行が足りない枠は行間が 20〜90 秒まで開き、「放送が止まった」ように聞こえる
# （実測 2026-12-07 の 01:00〜06:00・10:00）。間を詰めきれないぶんは、店内の気配で
# 埋める。ただし**状態を変える音（ドア・ベル・椅子・足音）は使わない**
# （「誰か来た／出た」という情報になるため、入退店と対応させる）。
AMBIENCE_ROLE = "ambience"
# 隙間へ差し込んだショートエピソードの入退店の音（`short_scene_se()`）。
# `role` は生成中の目印で、保存時に落ちる（`save-script.ts` は t/sound/label だけ残す）。
# 枠の途中のドア開閉の警告・退店の整形からは、この目印の付いた音を除く
# （小話の中の出入りは「全員退店」ではない）。
SHORT_SCENE_ROLE = "short_scene"
AMBIENCE_SFX_LABELS: dict[str, str] = {
    "cup_put": "遠くの席で食器が触れる音",
    "page_turn": "遠くの席でページをめくる音",
    "pour_water": "カウンターでお湯を注ぐ音",
    "cloth_rustle": "遠くの席で衣擦れの音",
    # 2026-12 追加（無言の隙間を埋める「店内の気配」に使える音）
    "put_item": "遠くの席で物を置く音",
    "cup_stir": "遠くの席でスプーンを回す音",
    "paper_rustle": "遠くの席で紙を広げる音",
}
AMBIENCE_SFX: tuple[str, ...] = tuple(AMBIENCE_SFX_LABELS)


def is_ambience_se(item: object) -> bool:
    """`role: "ambience"` を付けた「店内の気配」の効果音か。

    これらは台詞に反応させない（遠くの席の物音なので、誰も触れない）。
    `validate_meta.py` は反応・動作の判定から外す。
    """
    return isinstance(item, dict) and str(item.get("role") or "") == AMBIENCE_ROLE


def is_short_scene_se(item: object) -> bool:
    """`role: "short_scene"` を付けた小話の入退店・動作音か。"""
    return isinstance(item, dict) and str(item.get("role") or "") == SHORT_SCENE_ROLE


def door_pair_findings(se: list[dict], window: float = 1.5) -> list[dict]:
    """ドアの開閉が同時に鳴っている箇所を返す（`[{"t", "sounds"}]`）。

    実測 2026-12-07 の 13:00（12:27）と 18:00（01:55）は `door_open` と
    `door_close` が同じ秒に鳴り、誰も反応していなかった。開いてすぐ閉じる音は
    「人が出入りした」情報として矛盾するので、開閉は 1 往復ずつ離して置く。
    """
    doors = sorted(
        (
            to_sec(item.get("t")),
            str(item.get("sound") or ""),
        )
        for item in (se or [])
        if isinstance(item, dict) and str(item.get("sound") or "") in ("door_open", "door_close")
    )
    found: list[dict] = []
    for index, (time_a, sound_a) in enumerate(doors):
        for time_b, sound_b in doors[index + 1:]:
            if time_b - time_a > window:
                break
            if sound_a == sound_b:
                continue
            found.append({"t": round(time_a, 1), "sounds": f"{sound_a}+{sound_b}"})
            break
    return found


# ---------------------------------------------------------------
# 尺を埋めるための繰り返し（同じ一文・別れの挨拶・話題の切り替え）
# ---------------------------------------------------------------
# 2026-12-07 のレポート（22 枠 / 9,518 行）は、時間を埋めるために**同じ一文**を
# 繰り返していた（「お疲れ様でした。」×18、「失礼します。」×16、「いってきます。」×24）。
# 内容語の偏り（topic_concentration）は「同じ話題」しか見ないため、この
# 「挨拶ループ」は拾えない。文そのものの一致と、挨拶の使い回しを別に見る。
REPEATED_LINE_MIN_COUNT = 3  # 同じ一文がこの回数以上で警告
REPEATED_LINE_MIN_CHARS = 4  # これより短い相槌（「うん」「はい」）は繰り返して自然
REPEATED_LINE_SAMPLE_CHARS = 12  # ログに出す抜粋の長さ（全文は出さない）
# 別れの挨拶。1 つの挨拶を何度も言い直すと「締めては戻る」ループに聞こえる。
FAREWELL_GREETINGS: tuple[str, ...] = (
    "お疲れ様",
    "お疲れさま",
    "おやすみなさい",
    "おやすみ",
    "失礼します",
    "またね",
    "また来ます",
    "いってきます",
    "いってらっしゃい",
    "良い夜を",
    "良い一日を",
)
# 同じ挨拶は 1 枠でこの回数まで（3 人で退出すれば 3 回は自然）。
FAREWELL_GREETING_MAX_SAME = 4
# 挨拶の合計（1 時間あたり）。実測の 21:00 は 47 行が挨拶だけで埋まっていた。
FAREWELL_GREETING_MAX_PER_HOUR = 10
# 枠の終わりだけを見る「別れの挨拶のループ」（2026-12-08 の第 5 回試聴）。
# 合計（上の per_hour）は他の話題で薄まるため、締めの窓だけを別に見る。
FAREWELL_LOOP_WINDOW_SEC = 150.0  # 枠の最後の何秒を「締め」とみなすか
FAREWELL_LOOP_MIN_LINES = 3  # 締めの挨拶がこれを下回るなら見ない（3 人で 1 回ずつ）
FAREWELL_LOOP_MAX_SAME = 2  # 同じ一文は締めでこの回数まで（3 回目からは言い直し）
# generate.py の `trim_farewell_loop()` が落とすのは、この窓の中の**同じ一文**の
# 3 回目以降だけ（別の挨拶・別の話題には触らない）。
# 話題の切り替えに使う定型句。多用すると「毎回同じ運び」に聞こえる
# （実測は 22 枠で計 341 回。23:00 が 34 回、00:00 が 29 回）。
TOPIC_SWITCH_TERMS: tuple[str, ...] = (
    "そういえば",
    "そう言えば",
    "話は変わる",
    "話は変わり",
    "ところで",
)
# v4 のプロンプトは「「そういえば」「ところで」で始まる行は枠全体で 3 回まで」。
# 機械側は 60 分枠で 4 行まで（＝3 行の指図に 1 行の余裕）を許し、5 行目から警告する。
# 短い枠はレート換算だと 2 行しか許さなくなるため、**1 枠 3 行は常に許す**
# （`topic_switch_findings()` の `allowed` を参照）。
TOPIC_SWITCH_PER_HOUR_MAX = 4
# 話題の切り替えとみなす入り方（行頭の定型句）。文中の「そういえば」は相槌の
# 一部として使われることが多く（実測 728 行中 573 行が文中）、切り替えの合図には
# ならない。行頭に来たときだけ「新しい話題に入った」と見る。
SWITCH_LEAD_INS: tuple[str, ...] = (
    "あ、",
    "あっ、",
    "うん、",
    "ねえ、",
    "ね、",
    "えっと、",
    "えーと、",
    "はい、",
    "そして、",
    "じゃあ、",
    "あの、",
    "その、",
    "いや、",
)
# 行頭とみなすとき、先に落とす記号。実測（2026-12-11 のデバッグ台本）は
# 「……そういえば、さっき…」のように**間の記号から始まる**形で、記号を落とさないと
# 切り替えとして拾えず（`switch_pause_findings()` も素通り）、逆に
# `topic_switch_findings()` は文中の「そういえば」まで数えていた。
SWITCH_LEAD_STRIP = " 　「『（(【*…‥。、，．,.・!?！？ー〜-—―:;：；"


def switch_term_in_head(text: object) -> str:
    """行頭（呼びかけ・記号を除く）に来た話題の切り替え定型句を返す（無ければ空文字）。"""
    body = str(text or "").lstrip(SWITCH_LEAD_STRIP)
    for lead in SWITCH_LEAD_INS:
        if body.startswith(lead):
            body = body[len(lead) :].lstrip(SWITCH_LEAD_STRIP)
    return next((term for term in TOPIC_SWITCH_TERMS if body.startswith(term)), "")


def starts_with_topic_term(text: object) -> bool:
    """行頭（軽い呼びかけ・記号を除く）が話題の切り替え定型句で始まるか。"""
    return bool(switch_term_in_head(text))


# 店内BGM・選曲は禁止事項（プロンプトの【禁止事項】）。コード側の検査が
# validate_meta.py にしか無く、生成のたびに走る `warn_scenario_quality()` では
# 見ていなかった（2026-12-13T09:30 は 5 行）。用語は `BGM_TERMS`（L584）を共有する。
def bgm_topic_findings(
    lines: list[dict], limit: int = 3
) -> list[dict[str, object]]:
    """店内BGM・選曲を話題にしている行を返す（`[{"t", "term"}]`）。

    `BGM_TERMS` は全角・半角の揺れを `NFKC` で吸収する（「ＢＧＭ」→「BGM」）。
    本文はログに出さない方針のため、時刻と一致した語だけを返す。
    """
    found: list[dict[str, object]] = []
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        text = unicodedata.normalize("NFKC", str(line.get("text") or ""))
        term = next((word for word in BGM_TERMS if word in text), "")
        if not term:
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "term": term})
        if len(found) >= limit:
            break
    return found


# 台詞に混ざった「日本語として読めない文字」を検出する（2026-12-23 の実測）。
# ・「外の街灯に照らされて、舞っている flakes がはっきり見えますもんね」
#   … 英単語がそのまま残った（TTS が読めず、字幕も浮く）
# ・「普段のざわざواした時間帯とは」… アラビア文字が混入（文字化け・誤変換）
# 日本語の台詞に混ざる「小文字を含む 2 文字以上のラテン語」と、日本語で使わない
# 文字種（アラビア文字・キリル文字・ハングル等）を拾う。`LED` / `OK` のような
# 大文字だけの略語は通す（英単語と区別が付かないため）。本文はログに出さず、
# 種類の名前だけを返す。
FOREIGN_SCRIPT_RANGES: tuple[tuple[str, str], ...] = (
    ("アラビア文字", "\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff"),
    ("ヘブライ文字", "\u0590-\u05ff"),
    ("キリル文字", "\u0400-\u04ff"),
    ("ハングル", "\u1100-\u11ff\u3130-\u318f\uac00-\ud7af"),
    ("デーヴァナーガリー文字", "\u0900-\u097f"),
    ("タイ文字", "\u0e00-\u0e7f"),
    ("ギリシャ文字", "\u0370-\u03ff"),
)
FOREIGN_SCRIPT_RES: tuple[tuple[str, re.Pattern], ...] = tuple(
    (name, re.compile(f"[{ranges}]")) for name, ranges in FOREIGN_SCRIPT_RANGES
)
LATIN_WORD_RE = re.compile(r"[A-Za-z]{2,}")


def text_anomaly_terms(text: object) -> list[str]:
    """台詞に混ざった異物（英単語・日本語で使わない文字種）の種類を返す。

    NFKC で全角英字も拾う。戻り値は種類の名前だけで、本文は含めない。
    """
    normalized = unicodedata.normalize("NFKC", str(text or ""))
    found: list[str] = []
    for match in LATIN_WORD_RE.finditer(normalized):
        if any(char.islower() for char in match.group(0)):
            found.append("英単語")
            break
    for name, pattern in FOREIGN_SCRIPT_RES:
        if pattern.search(normalized):
            found.append(name)
    return found


def text_anomaly_findings(lines: list[dict], limit: int = 3) -> list[dict]:
    """台詞に英単語・他言語の文字が混ざっている行を返す（`[{"t", "terms"}]`）。

    本文はログに出さない方針のため、時刻と種類だけを返す。
    """
    found: list[dict] = []
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        terms = text_anomaly_terms(line.get("text"))
        if not terms:
            continue
        found.append({"t": round(to_sec(line.get("t")), 1), "terms": terms})
        if len(found) >= limit:
            break
    return found


# ---------------------------------------------------------------
# 口調（丁寧さ）の検査（2026-12-23 の指摘）
# ---------------------------------------------------------------
# 127 枠のアーカイブ（2026-12-23T17:08 時点）を数えると、全員が丁寧語 46 枠・
# 全員が常体 34 枠・混在 42 枠だった。属性が「落ち着いた」「渋い声の年配」でも
# 常体で話す枠は 43 枠あり、「常体＝崩れ」ではない（プロンプトも関係に合わせて
# 敬語かタメ口かを決めさせている）。ここで拾うのは**枠の中で崩れている**ものだけ:
#   - `drift`      同じ人が前半と後半で丁寧さを変えている（0.5 以上、実測 7 枠）
#   - `rough`      ぶっきらぼうな語尾（「〜じゃん」「〜だぜ」「〜だろ？」「〜しなさい」。
#                  実測 6 行）— 「〜じゃんけん」のような語は拾わない
#   - `attribute`  属性が「丁寧」「上品」と明示しているのに常体で話す（実測 5 人）
# 本文はログに出さず、時刻・話者・語尾だけを返す。
TONE_POLITE_RE = re.compile(
    r"(?:です|ます|ました|ません|ましょう|でしょう|でしょうか|ですか|ますか|ですね|ますね|"
    r"ですよ|ますよ|ございます|いたします|ください|くださる|おります|参ります|いらっしゃいます)"
)
# 「〜じゃん」は「じゃんけん」を拾わない（け が続くときは対象外）。
TONE_ROUGH_RE = re.compile(
    r"(?:じゃねえ|じゃねー|じゃね|だぜ|だぞ|じゃん(?!け)|だろ[？?]|かい[？?]|"
    r"しなさい|するなよ|やめろ|ねえよ|わけねえ|だっての)"
)
TONE_DRIFT_MIN_LINES = 12  # これ未満の話者は比率が暴れるので見ない
TONE_DRIFT_DELTA = 0.5  # 前半と後半の丁寧率の差がこれ以上なら「途中で変わった」
TONE_ATTRIBUTE_MIN_LINES = 6  # 属性の食い違いを見る最低行数
TONE_ATTRIBUTE_MAX_RATIO = 0.2  # これ以下の丁寧率なら属性と食い違う
TONE_POLITE_ATTR_TERMS: tuple[str, ...] = ("丁寧", "上品")


def tone_polite_ratio(texts: list[str] | tuple[str, ...]) -> float:
    """台詞のうち丁寧語（です・ます）を含む行の割合を返す（0.0〜1.0）。"""
    items = [str(text or "") for text in (texts or ())]
    if not items:
        return 0.0
    return sum(1 for text in items if TONE_POLITE_RE.search(text)) / len(items)


def rough_tone_term(text: object) -> str:
    """ぶっきらぼうな語尾を返す（無ければ空文字）。"""
    match = TONE_ROUGH_RE.search(str(text or ""))
    return match.group(0) if match else ""


def tone_speaker_texts(lines: list[dict]) -> dict[str, list[tuple[float, str]]]:
    """話者ごとに `(t, 台詞)` を並べる（並び順は台本のまま）。"""
    per: dict[str, list[tuple[float, str]]] = {}
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        speaker = str(line.get("speaker_id") or "")
        text = str(line.get("text") or "")
        if not speaker or not text.strip():
            continue
        per.setdefault(speaker, []).append((round(to_sec(line.get("t")), 1), text))
    return per


def tone_findings(
    lines: list[dict],
    attributes: dict | None = None,
    limit: int = 3,
) -> list[dict[str, object]]:
    """枠の中で口調（丁寧さ）が崩れている箇所を返す（`[{"t", "kind", ...}]`）。

    常体そのものは拾わない（属性が「落ち着いた」でも常体の枠は 43 枠ある）。
    拾うのは `drift`（同じ人が途中で丁寧さを変える）・`rough`（ぶっきらぼうな
    語尾）・`attribute`（属性が「丁寧」「上品」なのに常体）の 3 つ。
    `attributes` は `speaker_id -> 属性名`（無い台本では speaker_id を属性とみなす）。
    """
    found: list[dict[str, object]] = []
    per = tone_speaker_texts(lines)
    if not per:
        return found
    labels = attributes if isinstance(attributes, dict) else {}

    drifts: list[dict[str, object]] = []
    roughs: list[dict[str, object]] = []
    mismatches: list[dict[str, object]] = []
    for speaker, items in per.items():
        if len(items) >= TONE_DRIFT_MIN_LINES:
            half = len(items) // 2
            before = tone_polite_ratio([text for _t, text in items[:half]])
            after = tone_polite_ratio([text for _t, text in items[half:]])
            if abs(before - after) >= TONE_DRIFT_DELTA:
                drifts.append(
                    {
                        "t": items[half][0],
                        "kind": "drift",
                        "speaker": speaker,
                        "before": round(before, 2),
                        "after": round(after, 2),
                    }
                )
        for t, text in items:
            term = rough_tone_term(text)
            if term:
                roughs.append({"t": t, "kind": "rough", "speaker": speaker, "term": term})
        label = str(labels.get(speaker) or speaker)
        if len(items) >= TONE_ATTRIBUTE_MIN_LINES and any(
            word in label for word in TONE_POLITE_ATTR_TERMS
        ):
            ratio = tone_polite_ratio([text for _t, text in items])
            if ratio <= TONE_ATTRIBUTE_MAX_RATIO:
                mismatches.append(
                    {
                        "t": items[0][0],
                        "kind": "attribute",
                        "speaker": speaker,
                        "ratio": round(ratio, 2),
                    }
                )
    for group in (drifts, roughs, mismatches):
        found.extend(group[:limit])
    found.sort(key=lambda item: to_sec(item.get("t")))
    return found


# sceneNote の人数表現。生成は範囲ごとに分かれるため、`merge_chunks()` が
# sceneNote を最初の範囲からだけ採ると「二人」のまま cast が 3 人になる
# （実測 2026-12-13T09:30）。実際に喋った人数に合わせて語だけ差し替える。
SCENE_COUNT_KANJI: dict[int, str] = {1: "一", 2: "二", 3: "三", 4: "四"}
SCENE_COUNT_EXTRA: dict[int, tuple[str, ...]] = {
    1: ("ひとり",),
    2: ("ふたり",),
}


def scene_note_cast_count(note: object) -> int | None:
    """sceneNote に書かれた人数（「二人」「2 人」など）を返す。曖昧なら None。"""
    text = re.sub(r"\s+", "", unicodedata.normalize("NFKC", str(note or "")))
    if not text:
        return None
    counts = [
        count
        for count in SCENE_COUNT_KANJI
        if f"{SCENE_COUNT_KANJI[count]}人" in text
        or f"{count}人" in text
        or any(word in text for word in SCENE_COUNT_EXTRA.get(count, ()))
    ]
    return counts[0] if len(counts) == 1 else None


def align_scene_note_cast(note: object, count: int) -> str:
    """sceneNote の人数表現を、実際に喋った人数へ合わせる（語だけ差し替える）。

    人数の語が無い・読み取れない（「ふたり」など）・4 人を超えるときは触らない。
    「二人で」→「三人で」、「2 人で」→「3 人で」のように、漢数字／算用数字の
    書き方は元の表現に合わせる。
    """
    text = str(note or "")
    current = scene_note_cast_count(text)
    if current is None or current == count or count not in SCENE_COUNT_KANJI:
        return text
    kanji = SCENE_COUNT_KANJI[count]
    source_kanji = SCENE_COUNT_KANJI[current]
    if re.search(rf"{source_kanji}\s*人", text):
        return re.sub(rf"{source_kanji}\s*人", f"{kanji}人", text, count=1)
    if re.search(rf"{current}\s*人", text):
        return re.sub(rf"{current}\s*人", f"{count}人", text, count=1)
    return text


# sceneNote の舞台を差し替えるときの行き先（README: 舞台はカフェの店内に固定）。
SCENE_NOTE_STAGE_REPLACEMENT = "カフェの席"
# 場所の語に続く助詞（「自宅の」「駅前で」）。語だけ残すと日本語が壊れるので一緒に落とす。
SCENE_NOTE_STAGE_PARTICLES: tuple[str, ...] = ("の", "で", "に", "を", "へ", "から", "まで")
# 落としたあとがこれで始まるなら「で、」を足さない（「早朝のカフェの席。」）。
SCENE_NOTE_STAGE_TAIL = "。．.、，,！!？?」』）)"


def align_scene_note_premises(note: object) -> tuple[str, str]:
    """sceneNote の舞台（自宅・駅前・歩道…）をカフェの席へ直す（直した語を返す）。

    舞台が店の外だと枠が成立しない（`premises_findings()`）が、sceneNote は
    モデルが書いた 1 行で、作り直しは枠まるごとになる。`align_scene_note_cast()`
    と同じく**語だけ差し替える**（実測 2026-12-13 の smoke-36 は
    「年の瀬を控えた朝、自宅の古い家電を買い替えるか迷う二人の会話」で
    `[WARN] premises=1（sceneNote:自宅）`）。

    「自宅の古い家電」→「カフェの席で、古い家電」、「駅前で待ち合わせ」→
    「カフェの席で、待ち合わせ」、「早朝の自宅。」→「早朝のカフェの席。」。
    話題としての言及（「帰り道の記憶」）は `premises_stage_hit()` が拾わない。
    """
    text = str(note or "")
    replaced: list[str] = []
    for _ in range(3):
        term = premises_stage_hit(text)
        if not term:
            break
        start = text.find(term)
        tail = text[start + len(term) :]
        for particle in SCENE_NOTE_STAGE_PARTICLES:
            if tail.startswith(particle):
                tail = tail[len(particle) :]
                break
        if not tail or tail[0] in SCENE_NOTE_STAGE_TAIL:
            text = text[:start] + SCENE_NOTE_STAGE_REPLACEMENT + tail
        else:
            text = text[:start] + SCENE_NOTE_STAGE_REPLACEMENT + "で、" + tail
        replaced.append(term)
    return text, "・".join(replaced)


# 行間（無言）の上限。generate.py の `GAP_SEC_MAX` と同じ 30 秒
# （`lay_out_timeline()` が役割ごとに配る間の上限。実測 10:00 枠は 39 行が約 94 秒
# 間隔で 1 時間の半分以上が無音だった。2026-12-13 にセリフ同士の間隔は 5.5〜8.5 秒
# （平均 7.5 秒・最大 10 秒）になったが、ここは「放送が止まった」水準だけを拾う 30 秒のまま）。
LINE_GAP_WARN_SEC = 30.0
# これ以上の無言は環境音では持たない（ショートエピソードを入れる）。
# 20〜120 秒は generate.py が隙間へ店内の気配（role: ambience）を置いて埋める。
SHORT_EPISODE_GAP_SEC = 120.0
_NORMALIZE_LINE_RE = re.compile(r"[\s…‥。、，．,.・！？!?ー~〜\-—―:;：；「」『』（）()]")


def normalize_line(text: object) -> str:
    """比べるための正規化（記号・空白を落とす）。

    「お疲れ様でした。」と「お疲れ様でした」、末尾の「……」の有無を同じに見る。
    """
    return _NORMALIZE_LINE_RE.sub("", str(text or ""))


SELF_ANSWER_TERMS: tuple[str, ...] = (
    "なら",
    "じゃあ",
    "でも",
    "それは",
    # 「そう」だけだと「そう言ってもらえると…」のような続きの文まで拾うため、
    # 答えとして成立する形に限定する。
    "そうですね",
    "そうだね",
    "そうだな",
    "そうか",
    "そうです",
    "たしかに",
)

# 問いかけの末尾（「？」が無い台本でも拾う）。同じ話者の続きの相槌を
# 誤検知しないよう、**直前の行が疑問文のときだけ**自分で答えたとみなす。
_QUESTION_TAIL_RE = re.compile(
    r"(か|かな|の|だろう|でしょう|ませんか|ますか|ですか|どう|どうする|どうした"
    r"|何|誰|どこ|いつ|なぜ|なんで)[。！？!?」』）)]*$"
)


def looks_like_question(text: object) -> bool:
    """台詞が問いかけで終わっているか（`？` の有無に依存しない）。"""
    value = str(text or "").strip()
    if not value:
        return False
    if "？" in value or "?" in value:
        return True
    return bool(_QUESTION_TAIL_RE.search(value))


def self_answer_findings(
    lines: list[dict], limit: int = 4
) -> list[dict[str, object]]:
    """同じ話者が続けて「自分で問いかけて自分で答える」形を返す。

    実測 2026-12-13 の 13:30 は 00:54 → 00:59 が同じ話者で、2 行目が
    「じゃあ…」と自分の問いに答えていた。会話が成立していないように聞こえる。

    同じ話者の続き（「今日は寒いですね。」→「そうですね。」）は会話として
    自然なので、**直前の行が疑問文のときだけ**返す（`looks_like_question()`）。

    戻り値は `[{"t", "prev_t", "term"}]`（早い順・`limit` 件まで）。本文は返さない。
    """
    found: list[dict[str, object]] = []
    previous: dict | None = None
    for line in sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    ):
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        speaker = str(line.get("speaker_id") or "").strip()
        if previous is not None:
            prev_speaker = str(previous.get("speaker_id") or "").strip()
            prev_text = str(previous.get("text") or "").strip()
            if (
                speaker
                and speaker == prev_speaker
                and prev_text
                and looks_like_question(prev_text)
            ):
                term = next(
                    (word for word in SELF_ANSWER_TERMS if text.startswith(word)), ""
                )
                if term:
                    found.append(
                        {
                            "t": round(to_sec(line.get("t")), 1),
                            "prev_t": round(to_sec(previous.get("t")), 1),
                            "term": term,
                        }
                    )
                    if len(found) >= limit:
                        break
        previous = line
    return found


# ---------------------------------------------------------------
# 家事・買い物・靴の話が脈絡なく差し込まれていないか
# ---------------------------------------------------------------
# 実測 2026-12-15 の 3 枠は、カフェの会話の途中に「大掃除」「洗濯」「買い物」
# 「靴を履き替えるタイミング」が別の会話と交互に混ざり、どちらの話も追えなく
# なっていた（03:30 の 953〜1046 秒、04:00 の 194〜1706 秒、04:30 の 1038〜1289 秒）。
# 枠のお題（`theme` / `brief`）に同じ語があるときは落とさない（`generate.py` 側で
# 判断する）。ここでは語の検出だけを行う。
OFF_TOPIC_ERRAND_TERMS: tuple[str, ...] = (
    "大掃除",
    "掃除",
    "洗濯",
    "窓拭き",
    "断捨離",
    "雑巾",
    "ふきん",
    "買い物",
    "買い出し",
    "ショッピング",
    "靴",
    "履き替え",
    "おろしたて",
    "おろすタイミング",
    "新しい箱",
    "歩幅",
    "地面の硬さ",
    "準備用品",
    "リストアップ",
    "年末の仕事",
    "生活の基本",
    "片付け",
)


def off_topic_errand_term(text: object) -> str:
    """家事・買い物・靴の語があればその語を返す（無ければ空文字）。"""
    value = str(text or "")
    if not value:
        return ""
    for term in OFF_TOPIC_ERRAND_TERMS:
        if term in value:
            return term
    return ""


def off_topic_errand_findings(
    lines: list[dict], limit: int = 10
) -> list[dict[str, object]]:
    """家事・買い物・靴の語を含む行を返す（早い順・`limit` 件まで）。"""
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    found: list[dict[str, object]] = []
    for line in rows:
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        term = off_topic_errand_term(text)
        if not term:
            continue
        found.append(
            {
                "t": round(to_sec(line.get("t")), 1),
                "term": term,
            }
        )
        if len(found) >= limit:
            break
    return found


# 45 秒に広げた（2026-12-15 の 03:30 は 397.4 秒と 419.3 秒＝22 秒差の完全一致が
# 20 秒の窓から外れ、同じ説明を 2 回言っていた）。
NEAR_DUPLICATE_WINDOW_SEC = 45.0  # これ以内にほぼ同じ台詞が出たら「言い直し」
NEAR_DUPLICATE_RATIO = 0.82  # 正規化した文字列の類似度
NEAR_DUPLICATE_MIN_CHARS = 10  # 短い相槌は対象外


def near_duplicate_findings(
    lines: list[dict],
    window_sec: float = NEAR_DUPLICATE_WINDOW_SEC,
    ratio: float = NEAR_DUPLICATE_RATIO,
    min_chars: int = NEAR_DUPLICATE_MIN_CHARS,
    limit: int = 5,
) -> list[dict[str, object]]:
    """短い間に「ほぼ同じ台詞」を言い直していないかを返す。

    `repeated_line_findings()` は正規化後の**完全一致**しか拾えないため、
    「今日は少し冷えますね」→「今日は少し冷えますよね」のような言い換えは
    すり抜ける（実測 2026-12-13 の 13:30 は 00:09 / 00:15 がこの形）。
    2026-12-14: 完全一致も**近い間隔**なら言い直しなので、ここでも拾う
    （`repeated_line_findings()` は枠全体で 3 回以上を見るため、2 回の
    エコーは素通りしていた。実測 740 / 755 秒は 15.75 秒差の同一文）。

    戻り値は `[{"t", "prev_t", "ratio", "sample"}]`（早い順・`limit` 件まで）。
    `sample` は 12 文字まで（ログに全文を出さない方針）。
    """
    rows = sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    span = max(0.0, float(window_sec))
    threshold = min(1.0, max(0.0, float(ratio)))
    min_len = max(1, int(min_chars))
    recent: list[tuple[float, str, str, str]] = []
    found: list[dict[str, object]] = []
    for line in rows:
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        bare = normalize_line(text)
        if len(bare) < min_len:
            continue
        speaker = str(line.get("speaker_id") or "").strip()
        at = to_sec(line.get("t"))
        recent = [item for item in recent if at - item[0] <= span]
        for prev_t, prev_bare, _prev_text, prev_speaker in reversed(recent):
            score = (
                1.0
                if bare == prev_bare
                else SequenceMatcher(None, bare, prev_bare, autojunk=False).ratio()
            )
            if score < threshold:
                continue
            found.append(
                {
                    "t": round(at, 1),
                    "prev_t": round(prev_t, 1),
                    "ratio": round(score, 3),
                    "sample": text[:12],
                    "speaker": speaker,
                    "same_speaker": bool(speaker and speaker == prev_speaker),
                }
            )
            break
        recent.append((at, bare, text, speaker))
        if len(found) >= limit:
            break
    return found


# 同じ役の行の重複（2026-12-15 の指示「同じ役が行を重複させない」）。
# 2 人以上の枠では同じ話者が 2 行以上続けて話さない。1 人枠（独白・電話・
# 店内の気配中心）は同じ話者が続くのが成立条件なので対象外。
# 実測（2026-12-15 の 06:00 / 05:30 / 05:00）は 2 連が 14〜47 回あり、
# そのまま 2 連をブロッカーにするとほぼ全枠が落ちる。generate.py の
# `merge_same_speaker_turns()` が生成直後と追記後に同じ役の連続を 1 行へまとめる
# ので、補修後に残った 2 連以上をブロッカーにする（プロンプトの禁止と揃える）。
SAME_SPEAKER_RUN_MIN_LINES = 2
SAME_SPEAKER_RUN_BLOCK_LINES = 2


def spoken_speakers(lines: list[dict]) -> set[str]:
    """台詞を話している話者 id の集合（`……` だけの行は数えない）。"""
    return {
        str(line.get("speaker_id") or "").strip()
        for line in (lines or [])
        if isinstance(line, dict)
        and str(line.get("text") or "").strip()
        and not is_pause_text(line.get("text"))
        and str(line.get("speaker_id") or "").strip()
    }


def _line_present_key(line: dict) -> tuple[str, ...]:
    """`present` を比較用のタプルにする（無ければ空）。"""
    present = line.get("present")
    if not isinstance(present, list):
        return ()
    return tuple(str(item) for item in present if isinstance(item, str) and item)


# 返事の書き出し（「そうね」「うん」「ありがとう」など）。これで始まる行が
# 同じ話者の直後にある＝相手の台詞を飛ばして自分で返事をした疑いが強い。
# 実測 2026-12-15T17:00 の冒頭は女性が 2 行続き、2 行目が「そうね、…」だった。
REPLY_OPENER_RE = re.compile(
    r"^(?:"
    r"そう(?:ね|だね|だよ|だな|そう|か|かな|なの|なんだ|ならない|言って|言われると|言ってもらえると|[、。])"
    r"|うん|ううん|ええ|はい|いや|あぁ|ああ|あ[、っ]"
    r"|ほんと|本当に(?:ね|そう)|たしかに|なるほど|ありがとう|ごめん"
    r"|でも|じゃあ|それ素敵|それいい|だよね|だね|よね"
    r"|そのまま|その調子|そうやって|そう思って|そう信じて"
    r")"
)
# 相手の前提（提案・質問・不満）が無いと成立しない強い返答。前の行と内容語が
# 1 つも重ならないときに「孤立した返事」とみなす（`orphan_reply_findings()`）。
ORPHAN_REPLY_STRONG_RE = re.compile(
    r"^(?:"
    r"うん[、。]\s*(?:そうする|今度|今回は|じゃあ)"
    r"|ううん"
    r"|そうなんだよね"
    r"|そうなのよ"
    r"|そうそう"
    r"|ほんとそれ"
    r"|あ[、っ]\s*それいい"
    r"|そうならないために"
    r"|そのまま"
    r"|そう思って"
    r"|そう信じて"
    r")"
)


def starts_with_reply_opener(text: object) -> bool:
    """返事の書き出しで始まるか（同じ話者の連続から孤立返答を見分ける）。"""
    return bool(REPLY_OPENER_RE.match(str(text or "").strip()))


def orphan_reply_findings(
    lines: list[dict], limit: int = 10
) -> list[dict[str, object]]:
    """相手の台詞が無いのに返事だけがある行（孤立返答）を返す。

    次の 2 つを拾う（本文は返さない）:
      - 同じ話者の直後なのに「そうね」「うん」「ありがとう」などで始まる行
      - 別の話者でも、前提が要る強い返答（「ううん」「そうなのよ」など）で、
        直前の行と内容語を 1 つも共有しない行

    戻り値は `[{"t", "prev_t", "reason", "term"}]`（早い順・`limit` 件まで）。
    """
    rows = [
        line
        for line in sorted(
            (item for item in (lines or []) if isinstance(item, dict)),
            key=lambda item: to_sec(item.get("t")),
        )
        if str(line.get("text") or "").strip()
        and not is_pause_text(line.get("text"))
    ]
    if len(spoken_speakers(rows)) <= 1:
        return []
    found: list[dict[str, object]] = []
    previous: dict | None = None
    for line in rows:
        text = str(line.get("text") or "").strip()
        speaker = str(line.get("speaker_id") or "").strip()
        opener = REPLY_OPENER_RE.match(text)
        if previous is not None and opener:
            prev_speaker = str(previous.get("speaker_id") or "").strip()
            prev_text = str(previous.get("text") or "").strip()
            same_speaker = bool(speaker and speaker == prev_speaker)
            shared = bool(topic_words(text) & topic_words(prev_text))
            if same_speaker or (
                not shared and ORPHAN_REPLY_STRONG_RE.match(text)
            ):
                found.append(
                    {
                        "t": round(to_sec(line.get("t")), 1),
                        "prev_t": round(to_sec(previous.get("t")), 1),
                        "reason": "same_speaker" if same_speaker else "missing_context",
                        "term": opener.group(0)[:12],
                    }
                )
                if len(found) >= limit:
                    break
        previous = line
    return found


def same_speaker_run_findings(
    lines: list[dict],
    min_lines: int = SAME_SPEAKER_RUN_MIN_LINES,
    limit: int = 10,
) -> list[dict[str, object]]:
    """同じ話者が続けて話している連続を返す（1 人枠・独白は空を返す）。

    「同じ役が行を重複させない」の検査。`……` だけの行は数えない。
    `present` が変わる行（組の入れ替わり）で連続を切る。
    話者が 1 人しか居ない枠は、同じ話者が続くのが成立条件なので対象外。

    戻り値は `[{"t", "last_t", "lines", "speaker"}]`（早い順・`limit` 件まで）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if len(spoken_speakers(rows)) <= 1:
        return []
    threshold = max(2, int(min_lines))
    found: list[dict[str, object]] = []
    run_speaker = ""
    run_start = 0.0
    run_last = 0.0
    run_lines = 0
    run_present: tuple[str, ...] = ()

    def flush() -> None:
        if run_lines >= threshold and run_speaker:
            found.append(
                {
                    "t": round(run_start, 1),
                    "last_t": round(run_last, 1),
                    "lines": run_lines,
                    "speaker": run_speaker,
                }
            )

    for line in rows:
        text = str(line.get("text") or "").strip()
        if not text or is_pause_text(text):
            continue
        speaker = str(line.get("speaker_id") or "").strip()
        if not speaker:
            continue
        present = _line_present_key(line)
        when = to_sec(line.get("t"))
        if present and run_present and present != run_present:
            # 組の入れ替わり。別の組の最初の一言を「同じ役の連続」にしない。
            flush()
            run_lines = 0
            run_speaker = ""
        if run_lines and speaker == run_speaker:
            run_lines += 1
            run_last = when
        else:
            flush()
            run_speaker = speaker
            run_start = when
            run_last = when
            run_lines = 1
        if present:
            run_present = present
        if len(found) >= limit:
            return found[:limit]
    flush()
    return found[:limit]


def same_speaker_near_duplicate_findings(
    lines: list[dict],
    window_sec: float = NEAR_DUPLICATE_WINDOW_SEC,
    ratio: float = NEAR_DUPLICATE_RATIO,
    min_chars: int = NEAR_DUPLICATE_MIN_CHARS,
    limit: int = 5,
) -> list[dict[str, object]]:
    """同じ役が直前とほぼ同じ台詞を言い直している箇所を返す。

    `near_duplicate_findings()` の結果のうち、同じ `speaker_id` のものだけを返す。
    話者が 1 人しか居ない枠（1 人枠・独白）は対象外。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    if len(spoken_speakers(rows)) <= 1:
        return []
    return [
        item
        for item in near_duplicate_findings(
            rows,
            window_sec=window_sec,
            ratio=ratio,
            min_chars=min_chars,
            limit=max(len(rows), 1),
        )
        if item.get("same_speaker")
    ][:limit]


def repeated_line_findings(
    lines: list[dict],
    min_count: int = REPEATED_LINE_MIN_COUNT,
    min_chars: int = REPEATED_LINE_MIN_CHARS,
    limit: int = 5,
) -> list[dict[str, object]]:
    """同じ一文の繰り返し（別れの挨拶ループ）を返す。

    戻り値は `[{"sample", "count", "first_t", "last_t"}]`（多い順）。本文は
    `sample` に 12 文字までだけ入れる（ログに全文を出さない方針に合わせる）。
    """
    rows: dict[str, dict[str, object]] = {}
    ordered = sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    for line in ordered:
        text = str(line.get("text") or "")
        if is_pause_text(text):
            continue
        bare = normalize_line(text)
        if len(bare) < min_chars:
            continue
        t = to_sec(line.get("t"))
        row = rows.get(bare)
        if row is None:
            rows[bare] = {
                "sample": text.strip()[:REPEATED_LINE_SAMPLE_CHARS],
                "count": 1,
                "first_t": t,
                "last_t": t,
            }
            continue
        row["count"] = int(row["count"]) + 1
        row["last_t"] = t
    found = [row for row in rows.values() if int(row["count"]) >= min_count]
    found.sort(key=lambda item: (-int(item["count"]), float(item["first_t"])))
    return found[:limit]


# ---------------------------------------------------------------
# 実在の企業・店・サービス名（WARN・raw の言い換え）
# ---------------------------------------------------------------
# 2026-12-08 の試聴で「クックパッド」、2026-12-23 のアーカイブで「Suica」
# 「無印（良品）」という実名が台詞に出た。実名を出すと、実在企業を会話の題材に
# したことになり、商標・誹謗中傷の面で扱いづらい。
#   - 検出: `brand_name_findings()` が WARN 用に `[{"t", "name"}]` を返す。
#   - 言い換え: `sanitize_brand_text()` が raw の台本を一般名詞へ置き換える
#     （プロンプト側の禁止も併用する。docs/OVERVIEW.md §4.4.2）。
# 値は「言い換え先の一般名詞」。台詞の文法を壊さないよう、そのまま名詞として
# 置ける語にする（例: 「Suicaが」→「交通系ICカードが」）。
REAL_BRAND_REPLACEMENTS: dict[str, str] = {
    # カフェ・飲食チェーン
    "スターバックス": "喫茶店",
    "スタバ": "喫茶店",
    "ドトール": "喫茶店",
    "タリーズ": "喫茶店",
    "コメダ珈琲": "喫茶店",
    "コメダ": "喫茶店",
    "サンマルク": "喫茶店",
    "プロント": "喫茶店",
    "ベローチェ": "喫茶店",
    "ルノアール": "喫茶店",
    "マクドナルド": "ハンバーガー店",
    "マクド": "ハンバーガー店",
    "モスバーガー": "ハンバーガー店",
    "ケンタッキー": "フライドチキンの店",
    "KFC": "フライドチキンの店",
    "吉野家": "牛丼の店",
    "すき家": "牛丼の店",
    "松屋": "牛丼の店",
    "サイゼリヤ": "ファミレス",
    "サイゼ": "ファミレス",
    "ガスト": "ファミレス",
    "デニーズ": "ファミレス",
    "ジョナサン": "ファミレス",
    "びっくりドンキー": "ファミレス",
    "スシロー": "回転寿司",
    "くら寿司": "回転寿司",
    "はま寿司": "回転寿司",
    "餃子の王将": "中華料理店",
    "王将": "中華料理店",
    "日高屋": "中華料理店",
    "サーティワン": "アイスクリーム店",
    "ハーゲンダッツ": "アイスクリーム",
    "ゴディバ": "チョコレート店",
    "カルディ": "輸入食品の店",
    # コンビニ・スーパー・小売
    "セブンイレブン": "コンビニ",
    "セブン-イレブン": "コンビニ",
    "セブン‐イレブン": "コンビニ",
    "ファミリーマート": "コンビニ",
    "ファミマ": "コンビニ",
    "ローソン": "コンビニ",
    "ミニストップ": "コンビニ",
    "デイリーヤマザキ": "コンビニ",
    "セイコーマート": "コンビニ",
    "イオンモール": "ショッピングモール",
    "無印良品": "雑貨店",
    "無印": "雑貨店",
    "ユニクロ": "衣料品店",
    "GU": "衣料品店",
    "ニトリ": "家具店",
    "IKEA": "家具店",
    "イケア": "家具店",
    "ドン・キホーテ": "ディスカウント店",
    "ドンキ": "ディスカウント店",
    "ヨドバシカメラ": "家電量販店",
    "ヨドバシ": "家電量販店",
    "ビックカメラ": "家電量販店",
    "ダイソー": "百円均一の店",
    "セリア": "百円均一の店",
    "キャンドゥ": "百円均一の店",
    "コストコ": "会員制の倉庫店",
    "業務スーパー": "スーパー",
    "成城石井": "スーパー",
    "紀伊國屋書店": "書店",
    "紀伊國屋": "書店",
    "ジュンク堂書店": "書店",
    "ジュンク堂": "書店",
    "蔦屋書店": "書店",
    "蔦屋": "書店",
    "TSUTAYA": "書店",
    # 通販・フリマ・口コミ・予約
    "Amazonプライム": "動画配信",
    "アマゾンプライム": "動画配信",
    "Amazon": "通販",
    "アマゾン": "通販",
    "楽天市場": "通販",
    "楽天トラベル": "旅行予約サイト",
    "楽天": "通販",
    "メルカリ": "フリマアプリ",
    "ラクマ": "フリマアプリ",
    "ヤフオク": "ネットオークション",
    "Yahoo": "検索サイト",
    "ヤフー": "検索サイト",
    "クックパッド": "レシピアプリ",
    "食べログ": "お店の口コミサイト",
    "ホットペッパー": "お店の予約サイト",
    "ぐるなび": "お店の予約サイト",
    "出前館": "宅配",
    "Uber Eats": "宅配",
    "Uber": "配車アプリ",
    "ウーバー": "配車アプリ",
    # SNS・メッセージ・動画・音楽
    "YouTube": "動画サイト",
    "ユーチューブ": "動画サイト",
    "ニコニコ動画": "動画サイト",
    "ニコ動": "動画サイト",
    "Instagram": "写真の投稿アプリ",
    "インスタグラム": "写真の投稿アプリ",
    "インスタ": "写真の投稿アプリ",
    "Twitter": "短文の投稿サイト",
    "ツイッター": "短文の投稿サイト",
    "TikTok": "短い動画のアプリ",
    "ティックトック": "短い動画のアプリ",
    "Facebook": "交流サイト",
    "フェイスブック": "交流サイト",
    "LINE": "メッセージアプリ",
    "Netflix": "動画配信",
    "ネットフリックス": "動画配信",
    "Hulu": "動画配信",
    "Disney+": "動画配信",
    "ディズニープラス": "動画配信",
    "U-NEXT": "動画配信",
    "Abema": "動画配信",
    "アベマ": "動画配信",
    "TVer": "動画配信",
    "Spotify": "音楽配信",
    "スポティファイ": "音楽配信",
    "Apple Music": "音楽配信",
    "radiko": "ラジオ配信",
    "ラジコ": "ラジオ配信",
    # 検索・地図
    "Googleマップ": "地図アプリ",
    "Google": "検索サイト",
    "グーグルマップ": "地図アプリ",
    "グーグル": "検索サイト",
    # 決済・交通系IC・携帯・銀行・交通
    "PayPay": "スマホの決済",
    "ペイペイ": "スマホの決済",
    "d払い": "スマホの決済",
    "楽天ペイ": "スマホの決済",
    "メルペイ": "スマホの決済",
    "au PAY": "スマホの決済",
    "Suica": "交通系ICカード",
    "PASMO": "交通系ICカード",
    "ICOCA": "交通系ICカード",
    "TOICA": "交通系ICカード",
    "SUGOCA": "交通系ICカード",
    "Kitaca": "交通系ICカード",
    "manaca": "交通系ICカード",
    "nimoca": "交通系ICカード",
    "はやかけん": "交通系ICカード",
    "WAON": "電子マネー",
    "nanaco": "電子マネー",
    "楽天Edy": "電子マネー",
    "Edy": "電子マネー",
    "docomo": "携帯会社",
    "ドコモ": "携帯会社",
    "ソフトバンク": "携帯会社",
    "楽天モバイル": "携帯会社",
    "三菱UFJ銀行": "銀行",
    "三菱UFJ": "銀行",
    "三井住友銀行": "銀行",
    "みずほ銀行": "銀行",
    "ゆうちょ銀行": "郵便局",
    "ゆうちょ": "郵便局",
    "楽天銀行": "銀行",
    "セブン銀行": "銀行",
    "イオン銀行": "銀行",
    "JR": "鉄道",
    "ANA": "航空会社",
    "JAL": "航空会社",
    # テーマパーク
    "ディズニーランド": "テーマパーク",
    "ディズニーシー": "テーマパーク",
    "ディズニーリゾート": "テーマパーク",
    "ディズニー": "テーマパーク",
    "USJ": "テーマパーク",
    "ユニバーサル・スタジオ・ジャパン": "テーマパーク",
    "ユニバーサルスタジオジャパン": "テーマパーク",
}


REAL_BRAND_NAMES: tuple[str, ...] = tuple(REAL_BRAND_REPLACEMENTS)

# 実名の一部が普通の日本語の一部になっている語。この中に埋もれた一致は拾わない
# （「インスタント」の中の「インスタ」、「楽天的」の中の「楽天」）。
BRAND_FALSE_FRIENDS: dict[str, tuple[str, ...]] = {
    "楽天": ("楽天的", "楽天家", "楽天主義", "楽天観"),
    "インスタ": ("インスタント",),
    "ガスト": ("ガストロ", "ガストリン"),
    "松屋": ("松屋町", "松屋さん", "松屋くん", "松屋氏"),
    "王将": ("王将戦",),
    "アマゾン": ("アマゾン川",),
}


def _brand_name_pattern(name: str) -> re.Pattern[str]:
    """実名を探す正規表現。英字を含む名前は前後が英字でないときだけ一致させる。"""
    escaped = re.escape(name)
    if re.search(r"[A-Za-z]", name):
        return re.compile(rf"(?<![A-Za-z]){escaped}(?![A-Za-z])")
    return re.compile(escaped)


# 長い名前を先に照合する（「Amazonプライム」→「Amazon」の二重取りを避ける）。
_BRAND_NAME_ORDER: tuple[str, ...] = tuple(
    sorted(REAL_BRAND_REPLACEMENTS, key=len, reverse=True)
)
_BRAND_NAME_PATTERNS: dict[str, re.Pattern[str]] = {
    name: _brand_name_pattern(name) for name in REAL_BRAND_NAMES
}


def brand_name_spans(text: str, name: str) -> list[tuple[int, int]]:
    """台詞の中の実名の位置（`[(start, end)]`）を返す。

    英字を含む名前は前後が英字でないときだけ一致させる（`LINE` ⊂ `ONLINE` を
    拾わない）。`BRAND_FALSE_FRIENDS` の一般語に埋もれた一致も外す。
    """
    if not text or name not in _BRAND_NAME_PATTERNS:
        return []
    spans = [
        (match.start(), match.end())
        for match in _BRAND_NAME_PATTERNS[name].finditer(text)
    ]
    friends = [
        (match.start(), match.end())
        for word in BRAND_FALSE_FRIENDS.get(name, ())
        for match in re.finditer(re.escape(word), text)
    ]
    if not friends:
        return spans
    return [
        (start, end)
        for start, end in spans
        if not any(f_start <= start and end <= f_end for f_start, f_end in friends)
    ]


def brand_name_findings(
    lines: list[dict], limit: int = 8
) -> list[dict[str, object]]:
    """実在の企業・サービス名が台詞に出ていないかを返す（WARN 用）。

    戻り値は `[{"t", "name"}]`（早い順・`limit` 件）。台詞本文は返さない
    （ログに会話を出さない方針）。英字の名前は**大文字小文字を区別**して探し、
    `line` / `amazon` のような普通の英単語を巻き込まない。英字を含む名前は
    語の境界だけを見る（`ONLINE` の中の `LINE` を拾わない）。長い名前を先に
    見て、`Amazonプライム` の中の `Amazon` を二重に数えない。
    """
    found: list[dict[str, object]] = []
    seen: set[str] = set()
    ordered = sorted(
        (item for item in (lines or []) if isinstance(item, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    for line in ordered:
        text = str(line.get("text") or "")
        if not text:
            continue
        covered: list[tuple[int, int]] = []
        for name in _BRAND_NAME_ORDER:
            if name in seen:
                continue
            spans = [
                span
                for span in brand_name_spans(text, name)
                if not any(
                    c_start <= span[0] and span[1] <= c_end
                    for c_start, c_end in covered
                )
            ]
            if not spans:
                continue
            seen.add(name)
            covered.extend(spans)
            found.append({"t": round(to_sec(line.get("t")), 1), "name": name})
            if len(found) >= limit:
                return found
    return found


def sanitize_brand_text(text: str) -> tuple[str, list[str]]:
    """台詞の実在ブランド名を一般名詞へ置き換える（raw の掃除）。

    戻り値は (置き換え後の本文, 置き換えた実名の一覧)。長い名前から先に置き換える
    （`Amazonプライム` を `動画配信` にしたあと、`Amazon` を `通販` にしない）。
    本文はログに出さず、呼び出し側が実名だけを記録する。
    """
    if not text:
        return text, []
    result = text
    replaced: list[str] = []
    for name in _BRAND_NAME_ORDER:
        spans = brand_name_spans(result, name)
        if not spans:
            continue
        replacement = REAL_BRAND_REPLACEMENTS[name]
        for start, end in reversed(spans):
            result = result[:start] + replacement + result[end:]
        replaced.append(name)
    return result, replaced


def farewell_greeting_findings(
    lines: list[dict],
    duration: float,
    max_same: int = FAREWELL_GREETING_MAX_SAME,
    per_hour: int = FAREWELL_GREETING_MAX_PER_HOUR,
    limit: int = 5,
) -> list[dict[str, object]]:
    """別れの挨拶の使い回し。上限を超えた枠だけ返す（`[{"term", "lines"}]`）。

    合計（1 時間あたりに換算）が `per_hour` を超えるか、同じ挨拶が `max_same`
    回を超えたときに返す（空なら問題なし）。3 人で退出して 3 回ずつ言うのは
    自然なので、同じ挨拶の上限は 4 回に置く（「×18」のようなループだけを拾う）。
    """
    texts = [
        str(line.get("text") or "")
        for line in (lines or [])
        if isinstance(line, dict) and not is_pause_text(line.get("text"))
    ]
    if not texts:
        return []
    counts: dict[str, int] = {}
    total = 0
    for text in texts:
        # 入れ子の挨拶（「おやすみなさい」⊃「おやすみ」）は長い方だけを数える。
        # 2026-12-11: 締めの一言（`FAREWELL_CLOSING_TERMS`）も同じ表で数えるように
        # した（「さようなら」「お気をつけて」が語彙に無く、締めの挨拶が素通りしていた）。
        term = farewell_term(text)
        if not term:
            continue
        total += 1
        counts[term] = counts.get(term, 0) + 1
    if not counts:
        return []
    hours = max(1.0 / 6.0, to_sec(duration) / 3600.0)
    if total <= per_hour * hours and all(count <= max_same for count in counts.values()):
        return []
    # `total` / `limit` を付けるのは、失敗理由の文面で「同じ語を N 回」と
    # 「短い台本で合計 N 回（上限 M 回）」を書き分けるため（2026-12-16:
    # 8 分の台本で別々の挨拶が 2 回でも「「お気をつけて」を 1 回使っている」と
    # 出て、何が上限超えなのか読めなかった）。既存の呼び出しは term/lines だけ見る。
    allowed = per_hour * hours
    found = [
        {"term": term, "lines": count, "total": total, "limit": allowed}
        for term, count in counts.items()
    ]
    found.sort(key=lambda item: (-int(item["lines"]), str(item["term"])))
    return found[:limit]


def farewell_loop_findings(
    lines: list[dict],
    duration: float,
    window_sec: float = FAREWELL_LOOP_WINDOW_SEC,
    min_lines: int = FAREWELL_LOOP_MIN_LINES,
    limit: int = 3,
) -> list[dict[str, object]]:
    """枠の終わりの「別れの挨拶のループ」を返す。

    実測（2026-12-08 の第 5 回試聴）は終盤で同じ別れの挨拶が巡り、
    「締めの挨拶で尺を増やしている」ように聞こえた。`farewell_greeting_findings()`
    は枠全体の合計（1 時間あたり）を見るため、**終盤だけのループ**は
    （他の話題で薄まって）通り抜ける。ここでは最後の `window_sec` 秒だけを見る。

    戻り値は `[{"t", "lines", "same"}]`（早い順・`limit` 件）。`lines` は窓に入った
    挨拶の行数、`same` はそのうち**同じ一文**の最大回数。本文は返さない
    （ログに会話を出さない方針）。3 人が 1 回ずつ言うのは自然なので、
    ①同じ一文が `FAREWELL_LOOP_MAX_SAME` を超える、②窓の中で挨拶だけが
    `min_lines * 2` 行以上続く、のどちらかで返す。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if not rows:
        return []
    span = max(1.0, to_sec(duration) or 3600.0)
    start = span - max(0.0, to_sec(window_sec))
    greetings: list[tuple[float, str]] = []
    for line in rows:
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        t = to_sec(line.get("t"))
        if t < start:
            continue
        # 入れ子の挨拶（「おやすみなさい」⊃「おやすみ」）は長い方だけを数える。
        # 2026-12-11: `trim_farewell_loop()` が落とす語彙と揃える（締めの窓だけを
        # 見る検査なので、締め専用の `farewell_tail_term()` の語彙を使う）。
        if not farewell_tail_term(text):
            continue
        greetings.append((t, normalize_line(text)))
    if len(greetings) < min_lines:
        return []
    counts: dict[str, int] = {}
    for _t, bare in greetings:
        counts[bare] = counts.get(bare, 0) + 1
    same = max(counts.values())
    if same <= FAREWELL_LOOP_MAX_SAME and len(greetings) < min_lines * 2:
        return []
    return [
        {
            "t": round(greetings[0][0], 1),
            "lines": len(greetings),
            "same": same,
        }
    ][:limit]


# ---------------------------------------------------------------
# 締めが「別れの挨拶の寄せ集め」になっていないか
# ---------------------------------------------------------------
# 実測（2026-12-11 のデバッグ 4 人枠）は最後の 150 秒に別れの挨拶が **15 行 /
# 11 種類**並び、1 人 1 回の「またね」ではなく「締めの挨拶で尺を埋める」形になって
# いた。`farewell_loop_findings()` は**同じ一文**の繰り返ししか拾えないため、
# 「失礼します → 良い年の瀬を → さようなら → お気をつけて → では」のように
# **毎回違う挨拶**を並べる型はすり抜ける（実測でも 4 行/3 種類＝しきい値未満で
# 警告ゼロだった）。ここでは窓の中の**行数と種類**だけを見る。
FAREWELL_CLUSTER_WINDOW_SEC = 210.0  # 別れの挨拶を数える窓（30 分枠なら最後の 3 分半）
FAREWELL_CLUSTER_NOTICE_LINES = 6  # これ以上で「締めが長い」と知らせる
FAREWELL_CLUSTER_NOTICE_TERMS = 4  # 種類もこれ以上（1 人 1 回ずつでは届かない量）
FAREWELL_CLUSTER_WARN_LINES = 7  # ここからは作り直しの対象（level="warn"）
FAREWELL_CLUSTER_WARN_TERMS = 5
# 中盤の偽の別れは、締めより少ない行数でも十分に不自然（退店していないのに
# 「ではこれで」「お会いしましょう」を並べる）。窓の中の 4 行/3 種類から拾う。
FAREWELL_CLUSTER_MID_MIN_LINES = 4
FAREWELL_CLUSTER_MID_MIN_TERMS = 3


def farewell_cluster_findings(
    lines: list[dict],
    window_sec: float = FAREWELL_CLUSTER_WINDOW_SEC,
    limit: int = 3,
    duration: float | None = None,
) -> list[dict[str, object]]:
    """別れの挨拶が短い間に何行も並ぶ箇所を返す（`[{"t","end_t","lines","terms","same","level","scope"}]`）。

    `lines` は窓に入った挨拶の行数、`terms` は**異なる挨拶の種類**、`same` は同じ一文の
    最大回数。`level` は `"notice"`（締めが長い）か `"warn"`（作り直す価値がある）。
    本文は返さない（ログに会話を出さない方針）。

    2 人が「また来ます → お気をつけて → さようなら」と言う 3 行は自然なので、
    `notice` は 6 行/4 種類から、`warn` は 7 行/5 種類から（「ごちそうさま」は
    食事の終わりの言葉なので数えない）。
    `duration` を渡したときは、`scope="mid"`（枠の途中の偽の退店）は長さに関わらず
    `warn` にする（退店していないのに 6 行の別れを並べた時点で作り直す価値がある）。

    `scope` は塊の位置。`duration` を渡すと、枠の最後の 1 窓を `"tail"`（本当の締め）、
    それより前を `"mid"`（枠の途中の偽の退店）として返す。`duration` を渡さない
    呼び出し（旧来の「締めの検査」）は `"tail"` のままにして、メッセージを変えない。
    2026-12-13 の 12 枠では、21:30 / 22:00 / 22:30 / 01:00 / 01:30 が**中盤**で
    8〜17 行の別れ挨拶ラリーを作り、そのあと通常会話へ戻っていた（`scope="mid"`）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    hits: list[tuple[float, str, str]] = []
    for line in rows:
        # 締めの窓の検査なので、締め専用の語彙（`farewell_tail_term()`）で数える
        term = farewell_tail_term(line.get("text"))
        if not term:
            continue
        hits.append((to_sec(line.get("t")), term, normalize_line(line.get("text"))))
    if not hits:
        return []
    span = to_sec(duration) if duration else 0.0
    found: list[dict[str, object]] = []
    index = 0
    while index < len(hits):
        start = hits[index][0]
        block = [item for item in hits[index:] if item[0] - start <= window_sec]
        terms = {item[1] for item in block}
        # 枠の最後の 1 窓だけを「本当の締め」とみなす。duration を渡さない旧来の
        # 呼び出しは、これまでどおり締めの検査として扱う（メッセージを変えない）。
        scope = "tail"
        if span > 0 and start < span - max(0.0, to_sec(window_sec)):
            scope = "mid"
        need_lines = (
            FAREWELL_CLUSTER_MID_MIN_LINES if scope == "mid" else FAREWELL_CLUSTER_NOTICE_LINES
        )
        need_terms = (
            FAREWELL_CLUSTER_MID_MIN_TERMS if scope == "mid" else FAREWELL_CLUSTER_NOTICE_TERMS
        )
        if len(block) < need_lines or len(terms) < need_terms:
            index += 1
            continue
        counts: dict[str, int] = {}
        for item in block:
            counts[item[2]] = counts.get(item[2], 0) + 1
        level = (
            "warn"
            if len(block) >= FAREWELL_CLUSTER_WARN_LINES
            and len(terms) >= FAREWELL_CLUSTER_WARN_TERMS
            else "notice"
        )
        # 2026-12-13: 中盤の別れの塊は、長さに関わらず `warn`（作り直す価値がある）。
        # 退店していないのに別れの挨拶を 4 行並べた時点で「偽の退店」で、締めの
        # `notice`（長いだけ）とは意味が違う。`script_quality_blockers()` は
        # ドア音の近く（本物の入れ替わり）を除いてから使う。
        if scope == "mid":
            level = "warn"
        found.append(
            {
                "t": round(start, 1),
                "end_t": round(block[-1][0], 1),
                "lines": len(block),
                "terms": len(terms),
                "same": max(counts.values()),
                "level": level,
                "scope": scope,
            }
        )
        # 同じ塊を重ねて数えない（窓の外へ出た行から次を探す）
        index += len(block)
    found.sort(key=lambda item: (-int(item["lines"]), float(item["t"])))
    return found[:limit]


# ---------------------------------------------------------------
# 退店が「閉まる音」で終わっていない
# ---------------------------------------------------------------
# 実測（2026-12-11 のデバッグ 3 本）は、最後のドア音が `door_bell`（入店）のままで
# `door_close` が一度も鳴らない枠が 2 本あった。別れの挨拶のあとにベルだけ鳴って
# 終わると「ドアが閉まっていない」ように聞こえ、締めの実感も残らない。
EXIT_DOOR_CLOSE_SFX = "door_close"
EXIT_DOOR_BELL_SFX = "door_bell"
# `EXIT_SEQUENCE_SFX` は `SFX_FIT_RULES` から参照するため、上部で定義している。
EXIT_DOOR_FAMILY: tuple[str, ...] = (
    "door_bell",
    "door_open",
    "door_close",
    EXIT_SEQUENCE_SFX,
)
EXIT_DOOR_TAIL_SEC = 180.0  # 締めとみなす最後の何秒に別れの挨拶があるか


def is_exit_door_close(sound: object) -> bool:
    """「退店のドアが閉まる音」か（`door_close` と退店シーケンスの 2 つ）。"""
    return str(sound or "") in (EXIT_DOOR_CLOSE_SFX, EXIT_SEQUENCE_SFX)


def exit_door_findings(
    lines: list[dict],
    se: list[dict],
    duration: float,
    limit: int = 2,
) -> list[dict[str, object]]:
    """締めの退店が `door_close` で終わっているかを返す（足りなければ「締めが無い」）。

    戻り値は `[{"t", "sound", "farewell_t"}]`。`t` / `sound` は最後のドア系の音
    （`EXIT_DOOR_FAMILY`、ドアが 1 つも無ければ `sound` は空文字）、`farewell_t` は
    締めの手がかりにした時刻（別れの挨拶が無ければ最後の台詞）。

    2026-12-13 の 5 枠（07:00 / 07:30 / 08:00 / 09:30）は、別れの挨拶もドアの音も
    無いまま終わり、`ensure_exit_door_close()` が動かず、`fill_ambience_gaps()` が
    18 秒間隔の気配（29:11 / 29:29 / 29:47）で枠末を埋めていた。ここでは
    **終盤（`EXIT_DOOR_TAIL_SEC`）に台詞があれば、挨拶やドアが無くても「締めが無い」**
    として返す。終盤に台詞が無い枠（早めに会話が終わって余韻を残す）は対象外。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    spoken = [
        to_sec(line.get("t"))
        for line in rows
        if not is_pause_text(line.get("text"))
    ]
    if not spoken:
        return []
    span = max(1.0, to_sec(duration) or 3600.0)
    start = span - max(0.0, EXIT_DOOR_TAIL_SEC)
    last_t = max(spoken)
    if last_t < start:
        return []
    farewell_times = sorted(
        to_sec(line.get("t"))
        for line in rows
        if to_sec(line.get("t")) >= start and farewell_tail_term(line.get("text"))
    )
    anchor = farewell_times[0] if farewell_times else last_t
    doors = sorted(
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
        and str(item.get("sound") or "") in EXIT_DOOR_FAMILY
        and not is_short_scene_se(item)
    )
    # 終盤のドアだけを見る（枠の途中の入退店は締めの手がかりにならない）
    tail_doors = [(at, sound) for at, sound in doors if at >= start]
    # 締めの手がかり（別れの挨拶、無ければ最後の台詞）の直前以降に閉まる音があるなら成立
    if any(
        is_exit_door_close(sound) and at >= anchor - EXIT_FAREWELL_WINDOW_SEC
        for at, sound in tail_doors
    ):
        return []
    if tail_doors:
        at, sound = tail_doors[-1]
    else:
        at, sound = last_t, ""
    return [
        {
            "t": round(at, 1),
            "sound": sound,
            "farewell_t": round(anchor, 1),
        }
    ][:limit]


EXIT_DEPARTURE_WINDOW_SEC = 10.0  # 閉まる音の直前どこまで椅子・足音を探すか


def exit_departure_findings(
    lines: list[dict],
    se: list[dict],
    duration: float,
    window_sec: float = EXIT_DEPARTURE_WINDOW_SEC,
    limit: int = 2,
) -> list[dict[str, object]]:
    """最後の `door_close` の直前に、椅子・足音の合図が無い箇所を返す。

    `exit_door_findings()` は「閉まる音があるか」しか見ないため、最後の台詞の
    50 秒後にいきなり `door_close` が鳴る枠（実測 2026-12-13 の 13:30 は
    29:07 に `door_close` だけ）でも通ってしまう。退店は
    「最後の一言 → `chair_pull` → `footsteps` → `door_open` → `door_close`」なので、
    **最後の閉まる音を基準**に直前 `window_sec` 秒の合図を確認する。

    戻り値は `[{"door_t", "last_line_t", "missing", "farewell_t", "gap"}]`
    （`missing` は `chair_pull` / `footsteps` のうち無いもの）。本文は返さない。
    閉まる音が終盤に無い枠は `exit_door_findings()` の担当なので返さない。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    spoken = [
        to_sec(line.get("t"))
        for line in rows
        if not is_pause_text(line.get("text"))
    ]
    if not spoken:
        return []
    span = max(1.0, to_sec(duration) or 3600.0)
    start = span - max(0.0, EXIT_DOOR_TAIL_SEC)
    last_line = max(spoken)
    if last_line < start:
        return []
    doors = sorted(
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
        and str(item.get("sound") or "") in EXIT_DOOR_FAMILY
        and not is_short_scene_se(item)
    )
    if any(sound == EXIT_SEQUENCE_SFX and at >= start for at, sound in doors):
        # 退店シーケンス（`exit_sequence`）は椅子・足音・ドアを 1 本に収録しているので、
        # 直前の個別の椅子・足音は要求しない。
        return []
    closes = [at for at, sound in doors if is_exit_door_close(sound)]
    if not closes:
        return []
    door_t = max(closes)
    # 閉めたあとにベル（入店）が続く枠は、別の組の入れ替わりなので退店ではない。
    if any(sound == EXIT_DOOR_BELL_SFX and at > door_t + 0.05 for at, sound in doors):
        return []
    # 閉まる音より後ろに台詞が残る枠は `exit_tail_trailing_findings()` の担当。
    if door_t < last_line - 0.05:
        return []
    window = max(0.0, float(window_sec))
    window_start = door_t - window
    before = [
        (at, sound)
        for at, sound in sorted(
            (
                (to_sec(item.get("t")), str(item.get("sound") or ""))
                for item in (se or [])
                if isinstance(item, dict)
            ),
            key=lambda pair: pair[0],
        )
        if window_start <= at < door_t - 0.05
    ]
    missing = [
        name
        for name in ("chair_pull", "footsteps")
        if not any(sound == name for _at, sound in before)
    ]
    if not missing:
        return []
    farewells = sorted(
        to_sec(line.get("t"))
        for line in rows
        if farewell_tail_term(line.get("text"))
        and to_sec(line.get("t")) >= door_t - EXIT_FAREWELL_WINDOW_SEC
    )
    return [
        {
            "door_t": round(door_t, 1),
            "last_line_t": round(last_line, 1),
            "missing": missing,
            "farewell_t": round(farewells[0], 1) if farewells else 0.0,
            "gap": round(door_t - last_line, 1),
        }
    ][:limit]


def exit_tail_trailing_findings(
    lines: list[dict],
    se: list[dict],
    duration: float,
    limit: int = 2,
) -> list[dict[str, object]]:
    """終盤で閉めたドアより**後ろ**に残った台詞・効果音を返す。

    `exit_door_findings()` は「別れの挨拶のあとに閉まる音があるか」しか見ないため、
    閉めた直後に台詞が続く枠（実測 2026-12-11: `door_close` 1743.8 秒 →
    「ありがとうございました。」1744.1 秒 → 環境音 1750.9 / 1768.9 / 1786.9）は
    そのまま通ってしまう。ここでは終盤（`EXIT_DOOR_TAIL_SEC`）の**最後の閉まる音**
    を境に、後ろに残った台詞と効果音の件数を返す（`generate.py` の
    `trim_after_exit_door()` が直す対象。閉まる音が終盤に無い枠（ベルだけ）は
    別の検査（`exit_door_findings()`）の担当なので返さない。

    閉めたあとに `door_bell`（入店）が続く枠は**別の組の入れ替わり**なので返さない
    （後ろの台詞は新しい客のもの。`trim_after_exit_door()` も同じ条件で触らない）。

    戻り値は `[{"door_t", "lines", "se", "first_t"}]`（本文は返さない）。
    """
    rows = [line for line in (lines or []) if isinstance(line, dict)]
    span = max(1.0, to_sec(duration) or 3600.0)
    start = span - max(0.0, EXIT_DOOR_TAIL_SEC)
    doors = [
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
        and str(item.get("sound") or "") in EXIT_DOOR_FAMILY
        and not is_short_scene_se(item)
        and to_sec(item.get("t")) >= start
    ]
    closes = [at for at, sound in doors if is_exit_door_close(sound)]
    if not closes:
        return []
    closing = max(closes)
    if any(sound == EXIT_DOOR_BELL_SFX and at > closing + 0.05 for at, sound in doors):
        return []
    trailing = [
        to_sec(line.get("t")) for line in rows if to_sec(line.get("t")) >= closing - 0.05
    ]
    after = [
        to_sec(item.get("t"))
        for item in (se or [])
        if isinstance(item, dict) and to_sec(item.get("t")) > closing + 0.05
    ]
    if not trailing and not after:
        return []
    return [
        {
            "door_t": round(closing, 1),
            "lines": len(trailing),
            "se": len(after),
            "first_t": round(min(trailing + after), 1),
        }
    ][:limit]


# ---------------------------------------------------------------
# 最後の台詞が枠の終わりに重なっていないか
# ---------------------------------------------------------------
# 以前は「最後の台詞は尺の 97% 以内」を規則にしていた（30 分枠で末尾 54 秒、
# 1 時間枠で 54 秒の頭打ち）。だが実測では最後の台詞は尺の終わり 25〜40 秒手前で
# 終わり、プレイヤーは退店音を流さないので、聞き手には末尾が 30 秒の無音に聞えて
# いた（2026-12-22 の指摘）。いまの完全キュー型（`prompt_raw.txt`）は最後の台詞の
# あとに短い余韻（`generate.RAW_END_TAIL_SEC` = 1.5 秒）だけ残して枠を閉じ、枠の
# 境目は次の枠の頭の場面転換（ドア開け → ベル → ドア閉め）で示す。
# ここでは規則も実装（`lay_out_timeline()`）に合わせ、「最後の台詞の**始まり**が
# 枠の終わりの `LAST_LINE_MIN_TAIL_SEC` 以内」＝台詞が枠の終わりに重なるときだけ
# 返す（台詞の長さのぶんは手前にあるので、実際の終わりはさらに前になる）。
LAST_LINE_MIN_TAIL_SEC = 1.0
LAST_LINE_MIN_SPAN_SEC = 600.0  # 10 分未満の枠は比率が暴れるので見ない


def last_line_allowed_ratio(duration: float) -> float:
    """その尺で許される「最後の台詞の始まりの位置」（`lay_out_timeline()` の余韻と揃える）。

    枠の終わりに `LAST_LINE_MIN_TAIL_SEC`（1 秒）だけ余白を残した位置を上限にする。
    尺がごく短いときは尺の半分まで（`lay_out_timeline()` の `span * 0.5` と同じ）。
    """
    span = to_sec(duration)
    if span <= 0:
        return 1.0
    tail = min(LAST_LINE_MIN_TAIL_SEC, span * 0.5)
    return max(0.0, min(1.0, 1.0 - tail / span))


def last_line_ratio_findings(
    lines: list[dict],
    duration: float,
    ratio: float | None = None,
    limit: int = 1,
) -> list[dict[str, object]]:
    """最後の台詞が尺の `ratio` を超えた位置にあるか（`[{"t","ratio","max_ratio"}]`）。

    `ratio` を渡さないときは `last_line_allowed_ratio()`（枠の終わり 1 秒手前）。
    「……」だけの行は数えない（末尾を記号で埋める型は `tail_pause_findings()` の担当）。
    """
    span = to_sec(duration)
    if span < LAST_LINE_MIN_SPAN_SEC:
        return []
    allowed = last_line_allowed_ratio(span) if ratio is None else ratio
    times = [
        to_sec(line.get("t"))
        for line in (lines or [])
        if isinstance(line, dict) and not is_pause_text(line.get("text"))
    ]
    if not times:
        return []
    last = max(times)
    got = last / span
    if got <= allowed:
        return []
    return [
        {
            "t": round(last, 1),
            "ratio": round(got, 4),
            "max_ratio": round(allowed, 4),
        }
    ][:limit]


def topic_switch_findings(
    lines: list[dict],
    duration: float,
    per_hour_max: int = TOPIC_SWITCH_PER_HOUR_MAX,
    limit: int = 3,
) -> list[dict[str, object]]:
    """「そういえば」など話題の切り替え定型句の多用を返す。

    戻り値は `[{"term", "lines", "per_hour"}]`（多い順）。**行頭に来た行だけ**を
    数える（文中の「そういえば」は相槌で、切り替えの合図ではない）。
    `per_hour` は枠の長さで換算した 1 時間あたりの回数（参考値）。
    警告するのは 1 時間換算の上限を超えたとき。ただし「1 枠 3 行まで」は枠の
    長さに対する指図なので、**3 行はどの枠でも許す**（30 分枠で 4 行目から）。
    """
    counts: dict[str, int] = {}
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        term = switch_term_in_head(text)
        if not term:
            continue
        counts[term] = counts.get(term, 0) + 1
    if not counts:
        return []
    hours = max(1.0 / 6.0, to_sec(duration) / 3600.0)
    allowed = max(3.0, per_hour_max * hours)
    found = [
        {"term": term, "lines": count, "per_hour": round(count / hours, 1)}
        for term, count in counts.items()
        if count > allowed
    ]
    found.sort(key=lambda item: (-int(item["lines"]), str(item["term"])))
    return found[:limit]


# ---------------------------------------------------------------
# 話題・席の組が変わるところの「間」
# ---------------------------------------------------------------
# 実測（2026-12-08 の試聴）: 同じ組のまま話題だけが切り替わり「唐突」に聞こえた。
# 生成側の指示（「……。」だけの行を 2〜3 行挟む）はあったが、機械側の検査が無く、
# 枠ごとに守られたり守られなかったりしていた。切り替えの直前に「間」か
# 効果音（椅子・カップ・ドア）が無ければ警告する。
SWITCH_PAUSE_WINDOW_LINES = 3  # 切り替えの直前、何行さかのぼって見るか
SWITCH_PAUSE_MIN_LINES = 2  # そのうち「間」の行が何行あれば足りるか（生成側の指示は 2〜3 行）
SWITCH_SFX_BEAT_SEC = 12.0  # 「間」の代わりに鳴っていればよい効果音の範囲（秒）
# 直前の行からこれだけ**無言**が空いていれば、その無言そのものが「間」。
# README の運用は「切り替えの前は効果音を置くか `t` を 6〜10 秒あける」で、
# 並べ直し（`generate.GAP_SEC_TOPIC_SWITCH` = 6〜8 秒）も同じ秒数を狙う。
# ここだけ 12 秒を要求していたため、生成側が 8 秒あけても警告が消えなかった
# （実測 2026-12-13: smoke-33 の t=453.3 は 14.0 秒・smoke-34 の t=248 は
# 5.9 秒。前者は間があり、後者は 6 秒に 0.1 秒足りない＝警告が正しい）。
# 生成側の目標（`GAP_SEC_TOPIC_SWITCH[0]`）はこの値以上にする
# （`check_timeline.py` が 2 つの定数の大小を検査する）。
SWITCH_PAUSE_MIN_GAP_SEC = 6.0
# 行頭の判定（`SWITCH_LEAD_INS` / `SWITCH_LEAD_STRIP` / `starts_with_topic_term()`）は
# 定数の並びの側（`TOPIC_SWITCH_PER_HOUR_MAX` のすぐ下）に置いてある。
# 「文中の『そういえば』は切り替えではない」は `topic_switch_findings()` も守る。


def switch_pause_findings(
    lines: list[dict], se: list[dict] | None = None, limit: int = 4
) -> list[dict[str, object]]:
    """話題・席の組が変わるところに「間」が無い箇所を返す（唐突な切り替え）。

    戻り値は `[{"t", "kind", "pauses", "sfx"}]`（早い順・`limit` 件まで）。
    `kind` は `group`（`present` が変わる＝組の入れ替え）か `topic`
    （「そういえば」等の定型句で入る話題の切り替え）。`pauses` は直前
    `SWITCH_PAUSE_WINDOW_LINES` 行のうち「間」の行数、`sfx` は直前
    `SWITCH_SFX_BEAT_SEC` 秒に鳴った効果音（無ければ空文字）。
    直前の行から `SWITCH_PAUSE_MIN_GAP_SEC` 以上あいている箇所は、その無言が
    「間」なので警告しない（README の「`t` を 6〜10 秒あける」）。
    枠の冒頭（入店直後）は切り替えではないので見ない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if len(rows) < 3:
        return []
    effects = sorted(
        (to_sec(item.get("t")), str(item.get("sound") or ""))
        for item in (se or [])
        if isinstance(item, dict)
    )

    def sfx_before(at: float) -> str:
        for when, name in reversed(effects):
            if when > at:
                continue
            if at - when <= SWITCH_SFX_BEAT_SEC:
                return name
            break
        return ""

    found: list[dict[str, object]] = []
    previous_present: set[str] | None = None
    seen: set[float] = set()
    for index, line in enumerate(rows):
        present = line.get("present")
        current = (
            {str(item) for item in present if isinstance(item, str) and item}
            if isinstance(present, list)
            else None
        )
        kind = ""
        if previous_present is not None and current and current != previous_present:
            kind = "group"
        if current:
            previous_present = current
        text = str(line.get("text") or "")
        if not kind and text and not is_pause_text(text):
            if starts_with_topic_term(text):
                kind = "topic"
        if not kind or index == 0:
            continue
        at = to_sec(line.get("t"))
        if at in seen:
            continue
        # v15: 切り替えの行そのものが行頭「……」で始まっていれば、その記号が
        # 「間」の目印（記号だけの行は書かず、行頭に付ける形へ揃えた）。
        if starts_with_pause_lead(text):
            continue
        window = rows[max(0, index - SWITCH_PAUSE_WINDOW_LINES) : index]
        pauses = sum(1 for item in window if is_pause_text(item.get("text")))
        if pauses >= SWITCH_PAUSE_MIN_LINES:
            continue
        # 直前の行から長く黙っていれば、その無言が「間」（記号の行は要らない）
        if at - to_sec(rows[index - 1].get("t")) >= SWITCH_PAUSE_MIN_GAP_SEC:
            continue
        sfx = sfx_before(at)
        if sfx:
            continue
        seen.add(at)
        found.append(
            {"t": round(at, 2), "kind": kind, "pauses": pauses, "sfx": sfx}
        )
        if len(found) >= limit:
            break
    return found


SWITCH_PAUSE_TEXT = "……。"  # 自動で足す「間」の行（既存の台本と同じ表記）
SWITCH_PAUSE_INSERT_MAX = 8  # 1 枠で自動挿入する上限（間で尺を埋めない）


def ensure_switch_pauses(
    lines: list[dict],
    se: list[dict] | None = None,
    limit: int = SWITCH_PAUSE_INSERT_MAX,
) -> tuple[list[dict], int]:
    """唐突な切り替えの直前に「……。」だけの行を足す（決定的な修復）。

    `switch_pause_findings()` が見つけた箇所へ、`SWITCH_PAUSE_MIN_LINES` 行に
    届くまで間の行を差し込む。`t` は並び順のためだけに置き、実際の時刻は
    呼び出し側の `lay_out_timeline()` が割り直す（間の行は TTS せず無音）。
    戻り値は (差し込んだ後の lines, 差し込んだ行数)。本文は変えない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if len(rows) < 3:
        return list(rows), 0
    found = switch_pause_findings(rows, se, limit=len(rows))
    if not found:
        return rows, 0
    targets = {round(to_sec(item["t"]), 2) for item in found}
    out: list[dict] = []
    inserted = 0
    for index, line in enumerate(rows):
        at = round(to_sec(line.get("t")), 2)
        if at in targets and index and inserted < limit:
            window = rows[max(0, index - SWITCH_PAUSE_WINDOW_LINES) : index]
            pauses = sum(1 for item in window if is_pause_text(item.get("text")))
            need = min(
                max(0, SWITCH_PAUSE_MIN_LINES - pauses), limit - inserted
            )
            prev = out[-1] if out else {}
            for step in range(need):
                pause = {
                    "t": round(to_sec(prev.get("t")) + 0.01 * (step + 1), 2),
                    "text": SWITCH_PAUSE_TEXT,
                }
                if isinstance(prev.get("speaker_id"), str):
                    pause["speaker_id"] = prev["speaker_id"]
                if isinstance(prev.get("present"), list):
                    pause["present"] = list(prev["present"])
                out.append(pause)
                inserted += 1
        out.append(line)
    return out, inserted


# ---------------------------------------------------------------
# 席の回転（同じ組が居続ける時間）
# ---------------------------------------------------------------
# 実測（2026-12-08 の 36 枠）は組の連続が中央値 50 分・最長 59 分で、実質 1 枠 1 組
# だった（`present` の入れ替えは 22 枠だけで計 58 回）。同じ組が 1 時間喋り続けると
# 中盤が間延びし、ネタ切れの言い換えで埋まる。20 分を超えたら警告する。
GROUP_SEGMENT_MAX_SEC = 1200.0


def group_segment_findings(
    lines: list[dict], max_sec: float = GROUP_SEGMENT_MAX_SEC, limit: int = 3
) -> list[dict[str, object]]:
    """同じ組が席に居続ける時間が長すぎる箇所を返す（回転率の低下）。

    戻り値は `[{"t", "sec", "members"}]`（長い順・`limit` 件まで）。`t` は区間の
    始まり、`members` はその区間の人数。`present` が無い枠（1 人枠など）と
    **1 人だけの枠（電話）は交代できない**ので判定しない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    marks: list[tuple[float, int]] = []
    previous: set[str] | None = None
    for line in rows:
        present = line.get("present")
        if not isinstance(present, list):
            continue
        current = {str(item) for item in present if isinstance(item, str) and item}
        if not current:
            continue
        if previous is None or current != previous:
            marks.append((to_sec(line.get("t")), len(current)))
            previous = current
    if len(marks) < 1 or not rows:
        return []
    end = to_sec(rows[-1].get("t"))
    found: list[dict[str, object]] = []
    for index, (start, members) in enumerate(marks):
        stop = marks[index + 1][0] if index + 1 < len(marks) else end
        sec = stop - start
        if members <= 1 or sec <= max_sec:
            continue
        found.append({"t": round(start, 1), "sec": round(sec), "members": members})
    found.sort(key=lambda item: -int(item["sec"]))
    return found[:limit]


# ---------------------------------------------------------------
# 独白（1 人だけが喋り続ける）
# ---------------------------------------------------------------
# 実測（2026-12-06T17:00 の復元枠）は終盤 5 分・84 行を 1 人だけで喋り、相方は
# `present` に居るのに一言も発しなかった（別れの挨拶を並べて尺を埋めた型）。
# 「同じ組」の判定（`group_segment_findings`）は人数しか見ないため、
# 組は同じまま 1 人が独白する状態はここで拾う。
MONOLOGUE_RUN_LINES = 8
MONOLOGUE_RUN_SEC = 90.0


def monologue_findings(
    lines: list[dict],
    max_lines: int = MONOLOGUE_RUN_LINES,
    max_sec: float = MONOLOGUE_RUN_SEC,
    limit: int = 3,
) -> list[dict[str, object]]:
    """同じ人が 1 人で喋り続けている箇所を返す（会話が独白になる）。

    戻り値は `[{"t", "lines", "sec", "speaker"}]`（行数の多い順・`limit` 件まで）。
    `t` は連続の始まり。`max_lines` 行を超え、かつ `max_sec` 秒以上続いた連続だけを
    独白とみなす（短い早口の応酬は拾わない）。

    - 「……。」だけの行は数えない（間を置いても独白であることは変わらないが、
      行数だけの判定は長い沈黙で誤検知する）。
    - 話者が 1 人しか居ない枠（電話）は会話にならないので判定しない。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    speakers = {
        str(line.get("speaker_id")).strip()
        for line in rows
        if isinstance(line.get("speaker_id"), str) and str(line.get("speaker_id")).strip()
    }
    if len(speakers) <= 1:
        return []
    runs: list[dict[str, object]] = []
    current: dict[str, object] | None = None
    for line in rows:
        text = str(line.get("text") or "")
        speaker = str(line.get("speaker_id") or "").strip()
        if not text or not speaker or is_pause_text(text):
            continue
        t = to_sec(line.get("t"))
        if current is not None and current["speaker"] == speaker:
            current["lines"] = int(current["lines"]) + 1
            current["end"] = t
            continue
        if current is not None:
            runs.append(current)
        current = {"speaker": speaker, "lines": 1, "start": t, "end": t}
    if current is not None:
        runs.append(current)
    found: list[dict[str, object]] = []
    for run in runs:
        count = int(run["lines"])
        sec = float(run["end"]) - float(run["start"])
        if count <= max_lines or sec < max_sec:
            continue
        found.append(
            {
                "t": round(float(run["start"]), 1),
                "lines": count,
                "sec": round(sec),
                "speaker": str(run["speaker"]),
            }
        )
    found.sort(key=lambda item: (-int(item["lines"]), -int(item["sec"])))
    return found[:limit]


# ---------------------------------------------------------------
# 同じ数行のパターンが機械的に繰り返される（周期ループ）
# ---------------------------------------------------------------
# 実測（2026-12-09T05:00 の 31:07〜32:56、2026-12-07T21:00 の 56:07〜59:24）は
# 「はい。→ 失礼します。→ はい。→ またね。」が 10 秒ほどの周期で 2〜3 分続いた。
# 別れの挨拶が多いのではなく**同じ並びが回っている**状態なので、挨拶の回数を数える
# `farewell_greeting_findings()` や同じ一文を数える `repeated_line_findings()` では
# 拾えない（1 周の中身は毎回違う行だから）。
CYCLE_MIN_PERIOD = 2
CYCLE_MAX_PERIOD = 10
CYCLE_MIN_REPEATS = 3


def cycle_findings(
    lines: list[dict],
    min_period: int = CYCLE_MIN_PERIOD,
    max_period: int = CYCLE_MAX_PERIOD,
    min_repeats: int = CYCLE_MIN_REPEATS,
    limit: int = 3,
) -> list[dict[str, object]]:
    """同じ数行の並びが `min_repeats` 周以上くり返される箇所を返す。

    戻り値は `[{"t", "lines", "period"}]`（行数の多い順・`limit` 件まで）。
    `t` は繰り返しの始まり、`lines` は繰り返し全体の行数、`period` は 1 周の行数。
    話者と本文（記号を落として比較）の両方が揃ったときだけ 1 周とみなす。
    「……。」だけの行は比較から外す（間の数は揺れるため、周期がずれる）。
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    low = max(2, int(min_period))
    high = max(low, int(max_period))
    need = max(2, int(min_repeats))
    seq: list[tuple[float, tuple[str, str]]] = []
    for line in rows:
        text = str(line.get("text") or "")
        if not text or is_pause_text(text):
            continue
        bare = normalize_line(text)
        if not bare:
            continue
        seq.append((to_sec(line.get("t")), (str(line.get("speaker_id") or ""), bare)))
    found: list[dict[str, object]] = []
    index = 0
    while index < len(seq):
        best: tuple[int, int] | None = None
        for period in range(low, high + 1):
            run = 0
            while (
                index + run + period < len(seq)
                and seq[index + run][1] == seq[index + run + period][1]
            ):
                run += 1
            total = run + period
            if total >= need * period and (best is None or total > best[0]):
                best = (total, period)
        if best is None:
            index += 1
            continue
        total, period = best
        found.append({"t": round(seq[index][0], 1), "lines": total, "period": period})
        index += total
    found.sort(key=lambda item: -int(item["lines"]))
    return found[:limit]


def _is_farewell_text(text: object) -> bool:
    """別れの挨拶・締めの言葉を含む行か（入れ子は長い方だけを数えるための補助）。"""
    return bool(farewell_term(text))


# ---------------------------------------------------------------
# 別れの挨拶のあとに会話へ戻る（偽の退店）
# ---------------------------------------------------------------
# 実測（2026-12-08〜09 の 55 枠）は、最初の別れの挨拶が中央値 16 分に出て、そのあと
# 40 分以上会話が続く枠が大半だった。「またね」で締めたのに同じ組が話し続けると、
# 聞き手には「終わらない会話」に聞こえる。`exit_linger_findings()` は
# 「帰ろう」「お会計」のような**退店の予告**を見るが、こちらは**別れの挨拶そのもの**を
# 見る（「またね」「お疲れ様」で別れたあとに新話題が始まっていないか）。
FAREWELL_RESUME_CLUSTER_LINES = 2  # この行数以上の挨拶が ...
FAREWELL_RESUME_CLUSTER_SEC = 75.0  # ... この秒数以内に並んだら「別れた」とみなす
# 挨拶と挨拶の間に通常会話が 1〜2 行挟まっても、同じ別れの局面としてつなぐ
# （実測 549 / 585 は「またね」の次に短い通常会話が 1 行入り、塊が 1 行で切れて
# `farewells < 2` になっていた）。
FAREWELL_RESUME_BRIDGE_LINES = 2
# 別れのあとに「会話が続いている」とみなす量。数行の余韻（「ありがとう、気をつけて」）は
# 正常なので、行数と秒数の**両方**を超えたときだけ偽の退店とする
# （実測 2026-12-08〜09 は 14〜16 分で別れて、そのあと 40 分以上話していた）。
FAREWELL_RESUME_MIN_TALK_LINES = 8
FAREWELL_RESUME_MIN_TALK_SEC = 180.0
FAREWELL_RESUME_MIN_LEN = 8  # 会話として数える行の最小文字数（相槌は数えない）
# 近い塊は 1 回と数える（「またね」→ 少し話す →「じゃあね」は同じ別れの局面）。
FAREWELL_RESUME_MERGE_SEC = 180.0


def farewell_resume_findings(
    lines: list[dict],
    se: list[dict] | None = None,
    min_lines: int = FAREWELL_RESUME_CLUSTER_LINES,
    cluster_sec: float = FAREWELL_RESUME_CLUSTER_SEC,
    min_talk_lines: int = FAREWELL_RESUME_MIN_TALK_LINES,
    min_talk_sec: float = FAREWELL_RESUME_MIN_TALK_SEC,
    min_len: int = FAREWELL_RESUME_MIN_LEN,
    limit: int = 3,
) -> list[dict[str, object]]:
    """別れの挨拶のあとに同じ組が会話を続けている箇所（偽の退店）を返す。

    戻り値は `[{"t", "after", "lines", "talk"}]`（早い順・`limit` 件まで）。
    `t` は挨拶の塊の始まり、`after` は塊のあとの最初の通常会話の秒、
    `lines` は塊に含まれる挨拶の行数、`talk` はそのあとに続いた会話の行数。
    本文は返さない（ログに会話を出さない方針）。

    誤検知を避けるため、次のどれかに当てはまる塊は**数えない**:
      - 塊のあとにドアの音（`door_open` / `door_close`）がある（本当に退店した）
      - 塊のあとの会話で `present` の顔ぶれが変わった（別の組が入ってきた）
      - 話者が 1 人だけの枠（電話は「切ってから続ける」のが自然）
    """
    rows = sorted(
        (line for line in (lines or []) if isinstance(line, dict)),
        key=lambda item: to_sec(item.get("t")),
    )
    if not rows:
        return []
    speakers = {
        str(line.get("speaker_id")).strip()
        for line in rows
        if str(line.get("speaker_id") or "").strip()
    }
    if len(speakers) <= 1:
        return []
    doors = sorted(
        to_sec(item.get("t"))
        for item in (se or [])
        if isinstance(item, dict) and str(item.get("sound") or "") in EXIT_DOOR_SFX
    )
    last_t = to_sec(rows[-1].get("t"))
    need = max(2, int(min_lines))
    found: list[dict[str, object]] = []
    index = 0
    while index < len(rows):
        text = str(rows[index].get("text") or "")
        if not text or is_pause_text(text) or not _is_farewell_text(text):
            index += 1
            continue
        # 挨拶の塊を集める。開始から `cluster_sec` 以内の挨拶は、間に通常会話が
        # 1〜2 行挟まっても同じ塊とみなす（短い相槌は無条件で読み飛ばす）。
        end = index
        farewells = 1
        quiet = 0
        cursor = index + 1
        while cursor < len(rows):
            nxt = rows[cursor]
            nxt_text = str(nxt.get("text") or "")
            if to_sec(nxt.get("t")) - to_sec(rows[index].get("t")) > cluster_sec:
                break
            if is_pause_text(nxt_text):
                cursor += 1
                continue
            if _is_farewell_text(nxt_text):
                end = cursor
                farewells += 1
                quiet = 0
                cursor += 1
                continue
            if len(normalize_line(nxt_text)) <= 4:
                cursor += 1
                continue
            quiet += 1
            if quiet > FAREWELL_RESUME_BRIDGE_LINES:
                break
            cursor += 1
        if farewells < need:
            index += 1
            continue
        cluster_start_t = to_sec(rows[index].get("t"))
        if found and cluster_start_t - float(found[-1]["t"]) < FAREWELL_RESUME_MERGE_SEC:
            index = end + 1  # 同じ別れの局面（近い塊）は 1 回と数える
            continue
        cluster_end_t = to_sec(rows[end].get("t"))
        # 塊のあと、ドアの音（退店）か枠の終わりまでを「その組の続き」として見る
        exit_t = next((door for door in doors if door > cluster_end_t), last_t)
        talk = [
            item
            for item in rows[end + 1 :]
            if cluster_end_t < to_sec(item.get("t")) <= exit_t
            and not is_pause_text(item.get("text"))
            and not _is_farewell_text(str(item.get("text") or ""))
            and len(normalize_line(item.get("text"))) >= min_len
        ]
        if len(talk) < max(1, int(min_talk_lines)):
            index = end + 1
            continue
        elapsed = to_sec(talk[-1].get("t")) - cluster_end_t
        if elapsed < max(0.0, float(min_talk_sec)):
            index = end + 1
            continue
        before_present = {
            str(value)
            for item in rows[max(0, index - 6) : index + 1]
            for value in (item.get("present") or [])
        }
        after_present = {
            str(value) for item in talk for value in (item.get("present") or [])
        }
        if before_present and after_present and not after_present <= before_present:
            index = end + 1
            continue
        found.append(
            {
                "t": round(to_sec(rows[index].get("t")), 1),
                "after": round(to_sec(talk[0].get("t")), 1),
                "lines": farewells,
                "talk": len(talk),
            }
        )
        index = end + 1
    found.sort(key=lambda item: float(item["t"]))
    return found[:limit]


# ---------------------------------------------------------------
# 店の外（自宅・道・駅）が舞台になっている（sceneNote・効果音）
# ---------------------------------------------------------------
# このサービスは**店内の会話を聞く**前提なので、舞台が店の外に移ると成立しない。
# 実測では 1 人（電話）の枠が「自宅の廊下」「早朝の自宅」「歩道を歩きながら」に
# なっていた（2026-12-08〜09）。台詞は見ない（「帰り道の話」「家に着いたら」は
# 店内の会話として自然なので、話題としての言及は許容する）。見るのは
# **sceneNote（舞台の宣言）と se の label（鳴っている音の説明）**だけ。
PREMISES_TERMS: tuple[str, ...] = (
    "自宅",
    "家の前",
    "玄関",
    "廊下",
    "布団",
    "ベッド",
    "枕元",
    "歩道",
    "路上",
    "歩きながら",
    "帰り道",
    "横断歩道",
    "信号",
    "交差点",
    "クラクション",
    "駅前",
    "駅まで",
    "改札",
    "電車",
    "駐車場",
    "コンビニの前",
)
# 場所の語の直後にこれが続くときは「舞台」ではなく**話題**としての言及
# （「帰り道の記憶を語り合う」「電車の遅れをどう伝えるか」）。台詞を見ない
# 方針と同じ理由で、sceneNote でも話題としての言及は許容する
# （実測 2026-12-13: smoke-33 の「電車」・smoke-34 の「帰り道」が 2 続きで
# 誤検知になった。どちらも舞台は「カフェの席」）。
PREMISES_TOPIC_SUFFIXES: tuple[str, ...] = (
    "の記憶",
    "の思い出",
    "の回想",
    "の話",
    "の話題",
    "の遅れ",
    "のエピソード",
    "のことを",
    "について",
)


def premises_stage_hit(text: object) -> str:
    """場所の語が**舞台**として出てくる最初の語を返す（話題としての言及は飛ばす）。

    入れ子の語（「横断歩道」⊃「歩道」）は長い方を採る。
    """
    body = str(text or "")
    best = ""
    for word in PREMISES_TERMS:
        start = body.find(word)
        while start >= 0:
            after = body[start + len(word) : start + len(word) + len("のエピソード")]
            if not after.startswith(PREMISES_TOPIC_SUFFIXES):
                if len(word) > len(best):
                    best = word
                break
            start = body.find(word, start + 1)
    return best


def premises_findings(
    scene_note: object,
    se: list[dict] | None = None,
    limit: int = 4,
) -> list[dict[str, object]]:
    """舞台が店の外（自宅・道・駅）になっていないかを返す。

    戻り値は `[{"where", "term"}]`（sceneNote が先頭・`limit` 件まで）。
    `where` は `"sceneNote"` か `"se"`。台詞は見ない（話題としての言及は許容）。
    """
    found: list[dict[str, object]] = []
    note = str(scene_note or "")
    # 入れ子の語（「横断歩道」⊃「歩道」）は長い方を採る
    term = premises_stage_hit(note)
    if term:
        found.append({"where": "sceneNote", "term": term})
    for item in se or []:
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or "")
        hit = premises_stage_hit(label)
        if not hit:
            continue
        found.append({"where": "se", "term": hit})
        if len(found) >= limit:
            break
    return found[:limit]


def long_gap_findings(
    lines: list[dict],
    max_gap: float = LINE_GAP_WARN_SEC,
    limit: int = 5,
) -> list[dict[str, object]]:
    """行間（無言）が長すぎる箇所を返す（`[{"t", "gap_sec"}]` 長い順）。

    `t` は無言が始まる直前の行の時刻。実測 2026-12-07T01:00 は 10〜12 分の
    無発話区間が 3 回あり、聞き手には「放送が止まった」ように聞こえた。
    """
    times = sorted(
        to_sec(line.get("t"))
        for line in (lines or [])
        if isinstance(line, dict) and to_sec(line.get("t")) > 0
    )
    found: list[dict[str, object]] = []
    for previous, current in zip(times, times[1:]):
        gap = current - previous
        if gap > max_gap:
            found.append({"t": round(previous, 1), "gap_sec": round(gap, 1)})
    found.sort(key=lambda item: -float(item["gap_sec"]))
    return found[:limit]


