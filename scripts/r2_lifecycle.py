#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/r2_lifecycle.py — R2 のライフサイクル（自動削除）を設定する

背景（容量対策）:
  `audio/{slot}.mp3` は 1 枠 約 14.4MB（1800 秒＝30 分枠 × 64kbps モノラル）。
  ライフサイクルを設定しないと 1 日で 約 690MB、1 か月で 20GB 超になり
  R2 の無料枠（10GB）を超えて課金が発生する。

方針:
  音声（mp3）は短命、会話の復元に必要なデータは残す。
    audio/  7 日で削除    … 会話音声（mp3）。再生成できる。誤読・字幕ズレの比較に使う
    meta/   7 日で削除    … フロントが読む配信契約 JSON（D1 slot_scripts に同一内容）
    tmp/    1 日で削除    … 検証用の一時オブジェクト
    logs/   削除しない    … 人が読むテキストアーカイブ（1 枠 20〜40KB）
    D1 slot_scripts      … 台本・キャスト・SE（削除しない。ここから音声を復元）
  音声を作り直すときは `python scripts/generate.py --rebuild <slot>` を使う。

  audio/ は 2026-12-09 まで 1 日で消していた。誤読のフィードバック（外部プロジェクトが
  mp3 を文字起こしして字幕と突き合わせる）に mp3 が要るため **7 日** へ延ばした。
  容量の目安: 1 枠 約 14.4MB × 48 枠 × 7 日 ≒ 4.8GB（無料枠 10GB に収まる）。
  延ばしすぎると課金されるので、上限は `AUDIO_RETENTION_DAYS` で管理する
  （`/internal/audit-manifest` も同じ値で「いつ消えるか」を返す）。

使い方:
  python scripts/r2_lifecycle.py --check     # 現在のルールを表示
  python scripts/r2_lifecycle.py --apply     # 上記の方針を適用（既存ルールは保持）
  python scripts/r2_lifecycle.py --apply --audio-days 3   # 容量を戻したいとき

必要な権限（Cloudflare API トークン）:
  Account → Workers R2 Storage:Edit
  → `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` を .env か環境変数に置く
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
USER_AGENT = "kikimimi-pipeline/1.0 (+https://github.com/kikimimicafe-account/kiki-mimi-cafe)"
API_BASE = "https://api.cloudflare.com/client/v4"

DEFAULT_BUCKET = "kikimimi-media"
DAY_SEC = 24 * 60 * 60

# prefix → 保存日数（0 は「削除しない」）
# audio/ は 7 日: 外部の誤読フィードバック（mp3 の文字起こし × 字幕の突き合わせ）が
#   読めるようにするため。7 日 × 48 枠 × 約 14.4MB ≒ 4.8GB（無料枠 10GB に収まる）。
#   短くするときは `--audio-days` か AUDIO_RETENTION_DAYS で下げる。
DEFAULT_RULES: list[tuple[str, int]] = [
    ("audio/", 7),
    ("meta/", 7),
    ("tmp/", 1),
    # デバッグ（収録）用の台本とボイスオーバー（scripts/debug_track.py）。
    # 本番の台帳（D1）には残らないので、音声より短い 1 日で消す。
    ("debug/", 1),
]

# 1 枠あたりの mp3 の目安（1800 秒＝30 分枠 × 64kbps モノラル ≒ 14.4MB）
SLOT_MP3_BYTES = 14_400_000
FREE_TIER_BYTES = 10 * 1000 * 1000 * 1000


def _env_days(name: str, fallback: int) -> int:
    """環境変数の日数（未設定・不正なら fallback）。"""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return fallback
    try:
        return max(0, int(raw))
    except ValueError:
        return fallback


def estimate_audio_bytes(days: int, slots_per_day: int = 48) -> int:
    """audio/ の保存量の目安（日数 × 枠数 × 1 枠の mp3）"""
    return max(0, days) * max(0, slots_per_day) * SLOT_MP3_BYTES


def audio_footprint(days: int) -> str:
    """`audio/` の保存量を人が読める 1 行にする（無料枠との比較つき）"""
    total = estimate_audio_bytes(days)
    return (
        f"audio/ {days} 日分 ≒ {total / 1e9:.1f}GB"
        f"（48 枠/日 × 14.4MB。無料枠 {FREE_TIER_BYTES / 1e9:.0f}GB）"
    )


def load_dotenv(path: Path) -> None:
    """プロセス環境変数が優先。`KEY=VALUE` と `export KEY=VALUE` を読む。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :]
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def api_request(method: str, url: str, token: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("authorization", f"Bearer {token}")
    request.add_header("user-agent", USER_AGENT)
    if data is not None:
        request.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")[:400]
        raise SystemExit(f"[ERROR] Cloudflare API {method} {url} -> {err.code}: {body}") from None
    except urllib.error.URLError as err:
        raise SystemExit(f"[ERROR] Cloudflare API に接続できません: {err.reason}") from None


def lifecycle_url(account_id: str, bucket: str) -> str:
    return f"{API_BASE}/accounts/{account_id}/r2/buckets/{bucket}/lifecycle"


def build_delete_rule(prefix: str, days: int) -> dict:
    return {
        "id": f"Expire {prefix}* after {days} day(s)",
        "enabled": True,
        "conditions": {"prefix": prefix},
        "deleteObjectsTransition": {"condition": {"type": "Age", "maxAge": days * DAY_SEC}},
    }


def summarize(rules: list[dict]) -> list[str]:
    lines: list[str] = []
    for rule in rules:
        prefix = (rule.get("conditions") or {}).get("prefix") or "(全体)"
        label = rule.get("id") or "(no id)"
        if not rule.get("enabled", True):
            lines.append(f"  - {prefix:12s} OFF  {label}")
            continue
        delete = (rule.get("deleteObjectsTransition") or {}).get("condition") or {}
        abort = (rule.get("abortMultipartUploadsTransition") or {}).get("condition") or {}
        parts = []
        if delete.get("maxAge"):
            parts.append(f"{int(delete['maxAge']) // DAY_SEC} 日で削除")
        if abort.get("maxAge"):
            parts.append(f"未完了アップロードを {int(abort['maxAge']) // DAY_SEC} 日で中断")
        lines.append(f"  - {prefix:12s} {', '.join(parts) or '内容なし'}  ({label})")
    return lines



def _plan(args: argparse.Namespace) -> list[tuple[str, int]]:
    """prefix → 保存日数（0 以下は「削除しない」ので除外）"""
    plan: list[tuple[str, int]] = []
    for prefix, days in (
        ("audio/", args.audio_days),
        ("meta/", args.meta_days),
        ("tmp/", args.tmp_days),
        ("debug/", args.debug_days),
    ):
        if isinstance(days, int) and days > 0:
            plan.append((prefix, days))
    return plan


def main(argv: list[str] | None = None) -> int:
    load_dotenv(REPO_ROOT / ".env")

    parser = argparse.ArgumentParser(description="R2 のライフサイクル（自動削除）を確認・適用する")
    parser.add_argument("--check", action="store_true", help="現在のルールを表示する（既定）")
    parser.add_argument("--apply", action="store_true", help="方針どおりにルールを書き込む")
    parser.add_argument(
        "--audio-days",
        type=int,
        default=_env_days("AUDIO_RETENTION_DAYS", 7),
        help="audio/ の保存日数（既定: 7。AUDIO_RETENTION_DAYS で変更できる）",
    )
    parser.add_argument(
        "--meta-days",
        type=int,
        default=_env_days("META_RETENTION_DAYS", 7),
        help="meta/ の保存日数（既定: 7）",
    )
    parser.add_argument("--tmp-days", type=int, default=1, help="tmp/ の保存日数（既定: 1）")
    parser.add_argument(
        "--debug-days",
        type=int,
        default=1,
        help="debug/（デバッグの台本と声）の保存日数（既定: 1）",
    )
    args = parser.parse_args(argv)

    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    bucket = os.environ.get("R2_BUCKET", "").strip() or DEFAULT_BUCKET
    if not account_id or not token:
        print(
            "[ERROR] CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN が未設定です"
            "（.env か環境変数に置いてください）",
            file=sys.stderr,
        )
        return 2

    url = lifecycle_url(account_id, bucket)
    current = (api_request("GET", url, token).get("result") or {}).get("rules") or []
    print(f"[INFO] bucket={bucket} rules={len(current)}")
    for line in summarize(current):
        print(line)

    if not args.apply:
        print("[INFO] --apply を付けると次の方針を適用します:")
        for line in summarize([build_delete_rule(p, d) for p, d in _plan(args)]):
            print(line)
        print(f"[INFO] {audio_footprint(args.audio_days)}")
        return 0

    # こちらが管理する prefix の削除ルールだけを入れ替える。
    # それ以外（Default Multipart Abort Rule 等）はそのまま残す。
    managed = {prefix for prefix, _ in DEFAULT_RULES}
    rules: list[dict] = []
    for rule in current:
        prefix = (rule.get("conditions") or {}).get("prefix")
        if prefix in managed and (rule.get("deleteObjectsTransition") or {}).get("condition"):
            continue
        rules.append(rule)
    for prefix, days in _plan(args):
        rules.append(build_delete_rule(prefix, days))

    result = api_request("PUT", url, token, {"rules": rules})
    if not result.get("success", False):
        print(
            "[ERROR] 適用に失敗しました: " + json.dumps(result, ensure_ascii=False)[:400],
            file=sys.stderr,
        )
        return 1

    print("[OK] ライフサイクルを更新しました:")
    applied = (result.get("result") or {}).get("rules") or rules
    for line in summarize(applied):
        print(line)
    print(f"[INFO] {audio_footprint(args.audio_days)}")
    print(
        "[INFO] audio/ は自動削除されます。会話を戻すときは "
        "`python scripts/generate.py --rebuild <slot>`（台本は D1 slot_scripts に残っています）"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
