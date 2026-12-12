#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/should_skip_generation.py — 生成バッチの事前スキップ判定

`/api/current` の JSON を標準入力から読み、`generate` か `skip` を 1 行で出力する。
ワークフロー（.github/workflows/hourly-generate.yml）が VOICEVOX を起動する前に使う。

判定:
  - 自動生成の停止中（`generationPaused: true`）  … skip
    system_configs.generation_paused（人が止める）または generation_hold_until
    （クォータ枯渇の自動停止。期限を過ぎれば /api/current が false に戻す）。
    Gemini のポリシー違反・障害などで台本を作らない間の切り替え。
  - それ以外                                      … generate
  - 判定できない（JSON 不正）                      … generate（安全側）

**公開ページの停止（maintenance_mode）は生成を止めない**。止めている間も台本と音声を
用意しておき、解除したらすぐ開けられるようにする（生成バッチは status を見ない）。

例:
  curl -fsS "$SITE_BASE_URL/api/current" | python3 scripts/should_skip_generation.py
"""

from __future__ import annotations

import json
import sys


def decide(payload: dict) -> str:
    # 生成を止めるのは「自動生成の停止」だけ。公開の停止（status: maintenance）は
    # 生成に影響しないので見ない（停止中も用意しておく）。
    if payload.get("generationPaused") is True:
        return "skip"
    return "generate"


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
