#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""読み辞書・季節語・sceneNote 類似度のセルフテスト（CI 用）。

    python scripts/check_scenario_quality.py
"""

from __future__ import annotations

import sys

from scenario_quality import (
    DEFAULT_READINGS,
    apply_readings,
    merge_readings,
    most_similar_scene_note,
    parse_readings,
    repeated_scene_phrases,
    scene_note_similarity,
    season_term_count,
)

failed = 0


def check(label: str, actual: object, expected: object) -> None:
    global failed
    if actual == expected:
        print(f"[OK] {label} = {actual}")
        return
    failed += 1
    print(f"[NG] {label}: actual={actual!r} expected={expected!r}")


# 1. 店の語は TTS 入力だけ置き換わる
check(
    "readings coffee",
    apply_readings("珈琲を焙煎して淹れる", DEFAULT_READINGS),
    "コーヒーをバイセンしてイレル",
)

# 2. 長い語から一致する（珈琲店 > 珈琲）
check(
    "readings longest match",
    apply_readings("珈琲店の看板", DEFAULT_READINGS),
    "コーヒーテンの看板",
)

# 3. 置換の連鎖をしない（A→B, B→C で A が C にならない）
check(
    "readings no cascade",
    apply_readings("AとB", {"A": "B", "B": "C"}),
    "BとC",
)

# 4. D1 上書きはカタカナ以外・1 文字キーを捨てる（誤爆防止）
parsed = parse_readings('{"淹れる":"いれる","珈琲":"コーヒー","あ":"ア","数字":"123"}')
check("parse readings", parsed, {"淹れる": "イレル", "珈琲": "コーヒー"})

# 5. 既定＋上書きの優先順位
merged = merge_readings({"淹れる": "イレ"})
check("merge readings override", merged.get("淹れる"), "イレ")

# 6. 季節語の密度
check("season count", season_term_count("冬の朝は寒い。マフラーを巻いた。"), 3)

# 7. sceneNote の類似度（同文は 1、無関係は低い）
same = "冬の朝の静かなカフェで、温かい飲み物を片手に話しています"
check("similarity identical", round(scene_note_similarity(same, same), 3), 1.0)
other = "駅のホームで、傘を忘れた帰り道の話をしています"
if scene_note_similarity(same, other) >= 0.62:
    failed += 1
    print("[NG] similarity unrelated too high")
else:
    print(f"[OK] similarity unrelated low = {scene_note_similarity(same, other):.3f}")

best, _ = most_similar_scene_note(
    "冬の朝の静かなカフェで、温かい飲み物を片手に話しています",
    [other, same],
)
check("most similar", round(best, 3), 1.0)

# 8. 定番の言い回しを検出する
check(
    "repeated scene phrases",
    repeated_scene_phrases(same),
    ["静かなカフェ", "温かい飲み物", "冬の朝"],
)

# 9. TTS へ渡す文字だけが置き換わる（字幕の漢字は変えない）
try:
    import pathlib
    import tempfile
    from urllib.parse import unquote

    import generate

    captured: dict[str, str] = {}

    def fake_http_json(url: str, **kwargs: object) -> dict:
        captured["url"] = url
        return {"accent_phrases": []}

    def fake_http_request(url: str, **kwargs: object) -> bytes:
        return b"RIFF" + b"\x00" * 100

    generate.http_json = fake_http_json
    generate.http_request = fake_http_request
    with tempfile.TemporaryDirectory() as directory:
        generate.synth_line(
            "http://engine",
            "珈琲を淹れる",
            {"speakerId": 1},
            24000,
            pathlib.Path(directory),
            merge_readings({"淹れる": "イレル"}),
        )
    spoken = unquote(captured.get("url", ""))
    check("TTS は読みを置き換える", ("コーヒー" in spoken and "イレル" in spoken), True)
    check("TTS は元の漢字を送らない", "珈琲" in spoken, False)
except ImportError as err:  # pragma: no cover - 依存関係の欠如はスキップ
    print(f"[SKIP] TTS 経路の確認（{err}）")

if failed:
    print(f"\n{failed} 件の NG")
    sys.exit(1)
print("\nall scenario quality checks passed")
