#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/scenario_report.py — 過去 N 時間の台本を 1 枚のテキストにまとめる

シナリオ・会話劇のレビュー用。D1 `slot_scripts` を `/internal/slot-script`
から 1 枠ずつ読み、R2 の `logs/{date}/{slot}.txt` と同じ体裁（時刻・話者・
セリフ）で連結する。API は台本本文と VOICEVOX の話者パラメータしか返さない
ため、プロンプト・人格・NG ワードは含まれない。

併せて「読み（TTS）と辞書の学習状況」を台本の前に載せる（`--no-readings` で
省略）。VOICEVOX ENGINE に到達できるときは `/audio_query` のモーラ列と台本の
読みを照合して誤読候補を出し、到達できないとき（GitHub Actions の日次レポート
など）は辞書の適用状況と「読みが未固定の箇所」だけを出す。

出力はファイルだけ（標準出力にはパスと件数のみを出し、セリフは出さない）。
Discord へ送るときは `--discord` を付ける。本文は 2000 文字に収まらないため
**.txt 添付**にし、メッセージには集計だけを出す。

使い方:
  python scripts/scenario_report.py                    # 直近 24 時間
  python scripts/scenario_report.py --hours 6          # 直近 6 時間
  python scripts/scenario_report.py --end-slot 2026-12-06T18:00
  python scripts/scenario_report.py --discord          # Discord へ .txt 添付
  python scripts/scenario_report.py --no-se            # 効果音の行を出さない
  python scripts/scenario_report.py --no-readings      # 読みの節を出さない
  python scripts/scenario_report.py --export-dict      # VOICEVOX のユーザー辞書も書き出す
  python scripts/scenario_report.py --self-test        # ネットワークなしの検証

終了コード: 0 = OK / 1 = 取得・送信の失敗（台本 0 件を含む） / 2 = 引数・設定の誤り
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
import uuid
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate import (  # noqa: E402  （scripts/ を import パスに足してから読む）
    DISCORD_MAX_LEN,
    REPO_ROOT,
    SLOT_RE,
    GenerateError,
    InternalApi,
    env,
    http_request,
    load_dotenv,
    require_env,
)
from audit_readings import (  # noqa: E402
    count_unpinned,
    dictionary_usage,
    polyphonic_kanji,
    write_voicevox_dict,
)
from scenario_quality import (  # noqa: E402
    DEFAULT_READINGS,
    SHORT_EPISODE_GAP_SEC,
    farewell_greeting_findings,
    is_pause_text,
    long_gap_findings,
    merge_readings,
    parse_readings,
    repeated_line_findings,
    same_speaker_run_findings,
    solo_address_findings,
    tokugaki_findings,
    topic_switch_findings,
)

JST = datetime.timezone(datetime.timedelta(hours=9))
# 配信は 30 分の枠で区切らない（slot は回ごとの実際の開始時刻・分単位）。
SLOT_FORMAT = "%Y-%m-%dT%H:%M"
DEFAULT_HOURS = 24
MAX_HOURS = 168  # 1 週間まで（それ以上は D1 を直接見る）
# `/internal/audit-manifest` の一覧で読む範囲（上限 30 日・500 件）。
AUDIT_DAYS = 30
AUDIT_LIMIT = 500
DEFAULT_OUT_DIR = REPO_ROOT / ".tmp" / "reports"
DEFAULT_READINGS_OUT = DEFAULT_OUT_DIR / "voicevox-user_dict.json"
READINGS_LIST_LIMIT = 8  # レポートに並べる語数
PREPASS_LIMIT = 500  # `/internal/reading-prep` の上限件数（1 時間 2 枠 × 168 時間でも足りる）


# =========================================================
# 回の計算（JST 固定・分単位）
# =========================================================


def parse_slot(slot: str) -> datetime.datetime:
    """`YYYY-MM-DDTHH:MM`（JST）を naive datetime にする。"""
    if not isinstance(slot, str) or not SLOT_RE.match(slot.strip()):
        raise ValueError("invalid slot")
    return datetime.datetime.strptime(slot.strip(), "%Y-%m-%dT%H:%M")


def window_bounds(end_slot: str, hours: int) -> tuple[str, str]:
    """`end_slot`（含む）から `hours` 時間前（含む）までの範囲を返す。"""
    end = parse_slot(end_slot)
    start = end - datetime.timedelta(hours=int(hours))
    return start.strftime(SLOT_FORMAT), end.strftime(SLOT_FORMAT)


def window_slots(slots: list[str], end_slot: str, hours: int) -> list[str]:
    """実在する回の slot から、窓に入るものを古い順に返す。"""
    start, end = window_bounds(end_slot, hours)
    return sorted(
        {slot for slot in slots if isinstance(slot, str) and start <= slot <= end}
    )


def report_end_slot(now: datetime.datetime | None = None) -> str:
    """既定の末尾（いまの JST の分・`YYYY-MM-DDTHH:MM`）。"""
    current = now or datetime.datetime.now(datetime.timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=datetime.timezone.utc)
    return current.astimezone(JST).strftime(SLOT_FORMAT)


def list_slots(api: InternalApi, end_slot: str, hours: int) -> list[str]:
    """サーバーに台本がある回の slot を読み、窓に入るものを古い順に返す。

    配信は 30 分の枠で区切らないので、時刻の格子では数えず
    `/internal/audit-manifest`（台本がある回の一覧）から拾う。
    """
    # 一覧は最大 500 件（`withAudio=0` なので R2 は HEAD しない）。それでも
    # D1 の突き合わせと JSON 化で 30 秒を超えることがあり、既定の 30 秒だと
    # 2026-12-22 の Daily scenario report #17 が api_timeout で落ちた。
    data = api.get(
        "audit-manifest",
        {"days": str(AUDIT_DAYS), "limit": str(AUDIT_LIMIT), "withAudio": "0"},
        timeout=60.0,
    )
    rows = data.get("slots") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return []
    return window_slots(
        [row.get("slot") for row in rows if isinstance(row, dict)], end_slot, hours
    )


# =========================================================
# テキスト化
# =========================================================


def _number(value: object, fallback: float = 0.0) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback


def _stamp(seconds: float) -> str:
    """枠内の経過秒を `MM:SS` にする（R2 の logs/{date}/{slot}.txt と同じ）。"""
    total = max(0, int(seconds))
    return f"{total // 60:02d}:{total % 60:02d}"


def _speaker_name(line: dict, attributes: dict) -> str:
    attribute = line.get("attribute")
    if isinstance(attribute, str) and attribute.strip():
        return attribute.strip()
    speaker_id = str(line.get("speaker_id") or "")
    return str(attributes.get(speaker_id) or speaker_id or "-")


def format_slot_block(slot: str, script: dict, include_se: bool = True) -> str:
    """1 枠ぶんの台本を人が読む形にする（見出し＋時刻順のセリフ）。"""
    lines = [item for item in (script.get("lines") or []) if isinstance(item, dict)]
    se = [item for item in (script.get("se") or []) if isinstance(item, dict)]
    raw_attributes = script.get("attributes")
    attributes = raw_attributes if isinstance(raw_attributes, dict) else {}
    cast_ids = [str(cid) for cid in (script.get("castIds") or [])]
    cast_labels = [f"{attributes.get(cid) or cid}({cid})" for cid in cast_ids]

    times = sorted(_number(item.get("t")) for item in lines)
    avg_interval = (times[-1] - times[0]) / (len(times) - 1) if len(times) > 1 else 0.0

    header = [f"## {slot}"]
    scene = " ".join(str(script.get("sceneNote") or "").split())
    if scene:
        header.append(f"sceneNote: {scene}")
    if cast_labels:
        header.append("cast: " + ", ".join(cast_labels))
    header.append(f"lines: {len(lines)} / SFX: {len(se)} / 平均間隔: {avg_interval:.1f} 秒")

    items: list[tuple[float, int, str]] = []
    for line in lines:
        at = _number(line.get("t"))
        text = " ".join(str(line.get("text") or "").split())
        items.append((at, 0, f"[{_stamp(at)}] {_speaker_name(line, attributes)}: {text}"))
    if include_se:
        for item in se:
            at = _number(item.get("t"))
            label = str(item.get("label") or item.get("sound") or "")
            sound = str(item.get("sound") or "")
            suffix = f"（{sound}）" if sound and sound != label else ""
            items.append((at, 1, f"[{_stamp(at)}] SE: {label}{suffix}"))
    items.sort(key=lambda entry: (entry[0], entry[1]))

    return "\n".join(header + [""] + [entry[2] for entry in items])


def _comma(value: object) -> str:
    """整数を 3 桁区切りにする（1,234）。数字でなければそのまま。"""
    try:
        return f"{int(value):,}"  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return str(value)


def build_structure_block(
    slots: list[str], scripts: dict[str, dict | None]
) -> tuple[str, dict]:
    """尺を埋めるための繰り返し・無言を枠ごとに数える（人が読む節 + 集計）。

    2026-12 のレビューでは「19:00 は 856 行中 315 行が『……』だけ」「21:00 は
    『お疲れ様でした。』×18」「10:00 は 39 行が約 94 秒間隔」のように、**時間を
    埋めるための水増し**が指摘された。ここでは閾値を超えた枠だけを並べる
    （毎日同じ表を眺めるのではなく、直すべき枠が目に入るようにする）。
    """
    rows: list[dict[str, object]] = []
    for slot in slots:
        script = scripts.get(slot)
        if not isinstance(script, dict):
            continue
        lines = [line for line in (script.get("lines") or []) if isinstance(line, dict)]
        if not lines:
            continue
        duration = _number(script.get("durationSec"), 3600.0) or 3600.0
        pauses = sum(1 for line in lines if is_pause_text(line.get("text")))
        repeats = repeated_line_findings(lines, limit=1)
        greetings = farewell_greeting_findings(lines, duration, limit=1)
        switches = topic_switch_findings(lines, duration, limit=1)
        tokugakis = tokugaki_findings(lines, limit=99)
        # 同じ話者が 3 行以上続く（プロンプトは 2 行まで。実測 2026-12-24T05:28 は
        # 柔らかい言葉遣いの女性が 4 行続いた）。2 行は自然なので 3 行から拾う。
        same_runs = same_speaker_run_findings(lines, min_lines=3, limit=1)
        cast_ids = [str(cid) for cid in (script.get("castIds") or []) if cid]
        # 出演が 1 人と分かっている枠だけ（castIds が無い台本は判定しない）
        solos = solo_address_findings(lines, limit=99) if len(cast_ids) == 1 else []
        # 20〜120 秒は生成側が店内の気配で埋める。2 分以上だけを「無言」として数える。
        gaps = long_gap_findings(lines, SHORT_EPISODE_GAP_SEC, limit=99)
        flags: list[str] = []
        if repeats:
            # レポートは本文を載せる前提なので、繰り返している台詞も短く添える
            # （12 文字まで。生成ログ側は件数だけ）。
            sample = str(repeats[0].get("sample") or "").strip()
            flag = f"同一文×{int(repeats[0]['count'])}"
            flags.append(f"{flag}「{sample}」" if sample else flag)
        if greetings:
            flags.append(f"{greetings[0]['term']}×{int(greetings[0]['lines'])}")
        if switches:
            flags.append(f"{switches[0]['term']}×{int(switches[0]['lines'])}")
        if gaps:
            flags.append(f"無言{float(gaps[0]['gap_sec']):.0f}秒×{len(gaps)}")
        if tokugakis:
            # 誰の発言か分からない動作の説明。本文は短く 1 つだけ添える。
            flags.append(f"ト書き×{len(tokugakis)}「…{tokugakis[0]['tail']}」")
        if solos:
            # 1 人枠なのに居ない相手へ呼びかけている（「先輩」「君」など）。
            flags.append(f"呼びかけ×{len(solos)}（{solos[0]['term']}）")
        if same_runs:
            # 同じ役の連続。長い方の行数だけを添える（発言の中身は出さない）。
            flags.append(f"同一話者×{int(same_runs[0]['lines'])}行")
        if not flags:
            continue
        rows.append({"slot": slot, "pauses": pauses, "flags": flags})

    summary = {
        "flagged": len(rows),
        "slots": [str(row["slot"]) for row in rows],
        "pauses": sum(int(row["pauses"]) for row in rows),
    }
    head = ["## 構成の見張り（同じ台詞の繰り返し・無言・定型句・ト書き）", ""]
    if not rows:
        head.append(
            "- 該当なし（同じ台詞の繰り返し・長い無言・定型句の多用・ト書きは"
            "見つかりませんでした）"
        )
        return "\n".join(head), summary
    for row in rows:
        head.append(
            f"- `{row['slot']}`: 「……」{int(row['pauses'])} 行 / "
            + " / ".join(str(flag) for flag in row["flags"])
        )
    head.append("")
    head.append(
        f"合計: {len(rows)} 枠。同じ台詞を並べて尺を埋めていないか、"
        "無言が長すぎないか、動作の説明がセリフに混ざっていないかを確認してください"
    )
    return "\n".join(head), summary


def slot_texts(scripts: dict[str, dict | None]) -> list[str]:
    """全枠のセリフ本文を 1 本のリストにする（読みの集計対象）。"""
    texts: list[str] = []
    for slot in scripts:
        script = scripts.get(slot)
        if not isinstance(script, dict):
            continue
        for line in script.get("lines") or []:
            if isinstance(line, dict):
                texts.append(str(line.get("text") or "").strip())
    return [text for text in texts if text]


def summarize_prepass(rows: list[dict]) -> dict:
    """先読み（`/internal/reading-prep`）の行を、消費と効き具合の合計へ畳む（I/O なし）。

    1 行 = 1 枠。**クォータの消費（calls / tokens）と修正の効き具合（候補 → 送信 →
    応答 → 採用 → 反映）を同じ場所に並べる**のが目的で、どちらか一方だけだと
    段階（record → apply → 辞書）を上げ下げする判断ができない。
    """
    totals = {
        "slots": 0,
        "recorded": 0,
        "calls": 0,
        "promptTokens": 0,
        "outputTokens": 0,
        "candidates": 0,
        "occurrences": 0,
        "sent": 0,
        "returned": 0,
        "accepted": 0,
        "contextDependent": 0,
        "rejected": 0,
        "applied": 0,
        "linesChanged": 0,
    }
    skip_reasons: Counter = Counter()
    decisions: Counter = Counter()
    accepted_words: dict[str, dict[str, int]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        totals["slots"] += 1
        reason = str(row.get("skipReason") or "").strip()
        if reason:
            skip_reasons[reason] += 1
        else:
            totals["recorded"] += 1
        for key in (
            "calls",
            "promptTokens",
            "outputTokens",
            "candidates",
            "occurrences",
            "sent",
            "returned",
            "accepted",
            "contextDependent",
            "rejected",
            "applied",
            "linesChanged",
        ):
            totals[key] += int(_number(row.get(key), 0))
        for item in row.get("words") or []:
            if not isinstance(item, dict):
                continue
            decision = str(item.get("decision") or "").strip()
            if decision:
                decisions[decision] += 1
            # 採用語は「語 → 読み」ごとに出現数を足す（文言は保存していない）
            if decision != "accepted":
                continue
            word = str(item.get("word") or "").strip()
            reading = str(item.get("reading") or "").strip()
            if not word or not reading:
                continue
            bucket = accepted_words.setdefault(word, {})
            bucket[reading] = bucket.get(reading, 0) + int(_number(item.get("count"), 0))
    totals["skipped"] = sum(skip_reasons.values())
    totals["skipReasons"] = dict(skip_reasons.most_common())
    totals["decisions"] = dict(decisions.most_common())
    totals["words"] = [
        {"word": word, "reading": reading, "count": count}
        for word, reading, count in sorted(
            (
                (word, max(readings.items(), key=lambda pair: pair[1])[0], max(readings.values()))
                for word, readings in accepted_words.items()
            ),
            key=lambda item: (-item[2], item[0]),
        )
    ]
    return totals


def fetch_prepass(api: InternalApi, start_slot: str, end_slot: str) -> list[dict]:
    """先読みの記録を範囲で読む（`GET /internal/reading-prep`）。

    エンドポイント未デプロイ・通信失敗でもレポートは止めない（空で続行して節に
    「記録なし」と出す）。台本・読みの集計とは別系統なので、ここだけ落ちても
    日次レポートの本体は作れる。
    """
    try:
        data = api.get(
            "reading-prep",
            {"from": start_slot, "to": end_slot, "limit": str(PREPASS_LIMIT)},
        )
    except GenerateError as err:
        print(f"[WARN] reading-prep の取得に失敗（{err.code}）。先読みの集計は省略します")
        return []
    rows = data.get("rows") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return []
    return [row for row in rows if isinstance(row, dict)]


def build_readings_block(
    *,
    usage: dict,
    unpinned: list[dict],
    dict_sizes: dict,
    prepass: dict | None = None,
    limit: int = READINGS_LIST_LIMIT,
) -> tuple[str, dict]:
    """「読み（TTS）と辞書の学習状況」の節と、Discord 用の集計を作る（I/O なし）。

    誤読の検出は外部プロジェクト（mp3 の文字起こし × 字幕）が担うので、ここでは
    辞書が今日どれだけ効いたか（未使用語の数）と、まだ読みを固定していない箇所だけを出す。
    `prepass`（`summarize_prepass` の結果）を渡すと、先読みの消費と効き具合も並べる。
    """
    used = usage.get("used") or {}
    lines = ["## 読み（TTS）と辞書の学習状況", ""]
    lines.append(
        f"- 辞書: 既定 {_comma(dict_sizes.get('default', 0))} 語"
        f" + D1 {_comma(dict_sizes.get('d1', 0))} 語"
        f" = {_comma(dict_sizes.get('merged', 0))} 語"
    )
    lines.append(
        f"- 今日の適用: {_comma(usage.get('usedWords', 0))} 語 / {_comma(usage.get('hits', 0))} 回"
        f"（未使用の登録語 {_comma(usage.get('unused', 0))} 語）"
    )
    if used:
        top = "、".join(f"{word} ×{_comma(count)}" for word, count in list(used.items())[:limit])
        lines.append(f"- よく効いた語: {top}")
    if unpinned:
        lines.append(f"- 読みが未固定の箇所: {len(unpinned)} 種（読みの割れる漢字）")
        for item in unpinned[:limit]:
            moras = "/".join(item.get("readings") or []) or "-"
            lines.append(f"  - {item.get('form')} ×{_comma(item.get('count', 0))}（{moras}）")
    else:
        lines.append("- 読みが未固定の箇所: なし")

    # 読みの先読み（TTS の直前に Gemini へ聞いた記録）。消費と効き具合を 1 行ずつ並べる
    prepass_summary = prepass if isinstance(prepass, dict) else None
    if not prepass_summary or not int(prepass_summary.get("slots") or 0):
        lines.append("- 先読み（Gemini）: 記録なし")
    else:
        p = prepass_summary
        lines.append(
            f"- 先読み（Gemini）: {_comma(p.get('slots', 0))} 枠"
            f"（記録 {_comma(p.get('recorded', 0))} / スキップ {_comma(p.get('skipped', 0))}）"
            f" / 呼び出し {_comma(p.get('calls', 0))} 回"
            f" / 入力 {_comma(p.get('promptTokens', 0))} tok・出力 {_comma(p.get('outputTokens', 0))} tok"
        )
        lines.append(
            f"- 先読みの効き: 候補 {_comma(p.get('candidates', 0))} 語"
            f" → 送信 {_comma(p.get('sent', 0))} → 応答 {_comma(p.get('returned', 0))}"
            f" → 採用 {_comma(p.get('accepted', 0))}"
            f"（文脈依存 {_comma(p.get('contextDependent', 0))}・不採用 {_comma(p.get('rejected', 0))}）"
            f" → 反映 {_comma(p.get('applied', 0))} 語 / {_comma(p.get('linesChanged', 0))} 行"
        )
        reasons = p.get("skipReasons") or {}
        if isinstance(reasons, dict) and reasons:
            listed = "・".join(
                f"{reason} {_comma(count)}" for reason, count in list(reasons.items())[:limit]
            )
            lines.append(f"- 先読みを飛ばした枠: {listed}")
        words = p.get("words") or []
        if isinstance(words, list) and words:
            top = "、".join(
                f"{item.get('word')}→{item.get('reading')} ×{_comma(item.get('count', 0))}"
                for item in words[:limit]
                if isinstance(item, dict)
            )
            lines.append(f"- 先読みの採用語: {top}")

    lines.append("")
    lines.append(
        "> 誤読の検出は外部の比較ツール（`GET /internal/audit-manifest` の字幕・TTS 文字と"
        " mp3 の突き合わせ → `POST /internal/reading-issues`）が行います。承認した修正は"
        " `npm run readings:fix` で `DEFAULT_READINGS` と D1 `tts_readings` へ入ります。"
        "辞書全体は `--export-dict` で VOICEVOX のユーザー辞書として書き出せます。"
    )

    summary = {
        "dict": int(dict_sizes.get("merged", 0) or 0),
        "dictDefault": int(dict_sizes.get("default", 0) or 0),
        "dictD1": int(dict_sizes.get("d1", 0) or 0),
        "usedWords": int(usage.get("usedWords", 0) or 0),
        "hits": int(usage.get("hits", 0) or 0),
        "unused": int(usage.get("unused", 0) or 0),
        "unpinned": len(unpinned),
        "prepassSlots": int((prepass_summary or {}).get("slots") or 0),
        "prepassCalls": int((prepass_summary or {}).get("calls") or 0),
        "prepassTokens": int((prepass_summary or {}).get("promptTokens") or 0)
        + int((prepass_summary or {}).get("outputTokens") or 0),
        "prepassAccepted": int((prepass_summary or {}).get("accepted") or 0),
        "prepassApplied": int((prepass_summary or {}).get("applied") or 0),
        "prepassLinesChanged": int((prepass_summary or {}).get("linesChanged") or 0),
    }
    return "\n".join(lines), summary


def _first_readings(scripts: dict[str, dict | None]) -> object:
    """枠の応答から D1 `tts_readings` を取り出す（全枠で同じ設定）。"""
    for slot in scripts:
        script = scripts.get(slot)
        if isinstance(script, dict) and script.get("readings"):
            return script.get("readings")
    return None


def gather_readings(
    scripts: dict[str, dict | None], prepass_rows: list[dict] | None = None
) -> tuple[str, dict]:
    """台本から読みの学習状況を集計し、節のテキストと集計を返す（I/O なし）。

    VOICEVOX には問い合わせない（誤読の検出は外部プロジェクトが担う）。
    `prepass_rows`（`fetch_prepass` の結果）を渡すと、先読みの消費と効き具合も節に入る。
    """
    texts = slot_texts(scripts)
    d1 = parse_readings(_first_readings(scripts))
    merged = merge_readings(d1)
    usage = dictionary_usage(texts, merged)
    risky = polyphonic_kanji(merged)
    unpinned = count_unpinned(texts, merged, risky)
    prepass = summarize_prepass(prepass_rows or [])

    block, summary = build_readings_block(
        usage=usage,
        unpinned=unpinned,
        dict_sizes={
            "default": len(DEFAULT_READINGS),
            "d1": len(d1),
            "merged": len(merged),
        },
        prepass=prepass,
    )
    return block, summary


def build_report(
    slots: list[str],
    scripts: dict[str, dict | None],
    include_se: bool = True,
    generated_at: datetime.datetime | None = None,
    readings_block: str = "",
    readings_summary: dict | None = None,
) -> dict:
    """枠の一覧と台本から、集計＋本文を組み立てる（I/O なし）。

    `readings_block`（読みの学習状況）は台本の前に置く。日次レポートを開いた
    ときに「今日どの補正が効いて、どこが未固定だったか」が先に見えるようにする。
    """
    if not slots:
        raise ValueError("slots is empty")
    generated = generated_at or datetime.datetime.now(JST)
    found = [slot for slot in slots if scripts.get(slot)]
    missing = [slot for slot in slots if not scripts.get(slot)]

    total_lines = 0
    total_chars = 0
    for slot in found:
        script = scripts[slot] or {}
        for line in script.get("lines") or []:
            if not isinstance(line, dict):
                continue
            total_lines += 1
            total_chars += len(str(line.get("text") or ""))

    header = [
        "# KIKI-MIMI シナリオレポート",
        f"対象: {slots[0]} 〜 {slots[-1]}（{len(slots)} 枠）",
        f"生成: {generated.strftime('%Y-%m-%dT%H:%M:%S%z')}",
        f"台本あり: {len(found)} 枠 / 台本なし: {len(missing)} 枠",
        f"合計: {total_lines} 行 / {total_chars} 文字",
    ]
    if missing:
        header.append("台本なし: " + ", ".join(missing))

    pieces = ["\n".join(header)]
    if readings_block.strip():
        pieces.append(readings_block.strip())
    structure_block, structure_summary = build_structure_block(slots, scripts)
    if structure_block.strip():
        pieces.append(structure_block.strip())
    blocks = [format_slot_block(slot, scripts[slot] or {}, include_se) for slot in found]
    if blocks:
        pieces.append("\n\n".join(blocks))
    text = "\n\n".join(pieces) + "\n"
    return {
        "text": text,
        "start": slots[0],
        "end": slots[-1],
        "slots": len(slots),
        "found": len(found),
        "missing": missing,
        "lines": total_lines,
        "chars": total_chars,
        "readings": readings_summary,
        "structure": structure_summary,
    }


def build_discord_message(report: dict) -> str:
    """Discord のメッセージ本文（全文は添付ファイル）。2000 文字制限に収める。"""
    lines = [
        "🗒️ **KIKI-MIMI シナリオ日次レポート**",
        f"・対象: `{report['start']}` 〜 `{report['end']}`（{report['slots']} 枠）",
        f"・台本あり: {report['found']} 枠 / 台本なし: {len(report['missing'])} 枠",
        f"・合計: {report['lines']} 行 / {report['chars']} 文字",
    ]
    readings = report.get("readings")
    if isinstance(readings, dict):
        lines.append(
            f"・読み: 辞書 {_comma(readings['dict'])} 語"
            f"（未使用 {_comma(readings.get('unused', 0))} 語）"
        )
        lines.append(f"・読みが未固定の箇所: {_comma(readings['unpinned'])} 種")
        if int(readings.get("prepassSlots") or 0) > 0:
            lines.append(
                f"・先読み: {_comma(readings.get('prepassSlots', 0))} 枠"
                f" / {_comma(readings.get('prepassCalls', 0))} 呼び出し"
                f"（{_comma(readings.get('prepassTokens', 0))} tok）"
                f" / 採用 {_comma(readings.get('prepassAccepted', 0))} 語"
                f" / 反映 {_comma(readings.get('prepassLinesChanged', 0))} 行"
            )
    if report["missing"]:
        listed = ", ".join(report["missing"][:6])
        more = " ほか" if len(report["missing"]) > 6 else ""
        lines.append(f"・台本なし: {listed}{more}")
    structure = report.get("structure")
    if isinstance(structure, dict) and int(structure.get("flagged") or 0) > 0:
        listed = ", ".join(str(slot) for slot in (structure.get("slots") or [])[:4])
        more = " ほか" if len(structure.get("slots") or []) > 4 else ""
        lines.append(
            f"・⚠️ 構成の見張り: {int(structure['flagged'])} 枠（{listed}{more}）"
            "＝同じ台詞の繰り返し・長い無言"
        )
    lines.append("・全文は添付の .txt を参照してください")
    return "\n".join(lines)[:DISCORD_MAX_LEN]


def build_multipart(payload: dict, filename: str, content: bytes) -> tuple[bytes, str]:
    """Discord Webhook の multipart/form-data（payload_json + files[0]）を作る。"""
    boundary = "----kikimimi" + uuid.uuid4().hex
    payload_raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    parts = [
        f"--{boundary}\r\n".encode("utf-8"),
        b'Content-Disposition: form-data; name="payload_json"\r\n',
        b"Content-Type: application/json; charset=utf-8\r\n\r\n",
        payload_raw,
        b"\r\n",
        f"--{boundary}\r\n".encode("utf-8"),
        f'Content-Disposition: form-data; name="files[0]"; filename="{filename}"\r\n'.encode("utf-8"),
        b"Content-Type: text/plain; charset=utf-8\r\n\r\n",
        content,
        b"\r\n",
        f"--{boundary}--\r\n".encode("utf-8"),
    ]
    return b"".join(parts), boundary


def send_discord_report(webhook: str, report: dict, text: str, filename: str) -> bool:
    """Discord Webhook へ集計メッセージ＋台本 .txt を送る（未設定なら False）。"""
    url = (webhook or "").strip()
    if not url:
        return False
    payload = {
        "content": build_discord_message(report),
        "allowed_mentions": {"parse": []},  # 誤メンション防止
        "attachments": [{"id": 0, "filename": filename}],
    }
    body, boundary = build_multipart(payload, filename, text.encode("utf-8"))
    http_request(
        url,
        method="POST",
        raw_body=body,
        headers={"content-type": f"multipart/form-data; boundary={boundary}"},
        timeout=60.0,
    )
    return True


# =========================================================
# API
# =========================================================


def fetch_scripts(api: InternalApi, slots: list[str]) -> dict[str, dict | None]:
    """`POST /internal/slot-script` で 1 枠ずつ読む（無い枠は None）。"""
    scripts: dict[str, dict | None] = {}
    for slot in slots:
        try:
            data = api.post("slot-script", {"slot": slot}, timeout=60.0)
        except GenerateError as err:
            # 台本が無い枠（休止・案件・失敗）は 404。それ以外は異常として止める。
            if err.code.endswith("_404"):
                scripts[slot] = None
                print(f"[INFO] slot={slot} status=missing")
                continue
            raise
        lines = data.get("lines")
        if data.get("ok") is False or not isinstance(lines, list) or not lines:
            scripts[slot] = None
            reason = str(data.get("error") or "no_lines")
            print(f"[INFO] slot={slot} status=skip reason={reason}")
            continue
        scripts[slot] = data
        print(f"[INFO] slot={slot} status=ok lines={len(lines)}")
    return scripts


# =========================================================
# エントリポイント
# =========================================================


def default_out_path(slots: list[str]) -> Path:
    first = slots[0].replace(":", "")
    last = slots[-1].replace(":", "")
    return DEFAULT_OUT_DIR / f"scenario-{first}-{last}.txt"


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="過去 N 時間の台本（シナリオ）を 1 枚のテキストにまとめる"
    )
    parser.add_argument(
        "--hours",
        type=int,
        default=DEFAULT_HOURS,
        help=f"何時間ぶんを集めるか（1〜{MAX_HOURS}・既定: {DEFAULT_HOURS}）",
    )
    parser.add_argument(
        "--end-slot", help="終了枠 YYYY-MM-DDTHH:00（JST）。省略時は直近の終わった枠"
    )
    parser.add_argument("--out", help="出力ファイル（既定: .tmp/reports/scenario-*.txt）")
    parser.add_argument(
        "--discord",
        action="store_true",
        help="Discord Webhook（DISCORD_WEBHOOK_SCENARIO）へ .txt を添付して送る",
    )
    parser.add_argument("--no-se", action="store_true", help="効果音の行を出さない")
    parser.add_argument(
        "--no-readings",
        action="store_true",
        help="「読み（TTS）と辞書の学習状況」の節を出さない",
    )
    parser.add_argument(
        "--export-dict",
        nargs="?",
        const=str(DEFAULT_READINGS_OUT),
        help="読み辞書を VOICEVOX のユーザー辞書 JSON として書き出す"
        f"（既定 {DEFAULT_READINGS_OUT}）",
    )
    parser.add_argument(
        "--allow-empty",
        action="store_true",
        help="台本が 0 件でも成功扱いにする（既定は失敗）",
    )
    parser.add_argument("--site-base-url", help="SITE_BASE_URL を上書き")
    parser.add_argument(
        "--self-test", action="store_true", help="ネットワークを使わないセルフテスト"
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    load_dotenv(REPO_ROOT / ".env")
    args = parse_args(list(argv) if argv is not None else sys.argv[1:])

    if args.self_test:
        return self_test()

    if not 1 <= args.hours <= MAX_HOURS:
        print(f"[ERROR] --hours は 1〜{MAX_HOURS} で指定してください", file=sys.stderr)
        return 2

    end_slot = (args.end_slot or "").strip() or report_end_slot()
    try:
        parse_slot(end_slot)
    except ValueError:
        print(
            f"[ERROR] --end-slot は YYYY-MM-DDTHH:MM 形式で指定してください（{end_slot}）",
            file=sys.stderr,
        )
        return 2

    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] status=failed code={err.code} detail={err.detail}", file=sys.stderr)
        return 2

    api = InternalApi(site, token)
    try:
        slots = list_slots(api, end_slot, args.hours)
    except GenerateError as err:
        print(f"[ERROR] status=failed code={err.code} detail={err.detail}", file=sys.stderr)
        return 1
    if not slots:
        print(
            f"[ERROR] {end_slot} までの {args.hours} 時間に台本がありません"
            "（--end-slot / --hours を確認してください）",
            file=sys.stderr,
        )
        return 1

    try:
        scripts = fetch_scripts(api, slots)
    except GenerateError as err:
        print(f"[ERROR] status=failed code={err.code} detail={err.detail}", file=sys.stderr)
        return 1

    readings_block = ""
    readings_summary: dict | None = None
    if not args.no_readings:
        start_slot, end_slot_window = window_bounds(end_slot, args.hours)
        prepass_rows = fetch_prepass(api, start_slot, end_slot_window)
        readings_block, readings_summary = gather_readings(scripts, prepass_rows)
        print(
            f"[INFO] status=readings dict={readings_summary['dict']}"
            f" used={readings_summary['usedWords']}/{readings_summary['hits']}"
            f" unpinned={readings_summary['unpinned']}"
            f" prepass={readings_summary['prepassSlots']}"
            f" calls={readings_summary['prepassCalls']}"
            f" accepted={readings_summary['prepassAccepted']}"
        )

    if args.export_dict:
        d1 = parse_readings(_first_readings(scripts))
        written = write_voicevox_dict(Path(args.export_dict), merge_readings(d1))
        print(
            f"[INFO] status=export voicevox_user_dict={written['path']}"
            f" entries={written['entries']} skipped={len(written['skipped'])}"
        )
        for word in written["skipped"][:10]:
            print(f"[WARN] 書き出せない語: {word}（読みがカタカナでない）")

    report = build_report(
        slots,
        scripts,
        include_se=not args.no_se,
        readings_block=readings_block,
        readings_summary=readings_summary,
    )
    out = Path(args.out) if args.out else default_out_path(slots)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(report["text"], encoding="utf-8")
    print(
        f"[INFO] status=report path={out} slots={report['found']}/{report['slots']}"
        f" lines={report['lines']} chars={report['chars']}"
    )

    if report["found"] == 0:
        if not args.allow_empty:
            print(
                "[ERROR] 台本が 1 件も取得できませんでした（--allow-empty で成功扱い）",
                file=sys.stderr,
            )
            return 1
        print("[WARN] 台本が 1 件もありません")

    if args.discord:
        webhook = env("DISCORD_WEBHOOK_SCENARIO") or env("DISCORD_WEBHOOK_ALERT")
        if not webhook:
            print(
                "[WARN] DISCORD_WEBHOOK_SCENARIO / DISCORD_WEBHOOK_ALERT が未設定のため送信しません"
            )
        else:
            try:
                send_discord_report(webhook, report, report["text"], out.name)
            except GenerateError as err:
                print(
                    f"[ERROR] discord status=failed code={err.code} detail={err.detail}",
                    file=sys.stderr,
                )
                return 1
            print("[INFO] status=discord sent")
    return 0


# =========================================================
# セルフテスト（CI / ローカル共通・ネットワークなし）
# =========================================================


def _raises_value_error(func) -> bool:
    try:
        func()
    except ValueError:
        return True
    return False


def self_test() -> int:
    failed = 0

    def check(label: str, actual: object, expected: object) -> None:
        nonlocal failed
        if actual == expected:
            print(f"[OK] {label} = {actual}")
        else:
            print(f"[NG] {label}: actual={actual} expected={expected}")
            failed += 1

    # 回の計算（JST 固定・分単位。30 分の格子では数えない）
    check(
        "24 時間の窓",
        window_bounds("2026-12-06T23:37", 24),
        ("2026-12-05T23:37", "2026-12-06T23:37"),
    )
    check(
        "実在する回だけを古い順に",
        window_slots(
            [
                "2026-12-06T23:37",
                "2026-12-06T12:05",
                "2026-12-05T23:36",
                "2026-12-06T20:00",
            ],
            "2026-12-06T23:37",
            24,
        ),
        ["2026-12-06T12:05", "2026-12-06T20:00", "2026-12-06T23:37"],
    )
    check(
        "月をまたぐ窓",
        window_bounds("2026-12-01T02:07", 4),
        ("2026-11-30T22:07", "2026-12-01T02:07"),
    )
    now_utc = datetime.datetime(2026, 12, 6, 15, 10, tzinfo=datetime.timezone.utc)  # 00:10 JST
    check("既定の末尾は分単位", report_end_slot(now_utc), "2026-12-07T00:10")
    check("不正な slot", _raises_value_error(lambda: parse_slot("2026-12-06 23:00")), True)

    # 1 枠の整形（属性名・効果音・平均間隔）
    sample = {
        "slot": "2026-12-06T23:00",
        "sceneNote": "夜の店内",
        "castIds": ["young_man", "plain_woman"],
        "attributes": {"young_man": "若い男性", "plain_woman": "女子高生"},
        "lines": [
            {"t": 10.0, "speaker_id": "young_man", "text": "……ここ、静かでいいですね。"},
            {"t": 13.0, "speaker_id": "plain_woman", "text": "ですね。"},
        ],
        "se": [{"t": 11.5, "sound": "cup_put", "label": "カップを置く音"}],
    }
    block = format_slot_block("2026-12-06T23:00", sample)
    check("場面の見出し", "sceneNote: 夜の店内" in block, True)
    check("話者名（属性）", "[00:10] 若い男性: ……ここ、静かでいいですね。" in block, True)
    check("効果音の行", "[00:11] SE: カップを置く音（cup_put）" in block, True)
    check(
        "効果音を消せる",
        "SE:" not in format_slot_block("2026-12-06T23:00", sample, include_se=False),
        True,
    )
    check("行数と平均間隔", "lines: 2 / SFX: 1 / 平均間隔: 3.0 秒" in block, True)

    # レポート全体（台本なしの枠も一覧に出す）
    scripts = {"2026-12-06T23:00": sample, "2026-12-06T22:00": None}
    report = build_report(
        ["2026-12-06T22:00", "2026-12-06T23:00"],
        scripts,
        generated_at=datetime.datetime(2026, 12, 7, 0, 10, tzinfo=JST),
    )
    check("台本あり / なし", (report["found"], len(report["missing"])), (1, 1))
    check("合計行数", report["lines"], 2)
    check("台本なしの一覧", "台本なし: 2026-12-06T22:00" in report["text"], True)

    # 構成の見張り（同じ台詞の繰り返し・長い無言）
    loop_script = {
        "slot": "2026-12-06T21:00",
        "durationSec": 3600.0,
        "lines": [
            {"t": index * 150.0, "speaker_id": "a", "text": "お疲れ様でした。"}
            for index in range(18)
        ],
    }
    watch_text, watch_summary = build_structure_block(
        ["2026-12-06T21:00"], {"2026-12-06T21:00": loop_script}
    )
    check("構成の見張り: 同じ一文を拾う", "同一文×18" in watch_text, True)
    check("構成の見張り: 挨拶を拾う", "お疲れ様×18" in watch_text, True)
    check("構成の見張り: 該当枠の数", watch_summary["flagged"], 1)
    # ト書き（動作の説明）がセリフに混ざる枠
    tokugaki_script = {
        "slot": "2026-12-06T20:00",
        "durationSec": 3600.0,
        "lines": [
            {"t": 10.0, "speaker_id": "a", "text": "今夜は冷えますね。"},
            {"t": 20.0, "speaker_id": "a", "text": "カップを丁寧に受け皿へと戻す。"},
            {"t": 30.0, "speaker_id": "a", "text": "伝票を端に寄せる。"},
        ],
    }
    tokugaki_text, tokugaki_summary = build_structure_block(
        ["2026-12-06T20:00"], {"2026-12-06T20:00": tokugaki_script}
    )
    check("構成の見張り: ト書きを拾う", "ト書き×2" in tokugaki_text, True)
    check("構成の見張り: ト書きの枠を数える", tokugaki_summary["flagged"], 1)
    # 1 人枠なのに居ない相手へ呼びかけている枠
    solo_script = {
        "slot": "2026-12-06T02:30",
        "durationSec": 1800.0,
        "castIds": ["young_man"],
        "lines": [
            {"t": 10.0, "speaker_id": "a", "text": "夜が明けるのは早いな。"},
            {"t": 20.0, "speaker_id": "a", "text": "ねえ、先輩はどうしてる？"},
            {"t": 30.0, "speaker_id": "a", "text": "先輩の言う通りだな。"},
        ],
    }
    solo_text, solo_summary = build_structure_block(
        ["2026-12-06T02:30"], {"2026-12-06T02:30": solo_script}
    )
    check("構成の見張り: 呼びかけを拾う", "呼びかけ×2" in solo_text, True)
    check("構成の見張り: 呼びかけの枠を数える", solo_summary["flagged"], 1)
    # 同じ話者が 3 行以上続く枠（プロンプトは 2 行まで。2026-12-24T05:28 で 4 行）
    run_script = {
        "slot": "2026-12-06T05:28",
        "durationSec": 3600.0,
        "lines": [
            {"t": 10.0, "speaker_id": "a", "text": "朝から冷えますね。"},
            {"t": 16.0, "speaker_id": "b", "text": "本当に冷えますね。"},
            {"t": 22.0, "speaker_id": "a", "text": "指先がかじかみますね。"},
            {"t": 28.0, "speaker_id": "a", "text": "手袋を忘れてしまいました。"},
            {"t": 34.0, "speaker_id": "a", "text": "ポケットに入れておけばよかった。"},
            {"t": 40.0, "speaker_id": "b", "text": "次からは気をつけてくださいね。"},
        ],
    }
    run_text, run_summary = build_structure_block(
        ["2026-12-06T05:28"], {"2026-12-06T05:28": run_script}
    )
    check("構成の見張り: 同じ話者の連続を拾う", "同一話者×3行" in run_text, True)
    check("構成の見張り: 同じ話者の連続の枠を数える", run_summary["flagged"], 1)
    # 2 行の連続は自然なので拾わない
    pair_script = {
        "slot": "2026-12-06T05:30",
        "durationSec": 3600.0,
        "lines": [
            {"t": 10.0, "speaker_id": "a", "text": "朝から冷えますね。"},
            {"t": 16.0, "speaker_id": "a", "text": "手袋を忘れてしまいました。"},
            {"t": 22.0, "speaker_id": "b", "text": "次からは気をつけてくださいね。"},
        ],
    }
    pair_text, pair_summary = build_structure_block(
        ["2026-12-06T05:30"], {"2026-12-06T05:30": pair_script}
    )
    check(
        "構成の見張り: 2 行の連続は拾わない",
        (pair_summary["flagged"], "同一話者" in pair_text),
        (0, False),
    )
    clean_text, clean_summary = build_structure_block(
        ["2026-12-06T23:00"], {"2026-12-06T23:00": sample}
    )
    check(
        "構成の見張り: 問題なしの表示",
        (clean_summary["flagged"], "該当なし" in clean_text),
        (0, True),
    )
    message = build_discord_message(report)
    check("Discord の上限内", len(message) <= DISCORD_MAX_LEN, True)
    check("Discord に件数", "台本あり: 1 枠 / 台本なし: 1 枠" in message, True)

    # 読み（TTS）と辞書の学習状況（誤読の検出は外部プロジェクト＝ここでは辞書の状態だけ）
    block, summary = build_readings_block(
        usage={
            "total": 150,
            "usedWords": 2,
            "hits": 5,
            "unused": 148,
            "used": {"珈琲": 3, "焙煎": 2},
        },
        unpinned=[{"form": "行ってきます", "count": 2, "readings": ["イ", "ユ"]}],
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
    )
    check("読みの見出し", "## 読み（TTS）と辞書の学習状況" in block, True)
    check("辞書の内訳", "- 辞書: 既定 142 語 + D1 8 語 = 150 語" in block, True)
    check("適用の件数", "- 今日の適用: 2 語 / 5 回（未使用の登録語 148 語）" in block, True)
    check("未固定の読み", "行ってきます ×2（イ/ユ）" in block, True)
    check("外部ツールの案内", "reading-issues" in block and "audit-manifest" in block, True)
    check("集計", (summary["dict"], summary["unpinned"], summary["unused"]), (150, 1, 148))

    empty_block, empty_summary = build_readings_block(
        usage={"total": 150, "usedWords": 0, "hits": 0, "unused": 150, "used": {}},
        unpinned=[],
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
    )
    check("未固定なしの表示", "- 読みが未固定の箇所: なし" in empty_block, True)
    check("未固定なしの集計", empty_summary["unpinned"], 0)

    # 台本からの集計（VOICEVOX に繋がない＝オフラインでも動く経路）
    readings_scripts = {
        "2026-12-06T23:00": {
            "lines": [
                {"t": 10.0, "text": "そろそろ行こっか。珈琲も淹れる？"},
                {"t": 13.0, "text": "焙煎が変わったんだ。"},
            ],
            "readings": {"濃厚": "ノウコウ"},
        }
    }
    offline_block, offline_summary = gather_readings(readings_scripts)
    check(
        "gather_readings の適用",
        (offline_summary["hits"], offline_summary["usedWords"]),
        (4, 4),
    )
    check("gather_readings の D1", offline_summary["dictD1"], 1)
    check(
        "gather_readings の辞書数",
        offline_summary["dict"],
        len(DEFAULT_READINGS) + 1,
    )
    check("gather_readings の未固定", offline_summary["unpinned"], 0)
    check("gather_readings の辞書内訳", "行こっか ×1" in offline_block, True)

    with_readings = build_report(
        ["2026-12-06T23:00"],
        scripts,
        generated_at=datetime.datetime(2026, 12, 7, 0, 10, tzinfo=JST),
        readings_block=block,
        readings_summary=summary,
    )
    check("レポートに読みの節", "## 読み（TTS）と辞書の学習状況" in with_readings["text"], True)
    check(
        "読みの節は台本より前",
        with_readings["text"].index("## 読み（TTS）") < with_readings["text"].index("## 2026-12-06T23:00"),
        True,
    )
    check("レポートの集計", with_readings["readings"]["dict"], 150)
    message_readings = build_discord_message(with_readings)
    check(
        "Discord に読みの集計",
        "・読み: 辞書 150 語（未使用 148 語）" in message_readings,
        True,
    )
    check("Discord の上限（読みあり）", len(message_readings) <= DISCORD_MAX_LEN, True)

    # 先読み（reading prepass）: 消費（calls / tokens）と効き具合（候補 → 採用 → 反映）を並べる
    prepass_rows = [
        {
            "slot": "2026-12-06T23:00",
            "calls": 1,
            "promptTokens": 320,
            "outputTokens": 48,
            "candidates": 3,
            "occurrences": 6,
            "sent": 3,
            "returned": 2,
            "accepted": 1,
            "contextDependent": 1,
            "rejected": 0,
            "applied": 0,
            "linesChanged": 0,
            "skipReason": "",
            "words": [
                {"word": "焙煎", "reading": "バイセン", "decision": "accepted", "count": 4},
                {"word": "銀杏", "reading": "イチョウ", "decision": "context_dependent", "count": 1},
                {"word": "電波", "reading": "", "decision": "low_confidence", "count": 1},
            ],
        },
        {
            "slot": "2026-12-06T23:30",
            "calls": 0,
            "promptTokens": 0,
            "outputTokens": 0,
            "candidates": 0,
            "skipReason": "quota_tight",
            "words": [],
        },
        {
            "slot": "2026-12-07T00:00",
            "calls": 1,
            "promptTokens": 300,
            "outputTokens": 40,
            "accepted": 1,
            "skipReason": "failed",
            "words": [{"word": "焙煎", "reading": "バイセン", "decision": "accepted", "count": 2}],
        },
    ]
    prepass = summarize_prepass(prepass_rows)
    check("先読みの枠数", (prepass["slots"], prepass["recorded"], prepass["skipped"]), (3, 1, 2))
    check(
        "先読みの消費",
        (prepass["calls"], prepass["promptTokens"], prepass["outputTokens"]),
        (2, 620, 88),
    )
    check("先読みの効き", (prepass["candidates"], prepass["sent"], prepass["accepted"]), (3, 3, 2))
    check("先読みの飛ばした理由", prepass["skipReasons"], {"quota_tight": 1, "failed": 1})
    check("先読みの判定の内訳", prepass["decisions"]["accepted"], 2)
    check(
        "先読みの採用語は出現数順",
        prepass["words"][0],
        {"word": "焙煎", "reading": "バイセン", "count": 6},
    )
    prepass_block, prepass_summary = build_readings_block(
        usage={"total": 150, "usedWords": 0, "hits": 0, "unused": 150, "used": {}},
        unpinned=[],
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
        prepass=prepass,
    )
    check(
        "先読みの枠の行",
        "- 先読み（Gemini）: 3 枠（記録 1 / スキップ 2）" in prepass_block,
        True,
    )
    check(
        "先読みの消費の行",
        "呼び出し 2 回 / 入力 620 tok・出力 88 tok" in prepass_block,
        True,
    )
    check("先読みの効きの行", "候補 3 語 → 送信 3 → 応答 2 → 採用 2" in prepass_block, True)
    check("先読みの反映の行", "反映 0 語 / 0 行" in prepass_block, True)
    check(
        "先読みのスキップ理由",
        "- 先読みを飛ばした枠: quota_tight 1・failed 1" in prepass_block,
        True,
    )
    check("先読みの採用語の行", "焙煎→バイセン ×6" in prepass_block, True)
    check(
        "先読みの集計",
        (
            prepass_summary["prepassSlots"],
            prepass_summary["prepassCalls"],
            prepass_summary["prepassTokens"],
        ),
        (3, 2, 708),
    )
    check(
        "先読みの集計（効き）",
        (prepass_summary["prepassAccepted"], prepass_summary["prepassLinesChanged"]),
        (2, 0),
    )
    no_prepass_block, no_prepass_summary = build_readings_block(
        usage={"total": 150, "usedWords": 0, "hits": 0, "unused": 150, "used": {}},
        unpinned=[],
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
    )
    check("先読みの記録なし", "- 先読み（Gemini）: 記録なし" in no_prepass_block, True)
    check("先読みなしの集計", no_prepass_summary["prepassSlots"], 0)
    with_prepass = build_report(
        ["2026-12-06T23:00"],
        scripts,
        generated_at=datetime.datetime(2026, 12, 7, 0, 10, tzinfo=JST),
        readings_block=prepass_block,
        readings_summary=prepass_summary,
    )
    message_prepass = build_discord_message(with_prepass)
    check(
        "Discord に先読みの集計",
        "・先読み: 3 枠 / 2 呼び出し（708 tok） / 採用 2 語 / 反映 0 行" in message_prepass,
        True,
    )

    # fetch_prepass: 通信失敗でも止めない（未デプロイの環境でレポートを落とさない）
    class _Api:
        def __init__(self, payload=None, fail: bool = False) -> None:
            self.payload = payload
            self.fail = fail
            self.calls: list[tuple[str, dict]] = []

        def get(self, endpoint: str, params: dict | None = None) -> dict:
            self.calls.append((endpoint, params or {}))
            if self.fail:
                raise GenerateError("api_timeout", "test")
            return self.payload or {}

    api_ok = _Api({"rows": prepass_rows + ["x"]})
    fetched = fetch_prepass(api_ok, "2026-12-06T00:00", "2026-12-07T00:00")
    check("fetch_prepass の送り先", api_ok.calls[0][0], "reading-prep")
    check("fetch_prepass の範囲", api_ok.calls[0][1].get("from"), "2026-12-06T00:00")
    check("fetch_prepass は dict の行だけ", len(fetched), 3)
    check(
        "fetch_prepass は失敗で空",
        fetch_prepass(_Api(fail=True), "2026-12-06T00:00", "2026-12-07T00:00"),
        [],
    )

    # list_slots: 一覧は withAudio=0（サーバーが R2 を HEAD しない）で引き、
    # 30 秒では切らない（2026-12-22 の Daily scenario report #17 は api_timeout）。
    class _ListApi:
        def __init__(self) -> None:
            self.call: dict = {}

        def get(self, endpoint: str, params: dict | None = None, **kwargs) -> dict:
            self.call = {"endpoint": endpoint, "params": params or {}, **kwargs}
            return {
                "slots": [
                    {"slot": "2026-12-06T10:00"},
                    {"slot": "2026-12-07T10:00"},
                ]
            }

    list_api = _ListApi()
    listed = list_slots(list_api, "2026-12-06T23:59", 24)
    check("list_slots の送り先", list_api.call.get("endpoint"), "audit-manifest")
    check(
        "list_slots は withAudio=0",
        (list_api.call.get("params") or {}).get("withAudio"),
        "0",
    )
    check("list_slots は 60 秒待つ", list_api.call.get("timeout"), 60.0)
    check("list_slots は窓で絞る", listed, ["2026-12-06T10:00"])

    # multipart（payload_json + files[0]）
    body, boundary = build_multipart(
        {"content": "x", "attachments": [{"id": 0, "filename": "scenario.txt"}]},
        "scenario.txt",
        "本文".encode("utf-8"),
    )
    raw = body.decode("utf-8", "ignore")
    check("multipart の boundary", boundary in raw, True)
    check("multipart のファイル名", 'filename="scenario.txt"' in raw, True)
    check("multipart の payload_json", 'name="payload_json"' in raw, True)

    if failed:
        print(f"\n{failed} 件の失敗")
        return 1
    print("\nシナリオレポートのセルフテスト: すべて OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
