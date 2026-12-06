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
    COVERAGE_MIN_RATIO,
    LONG_GAP_WARN_SEC,
    RETIME_MIN_GAP_SEC,
    RETIME_SE_CLEARANCE_SEC,
    SPEECH_RATE_EST_CPS,
    SPEECH_RATE_MIN_CPS,
    SPEECH_RATE_MIN_SAMPLES,
    SPEECH_RATE_TARGET_CPS,
    SPEED_SCALE_MAX,
    TAIL_SILENCE_WARN_SEC,
    audit_speech,
    bump_voice_speeds,
    density_target,
    effective_chars,
    estimate_speech_sec,
    retime_timeline,
    speed_is_slow,
    timeline_hint,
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

    # 7. 発話量の数え方（句読点・記号・空白は数えない）
    check("effective_chars", effective_chars("……ここ、静かでいいですね。"), 10)
    check("effective_chars（空）", effective_chars("！？…"), 0)

    # 8. 台本段階の推定（実測の中央値 ≒ SPEECH_RATE_EST_CPS。本番 183 行で 6.2〜6.6）
    lines = [
        {"t": 0.0, "speaker_id": "a", "text": "あ" * 20},
        {"t": 10.0, "speaker_id": "b", "text": "い" * 32},
    ]
    check(
        "推定発話秒",
        round(estimate_speech_sec(lines, {"a": {"speedScale": 1.0}}), 2),
        round(52 / SPEECH_RATE_EST_CPS, 2),
    )
    # speedScale を上げると同じ文が短くなる（推定にも効く）
    check(
        "推定発話秒（speed 1.25）",
        round(
            estimate_speech_sec(
                lines, {"a": {"speedScale": 1.25}, "b": {"speedScale": 1.25}}
            ),
            2,
        ),
        round(52 / (SPEECH_RATE_EST_CPS * 1.25), 2),
    )

    # 9. 実測の検査（速さ・密度・間延び）
    lines = [
        {"t": 0.0, "speaker_id": "a", "text": "あ" * 10},
        {"t": 5.0, "speaker_id": "b", "text": "い" * 10},
        {"t": 200.0, "speaker_id": "a", "text": "う" * 10},
    ]
    durations = {0: 2.0, 1: 2.0, 2: 2.0}
    audit = audit_speech(lines, durations, 600.0)
    check("cps（30 文字 / 6 秒）", round(audit["cps"], 2), 5.0)
    check("coverage（6 秒 / 600 秒）", round(audit["coverage"], 3), 0.01)
    check("最長の無音（5→200 秒）", round(audit["longest_gap"], 1), 193.0)
    check("末尾の無音", round(audit["tail_silence"], 1), 398.0)
    # 3 行だけでは速さを判定しない（1 行の長さに引きずられるため）
    check("行数不足では判定しない", speed_is_slow(audit), False)
    # 同じ速さ（5.0 文字/秒）でも行が揃えば「遅い」と判定する
    slow_lines = [{"t": float(index * 10), "text": "あ" * 10} for index in range(5)]
    slow_audit = audit_speech(slow_lines, {index: 2.0 for index in range(5)}, 600.0)
    check("遅い判定（5.0 < MIN）", speed_is_slow(slow_audit), True)
    check("coverage は下限未満", audit["coverage"] < COVERAGE_MIN_RATIO, True)

    # 10. 速さの自動調整（上限で頭打ち・D1 の値は書き換えない）
    voices = {"a": {"speakerId": 1, "speedScale": 1.0}, "b": {"speedScale": 1.2}}
    factor = min(1.25, SPEECH_RATE_TARGET_CPS / 5.0)
    bumped = bump_voice_speeds(voices, factor)
    check("speed 1.0 -> 1.25", bumped["a"]["speedScale"], round(min(factor, SPEED_SCALE_MAX), 3))
    check("上限で頭打ち", bumped["b"]["speedScale"], SPEED_SCALE_MAX)
    check("元の voices は変更しない", voices["a"]["speedScale"], 1.0)
    check("話者 ID 以外は保つ", bumped["a"]["speakerId"], 1)
    # まだ遅いときだけ反応する（十分な速さ・行数不足では動かない）
    fast_lines = [{"t": float(index * 10), "text": "あ" * 10} for index in range(5)]
    check(
        "速さが足りていれば調整しない",
        speed_is_slow(audit_speech(fast_lines, {index: 1.0 for index in range(5)}, 3600.0)),
        False,
    )
    check(
        "行数が少ないと判定しない",
        speed_is_slow(audit_speech([{"t": 0, "text": "あ"}], {0: 1.0}, 3600.0)),
        False,
    )
    check("最低行数", SPEECH_RATE_MIN_SAMPLES, 5)
    # しきい値の関係（実測の校正が崩れていないか）。遅い側の下限 < 推定値 < 自動調整の狙い
    check("遅い下限は実測より下", 5.0 < SPEECH_RATE_MIN_CPS < SPEECH_RATE_EST_CPS, True)
    check("自動調整の狙いは下限より上", SPEECH_RATE_MIN_CPS < SPEECH_RATE_TARGET_CPS, True)
    check("末尾の無音もしきい値を超えたら警告対象", audit["tail_silence"] > TAIL_SILENCE_WARN_SEC, True)

    # 11. タイムコードの指示（無音の上限・小話の本数・最後の行の位置）が入っている
    hint = timeline_hint(3600.0)
    check("最初の行は 5〜40 秒", "最初の行は 5〜40 秒" in hint, True)
    check(
        "最後の行は残り 3 分以内",
        f"{3600 - max(60.0, min(180.0, 3600 * 0.05)):.0f}〜3600 秒に置く" in hint,
        True,
    )
    check("無音の上限を秒数で指定", f"{LONG_GAP_WARN_SEC:.0f} 秒を超える間を空けない" in hint, True)
    check("小話の本数を指定（60 分 -> 20 本）", "小話を 20 本前後に分け" in hint, True)
    check("行数の下限を維持", "行数は必ず 78 行以上" in hint, True)

    if FAILED:
        print(f"\n{FAILED} 件の失敗")
        return 1
    print("\nタイムライン（実測長での引き直し）のセルフテスト: すべて OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
