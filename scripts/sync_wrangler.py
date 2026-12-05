# -*- coding: utf-8 -*-
"""`.env` の D1 情報からローカル専用 `wrangler.toml` を生成する。

このリポジトリは PUBLIC のため、D1 の `database_id`（アカウント固有値）を
コミットできない。リポジトリには `wrangler.toml.example`（プレースホルダ入り）
だけを置き、実値は Git 管理外の `.env` から差し込んで `wrangler.toml` を作る。
`wrangler.toml` 自体も `.gitignore` 済みなので、生成してもコミットされない。

補足:
- `wrangler d1 execute kiki-mimi --remote` のような D1 操作は**データベース名で
  解決**されるため `database_id` は不要。
- ID が要るのは Pages へのデプロイ（本番の D1 バインディング）だけ。そのため
  deploy 用の npm script は `--require-id` 付きで呼び、未設定なら止める。

使い方::

    npm run config:sync                            # = このスクリプト
    python scripts/sync_wrangler.py --check        # 最新なら 0 / 要更新なら 1
    python scripts/sync_wrangler.py --require-id   # D1_DATABASE_ID 必須（deploy 用）
    python scripts/sync_wrangler.py --dry-run      # 書き込まずに内容を表示
    python scripts/sync_wrangler.py --out .tmp/wrangler.toml

終了コードは 0（OK）/ 1（`--check` で差異あり）/ 2（入力エラー）。
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = REPO_ROOT / "wrangler.toml.example"
OUTPUT = REPO_ROOT / "wrangler.toml"
ENV_FILE = REPO_ROOT / ".env"

DEFAULT_DATABASE_NAME = "kiki-mimi"
PLACEHOLDER_ID = "REPLACE_WITH_YOUR_D1_DATABASE_ID"
UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def load_dotenv(path: Path) -> None:
    """プロセス環境変数が優先。`KEY=VALUE` と `export KEY=VALUE` を読む。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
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


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def render(template: str, database_name: str, database_id: str) -> str:
    """テンプレートの `database_name` / `database_id` の値だけを差し替える。"""
    lines: list[str] = []
    replaced = {"database_name": 0, "database_id": 0}
    for raw in template.splitlines():
        key = raw.split("=", 1)[0].strip()
        if key in replaced and "=" in raw:
            indent = raw[: len(raw) - len(raw.lstrip())]
            value = database_name if key == "database_name" else database_id
            lines.append(f'{indent}{key} = "{value}"')
            replaced[key] += 1
        else:
            lines.append(raw)
    missing = [key for key, count in replaced.items() if count == 0]
    if missing:
        raise ValueError(f"{' / '.join(missing)} の行が見つかりません")
    return "\n".join(lines).rstrip("\n") + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="`.env` の D1 情報からローカル用 wrangler.toml を生成する"
    )
    parser.add_argument("--out", default=str(OUTPUT), help=f"出力先（既定: {OUTPUT.name}）")
    parser.add_argument("--template", default=str(TEMPLATE), help="テンプレートのパス")
    parser.add_argument("--env-file", default=str(ENV_FILE), help="読み込む .env")
    parser.add_argument(
        "--check", action="store_true", help="最新なら 0、要更新なら 1 を返す"
    )
    parser.add_argument(
        "--require-id",
        dest="require_id",
        action="store_true",
        help="D1_DATABASE_ID 未設定をエラーにする（デプロイ用）",
    )
    parser.add_argument("--dry-run", action="store_true", help="書き込まずに内容を表示")
    args = parser.parse_args(argv)

    load_dotenv(Path(args.env_file))

    template_path = Path(args.template)
    if not template_path.is_file():
        print(f"[ERROR] テンプレートが見つかりません: {template_path}", file=sys.stderr)
        return 2

    out_path = Path(args.out)
    database_name = env("D1_DATABASE_NAME", DEFAULT_DATABASE_NAME) or DEFAULT_DATABASE_NAME
    database_id = env("D1_DATABASE_ID")

    if database_id and not UUID_RE.match(database_id):
        print(
            "[ERROR] D1_DATABASE_ID が UUID 形式ではありません。"
            "`npx wrangler d1 list` の uuid 列を .env に書いてください。",
            file=sys.stderr,
        )
        return 2

    if not database_id:
        if args.require_id:
            print(
                "[ERROR] D1_DATABASE_ID が未設定です。.env に `npx wrangler d1 list` の "
                "uuid を書いてから実行してください（deploy は ID 必須）。",
                file=sys.stderr,
            )
            return 2
        if not out_path.is_file():
            database_id = PLACEHOLDER_ID
        elif args.check or args.dry_run:
            print("[INFO] D1_DATABASE_ID 未設定のため検査/表示をスキップしました")
            return 0
        else:
            print(
                f"[INFO] D1_DATABASE_ID 未設定のため {out_path.name} は変更しませんでした"
                "（ローカル開発は可 / deploy は不可）"
            )
            return 0

    try:
        content = render(
            template_path.read_text(encoding="utf-8"), database_name, database_id
        )
    except ValueError as exc:
        print(f"[ERROR] {template_path.name}: {exc}", file=sys.stderr)
        return 2

    if args.check:
        current = out_path.read_text(encoding="utf-8") if out_path.is_file() else None
        if current == content:
            print(f"[OK] {out_path.name} は最新です（D1: {database_name}）")
            return 0
        print(
            f"[NG] {out_path.name} が古いか存在しません。`npm run config:sync` を"
            "実行してください。",
            file=sys.stderr,
        )
        return 1

    if args.dry_run:
        print(content, end="")
        return 0

    if out_path.is_file() and out_path.read_text(encoding="utf-8") == content:
        print(f"[OK] {out_path.name} は最新です（変更なし・D1: {database_name}）")
        return 0

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8", newline="\n") as fp:
        fp.write(content)
    note = (
        "database_id は .env から差し込み"
        if database_id != PLACEHOLDER_ID
        else "database_id はプレースホルダ（ローカル開発のみ）"
    )
    print(f"[OK] {out_path.name} を生成しました（D1: {database_name} / {note}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
