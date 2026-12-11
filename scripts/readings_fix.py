#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""誤読の指摘をレビューし、承認済みのものを辞書へ反映する。

**検出は本体では行わない。** mp3 を文字起こしして字幕と突き合わせる比較は
外部プロジェクトが担い、結果は `POST /internal/reading-issues` で D1 の
`reading_issues` に入る。ここはその後半（人の承認 → 辞書 → 回帰テスト）だけを持つ。

  1. 一覧 … 未処理の指摘を slot / 行 / 語 / 期待読み / 実際に聞こえた読みで見る
  2. 点検 … `--lint` が既にある指摘を機械検証する（`op=report` の `dryRun` に
     投げ直して、辞書に入れてはいけないものを理由つきで洗い出す。書き込みなし）。
     `--reject-invalid` を付けると落ちた指摘をまとめて `rejected` にする
  3. 承認 … `--approve`（却下は `--reject`）。`--note` で理由を残せる
  4. 反映 … `--apply` が承認済みを `DEFAULT_READINGS`（コード）と D1
     `tts_readings` の両方へ入れ、`check_scenario_quality.py` を通してから
     指摘を `applied` にする。回帰が落ちたら**元の辞書へ戻す**

台本を作り直した枠の指摘は `scriptHash` が変わるので当てない（`stale` にする）。

使い方:
  python scripts/readings_fix.py --list
  python scripts/readings_fix.py --list --slot 2026-12-09T15:00 --status open
  python scripts/readings_fix.py --lint
  python scripts/readings_fix.py --lint --reject-invalid
  python scripts/readings_fix.py --approve 12 15 --note "耳で確認した"
  python scripts/readings_fix.py --reject 18 --note "語尾の訛りで誤読ではない"
  python scripts/readings_fix.py --apply --dry-run
  python scripts/readings_fix.py --apply
  python scripts/readings_fix.py --self-test
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate import (  # noqa: E402  （scripts/ を import パスに足してから読む）
    REPO_ROOT,
    GenerateError,
    InternalApi,
    http_json,
    load_dotenv,
    require_env,
)
from scenario_quality import (  # noqa: E402
    DEFAULT_READINGS,
    parse_readings,
    to_katakana,
)

SCENARIO_QUALITY_PATH = REPO_ROOT / "scripts" / "scenario_quality.py"
QUALITY_CHECK_PATH = REPO_ROOT / "scripts" / "check_scenario_quality.py"
DEFAULT_READINGS_HEADER = "DEFAULT_READINGS: dict[str, str] = {"
LEARNED_MARKER = "    # --- 誤読修正（readings:fix）。承認済みの指摘をここへ足す ---"
KANA_RE = re.compile(r"^[ァ-ヶーヴ・]+$")
#: サーバー（`functions/internal/reading-issues.ts` の `optionalKana`）が受ける形
SERVER_KANA_RE = re.compile(r"^[ァ-ヶーヴ・\s]+$")
MAX_ISSUES = 500
#: `op=review` / `op=report` の 1 リクエスト上限（サーバー側の `MAX_ISSUES`）
REVIEW_BATCH = 200
LIST_LIMIT_DEFAULT = 50
STATUSES = ("open", "approved", "rejected", "applied", "stale")


# =========================================================
# 内部 API（GET は http_json、POST は InternalApi）
# =========================================================


def api_get(api: InternalApi, endpoint: str, params: dict[str, object] | None = None) -> dict:
    """`/internal/<endpoint>` を GET する（Bearer は InternalApi と同じもの）。"""
    query = f"?{urlencode(params)}" if params else ""
    url = f"{api.base}/internal/{endpoint.lstrip('/')}{query}"
    return http_json(url, headers={"authorization": f"Bearer {api.token}"}, timeout=60.0)


def fetch_issues(
    api: InternalApi,
    *,
    status: str | None = None,
    slot: str | None = None,
    limit: int = MAX_ISSUES,
) -> list[dict]:
    """指摘を取る（status はカンマ区切りで複数可）。"""
    params: dict[str, object] = {"limit": limit}
    if status:
        params["status"] = status
    if slot:
        params["slot"] = slot
    data = api_get(api, "reading-issues", params)
    issues = data.get("issues")
    return [item for item in issues if isinstance(item, dict)] if isinstance(issues, list) else []


def review_issues(
    api: InternalApi, ids: list[int], status: str, note: str | None = None
) -> dict:
    """承認 / 却下 / 差し戻し（`status` は API の allowlist 内）。

    1 リクエスト 200 件までなので分けて送る（件数が多くても 400 にしない）。
    """
    updated: list[dict] = []
    for start in range(0, len(ids), REVIEW_BATCH):
        chunk = ids[start : start + REVIEW_BATCH]
        updates = [{"id": int(item), "status": status, "note": note or ""} for item in chunk]
        data = api.post("reading-issues", {"op": "review", "updates": updates})
        got = data.get("updated")
        if isinstance(got, list):
            updated.extend(item for item in got if isinstance(item, dict))
    return {"ok": True, "updated": updated}


def mark_applied(api: InternalApi, ids: list[int]) -> dict:
    return api.post("reading-issues", {"op": "applied", "ids": [int(item) for item in ids]})


def read_d1_readings(api: InternalApi) -> dict[str, str]:
    """D1 `system_configs.tts_readings` を読む（未設定なら空）。"""
    data = api_get(api, "system-config", {"keys": "tts_readings"})
    values = data.get("values") if isinstance(data.get("values"), dict) else {}
    return parse_readings(values.get("tts_readings"))


def write_d1_readings(api: InternalApi, readings: dict[str, str]) -> dict:
    """D1 `system_configs.tts_readings` を丸ごと置き換える。"""
    return api.post("system-config", {"updates": {"tts_readings": readings}})


# =========================================================
# 辞書の組み立て（純粋関数）
# =========================================================


def to_kana(value: object) -> str:
    """期待読みをカタカナへ寄せる（カナ以外・長すぎる値は空）。"""
    reading = to_katakana(str(value or "").strip())
    if not reading or len(reading) > 30 or not KANA_RE.match(reading):
        return ""
    return reading


def group_readings(issues: list[dict]) -> tuple[dict[str, str], dict[str, list[str]]]:
    """指摘を「語 → 読み」に畳む。

    同じ語に複数の読みが出たものは**機械では決めない**（人の判断待ち）ので
    `conflicts` に分ける。読みが空・語が 1 文字の指摘も当てない（誤爆する）。
    """
    grouped: dict[str, set[str]] = {}
    for item in issues:
        word = str(item.get("word") or "").strip()
        reading = to_kana(item.get("expected"))
        if len(word) < 2 or not reading:
            continue
        grouped.setdefault(word, set()).add(reading)
    decisions = {word: next(iter(values)) for word, values in grouped.items() if len(values) == 1}
    conflicts = {word: sorted(values) for word, values in grouped.items() if len(values) > 1}
    return decisions, conflicts


def merge_for_code(decisions: dict[str, str]) -> dict[str, str]:
    """コード（`DEFAULT_READINGS`）へ足す必要がある語だけを返す。"""
    return {
        word: reading for word, reading in decisions.items() if DEFAULT_READINGS.get(word) != reading
    }


def patch_default_readings(text: str, additions: dict[str, str]) -> tuple[str, list[str]]:
    """`scenario_quality.py` の `DEFAULT_READINGS` へ追記した本文を返す（I/O なし）。

    既にある語は触らない（手で書いた行を壊さない）。追記した語の一覧も返す。
    """
    pending = {
        word: reading for word, reading in additions.items() if f'"{word}"' not in text
    }
    if not pending:
        return text, []

    lines = text.splitlines()
    try:
        start = next(
            index for index, line in enumerate(lines) if line.startswith(DEFAULT_READINGS_HEADER)
        )
    except StopIteration:  # pragma: no cover - 題名を変えたら気づけるようにする
        raise ValueError("DEFAULT_READINGS が見つかりません") from None
    end = next(
        (index for index in range(start + 1, len(lines)) if lines[index].strip() == "}"), None
    )
    if end is None:  # pragma: no cover
        raise ValueError("DEFAULT_READINGS の終端が見つかりません")

    entries = [f'    "{word}": "{reading}",' for word, reading in sorted(pending.items())]
    has_marker = any(
        line.strip() == LEARNED_MARKER.strip() for line in lines[start:end]
    )
    insert = entries if has_marker else [LEARNED_MARKER, *entries]
    patched = "\n".join([*lines[:end], *insert, *lines[end:]])
    if text.endswith("\n"):
        patched += "\n"
    return patched, sorted(pending)


def run_quality_check() -> tuple[bool, str]:
    """`check_scenario_quality.py` を回す（辞書を変えた後の回帰確認）。"""
    try:
        result = subprocess.run(
            [sys.executable, str(QUALITY_CHECK_PATH)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=180,
        )
    except (OSError, subprocess.SubprocessError) as err:
        return False, f"{type(err).__name__}: {err}"
    output = (result.stdout or "") + (result.stderr or "")
    return result.returncode == 0, output


# =========================================================
# 表示
# =========================================================


def print_issues(issues: list[dict], limit: int) -> None:
    if not issues:
        print("[INFO] 指摘はありません")
        return
    for item in issues[:limit]:
        expected = item.get("expected") or "-"
        heard = item.get("heard") or "-"
        note = f" note={item['note']}" if item.get("note") else ""
        print(
            f"[INFO] id={item.get('id')} status={item.get('status')} kind={item.get('kind')}"
            f" slot={item.get('slot')} line={item.get('lineNo')} key={item.get('lineKey')}"
            f" word={item.get('word')} expected={expected} heard={heard}"
            f" confidence={item.get('confidence')}{note}"
        )
    if len(issues) > limit:
        print(f"[INFO] ... ほか {len(issues) - limit} 件（--limit で増やせます）")


def print_summary(api: InternalApi) -> None:
    data = api_get(api, "reading-issues", {"summary": "1"})
    counts = data.get("counts") if isinstance(data.get("counts"), dict) else {}
    if not counts:
        print("[INFO] 誤読の指摘はまだありません")
        return
    parts = [f"{key}={counts[key]}" for key in STATUSES if key in counts]
    print(f"[INFO] 誤読の指摘: total={data.get('total', 0)} {' '.join(parts)}")


# =========================================================
# --lint（既にある指摘の機械検証）
# =========================================================


def server_kana(value: object) -> str:
    """サーバーが `expected` として受ける形のカナだけを返す（それ以外は空）。"""
    text = "".join(to_katakana(str(value or "")).split())
    if not text or len(text) > 60 or not SERVER_KANA_RE.match(text):
        return ""
    return text


def build_lint_payload(issues: list[dict]) -> list[dict]:
    """既存の指摘を `op=report` の形へ戻す（`--lint` 用）。

    `expected` はカナだけが通るので、カナに寄せられない値は**送らない**
    （＝サーバー側で `expected_missing` として洗い出される）。
    `note` は人が書く欄なので送らない。
    """
    payload: list[dict] = []
    for item in issues:
        entry: dict = {
            "slot": str(item.get("slot") or ""),
            "lineKey": str(item.get("lineKey") or ""),
            "kind": str(item.get("kind") or "misread"),
            "word": str(item.get("word") or ""),
        }
        expected = server_kana(item.get("expected"))
        if expected:
            entry["expected"] = expected
        heard = str(item.get("heard") or "").strip()
        if heard and len(heard) <= 120:
            entry["heard"] = heard
        confidence = item.get("confidence")
        if isinstance(confidence, (int, float)) and not isinstance(confidence, bool):
            if 0.0 <= float(confidence) <= 1.0:
                entry["confidence"] = float(confidence)
        payload.append(entry)
    return payload


def rejection_note(reasons: dict[str, int]) -> str:
    """却下の note（理由コード別の件数を残す・500 文字まで）。"""
    parts = [f"{reason or 'unknown'}={count}" for reason, count in sorted(reasons.items())]
    return ("機械検証で却下（" + " ".join(parts) + "）")[:500]


def lint_existing(
    api: InternalApi,
    *,
    status: str = "open",
    slot: str | None = None,
    limit: int = MAX_ISSUES,
    reject_invalid: bool = False,
) -> int:
    """既にある指摘をサーバーの検証（`dryRun`）に通し、落ちたものを洗い出す。

    判定はサーバー（`functions/_lib/reading-rules.ts`）が持つ。ここは
    送り直して結果を集計するだけで、規則を二重に持たない。
    落ちたものを `--reject-invalid` で却下する（元に戻すときは `--approve`）。
    """
    issues = fetch_issues(api, status=status, slot=slot, limit=limit)
    if not issues:
        print(f"[INFO] 点検する指摘はありません（status={status}）")
        return 0

    rejected: list[dict] = []
    for start in range(0, len(issues), REVIEW_BATCH):
        chunk = issues[start : start + REVIEW_BATCH]
        data = api.post(
            "reading-issues",
            {"op": "report", "dryRun": True, "issues": build_lint_payload(chunk)},
        )
        if not data.get("dryRun"):
            print(
                "[ERROR] サーバーが dryRun に対応していません。"
                "先に Functions をデプロイしてください（docs/READING_FEEDBACK.md §5.2）",
                file=sys.stderr,
            )
            return 2
        got = data.get("rejected")
        if not isinstance(got, list):
            continue
        for item in got:
            if not isinstance(item, dict):
                continue
            index = item.get("index")
            rejected.append(
                {**item, "index": index + start if isinstance(index, int) else None}
            )

    ids: list[int] = []
    reasons: dict[str, int] = {}
    for item in rejected:
        index = item.get("index")
        if not isinstance(index, int) or not 0 <= index < len(issues):
            continue
        issue = issues[index]
        if not isinstance(issue.get("id"), int):
            continue
        reason = str(item.get("reason") or "")
        reasons[reason] = reasons.get(reason, 0) + 1
        ids.append(int(issue["id"]))
        print(
            f"[WARN] id={issue['id']} word={issue.get('word')} reason={reason or '-'}"
            f" detail={item.get('detail') or ''}"
        )

    valid = len(issues) - len(ids)
    print(
        f"[INFO] 点検した指摘: {len(issues)} 件"
        f" / 問題なし: {valid} 件 / 却下すべき: {len(ids)} 件"
    )
    for reason, count in sorted(reasons.items()):
        print(f"[INFO]   {reason or 'unknown'}: {count} 件")
    if not ids:
        return 0
    if not reject_invalid:
        print(
            "[INFO] 却下するときは --reject-invalid を付けてください"
            "（この時点では何も書き換えていません）"
        )
        return 1
    note = rejection_note(reasons)
    review_issues(api, ids, "rejected", note)
    print(f"[INFO] 却下しました: {len(ids)} 件（note={note}）")
    return 0




# =========================================================
# --apply（承認済み → 辞書 → 回帰 → applied）
# =========================================================


def apply_approved(
    api: InternalApi,
    *,
    dry_run: bool = False,
    no_code: bool = False,
    no_d1: bool = False,
    limit: int = MAX_ISSUES,
) -> int:
    """承認済みの指摘を辞書へ反映する。

    1. 台本を作り直した枠（`scriptHash` 不一致）は `stale` にして除外
    2. 語 → 読みに畳む（割れている語は当てない）
    3. `DEFAULT_READINGS` へ追記 → `check_scenario_quality.py` → D1 `tts_readings`
    4. 成功したら指摘を `applied` にする（回帰が落ちたら辞書を元へ戻す）
    """
    issues = fetch_issues(api, status="approved", limit=limit)
    if not issues:
        print("[INFO] 承認済みの指摘はありません（--list --status open で確認してください）")
        return 0

    slots = sorted({str(item.get("slot")) for item in issues})
    current: dict[str, str | None] = {}
    for slot in slots:
        data = api_get(api, "reading-issues", {"slot": slot, "status": "approved", "limit": limit})
        current[slot] = data.get("scriptHash") if isinstance(data.get("scriptHash"), str) else None

    stale_ids: list[int] = []
    live: list[dict] = []
    for item in issues:
        stored = item.get("scriptHash")
        now = current.get(str(item.get("slot")))
        if isinstance(stored, str) and isinstance(now, str) and stored != now:
            stale_ids.append(int(item["id"]))
        else:
            live.append(item)
    if stale_ids:
        print(f"[WARN] 台本を作り直した枠の指摘 {len(stale_ids)} 件は当てません（stale）")
        if not dry_run:
            review_issues(api, stale_ids, "stale", "台本を作り直したため（scriptHash 不一致）")

    decisions, conflicts = group_readings(live)
    for word, readings in sorted(conflicts.items()):
        print(
            f"[WARN] 語={word} の読みが割れています（{'/'.join(readings)}）。"
            "人が決めてから承認し直してください"
        )

    changes = merge_for_code(decisions)
    known = {word: reading for word, reading in decisions.items() if word not in changes}
    print(f"[INFO] 辞書へ足す語: {len(changes)} 件 / 既に入っている語: {len(known)} 件")
    for word, reading in sorted(changes.items()):
        print(f"[INFO] add word={word} reading={reading}")

    usable = set(decisions)
    target_ids = [int(item["id"]) for item in live if str(item.get("word") or "").strip() in usable]
    if not target_ids:
        print("[WARN] 辞書へ反映できる指摘がありません（期待読み `expected` を確認してください）")
        return 0
    # 語が割れている・読みが無い指摘は open に戻して人の判断を待つ
    unresolved = [int(item["id"]) for item in live if int(item["id"]) not in target_ids]
    if unresolved:
        print(f"[WARN] 判断待ちに戻す指摘: {len(unresolved)} 件（読みが割れている／expected なし）")
        if not dry_run:
            review_issues(api, unresolved, "open", "期待読みが1つに定まらないため")

    if dry_run:
        print("[INFO] --dry-run のため書き込みません")
        return 0

    original_text = SCENARIO_QUALITY_PATH.read_text(encoding="utf-8")
    old_d1: dict[str, str] | None = None
    code_changed = False
    d1_changed = False
    try:
        if changes and not no_code:
            patched, added = patch_default_readings(original_text, changes)
            if added:
                SCENARIO_QUALITY_PATH.write_text(patched, encoding="utf-8")
                code_changed = True
                print(f"[INFO] DEFAULT_READINGS へ追記: {', '.join(added)}")

        ok, output = run_quality_check()
        if not ok:
            print("[ERROR] check_scenario_quality が失敗しました（辞書は元に戻します）", file=sys.stderr)
            print(output.strip(), file=sys.stderr)
            if code_changed:
                SCENARIO_QUALITY_PATH.write_text(original_text, encoding="utf-8")
            return 1
        print("[INFO] check_scenario_quality: OK")

        if changes and not no_d1:
            old_d1 = read_d1_readings(api)
            merged = dict(old_d1)
            merged.update(changes)
            write_d1_readings(api, merged)
            d1_changed = True
            print(f"[INFO] D1 tts_readings を更新: {len(merged)} 語（追加 {len(changes)}）")
    except (GenerateError, OSError, ValueError) as err:
        print(f"[ERROR] 辞書の更新に失敗しました（元に戻します）: {err}", file=sys.stderr)
        if code_changed:
            SCENARIO_QUALITY_PATH.write_text(original_text, encoding="utf-8")
        if d1_changed and old_d1 is not None:
            try:
                write_d1_readings(api, old_d1)
            except GenerateError as restore_err:
                print(f"[ERROR] D1 の復元にも失敗しました: {restore_err}", file=sys.stderr)
        return 1

    result = mark_applied(api, target_ids)
    applied = result.get("applied") or []
    print(f"[INFO] 反映済みにした指摘: {len(applied)} 件")

    rebuild_slots = sorted({str(item.get("slot")) for item in live if int(item["id"]) in target_ids})
    if rebuild_slots and not no_code:
        print("[INFO] 読みを直した枠を作り直すとき:")
        for slot in rebuild_slots[:5]:
            print(f"[INFO]   python scripts/generate.py --rebuild {slot}")
    return 0



# =========================================================
# CLI
# =========================================================


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="誤読の指摘のレビューと辞書への反映")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--list", action="store_true", help="指摘を一覧する")
    actions.add_argument(
        "--lint",
        action="store_true",
        help="既にある指摘を機械検証する（辞書に入れないものを理由つきで洗い出す・書き込みなし）",
    )
    actions.add_argument("--approve", type=int, nargs="+", metavar="ID", help="承認する指摘の id")
    actions.add_argument("--reject", type=int, nargs="+", metavar="ID", help="却下する指摘の id")
    actions.add_argument("--apply", action="store_true", help="承認済みを辞書へ反映する")
    actions.add_argument("--self-test", action="store_true", help="ネットワークなしの検証")
    parser.add_argument("--slot", help="--list / --lint の対象枠（YYYY-MM-DDTHH:00）")
    parser.add_argument(
        "--status",
        help=f"--list / --lint の状態（カンマ区切り・{'/'.join(STATUSES)}）。省略時は全部",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help=f"件数（既定: --list は {LIST_LIMIT_DEFAULT}・--lint は {MAX_ISSUES}）",
    )
    parser.add_argument("--note", help="--approve / --reject に残すメモ")
    parser.add_argument("--dry-run", action="store_true", help="--apply で書き込まない")
    parser.add_argument(
        "--reject-invalid",
        action="store_true",
        help="--lint で落ちた指摘を却下する（元に戻すときは --approve）",
    )
    parser.add_argument("--no-code", action="store_true", help="DEFAULT_READINGS を触らない")
    parser.add_argument("--no-d1", action="store_true", help="D1 tts_readings を触らない")
    parser.add_argument("--site-base-url", help="SITE_BASE_URL の上書き")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    load_dotenv(REPO_ROOT / ".env")
    args = parse_args(list(argv) if argv is not None else sys.argv[1:])

    if args.self_test:
        return self_test()
    if not any((args.list, args.lint, args.approve, args.reject, args.apply)):
        print(
            "[ERROR] --list / --lint / --approve / --reject / --apply / --self-test の"
            "どれかを指定してください",
            file=sys.stderr,
        )
        return 2

    try:
        site = args.site_base_url or require_env("SITE_BASE_URL")
        token = require_env("INTERNAL_TOKEN")
    except GenerateError as err:
        print(f"[ERROR] 設定不足: {err.code} {err.detail}", file=sys.stderr)
        return 2

    api = InternalApi(site, token)
    try:
        if args.list:
            status = (args.status or "").strip() or None
            limit = max(1, int(args.limit or LIST_LIMIT_DEFAULT))
            issues = fetch_issues(api, status=status, slot=args.slot, limit=limit)
            print_issues(issues, limit)
            print_summary(api)
            return 0
        if args.lint:
            return lint_existing(
                api,
                status=(args.status or "open").strip() or "open",
                slot=args.slot,
                limit=max(1, int(args.limit or MAX_ISSUES)),
                reject_invalid=args.reject_invalid,
            )
        if args.approve:
            review_issues(api, args.approve, "approved", args.note)
            print(f"[INFO] 承認しました: {', '.join(str(item) for item in args.approve)}")
            print("[INFO] 反映は `npm run readings:fix -- --apply`（まず --dry-run がおすすめ）")
            return 0
        if args.reject:
            review_issues(api, args.reject, "rejected", args.note)
            print(f"[INFO] 却下しました: {', '.join(str(item) for item in args.reject)}")
            return 0
        return apply_approved(
            api, dry_run=args.dry_run, no_code=args.no_code, no_d1=args.no_d1
        )
    except GenerateError as err:
        print(f"[ERROR] {err.code} {err.detail}", file=sys.stderr)
        return 1


# =========================================================
# セルフテスト（ネットワークなし）
# =========================================================


def self_test() -> int:
    failed = 0

    def check(label: str, actual: object, expected: object) -> None:
        nonlocal failed
        if actual == expected:
            print(f"[OK] {label} = {actual}")
        else:
            failed += 1
            print(f"[NG] {label}: actual={actual!r} expected={expected!r}")

    check("to_kana ひらがな→カタカナ", to_kana("いこっ"), "イコッ")
    check("to_kana 中黒は許可", to_kana("コ・ヒ"), "コ・ヒ")
    check("to_kana 英字は不可", to_kana("iko"), "")
    check("to_kana 空は不可", to_kana("  "), "")
    check("to_kana 長すぎる読みは不可", to_kana("ア" * 31), "")

    decisions, conflicts = group_readings(
        [
            {"word": "行こっ", "expected": "イコッ"},
            {"word": "行こっ", "expected": "いこっ"},
            {"word": "焙煎", "expected": "バイセン"},
            {"word": "焙煎", "expected": "ハイセン"},
            {"word": "珈琲", "expected": ""},
            {"word": "あ", "expected": "ア"},
        ]
    )
    check("語→読み（同じ読みは 1 つに畳む）", decisions, {"行こっ": "イコッ"})
    check("割れている語は判断待ち", conflicts, {"焙煎": ["ハイセン", "バイセン"]})

    sample = (
        "DEFAULT_READINGS: dict[str, str] = {\n"
        "    # 店・珈琲\n"
        '    "珈琲": "コーヒー",\n'
        "}\n"
    )
    patched, added = patch_default_readings(sample, {"行こっ": "イコッ", "珈琲": "コーヒー"})
    check("追記した語", added, ["行こっ"])
    check("追記した行", '"行こっ": "イコッ",' in patched, True)
    check("マーカーを 1 回だけ置く", patched.count(LEARNED_MARKER), 1)
    check("既存の語は書き換えない", patched.count('"珈琲": "コーヒー",'), 1)

    patched2, added2 = patch_default_readings(patched, {"焙煎": "バイセン"})
    check("2 回目の追記語", added2, ["焙煎"])
    check("2 回目もマーカーは 1 つ", patched2.count(LEARNED_MARKER), 1)

    namespace: dict[str, object] = {}
    exec(compile(patched2, "scenario_quality.py", "exec"), namespace)  # noqa: S102
    table = namespace.get("DEFAULT_READINGS")
    check("追記後も辞書として読める", isinstance(table, dict), True)
    check(
        "追記した読みが入る",
        (table or {}).get("焙煎") if isinstance(table, dict) else None,
        "バイセン",
    )
    check(
        "merge_for_code は差分だけ",
        merge_for_code({"珈琲": "コーヒー", "行こっ": "イコッ"}),
        {"行こっ": "イコッ"},
    )

    # 実ファイル（scenario_quality.py）にも追記できる形か（書き込みはしない）
    real = SCENARIO_QUALITY_PATH.read_text(encoding="utf-8")
    patched_real, added_real = patch_default_readings(real, {"読み修正テスト": "ヨミシュウセイテスト"})
    check("実ファイルへ追記できる", added_real, ["読み修正テスト"])
    check("実ファイルの行が増える", len(patched_real.splitlines()) > len(real.splitlines()), True)

    # --lint 用の組み立て（`expected` はサーバーが受けるカナだけ送る）
    check("server_kana ひらがなをカタカナへ", server_kana("ばいせん"), "バイセン")
    check("server_kana 漢字は送らない", server_kana("焙煎"), "")
    check("server_kana 句読点は送らない", server_kana("バイセン。"), "")
    check("server_kana 空白は詰める", server_kana("バイ セン"), "バイセン")

    payload = build_lint_payload(
        [
            {
                "slot": "2026-12-10T17:00",
                "lineKey": "2026-12-10T17:00#L1",
                "kind": "misread",
                "word": "焙煎",
                "expected": "バイセン",
                "heard": "ハイセン",
                "confidence": 0.8,
                "note": "人のメモ",
            },
            {
                "slot": "2026-12-10T17:00",
                "lineKey": "2026-12-10T17:00#L2",
                "kind": "misread",
                "word": "塩利",
                "expected": None,
                "heard": "",
                "confidence": 1.7,
            },
        ]
    )
    check(
        "lint の payload は report の形",
        payload[0],
        {
            "slot": "2026-12-10T17:00",
            "lineKey": "2026-12-10T17:00#L1",
            "kind": "misread",
            "word": "焙煎",
            "expected": "バイセン",
            "heard": "ハイセン",
            "confidence": 0.8,
        },
    )
    check("lint の payload は note を送らない", "note" in payload[0], False)
    check("lint の payload は expected 無しをそのまま", "expected" in payload[1], False)
    check("lint の payload は範囲外の confidence を落とす", "confidence" in payload[1], False)
    check(
        "却下の note に理由と件数",
        rejection_note({"word_not_in_line": 4, "word_too_short": 1}),
        "機械検証で却下（word_not_in_line=4 word_too_short=1）",
    )

    if failed:
        print(f"\n{failed} 件の NG")
        return 1
    print("\nall readings:fix checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())



