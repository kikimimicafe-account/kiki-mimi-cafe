#!/usr/bin/env python3
"""生成の再試行・診断まわりのセルフテスト（Gemini / TTS は呼ばない）。

毎時生成の失敗（2026-12-07T11:00 の validate_failed）から追加した:
  - 検証を通った薄い meta を、次の試行の契約エラーで捨てない
  - 契約エラーの本文を出さず、種類別の件数だけログに残す
  - 分割生成した範囲の相対秒を絶対秒へ直す
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402


def main() -> int:
    failed = 0

    def check(label: str, actual, expected) -> None:
        nonlocal failed
        if actual != expected:
            failed += 1
            print(f"[NG] {label}: actual={actual!r} expected={expected!r}")
        else:
            print(f"[OK] {label}: {actual!r}")

    # 契約エラーの要約（本文は出さない）
    summary = generate.summarize_validate_errors(
        [
            "lines[0] の speaker_id（x）が cast にありません",
            "lines[1] の text が空です",
            "lines[2] の t（4000）が枠外です（0〜3600 秒）",
            "se[3] の sound（unknown）が未定義です",
            "cast が空です（1人以上の speaker_id が必要）",
            "attributes に calm_woman の属性名がありません",
            "sceneNote がありません（30〜50文字の1文が必要）",
            "NG ワード「example」がセリフまたは sceneNote に含まれています",
        ]
    )
    check(
        "error summary",
        summary,
        "cast:2,line:3,ng:1,scene:1,sfx:1",
    )
    check("empty error summary", generate.summarize_validate_errors([]), "")

    # 行数・発話量の判定
    check("dense boundary", generate.is_meta_dense(600, 0.09, 600), True)
    check("dense short", generate.is_meta_dense(599, 0.50, 600), False)
    check("dense quiet", generate.is_meta_dense(650, 0.079, 600), False)

    # 検証を通った meta の選び方（行数→発話量）
    check("best first", generate.is_better_candidate(None, 10, 0.10), True)
    check(
        "best keeps denser",
        generate.is_better_candidate(({}, 10, 0.10), 9, 0.90),
        False,
    )
    check(
        "best replaces with more lines",
        generate.is_better_candidate(({}, 10, 0.10), 11, 0.05),
        True,
    )
    check(
        "best replaces with more speech at same lines",
        generate.is_better_candidate(({}, 10, 0.10), 10, 0.20),
        True,
    )

    # 15 分範囲の相対秒（0 始まり）を絶対秒へ直す
    merged = generate.merge_chunks(
        [
            {
                "sceneNote": "お昼のカフェ",
                "cast": ["calm_woman"],
                "attributes": {"calm_woman": "落ち着いた女性"},
                "lines": [
                    {"t": 5, "speaker_id": "calm_woman", "text": "こんにちは。"},
                    {"t": 10, "speaker_id": "calm_woman", "text": "……。"},
                ],
                "se": [{"t": 5, "sound": "cup_put"}],
            },
            {
                "lines": [
                    {"t": 20, "speaker_id": "calm_woman", "text": "そうですね。"}
                ],
                "se": [],
            },
        ],
        [(900, 1800), (1800, 2700)],
    )
    check(
        "merge relative times",
        [line["t"] for line in merged["lines"]],
        [905, 910, 1820],
    )
    check("merge keeps first scene", merged["sceneNote"], "お昼のカフェ")
    check("merge keeps cast", merged["cast"], ["calm_woman"])
    check("merge keeps se", merged["se"], [{"t": 5, "sound": "cup_put"}])

    # 15 分あたりの下限（60 分枠の 1/4 が「ほぼ無音」にならない）
    low, high = generate.density_target(900)
    check("chunk floor", low, 150)
    check("chunk ceiling", high, 170)

    # 行数が足りない範囲だけを再生成する（全体を作り直さない）
    original_call = generate.call_gemini
    calls: list[str] = []

    def fake_call(prompt: str, model: str, api_key: str) -> dict:
        calls.append(prompt)
        count = 150 if "【この範囲の行数が不足】" in prompt else 5
        return {
            "sceneNote": "お昼のカフェ",
            "cast": ["calm_woman"],
            "attributes": {"calm_woman": "落ち着いた女性"},
            "lines": [
                {"t": index, "speaker_id": "calm_woman", "text": "……。"}
                for index in range(count)
            ],
            "se": [],
        }

    try:
        generate.call_gemini = fake_call  # type: ignore[assignment]
        raw = generate.generate_raw_meta("prompt", "model", "key", 3600)
    finally:
        generate.call_gemini = original_call  # type: ignore[assignment]
    check("chunk retry calls", len(calls), 8)
    check("chunk retry merged lines", len(raw["lines"]), 600)
    check(
        "chunk retry keeps absolute times",
        (raw["lines"][0]["t"], raw["lines"][-1]["t"]),
        (0.0, 2849.0),
    )

    # 1 範囲が JSON エラーでも、成功した範囲を捨てずにその範囲だけ作り直す
    original_call = generate.call_gemini
    calls = []

    def flaky_call(prompt: str, model: str, api_key: str) -> dict:
        calls.append(prompt)
        if "【JSON の再指示】" not in prompt and "全 4 範囲中の 2/4" in prompt:
            raise generate.GenerateError("gemini_invalid_json", "truncated")
        return {
            "sceneNote": "お昼のカフェ",
            "cast": ["calm_woman"],
            "attributes": {"calm_woman": "落ち着いた女性"},
            "lines": [
                {"t": index, "speaker_id": "calm_woman", "text": "……。"}
                for index in range(150)
            ],
            "se": [],
        }

    try:
        generate.call_gemini = flaky_call  # type: ignore[assignment]
        raw = generate.generate_raw_meta("prompt", "model", "key", 3600)
    finally:
        generate.call_gemini = original_call  # type: ignore[assignment]
    check("chunk failure keeps others", len(raw["lines"]), 600)
    check("chunk failure retries only one", len(calls), 5)
    check(
        "chunk failure retry prompt",
        sum(1 for prompt in calls if "【JSON の再指示】" in prompt),
        1,
    )

    # 途中で切れた JSON は call_gemini 内でやり直す（1 回目で諦めない）
    original_http = generate.http_json
    original_sleep = generate.time.sleep
    responses = [
        {"candidates": [{"content": {"parts": [{"text": '{"lines": ['}]}}]},
        {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]},
    ]

    def fake_http(*args, **kwargs) -> dict:
        return responses.pop(0)

    try:
        generate.http_json = fake_http  # type: ignore[assignment]
        generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
        parsed = generate.call_gemini("prompt", "model", "key")
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
        generate.time.sleep = original_sleep  # type: ignore[assignment]
    check("invalid json retried", parsed, {"lines": []})

    if failed:
        print(f"結果: NG（{failed} 件）")
        return 1
    print("結果: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
