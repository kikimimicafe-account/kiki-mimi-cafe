#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""VOICEVOX の読みを監査し、誤読の候補を洗い出す。

出力音声を ASR で聞き直すのではなく、VOICEVOX の `/audio_query` が返す
`accent_phrases[].moras[].text`（＝合成に使う実際のカナ列）を、元の台本の
読みと照合する。音声そのものより確実で、追加の音声認識モデルも要らない。

基準にする読み:
  1. D1 `tts_readings` ＋ `scenario_quality.DEFAULT_READINGS`（人が直した語）
  2. SudachiPy の読み（辞書に無い語の候補出し。任意依存）

SudachiPy は候補を広く拾うための道具で、正解を保証しない。出力は
「候補」であり、D1 へ自動登録はしない（ASR や形態素解析の誤りを辞書へ
入れると、かえって不自然な読みを固定してしまうため）。人が確認した語だけを
`tts_readings` へ足す。

辞書の「学習状況」も同じ関数群から出せる（日次レポートが使う）:
  - `dictionary_usage()` … 登録語が今日どれだけ効いたか（未使用の語も分かる）
  - `polyphonic_kanji()` / `unpinned_forms()` … 読みが固定されていない箇所
    （例: 「行」は 行方=ユクエ / 行こ=イコ と読みが割れる漢字。辞書の語に
    一致しない「行＋送り仮名」が本文にあると誤読の候補になる）
  - `build_voicevox_dict()` … VOICEVOX のユーザー辞書（JSON）へ書き出す

使い方:
  python scripts/audit_readings.py --slot 2026-12-07T15:00
  python scripts/audit_readings.py --slot 2026-12-07T15:00 --no-sudachi
  python scripts/audit_readings.py --slot 2026-12-07T15:00 --ipadic-dir ipadic
  python scripts/audit_readings.py --export-dict            # 既定辞書だけ書き出す
  python scripts/audit_readings.py --slot 2026-12-07T15:00 --export-dict
  python scripts/audit_readings.py --self-test

SudachiPy を使う場合:
  python -m pip install sudachipy sudachidict_core
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
import tempfile
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate import (  # noqa: E402  （scripts/ を import パスに足してから読む）
    REPO_ROOT,
    SLOT_RE,
    GenerateError,
    InternalApi,
    env,
    http_json,
    load_dotenv,
    require_env,
    to_float,
)
from scenario_quality import (  # noqa: E402
    DEFAULT_READINGS,
    apply_readings,
    merge_readings,
    to_katakana,
)

JST = datetime.timezone(datetime.timedelta(hours=9))
DEFAULT_OUT_DIR = REPO_ROOT / ".tmp" / "readings"

# 読みの比較から外す文字（句読点・空白・括弧）。長音「ー」は残す。
_PUNCT_RE = re.compile(r"[\s、。．，！？!?…‥「」『』（）()\[\]【】〈〉《》・,.:;\"'`]")
_KANJI_RE = re.compile(r"[\u3400-\u9fff]")
_KATAKANA_RE = re.compile(r"^[ァ-ヶー・]+$")
_READABLE_RE = re.compile(r"[ぁ-んァ-ヶ一-龯]")  # 読みを持つ文字（句読点だけの行を除く）

# SudachiPy の品詞のうち、読みの照合に使うもの（内容語だけ）
_CONTENT_POS = {"名詞", "動詞", "形容詞", "副詞", "連体詞", "接続詞", "感動詞"}
_SKIP_POS_DETAIL = {"数詞", "代名詞"}  # 数字・代名詞は読みが揺れやすいので除外


# 長音「ー」を直前の母音へ展開するための対応表（小書きカナも含む）。
_VOWEL_OF: dict[str, str] = {}
for _vowel, _chars in {
    "ア": "アカサタナハマヤラワャヮ",
    "イ": "イキシチニヒミリヰィ",
    "ウ": "ウクスツヌフムユルグズヅブプヴュ",
    "エ": "エケセテネヘメレゲゼデベペェ",
    "オ": "オコソトノホモヨロヲゴゾドボポョ",
}.items():
    for _char in _chars:
        _VOWEL_OF[_char] = _vowel


_LONG_O_RE = re.compile(r"(?<=[オコソトノホモヨロヲゴゾドボポョ])ウ")
_LONG_E_RE = re.compile(r"(?<=[エケセテネヘメレゲゼデベペェ])イ")

# 四つ仮名・を は、VOICEVOX が発音どおりに寄せることがある（づ→ズ、を→オ）。
_KANA_VARIANTS = str.maketrans({"ヅ": "ズ", "ヂ": "ジ", "ヲ": "オ", "ヰ": "イ", "ヱ": "エ"})

# 連濁（書き心地→カキゴコチ / ペンガキゴコチ、盛り付け→モリツケ/モリズケ）を
# 誤読と区別するための、清音→濁音の表。1 文字だけ濁らせた読みも一致とみなす。
# 「焙煎 バイセン → ハイセン」のような**逆方向（濁音→清音）**は誤読の可能性が
# 高いので、ここでは許容しない。
_VOICE = str.maketrans(
    {
        "カ": "ガ", "キ": "ギ", "ク": "グ", "ケ": "ゲ", "コ": "ゴ",
        "サ": "ザ", "シ": "ジ", "ス": "ズ", "セ": "ゼ", "ソ": "ゾ",
        "タ": "ダ", "チ": "ヂ", "ツ": "ズ", "テ": "デ", "ト": "ド",
        "ハ": "バ", "ヒ": "ビ", "フ": "ブ", "ヘ": "ベ", "ホ": "ボ",
    }
)

# 文脈で読みが変わるが、どちらも正しい語。Sudachi の読みを誤読候補にしない。
SKIP_UNKNOWN_WORDS = frozenset({"明日", "銀杏"})

# ---------------------------------------------------------------
# VOICEVOX のユーザー辞書（JSON）へ書き出すときの既定値
# ---------------------------------------------------------------
# 運用は `apply_readings`（TTS へ渡す文字の置換）で行っているが、同じ内容を
# VOICEVOX 本体のユーザー辞書としても出せるようにしておく（ENGINE 上の試聴や
# 他ツールと読みを揃えるため）。語 → ID は固定（同じ語は常に同じ UUID）にして、
# 再出力しても差分が出ないようにする。
VV_DICT_WORD_TYPE = "COMMON_NOUN"
VV_DICT_ACCENT_TYPE = 1  # アクセント位置は機械では決められない（1＝先頭）。試聴で直す
VV_DICT_PRIORITY = 5
VV_DICT_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "kikimimi-tts-readings")
# カタカナのみ（VOICEVOX の pronunciation はこの形だけ受け付ける）
_VV_PRONUNCIATION_RE = re.compile(r"^[ァ-ヶーヴ]+$")


def _expand_long_vowels(text: str) -> str:
    """「コーヒー」→「コオヒイ」のように、長音を母音の連続へ直す。"""
    out: list[str] = []
    for char in text:
        if char == "ー" and out:
            out.append(_VOWEL_OF.get(out[-1], out[-1]))
        else:
            out.append(char)
    return "".join(out)


def normalize_reading(value: str) -> str:
    """読みを比較できる形へ寄せる。

    - ひらがな→カタカナ、句読点・空白を除去
    - 長音「ー」を母音へ展開（コーヒー → コオヒイ）
    - 「オウ」「エイ」を「オオ」「エエ」へ統一

    VOICEVOX のモーラは「コオコオ」「セエフク」のような**発音どおり**の表記に
    なる一方、SudachiPy や辞書は「コウコウ」「セイフク」のような**表記どおり**
    の読みを返す。両側を同じ規則で寄せないと、正しい読みまで候補になってしまう。
    """
    # 句読点を消すと「これ、いつ」が「コレイツ」になり、語をまたいだ「レイ」を
    # 長音と誤認する。長音の正規化は句読点を残したまま先に行う。
    text = to_katakana(str(value or "")).translate(_KANA_VARIANTS)
    text = _expand_long_vowels(text)
    text = _LONG_O_RE.sub("オ", text)
    text = _LONG_E_RE.sub("エ", text)
    return _PUNCT_RE.sub("", text)


def extract_mora_phrases(query: object) -> list[str]:
    """`/audio_query` の accent_phrases ごとに、実際に合成されるカナ列を返す。

    アクセント句の境界を残したまま正規化するのが重要。全部を連結してから
    `レイ` を長音として畳むと、「これ、いつ」が「コレエツ」になってしまう。
    """
    if not isinstance(query, dict):
        return []
    phrases = query.get("accent_phrases")
    if not isinstance(phrases, list):
        return []
    parts: list[str] = []
    for phrase in phrases:
        if not isinstance(phrase, dict):
            continue
        items = phrase.get("moras")
        if not isinstance(items, list):
            continue
        moras: list[str] = []
        for mora in items:
            if not isinstance(mora, dict):
                continue
            text = str(mora.get("text") or "")
            if text:
                moras.append(text)
        if moras:
            parts.append(normalize_reading("".join(moras)))
    return parts


def extract_mora_reading(query: object) -> str:
    """`/audio_query` の accent_phrases から、実際に合成されるカナ列を取り出す。"""
    return "".join(extract_mora_phrases(query))


def dictionary_spans(text: str, readings: dict[str, str]) -> list[tuple[int, int, str, str]]:
    """辞書の語が本文のどこに出るかを返す（長い語から一致）。

    戻り値は (start, end, 表記, 期待する読み)。`apply_readings` と同じ
    最長一致の考え方で、監査側でも同じ範囲を辞書語として扱う。
    """
    if not text or not readings:
        return []
    keys = sorted((key for key in readings if key), key=len, reverse=True)
    if not keys:
        return []
    pattern = re.compile("|".join(re.escape(key) for key in keys))
    spans: list[tuple[int, int, str, str]] = []
    for matched in pattern.finditer(text):
        word = matched.group(0)
        expected = normalize_reading(readings.get(word, ""))
        if expected and _KATAKANA_RE.match(expected):
            spans.append((matched.start(), matched.end(), word, expected))
    return spans


def polyphonic_kanji(readings: dict[str, str]) -> dict[str, list[str]]:
    """読みが割れる漢字を拾う（辞書の語頭の漢字 → 読みの先頭モーラ）。

    「行」は 行方＝ユクエ / 行こ＝イコ のように読みが 1 つに決まらないため、
    辞書に無い形（「行ってきます」など）は誤読の候補になる。一方「焙」は
    焙煎＝バイセン しか無いので、同じ漢字でも読みの割れない語は候補にしない
    （＝報告が雑音だらけにならない）。
    """
    firsts: dict[str, set[str]] = {}
    for word, reading in (readings or {}).items():
        head = str(word or "")[:1]
        if not head or not _KANJI_RE.match(head):
            continue
        normalized = normalize_reading(reading)
        if not normalized or not _KATAKANA_RE.match(normalized):
            continue
        firsts.setdefault(head, set()).add(normalized[0])
    return {kanji: sorted(moras) for kanji, moras in firsts.items() if len(moras) > 1}


# 「漢字＋送り仮名」の塊（読みが辞書で固定されているかを見る単位）
_FORM_RE = re.compile(r"[\u3400-\u9fff][ぁ-ん]{0,8}")


def unpinned_forms(
    text: str,
    readings: dict[str, str],
    risky: dict[str, list[str]] | None = None,
) -> list[str]:
    """読みが辞書で固定されていない「漢字＋送り仮名」を返す（I/O なし）。

    辞書の語（最長一致）に含まれる範囲は除く。`risky`（`polyphonic_kanji`）を
    渡すと、読みが割れる漢字の語だけに絞る。渡さない場合は辞書の語頭に出る
    漢字すべてを対象にする。

    直前が漢字の場合は対象外にする（「銀行」「流行」の 2 文字目の「行」を
    拾わないため。複合語の後ろ側は読みが安定していることが多い）。
    """
    if not text:
        return []
    risky_kanji = risky if risky is not None else {str(word)[:1]: [] for word in readings or {} if word}
    if not risky_kanji:
        return []
    spans = dictionary_spans(text, readings)
    # その漢字で始まる辞書語（表記の前方一致で「固定済み」を判定する）
    keys_by_kanji: dict[str, list[str]] = {}
    for word in readings or {}:
        head = str(word or "")[:1]
        if head:
            keys_by_kanji.setdefault(head, []).append(str(word))

    found: list[str] = []
    for matched in _FORM_RE.finditer(text):
        form = matched.group(0)
        if form[0] not in risky_kanji:
            continue
        start = matched.start()
        if start > 0 and _KANJI_RE.match(text[start - 1]):
            continue  # 直前が漢字（銀行・流行）＝複合語の後ろ側
        if _overlaps(start, matched.end(), spans):
            continue  # 辞書の語として固定されている範囲
        if any(form.startswith(key) for key in keys_by_kanji.get(form[0], ())):
            continue  # 「行こっか」は「行こ」で固定済み
        found.append(form)
    return found


def count_unpinned(
    texts: list[str],
    readings: dict[str, str],
    risky: dict[str, list[str]] | None = None,
    limit: int = 20,
) -> list[dict]:
    """複数行の「読みが未固定の箇所」を、出現回数の多い順にまとめる。"""
    risky_kanji = polyphonic_kanji(readings) if risky is None else risky
    counts: dict[str, int] = {}
    for text in texts:
        for form in unpinned_forms(str(text or ""), readings, risky_kanji):
            counts[form] = counts.get(form, 0) + 1
    ordered = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    return [
        {"form": form, "count": count, "readings": list(risky_kanji.get(form[0], []))}
        for form, count in ordered[: max(0, limit)]
    ]


def dictionary_usage(texts: list[str], readings: dict[str, str]) -> dict:
    """登録語が本文でどれだけ使われたか（＝今日どの補正が効いたか）。

    併せて「一度も出なかった登録語」の数も返す。辞書が増えすぎて効いていない
    語の見直し（学習の進み具合）に使う。
    """
    counts: dict[str, int] = {}
    for text in texts:
        for _, _, word, _ in dictionary_spans(str(text or ""), readings):
            counts[word] = counts.get(word, 0) + 1
    used = dict(sorted(counts.items(), key=lambda item: (-item[1], item[0])))
    return {
        "total": len(readings or {}),
        "usedWords": len(used),
        "hits": sum(used.values()),
        "unused": max(0, len(readings or {}) - len(used)),
        "used": used,
    }


@dataclass(frozen=True)
class TokenReading:
    """SudachiPy が返した 1 語の読み。"""
    surface: str
    reading: str
    start: int
    end: int


class SudachiReference:
    """SudachiPy による読みの参照（任意依存）。

    VOICEVOX と同じ読み方をする保証はないため、あくまで「辞書に無い語の
    候補出し」に使う。SudachiPy が無い環境では辞書の語だけを監査する。
    """

    def __init__(self) -> None:
        from sudachipy import dictionary, tokenizer  # 遅延 import（任意依存）

        engine = dictionary.Dictionary()
        # 0.6 系は tokenizer()、古い版は create()。
        self._tokenizer = engine.tokenizer() if hasattr(engine, "tokenizer") else engine.create()
        self._split_mode = tokenizer.Tokenizer.SplitMode.C

    def tokens(self, text: str) -> list[TokenReading]:
        tokens: list[TokenReading] = []
        for morpheme in self._tokenizer.tokenize(text, self._split_mode):
            surface = morpheme.surface()
            if not _KANJI_RE.search(surface):
                continue  # 漢字を含まない語は対象外（カタカナ・英数字の揺れを避ける）
            if surface in SKIP_UNKNOWN_WORDS:
                continue  # 文脈で読みが変わる語（明日＝アス/アシタ など）
            # 1 文字漢字（色・方・端など）は文脈で読みが変わり、Sudachi の読みも
            # 当てにならないため候補から外す。辞書に登録した語は別枠で監査する。
            if len(_KANJI_RE.findall(surface)) < 2 and len(surface) < 3:
                continue
            pos = morpheme.part_of_speech()
            if not pos or pos[0] not in _CONTENT_POS:
                continue
            if len(pos) > 1 and pos[1] in _SKIP_POS_DETAIL:
                continue
            reading = normalize_reading(morpheme.reading_form())
            if not reading or not _KATAKANA_RE.match(reading):
                continue
            if len(reading) < 2:
                continue  # 1 文字の読みは誤爆しやすい
            tokens.append(
                TokenReading(
                    surface=surface,
                    reading=reading,
                    start=morpheme.begin(),
                    end=morpheme.end(),
                )
            )
        return tokens


# IPADic（MeCab 辞書）を置く場所の候補。YukkuriMovieMaker_ipadic のように
# `ipadic/` を丸ごと置く運用を想定し、リポジトリ直下と `tools/` を見る。
IPADIC_DIR_CANDIDATES: tuple[str, ...] = (
    "ipadic",
    "tools/ipadic",
    "YukkuriMovieMaker_ipadic/ipadic",
    "YMM_ipadic/ipadic",
)
# IPADic とみなすために必要なファイル（MeCab の辞書一式）。
IPADIC_REQUIRED_FILES: tuple[str, ...] = ("sys.dic", "unk.dic", "char.bin", "matrix.bin")


def find_ipadic_dir(explicit: str | Path | None = None) -> Path | None:
    """IPADic の辞書フォルダを探す（無ければ None）。

    探す順番は ①明示指定（`--ipadic-dir`）②環境変数 `IPADIC_DIR`
    ③リポジトリ内の `IPADIC_DIR_CANDIDATES`。辞書一式が揃っているフォルダだけを
    返す（`sys.dic` だけの壊れたフォルダで MeCab を落とさない）。
    """
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_dir = env("IPADIC_DIR", "")
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.extend(REPO_ROOT / name for name in IPADIC_DIR_CANDIDATES)
    for candidate in candidates:
        try:
            if all((candidate / name).is_file() for name in IPADIC_REQUIRED_FILES):
                return candidate
        except OSError:  # 権限なし・長すぎるパスなど
            continue
    return None


def ensure_mecab_rc() -> Path:
    """MeCab に渡す空の設定ファイル（mecabrc）のパスを返す。

    MeCab は `-d` で辞書を指定しても既定の `c:/mecab/mecabrc` を探しに行き、
    無いと初期化に失敗する。実際の設定は辞書フォルダの `dicrc` が持つので、
    ここでは**空の rc**を `.tmp/`（Git 管理外）に用意して渡す。
    環境変数 `MECABRC` があればそれを優先する。
    """
    configured = env("MECABRC", "")
    if configured and Path(configured).is_file():
        return Path(configured)
    cache_dir = REPO_ROOT / ".tmp"
    cache_dir.mkdir(parents=True, exist_ok=True)
    rc = cache_dir / "mecabrc.empty"
    if not rc.is_file():
        rc.write_text(
            "# IPADic を fugashi から使うための空 rc（設定は辞書の dicrc が持つ）\n",
            encoding="utf-8",
        )
    return rc


class IpadicReference:
    """MeCab + IPADic による読みの参照（任意依存）。

    YukkuriMovieMaker_ipadic（ゆっくりMovieMaker の「漢字→読み変換」を IPADic で
    行うパッチ）と同じ考え方で、**IPADic の読みを第 2 の基準**として使う。
    VOICEVOX の読み（OpenJTalk）と完全には一致しないため、SudachiPy と同じく
    「辞書に無い語の候補出し」専用。辞書への自動登録はしない。

    必要なもの:
      python -m pip install fugashi   # 辞書はフォルダ（sys.dic 等）で指定

    IPADic のバイナリは fugashi 同梱の MeCab とは辞書形式が違うため、通常の
    `fugashi.Tagger` では読めない（`Unknown dictionary format`）。その場合は
    `fugashi.GenericTagger`（辞書の素の CSV を返す MeCab）へ自動で切り替える。
    """

    def __init__(self, dicdir: str | Path, rc_path: str | Path | None = None) -> None:
        import fugashi  # 遅延 import（任意依存）

        self.dicdir = str(dicdir)
        # `-d` だけだと MeCab は既定の c:\mecab\mecabrc を探して落ちるので、
        # 空の rc を明示する（辞書側の dicrc が実際の設定を持つ）。
        self.rc_path = str(rc_path or ensure_mecab_rc())
        # fugashi は MeCab の引数文字列を受ける。パスに空白があっても壊れないよう引用する。
        options = f'-r "{self.rc_path}" -d "{self.dicdir}"'
        try:
            self._tagger = fugashi.Tagger(options)
            self.mode = "unidic"  # feature は属性（pos1/kana/pron）で取れる
        except Exception:  # IPADic の sys.dic は Tagger では読めない
            self._tagger = fugashi.GenericTagger(options)
            self.mode = "ipadic"  # feature は CSV（tuple）で返る

    @staticmethod
    def _fields(feature: object) -> tuple[str, str, str, str]:
        """feature から (品詞, 品詞細分類, 読み, 発音) を取り出す。

        fugashi の `Tagger` は UniDic 形式の属性オブジェクト、`GenericTagger` は
        IPADic の CSV（tuple）を返す。どちらでも同じ 4 項目に揃える。
        """
        if isinstance(feature, str):
            fields = feature.split(",")
        elif isinstance(feature, (tuple, list)):
            fields = [str(item) for item in feature]
        else:
            return (
                str(getattr(feature, "pos1", "") or ""),
                str(getattr(feature, "pos2", "") or ""),
                str(getattr(feature, "kana", "") or ""),
                str(getattr(feature, "pron", "") or ""),
            )
        pos1 = fields[0] if fields else ""
        pos2 = fields[1] if len(fields) > 1 else ""
        # IPADic（9 項目）: 0 品詞,1 細分類,2-3 *,4 活用型,5 活用形,6 原形,7 読み,8 発音
        if len(fields) >= 9:
            return pos1, pos2, fields[7], fields[8]
        # IPADic の未知語など短い並び（読みが無い）は空にして候補から外す。
        return pos1, pos2, "", ""

    def tokens(self, text: str) -> list[TokenReading]:
        tokens: list[TokenReading] = []
        encoded = text.encode("utf-8")
        byte_pos = 0  # GenericTagger は位置ではなくバイト長しか返さない
        for word in self._tagger(text):
            node_length = int(getattr(word, "length", 0) or 0)
            begin = int(getattr(word, "start", -1) or -1)
            end = int(getattr(word, "end", -1) or -1)
            if begin < 0 or end <= begin:
                # バイト長を文字位置へ直す（IPADic は UTF-8 で 3 バイト/文字が多い）。
                begin = len(encoded[:byte_pos].decode("utf-8", "replace"))
                end = len(encoded[: byte_pos + node_length].decode("utf-8", "replace"))
                surface = text[begin:end] or str(getattr(word, "surface", "") or "")
            else:
                surface = str(getattr(word, "surface", "") or "")
            byte_pos += node_length
            if not surface or begin < 0 or end <= begin:
                continue
            if not _KANJI_RE.search(surface):
                continue  # 漢字を含まない語は対象外（カタカナ・英数字の揺れを避ける）
            if surface in SKIP_UNKNOWN_WORDS:
                continue
            # 1 文字漢字（色・方・端など）は文脈で読みが変わるので候補から外す。
            if len(_KANJI_RE.findall(surface)) < 2 and len(surface) < 3:
                continue
            pos, pos_detail, kana, pron = self._fields(getattr(word, "feature", None))
            if pos and pos not in _CONTENT_POS:
                continue
            if pos_detail in _SKIP_POS_DETAIL:
                continue
            reading = normalize_reading(kana or pron)
            if not reading or not _KATAKANA_RE.match(reading):
                continue
            if len(reading) < 2:
                continue
            tokens.append(
                TokenReading(surface=surface, reading=reading, start=begin, end=end)
            )
        return tokens



class CompositeReference:
    """複数の読み参照（SudachiPy → IPADic）を 1 つにまとめる。

    同じ位置の語は**先に登録した参照を優先**する（既定は SudachiPy＝従来と同じ
    挙動）。IPADic は IPADic にしか無い語（固有名詞・複合名詞）を補う役目。
    """

    def __init__(self, references: list[object]) -> None:
        self.references = [ref for ref in references if ref is not None]
        self.names = [type(ref).__name__ for ref in self.references]

    def tokens(self, text: str) -> list[TokenReading]:
        merged: list[TokenReading] = []
        taken: list[tuple[int, int]] = []
        for reference in self.references:
            try:
                tokens = reference.tokens(text)  # type: ignore[attr-defined]
            except Exception:  # 参照の失敗で監査全体を止めない
                continue
            for token in tokens:
                if any(token.start < end and start < token.end for start, end in taken):
                    continue  # 先の参照が同じ範囲を持っている
                taken.append((token.start, token.end))
                merged.append(token)
        merged.sort(key=lambda item: item.start)
        return merged


def make_reference(
    use_sudachi: bool = True,
    ipadic_dir: str | Path | None = None,
    use_ipadic: bool = True,
) -> CompositeReference | None:
    """読みの参照を作る（SudachiPy・IPADic はどちらも任意依存）。

    どちらも使えなければ None（辞書に登録した語だけを監査する）。失敗は
    `[WARN]` を出して続行する（CI のランナーにはどちらも入っていない）。
    """
    references: list[object] = []
    if use_sudachi:
        try:
            references.append(SudachiReference())
            print("[INFO] SudachiPy を読みの参照に使います")
        except ImportError:
            print("[WARN] SudachiPy がありません（pip install sudachipy sudachidict_core）")
        except Exception as err:  # 辞書データの不整合など（監査自体は続ける）
            print(f"[WARN] SudachiPy を初期化できません（{type(err).__name__}）")
    if use_ipadic:
        dicdir = find_ipadic_dir(ipadic_dir)
        if dicdir is None:
            print(
                "[INFO] IPADic の辞書フォルダがありません"
                "（--ipadic-dir / 環境変数 IPADIC_DIR / リポジトリ直下 ipadic/）"
            )
        else:
            try:
                references.append(IpadicReference(dicdir))
                print(f"[INFO] IPADic を読みの参照に使います（{dicdir}）")
            except ImportError:
                print("[WARN] IPADic を使うには fugashi が要ります（pip install fugashi）")
            except Exception as err:  # 辞書の不整合・パス誤りなど
                print(f"[WARN] IPADic を初期化できません（{type(err).__name__}: {dicdir}）")
    if not references:
        return None
    return CompositeReference(references)


@dataclass(frozen=True)
class ReadingIssue:
    """1 行の中で見つかった読みの不一致。"""
    word: str
    expected: str
    actual: str
    kind: str  # "dictionary"（辞書語） / "unknown"（Sudachi の候補）
    start: int
    end: int


def _overlaps(start: int, end: int, spans: list[tuple[int, int, str, str]]) -> bool:
    return any(start < span_end and span_start < end for span_start, span_end, _, _ in spans)


def reading_found(expected: str, actual: str) -> bool:
    """期待する読みが実際のモーラに含まれるか。

    連濁だけの違い（カキ/ガキ、ツケ/ズケ）は誤読ではなく日本語の変化なので、
    **1 文字だけ濁らせた読み**も一致とみなす。濁音→清音（バイセン→ハイセン）
    は誤読の可能性が高いため許容しない。辞書に登録した語は exact で見たいので、
    呼び出し側でこの関数を使うかどうかを分ける。
    """
    if expected in actual:
        return True
    for index, char in enumerate(expected):
        voiced = _VOICE.get(ord(char), char)
        if voiced == char:
            continue
        if expected[:index] + voiced + expected[index + 1 :] in actual:
            return True
    return False


def audit_line(
    text: str,
    readings: dict[str, str],
    actual: str | list[str],
    reference: "CompositeReference | SudachiReference | None" = None,
) -> list[ReadingIssue]:
    """1 行の「期待する読み」と「VOICEVOX のモーラ」を比べる（I/O なし）。

    `actual` は `/audio_query` のアクセント句ごとのカナ列（list）を想定する。
    生の文字列を渡した場合は 1 つの句として正規化する。
    """
    if not text or not actual:
        return []
    actual_text = "".join(actual) if isinstance(actual, list) else normalize_reading(actual)
    if not actual_text:
        return []

    issues: list[ReadingIssue] = []
    spans = dictionary_spans(text, readings)

    # 1. 辞書に登録した語は、その読みが実際のモーラに含まれるか。
    for start, end, word, expected in spans:
        if expected not in actual_text:
            issues.append(
                ReadingIssue(
                    word=word,
                    expected=expected,
                    actual=actual_text,
                    kind="dictionary",
                    start=start,
                    end=end,
                )
            )

    # 2. 辞書に無い漢字語は SudachiPy の読みを候補にする。
    if reference is not None:
        for token in reference.tokens(text):
            if _overlaps(token.start, token.end, spans):
                continue  # 辞書語の範囲は 1. で見ている
            if token.surface in readings:
                continue  # 表記が辞書キーそのもの（部分一致は 1. の範囲で処理済み）
            if not reading_found(token.reading, actual_text):
                issues.append(
                    ReadingIssue(
                        word=token.surface,
                        expected=token.reading,
                        actual=actual_text,
                        kind="unknown",
                        start=token.start,
                        end=token.end,
                    )
                )
    return issues


@dataclass
class Candidate:
    """複数行にまたがる候補（同じ語・同じ期待読みをまとめる）。"""

    word: str
    expected: str
    actuals: list[str] = field(default_factory=list)
    kind: str = "unknown"
    count: int = 0
    first_line: int = 0
    sample: str = ""


def build_candidates(
    rows: list[tuple[int, str, list[ReadingIssue]]],
    limit: int = 200,
) -> list[Candidate]:
    """行ごとの issue を、語単位の候補へまとめる（出現回数の多い順）。"""
    grouped: dict[tuple[str, str, str], Candidate] = {}
    for line_index, text, issues in rows:
        for issue in issues:
            key = (issue.word, issue.expected, issue.kind)
            candidate = grouped.get(key)
            if candidate is None:
                candidate = Candidate(
                    word=issue.word,
                    expected=issue.expected,
                    actuals=[],
                    kind=issue.kind,
                    count=0,
                    first_line=line_index,
                    sample=text,
                )
                grouped[key] = candidate
            candidate.count += 1
            if issue.actual and issue.actual not in candidate.actuals and len(candidate.actuals) < 3:
                candidate.actuals.append(issue.actual)
    ordered = sorted(grouped.values(), key=lambda item: (-item.count, item.word))
    return ordered[:limit]


def merge_candidates(groups: list[list[Candidate]], limit: int = 200) -> list[Candidate]:
    """枠ごとの候補を語単位で統合する（複数枠の日次レポート用）。"""
    merged: dict[tuple[str, str, str], Candidate] = {}
    for group in groups:
        for item in group:
            key = (item.word, item.expected, item.kind)
            existing = merged.get(key)
            if existing is None:
                merged[key] = Candidate(
                    word=item.word,
                    expected=item.expected,
                    actuals=list(item.actuals),
                    kind=item.kind,
                    count=item.count,
                    first_line=item.first_line,
                    sample=item.sample,
                )
                continue
            existing.count += item.count
            for actual in item.actuals:
                if actual not in existing.actuals and len(existing.actuals) < 3:
                    existing.actuals.append(actual)
    ordered = sorted(merged.values(), key=lambda item: (-item.count, item.word))
    return ordered[: max(0, limit)]


def query_moras(engine: str, speaker: int, text: str, timeout: float = 60.0) -> list[str]:
    """VOICEVOX の `/audio_query` を叩き、アクセント句ごとのカナ列を返す。"""
    url = f"{engine.rstrip('/')}/audio_query?speaker={speaker}&text={quote(text)}"
    query = http_json(url, method="POST", raw_body=b"", timeout=timeout)
    return extract_mora_phrases(query)


def engine_available(engine: str, timeout: float = 3.0) -> bool:
    """VOICEVOX ENGINE に到達できるか（`/version` を 1 回だけ叩く）。"""
    url = (engine or "").strip()
    if not url:
        return False
    try:
        version = http_json(f"{url.rstrip('/')}/version", timeout=timeout)
    except (GenerateError, OSError):
        return False
    return bool(version)


def suggested_readings(candidates: list[Candidate]) -> dict[str, str]:
    """辞書へ足す候補のうち、読みが 1 つに定まるものだけを JSON 用に返す。

    同じ語に複数の読み候補が出た場合は、どれが正しいか機械では決められない
    ため含めない（人が聞いて決める）。文脈で読みが変わる語（SKIP_UNKNOWN_WORDS）
    も、辞書へ固定すると別の文脈で誤読するため含めない。
    """
    grouped: dict[str, set[str]] = {}
    for item in candidates:
        if item.kind != "unknown":
            continue
        if not item.word or item.word in DEFAULT_READINGS or item.word in SKIP_UNKNOWN_WORDS:
            continue
        grouped.setdefault(item.word, set()).add(item.expected)
    return {word: next(iter(readings)) for word, readings in grouped.items() if len(readings) == 1}


def build_voicevox_dict(
    readings: dict[str, str],
    *,
    word_type: str = VV_DICT_WORD_TYPE,
    accent_type: int = VV_DICT_ACCENT_TYPE,
    priority: int = VV_DICT_PRIORITY,
) -> tuple[dict[str, dict], list[str]]:
    """読み辞書を VOICEVOX のユーザー辞書（JSON）へ書き出せる形にする。

    戻り値は `({uuid: {word, pronunciation, accent_type, word_type, priority}}, 除外した語)`。
    VOICEVOX の `pronunciation` はカタカナのみ（中黒・ひらがな・記号は不可）なので、
    条件を満たさない語は除外して呼び出し側に返す（黙って落とさない）。

    1 文字の語（鞄など）も書き出す。VOICEVOX のユーザー辞書は「語」単位で一致する
    ため、`apply_readings` の 1 文字キー（誤爆しやすいので D1 では受け付けない）とは
    事情が違い、既定辞書に入れてある語は同じように効かせたい。
    """
    entries: dict[str, dict] = {}
    skipped: list[str] = []
    for word in sorted(readings or {}):
        text = str(word or "").strip()
        pronunciation = to_katakana(str((readings or {}).get(word) or "")).strip()
        if not text or not _VV_PRONUNCIATION_RE.match(pronunciation):
            skipped.append(text or str(word))
            continue
        entry_id = str(uuid.uuid5(VV_DICT_NAMESPACE, text))
        entries[entry_id] = {
            "word": text,
            "pronunciation": pronunciation,
            "accent_type": int(accent_type),
            "word_type": word_type,
            "priority": int(priority),
        }
    return entries, skipped


def write_voicevox_dict(
    path: Path,
    readings: dict[str, str],
    **kwargs: object,
) -> dict:
    """VOICEVOX のユーザー辞書 JSON を書き出す（`{uuid: {...}}` の 1 ファイル）。"""
    entries, skipped = build_voicevox_dict(readings, **kwargs)  # type: ignore[arg-type]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(entries, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"path": path, "entries": len(entries), "skipped": skipped}


def _format_markdown(report: dict) -> str:
    candidates = report.get("candidates") or []
    header = [
        "# VOICEVOX 読み監査",
        "",
        f"- 枠: `{report.get('slot')}`",
        f"- 実行: {report.get('generatedAt')}",
        f"- 行数: {report.get('lines')} / 照合: {report.get('checked')}"
        f" / 読みなし: {report.get('skipped', 0)}",
        f"- 候補: {len(candidates)} 語",
        "",
    ]
    if report.get("errors"):
        header.append(f"- クエリ失敗: {len(report['errors'])} 行（JSON の errors を参照）")
        header.append("")
    if not candidates:
        header.append("読みの不一致は見つかりませんでした。")
        return "\n".join(header) + "\n"

    lines = [
        "| 語 | 期待 | 実際（候補） | 種別 | 回数 | 行 |",
        "|---|---|---|---|---:|---:|",
    ]
    for item in candidates:
        actuals = " / ".join(item.get("actuals") or []) or "-"
        lines.append(
            f"| {item.get('word')} | {item.get('expected')} | {actuals} | {item.get('kind')} | "
            f"{item.get('count')} | {int(item.get('firstLine') or 0) + 1} |"
        )
    lines.append("")
    lines.append("> これは候補です。聞いて確認した語だけを D1 `tts_readings` へ追加してください。")
    return "\n".join(header + lines) + "\n"


# =========================================================
# 枠（台本）単位の照合
# =========================================================


@dataclass
class SlotAudit:
    """1 枠ぶんの照合結果。"""

    lines: int = 0
    checked: int = 0
    skipped: int = 0
    rows: list[tuple[int, str, list[ReadingIssue]]] = field(default_factory=list)
    errors: list[dict] = field(default_factory=list)


def script_lines(script: dict) -> list[dict]:
    """台本（`/internal/slot-script` の応答）から lines を取り出す。

    応答はトップレベルと `meta.lines` の両方に同じ配列を持つ（どちらでも動く）。
    """
    lines = script.get("lines")
    if not isinstance(lines, list):
        meta = script.get("meta") if isinstance(script.get("meta"), dict) else {}
        lines = meta.get("lines")
    if not isinstance(lines, list):
        return []
    return [line for line in lines if isinstance(line, dict)]


def audit_script(
    slot: str,
    script: dict,
    readings: dict[str, str],
    engine: str,
    reference: "CompositeReference | SudachiReference | None" = None,
    limit: int = 0,
) -> SlotAudit:
    """1 枠ぶんの台本を VOICEVOX のモーラと照合する。

    ネットワーク（`/audio_query`）を使うが、SudachiPy は任意（`reference`）。
    """
    lines = script_lines(script)
    voices = script.get("voices") if isinstance(script.get("voices"), dict) else {}
    target = lines[:limit] if limit else lines
    result = SlotAudit(lines=len(target))

    for index, line in enumerate(target):
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        spoken = apply_readings(text, readings)
        if not _READABLE_RE.search(spoken):
            result.skipped += 1  # 「……。」「……」など、読みを持たない行
            continue
        voice = voices.get(str(line.get("speaker_id"))) or {}
        speaker = int(to_float(voice.get("speakerId"), 0))
        try:
            actual = query_moras(engine, speaker, spoken)
        except GenerateError as err:
            result.errors.append(
                {"slot": slot, "line": index + 1, "code": err.code, "detail": err.detail}
            )
            continue
        if not actual:
            result.errors.append(
                {"slot": slot, "line": index + 1, "code": "empty_moras", "detail": spoken}
            )
            continue
        result.checked += 1
        issues = audit_line(text, readings, actual, reference)
        if issues:
            result.rows.append((index, text, issues))
        if result.checked % 100 == 0:
            print(f"[INFO] slot={slot} stage=audit progress={result.checked}/{len(target)}")
    return result


def audit_slots(
    scripts: dict[str, dict | None],
    readings: dict[str, str],
    engine: str,
    reference: "CompositeReference | SudachiReference | None" = None,
    limit: int = 0,
) -> dict:
    """複数枠をまとめて監査し、候補を語単位で統合する（日次レポート用）。"""
    groups: list[list[Candidate]] = []
    errors: list[dict] = []
    audited: list[str] = []
    checked = skipped = 0

    for slot in sorted(scripts):
        script = scripts.get(slot)
        if not isinstance(script, dict):
            continue
        result = audit_script(slot, script, readings, engine, reference, limit)
        checked += result.checked
        skipped += result.skipped
        errors.extend(result.errors)
        if result.checked:
            audited.append(slot)
        groups.append(build_candidates(result.rows))

    candidates = merge_candidates(groups)
    return {
        "slots": audited,
        "checked": checked,
        "skipped": skipped,
        "errors": errors,
        "candidates": candidates,
        "suggestedReadings": suggested_readings(candidates),
    }


def check_pinned_readings(
    lines: list[dict],
    pinned: dict[str, str],
    reference: "CompositeReference | SudachiReference | IpadicReference | None" = None,
    limit: int = 40,
) -> list[dict]:
    """辞書に固定した読みと、参照辞書（SudachiPy / IPADic）の読みの食い違いを集める。

    `pinned` は `{"焙煎": "バイセン", ...}`（`DEFAULT_READINGS` ＋ D1 の上書き）。
    IPADic を「候補出し」だけでなく**固定済みの読みの裏取り**にも使うための機能。

    参照辞書は語の切り方が違うので、**固定した語が 1 トークンとして現れた箇所だけ**を
    比べる（部分一致から読みを推測しない）。戻り値は
    `{"word", "pinned", "reference", "count", "t"}` の一覧（出現回数が多い順、
    本文は含めない＝ログに出しても台詞が漏れない）。
    """
    if not pinned or reference is None:
        return []
    keys = sorted((key for key in pinned if key), key=len, reverse=True)
    if not keys:
        return []
    rows: dict[tuple[str, str, str], dict] = {}
    for index, line in enumerate(lines):
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        try:
            tokens = {token.surface: token.reading for token in reference.tokens(text)}
        except Exception:  # 参照の失敗で検査を止めない
            continue
        for key in keys:
            if key not in text or key not in tokens:
                continue
            expected = normalize_reading(pinned[key])
            actual = normalize_reading(tokens[key])
            if not expected or not actual or expected == actual:
                continue
            row = rows.setdefault(
                (key, pinned[key], tokens[key]),
                {
                    "word": key,
                    "pinned": pinned[key],
                    "reference": tokens[key],
                    "count": 0,
                    "t": [],
                },
            )
            row["count"] += 1
            if len(row["t"]) < 3:
                row["t"].append(index)
    found = sorted(rows.values(), key=lambda item: (-int(item["count"]), str(item["word"])))
    return found[:limit] if limit else found


def run_check_pins(args: argparse.Namespace) -> int:
    """`--check-pins`: 台本を取得し、固定読みと参照辞書の食い違いだけを報告する。

    VOICEVOX（`/audio_query`）は使わない。ネットワークは台本の取得だけ。
    """
    slot = str(args.slot or "").strip()
    if not SLOT_RE.match(slot):
        print("[ERROR] --slot は YYYY-MM-DDTHH:00 形式で指定してください", file=sys.stderr)
        return 2
    load_dotenv(REPO_ROOT / ".env")
    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] 設定不足: {err.code} {err.detail}", file=sys.stderr)
        return 2

    reference = make_reference(
        use_sudachi=not args.no_sudachi,
        ipadic_dir=getattr(args, "ipadic_dir", None),
        use_ipadic=not getattr(args, "no_ipadic", False),
    )
    if reference is None:
        print("[WARN] 参照できる辞書がありません（--ipadic-dir か SudachiPy が必要）")
        return 1

    api = InternalApi(site, token)
    try:
        data = api.post("slot-script", {"slot": slot}, timeout=90.0)
    except GenerateError as err:
        print(f"[ERROR] 台本を取得できません: {err.code} {err.detail}", file=sys.stderr)
        return 1
    if data.get("ok") is False:
        print(f"[ERROR] 台本がありません: {data.get('error')}", file=sys.stderr)
        return 1
    lines = script_lines(data)
    if not lines:
        print("[ERROR] 台本に lines がありません", file=sys.stderr)
        return 1

    pinned = merge_readings(data.get("readings"))
    conflicts = check_pinned_readings(lines, pinned, reference, limit=args.max_candidates)
    words = {str(item["word"]) for item in conflicts}
    print(
        f"[INFO] slot={slot} stage=check-pins pinned={len(pinned)}"
        f" conflicts={len(conflicts)} words={len(words)}"
        f" references={','.join(getattr(reference, 'names', []) or [])}"
    )
    for item in conflicts:
        print(
            f"[INFO] pin word={item['word']} pinned={item['pinned']}"
            f" reference={item['reference']} count={item['count']} t={item['t']}"
        )
    if not conflicts:
        print("[INFO] 固定読みと参照辞書の食い違いはありません")
    return 0


def write_dict(
    path: str | Path,
    readings: dict[str, str],
    *,
    priority: int = VV_DICT_PRIORITY,
    accent_type: int = VV_DICT_ACCENT_TYPE,
) -> dict:
    """VOICEVOX のユーザー辞書 JSON を書き、件数をログに出す。

    `priority` / `accent_type` は ENGINE の GUI で単語ごとに直す前提の初期値。
    登録した語が ENGINE の内蔵辞書に負けるときは `--dict-priority 8` のように
    高めにして書き出し直す（VOICEVOX の priority は 0〜10）。
    """
    written = write_voicevox_dict(
        Path(path), readings, priority=priority, accent_type=accent_type
    )
    print(
        f"[INFO] stage=export voicevox_user_dict={written['path']}"
        f" entries={written['entries']} skipped={len(written['skipped'])}"
        f" priority={priority} accent_type={accent_type}"
    )
    for word in written["skipped"][:10]:
        print(f"[WARN] 書き出せない語: {word}（読みがカタカナでない）")
    return written


def run_export_only(args: argparse.Namespace) -> int:
    """`--slot` を付けずに、既定の読み辞書だけを書き出す。"""
    load_dotenv(REPO_ROOT / ".env")
    readings = merge_readings()
    print(f"[INFO] stage=export source=default readings={len(readings)}")
    print(
        "[INFO] D1 の tts_readings も含めるには --slot を併用してください"
        "（台本の応答に含まれる読みを使います）"
    )
    write_dict(
        args.export_dict,
        readings,
        priority=args.dict_priority,
        accent_type=args.dict_accent_type,
    )
    return 0



def run_audit(args: argparse.Namespace) -> int:
    slot = str(args.slot or "").strip()
    if not SLOT_RE.match(slot):
        print("[ERROR] --slot は YYYY-MM-DDTHH:00 形式で指定してください", file=sys.stderr)
        return 2

    load_dotenv(REPO_ROOT / ".env")
    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] 設定不足: {err.code} {err.detail}", file=sys.stderr)
        return 2
    engine = args.voicevox_url or env("VOICEVOX_ENGINE_URL", "http://127.0.0.1:50021")

    print(f"[INFO] slot={slot} stage=archive site={site}")
    api = InternalApi(site, token)
    try:
        data = api.post("slot-script", {"slot": slot}, timeout=90.0)
    except GenerateError as err:
        print(f"[ERROR] 台本を取得できません: {err.code} {err.detail}", file=sys.stderr)
        return 1
    if data.get("ok") is False:
        print(f"[ERROR] 台本がありません: {data.get('error')}", file=sys.stderr)
        return 1

    if not script_lines(data):
        print("[ERROR] 台本に lines がありません", file=sys.stderr)
        return 1
    readings = merge_readings(data.get("readings"))

    reference: "CompositeReference | SudachiReference | None" = None
    reference = make_reference(
        use_sudachi=not args.no_sudachi,
        ipadic_dir=getattr(args, "ipadic_dir", None),
        use_ipadic=not getattr(args, "no_ipadic", False),
    )
    if reference is None:
        print("[WARN] 参照できる辞書がありません。辞書に登録済みの語だけを監査します")
    elif getattr(args, "no_sudachi", False):
        print("[INFO] SudachiPy を使わず、登録済みの辞書語と IPADic で監査します")

    limit = max(0, int(args.limit or 0))
    audited = audit_script(slot, data, readings, engine, reference, limit)
    rows = audited.rows
    errors = audited.errors
    checked = audited.checked
    skipped = audited.skipped

    if checked == 0:
        print(
            "[ERROR] 1 行も照合できませんでした（VOICEVOX の起動・URL を確認してください）",
            file=sys.stderr,
        )
        return 1

    candidates = build_candidates(rows, limit=max(0, int(args.max_candidates or 200)))
    suggestions = suggested_readings(candidates)
    report = {
        "slot": slot,
        "generatedAt": datetime.datetime.now(JST).isoformat(timespec="seconds"),
        "engine": engine,
        "lines": audited.lines,
        "checked": checked,
        "skipped": skipped,
        "errors": errors,
        "suggestedReadings": suggestions,
        "candidates": [
            {
                "word": item.word,
                "expected": item.expected,
                "actuals": item.actuals,
                "kind": item.kind,
                "count": item.count,
                "firstLine": item.first_line,
                "sample": item.sample,
            }
            for item in candidates
        ],
    }

    out_dir = Path(args.out_dir) if args.out_dir else DEFAULT_OUT_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = slot.replace(":", "-")
    json_path = out_dir / f"{stem}.json"
    md_path = out_dir / f"{stem}.md"
    suggest_path = out_dir / f"{stem}.suggested.json"
    json_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    md_path.write_text(_format_markdown(report), encoding="utf-8")
    suggest_path.write_text(
        json.dumps(suggestions, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(
        f"[INFO] slot={slot} stage=audit checked={checked}/{audited.lines} skipped={skipped}"
        f" candidates={len(candidates)} suggested={len(suggestions)} errors={len(errors)}"
    )
    print(f"[INFO] report json={json_path}")
    print(f"[INFO] report md={md_path}")
    print(f"[INFO] suggested readings={suggest_path}（人が確認してから D1 へ）")
    if getattr(args, "export_dict", None):
        write_dict(
            args.export_dict,
            readings,
            priority=args.dict_priority,
            accent_type=args.dict_accent_type,
        )
    for item in candidates[:10]:
        print(
            f"[CANDIDATE] {item.word} expected={item.expected}"
            f" actual={'/'.join(item.actuals[:2]) or '-'} count={item.count}"
            f" kind={item.kind} line={item.first_line + 1}"
        )
    return 0


def self_test() -> int:
    """ネットワーク・SudachiPy なしで動く純粋関数の検証。"""
    failed = 0

    # 手元の `.env`（IPADIC_DIR / MECABRC）で結果が変わらないよう、辞書の探索は
    # 環境変数を外した状態で検証する（CI と同じ条件にする）。
    saved_env = {key: os.environ.get(key) for key in ("IPADIC_DIR", "MECABRC")}
    for key in saved_env:
        os.environ.pop(key, None)

    def check(label: str, actual: object, expected: object) -> None:
        nonlocal failed
        if actual == expected:
            print(f"[OK] {label} = {actual}")
        else:
            failed += 1
            print(f"[NG] {label}: actual={actual!r} expected={expected!r}")

    query = {
        "accent_phrases": [
            {"moras": [{"text": "バ"}, {"text": "イ"}, {"text": "セ"}, {"text": "ン"}]},
            {"moras": [{"text": "ヲ"}]},
        ]
    }
    check("mora reading", extract_mora_reading(query), "バイセンオ")
    check("mora phrases", extract_mora_phrases(query), ["バイセン", "オ"])
    check(
        "mora keeps phrase boundary",
        extract_mora_phrases(
            {
                "accent_phrases": [
                    {"moras": [{"text": "コ"}, {"text": "レ"}]},
                    {"moras": [{"text": "イ"}, {"text": "ツ"}]},
                ]
            }
        ),
        ["コレ", "イツ"],
    )
    check("normalize reading", normalize_reading("ばいせん。"), "バイセン")
    check("normalize long vowel", normalize_reading("コーヒー"), "コオヒイ")
    check("normalize オウ", normalize_reading("コウコウ"), "コオコオ")
    check("normalize エイ", normalize_reading("セイフク"), "セエフク")
    check("normalize across punctuation", normalize_reading("これ、いつ"), "コレイツ")
    check("normalize small yo", normalize_reading("キョウ"), "キョオ")
    check("normalize dakuon", normalize_reading("きづい"), "キズイ")
    check("punct-only line is skipped", bool(_READABLE_RE.search("……。")), False)
    check("dialogue line is readable", bool(_READABLE_RE.search("おはよう")), True)

    captured: dict[str, str] = {}

    def fake_http_json(url: str, **kwargs: object) -> dict:
        captured["url"] = url
        return query

    original_http_json = globals()["http_json"]
    globals()["http_json"] = fake_http_json
    try:
        check("query moras", query_moras("http://engine", 1, "珈琲"), ["バイセン", "オ"])
        check("query encodes text", "%E7%8F%88%E7%90%B2" in captured.get("url", ""), True)
    finally:
        globals()["http_json"] = original_http_json

    check("rendaku match", reading_found("カキゴコチ", "ペンガキゴコチ"), True)
    check("rendaku match 2", reading_found("モリツケ", "モリズケ"), True)
    check("devoicing mismatch", reading_found("バイセン", "ハイセン"), False)
    check("genuine mismatch", reading_found("イコッ", "ジャアクダリコッカ"), False)

    check(
        "dictionary span longest",
        dictionary_spans("珈琲店の珈琲", {"珈琲": "コーヒー", "珈琲店": "コーヒーテン"}),
        [(0, 3, "珈琲店", "コオヒイテン"), (4, 6, "珈琲", "コオヒイ")],
    )

    class FakeReference:
        def tokens(self, text: str) -> list[TokenReading]:
            if "焙煎" in text:
                start = text.index("焙煎")
                return [TokenReading("焙煎", "バイセン", start, start + 2)]
            return []

    # 辞書の読みが実際のモーラに無い → dictionary 候補
    issues = audit_line("珈琲を淹れる", {"珈琲": "コーヒー", "淹れる": "イレル"}, "カヒーヲイレル")
    check("dictionary mismatch", [(item.word, item.kind) for item in issues], [("珈琲", "dictionary")])

    # 実際の既定辞書でも、焙煎の誤読（ハイセン）を拾える
    issues = audit_line("焙煎した珈琲", DEFAULT_READINGS, ["ハイセンヲシタコオヒイ"])
    check("default dictionary catches", [(item.word, item.kind) for item in issues], [("焙煎", "dictionary")])
    issues = audit_line("焙煎した珈琲", DEFAULT_READINGS, ["バイセンヲシタコオヒイ"])
    check("default dictionary no false positive", issues, [])

    # アクセント句の境界をまたぐ語でも、カナが一致していれば候補にしない
    check(
        "phrase boundary no false positive",
        audit_line("これ、いつ", {"これ": "コレ", "いつ": "イツ"}, ["コレ", "イツ"]),
        [],
    )
    check(
        "long vowel dictionary match",
        audit_line("珈琲", {"珈琲": "コーヒー"}, ["コオ", "ヒイ"]),
        [],
    )

    # 辞書に無い語を Sudachi の読みと比較 → unknown 候補
    issues = audit_line("焙煎した珈琲", {"珈琲": "コーヒー"}, "ハイセンヲシタコーヒー", FakeReference())
    check("unknown mismatch", [(item.word, item.kind) for item in issues], [("焙煎", "unknown")])

    # 一致していれば候補なし
    issues = audit_line("焙煎した珈琲", {"珈琲": "コーヒー"}, "バイセンヲシタコーヒー", FakeReference())
    check("no issue", issues, [])

    rows = [
        (
            0,
            "焙煎した珈琲",
            audit_line("焙煎した珈琲", {"珈琲": "コーヒー"}, "ハイセンヲシタコーヒー", FakeReference()),
        ),
        (1, "焙煎は難しい", audit_line("焙煎は難しい", {}, "ハイセンハムズカシイ", FakeReference())),
    ]
    candidates = build_candidates(rows)
    check("candidate count", [(item.word, item.count) for item in candidates], [("焙煎", 2)])
    check(
        "suggested readings",
        suggested_readings([Candidate("行こっ", "イコッ", kind="unknown")]),
        {"行こっ": "イコッ"},
    )
    check(
        "context-dependent word is not suggested",
        suggested_readings([Candidate("明日", "アス", kind="unknown")]),
        {},
    )
    check(
        "ambiguous reading is not suggested",
        suggested_readings(
            [
                Candidate("行こっ", "イコッ", kind="unknown"),
                Candidate("行こっ", "イコオ", kind="unknown"),
            ]
        ),
        {},
    )

    # 学習状況（辞書カバレッジ・読みが未固定の箇所）
    check(
        "polyphonic kanji",
        polyphonic_kanji({"行方": "ユクエ", "行こ": "イコ"}),
        {"行": ["イ", "ユ"]},
    )
    check("monophonic kanji", polyphonic_kanji({"焙煎": "バイセン"}), {})
    unpinned = polyphonic_kanji({"行方": "ユクエ", "行こ": "イコ"})
    check(
        "unpinned form",
        unpinned_forms("そろそろ行こっか", {"行方": "ユクエ"}, unpinned),
        ["行こっか"],
    )
    check(
        "pinned form is not reported",
        unpinned_forms("そろそろ行こっか", DEFAULT_READINGS),
        [],
    )
    check(
        "compound kanji is not reported",
        unpinned_forms("銀行に寄ってから流行の店へ", DEFAULT_READINGS),
        [],
    )
    check(
        "count unpinned",
        [item["form"] for item in count_unpinned(["行ってきます", "行ってきます"], DEFAULT_READINGS)],
        ["行ってきます"],
    )
    usage = dictionary_usage(["珈琲を淹れる", "焙煎した珈琲"], DEFAULT_READINGS)
    check("dictionary usage hits", (usage["usedWords"], usage["hits"]), (3, 4))
    check("dictionary usage unused", usage["unused"], len(DEFAULT_READINGS) - 3)

    # VOICEVOX のユーザー辞書（JSON）への書き出し
    entries, skipped = build_voicevox_dict({"珈琲": "コーヒー", "焙煎": "ばいせん", "鞄": "カバン"})
    check("voicevox dict entries", len(entries), 3)
    check("voicevox dict skipped", skipped, [])
    first = entries[str(uuid.uuid5(VV_DICT_NAMESPACE, "珈琲"))]
    check(
        "voicevox dict shape",
        (first["word"], first["pronunciation"], first["word_type"], first["priority"]),
        ("珈琲", "コーヒー", "COMMON_NOUN", 5),
    )
    check(
        "voicevox dict keeps 1 char word",
        entries[str(uuid.uuid5(VV_DICT_NAMESPACE, "鞄"))]["pronunciation"],
        "カバン",
    )
    check(
        "voicevox dict rejects hiragana value",
        build_voicevox_dict({"珈琲": "こーひー"})[0][str(uuid.uuid5(VV_DICT_NAMESPACE, "珈琲"))][
            "pronunciation"
        ],
        "コーヒー",
    )
    check("voicevox dict rejects symbols", build_voicevox_dict({"珈琲": "コ・ヒ"})[1], ["珈琲"])
    check("voicevox dict rejects empty word", build_voicevox_dict({"": "カバン"})[1], [""])
    # 単語優先度・アクセント位置は書き出し時に変えられる（ENGINE で負ける語を優先する）
    tuned_id = str(uuid.uuid5(VV_DICT_NAMESPACE, "珈琲"))
    tuned, _ = build_voicevox_dict({"珈琲": "コーヒー"}, priority=8, accent_type=0)
    check(
        "voicevox dict priority override",
        (tuned[tuned_id]["priority"], tuned[tuned_id]["accent_type"]),
        (8, 0),
    )

    merged_groups = merge_candidates(
        [
            [Candidate("焙煎", "バイセン", ["ハイセン"], "unknown", 2, 0, "a")],
            [Candidate("焙煎", "バイセン", ["ハイセン", "バイセン"], "unknown", 3, 0, "b")],
        ]
    )
    check("merge candidates", [(item.word, item.count) for item in merged_groups], [("焙煎", 5)])

    # IPADic（YukkuriMovieMaker_ipadic の考え方）を読みの第 2 基準として使う。
    # 辞書フォルダの判定はファイルの有無だけなので、fugashi 無しでも検証できる。
    check("ipadic dir 無しは None", find_ipadic_dir(REPO_ROOT / "no-such-ipadic"), None)
    with tempfile.TemporaryDirectory() as tmp:
        partial = Path(tmp) / "partial"
        partial.mkdir()
        (partial / "sys.dic").write_bytes(b"")
        check("ipadic dir 不完全なら None", find_ipadic_dir(partial), None)
        full = Path(tmp) / "full"
        full.mkdir()
        for name in IPADIC_REQUIRED_FILES:
            (full / name).write_bytes(b"")
        check("ipadic dir 一式なら Path", find_ipadic_dir(full), full)
        check(
            "ipadic dir 明示指定が最優先",
            find_ipadic_dir(full),
            full,
        )
    check(
        "make_reference 参照なしは None",
        make_reference(use_sudachi=False, ipadic_dir=REPO_ROOT / "no-such-ipadic"),
        None,
    )

    class _FakeReference:
        """`tokens()` だけを持つ偽の参照（CompositeReference の検証用）。"""

        def __init__(self, rows: list[TokenReading], broken: bool = False) -> None:
            self._rows = rows
            self._broken = broken

        def tokens(self, text: str) -> list[TokenReading]:
            if self._broken:
                raise RuntimeError("broken reference")
            return list(self._rows)

    first = _FakeReference([TokenReading("珈琲", "コーヒー", 0, 2)])
    second = _FakeReference(
        [
            TokenReading("珈琲", "コーヒー", 0, 2),
            TokenReading("焙煎", "バイセン", 3, 5),
        ]
    )
    composite = CompositeReference([first, second, _FakeReference([], broken=True)])
    check(
        "composite 同じ位置は先の参照を優先",
        [(token.surface, token.start) for token in composite.tokens("珈琲と焙煎")],
        [("珈琲", 0), ("焙煎", 3)],
    )
    check(
        "composite 壊れた参照は飛ばす",
        [(token.surface) for token in composite.tokens("珈琲と焙煎")],
        ["珈琲", "焙煎"],
    )
    check(
        "composite 参照名",
        composite.names,
        ["_FakeReference", "_FakeReference", "_FakeReference"],
    )

    # 固定読みと参照辞書の食い違い（--check-pins の中身）。
    # IPADic を候補出しだけでなく「固定済みの読みの裏取り」に使う部分。
    pin_reference = _FakeReference(
        [
            TokenReading("珈琲", "コーヒー", 0, 2),
            TokenReading("焙煎", "ハイセン", 3, 5),
            TokenReading("宝物", "タカラモノ", 6, 8),
        ]
    )
    pin_lines = [
        {"text": "珈琲と焙煎"},
        {"text": "焙煎は宝物"},
        {"text": ""},
        {"text": "……。"},
    ]
    pins = {"珈琲": "コーヒー", "焙煎": "バイセン", "宝物": "ホウモツ"}
    conflicts = check_pinned_readings(pin_lines, pins, pin_reference)
    check(
        "check-pins 食い違いだけを返す",
        [(item["word"], item["pinned"], item["reference"], item["count"]) for item in conflicts],
        [("焙煎", "バイセン", "ハイセン", 2), ("宝物", "ホウモツ", "タカラモノ", 1)],
    )
    check(
        "check-pins 長音と濁りの揺れは一致扱い",
        check_pinned_readings(
            [{"text": "珈琲"}], {"珈琲": "コーヒー"}, _FakeReference([TokenReading("珈琲", "コオヒイ", 0, 2)])
        ),
        [],
    )
    check(
        "check-pins 参照が壊れていても落ちない",
        check_pinned_readings([{"text": "焙煎"}], pins, _FakeReference([], broken=True)),
        [],
    )
    check("check-pins 参照なしは空", check_pinned_readings([{"text": "焙煎"}], pins, None), [])

    for key, value in saved_env.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value

    if failed:
        print(f"\n{failed} 件の NG")
        return 1
    print("\nall reading audit checks passed")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="VOICEVOX の読み監査（モーラ照合）")
    parser.add_argument("--slot", help="対象枠（YYYY-MM-DDTHH:00）")
    parser.add_argument("--site-base-url", help="SITE_BASE_URL の上書き")
    parser.add_argument("--voicevox-url", help="VOICEVOX ENGINE の URL")
    parser.add_argument("--limit", type=int, default=0, help="先頭 N 行だけ監査（0=全部）")
    parser.add_argument("--max-candidates", type=int, default=200, help="候補の最大件数")
    parser.add_argument("--out-dir", help="レポートの出力先（既定 .tmp/readings）")
    parser.add_argument("--no-sudachi", action="store_true", help="SudachiPy を使わない")
    parser.add_argument(
        "--ipadic-dir",
        help="IPADic の辞書フォルダ（sys.dic 等）。既定は環境変数 IPADIC_DIR / リポジトリ直下 ipadic/",
    )
    parser.add_argument("--no-ipadic", action="store_true", help="IPADic を使わない")
    parser.add_argument(
        "--check-pins",
        action="store_true",
        help="固定した読み（DEFAULT_READINGS / tts_readings）と参照辞書の食い違いだけを報告する",
    )
    parser.add_argument(
        "--export-dict",
        nargs="?",
        const=str(DEFAULT_OUT_DIR / "voicevox-user_dict.json"),
        help="VOICEVOX のユーザー辞書 JSON を書き出す（既定 .tmp/readings/voicevox-user_dict.json）",
    )
    parser.add_argument(
        "--dict-priority",
        type=int,
        default=VV_DICT_PRIORITY,
        help=f"書き出すユーザー辞書の単語優先度（0〜10・既定 {VV_DICT_PRIORITY}）",
    )
    parser.add_argument(
        "--dict-accent-type",
        type=int,
        default=VV_DICT_ACCENT_TYPE,
        help=f"書き出すユーザー辞書のアクセント位置（既定 {VV_DICT_ACCENT_TYPE}。GUI で直す前提）",
    )
    parser.add_argument("--self-test", action="store_true", help="ネットワークなしの検証")
    args = parser.parse_args()
    if not 0 <= args.dict_priority <= 10:
        parser.error("--dict-priority は 0〜10 で指定してください")
    if not 0 <= args.dict_accent_type <= 100:
        parser.error("--dict-accent-type は 0〜100 で指定してください")
    if args.self_test:
        return self_test()
    # 手元の `.env` の IPADIC_DIR / MECABRC / VOICEVOX_ENGINE_URL を効かせる
    # （--self-test は環境変数に左右されないよう、ここより前で return している）。
    load_dotenv(REPO_ROOT / ".env")
    if not args.slot:
        if args.export_dict:
            return run_export_only(args)
        parser.error("--slot か --export-dict か --self-test を指定してください")
    if args.check_pins:
        return run_check_pins(args)
    return run_audit(args)


if __name__ == "__main__":
    raise SystemExit(main())
