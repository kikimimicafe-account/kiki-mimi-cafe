#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""public 配下の HTML が参照する JS に、内容ハッシュの `?v=` を付ける。

Cloudflare Pages の静的アセットは既定で
`Cache-Control: public, max-age=14400, must-revalidate` が付く。`must-revalidate` は
「期限内なら再検証せずキャッシュを使ってよい」という意味なので、**デプロイ直後でも
ブラウザは最大 4 時間ぶん古い JS を使い続ける**。一方 HTML は `max-age=0` で毎回
取り直されるため、「HTML は新しいのに JS だけ古い」という混ざった画面が出る。
さらに JS はゾーンの Browser Cache TTL（4 時間）が下限になり、`public/_headers` で
`max-age=0` を指定しても 4 時間は残る（2026-12 に実測）。

実際にこれで「隣のテーブルはヘッダー直下へ移ったのに、字幕の履歴だけ以前の
下詰め（底から積み上がる）のまま」という食い違いが起きた。そこで参照 URL に
内容ハッシュを入れ、JS が変わったら必ず別 URL として取り直させる（`?v=` が
キャッシュを外す唯一の確実な手段）。`public/_headers` の `/js/*` は、その前提で
長めの `max-age` を明示しておく。

使い方::

    python scripts/asset_versions.py            # public/*.html を書き換える
    python scripts/asset_versions.py --check    # 最新なら 0 / 要更新なら 1
    python scripts/asset_versions.py --dry-run  # 書き込まずに結果だけ表示

終了コードは 0（OK）/ 1（`--check` で差異あり）/ 2（参照先の欠落など入力エラー）。
"""

from __future__ import annotations

import argparse
import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
HEADERS = PUBLIC / "_headers"

# src="./js/app.js" / src="./js/app.js?v=0123abcd" のどちらも拾う
SRC_RE = re.compile(r'src="\./(js/[A-Za-z0-9_.-]+\.js)(?:\?v=[0-9a-f]{8})?"')

# `/js/*` に求めるキャッシュ指定（長め＝URL が内容ハッシュで変わる前提）
JS_CACHE_REQUIRED = "max-age="


def file_version(path: Path) -> str:
    """ファイル内容の先頭 8 桁のハッシュ（内容が変われば必ず変わる）。"""
    return hashlib.sha256(path.read_bytes()).hexdigest()[:8]


def stamp_html(html: str, base: Path, missing: list[str]) -> str:
    """HTML 中のローカル JS 参照に `?v=<内容ハッシュ>` を付ける。"""

    def repl(match: re.Match[str]) -> str:
        rel = match.group(1)
        target = base / rel
        if not target.is_file():
            missing.append(rel)
            return match.group(0)
        return f'src="./{rel}?v={file_version(target)}"'

    return SRC_RE.sub(repl, html)


def scan(base: Path = PUBLIC) -> tuple[list[Path], list[str]]:
    """`?v=` が古い（または付いていない）HTML と、参照先が無い JS を返す。"""
    stale: list[Path] = []
    missing: list[str] = []
    for path in sorted(base.glob("*.html")):
        original = path.read_text(encoding="utf-8")
        if stamp_html(original, base, missing) != original:
            stale.append(path)
    return stale, missing


def stamp_dir(base: Path = PUBLIC) -> list[Path]:
    """`?v=` が古い HTML を書き換え、変更したファイルを返す。"""
    changed: list[Path] = []
    for path in sorted(base.glob("*.html")):
        original = path.read_text(encoding="utf-8")
        updated = stamp_html(original, base, [])
        if updated == original:
            continue
        path.write_text(updated, encoding="utf-8")
        changed.append(path)
    return changed


def headers_policy_ok(text: str) -> bool:
    """`public/_headers` の `/js/*` ブロックが `Cache-Control: ... max-age=...` を明示しているか。

    `?v=` で URL が変わる前提なので、値そのもの（長さ）は問わない。指定が無いと
    「何時間残るのか」が読めなくなるため、明示されていることだけを固定する。
    """
    in_block = False
    for raw in text.replace("\r\n", "\n").split("\n"):
        line = raw.strip()
        if not raw.startswith((" ", "\t")):
            # 新しいブロック（or コメント）。`/js/*` 以外なら対象外にする。
            in_block = line == "/js/*" and not line.startswith("#")
            continue
        if in_block and line.lower().startswith("cache-control:"):
            value = line.split(":", 1)[1].strip().lower()
            return JS_CACHE_REQUIRED in value
    return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="JS 参照に内容ハッシュ（?v=）を付ける")
    parser.add_argument("--check", action="store_true", help="最新なら 0 / 要更新なら 1")
    parser.add_argument("--dry-run", action="store_true", help="書き込まずに表示だけ")
    args = parser.parse_args(argv)

    stale, missing = scan()
    headers = HEADERS.read_text(encoding="utf-8") if HEADERS.is_file() else ""
    policy_ok = headers_policy_ok(headers)

    if args.check:
        for rel in missing:
            print(f"[NG] 参照先が見つからない: ./{rel}")
        for path in stale:
            print(f"[NG] ?v= が古い: {path.relative_to(ROOT)}（npm run assets:stamp で更新）")
        if not policy_ok:
            print("[NG] public/_headers の /js/* に `Cache-Control: public, max-age=...` を明示する")
        if missing or stale or not policy_ok:
            return 1
        print(
            "[OK] JS 参照は内容ハッシュ付き（?v=）／/js/* の Cache-Control も明示されている"
            "（デプロイ直後に古い JS を掴まない）"
        )
        return 0

    if missing:
        for rel in missing:
            print(f"[NG] 参照先が見つからない: ./{rel}", file=sys.stderr)
        return 2

    if args.dry_run:
        for path in stale:
            print(f"would stamp {path.relative_to(ROOT)}")
        if not stale:
            print("nothing to stamp")
        return 0

    changed = stamp_dir()
    for path in changed:
        print(f"stamped {path.relative_to(ROOT)}")
    if not changed:
        print("nothing to stamp")
    if not policy_ok:
        print("[NG] public/_headers の /js/* に `Cache-Control: public, max-age=...` を明示する", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
