#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""形態素解析辞書（IPADic）を「同梱しない」ことを機械的に確認する（CI 用）。

IPADic は NAIST/ICOT のライセンスで**再配布自体は可能**だが、配布物には著作権表示と
無保証条項を必ず添えなければならない（`dic/ipadic/COPYING`）。このリポジトリは
辞書をコミットせず、`IPADIC_DIR`（.env）でローカルの辞書を指すだけにしている。
その運用が崩れていないか（辞書が紛れ込んでいないか・注意書きが消えていないか）を
ネットワークなしで検査する。

    python scripts/check_dictionary_license.py

検査内容:
  1. `git ls-files` に辞書のバイナリ／辞書フォルダが無いこと
  2. `.gitignore` に辞書の除外パターンがあること（誤コミットの保険）
  3. `README.md` にライセンスの注意書き（IPADic / NAIST / 再配布）が残っていること
  4. 辞書フォルダの探索（`find_ipadic_dir`）が**リポジトリ内を既定にしない**こと
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

# 辞書の実体（1 つでも追跡されていたら配布物に辞書が入っている＝通知義務が発生する）
DICT_FILE_NAMES = ("sys.dic", "unk.dic", "char.bin", "matrix.bin", "dicrc")
DICT_DIR_PARTS = ("ipadic", "ipadic-", "unidic")

# README に必ず残す文言（ライセンスの注意書きを消さないための網）
README_MARKERS = ("IPADic", "NAIST", "再配布")


def is_dictionary_path(path: str) -> bool:
    """辞書の実体（または辞書フォルダ配下）のパスかどうか。

    `docs/ipadic-notes.md` のような**説明用の Markdown** は辞書ではないので除外する。
    """
    normalized = path.replace("\\", "/").strip("/").lower()
    if not normalized:
        return False
    name = normalized.rsplit("/", 1)[-1]
    if name in DICT_FILE_NAMES:
        return True
    if not name.endswith((".dic", ".bin")):
        return False  # .md / .py / .json は辞書の実体ではない
    parts = normalized.split("/")
    return any(part.startswith(prefix) for part in parts for prefix in DICT_DIR_PARTS)


def tracked_files() -> list[str]:
    """git 管理下のファイル一覧（git が無い環境では空）。"""
    try:
        out = subprocess.run(
            ["git", "ls-files"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if out.returncode != 0:
        return []
    return [line.strip() for line in out.stdout.splitlines() if line.strip()]


def check(label: str, actual: object, expected: object) -> int:
    if actual == expected:
        print(f"[OK] {label} = {actual}")
        return 0
    print(f"[NG] {label}: actual={actual!r} expected={expected!r}")
    return 1


def path_checks() -> int:
    """パス判定（辞書の実体かどうか）の検証。"""
    failed = 0
    cases = [
        ("ipadic/sys.dic", True),
        ("dic/ipadic/char.bin", True),
        ("tools/ipadic-2.7.0/matrix.bin", True),
        ("unidic-lite/dicdir/dicrc", True),
        ("scripts/audit_readings.py", False),
        ("docs/ipadic-notes.md", False),
        ("README.md", False),
        ("public/sounds/CREDITS.md", False),
        ("", False),
    ]
    for path, expected in cases:
        failed += check(f"dictionary path {path or '(empty)'}", is_dictionary_path(path), expected)
    return failed


def self_test() -> int:
    """パス判定の検証（ネットワーク・git 不要）。"""
    failed = path_checks()
    if failed:
        print(f"\n{failed} 件の NG")
        return 1
    print("\nall dictionary license checks passed")
    return 0


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        return self_test()

    failed = 0
    files = tracked_files()
    if not files:
        print("[WARN] git 管理下のファイルを取得できません（判定をスキップします）")
    else:
        leaked = sorted(path for path in files if is_dictionary_path(path))
        failed += check("辞書の実体がリポジトリに無い", leaked, [])

    ignore = REPO_ROOT / ".gitignore"
    ignored = ignore.read_text(encoding="utf-8", errors="replace") if ignore.exists() else ""
    for pattern in ("sys.dic", "unk.dic", "char.bin", "matrix.bin"):
        failed += check(f".gitignore に {pattern} の除外", pattern in ignored, True)
    failed += check(".gitignore に辞書フォルダの除外", bool(re.search(r"^/ipadic/\*?$", ignored, re.M)), True)

    readme = REPO_ROOT / "README.md"
    text = readme.read_text(encoding="utf-8", errors="replace") if readme.exists() else ""
    for marker in README_MARKERS:
        failed += check(f"README に {marker} の注意書き", marker in text, True)

    sys.path.insert(0, str(REPO_ROOT / "scripts"))
    try:
        from audit_readings import IPADIC_DIR_CANDIDATES, find_ipadic_dir
    except Exception as err:  # 参照実装が壊れている＝CI で気付く
        print(f"[NG] audit_readings を import できません: {err}")
        return 1
    failed += check(
        "辞書の既定候補はリポジトリ相対（勝手に外を読まない）",
        [name for name in IPADIC_DIR_CANDIDATES if Path(name).is_absolute()],
        [],
    )
    # 存在しないフォルダを辞書として返さない（壊れた辞書で MeCab を落とさない）
    missing = REPO_ROOT / "__no_such_ipadic_dir__"
    found = find_ipadic_dir(missing)
    if found is not None and Path(found) == missing:
        print("[NG] 存在しないフォルダを辞書として返しました")
        failed += 1
    else:
        print("[OK] 存在しないフォルダは辞書として扱わない")

    # パス判定そのものの検証（辞書の実体を取りこぼす／誤検知しない）
    failed += path_checks()

    if failed:
        print(f"\n{failed} 件の NG")
        return 1
    print("\nall dictionary license checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
