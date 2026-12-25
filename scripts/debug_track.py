#!/usr/bin/env python3
"""scripts/debug_track.py — デバッグ（収録）用の台本とボイスオーバーを、本番と別系統で作る。

本番の枠（`broadcast_logs` / `slot_scripts` / `audio/{slot}.mp3`）には**触らない**。
作ったものは R2 の `debug/{id}/track.json` と `debug/{id}/voice.mp3` に置かれ、
プレイヤーは `?debug=1&track=<id>` でそれを読む（`/api/debug-track`）。

    python scripts/debug_track.py scenario [--minutes 30] [--members 2] [--theme "…"]
        … Gemini で台本を作り、テキスト（`.tmp/debug/<日時>/scenario.txt`）に出す
    python scripts/debug_track.py voice --text-file .tmp/debug/<日時>/scenario.txt
        … テキストを読み、VOICEVOX で声を作って公開する（id を返す）
    python scripts/debug_track.py scenario --prompt-file .tmp/debug/prompt.txt
        … D1 の base_prompt を使わず、**貼り付けたプロンプト**（直置き）で作る
    python scripts/debug_track.py scenario --queue [--queue-lines 100]
        … 完全キュー型。秒数・タイムコードを書かせず、1 ブロック（既定 100 行・
          約 11 分）を書く（時間分割・ショート・追記なし。話し手は 2 人）
    python scripts/debug_track.py scenario --cast plain_woman,calm_woman
        … 登場させる人を話者 ID で指定する（その人だけが出演。`--members` より優先）
    python scripts/debug_track.py scenario --scenario-file .tmp/debug/mine.txt
        … 自作シナリオを下敷きにして書き直す（プロンプトの【下敷きの台本】へ渡す）。
          台本に `cast: 名前(plain_woman)` のように id が書いてあれば、その id を
          キャストに使う（`--cast` を指定したときはそちらが優先）
    python scripts/debug_track.py scenario --scenario-file mine.txt --scenario-mode verbatim
        … 自作シナリオを**一字一句そのまま**本番用の台本にする（AI を使わない）。
          行の追加・削除・言い換えはしない（時刻だけ本番と同じ割り当てにする）。
          書き出し形式（`cast: 名前(id)` ＋ `名前: セリフ` ＋ `SE: 説明（key）`）と、
          デバッグ形式（`---` ＋ `[秒] 話者ID: セリフ`）のどちらも受ける

台本の生成は必ず **`.env` の開発用キー**で走る（`GEMINI_API_KEY_DEV` → 無ければ
`GEMINI_API_KEY`）。本番の GitHub Secret とは別のキーにしておくと、試行錯誤で
本番の日次枠を削らない（`GEMINI_MODEL_DEV` でモデルだけ変えることもできる）。

**本番と「同じ」であること（プロンプト・設定値の指定以外は触らない）。**
台本も声も本番と同じ `scripts/generate.py` の関数を通す（別実装を作らない）。

  - 設定の読み出し: 本番と同じ `/internal/next-slot-config`。`dryRun: true` なので
    台帳（`broadcast_logs.attempts`）は動かない。`cast` / `config.basePrompt` /
    `config.tts` / `config.readings` / `recent` / `topicHistory` は本番と同じ値が返る。
  - モデル: `resolve_gemini_model()`（`GEMINI_MODEL_POOL` の巡回・`GEMINI_MODEL_FALLBACKS`・
    日次上限の回避・`GEMINI_MODEL_RESOLVED`）をそのまま使う。
  - 生成: `resolve_meta()` の中の本番工程をそのまま通す（`episode_plan()` の分割・
    `fill_short_episodes()`・`autofix_proofread()`・会話量の作り直し・
    `script_quality_blockers()` による締めの作り直し・`normalize_meta()` の修復一式・
    `lay_out_timeline()`・`fill_ambience_gaps()`）。生成後の検査ログ
    （`warn_scenario_quality()` / `is_thin_script()`）も本番と同じものを出す。
  - 声: `prepare_audio()`（速度の自動調整つき）→ `retime_timeline()` →
    `build_dialogue_wav()` → `encode_mp3()`。話者パラメータ（`voice_map()`）・
    読みの上書き（`merge_readings()`）・ビットレート／チャンネル（`config.tts`）・
    ゲインも本番と同じ。尺の決め方も本番と同じ `max(durationSec, 最後の音の終わり)`。
  - 尺: 既定は 15 分（試聴用の短い確認）。`--minutes` で伸縮できる（上限は本番の
    台本と同じ 180 分）。配信は 30 分の枠で区切らない（完全キュー型）ので、
    本番の尺は台本の行数と TTS の実測で決まる。

**本番と「違う」のは次の 3 つだけ**（どれも本番の状態を壊さないための分離）。

  - キー: `.env` の `GEMINI_API_KEY_DEV`（無ければ `GEMINI_API_KEY`）を使う。
  - `GEMINI_MODEL_DEV`: 設定してあるときだけモデルを差し替える（未設定なら本番と同じ解決）。
  - 出力先: D1／`audio/{slot}.mp3` には書かず、`debug/{id}/` に置く（1 日で消える）。

どちらも `--json-out <path>` を付けると結果を 1 枚の JSON に書く
（運用コンソールのローカル中継 `scripts/admin_local.mjs` がこれを読む）。

`scenario` は台本テキストのほかに、**整形後の meta** を `.tmp/debug/latest.meta.json` に
残す（テキストは `present`＝同時に居る顔ぶれを書かないため、組の入れ替わりの検査は
meta でしか本番と同じにならない。`.tmp/audit31.py latest.meta.json` で監査する）。
生成中のログ（`[INFO] gemini chunk=… lines=…` や `追記で N 行`）は
`.tmp/debug/<日時>/generate.log` に残す（元の生成と追記の行数を後から測るため）。

テキスト形式（`scenario` の出力＝`voice` の入力。手で直してよい）:

    # kikimimi-debug-scenario v1
    label: 収録テスト A
    duration: 900
    scene: 夕方の窓際で、店員と常連が今日のことを話しています
    cast: young_man=店員, schoolgirl=女子高生
    ---
    [12.5] young_man: ……ここ、静かでいいですね。
    [16.0] schoolgirl: そうですね。今日は人が少ないですし。
    [30.2] se: cup_put カップを置く音

    - 1 行 = 1 セリフ（`[秒] 話者ID: セリフ`）。効果音は `[秒] se: キー 説明`。
    - `cast:` の `id=属性名` が字幕に出る名前。話者 ID は characters.id。
    - `---` より上はヘッダ（`#` で始まる行はコメント）。
"""

from __future__ import annotations

import argparse
import contextlib
import json
import re
import secrets
import sys
import time
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import generate as gen  # noqa: E402  （同じディレクトリの生成スクリプトを再利用する）
from validate_meta import load_sound_keys  # noqa: E402

REPO_ROOT = gen.REPO_ROOT
WORK_ROOT = REPO_ROOT / ".tmp" / "debug"

TEXT_VERSION = "kikimimi-debug-scenario-v1"
# 既定の尺は 15 分（試聴用の短い確認）。`--minutes` で伸縮できる。
# 配信は 30 分の枠で区切らないので、本番の尺は台本の行数と TTS の実測で決まる。
DEFAULT_MINUTES = 15
# 完全キュー型の試行回数（未指定時）。1 回の出力は 70〜120 行で止まることも
# あるため、3 回目まで全書き直しを許して目標行数へ寄せる（実測 2026-12-15:
# 2 回目で 146 行）。`--llm-attempts` で上書きできる。
QUEUE_ATTEMPTS = 3
# 上限は本番の台本と同じ 180 分（3 時間）。
# API 側の上限（`/internal/next-slot-config` の dryRun / `/internal/debug-track`）と揃える。
MAX_MINUTES = 180
MIN_DURATION_SEC = 60
MAX_DURATION_SEC = MAX_MINUTES * 60
MAX_LINES = 900
MAX_SFX = 300
CAST_PATTERN = re.compile(r"^[a-z0-9_]{1,40}$")
# キャストの指定（`--cast`）の上限。プレイヤーの 2 行 2 列に合わせる（API 側と同じ）。
MAX_CAST = 4
# 自作シナリオ（下敷きの台本）の上限（文字）。直置きプロンプトと同じ 4 万字。
MAX_DRAFT_CHARS = 40_000
LINE_RE = re.compile(r"^\[(\d+(?:\.\d+)?)\]\s*([^:：]+?)\s*[:：]\s*(.+)$")
SE_RE = re.compile(r"^\[(\d+(?:\.\d+)?)\]\s*se\s*[:：]\s*([A-Za-z0-9_]+)\s*(.*)$")

# 台本の生成に使う**開発用**の Gemini キー（`.env`）。本番の GitHub Secret とは別にしておく。
DEV_KEY_ENV = "GEMINI_API_KEY_DEV"
DEV_MODEL_ENV = "GEMINI_MODEL_DEV"
# 接続先の上書き（手元の `npm run dev` を見る）。`.env` の SITE_BASE_URL は本番のままにする。
SITE_OVERRIDE_ENV = "DEBUG_SITE_BASE_URL"


class DebugTrackError(Exception):
    """想定内の失敗（コードと人が読める説明を持つ）。"""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


class _TeeStream:
    """コンソール出力を残したまま、同じ内容をログファイルにも書く。"""

    def __init__(self, primary, log) -> None:
        self._primary = primary
        self._log = log

    def write(self, data: str) -> int:
        self._log.write(data)
        return self._primary.write(data)

    def flush(self) -> None:
        self._log.flush()
        self._primary.flush()

    def __getattr__(self, name: str):
        return getattr(self._primary, name)


@contextlib.contextmanager
def tee_stdout(path: Path):
    """`print()` の内容を `path` にも保存する（デバッグの生成ログ用）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as log:
        original = sys.stdout
        sys.stdout = _TeeStream(original, log)
        try:
            yield
        finally:
            sys.stdout = original


# =========================================================
# 開発用の Gemini 設定（`.env`）と直置きプロンプト
# =========================================================


def debug_gemini_key() -> tuple[str, str]:
    """台本の生成に使う**開発用**キーを `.env` から選ぶ。

    `GEMINI_API_KEY_DEV`（開発用）→ `GEMINI_API_KEY`（ローカルの控え）の順。
    どちらも無ければ空文字を返す（呼び出し側が理由を出して止める）。
    戻り値の 2 つ目は「どのキーを使ったか」（画面・ログに出す名前だけ。値は出さない）。
    """
    dev = gen.env(DEV_KEY_ENV)
    if dev:
        return dev, DEV_KEY_ENV
    base = gen.env("GEMINI_API_KEY")
    return (base, "GEMINI_API_KEY") if base else ("", "")


def debug_gemini_model(args: argparse.Namespace | None = None) -> str:
    """台本の生成に使うモデル（`--model` → `GEMINI_MODEL_DEV` → `GEMINI_MODEL`）。"""
    explicit = str(getattr(args, "model", "") or "").strip() if args else ""
    return (
        explicit
        or gen.env(DEV_MODEL_ENV)
        or gen.env("GEMINI_MODEL", gen.DEFAULT_GEMINI_MODEL)
    )


def read_prompt(args: argparse.Namespace) -> str:
    """直置きのプロンプト（`--prompt` / `--prompt-file`）を読む（無ければ ''）。"""
    inline = str(getattr(args, "prompt", "") or "").strip()
    if inline:
        return inline
    path = str(getattr(args, "prompt_file", "") or "").strip()
    if not path:
        return ""
    try:
        text = Path(path).read_text(encoding="utf-8").strip()
    except OSError as err:
        raise DebugTrackError(
            "prompt_missing", f"プロンプトを読めません: {path}（{err}）"
        ) from None
    if not text:
        raise DebugTrackError("prompt_missing", f"プロンプトが空です: {path}")
    return text


def parse_cast_arg(raw: object) -> list[str]:
    """`--cast`（`plain_woman,calm_woman`）を話者 id の並びにする（空なら []）。"""
    text = str(raw or "").strip()
    if not text:
        return []
    ids: list[str] = []
    for part in re.split(r"[,、\s]+", text):
        cid = part.strip()
        if not cid:
            continue
        if not CAST_PATTERN.match(cid):
            raise DebugTrackError(
                "invalid_cast",
                f"話者 ID は英小文字・数字・_ の 1〜40 文字です（{cid}）",
            )
        if cid not in ids:
            ids.append(cid)
    if len(ids) > MAX_CAST:
        raise DebugTrackError(
            "invalid_cast", f"キャストは {MAX_CAST} 人までです（{len(ids)} 人）"
        )
    return ids


def draft_cast_ids(text: str, pool_ids: list[str]) -> list[str]:
    """自作シナリオに書かれた話者 id を、その台本のキャストとして拾う。

    手で書いた台本は `cast: 親しみやすい女性(plain_woman), 落ち着いた大人の女性(calm_woman)`
    のように id を書くことが多い。書かれた id が D1 の有効なキャストに居るときだけを
    台本の並び順で返す（1 つも無ければ []）。id を書いていない台本・日本語だけの
    台本では何もしない（`--cast` も `--members` も指定が無ければ全員のまま）。
    """
    body = str(text or "")
    if not body.strip():
        return []
    found: list[tuple[int, str]] = []
    for raw in pool_ids or []:
        cid = str(raw or "").strip()
        if len(cid) < 3:
            continue
        matched = re.search(rf"(?<![a-z0-9_]){re.escape(cid)}(?![a-z0-9_])", body)
        if matched:
            found.append((matched.start(), cid))
    found.sort()
    ids: list[str] = []
    for _position, cid in found:
        if cid not in ids:
            ids.append(cid)
    return ids[:MAX_CAST]


def read_scenario_draft(args: argparse.Namespace) -> str:
    """`--scenario-file`（自作シナリオ＝下敷きの台本）を読む（無ければ ''）。"""
    path = str(getattr(args, "scenario_file", "") or "").strip()
    if not path:
        return ""
    try:
        text = Path(path).read_text(encoding="utf-8").strip()
    except OSError as err:
        raise DebugTrackError(
            "scenario_missing", f"自作シナリオを読めません: {path}（{err}）"
        ) from None
    return text[:MAX_DRAFT_CHARS]


def filter_debug_cast(config: dict, cast_ids: list[str]) -> bool:
    """選んだキャストだけに候補を絞る（API が `cast` を無視した古い配信の保険）。

    `/internal/next-slot-config` の `cast` は 2026-12-24 に足したので、配信が古いと
    知らないキーとして捨てられ、全員が返る。そのときは手元で候補を絞り、
    本番と同じ結果（選んだ人だけが出演）にする。絞ったら True を返す。
    有効なキャストに居ない id は `invalid_cast` で止める（黙って別人にしない）。
    """
    members = [
        member
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id")
    ]
    if not cast_ids or not members:
        return False
    current = [str(member.get("id")) for member in members]
    if current == list(cast_ids):
        return False
    by_id = {str(member.get("id")): member for member in members}
    missing = [cid for cid in cast_ids if cid not in by_id]
    if missing:
        raise DebugTrackError(
            "invalid_cast",
            f"その話者 ID は有効なキャストに居ません: {', '.join(missing)}",
        )
    config["cast"] = [by_id[cid] for cid in cast_ids]
    return True


# =========================================================
# テキスト形式（シナリオの入出力）
# =========================================================


def format_scenario(meta: dict, label: str = "") -> str:
    """meta（台本）を、手で直せるテキストにする（`parse_scenario` と往復する）。"""
    cast_ids = [str(cid) for cid in (meta.get("cast") or []) if str(cid).strip()]
    attributes = meta.get("attributes") if isinstance(meta.get("attributes"), dict) else {}
    duration = int(round(gen.to_float(meta.get("durationSec"), DEFAULT_MINUTES * 60)))
    if duration <= 0:
        duration = DEFAULT_MINUTES * 60
    cast_line = ", ".join(
        f"{cid}={str(attributes.get(cid) or cid).strip()}" for cid in cast_ids
    )

    header = [
        f"# {TEXT_VERSION}",
        "# 1 行 = 1 セリフ（[秒] 話者ID: セリフ / [秒] se: キー 説明）。",
        "# 数字と話者IDを直してから「ボイスオーバー出力」を押すと、その内容で作り直します。",
        f"label: {label or 'デバッグ'}",
        f"duration: {duration}",
        f"scene: {str(meta.get('sceneNote') or '').strip()}",
        f"cast: {cast_line}",
        "---",
    ]

    items: list[tuple[float, str]] = []
    for line in meta.get("lines") or []:
        if not isinstance(line, dict):
            continue
        text = str(line.get("text") or "").strip()
        speaker = str(line.get("speaker_id") or "").strip()
        if not text or not speaker:
            continue
        at = gen.to_float(line.get("t"), 0.0)
        items.append((at, f"[{at:.1f}] {speaker}: {text}"))
    for entry in meta.get("se") or []:
        if not isinstance(entry, dict):
            continue
        sound = str(entry.get("sound") or "").strip()
        if not sound:
            continue
        at = gen.to_float(entry.get("t"), 0.0)
        label_text = str(entry.get("label") or "").strip()
        suffix = f" {label_text}" if label_text else ""
        items.append((at, f"[{at:.1f}] se: {sound}{suffix}"))
    items.sort(key=lambda item: item[0])

    return "\n".join(header + [row for _t, row in items]) + "\n"


def parse_scenario(text: str) -> dict:
    """テキストを台本へ戻す（`format_scenario` の逆）。壊れていれば行番号つきで落とす。"""
    header: dict[str, str] = {}
    rows: list[tuple[int, str]] = []
    in_body = False

    for number, raw in enumerate(str(text or "").replace("\r\n", "\n").split("\n"), start=1):
        line = raw.strip()
        if not in_body:
            if line == "---":
                in_body = True
                continue
            if not line or line.startswith("#"):
                continue
            key, separator, value = line.partition(":")
            if not separator:
                raise DebugTrackError(
                    "invalid_header", f"{number} 行目: ヘッダは `key: value` の形にしてください"
                )
            header[key.strip().lower()] = value.strip()
            continue
        if not line or line.startswith("#"):
            continue
        rows.append((number, line))

    if not in_body:
        raise DebugTrackError("missing_separator", "`---` の行がありません（ヘッダと本文の区切り）")
    if not rows:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")

    cast, attributes = parse_cast_line(header.get("cast", ""))
    if not cast:
        raise DebugTrackError(
            "missing_cast",
            "`cast: 話者ID=属性名, …` が必要です（例: cast: young_man=店員, schoolgirl=女子高生）",
        )

    raw_duration = header.get("duration", "")
    duration = int(gen.to_float(raw_duration, 0.0)) if raw_duration.strip() else 0
    if duration <= 0:
        # 尺の指定が無ければ「最後の行 + 20 秒」にする（短すぎる台本を弾かない）
        duration = int(max((_time_of(row) for _n, row in rows), default=0.0) + 20)
    duration = max(MIN_DURATION_SEC, min(MAX_DURATION_SEC, duration))

    sound_keys = load_sound_keys()
    lines: list[dict] = []
    se: list[dict] = []
    for number, row in rows:
        matched_se = SE_RE.match(row)
        if matched_se:
            at, sound, label_text = matched_se.groups()
            if sound_keys and sound not in sound_keys:
                raise DebugTrackError(
                    "unknown_sound",
                    f"{number} 行目: `{sound}` は効果音のキーではありません"
                    "（public/js/audio-engine.js の SFX_FILES を参照）",
                )
            entry: dict = {"t": _clamp_time(at, duration), "sound": sound}
            if label_text.strip():
                entry["label"] = label_text.strip()[:60]
            se.append(entry)
            continue

        matched = LINE_RE.match(row)
        if not matched:
            raise DebugTrackError(
                "invalid_line",
                f"{number} 行目: `[12.5] speaker_id: セリフ` の形にしてください（{row[:40]}）",
            )
        at, speaker, body = matched.groups()
        speaker = speaker.strip()
        if speaker not in cast:
            raise DebugTrackError(
                "unknown_speaker",
                f"{number} 行目: `{speaker}` は cast にありません（cast: {', '.join(cast)}）",
            )
        lines.append(
            {"t": _clamp_time(at, duration), "speaker_id": speaker, "text": body.strip()[:400]}
        )
        if len(lines) > MAX_LINES:
            raise DebugTrackError("too_many_lines", f"セリフが多すぎます（{MAX_LINES} 行まで）")

    if not lines:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")
    lines.sort(key=lambda item: item["t"])
    se.sort(key=lambda item: item["t"])
    if len(se) > MAX_SFX:
        raise DebugTrackError("too_many_sfx", f"効果音が多すぎます（{MAX_SFX} 個まで）")

    return {
        "label": str(header.get("label") or "").strip()[:60],
        "durationSec": duration,
        "sceneNote": str(header.get("scene") or "").strip()[:120],
        "cast": cast,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


def parse_cast_line(raw: str) -> tuple[list[str], dict[str, str]]:
    """`a=店員, b=常連` を (id の並び, id → 属性名) にする。"""
    cast: list[str] = []
    attributes: dict[str, str] = {}
    for part in str(raw or "").replace("、", ",").split(","):
        item = part.strip()
        if not item:
            continue
        cid, separator, name = item.partition("=")
        cid = cid.strip()
        if not separator:
            raise DebugTrackError(
                "invalid_cast", f"`cast:` は `id=属性名` の形にしてください（{item}）"
            )
        if not CAST_PATTERN.match(cid):
            raise DebugTrackError(
                "invalid_cast", f"話者 ID は英小文字・数字・_ の 1〜40 文字です（{cid}）"
            )
        if cid not in attributes:
            cast.append(cid)
        attributes[cid] = name.strip()[:40] or cid
    return cast, attributes


def _time_of(row: str) -> float:
    matched = SE_RE.match(row) or LINE_RE.match(row)
    return float(matched.group(1)) if matched else 0.0


def _clamp_time(value: object, duration: int) -> float:
    number = gen.to_float(value, 0.0)
    return round(max(0.0, min(number, float(duration))), 2)


# =========================================================
# 自作シナリオを「一字一句そのまま」本番用の台本にする
# =========================================================

# `--scenario-mode` に書ける値:
#   draft    … 台本欄の内容を下敷きにして書き直す（プロンプトの【下敷きの台本】）
#   verbatim … 台本欄の内容を一字一句そのまま本番用の台本（meta）にする（AI を使わない）
SCENARIO_MODES = ("draft", "verbatim")
# 書き出し形式（`# KIKI-MIMI 台本 …`）のヘッダに使うキー（小文字で比べる）。
EXPORT_HEADER_KEYS = {
    "slot",
    "配信時間",
    "source",
    "lines",
    "cast",
    "scenenote",
    "scene",
    "duration",
    "label",
}
# `[12.5]` / `[01:05]` の時刻（任意。書いてあればその時刻をそのまま使う）
STAMP_RE = re.compile(r"^\[(?:(\d{1,3}):)?(\d{1,4}(?:\.\d+)?)\]\s*(.*)$")
# `話者: セリフ`（最初のコロンで切る。セリフ側にはコロンが入ってよい）
SPEECH_RE = re.compile(r"^([^:：]{1,40}?)\s*[:：]\s*(.+)$")
SE_ROW_RE = re.compile(r"^se\s*[:：]\s*(.+)$", re.IGNORECASE)
# `ラベル（key）`（書き出し形式の効果音）
PAREN_KEY_RE = re.compile(r"^(.*?)[（(]\s*([A-Za-z0-9_]+)\s*[)）]\s*$")
# `名前(id)`（書き出し形式のキャスト）
CAST_ITEM_RE = re.compile(r"^(.+?)[（(]\s*([a-z0-9_]+)\s*[)）]$")
# デバッグ形式の本文（`[12.5] 話者ID: セリフ` / `[12.5] se: キー 説明`）。
# `[01:05]` のように分:秒 で書かれていても受ける（`clock` に分が入る）。
LINE_STAMP_RE = re.compile(
    r"^\[(?:(?P<clock>\d{1,3}):)?(?P<sec>\d{1,4}(?:\.\d+)?)\]\s*"
    r"(?P<speaker>[^:：]{1,40}?)\s*[:：]\s*(?P<text>.+)$"
)
LINE_STAMP_SE_RE = re.compile(
    r"^\[(?:(?P<clock>\d{1,3}):)?(?P<sec>\d{1,4}(?:\.\d+)?)\]\s*"
    r"se\s*[:：]\s*(?P<sound>[A-Za-z0-9_]+)\s*(?P<label>.*)$",
    re.IGNORECASE,
)


def _clock_stamp(clock: str | None, seconds: str) -> float:
    """`[12.5]` / `[01:05]` の時刻を秒にする（`clock` は分）。"""
    value = float(seconds)
    return int(clock) * 60 + value if clock else value


def parse_scenario_mode(raw: object) -> str:
    """`--scenario-mode` を `draft` / `verbatim` に寄せる（未指定は `draft`）。"""
    value = str(raw or "").strip().lower()
    if not value:
        return "draft"
    if value in ("draft", "rewrite", "下敷き"):
        return "draft"
    if value in ("verbatim", "as-is", "asis", "keep", "そのまま"):
        return "verbatim"
    raise DebugTrackError(
        "invalid_scenario_mode",
        f"`--scenario-mode` は {' / '.join(SCENARIO_MODES)} のどちらかです（{value}）",
    )


def parse_custom_scenario(text: str, pool: list[dict] | None = None) -> dict:
    """自作シナリオ（手書き／書き出し）を、話者 ID・セリフ・効果音の並びにする。

    2 つの書き方を受ける:

      - 書き出し形式（時刻なし）::

            cast: 親しみやすい女性(plain_woman), 落ち着いた大人の女性(calm_woman)
            sceneNote: 冬の午後のカフェ。…
            SE: カップを置く音（cup_put）
            親しみやすい女性: ねぇねぇ

      - デバッグ形式（時刻つき・`---` でヘッダと本文を分ける）::

            ---
            [12.5] plain_woman: ねぇねぇ

    内容は変えない（行の順序・セリフ・話者はそのまま）。読めない行は行番号つきで
    `DebugTrackError` を投げる（黙って落とさない）。時刻が書かれていれば
    `mode="timed"`（その時刻をそのまま使う）、無ければ `mode="untimed"`
    （`verbatim_scenario_meta()` が `lay_out_timeline()` で割り当てる）。
    """
    raw_text = str(text or "").replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    if not raw_text.strip():
        raise DebugTrackError("missing_lines", "自作シナリオが空です")
    pool_names: dict[str, str] = {}
    name_to_id: dict[str, str] = {}
    for member in pool or []:
        if not isinstance(member, dict) or not member.get("id"):
            continue
        cid = str(member["id"])
        pool_names[cid] = str(member.get("name") or cid)
        for candidate in (member.get("attributeHint"), member.get("name"), cid):
            label = str(candidate or "").strip()
            if label and label not in name_to_id:
                name_to_id[label] = cid
    header_lines, _body_lines = _split_scenario_body(raw_text)
    if header_lines is not None and (
        TEXT_VERSION in raw_text
        or any(
            re.match(r"^cast\s*[:：]\s*\S*=", line.lstrip("#").strip()) for line in header_lines
        )
    ):
        return _parse_timed_scenario(raw_text, pool)
    return _parse_export_scenario(raw_text, pool_names, name_to_id)


def _split_scenario_body(text: str) -> tuple[list[str] | None, list[str]]:
    """`---` でヘッダと本文に分ける（`---` が無ければ (None, 全行)）。"""
    lines = text.split("\n")
    for index, line in enumerate(lines):
        if line.strip() == "---":
            return lines[:index], lines[index + 1 :]
    return None, lines


def _parse_timed_scenario(text: str, pool: list[dict] | None = None) -> dict:
    """デバッグ形式（`---` ＋ `[秒] 話者ID: セリフ`）を、**その時刻のまま**読む。

    `parse_scenario()` と違って、セリフを 400 文字で切らない（一字一句そのまま）。
    `cast:` は `id=属性名`（`parse_scenario` と同じ）も `名前(id)` も受ける。
    """
    header_lines, body_lines = _split_scenario_body(text)
    header: dict[str, str] = {}
    pool_names = {
        str(member["id"]): str(member.get("name") or member["id"])
        for member in (pool or [])
        if isinstance(member, dict) and member.get("id")
    }
    for raw in header_lines or []:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = _header_pair(line)
        if not separator:
            continue
        lowered = key.lower()
        if lowered in ("cast", "scene", "scenenote", "label", "duration"):
            header[lowered] = value
    raw_cast = header.get("cast", "")
    if CAST_ITEM_RE.search(raw_cast) or "=" not in raw_cast:
        cast, attributes, cast_names = _parse_export_cast(raw_cast, pool_names)
    else:
        cast, attributes = parse_cast_line(raw_cast)
        cast_names = {attributes[cid]: cid for cid in cast if attributes.get(cid)}

    sound_keys = load_sound_keys()
    lines: list[dict] = []
    se: list[dict] = []
    for number, raw in enumerate(body_lines, start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        matched_se = LINE_STAMP_SE_RE.match(line)
        if matched_se:
            sound = matched_se.group("sound")
            if sound_keys and sound not in sound_keys:
                raise DebugTrackError(
                    "unknown_sound",
                    f"{number} 行目: `{sound}` は効果音のキーではありません"
                    "（一覧は public/js/audio-engine.js の SFX_FILES）",
                )
            se.append(
                {
                    "t": round(
                        _clock_stamp(matched_se.group("clock"), matched_se.group("sec")), 2
                    ),
                    "sound": sound,
                    "label": matched_se.group("label").strip()[:60],
                    "after": 0,
                }
            )
            continue
        matched_line = LINE_STAMP_RE.match(line)
        if not matched_line:
            raise DebugTrackError(
                "invalid_line",
                f"{number} 行目: `[12.5] 話者ID: セリフ` の形にしてください（{line[:40]}）",
            )
        speaker, outside_cast = _resolve_speaker(
            matched_line.group("speaker").strip(),
            cast,
            cast_names,
            {attributes[cid]: cid for cid in cast},
        )
        if not speaker:
            reason = "cast: にありません" if outside_cast else "が誰か分かりません"
            raise DebugTrackError(
                "unknown_speaker",
                f"{number} 行目: 「{matched_line.group('speaker').strip()}」{reason}"
                f"（cast: {', '.join(cast) or 'なし'}）",
            )
        lines.append(
            {
                "t": round(_clock_stamp(matched_line.group("clock"), matched_line.group("sec")), 2),
                "speaker_id": speaker,
                "text": matched_line.group("text").strip(),
            }
        )
        if len(lines) > MAX_LINES:
            raise DebugTrackError("too_many_lines", f"セリフが多すぎます（{MAX_LINES} 行まで）")
    if not lines:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")

    raw_duration = str(header.get("duration", "")).strip()
    duration = _clock_seconds(raw_duration) if raw_duration else 0
    if duration <= 0:
        duration = int(max((line["t"] for line in lines), default=0.0) + 20)
    return {
        "mode": "timed",
        "label": str(header.get("label") or "").strip()[:60],
        "durationSec": max(MIN_DURATION_SEC, min(MAX_DURATION_SEC, duration)),
        "sceneNote": " ".join(
            str(header.get("scene", header.get("scenenote", ""))).split()
        ),
        "cast": cast,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


def _clock_seconds(value: str) -> int:
    """`08:30` / `510` / `8分30秒` を秒にする（読めなければ 0）。"""
    text = str(value or "").strip()
    matched = re.search(r"(\d{1,3}):(\d{2})(?::(\d{2}))?", text)
    if matched:
        first, second, third = (int(group) for group in matched.groups("0"))
        return (first * 3600 + second * 60 + third) if matched.group(3) else (first * 60 + second)
    matched = re.search(r"(\d+(?:\.\d+)?)\s*分\s*(?:(\d+(?:\.\d+)?)\s*秒)?", text)
    if matched:
        return int(round(float(matched.group(1)) * 60 + float(matched.group(2) or 0)))
    matched = re.search(r"\d+(?:\.\d+)?", text)
    return int(round(float(matched.group(0)))) if matched else 0


def _header_pair(line: str) -> tuple[str, bool, str]:
    """`key: value` を (key, 区切りがあるか, value) にする（見出しの行は空キー）。"""
    for separator in (":", "："):
        if separator not in line:
            continue
        key, _sep, value = line.partition(separator)
        key = key.strip()
        if not key or " " in key:
            # `KIKI-MIMI 台本 2026-12-24T15:49` のような見出しはキーにしない
            return "", False, ""
        return key, True, value.strip()
    return "", False, ""


def _stamp_seconds(minutes: str | None, seconds: str) -> float:
    value = float(seconds)
    return round(int(minutes) * 60 + value if minutes else value, 2)


def _parse_export_cast(
    value: str, pool_names: dict[str, str]
) -> tuple[list[str], dict[str, str], dict[str, str]]:
    """`cast:` の 1 行（`名前(id)` / `id=名前` / `id`）を分ける。"""
    cast: list[str] = []
    attributes: dict[str, str] = {}
    cast_names: dict[str, str] = {}
    for part in re.split(r"[,、/]|\s{2,}", str(value or "")):
        item = part.strip()
        if not item:
            continue
        cid, name = "", ""
        if "=" in item:
            cid, _eq, name = item.partition("=")
        else:
            matched = CAST_ITEM_RE.match(item)
            if matched:
                name, cid = matched.group(1), matched.group(2)
            else:
                cid = item
        cid, name = cid.strip(), name.strip()[:40]
        if not CAST_PATTERN.match(cid):
            raise DebugTrackError(
                "invalid_cast",
                f"cast: の話者 ID は英小文字・数字・_ の 1〜40 文字です（{item}）",
            )
        if cid not in cast:
            cast.append(cid)
        attributes[cid] = name or pool_names.get(cid) or cid
        if name:
            cast_names[name] = cid
    return cast, attributes, cast_names


def _resolve_speaker(
    token: str,
    cast: list[str],
    cast_names: dict[str, str],
    name_to_id: dict[str, str],
) -> tuple[str, bool]:
    """話者の書き方（ID / cast の名前 / D1 の表示名・属性名）を id にする。

    戻り値の 2 つ目は「D1 には居るが `cast:` には居ない」とき True（理由を出し分ける）。
    """
    if token in cast:
        return token, False
    if token in cast_names and cast_names[token] in cast:
        return cast_names[token], False
    cid = name_to_id.get(token) or ""
    if cid:
        return (cid, False) if (not cast or cid in cast) else ("", True)
    return "", False


def _parse_export_se(payload: str, number: int) -> tuple[str, str]:
    """`SE:` の後ろ（`ラベル（key）` / `key ラベル` / `key`）を (sound, label) にする。"""
    text = str(payload or "").strip()
    sound_keys = load_sound_keys()
    matched = PAREN_KEY_RE.match(text)
    if matched:
        sound, label = matched.group(2), matched.group(1).strip()
    elif sound_keys and text in sound_keys:
        sound, label = text, ""
    else:
        parts = text.split(None, 1)
        sound = parts[0].strip() if parts else ""
        label = parts[1].strip() if len(parts) > 1 else ""
    if sound_keys and sound not in sound_keys:
        raise DebugTrackError(
            "unknown_sound",
            f"{number} 行目: `{sound}` は効果音のキーではありません"
            "（`SE: カップを置く音（cup_put）` のようにキーを書く。"
            "一覧は public/js/audio-engine.js の SFX_FILES）",
        )
    return sound, label[:60]


def _export_duration(duration_value: str, lines_value: str) -> int:
    """ヘッダの `duration:` と `lines: … / duration: 08:30` から秒を読む（無ければ 0）。"""
    candidates: list[str] = []
    for text in (duration_value, lines_value):
        found = re.search(
            r"duration\s*[:：]\s*([0-9]+:[0-9]{2}(?::[0-9]{2})?|[0-9.]+)", str(text or "")
        )
        candidates.append(found.group(1) if found else "")
    candidates.append(str(duration_value or ""))
    for candidate in candidates:
        seconds = _clock_seconds(candidate)
        if seconds > 0:
            return seconds
    return 0


def _parse_export_scenario(
    text: str, pool_names: dict[str, str], name_to_id: dict[str, str]
) -> dict:
    """書き出し形式（`cast: 名前(id)` ＋ `名前: セリフ` ＋ `SE: 説明（key）`）を読む。"""
    headers: dict[str, str] = {}
    cast: list[str] = []
    attributes: dict[str, str] = {}
    cast_names: dict[str, str] = {}
    lines: list[dict] = []
    se: list[dict] = []
    timed_rows = 0
    in_body = False

    for number, raw in enumerate(text.split("\n"), start=1):
        line = raw.strip()
        if not line:
            continue
        key, separator, value = _header_pair(line.lstrip("#").strip())
        lowered = key.lower()
        if not in_body and separator and lowered in EXPORT_HEADER_KEYS:
            headers[lowered] = value
            if lowered == "cast":
                cast, attributes, cast_names = _parse_export_cast(value, pool_names)
            continue
        if not in_body and not separator:
            # 書き出しの見出し（`KIKI-MIMI 台本 2026-12-24T15:49`）は読み飛ばす
            continue
        in_body = True

        at: float | None = None
        stamped = STAMP_RE.match(line)
        if stamped:
            at = _stamp_seconds(stamped.group(1), stamped.group(2))
            line = stamped.group(3).strip()
            if not line:
                continue

        matched_se = SE_ROW_RE.match(line)
        if matched_se:
            sound, label_text = _parse_export_se(matched_se.group(1), number)
            entry: dict = {"sound": sound, "label": label_text, "after": len(lines)}
            if at is not None:
                entry["t"] = at
                timed_rows += 1
            se.append(entry)
            continue

        matched_speech = SPEECH_RE.match(line)
        if not matched_speech:
            raise DebugTrackError(
                "invalid_line",
                f"{number} 行目: `話者: セリフ` の形にしてください（{line[:40]}）",
            )
        token = matched_speech.group(1).strip()
        body = matched_speech.group(2).strip()
        speaker, outside_cast = _resolve_speaker(token, cast, cast_names, name_to_id)
        if not speaker:
            known = ", ".join(
                f"{attributes.get(cid, pool_names.get(cid, cid))}({cid})" for cid in cast
            ) or "なし"
            reason = "cast: にありません" if outside_cast else "が誰か分かりません"
            raise DebugTrackError(
                "unknown_speaker",
                f"{number} 行目: 「{token}」{reason}（cast: {known}）。"
                "`cast: 名前(話者ID)` に足すか、D1 の表示名・属性名に合わせてください",
            )
        if speaker not in cast:
            cast.append(speaker)
            attributes.setdefault(speaker, pool_names.get(speaker) or speaker)
        entry = {"speaker_id": speaker, "text": body}
        if at is not None:
            entry["t"] = at
            timed_rows += 1
        lines.append(entry)
        if len(lines) > MAX_LINES:
            raise DebugTrackError("too_many_lines", f"セリフが多すぎます（{MAX_LINES} 行まで）")

    if not lines:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")
    if len(se) > MAX_SFX:
        raise DebugTrackError("too_many_sfx", f"効果音が多すぎます（{MAX_SFX} 個まで）")
    if len(cast) > MAX_CAST:
        raise DebugTrackError("invalid_cast", f"キャストは {MAX_CAST} 人までです（{len(cast)} 人）")
    total_rows = len(lines) + len(se)
    return {
        "mode": "timed" if total_rows and timed_rows == total_rows else "untimed",
        "label": headers.get("label", "").strip()[:60],
        "durationSec": _export_duration(headers.get("duration", ""), headers.get("lines", "")),
        "sceneNote": " ".join(headers.get("scenenote", headers.get("scene", "")).split()),
        "cast": cast,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


def verbatim_scenario_meta(
    parsed: dict,
    config: dict,
    *,
    minutes: int = DEFAULT_MINUTES,
    cast_ids: list[str] | None = None,
) -> dict:
    """自作シナリオを、本番と同じ形の台本（meta）にする（一字一句そのまま）。

    - 行の順序・セリフ・話者・効果音は変えない（足さない・削らない・言い換えない）
    - `t`（時刻）は本番と同じ `lay_out_timeline()`（`raw_lay_out()`）で割り当てる。
      時刻の書かれた台本（デバッグ形式）は、その時刻をそのまま使う（書かれた順に並べ、
      尺を超えていたら尺を最後の行 + 20 秒まで伸ばす）
    - 時刻の無い台本は、本番の完全キュー型と同じく行数から尺を逆算する
      （`queue_layout_duration()`。`--minutes` は使わない。`minutes` は時刻つきの
      台本で `duration` の指定が無いときだけ使う）
    - `present` は cast 全員（途中入店・退店はさせない）
    - 効果音は台本に書かれたものだけ（`door_bell` / `exit_sequence` も足さない）
    """
    members = [
        member
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id")
    ]
    pool_ids = [str(member["id"]) for member in members]
    pool_attributes = {
        str(member["id"]): str(member.get("attributeHint") or member.get("name") or member["id"])
        for member in members
    }
    parsed_cast = [str(cid) for cid in (parsed.get("cast") or [])]
    unknown_cast = [cid for cid in parsed_cast if cid not in pool_ids]
    if unknown_cast:
        raise DebugTrackError(
            "invalid_cast",
            f"その話者 ID は有効なキャストに居ません: {', '.join(unknown_cast)}",
        )
    parsed_lines = [line for line in (parsed.get("lines") or []) if isinstance(line, dict)]
    if not parsed_lines:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")
    speakers = [str(line.get("speaker_id") or "") for line in parsed_lines]
    requested = [cid for cid in (cast_ids or []) if cid in pool_ids]
    cast = requested or parsed_cast or list(dict.fromkeys(speakers))
    missing = [cid for cid in dict.fromkeys(speakers) if cid not in cast]
    if missing:
        raise DebugTrackError(
            "scenario_cast_mismatch",
            f"台本の話者 {', '.join(missing)} がキャストに入っていません"
            f"（いまのキャスト: {', '.join(cast) or 'なし'}）。"
            "キャストの選択を外すか、台本の `cast:` に合わせてください",
        )

    parsed_attributes = (
        parsed.get("attributes") if isinstance(parsed.get("attributes"), dict) else {}
    )
    attributes: dict[str, str] = {}
    for cid in cast:
        attributes[cid] = str(parsed_attributes.get(cid) or pool_attributes.get(cid) or cid)[:40]

    scene_note = " ".join(str(parsed.get("sceneNote") or "").split())
    if not scene_note:
        names = "と".join(attributes[cid] for cid in cast) or "二人"
        scene_note = f"{names}がカフェの席で話しています"
        print("[INFO] そのままモード: sceneNote が無いので既定の 1 文にしました")
    limit = int(getattr(gen, "SCENE_NOTE_MAX_CHARS", 80))
    if len(scene_note) > limit:
        print(
            f"[WARN] sceneNote が {len(scene_note)} 文字あります（目安 {limit} 文字以内）。"
            "本文は変えていません"
        )

    present = list(cast)
    timed = parsed.get("mode") == "timed"
    raw_lines: list[dict] = []
    for line in parsed_lines:
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        entry: dict = {
            "speaker_id": str(line.get("speaker_id") or ""),
            "text": text,
            "present": present,
        }
        if isinstance(line.get("t"), (int, float)):
            entry["t"] = round(max(0.0, float(line["t"])), 2)
        raw_lines.append(entry)
    if not raw_lines:
        raise DebugTrackError("missing_lines", "セリフが 1 行もありません")

    if timed:
        # 時刻が書かれている台本は、その時刻をそのまま使う
        # （尺は台本の `duration:`。足りなければ最後の行 + 20 秒まで伸ばす）
        duration = int(parsed.get("durationSec") or 0) or int(minutes) * 60
        duration = max(MIN_DURATION_SEC, min(MAX_DURATION_SEC, duration))
        order = [line.get("t") for line in raw_lines]
        raw_lines.sort(key=lambda line: float(line.get("t") or 0.0))
        if order != [line.get("t") for line in raw_lines]:
            print("[INFO] そのままモード: 書かれた時刻の順に並べ直しました（同時刻は元の順）")
        # 書かれた時刻が尺を超えていたら、尺を最後の行 + 20 秒まで伸ばしてから丸める
        last_written = max(float(line.get("t") or 0.0) for line in raw_lines)
        if duration < last_written + 20:
            duration = max(MIN_DURATION_SEC, min(MAX_DURATION_SEC, int(last_written + 20)))
            print(f"[INFO] そのままモード: 尺を {duration} 秒に伸ばしました（最後の行 + 20 秒）")
        for line in raw_lines:
            line["t"] = round(min(float(line.get("t") or 0.0), float(duration)), 2)
        lines = raw_lines
    else:
        # 時刻の無い台本は、尺を本番の完全キュー型と同じく行数から逆算し、
        # `lay_out_timeline()`（`raw_lay_out()`）で時刻を割り当てる。本文は触らない。
        duration = int(
            round(
                gen.queue_layout_duration(
                    raw_lines,
                    gen.voice_map(config),
                    max_duration=float(gen.scenario_max_duration(config)),
                )
            )
        )
        duration = max(MIN_DURATION_SEC, min(MAX_DURATION_SEC, duration))
        print(
            f"[INFO] そのままモード: 尺は台本の行数から逆算して {duration} 秒"
            "（本番の完全キュー型と同じ。--minutes は使いません）"
        )
        seeded = gen.assign_queue_times({"lines": raw_lines, "se": []}, float(duration))
        laid = gen.raw_lay_out(seeded, float(duration), voices=gen.voice_map(config))
        lines = [
            line
            for line in (laid.get("lines") or seeded.get("lines") or [])
            if isinstance(line, dict)
        ]

    se: list[dict] = []
    last_t = lines[-1]["t"] if lines else 0.0
    for item in parsed.get("se") or []:
        if not isinstance(item, dict):
            continue
        sound = str(item.get("sound") or "").strip()
        if not sound:
            continue
        if isinstance(item.get("t"), (int, float)):
            at = float(item["t"])
        else:
            # 時刻が無い効果音は、`after`（何行目の前か）で置く。
            # 無ければ先頭（0 秒）、行数を超えていれば最後の行 + 2 秒。
            after = int(item.get("after") or 0)
            if after <= 0:
                at = 0.0
            elif after < len(lines):
                at = max(0.0, lines[after]["t"] - 1.0)
            else:
                at = last_t + 2.0
        entry = {"t": round(max(0.0, min(at, float(duration))), 2), "sound": sound}
        label = str(item.get("label") or "").strip()
        if label:
            entry["label"] = label[:60]
        se.append(entry)
    se.sort(key=lambda item: item["t"])

    return {
        "sceneNote": scene_note,
        "durationSec": round(float(duration), 2),
        "cast": cast,
        "attributes": attributes,
        "lines": lines,
        "se": se,
    }


# =========================================================
# 設定の読み出し（本番の台帳は書かない: dryRun）
# =========================================================


def open_api(args: argparse.Namespace) -> tuple["gen.InternalApi", str, str]:
    """`/internal/*` を叩くための API と接続先（.env の SITE_BASE_URL / INTERNAL_TOKEN）。

    `--site-base-url` か `DEBUG_SITE_BASE_URL`（`.env` 可）があればそちらを使う。
    手元の `npm run dev`（＝dryRun 対応）を、本番の配信を待たずに見るための逃げ道で、
    `.env` の `SITE_BASE_URL` は本番のままにできる（本番の生成バッチを壊さない）。
    """
    explicit = (getattr(args, "site_base_url", "") or "").strip()
    override = explicit or gen.env(SITE_OVERRIDE_ENV)
    site = gen.normalize_site_url(override or gen.require_env("SITE_BASE_URL"))
    token = gen.require_env("INTERNAL_TOKEN")
    if override:
        where = "--site-base-url" if explicit else SITE_OVERRIDE_ENV
        print(f"[INFO] site={site}（{where}。本番ではない）")
    return gen.InternalApi(site, token), site, token


def fetch_debug_config(
    api: "gen.InternalApi",
    *,
    duration_sec: int,
    members: int | None = None,
    theme: str = "",
    cast_ids: list[str] | None = None,
) -> dict:
    """デバッグ用の設定（プロンプト・人格・声）を読む。

    `dryRun: true` なので `broadcast_logs` の attempts も status も動かない
    （＝何度作り直しても本番の枠を消費しない）。尺・人数・お題・キャストだけ差し替える。

    `cast_ids`（話者 id の並び）を渡したときは**その人だけ**を候補にする
    （API 側も `cast` を `members` より優先するので、人数は送らない）。
    """
    payload: dict[str, object] = {"dryRun": True, "durationSec": int(duration_sec)}
    ids = [str(cid).strip() for cid in (cast_ids or []) if str(cid).strip()]
    if ids:
        payload["cast"] = ids
    elif members:
        payload["members"] = int(members)
    if theme.strip():
        payload["theme"] = theme.strip()
    config = api.post("next-slot-config", payload, timeout=90.0)
    if config.get("ok") is False:
        raise DebugTrackError("config_failed", str(config.get("error") or ""))
    if config.get("dryRun") is not True:
        # 古いデプロイ（dryRun 非対応）だと本番の台帳を書いてしまうので、そこで止める
        raise DebugTrackError(
            "dry_run_unsupported",
            "接続先の /internal/next-slot-config が dryRun に対応していません（配信が古い）。"
            "先に配信する（npm run pages:deploy:prod）か、配信前に手元で見るなら "
            "`npm run dev` を起動して .env に "
            f"{SITE_OVERRIDE_ENV}=http://127.0.0.1:8788 を入れてください。"
            "この 1 回で次の枠の attempts が 1 増えている可能性があります"
            "（status は次の生成で上書きされます）",
        )
    return config


# =========================================================
# 1) シナリオ（台本テキスト）を作る
# =========================================================


def run_scenario(args: argparse.Namespace) -> dict:
    scenario_mode = parse_scenario_mode(getattr(args, "scenario_mode", ""))
    if scenario_mode == "verbatim":
        # 自作シナリオを一字一句そのまま本番用の台本にする（AI もキーも使わない）
        return run_verbatim_scenario(args)
    minutes = int(args.minutes or DEFAULT_MINUTES)
    minutes = max(1, min(MAX_MINUTES, minutes))
    duration_sec = minutes * 60
    # 完全キュー型（時間指定なし）: `--queue` で有効。行目標は `--queue-lines`。
    queue_lines = (
        max(0, int(getattr(args, "queue_lines", gen.QUEUE_DEFAULT_LINES) or 0))
        if getattr(args, "queue", False)
        else 0
    )
    # 完全キュー型は 2 人だけの会話にする（人数が多いほど会話が混乱しやすい）。
    members = args.members or (2 if queue_lines else None)
    # キャストの指定（`--cast`）。指定があれば人数より優先する（その人だけが出演）。
    cast_ids = parse_cast_arg(getattr(args, "cast", ""))
    if cast_ids:
        members = None
    # 自作シナリオ（`--scenario-file`）。台本を下敷きにして書き直させる。
    draft_text = read_scenario_draft(args)

    # 直置きのプロンプト（貼り付けた本文）。空なら D1 の base_prompt で作る。
    prompt_text = read_prompt(args)
    llm = gen.llm_backend()
    api_key, key_source = debug_gemini_key()
    if not api_key and llm == "gemini":
        raise DebugTrackError(
            "missing_env",
            f"{DEV_KEY_ENV}（開発用）も GEMINI_API_KEY も .env にありません。"
            "デバッグの台本生成は手元の開発用キーで走ります",
        )
    # 宛先がローカルの Ollama のときはモデル名も Ollama 側（`OLLAMA_MODEL`）。
    model = debug_gemini_model(args) if llm == "gemini" else gen.ollama_model(args.model)

    api, _site, _token = open_api(args)
    queue_note = f" queue=1 lines~{queue_lines}" if queue_lines else ""
    cast_note = f" cast={','.join(cast_ids)}" if cast_ids else ""
    print(
        f"[INFO] mode=scenario minutes={minutes} members={members or 'all'}"
        f"{cast_note}{queue_note}"
    )
    if queue_lines:
        print(
            f"[INFO] 完全キュー型: 時間指定なし・時間分割なし・ショート差し込みなし・"
            f"追記なし（1 ブロック目標 {queue_lines} 行前後・話し手 2 人）"
        )
    if llm == "ollama":
        print(f"[INFO] llm=ollama url={gen.ollama_url()} model={model}（キーは不要）")
    else:
        print(
            f"[INFO] gemini key={key_source} model={model}"
            "（プール・フォールバック・日次上限の回避は本番と同じ）"
        )
    if prompt_text:
        print(f"[INFO] prompt=直置き（{len(prompt_text)} 文字・D1 の base_prompt は使わない）")
    config = fetch_debug_config(
        api,
        duration_sec=duration_sec,
        members=members,
        theme=args.theme or "",
        cast_ids=cast_ids,
    )
    if cast_ids and filter_debug_cast(config, cast_ids):
        # 接続先の配信が古く `cast` を知らないとき（全員が返る）は、手元で絞る
        print(f"[INFO] 接続先が古いため、選んだキャストに絞りました: {', '.join(cast_ids)}")
    # 自作シナリオに話者 id が書いてあって、こちらからは指定していないときは、
    # その id をキャストにする（手書きの `cast: 親しみやすい女性(plain_woman)` を生かす）。
    if draft_text and not cast_ids:
        pool_ids = [
            str(member.get("id"))
            for member in (config.get("cast") or [])
            if isinstance(member, dict) and member.get("id")
        ]
        auto_cast = draft_cast_ids(draft_text, pool_ids)
        if auto_cast:
            cast_ids = auto_cast
            config = fetch_debug_config(
                api,
                duration_sec=duration_sec,
                theme=args.theme or "",
                cast_ids=cast_ids,
            )
            filter_debug_cast(config, cast_ids)
            print(f"[INFO] 台本の cast から話者を選びました: {', '.join(cast_ids)}")
    if draft_text:
        prompt_config = config.get("config")
        if isinstance(prompt_config, dict):
            # `generate.draft_script_section()` がプロンプトへ 1 節として足す
            prompt_config["draftScript"] = draft_text
        print(f"[INFO] 自作シナリオ（下敷きの台本）: {len(draft_text)} 文字")
    print(
        f"[INFO] cast={len(config.get('cast') or [])} duration={config.get('durationSec')}s"
        f" slot={config.get('slot')}"
        + (f" 指定={','.join(cast_ids)}" if cast_ids else "")
    )

    # 生成の引数は本番と同じ既定（`python scripts/generate.py` と同じ）から作り、
    # 尺だけは設定（`/internal/next-slot-config` の dryRun）に任せる。
    # `--max-seconds` は渡さない（本番も未指定。`resolve_meta()` が config.durationSec を使う）。
    gen_args = gen.parse_args([])
    gen_args.slot = None
    gen_args.from_meta = None
    gen_args.max_seconds = None
    gen_args.no_notify = True
    gen_args.no_complete = True
    gen_args.skip_upload = True
    gen_args.dry_run = True
    gen_args.work_dir = None
    gen_args.meta_out = None
    gen_args.model = model
    # 直置きのプロンプトは build_prompt がプレースホルダだけ差し込んで使う。
    # タイムコードの補足は本番と同じく既定で足す（`--no-prompt-timeline` で外せる）。
    gen_args.prompt = prompt_text
    gen_args.prompt_file = None
    gen_args.prompt_timeline = bool(getattr(args, "prompt_timeline", True))
    # 完全キュー型: `resolve_meta()` が `queue_lines` を見て、時間分割・ショート・追記を
    # 止め、秒数の代わりに行数目標で判定する。試行は既定 3 回（不足・崩れは全書き直し）。
    gen_args.queue_lines = queue_lines
    explicit_attempts = int(getattr(args, "llm_attempts", 0) or 0)
    if queue_lines:
        gen_args.prompt_timeline = False
        gen_args.no_short_fill = True
        gen_args.no_episodes = True
        # 完全キュー型は 1 回が短く失敗すると全体が薄くなるので、未指定なら 3 回
        # （行数不足・崩れのとき、名指しの再指示で丸ごと書き直す）。
        gen_args.llm_attempts = explicit_attempts if explicit_attempts > 0 else QUEUE_ATTEMPTS
    elif explicit_attempts > 0:
        gen_args.llm_attempts = explicit_attempts

    stamp = time.strftime("%Y%m%d-%H%M%S")
    work = WORK_ROOT / stamp / "work"
    (work / "tts").mkdir(parents=True, exist_ok=True)
    if prompt_text:
        # 同じプロンプトで作り直せるように、使った本文を残す（手で直して再実行できる）
        (WORK_ROOT / stamp / "prompt.txt").write_text(prompt_text, encoding="utf-8")
        (WORK_ROOT / "latest-prompt.txt").write_text(prompt_text, encoding="utf-8")

    # 生成中の `[INFO] gemini chunk=… lines=…` や `追記で N 行` を残す。
    # これが無いと「元の生成が何行で、追記が何行か」を後から測れない
    # （2026-12-15 のデバッグは latest.meta.json の `present` 有無から逆算した）。
    log_path = WORK_ROOT / stamp / "generate.log"
    with tee_stdout(log_path):
        gen.start_gemini_budget()
        meta, source, _window = gen.resolve_meta(gen_args, config, work, api_key=api_key)
        gen.log_gemini_usage("debug")
        # ここから先は本番（`generate.py` の main）と同じ検査を、同じ関数で出す。
        # ログに残るのは件数だけ（セリフ本文は出さない）。
        meta_duration = gen.to_float(meta.get("durationSec"), 0.0) or float(
            gen.DEFAULT_SCENARIO_SPAN_SEC
        )
        if queue_lines:
            # 完全キュー型は時間の目安（`is_thin_script`）ではなく、行数目標で知らせる。
            # 1 回で目標へ無理に届かせない運用なので、警告は下限（目安の 7 割）を下回ったときだけ。
            queue_count = len(meta.get("lines") or [])
            queue_floor = max(20, int(round(queue_lines * 0.7)))
            print(
                f"[INFO] queue lines={queue_count}/{queue_lines}"
                f"（目安 {queue_lines} 行前後・下限 {queue_floor} 行）"
                f" duration={meta_duration:.0f}s（時間分割なし・追記なし）"
            )
            if queue_count < queue_floor:
                print(
                    f"[WARN] status=queue_short lines={queue_count}/{queue_lines}"
                    "（下限未満。追記はしていません）"
                )
        elif gen.is_thin_script(len(meta.get("lines") or []), meta_duration):
            print(
                f"[WARN] status=thin lines={len(meta.get('lines') or [])}"
                f"（目安 {gen.density_target(meta_duration)[0]} 行）"
            )
        gen.warn_scenario_quality(meta, config)

    text = format_scenario(meta, label=args.label or f"デバッグ {stamp}")
    scenario_path = WORK_ROOT / stamp / "scenario.txt"
    scenario_path.write_text(text, encoding="utf-8")
    # 直近の 1 本は固定名でも置く（手で `voice --text-file` するときに楽）
    (WORK_ROOT / "latest.txt").write_text(text, encoding="utf-8")
    # 整形後の meta も固定名で残す。テキストは `present`（同時に居る顔ぶれ）を
    # 落とすため、テキストだけを読むと `group_swap_findings()` は**ペアの推定**に
    # なり、4 人が入れ替わり立ち替わり話す枠では 1 人の出入りを「全員入れ替え」と
    # 数えてしまう（実測 2026-12-13 の smoke-33: テキスト監査 group_swap=2 の
    # うち、推定で別の組になった 871.4〜1433.6 にも office_man が 2 行ある）。
    # 監査はこちらの `present` を見る（`.tmp/audit31.py latest.meta.json`）。
    (WORK_ROOT / "latest.meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    if not args.keep_work:
        # 台本の中間ファイル（meta.json）は残さない（テキストがあれば足りる）
        for leftover in (work / "meta.json",):
            try:
                leftover.unlink()
            except OSError:
                pass

    print(f"[INFO] scenario lines={len(meta.get('lines') or [])} source={source}")
    print(f"[INFO] saved {scenario_path}")
    with log_path.open("a", encoding="utf-8") as log:
        log.write(
            f"[INFO] scenario lines={len(meta.get('lines') or [])} source={source}\n"
            f"[INFO] saved {scenario_path}\n"
        )
    return {
        "ok": True,
        "mode": "scenario",
        "text": text,
        "path": str(scenario_path),
        "label": args.label or f"デバッグ {stamp}",
        "durationSec": int(gen.to_float(meta.get("durationSec"), duration_sec)),
        "lineCount": len(meta.get("lines") or []),
        "sfxCount": len(meta.get("se") or []),
        "cast": list(meta.get("cast") or []),
        "source": source,
        # どう作ったか（画面に出す。キーの値そのものは返さない）
        "promptSource": "custom" if prompt_text else "d1",
        "promptChars": len(prompt_text),
        # 宛先（gemini / ollama）。画面はこれでキー欄を出し分ける
        "llm": llm,
        "geminiKey": key_source,
        "model": model,
        # 完全キュー型（時間指定なし）で作ったかどうかと、その行目標
        "queue": bool(queue_lines),
        "queueLines": queue_lines,
        # キャストの指定（`--cast` / 台本の `cast:` から拾ったもの）と、下敷きの文字数
        "castRequested": cast_ids,
        "draftChars": len(draft_text),
        # 自作シナリオの使い方（draft=下敷きにして書き直す / verbatim=そのまま）
        "scenarioMode": scenario_mode,
        "verbatim": False,
    }


def run_verbatim_scenario(args: argparse.Namespace) -> dict:
    """`--scenario-mode verbatim`: 自作シナリオを一字一句そのまま本番用の台本にする。

    AI（Gemini / Ollama）もキーも使わない。台本の**本文・話者・効果音は変えず**、
    時刻だけを本番と同じ割り当て（`generate.raw_lay_out()` → `lay_out_timeline()`）で
    付ける。キャストと声の設定は本番と同じ `/internal/next-slot-config`（dryRun）から読む。

    本番の raw 経路と違って `normalize_meta_raw()` は**通さない**（「……」だけの行を
    落とす・語を置き換える・末尾を削るなどの整形は本文を変えてしまうため）。
    代わりに本番の保存前ハードゲート `raw_quality_blockers()` と同じ検査だけを出し、
    raw と同じく警告どまりにする（台本は落とさない）。
    """
    minutes = max(1, min(MAX_MINUTES, int(args.minutes or DEFAULT_MINUTES)))
    duration_sec = minutes * 60
    cast_ids = parse_cast_arg(getattr(args, "cast", ""))
    draft_text = read_scenario_draft(args)
    if not draft_text.strip():
        raise DebugTrackError(
            "missing_scenario",
            "そのままモード（--scenario-mode verbatim）は `--scenario-file` の台本が必要です。"
            "台本欄に自作シナリオを書いてから押してください",
        )
    print(
        f"[INFO] mode=scenario scenarioMode=verbatim minutes={minutes}"
        + (f" cast={','.join(cast_ids)}" if cast_ids else "")
        + "（AI は使いません・本文は一字一句そのまま）"
    )
    api, _site, _token = open_api(args)
    config = fetch_debug_config(
        api,
        duration_sec=duration_sec,
        theme=args.theme or "",
        cast_ids=cast_ids,
    )
    if cast_ids and filter_debug_cast(config, cast_ids):
        print(f"[INFO] 接続先が古いため、選んだキャストに絞りました: {', '.join(cast_ids)}")
    pool = [
        member
        for member in (config.get("cast") or [])
        if isinstance(member, dict) and member.get("id")
    ]
    parsed = parse_custom_scenario(draft_text, pool)
    meta = verbatim_scenario_meta(parsed, config, minutes=minutes, cast_ids=cast_ids)
    print(
        f"[INFO] そのままモード: {parsed.get('mode')} 形式"
        f" lines={len(meta.get('lines') or [])} se={len(meta.get('se') or [])}"
        f" cast={','.join(meta.get('cast') or [])}"
        f" duration={meta.get('durationSec')}s"
    )
    longest = max((len(str(line.get("text") or "")) for line in meta.get("lines") or []), default=0)
    if longest > 400:
        # `voice` は台本テキストを `parse_scenario()` で読む（1 行 400 文字で切る）
        print(
            f"[WARN] いちばん長いセリフが {longest} 文字あります。"
            "ボイスオーバーでは 1 行 400 文字で切れます（台本を分けてください）"
        )

    stamp = time.strftime("%Y%m%d-%H%M%S")
    log_path = WORK_ROOT / stamp / "generate.log"
    blockers: list[str] = []
    with tee_stdout(log_path):
        # 本番の保存前ハードゲートと同じ検査だけ出す（raw と同じく警告どまり）
        blockers = gen.raw_quality_blockers(meta)
        if blockers:
            print(
                f"[WARN] raw 品質ゲート: {' / '.join(blockers)}"
                "（そのままモードなので作り直しません・本文も直しません）"
            )
        gen.warn_scenario_quality(meta, config)

    label = args.label or f"デバッグ {stamp}"
    text = format_scenario(meta, label=label)
    scenario_path = WORK_ROOT / stamp / "scenario.txt"
    scenario_path.write_text(text, encoding="utf-8")
    (WORK_ROOT / "latest.txt").write_text(text, encoding="utf-8")
    (WORK_ROOT / "latest.meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    print(f"[INFO] scenario lines={len(meta.get('lines') or [])} source=verbatim")
    print(f"[INFO] saved {scenario_path}")
    with log_path.open("a", encoding="utf-8") as log:
        log.write(
            f"[INFO] scenario lines={len(meta.get('lines') or [])} source=verbatim\n"
            f"[INFO] saved {scenario_path}\n"
        )
    return {
        "ok": True,
        "mode": "scenario",
        "text": text,
        "path": str(scenario_path),
        "label": label,
        "durationSec": int(gen.to_float(meta.get("durationSec"), duration_sec)),
        "lineCount": len(meta.get("lines") or []),
        "sfxCount": len(meta.get("se") or []),
        "cast": list(meta.get("cast") or []),
        "source": "verbatim",
        # どう作ったか（AI を使っていないこと・本文を変えていないことを画面に出す）
        "scenarioMode": "verbatim",
        "verbatim": True,
        # プロンプトも LLM も使っていない（画面はこの値で表示を分ける）
        "promptSource": "verbatim",
        "promptChars": 0,
        "llm": "none",
        "geminiKey": "",
        "model": "",
        "queue": False,
        "queueLines": 0,
        "castRequested": cast_ids,
        "draftChars": len(draft_text),
        # 本番の raw 品質ゲートに当たった項目（警告どまり。台本はそのまま）
        "qualityBlockers": blockers,
    }


# =========================================================
# 2) ボイスオーバーを作って公開する（本番の枠とは別のキー）
# =========================================================


def read_scenario_text(args: argparse.Namespace) -> str:
    """`--text`（直接）か `--text-file`（既定は .tmp/debug/latest.txt）から読む。"""
    if getattr(args, "text", ""):
        return str(args.text)
    path = Path(args.text_file) if getattr(args, "text_file", "") else WORK_ROOT / "latest.txt"
    try:
        return path.read_text(encoding="utf-8")
    except OSError as err:
        raise DebugTrackError("text_missing", f"台本のテキストを読めません: {path}（{err}）") from None


def run_voice(args: argparse.Namespace) -> dict:
    track = parse_scenario(read_scenario_text(args))
    duration = float(track["durationSec"])
    lines = list(track["lines"])
    cast_ids = list(track["cast"])
    print(f"[INFO] mode=voice lines={len(lines)} cast={','.join(cast_ids)} duration={duration:.0f}s")

    api, site, token = open_api(args)
    # 声のパラメータ（話者 ID → VOICEVOX の設定）は本番と同じ人物設定から読む
    config = fetch_debug_config(api, duration_sec=int(duration))
    voices = gen.voice_map(config)
    missing = [cid for cid in cast_ids if cid not in voices]
    if missing:
        raise DebugTrackError(
            "unknown_cast",
            f"声が見つからない話者 ID です: {', '.join(missing)}"
            f"（使える ID: {', '.join(sorted(voices))[:200]}）",
        )

    engine = args.voicevox_url or gen.env("VOICEVOX_ENGINE_URL", "http://127.0.0.1:50021")
    gen.ensure_engine(engine)
    tts = (config.get("config") or {}).get("tts") or {}
    bitrate = int(gen.to_float(tts.get("bitrateKbps"), 64))
    channels = int(gen.to_float(tts.get("channels"), 1))
    sample_rate = int(args.sample_rate)
    readings = gen.merge_readings((config.get("config") or {}).get("readings"))

    stamp = time.strftime("%Y%m%d-%H%M%S")
    name = f"{stamp}-{secrets.token_hex(3)}"
    work = WORK_ROOT / name / "work"
    (work / "tts").mkdir(parents=True, exist_ok=True)

    samples, durations, audit, voices = gen.prepare_audio(
        engine=engine,
        lines=lines,
        voices=voices,
        sample_rate=sample_rate,
        work=work,
        slot=f"debug-{name}",
        workers=int(args.workers),
        duration=duration,
        # 本番と同じ既定（`generate.py` は `speed_fix=not args.no_speed_fix` = True）。
        # 実測が遅ければ speedScale を上げて TTS をやり直すところまで同じ。
        speed_fix=True,
        readings=readings,
    )
    retimed_lines, retimed_se, moved, overlapped = gen.retime_timeline(
        lines, list(track["se"]), durations, duration
    )
    if overlapped:
        print(f"[WARN] 尺に収まらない行があります overlapped={overlapped}")

    clips = [
        (float(line.get("t") or 0.0), samples[index])
        for index, line in enumerate(retimed_lines)
        if index in samples
    ]
    last_end = max(
        (offset + item.size / float(sample_rate) for offset, item in clips), default=0.0
    )
    # 本番（`generate.py` の main）と同じ: 枠の尺と最後の音の終わりの**長いほう**。
    # 短く切ると、本番では鳴るはずの余韻（無音）がデバッグでだけ消える。
    total_sec = max(duration, last_end)

    wav_path = work / "voice.wav"
    mp3_path = work / "voice.mp3"
    gen.build_dialogue_wav(clips, total_sec, sample_rate, wav_path, gain=float(args.voice_gain))
    gen.encode_mp3(wav_path, mp3_path, bitrate, channels, sample_rate)
    print(f"[INFO] audio duration={total_sec:.1f}s mp3={mp3_path.stat().st_size}B")

    saved = api.post(
        "debug-track",
        {
            "label": track["label"] or f"デバッグ {stamp}",
            "durationSec": int(round(total_sec)),
            "sceneNote": track["sceneNote"],
            "cast": cast_ids,
            "attributes": track["attributes"],
            "lines": retimed_lines,
            "se": retimed_se,
            "source": "debug",
        },
        timeout=120.0,
    )
    if saved.get("ok") is not True:
        raise DebugTrackError("save_failed", str(saved.get("error") or saved))
    track_id = str(saved.get("id") or "")
    if not track_id:
        raise DebugTrackError("save_failed", "id が返りませんでした")

    upload = post_audio(site, token, track_id, mp3_path)
    print(f"[INFO] published id={track_id} bytes={upload.get('bytes')}")
    if not args.keep_work:
        for leftover in (wav_path,):
            try:
                leftover.unlink()
            except OSError:
                pass

    return {
        "ok": True,
        "mode": "voice",
        "id": track_id,
        "trackUrl": f"/api/debug-track?id={track_id}",
        "audioUrl": f"/api/media/debug/{track_id}/voice.mp3",
        "playerQuery": f"track={track_id}",
        "label": track["label"],
        "durationSec": int(round(total_sec)),
        "lineCount": len(retimed_lines),
        "sfxCount": len(retimed_se),
        "audioBytes": upload.get("bytes"),
        "cps": round(float(audit.get("cps") or 0.0), 2),
        "coverage": round(float(audit.get("coverage") or 0.0), 3),
        "moved": moved,
    }


def post_audio(site: str, token: str, track_id: str, mp3_path: Path) -> dict:
    """mp3 を生のバイト列で `POST /internal/debug-track?id=…` へ送る。"""
    url = f"{site.rstrip('/')}/internal/debug-track?id={track_id}"
    raw = gen.http_request(
        url,
        method="POST",
        raw_body=mp3_path.read_bytes(),
        headers={
            "authorization": f"Bearer {token}",
            "content-type": "audio/mpeg",
        },
        timeout=300.0,
    )
    parsed = json.loads(raw.decode("utf-8")) if raw else {}
    if not isinstance(parsed, dict) or parsed.get("ok") is not True:
        raise DebugTrackError("upload_failed", str(parsed))
    return parsed


# =========================================================
# 3) エントリポイント
# =========================================================


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="デバッグ（収録）用の台本・ボイスオーバーを、本番と別系統で作る"
    )
    sub = parser.add_subparsers(dest="mode", required=True)

    scenario = sub.add_parser("scenario", help="Gemini で台本を作り、テキストに出す")
    scenario.add_argument(
        "--minutes",
        type=int,
        default=DEFAULT_MINUTES,
        help=f"尺（分・1〜{MAX_MINUTES}・既定 {DEFAULT_MINUTES}）",
    )
    scenario.add_argument("--members", type=int, choices=(2, 3, 4), help="登場させる人数（既定: 全員）")
    scenario.add_argument(
        "--cast",
        help=(
            "登場させる話者 ID（カンマ区切り・最大 4 人。例: plain_woman,calm_woman）。"
            "指定した人だけが出演する（--members より優先）"
        ),
    )
    scenario.add_argument(
        "--scenario-file",
        help=(
            "自作シナリオ（下敷きの台本）をこのファイルから読む。"
            "台本の話者・場面・流れを保ったまま書き直させる"
        ),
    )
    scenario.add_argument(
        "--scenario-mode",
        choices=list(SCENARIO_MODES),
        default="draft",
        help=(
            "自作シナリオの使い方。draft（既定）は下敷きにして書き直す。"
            "verbatim は一字一句そのまま本番用の台本にする"
            "（AI を使わない。時刻だけ本番と同じ割り当て。"
            "`--scenario-file` が必要）"
        ),
    )
    scenario.add_argument("--theme", help="お題（本番の slot_plans は触らない）")
    scenario.add_argument("--label", help="台本の名前（既定: デバッグ <日時>）")
    scenario.add_argument(
        "--prompt", help="プロンプトを直置きする（D1 の base_prompt を使わない）"
    )
    scenario.add_argument(
        "--prompt-file", help="直置きするプロンプトをこのファイルから読む（既定: 使わない）"
    )
    scenario.add_argument(
        "--prompt-timeline",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "直置きのプロンプトにも行数・タイムコードの指示を足す"
            "（既定は本番と同じく足す。--no-prompt-timeline で外す）"
        ),
    )
    scenario.add_argument(
        "--queue",
        action="store_true",
        help=(
            "完全キュー型（時間指定なし）で台本を作る。時間分割・ショート差し込み・追記を"
            "せず、1 ブロック（既定 100 行）を書く（既定は OFF = 本番と同じ）"
        ),
    )
    scenario.add_argument(
        "--queue-lines",
        type=int,
        default=gen.QUEUE_DEFAULT_LINES,
        help=(
            f"完全キュー型の行目標（既定: {gen.QUEUE_DEFAULT_LINES}）。"
            "--queue のときだけ使う"
        ),
    )
    scenario.add_argument(
        "--llm-attempts",
        type=int,
        default=0,
        help=(
            "台本の試行回数（既定: 0 = 本番と同じ 2 回）。"
            f"--queue は未指定なら {QUEUE_ATTEMPTS} 回（不足・崩れのとき全書き直し）"
        ),
    )
    scenario.add_argument(
        "--model", help=f"Gemini モデル（既定: {DEV_MODEL_ENV} → GEMINI_MODEL）"
    )
    scenario.add_argument("--keep-work", action="store_true", help="中間ファイルを残す")

    voice = sub.add_parser("voice", help="テキストからボイスオーバーを作って公開する")
    voice.add_argument("--text-file", help="台本テキスト（既定: .tmp/debug/latest.txt）")
    voice.add_argument("--text", help="台本テキストを直接渡す（--text-file より優先）")
    voice.add_argument("--workers", type=int, default=4, help="TTS の並列数（既定: 4）")
    voice.add_argument("--sample-rate", type=int, default=gen.DEFAULT_SAMPLE_RATE)
    voice.add_argument("--voice-gain", type=float, default=1.0)
    voice.add_argument("--voicevox-url", help="VOICEVOX ENGINE の URL（既定: VOICEVOX_ENGINE_URL）")
    voice.add_argument("--keep-work", action="store_true", help="中間ファイルを残す")

    for item in (scenario, voice):
        item.add_argument("--site-base-url", help="SITE_BASE_URL を上書き（既定: .env の値）")
        item.add_argument("--json-out", help="結果をこの JSON に書く（運用コンソール用）")

    return parser.parse_args(list(argv) if argv is not None else sys.argv[1:])


def write_result(path: str, result: dict) -> None:
    if not path:
        return
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    gen.load_dotenv(REPO_ROOT / ".env")
    args = parse_args(argv)
    WORK_ROOT.mkdir(parents=True, exist_ok=True)

    if gen.np is None:
        result = {
            "ok": False,
            "error": "missing_dependency",
            "detail": "numpy が必要です（pip install -r scripts/requirements.txt）",
        }
        write_result(getattr(args, "json_out", ""), result)
        print(json.dumps(result, ensure_ascii=False), file=sys.stderr)
        return 1

    try:
        result = run_scenario(args) if args.mode == "scenario" else run_voice(args)
        write_result(getattr(args, "json_out", ""), result)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except DebugTrackError as err:
        result = {"ok": False, "error": err.code, "detail": err.detail}
    except gen.GenerateError as err:
        result = {"ok": False, "error": err.code, "detail": err.detail}
    except KeyboardInterrupt:
        result = {"ok": False, "error": "aborted", "detail": "中断しました"}
    except Exception as err:  # pragma: no cover - 想定外でも JSON を残す
        result = {"ok": False, "error": "unexpected_error", "detail": f"{type(err).__name__}: {err}"}

    write_result(getattr(args, "json_out", ""), result)
    print(json.dumps(result, ensure_ascii=False), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
