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
    Candidate,
    audit_slots,
    count_unpinned,
    dictionary_usage,
    engine_available,
    make_reference,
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
    topic_switch_findings,
)

JST = datetime.timezone(datetime.timedelta(hours=9))
SLOT_FORMAT = "%Y-%m-%dT%H:00"
DEFAULT_HOURS = 24
MAX_HOURS = 168  # 1 週間まで（それ以上は D1 を直接見る）
DEFAULT_OUT_DIR = REPO_ROOT / ".tmp" / "reports"
DEFAULT_READINGS_OUT = DEFAULT_OUT_DIR / "voicevox-user_dict.json"
DEFAULT_READINGS_CANDIDATES = DEFAULT_OUT_DIR / "readings-candidates.json"
DEFAULT_ENGINE = "http://127.0.0.1:50021"
READINGS_LIST_LIMIT = 8  # レポートに並べる語数（全体は JSON 側）


# =========================================================
# 枠の計算（JST 固定）
# =========================================================


def parse_slot(slot: str) -> datetime.datetime:
    """`YYYY-MM-DDTHH:00`（JST）を naive datetime にする。"""
    if not isinstance(slot, str) or not SLOT_RE.match(slot.strip()):
        raise ValueError("invalid slot")
    return datetime.datetime.strptime(slot.strip(), "%Y-%m-%dT%H:%M")


def slot_range(end_slot: str, hours: int) -> list[str]:
    """`end_slot` を末尾として、1 時間刻みの枠を `hours` 個返す（古い順）。"""
    end = parse_slot(end_slot)
    return [
        (end - datetime.timedelta(hours=offset)).strftime(SLOT_FORMAT)
        for offset in range(hours - 1, -1, -1)
    ]


def latest_completed_slot(now: datetime.datetime | None = None) -> str:
    """直近の「終わった枠」を返す（実行中の枠は含めない）。

    毎日 00:10 JST に回すと、前日の 23:00 枠が末尾になる。
    """
    current = now or datetime.datetime.now(datetime.timezone.utc)
    hour = current.astimezone(JST).replace(minute=0, second=0, microsecond=0)
    return (hour - datetime.timedelta(hours=1)).strftime(SLOT_FORMAT)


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
        if not flags:
            continue
        rows.append({"slot": slot, "pauses": pauses, "flags": flags})

    summary = {
        "flagged": len(rows),
        "slots": [str(row["slot"]) for row in rows],
        "pauses": sum(int(row["pauses"]) for row in rows),
    }
    head = ["## 構成の見張り（同じ台詞の繰り返し・無言・定型句）", ""]
    if not rows:
        head.append("- 該当なし（同じ台詞の繰り返し・長い無言・定型句の多用は見つかりませんでした）")
        return "\n".join(head), summary
    for row in rows:
        head.append(
            f"- `{row['slot']}`: 「……」{int(row['pauses'])} 行 / "
            + " / ".join(str(flag) for flag in row["flags"])
        )
    head.append("")
    head.append(
        f"合計: {len(rows)} 枠。同じ台詞を並べて尺を埋めていないか、"
        "無言が長すぎないかを確認してください"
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


def build_readings_block(
    *,
    usage: dict,
    unpinned: list[dict],
    audit: dict | None,
    dict_sizes: dict,
    engine_note: str = "",
    suggested_count: int = 0,
    limit: int = READINGS_LIST_LIMIT,
) -> tuple[str, dict]:
    """「読み（TTS）と辞書の学習状況」の節と、Discord 用の集計を作る（I/O なし）。

    辞書の学習状況＝登録語が今日どれだけ効いたか（未使用語の数）＋まだ読みを
    固定していない箇所。VOICEVOX に繋がるときは実際のモーラ照合まで行う。
    """
    candidates = (audit or {}).get("candidates") or []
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

    if audit is None:
        lines.append(f"- VOICEVOX 照合: スキップ（{engine_note or 'エンジン未接続'}）")
    else:
        lines.append(
            f"- VOICEVOX 照合: {len(audit.get('slots') or [])} 枠 /"
            f" {_comma(audit.get('checked', 0))} 行（読みなし {_comma(audit.get('skipped', 0))} 行）"
            f" → 誤読候補 {len(candidates)} 語"
        )
        for item in candidates[:limit]:
            actuals = " / ".join(item.actuals) or "-"
            kind = "辞書が効いていない" if item.kind == "dictionary" else "未登録"
            mark = "⚠️ " if item.kind == "dictionary" else ""
            lines.append(
                f"  - {mark}{item.word}（{kind}）期待 {item.expected} / 実際 {actuals}"
                f" ×{_comma(item.count)}"
            )
        if audit.get("errors"):
            lines.append(f"  - クエリ失敗: {_comma(len(audit['errors']))} 行")
        if suggested_count:
            lines.append(
                f"  - 辞書へ追記できる候補（読みが 1 つに定まった語）: {_comma(suggested_count)} 語"
            )

    lines.append("")
    lines.append(
        "> 候補は耳で確認してから `DEFAULT_READINGS` か D1 `tts_readings` へ足してください"
        "（自動登録はしません）。辞書全体は `--export-dict` で VOICEVOX のユーザー辞書として"
        "書き出せます。"
    )

    summary = {
        "dict": int(dict_sizes.get("merged", 0) or 0),
        "dictDefault": int(dict_sizes.get("default", 0) or 0),
        "dictD1": int(dict_sizes.get("d1", 0) or 0),
        "usedWords": int(usage.get("usedWords", 0) or 0),
        "hits": int(usage.get("hits", 0) or 0),
        "unused": int(usage.get("unused", 0) or 0),
        "unpinned": len(unpinned),
        "engine": audit is not None,
        "audited": len((audit or {}).get("slots") or []),
        "checked": int((audit or {}).get("checked", 0) or 0),
        "candidates": len(candidates),
        "dictionaryIssues": sum(1 for item in candidates if item.kind == "dictionary"),
        "suggested": int(suggested_count),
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
    scripts: dict[str, dict | None],
    *,
    engine: str = DEFAULT_ENGINE,
    use_engine: bool = True,
    use_sudachi: bool = True,
    use_ipadic: bool = True,
    ipadic_dir: str | Path | None = None,
    limit: int = 0,
    candidates_path: Path | None = None,
) -> tuple[str, dict]:
    """台本から読みの学習状況を集計し、節のテキストと集計を返す（I/O あり）。

    VOICEVOX に到達できないとき（＝GitHub Actions の日次レポートなど）は
    モーラ照合をスキップし、辞書の適用状況と未固定の読みだけを出す。
    `candidates_path` を渡すと、照合できたときに誤読候補も JSON へ残す
    （`{slot}.suggested.json` と同じ内容を 1 本にまとめたもの）。
    """
    texts = slot_texts(scripts)
    d1 = parse_readings(_first_readings(scripts))
    merged = merge_readings(d1)
    usage = dictionary_usage(texts, merged)
    risky = polyphonic_kanji(merged)
    unpinned = count_unpinned(texts, merged, risky)

    audit: dict | None = None
    engine_note = ""
    found_scripts = {slot: data for slot, data in scripts.items() if isinstance(data, dict)}
    if not use_engine:
        engine_note = "エンジン照合は無効"
    elif not found_scripts:
        engine_note = "台本なし"
    elif not engine_available(engine):
        engine_note = f"エンジンに接続できません: {engine}"
    else:
        # SudachiPy（任意）＋ IPADic（任意）。どちらも無ければ辞書語だけを照合する。
        reference = make_reference(
            use_sudachi=use_sudachi,
            ipadic_dir=ipadic_dir or env("IPADIC_DIR", "") or None,
            use_ipadic=use_ipadic,
        )
        audit = audit_slots(found_scripts, merged, engine, reference, limit)
        if candidates_path is not None:
            write_candidates(candidates_path, audit, unpinned)

    block, summary = build_readings_block(
        usage=usage,
        unpinned=unpinned,
        audit=audit,
        dict_sizes={
            "default": len(DEFAULT_READINGS),
            "d1": len(d1),
            "merged": len(merged),
        },
        engine_note=engine_note,
        suggested_count=len((audit or {}).get("suggestedReadings") or {}),
    )
    return block, summary


def write_candidates(path: Path, audit: dict, unpinned: list[dict]) -> None:
    """誤読候補と「読みが未固定の箇所」を JSON に残す（人が確認するための下書き）。"""
    payload = {
        "generatedAt": datetime.datetime.now(JST).isoformat(timespec="seconds"),
        "audited": audit.get("slots") or [],
        "checked": audit.get("checked", 0),
        "suggestedReadings": audit.get("suggestedReadings") or {},
        "candidates": [
            {
                "word": item.word,
                "expected": item.expected,
                "actual": item.actuals,
                "kind": item.kind,
                "count": item.count,
                "sample": item.sample,
            }
            for item in audit.get("candidates") or []
        ],
        "unpinned": unpinned,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[INFO] status=readings_candidates path={path} candidates={len(payload['candidates'])}")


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
        if readings.get("engine"):
            detail = (
                f"・読み: 辞書 {_comma(readings['dict'])} 語 / 誤読候補 {_comma(readings['candidates'])} 語"
                f"（照合 {_comma(readings['audited'])} 枠・{_comma(readings['checked'])} 行）"
            )
        else:
            detail = f"・読み: 辞書 {_comma(readings['dict'])} 語 / 照合なし（エンジン未接続）"
        if readings.get("dictionaryIssues"):
            detail += f" ⚠️ 辞書が効いていない語 {_comma(readings['dictionaryIssues'])} 件"
        lines.append(detail)
        lines.append(f"・読みが未固定の箇所: {_comma(readings['unpinned'])} 種")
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
        help="「読み（TTS）と辞書の学習状況」の節を出さない（VOICEVOX への問い合わせもしない）",
    )
    parser.add_argument(
        "--readings-engine",
        help=f"VOICEVOX ENGINE の URL（既定: VOICEVOX_ENGINE_URL か {DEFAULT_ENGINE}）",
    )
    parser.add_argument(
        "--readings-lines",
        type=int,
        default=0,
        help="1 枠あたり先頭 N 行だけモーラ照合する（0=全部）",
    )
    parser.add_argument(
        "--no-sudachi", action="store_true", help="SudachiPy を読みの参照に使わない"
    )
    parser.add_argument(
        "--ipadic-dir",
        help="IPADic の辞書フォルダ（sys.dic 等）。既定は環境変数 IPADIC_DIR / リポジトリ直下 ipadic/",
    )
    parser.add_argument(
        "--no-ipadic", action="store_true", help="IPADic を読みの参照に使わない"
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

    end_slot = (args.end_slot or "").strip() or latest_completed_slot()
    try:
        slots = slot_range(end_slot, args.hours)
    except ValueError:
        print(
            f"[ERROR] --end-slot は YYYY-MM-DDTHH:00 形式で指定してください（{end_slot}）",
            file=sys.stderr,
        )
        return 2

    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] status=failed code={err.code} detail={err.detail}", file=sys.stderr)
        return 2

    try:
        scripts = fetch_scripts(InternalApi(site, token), slots)
    except GenerateError as err:
        print(f"[ERROR] status=failed code={err.code} detail={err.detail}", file=sys.stderr)
        return 1

    readings_block = ""
    readings_summary: dict | None = None
    if not args.no_readings:
        engine = (args.readings_engine or "").strip() or env("VOICEVOX_ENGINE_URL", DEFAULT_ENGINE)
        readings_block, readings_summary = gather_readings(
            scripts,
            engine=engine,
            use_sudachi=not args.no_sudachi,
            use_ipadic=not args.no_ipadic,
            ipadic_dir=(args.ipadic_dir or "").strip() or None,
            limit=max(0, int(args.readings_lines or 0)),
            candidates_path=DEFAULT_READINGS_CANDIDATES,
        )
        print(
            f"[INFO] status=readings dict={readings_summary['dict']}"
            f" used={readings_summary['usedWords']}/{readings_summary['hits']}"
            f" unpinned={readings_summary['unpinned']}"
            f" engine={'on' if readings_summary['engine'] else 'off'}"
            f" candidates={readings_summary['candidates']}"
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

    # 枠の計算（JST 固定）
    day = slot_range("2026-12-06T23:00", 24)
    check("24 枠の先頭", day[0], "2026-12-06T00:00")
    check("24 枠の末尾", day[-1], "2026-12-06T23:00")
    check("24 枠の件数", len(day), 24)
    check(
        "月をまたぐ",
        slot_range("2026-12-01T02:00", 4),
        ["2026-11-30T23:00", "2026-12-01T00:00", "2026-12-01T01:00", "2026-12-01T02:00"],
    )
    now_utc = datetime.datetime(2026, 12, 6, 15, 10, tzinfo=datetime.timezone.utc)  # 00:10 JST
    check("直近の完了枠", latest_completed_slot(now_utc), "2026-12-06T23:00")
    check("不正な枠", _raises_value_error(lambda: slot_range("2026-12-06 23:00", 1)), True)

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

    # 読み（TTS）と辞書の学習状況
    audit = {
        "slots": ["2026-12-06T23:00"],
        "checked": 120,
        "skipped": 4,
        "errors": [],
        "candidates": [
            Candidate("焙煎", "バイセン", ["ハイセン"], "dictionary", 3, 0, "焙煎した珈琲"),
            Candidate("平積み", "ヒラズミ", ["タイラズミ"], "unknown", 1, 0, "平積みの本"),
        ],
        "suggestedReadings": {"平積み": "ヒラズミ"},
    }
    block, summary = build_readings_block(
        usage={
            "total": 150,
            "usedWords": 2,
            "hits": 5,
            "unused": 148,
            "used": {"珈琲": 3, "焙煎": 2},
        },
        unpinned=[{"form": "行ってきます", "count": 2, "readings": ["イ", "ユ"]}],
        audit=audit,
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
        suggested_count=1,
    )
    check("読みの見出し", "## 読み（TTS）と辞書の学習状況" in block, True)
    check("辞書の内訳", "- 辞書: 既定 142 語 + D1 8 語 = 150 語" in block, True)
    check("適用の件数", "- 今日の適用: 2 語 / 5 回（未使用の登録語 148 語）" in block, True)
    check("未固定の読み", "行ってきます ×2（イ/ユ）" in block, True)
    check("辞書が効いていない語", "⚠️ 焙煎（辞書が効いていない）" in block, True)
    check("照合の集計", "1 枠 / 120 行" in block, True)
    check("追記できる候補", "1 語" in block and "suggested" in summary, True)
    check("集計の候補数", (summary["candidates"], summary["engine"]), (2, True))

    skip_block, skip_summary = build_readings_block(
        usage={"total": 150, "usedWords": 0, "hits": 0, "unused": 150, "used": {}},
        unpinned=[],
        audit=None,
        dict_sizes={"default": 142, "d1": 8, "merged": 150},
        engine_note="エンジンに接続できません: http://127.0.0.1:50021",
    )
    check("照合スキップの表示", "VOICEVOX 照合: スキップ" in skip_block, True)
    check("照合なしの集計", skip_summary["engine"], False)
    check("未固定なしの表示", "- 読みが未固定の箇所: なし" in skip_block, True)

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
    offline_block, offline_summary = gather_readings(readings_scripts, use_engine=False)
    check("gather_readings（照合なし）", offline_summary["engine"], False)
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
    check("gather_readings のスキップ表示", "VOICEVOX 照合: スキップ" in offline_block, True)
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
    check("Discord に読みの集計", "・読み: 辞書 150 語 / 誤読候補 2 語" in message_readings, True)
    check("Discord の上限（読みあり）", len(message_readings) <= DISCORD_MAX_LEN, True)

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
