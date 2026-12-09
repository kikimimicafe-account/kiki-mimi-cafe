#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/should_skip_generation.py — 生成バッチの事前スキップ判定

`/api/current` の JSON を標準入力から読み、`generate` か `skip` を 1 行で出力する。
ワークフロー（.github/workflows/hourly-generate.yml）が VOICEVOX を起動する前に使う。

判定:
  - 自動生成の停止中（`generationPaused: true`）     … skip
    管理画面の「自動生成を止める」（system_configs.generation_paused）。
    Gemini のポリシー違反・障害などで台本を作らない間の切り替えで、
    メンテナンス判定より優先する（配信は止めていないので status は live のまま）。
  - 配信中・生成待ち（maintenance 以外）            … generate
  - メンテナンス中（解除予定なし＝手動停止）          … skip
  - メンテナンス中 + `maintenance_until` があり、
    次の枠が解除時刻に重なる／以降にある             … generate（再開準備の枠）
  - 判定できない（JSON 不正・時刻不正）              … generate（generate.py 側でも
    メンテナンス判定をするため、fail-open で安全）

例:
  curl -fsS "$SITE_BASE_URL/api/current" | python3 scripts/should_skip_generation.py
"""

from __future__ import annotations

import datetime
import json
import sys

SLOT_FORMAT = "%Y-%m-%dT%H:%M"
SLOT_LENGTH = datetime.timedelta(hours=1)
JST = datetime.timezone(datetime.timedelta(hours=9))


def parse_slot_start(value: object) -> datetime.datetime | None:
    if not isinstance(value, str) or len(value) != 16:
        return None
    try:
        return datetime.datetime.strptime(value, SLOT_FORMAT).replace(tzinfo=JST)
    except ValueError:
        return None


def parse_until(value: object) -> datetime.datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed


def decide(payload: dict) -> str:
    # 自動生成の停止（管理画面の「自動生成を止める」）はメンテナンスより優先する。
    # 配信は続いている（status: live）ことがあるので、status を見る前に判定する。
    if payload.get("generationPaused") is True:
        return "skip"

    if payload.get("status") != "maintenance":
        return "generate"

    until = parse_until(payload.get("maintenanceUntil"))
    start = parse_slot_start(payload.get("nextSlot"))
    if until is None or start is None:
        # 解除予定が無い（手動停止）or 判定不能 → 生成しない／安全側は generate.py が判断
        return "skip" if until is None else "generate"

    # 次の枠が解除時刻に重なるなら「再開に使う枠」なので生成する
    return "generate" if start + SLOT_LENGTH > until else "skip"


def main(argv: list[str] | None = None) -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("generate")
        return 0
    if not isinstance(payload, dict):
        print("generate")
        return 0
    print(decide(payload))
    return 0


if __name__ == "__main__":
    sys.exit(main())
