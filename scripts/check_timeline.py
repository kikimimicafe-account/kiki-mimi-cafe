#!/usr/bin/env python3
"""実測した発話長での `t` 引き直し（retime_timeline）のセルフテスト。

声が重なる・効果音がセリフに食い込む、といった不具合は「合成した WAV の長さで
`t` を引き直す」ことで解消する。ここでは VOICEVOX も numpy も使わず、
発話長を数値で与えて検証する（CI / ローカル共通）。

使い方:
    python scripts/check_timeline.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate import (  # noqa: E402  （scripts/ を import パスに足してから読む）
    RETIME_MIN_GAP_SEC,
    RETIME_SE_CLEARANCE_SEC,
    density_target,
    retime_timeline,
)

FAILED = 0


def check(label: str, actual: object, expected: object) -> None:
    global FAILED
    if actual == expected:
        print(f"[OK] {label} = {actual}")
    else:
        print(f"[NG] {label}: actual={actual} expected={expected}")
        FAILED += 1


def main() -> int:
    # 1. 直前の行がまだ話している最中に始まる行を、実測長ぶん押し出す
    lines = [{"t": 0.0, "text": "あ"}, {"t": 1.0, "text": "い"}]
    durations = {0: 5.0, 1: 3.0}
    out, _se, moved, overlapped = retime_timeline(lines, [], durations, 3600.0)
    check("重なりの押し出し", out[1]["t"], round(5.0 + RETIME_MIN_GAP_SEC, 2))
    check("押し出した行数", moved, 1)
    check("枠内に収まった", overlapped, 0)
    check("入力は変更しない", lines[1]["t"], 1.0)

    # 2. 十分に離れた行は動かさない（t をそのまま尊重する）
    lines = [{"t": 0.0, "text": "あ"}, {"t": 30.0, "text": "い"}]
    out, _se, moved, _over = retime_timeline(lines, [], {0: 3.0, 1: 3.0}, 3600.0)
    check("間隔が足りていれば動かさない", [line["t"] for line in out], [0.0, 30.0])
    check("移動なし", moved, 0)

    # 3. 3 行が連続して詰まっていても、重なりが残らない
    lines = [{"t": 10.0, "text": "a"}, {"t": 10.0, "text": "b"}, {"t": 11.0, "text": "c"}]
    durations = {0: 4.0, 1: 4.0, 2: 4.0}
    out, _se, _moved, _over = retime_timeline(lines, [], durations, 3600.0)
    gaps = [
        out[i + 1]["t"] - (out[i]["t"] + durations[i]) for i in range(len(out) - 1)
    ]
    check("行間の最小無音", [round(gap, 2) for gap in gaps], [RETIME_MIN_GAP_SEC] * 2)

    # 4. 枠の終端を超える行は、枠内へ戻す
    out, _se, _moved, _over = retime_timeline([{"t": 9.0, "text": "a"}], [], {0: 4.0}, 10.0)
    check("終端の丸め", out[0]["t"], 6.0)

    # 5. セリフの区間に重なる効果音は、区間の外へ寄せる
    lines = [{"t": 0.0, "text": "a"}]
    se = [{"t": 1.0, "sound": "cup_put"}, {"t": 300.0, "sound": "door_open"}]
    out_lines, out_se, moved, _over = retime_timeline(lines, se, {0: 5.0}, 3600.0)
    check("セリフ区間の効果音を移動", out_se[0]["t"], round(5.0 + RETIME_SE_CLEARANCE_SEC, 2))
    check("離れた効果音はそのまま", out_se[1]["t"], 300.0)
    check("効果音も件数に数える", moved, 1)
    check("セリフは動かさない", out_lines[0]["t"], 0.0)

    # 6. 行数密度（1 時間枠は 78〜138 行、10 分枠は 13〜23 行）
    check("密度（60 分）", density_target(3600.0), (78, 138))
    check("密度（10 分）", density_target(600.0), (13, 23))

    if FAILED:
        print(f"\n{FAILED} 件の失敗")
        return 1
    print("\nタイムライン（実測長での引き直し）のセルフテスト: すべて OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
