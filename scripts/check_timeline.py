#!/usr/bin/env python3
"""実測した発話長での `t` 引き直し（retime_timeline）のセルフテスト。

声が重なる・効果音がセリフに食い込む、といった不具合は「合成した WAV の長さで
`t` を引き直す」ことで解消する。ここでは VOICEVOX も numpy も使わず、
発話長を数値で与えて検証する（CI / ローカル共通）。

使い方:
    python scripts/check_timeline.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402  （モジュールごと差し替えるテストで使う）

from generate import (  # noqa: E402  （scripts/ を import パスに足してから読む）
    AMBIENCE_GAP_MAX_PER_GAP,
    COVERAGE_MIN_RATIO,
    AMBIENCE_SFX,
    coverage_min,
    thin_floor,
    is_ambience_se,
    EPISODE_SHORT_MAX_SEC,
    EPISODE_SHORT_MIN_SEC,
    INDOOR_SFX,
    LINE_CHARS_MAX,
    LINE_CHARS_MIN,
    LINE_GAP_MIN_SEC,
    LINE_GAP_TARGET_SEC,
    LINE_INTERVAL_MAX_SEC,
    LINE_INTERVAL_MIN_SEC,
    EXIT_SEQUENCE_TAIL_MIN_SEC,
    RAW_END_TAIL_SEC,
    LONG_GAP_WARN_SEC,
    GAP_JITTER_SEC,
    GAP_SAMPLES_MIN,
    GAP_SEC_BACKCHANNEL,
    GAP_SEC_MAX,
    GAP_SEC_NORMAL,
    GAP_SEC_PAUSE_EDGE,
    GAP_SEC_PHONE,
    GAP_SEC_SAME_SPEAKER,
    GAP_SEC_THINKING,
    GAP_SEC_TOPIC_SWITCH,
    GAP_STDEV_WARN_SEC,
    RETIME_MIN_GAP_SEC,
    RETIME_SE_CLEARANCE_SEC,
    RETIME_SE_MIN_GAP_SEC,
    SHORT_EPISODE_GAP_SEC,
    SHORT_FILL_GAP_MAX_SEC,
    SHORT_FILL_MIN_LINES,
    SHORT_FILL_SPAN_MAX_SEC,
    SPEECH_RATE_EST_CPS,
    SPEECH_RATE_MIN_CPS,
    SPEECH_RATE_MIN_SAMPLES,
    SPEECH_RATE_TARGET_CPS,
    SPEED_SCALE_MAX,
    SPEED_STEP_MAX,
    SWITCH_PAUSE_MIN_GAP_SEC,
    TAIL_SILENCE_WARN_SEC,
    align_sfx_cues,
    apply_present_timeline,
    audit_speech,
    bump_voice_speeds,
    cap_sfx_count,
    chunk_hint,
    chunk_windows,
    clean_dialogue_lines,
    density_quota,
    density_target,
    effective_chars,
    episode_hint,
    ensure_exit_door_close,
    evergreen_hint,
    episode_plan,
    estimate_line_sec,
    estimate_speech_sec,
    gap_plan_for_pair,
    gap_stats,
    gap_target_for_pair,
    fill_ambience_gaps,
    fill_short_episodes,
    is_phone_slot,
    last_line_allowed_ratio,
    lay_out_timeline,
    merge_chunks,
    pacing_target,
    parse_short_scene,
    pick_short_speakers,
    plan_hint,
    relationship_hint,
    repair_exit_flow,
    repair_exit_linger,
    repair_sfx_fit,
    retime_timeline,
    rhythm_hint,
    rotation_hint,
    sfx_hint,
    sfx_count_cap,
    short_scene_se,
    spoken_gaps,
    speed_is_slow,
    spread_short_lines,
    timeline_hint,
    trim_farewell_loop,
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

    # 5b. 効果音どうしも間隔を空ける（続けて鳴ると「ほぼ同時」に聞こえるため）
    lines = [{"t": 0.0, "text": "a"}]
    se = [
        {"t": 10.0, "sound": "cup_put"},
        {"t": 10.0, "sound": "page_turn"},
        {"t": 10.1, "sound": "phone_tap"},
    ]
    _lines, out_se, moved, _over = retime_timeline(lines, se, {0: 3.0}, 3600.0)
    check(
        "効果音どうしの最小間隔",
        [round(out_se[i + 1]["t"] - out_se[i]["t"], 2) for i in range(len(out_se) - 1)],
        [RETIME_SE_MIN_GAP_SEC, RETIME_SE_MIN_GAP_SEC],
    )
    check("同時刻の効果音をずらす", [item["t"] for item in out_se], [10.0, 10.8, 11.6])
    check(
        "効果音の並びは保つ",
        [item["sound"] for item in out_se],
        ["cup_put", "page_turn", "phone_tap"],
    )
    check("効果音の移動も件数に数える", moved, 2)
    check("se の入力は変更しない", [item["t"] for item in se], [10.0, 10.0, 10.1])

    # 5c. セリフ区間へ押し出した結果、隣の効果音と重ならない
    lines = [{"t": 10.0, "text": "a"}]
    se = [{"t": 10.2, "sound": "cup_put"}, {"t": 10.3, "sound": "page_turn"}]
    _lines, out_se, _moved, _over = retime_timeline(lines, se, {0: 2.0}, 3600.0)
    check(
        "押し出しでも効果音の間隔を保つ",
        round(out_se[1]["t"] - out_se[0]["t"], 2) >= RETIME_SE_MIN_GAP_SEC,
        True,
    )
    check(
        "押し出した効果音はセリフ区間の外",
        [
            round(out_se[0]["t"], 2),
            round(out_se[1]["t"], 2),
        ],
        [round(10.0 - RETIME_SE_CLEARANCE_SEC, 2), round(12.0 + RETIME_SE_CLEARANCE_SEC, 2)],
    )
    check("押し出しで件数に数える", _moved, 2)

    # 5d. 枠の終端で丸めても、効果音どうしが重ならない
    lines = [{"t": 0.0, "text": "a"}]
    se = [{"t": 59.9, "sound": "cup_put"}, {"t": 60.0, "sound": "page_turn"}]
    _lines, out_se, _moved, _over = retime_timeline(lines, se, {0: 2.0}, 60.0)
    check(
        "終端の効果音も間隔を保つ",
        round(out_se[1]["t"] - out_se[0]["t"], 2),
        RETIME_SE_MIN_GAP_SEC,
    )
    check(
        "終端の効果音は枠内",
        all(0.0 <= item["t"] <= 60.0 for item in out_se),
        True,
    )

    # 5d-2. 場面転換の効果音（exit_sequence / door_bell）は台詞と前後させない。
    #       実測（2026-12-18 18:20 枠）: 最後の台詞 496.37 秒に対して
    #       exit_sequence 495.92 秒（最終台詞の前）へ手前寄せされていた。
    lines = [
        {"t": 0.0, "text": "あ"},
        {"t": 496.37, "text": "そうね、自分のペースで選ぶのが一番気楽でいいわね。"},
    ]
    _lines, out_se, _moved, _over = retime_timeline(
        lines, [{"t": 495.92, "sound": "exit_sequence"}], {0: 3.0, 1: 4.2}, 515.0
    )
    check(
        "退店シーケンスは最後の台詞が終わってから",
        round(out_se[0]["t"], 2),
        round(496.37 + 4.2 + RETIME_SE_CLEARANCE_SEC, 2),
    )
    # 既に最後の台詞の後ろにある exit_sequence は動かさない
    _lines, out_se, _moved, _over = retime_timeline(
        [{"t": 10.0, "text": "あ"}, {"t": 20.0, "text": "い"}],
        [{"t": 30.0, "sound": "exit_sequence"}],
        {0: 2.0, 1: 3.0},
        60.0,
    )
    check("退店シーケンスが後ろなら動かさない", out_se[0]["t"], 30.0)
    # 入店ベルは先頭の台詞より前（台詞の区間へ入っていたら手前へ）
    _lines, out_se, _moved, _over = retime_timeline(
        [{"t": 2.57, "text": "あ"}, {"t": 10.0, "text": "い"}],
        [{"t": 3.0, "sound": "door_bell"}],
        {0: 4.0, 1: 3.0},
        60.0,
    )
    check(
        "入店ベルは先頭の台詞より前",
        round(out_se[0]["t"], 2),
        round(2.57 - RETIME_SE_CLEARANCE_SEC, 2),
    )
    _lines, out_se, _moved, _over = retime_timeline(
        [{"t": 2.57, "text": "あ"}],
        [{"t": 0.5, "sound": "door_bell"}],
        {0: 4.0},
        60.0,
    )
    check("冒頭の入店ベルはそのまま", out_se[0]["t"], 0.5)

    # 5e. 公開 API（functions/_lib/events.ts）の効果音の間隔は生成と同じ値
    events_ts = (
        Path(__file__).resolve().parent.parent / "functions" / "_lib" / "events.ts"
    ).read_text(encoding="utf-8")
    gap_match = re.search(r"const SFX_MIN_GAP_SEC = ([0-9.]+);", events_ts)
    check(
        "公開 API の効果音の間隔は生成と同じ",
        float(gap_match.group(1)) if gap_match else None,
        RETIME_SE_MIN_GAP_SEC,
    )

    # 6. 行数密度（「平均して何秒に 1 行か」から逆算。プロンプトの 5.5〜8.5 秒間隔）
    #    1 行 15〜30 文字＝発話 2〜5 秒＋無言 1〜6 秒 ≒ 7.5 秒/行。
    check("密度（60 分）は 620〜680 行", density_target(3600.0), (620, 680))
    check("密度（10 分）", density_target(600.0), (104, 114))
    check("密度の下限 < 上限", density_target(3600.0)[0] < density_target(3600.0)[1], True)
    check("秒/行の範囲", LINE_INTERVAL_MAX_SEC > LINE_INTERVAL_MIN_SEC, True)
    # 短い行（15 文字）でも無言を 3 秒以上残す。行数が足りない枠は平均まで広がる。
    short_speech = LINE_CHARS_MIN / SPEECH_RATE_EST_CPS * 1.08
    check(
        "短い行でも無言が残る（3 秒以上）",
        3.0 <= LINE_INTERVAL_MAX_SEC - short_speech <= 10.0,
        True,
    )
    check("行間の目標は 7.5 秒（平均 7.5 秒に 1 行）", LINE_GAP_TARGET_SEC, 7.5)
    # 自然なペース（1 行 5.5〜8.5 秒）の行数。プロンプトで名指しする数字はこちら。
    check("自然なペース（30 分）は 200〜240 行", pacing_target(1800.0), (200, 240))
    check("自然なペース（15 分）は 100〜120 行", pacing_target(900.0), (100, 120))
    check(
        "自然なペースは密度の目安より少ない",
        pacing_target(1800.0)[1] < density_target(1800.0)[0],
        True,
    )
    # 深夜（quiet）は 1 行 8〜11 秒（平均 9.5 秒）へ広げる。30 分 164〜225 行。
    check("深夜のペース（30 分）は 164〜225 行", pacing_target(1800.0, "quiet"), (164, 225))
    check("深夜のペース（15 分）は 82〜112 行", pacing_target(900.0, "quiet"), (82, 112))
    check(
        "深夜のほうが行数は少ない",
        pacing_target(1800.0, "quiet")[0] < pacing_target(1800.0)[0],
        True,
    )
    check("ほぼ無音の下限（normal 30 分）", thin_floor(1800.0), 155)
    check("ほぼ無音の下限（quiet 30 分）", thin_floor(1800.0, "quiet"), 124)
    check("発話量の下限（normal）", coverage_min("normal"), COVERAGE_MIN_RATIO)
    check("発話量の下限（quiet）", coverage_min("quiet"), 0.06)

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
    factor = min(SPEED_STEP_MAX, SPEECH_RATE_TARGET_CPS / 5.0)
    bumped = bump_voice_speeds(voices, factor)
    check("speed 1.0 -> 1.10", bumped["a"]["speedScale"], round(min(factor, SPEED_SCALE_MAX), 3))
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

    # 11. タイムコードの指示（連続した会話・無音の上限・行数）が入っている
    hint = timeline_hint(3600.0)
    check("会話を途切れさせない指示", "会話はずっと続いているように置く" in hint, True)
    check("行間の無音の上限を秒数で指定", "10 秒を超える無言を作らない" in hint, True)
    # 2026-12-13: 行数の下限を名指しすると、モデルが行数を合わせるために短い相槌と
    # 話題の種を撒く（実測 20261212-214546: 話題の島 92%）。間隔から逆算した目安だけを添える。
    check(
        "行数の下限を名指ししない（60 分）",
        "行数は必ず" in hint,
        False,
    )
    check(
        "自然なペースの行数を添える（60 分 -> 400〜480 行）",
        f"{pacing_target(3600.0)[0]}〜{pacing_target(3600.0)[1]} 行が自然" in hint,
        True,
    )
    check("1 行の長さを指定", f"1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字" in hint, True)
    check("行間の目標（平均 7.5 秒）", f"平均 {LINE_GAP_TARGET_SEC:.1f} 秒" in hint, True)
    check(
        "最後の行は余韻を残して置かせる",
        f"最後の行は {3600 - 45:.0f}〜{3600 - 10:.0f} 秒あたりに置く" in hint,
        True,
    )
    check("「……」だけの行を書かせない", "「……」だけの行は書かない" in hint, True)
    check("同じ台詞の言い直しを禁じる", "同じ台詞を言い直して尺を埋めない" in hint, True)
    # 2026-12-15 (v15): 1 行 1〜2 文・直前の行への応答・切り替えは行頭「……」。
    check("1 行は 1〜2 文まで", "1 行は 1〜2 文まで" in hint, True)
    check("直前の行に必ず応答させる", "直前の行に必ず応答" in hint, True)
    check("切り替えは行頭「……」", "行頭に「……」" in hint, True)
    # 分割生成では「その範囲だけ」を作らせる
    part = timeline_hint(3600.0, 900.0, 1800.0)
    check("範囲を絶対秒で指定", "t は 900〜1800 秒に置く" in part, True)
    check("範囲外は作らせない", "この範囲の外は作らない" in part, True)
    check(
        "範囲ぶんの行数（15 分 -> 自然なペースを添える）",
        f"{pacing_target(900.0)[0]}〜{pacing_target(900.0)[1]} 行が自然" in part
        and "行数は必ず" not in part,
        True,
    )
    # 深夜（quiet）は間隔 8.5〜10.5 秒・平均 9.5 秒へ広げる（normal の文言は変えない）
    quiet_hint = timeline_hint(1800.0, profile="quiet")
    check(
        "深夜の行間は 8.5〜10.5 秒（平均 9.5 秒）",
        "8.5〜10.5 秒前後（平均 9.5 秒）" in quiet_hint,
        True,
    )
    check(
        "深夜は 13 秒を超える無言を作らない",
        "13 秒を超える無言を作らない" in quiet_hint,
        True,
    )
    check(
        "通常の行間は 5.5〜8.5 秒（平均 7.5 秒）",
        "5.5〜8.5 秒前後（平均 7.5 秒）" in timeline_hint(1800.0),
        True,
    )

    # 12. 分割生成（長い枠は 15 分ずつに分ける）
    check(
        "分割（60 分 -> 4 範囲）",
        chunk_windows(3600.0),
        [(0.0, 900.0), (900.0, 1800.0), (1800.0, 2700.0), (2700.0, 3600.0)],
    )
    check("分割（30 分 -> 2 範囲）", chunk_windows(1800.0), [(0.0, 900.0), (900.0, 1800.0)])
    check("分割（10 分 -> 1 範囲）", chunk_windows(600.0), [(0.0, 600.0)])
    check("担当範囲の指示", "全 4 範囲中の 2/4" in chunk_hint(2, 4, 900.0, 1800.0), True)
    parts = [
        {
            "sceneNote": "昼の店内",
            "cast": ["a", "b"],
            "attributes": {"a": "若い男性", "b": "店員"},
            "lines": [
                {"t": 3.0, "speaker_id": "a", "text": "あ"},
                {"t": 9.0, "speaker_id": "b", "text": "い"},
            ],
            "se": [{"t": 5.0, "sound": "cup_put"}],
        },
        # 2 本目が範囲内の相対秒（0 始まり）で返ってきた場合
        {"lines": [{"t": 5.0, "speaker_id": "a", "text": "う"}]},
    ]
    merged = merge_chunks(parts, [(0.0, 900.0), (900.0, 1800.0)])
    check("分割の行数", len(merged["lines"]), 3)
    check("相対秒を絶対秒へ直す", merged["lines"][2]["t"], 905.0)
    check("場面は 1 本目から引き継ぐ", merged["sceneNote"], "昼の店内")
    check("cast / attributes を引き継ぐ", [merged["cast"], merged["attributes"]["b"]], [["a", "b"], "店員"])

    # 12.5 1 時間 = 本編 + ショートエピソード（差し込み位置は枠ごとにランダム）
    # 15 分ずつの等分割だと、各範囲の終わりでモデルが会話を締め（「それでは」
    # 「お疲れ様」）、締め → 無言 → 別の会話のやり直しが 1 時間に何度も起きて
    # 「ループ」に聞こえていた。本編は続き物として書き、端数はショートで埋める。
    # 既定はショート 0 本（呼び出し回数と組の入れ替えを減らす）。ショートを
    # 使う並びは、明示的に本数を渡して検証する。
    check(
        "既定はショートを挟まない（60 分）",
        [segment[2] for segment in episode_plan(3600.0, "2026-12-07T15:00")].count("short"),
        0,
    )
    plan = episode_plan(3600.0, "2026-12-07T15:00", 2)
    kinds = [segment[2] for segment in plan]
    check("本編 + ショートで埋める（60 分）", kinds.count("short"), 2)
    check("先頭は本編", kinds[0], "major")
    check("最後は本編（退店で締める）", kinds[-1], "major")
    check("隙間なく 0〜3600 を覆う", [plan[0][0], plan[-1][1]], [0.0, 3600.0])
    check(
        "範囲は連続（重なり・隙間なし）",
        all(abs(plan[index][1] - plan[index + 1][0]) < 0.02 for index in range(len(plan) - 1)),
        True,
    )
    check(
        "ショートは本編に挟まれる",
        all(
            0 < index < len(plan) - 1
            and kinds[index - 1] == "major"
            and kinds[index + 1] == "major"
            for index, kind in enumerate(kinds)
            if kind == "short"
        ),
        True,
    )
    check(
        "ショートの長さ",
        all(
            EPISODE_SHORT_MIN_SEC - 0.01 <= segment[1] - segment[0] <= EPISODE_SHORT_MAX_SEC + 0.01
            for segment in plan
            if segment[2] == "short"
        ),
        True,
    )
    check(
        "本編は 15 分以内",
        all(segment[1] - segment[0] <= 900.0 + 0.01 for segment in plan if segment[2] == "major"),
        True,
    )
    check("同じ枠なら同じ並び", episode_plan(3600.0, "2026-12-07T15:00", 2), plan)
    check(
        "枠が違えば並びも変わる",
        len(
            {
                tuple(
                    segment[:2]
                    for segment in episode_plan(3600.0, f"2026-12-0{day}T15:00", 2)
                )
                for day in range(1, 8)
            }
        )
        > 1,
        True,
    )
    check(
        "30 分未満は分割しない",
        [(segment[2], segment[0], segment[1]) for segment in episode_plan(1200.0, "x")],
        [("major", 0.0, 1200.0)],
    )
    # 30 分枠（デバッグの上限 1800 秒）は、ショートを 1 本頼むと
    # 「本編 + ショート + 本編」の 3 範囲に分かれる（既定はショート 0 本で 2 範囲）。
    check(
        "30 分の既定は本編だけ",
        [segment[2] for segment in episode_plan(1800.0, "2026-12-11T12:00")],
        ["major", "major"],
    )
    half_plan = episode_plan(1800.0, "2026-12-11T12:00", 1)
    check("30 分は 3 範囲", [segment[2] for segment in half_plan], ["major", "short", "major"])
    check("30 分の範囲は枠を隙間なく覆う", (half_plan[0][0], half_plan[-1][1]), (0.0, 1800.0))
    check("30 分の行数（310〜340 行）", density_target(1800.0), (310, 340))
    half_hint = timeline_hint(1800.0)
    # 2026-12-13: 行数の下限（「必ず N 行以上」）は撤回した。数字を名指しすると
    # モデルが行数を合わせるために短い相槌と話題の種を撒き、話題の島を作る。
    check("30 分の行数は下限を名指ししない", "行数は必ず" in half_hint, False)
    check("30 分は行数を間隔の結果として書く", "行数はこの間隔の**結果**" in half_hint, True)
    check("30 分は自然なペースの行数を添える", "200〜240 行が自然" in half_hint, True)
    check("30 分は 5.5〜8.5 秒に 1 行が目標", "5.5〜8.5 秒前後（平均 7.5 秒）" in half_hint, True)
    # 範囲ごとの指示も同じ（行数を名指しせず、間隔を守らせる）。
    check("範囲の指示は自然なペースの行数を添える", "87〜104 行が自然" in timeline_hint(1800, 0, 780), True)
    check(
        "範囲の指示は上乗せした行数を書かない",
        "162 行以上" in timeline_hint(1800, 0, 780, 1.2),
        False,
    )
    check("枠全体の指示も行数の下限を書かない", "310 行以上" in half_hint, False)
    # `density_quota()` は密度側の目安として残す（プロンプトでは行数を名指ししない）。
    check("密度の上乗せは density_quota が持つ", density_quota(780.0, 1.2), (162, 176))
    check("ショート 0 本も作れる", {segment[2] for segment in episode_plan(3600.0, "x", 0)}, {"major"})
    check(
        "範囲ごとの行数の下限の合計が枠と釣り合う",
        sum(density_target(segment[1] - segment[0])[0] for segment in plan)
        >= density_target(3600.0)[0] - 5,
        True,
    )
    # 担当指示: ショートは独立した小話として書かせ、前後を締めさせない
    short_hint = episode_hint("short", 1, 2, 1500.0, 1800.0, segments_total=6, position=3)
    check("ショートの指示（独立した小話）", "ショートエピソード" in short_hint, True)
    check("ショートの指示（範囲を絶対秒で）", "1500〜1800 秒" in short_hint, True)
    check("ショートの指示（締めさせない）", "締めの挨拶で終わらせない" in short_hint, True)
    check("ショートの指示（別の席の組）", "別の席の別の組" in short_hint, True)
    check("ショートの指示（present をその組だけに）", "`lines[].present`" in short_hint, True)
    check("ショートの指示（入退店の合図は機械側）", "機械側で窓の前後に置く" in short_hint, True)
    check(
        "ショートの指示（場面転換専用の音を出力しない）",
        "door_bell" in short_hint and "exit_sequence" in short_hint and "モデルは出力しない" in short_hint,
        True,
    )
    major_hint = episode_hint(
        "major", 2, 4, 750.0, 1500.0, "「じゃあ、それで」", segments_total=6, position=2
    )
    check("本編の指示（続き物）", "同じ会話の続き" in major_hint, True)
    check(
        "本編の指示（途中で締めない）",
        "この範囲は枠の**途中**" in major_hint,
        True,
    )
    check(
        "本編の指示（退店・挨拶を書かせない）",
        "別れの挨拶（「またね」「お疲れ様」" in major_hint
        and "「そろそろ帰ろう」は書かない" in major_hint,
        True,
    )
    check("本編の指示（直前の本編の最後を渡す）", "「じゃあ、それで」" in major_hint, True)
    # 「30 分で話題が次々変わる」対策（v10）。範囲の指示で本題を 1 つに絞らせる
    check("本編の指示（本題は1つ）", "**本題を 1 つ**" in major_hint, True)
    check("本編の指示（切り替えは範囲内1回）", "範囲内で 1 回まで" in major_hint, True)
    # 「そういえば」で別の話題を始めさせない（実測 smoke-31 の switch_pause=4 /
    # topic_switch=… per_hour=10.0 は、すべて「そういえば」始まりの転換だった）
    check("本編の指示（そういえばで話題を始めない）", "「そういえば」「話は変わるけど」で**別の話題を始めない**" in major_hint, True)
    check("本編の指示（古い小話の本数を残さない）", "15 分ごとの新しい小話 2〜3 本" in major_hint, False)
    # 「15 分ごとに新しい小話 2〜3 本」は話題の総ざらいを促していた（v10 で撤回）
    evergreen = evergreen_hint("daytime", "2026-12-12T14:00")
    check("時期を問わない種（本題と脱線）", "本題（と脱線）" in evergreen, True)
    check("時期を問わない種（古い本数を残さない）", "15 分ごとの新しい小話" in evergreen, False)
    # 1 人が何十行も語る独白を作らせない（実測 2026-12-14 の 07:00 は 1 人で 92 行）。
    check("本編の指示（独白にしない）", "独白にしない" in major_hint, True)
    check("ショートの指示（掛け合いにする）", "掛け合いにする" in short_hint, True)
    solo_hint = episode_hint(
        "major",
        2,
        2,
        900.0,
        1800.0,
        segments_total=2,
        position=2,
        main_cast=["calm_woman"],
    )
    check(
        "1 人枠の指示（相手の返事を書かない）",
        "相手の返事・相槌を自分の行に書かない" in solo_hint,
        True,
    )
    check("1 人枠の指示（独白を区切る）", "独白は短く区切り" in solo_hint, True)
    last_hint = episode_hint(
        "major", 4, 4, 2850.0, 3600.0, segments_total=6, position=6, is_last=True
    )
    check(
        "最後の範囲は別れの挨拶・退店を書かない",
        "**別れの挨拶・退店・会計は枠全体で書かない**" in last_hint,
        True,
    )
    check(
        "最後の範囲は終わり方の動作音で締める",
        "【終わり方（場面転換）】の" in last_hint
        and "動作の効果音（1〜2 個）と間で締める" in last_hint
        and "ドアの開閉・ドアベルは機械側が置く" in last_hint,
        True,
    )
    # 本編の組を範囲へ固定する（2026-12-13: 範囲ごとに組を選び直すと、境目で入店の
    # 音の無いまま別の組が喋り出す。実測 smoke-31 の `[WARN] group_swap=1`（t=1172））
    cast_hint = episode_hint(
        "major",
        3,
        4,
        1500.0,
        2250.0,
        "「じゃあ、それで」",
        segments_total=6,
        position=4,
        main_cast=["office_man", "young_man"],
    )
    check(
        "本編の指示（組を名指しで固定）",
        "この範囲の組（本編の席）: **office_man, young_man**" in cast_hint,
        True,
    )
    check("本編の指示（組を入れ替えない）", "組を入れ替えない" in cast_hint, True)
    check("組の指定が無ければ足さない", "この範囲の組（本編の席）" in major_hint, False)
    short_cast_hint = episode_hint(
        "short",
        1,
        2,
        1500.0,
        1800.0,
        segments_total=6,
        position=3,
        main_cast=["office_man", "young_man"],
    )
    check(
        "ショートの指示（本編の組を避ける）",
        "office_man, young_man は使わない" in short_cast_hint,
        True,
    )

    # 13. 行間の無音を詰める（喋る→数分黙る山を残さない）
    bursty = []
    for burst_index in range(10):
        base = burst_index * 350.0
        for index in range(36):
            bursty.append({"t": base + index * 5.0, "speaker_id": "a", "text": "あ" * 24})
    voices = {"a": {"speedScale": 1.0}}
    laid, _se, worst = lay_out_timeline(bursty, [], 3600.0, voices)
    check("山を崩して無音を上限以内に", worst <= LONG_GAP_WARN_SEC, True)
    check("最後の行は枠の終わり近く", laid[-1]["t"] > 3500.0, True)
    check(
        "最後の行は枠の許容位置以内（余韻を残す）",
        laid[-1]["t"] <= 3600.0 * last_line_allowed_ratio(3600.0),
        True,
    )
    # 固定尺（従来）は末尾に退店シーケンス（約 8 秒）を収める余韻を残す。
    fixed_lines, _fixed_se, _fixed_worst = lay_out_timeline(
        [
            {"t": float(index * 5), "speaker_id": "a", "text": "あ" * 20}
            for index in range(300)
        ],
        [],
        1800.0,
        voices,
    )
    fixed_tail = 1800.0 - (
        fixed_lines[-1]["t"] + estimate_line_sec(fixed_lines[-1], voices) * 1.08
    )
    check(
        "固定尺の末尾余韻は EXIT_SEQUENCE_TAIL_MIN_SEC（12 秒）",
        abs(fixed_tail - EXIT_SEQUENCE_TAIL_MIN_SEC) < 0.1,
        True,
    )
    # 完全キュー型は最後の台詞のあとに短い余韻（RAW_END_TAIL_SEC）だけを残す
    # （2026-12-22: 末尾の 25〜40 秒の無音をなくす）。
    raw_lines, _raw_se, _raw_worst = lay_out_timeline(
        [
            {"t": float(index * 5), "speaker_id": "a", "text": "あ" * 20}
            for index in range(300)
        ],
        [],
        1800.0,
        voices,
        tail_sec=RAW_END_TAIL_SEC,
    )
    raw_tail = 1800.0 - (
        raw_lines[-1]["t"] + estimate_line_sec(raw_lines[-1], voices) * 1.08
    )
    check(
        "完全キュー型の末尾余韻は RAW_END_TAIL_SEC（1.5 秒）",
        abs(raw_tail - RAW_END_TAIL_SEC) < 0.1,
        True,
    )
    check(
        "完全キュー型は最後の台詞の終わりが枠の終わり 2 秒以内",
        1800.0
        - (raw_lines[-1]["t"] + estimate_line_sec(raw_lines[-1], voices) * 1.08)
        < 2.0,
        True,
    )
    check("行の順序は保つ", [line["text"] for line in laid] == [line["text"] for line in bursty], True)
    check("先頭の行は 10 秒以内", laid[0]["t"] <= 10.0, True)
    # 本編 + ショートの並びに分けても、境目に無音の山は残らない
    dense = []
    for segment in plan:
        low, _high = density_target(segment[1] - segment[0])
        for step in range(low):
            dense.append(
                {"t": segment[0] + 2.0 + step * 5.0, "speaker_id": "a", "text": "あ" * 24}
            )
    _laid6, _se6, worst6 = lay_out_timeline(dense, [], 3600.0, voices)
    check("本編 + ショートの境目にも山を残さない", worst6 <= LONG_GAP_WARN_SEC, True)
    # 行数が足りない枠は「上限いっぱいまで」しか詰められない（末尾に残る）
    sparse = [{"t": float(index * 100), "speaker_id": "a", "text": "あ" * 24} for index in range(30)]
    _laid, _se2, sparse_worst = lay_out_timeline(sparse, [], 3600.0, voices)
    check("行数不足なら間は上限まで", sparse_worst <= 3600.0 / 29 + 1.0, True)
    check("1 行だけなら先頭に置く", lay_out_timeline([{"t": 5.0, "text": "あ"}], [], 3600.0)[0][0]["t"], 10.0)
    check("発話長の推定（24 文字）", round(estimate_line_sec({"text": "あ" * 24}, voices), 2), round(24 / SPEECH_RATE_EST_CPS, 2))
    # 「……」だけの行は TTS せず無音を置く（記号を読ませない）。長さは記号の数で決まる。
    check("発話長の推定（「……」は無音 1.9 秒）", estimate_line_sec({"text": "……"}, voices), 1.9)
    check("発話長の推定（「……。」は無音 2.2 秒）", estimate_line_sec({"text": "……。"}, voices), 2.2)

    # 13b. 5.5 秒ペース: 620 行（下限）・短い行（15 文字）を 1 時間へ並べたときの平均の間
    #      （間は行数だけで決まる。lay_out_timeline は枠の予算を役割の重みで配り切る）
    dense_count = density_target(3600.0)[0]
    dense = [
        {"t": float(index * LINE_INTERVAL_MAX_SEC), "speaker_id": "a", "text": "あ" * 15}
        for index in range(dense_count)
    ]
    dense_laid, _se3, _worst3 = lay_out_timeline(dense, [], 3600.0, voices)
    speech = estimate_line_sec(dense[0], voices)
    dense_gaps = [
        dense_laid[index + 1]["t"] - (dense_laid[index]["t"] + speech)
        for index in range(len(dense_laid) - 1)
    ]
    check(
        "620 行の平均の間（3〜6 秒）",
        3.0 <= sum(dense_gaps) / len(dense_gaps) <= 6.0,
        True,
    )
    check("620 行なら最後まで喋る", dense_laid[-1]["t"] > 3500.0, True)

    # 13c. 間は役割で配る（ゆっくりめの平均は保ち、全部同じ秒数にしない）
    #      実測 2026-12 の 4 枠は中央値 3.1〜4.1 秒・標準偏差 0.05〜0.21 秒で、
    #      「量は適正だが機械的なリズム」だった（試聴レビュー）。
    reply = {"speaker_id": "b", "text": "うん。"}
    normal = {"speaker_id": "a", "text": "そうだね、今日は少し冷えるね。"}
    thinking = {"speaker_id": "b", "text": "えっと、それって先週の話だっけ。"}
    switch = {"speaker_id": "b", "text": "そういえばさ、この間買った本の話なんだけど。"}
    pause = {"speaker_id": "b", "text": "……"}
    check(
        "間: 相槌は短い",
        GAP_SEC_BACKCHANNEL[0] <= gap_target_for_pair(normal, reply) <= GAP_SEC_BACKCHANNEL[1],
        True,
    )
    check(
        "間: 普通の受け答え",
        GAP_SEC_NORMAL[0] <= gap_target_for_pair(reply, normal) <= GAP_SEC_NORMAL[1],
        True,
    )
    check(
        "間: 考え込みは長い",
        GAP_SEC_THINKING[0] <= gap_target_for_pair(normal, thinking) <= GAP_SEC_THINKING[1],
        True,
    )
    check(
        "間: 話題転換はやや長い",
        GAP_SEC_TOPIC_SWITCH[0]
        <= gap_target_for_pair(normal, switch)
        <= GAP_SEC_TOPIC_SWITCH[1],
        True,
    )
    check(
        "間: 同じ人の続きは詰める",
        abs(gap_target_for_pair(normal, normal) - GAP_SEC_SAME_SPEAKER) <= GAP_JITTER_SEC + 1e-6,
        True,
    )
    check(
        "間: 電話（相手が話している）は長い",
        GAP_SEC_PHONE[0]
        <= gap_target_for_pair(normal, {**normal, "speaker_id": "b"}, 0, True)
        <= GAP_SEC_PHONE[1],
        True,
    )
    check(
        "間: 「……」の前は詰める",
        GAP_SEC_PAUSE_EDGE[0] <= gap_target_for_pair(normal, pause) <= GAP_SEC_PAUSE_EDGE[1],
        True,
    )
    check(
        "間: 「……」の後も詰める",
        GAP_SEC_PAUSE_EDGE[0] <= gap_target_for_pair(pause, normal) <= GAP_SEC_PAUSE_EDGE[1],
        True,
    )
    # 同じ台本なら同じ間（再実行で揺れると差分が追えない）
    check("間: 決定的（同じ入力なら同じ秒数）", gap_target_for_pair(normal, thinking), gap_target_for_pair(normal, thinking))
    check("間: 目標と下限・上限を返す", len(gap_plan_for_pair(normal, thinking)), 3)
    check("間: 考え込みは普通より長い", gap_plan_for_pair(normal, thinking)[0] > gap_plan_for_pair(reply, normal)[0], True)
    voices_mixed = {"a": {"speedScale": 1.0}, "b": {"speedScale": 1.0}}
    # 2026-12-13 の smoke-34: 検査（`switch_pause_findings()`）は README の
    # 「切り替えの前は `t` を 6〜10 秒あける」を見るのに、並べ直しの目標は
    # 3.5〜5.5 秒で、生成側が自分の検査を通れなかった（t=248 が 5.9 秒）。
    # 目標の下限は検査の下限以上にする（片方だけ直すと取り残される）。
    check(
        "間: 話題転換の下限は検査の 6 秒以上",
        GAP_SEC_TOPIC_SWITCH[0] >= SWITCH_PAUSE_MIN_GAP_SEC,
        True,
    )
    kanji_switch = {
        "speaker_id": "b",
        "text": "そう言えば、街の景色も少し変わったね。",
    }
    check(
        "間: 「そう言えば」（漢字）も話題転換",
        gap_target_for_pair(normal, kanji_switch) >= SWITCH_PAUSE_MIN_GAP_SEC,
        True,
    )
    # 2026-12-15 (v15): 話題の切り替えは行頭「……」（例：「……それでね、」）でもよい。
    pause_lead_switch = {
        "speaker_id": "b",
        "text": "……それでね、大掃除の話なんだけど。",
    }
    check(
        "間: 行頭「……」の切り替えも話題転換として間をとる",
        gap_target_for_pair(normal, pause_lead_switch) >= SWITCH_PAUSE_MIN_GAP_SEC,
        True,
    )
    # 行数が多く予算が詰まった枠でも、話題の切り替えの間だけは 6 秒を割らない
    # （`_beat_topic_switch_gaps()` が他の間から借りる）。
    switch_dense = [
        {
            "speaker_id": "a" if index % 2 else "b",
            "text": "そうだね、今日は少し冷えるから気をつけてね。",
        }
        for index in range(120)
    ]
    switch_dense[60] = {"speaker_id": "a", "text": "そういえば、大掃除の話なんだけど。"}
    switch_laid, _se_switch, _worst_switch = lay_out_timeline(
        switch_dense, [], 900.0, voices_mixed
    )
    switch_gap = switch_laid[60]["t"] - (
        switch_laid[59]["t"] + estimate_line_sec(switch_laid[59], voices_mixed)
    )
    check(
        "間: 予算が詰まった枠でも話題転換は 6 秒以上",
        switch_gap >= SWITCH_PAUSE_MIN_GAP_SEC - 1e-6,
        True,
    )

    # 1 時間に役割を混ぜて並べたとき、平均は保ったままばらつく
    texts = [
        "うん。",
        "そうだね、今日は少し冷えるから気をつけてね。",
        "えっと、それって先週の話だったような気がするんだけど。",
        "そういえばさ、この間買った本の話なんだけど、まだ読めてない。",
    ]
    mixed = [
        {
            "t": float(index * LINE_INTERVAL_MAX_SEC),
            "speaker_id": "a" if index % 2 == 0 else "b",
            "text": texts[index % 4],
        }
        for index in range(density_target(3600.0)[0])
    ]
    laid_mixed, _se4, _worst4 = lay_out_timeline(mixed, [], 3600.0, voices_mixed)
    stats = gap_stats(laid_mixed, 3600.0, voices_mixed)
    check("間: 行数ぶんの間を数える", int(stats["count"]), len(mixed) - 1)
    check("間: 詰まりすぎない（平均 2〜6 秒）", 2.0 <= stats["mean"] <= 6.0, True)
    check("間: 同じ秒数に潰れない（stdev）", stats["stdev"] >= GAP_STDEV_WARN_SEC, True)
    check("間: 速い返しと長い間が混ざる", stats["p10"] < stats["median"] < stats["p90"], True)
    # lay_out_timeline は発話長を 8% 長めに見て間を配るため、実測の間は上限より少し広い。
    check(
        f"間: 間が空きすぎない（p90 <= {GAP_SEC_MAX + 1:.0f} 秒）",
        stats["p90"] <= GAP_SEC_MAX + 1.0,
        True,
    )
    check("間: 最後まで喋る", laid_mixed[-1]["t"] > 3500.0, True)
    mixed_gaps = [
        laid_mixed[index + 1]["t"]
        - (laid_mixed[index]["t"] + estimate_line_sec(laid_mixed[index], voices_mixed))
        for index in range(len(laid_mixed) - 1)
    ]
    check("間: 重ならない（下限以上）", min(mixed_gaps) >= RETIME_MIN_GAP_SEC - 1e-6, True)
    # 全部同じ秒数なら「一定すぎる」と判定できる（検出器が効いているか）
    uniform = [
        {"t": float(index * 6.0), "speaker_id": "a", "text": "あ" * 15} for index in range(60)
    ]
    uniform_stats = gap_stats(uniform, 3600.0, voices_mixed)
    check("間: 一定なら stdev が小さい", uniform_stats["stdev"] < GAP_STDEV_WARN_SEC, True)
    check("間: 判定に要る行数", int(uniform_stats["count"]) + 1, len(uniform))
    check("間: 少なすぎる行は判定しない", GAP_SAMPLES_MIN > 1, True)

    # 14. 効果音も行と一緒に置き直す（鳴った直後に反応できる位置へ）
    #     lay_out_timeline は lines[].t を全部書き換えるので、se[].t を残すと
    #     台詞と無関係な位置で鳴る（「効果音が唐突」の一因）。
    lines = [
        {"t": 0.0, "speaker_id": "a", "text": "あ" * 20},
        {"t": 6.0, "speaker_id": "a", "text": "い" * 20},
        {"t": 12.0, "speaker_id": "a", "text": "う" * 20},
    ]
    se = [
        {"t": 0.2, "sound": "cup_put"},
        {"t": 7.0, "sound": "page_turn"},
        {"t": 9.9, "sound": "door_open"},
    ]
    laid_lines, laid_se, _worst = lay_out_timeline(lines, se, 60.0, {"a": {"speedScale": 1.0}})
    check(
        "効果音の順序は保つ",
        [item["sound"] for item in laid_se],
        ["cup_put", "page_turn", "door_open"],
    )
    check("効果音は枠内", all(0.0 <= item["t"] <= 60.0 for item in laid_se), True)
    check(
        "効果音は担当の行の手前へ",
        [item["t"] < line["t"] for item, line in zip(laid_se, [laid_lines[1], laid_lines[2], laid_lines[2]])],
        [True, True, True],
    )
    check("効果音は重ならない", len({item["t"] for item in laid_se}), 3)
    check(
        "効果音の間隔を空ける",
        all(
            laid_se[i + 1]["t"] - laid_se[i]["t"] >= RETIME_SE_MIN_GAP_SEC - 0.01
            for i in range(len(laid_se) - 1)
        ),
        True,
    )
    check("se の入力は変更しない", [item["t"] for item in se], [0.2, 7.0, 9.9])
    check("se が空なら空で返す", lay_out_timeline(lines, [], 60.0, {"a": {"speedScale": 1.0}})[1], [])

    # 15. プロンプトの構成ルール（試聴レビュー: 逆算構成・関係・呼吸・効果音）
    design = plan_hint(3600.0, False)
    check(
        "4行メモ（関係・きっかけ・山場・退場）",
        all(word in design for word in ("関係", "きっかけ", "山場", "退場")),
        True,
    )
    check("時間配分に退場を明示", "分 退場（新しい話題を出さない）" in design, True)
    check(
        "別れの挨拶をしたら退場して終える（挨拶ループを禁じる）",
        "その組はその場で退場して終える" in design and "挨拶のあとに同じ組で会話を再開しない" in design,
        True,
    )
    check(
        "「変える様子」が出たら組を変える",
        all(word in design for word in ("変える様子", "その組の会話はそこで終わり", "次は別の組")),
        True,
    )
    check(
        "話題の入り方を固定しない（「そういえば」に上限）",
        "「そういえば」で入るのは 1 範囲に 1 回まで" in design,
        True,
    )
    relation = relationship_hint(2, False)
    check("関係の温度差", "温度差" in relation, True)
    check(
        "話し方（敬語／タメ口）を関係で固定する",
        "同じ相手には同じ調子を使い続ける" in relation and "敬語／タメ口" in relation,
        True,
    )
    check(
        "3 人以上は誰が誰に敬語かも決める",
        "誰が誰に敬語かも決める" in relationship_hint(3, False),
        True,
    )
    check("cast に居ない人物の台詞を禁じる", "speaker_id を持てない" in relation, True)
    check("相槌の種類を列挙", "聞き返し" in rhythm_hint(), True)
    check("効果音は反応させる", "直後の 1〜2 行で誰かが反応" in sfx_hint(False), True)
    check(
        "電話枠も店内（屋内SE を使ってよい）",
        all(key in sfx_hint(True) for key in INDOOR_SFX) and "席に座ったまま" in sfx_hint(True),
        True,
    )
    check("電話枠に足音を出さない", "足音（footsteps）は使わない" in sfx_hint(True), True)
    # 深夜は 1 時間 10〜15 個（30 分 5〜8 個）を名指しする。normal の文言は変えない。
    quiet_sfx = sfx_hint(False, 1800.0, "quiet")
    normal_sfx = sfx_hint(False, 1800.0)
    check("深夜の効果音は 1 時間 10〜15 個", "1 時間に 10〜15 個" in quiet_sfx, True)
    check("深夜の効果音は 30 分 5〜8 個", "30 分で 5〜8 個" in quiet_sfx, True)
    check(
        "通常の効果音に深夜の密度を書かない",
        "1 時間に 10〜15 個" in normal_sfx,
        False,
    )
    check(
        "直近の枠をプロンプトに載せる",
        "2026-12-06T21:00: 夜の店内" in rotation_hint([{"slot": "2026-12-06T21:00", "sceneNote": "夜の店内"}]),
        True,
    )
    check(
        "直近が空でも話題のルールは出す",
        "使い回しが目立つ話題" in rotation_hint([]),
        True,
    )
    # 1人枠＝原則は電話（相手が cast に居ない）。「常連」等があれば店内扱い。
    single = [{"id": "young_man", "name": "若い男性", "roleHint": "一人電話向き"}]
    check("1人枠は電話", is_phone_slot({"cast": single, "config": {}}), True)
    check(
        "1人枠（常連）は店内",
        is_phone_slot({"cast": single, "config": {"theme": "常連がマスターに話しかける"}}),
        False,
    )
    check(
        "2人枠は電話ではない",
        is_phone_slot({"cast": single + [{"id": "plain_woman", "name": "女性"}], "config": {}}),
        False,
    )

    # 16. 括弧書きの演出・読みを落とす（TTS がそのまま読むのを防ぐ）
    cleaned = clean_dialogue_lines(
        [
            {"t": 0.0, "text": "積読（つんどく）ってやつですね。"},
            {"t": 5.0, "text": "（笑）"},
            {"t": 10.0, "text": "（ドアが開く）"},
            {"t": 15.0, "text": "……"},
            {"t": 20.0, "text": "……"},
        ],
        3600.0,
    )
    check("括弧書きの読みを落とす", cleaned[0]["text"], "積読ってやつですね。")
    # 「……」の連続は話題の切り替えで 2〜3 行使うため、1 行にまとめず 3 行まで残す
    # （`MAX_CONSECUTIVE_PAUSES`）。4 行以上は落とす。
    check("括弧だけの行は落とす", len(cleaned), 1)
    # 「……」だけの行は v5（2026-12-12）で廃止。間は `t` の間隔と効果音で作るので、
    # モデルが混ぜてきても機械側で落とす（`clean_dialogue_lines()`）。
    check("「……」だけの行は落とす", [item["text"] for item in cleaned[1:]], [])
    check(
        "「……」だけの行が続いても残さない",
        len(
            clean_dialogue_lines(
                [{"t": float(index * 5), "text": "……"} for index in range(6)], 3600.0
            )
        ),
        0,
    )

    # 17. 動作に合わない効果音を直す（差し替え／無音）
    fixed_se, fixed_count, silent_count = repair_sfx_fit(
        [{"t": 10.0, "text": "スマホを操作してる。"}],
        [{"t": 10.0, "sound": "typing", "label": "スマートフォンを操作する音"}],
        3600.0,
    )
    check("スマホ操作は phone_tap", fixed_se[0]["sound"], "phone_tap")
    check("差し替え件数", (fixed_count, silent_count), (1, 0))
    # 手書きは専用の音（pen_write）へ差し替える（typing のままにしない）
    pen_se, pen_fixed, pen_dropped = repair_sfx_fit(
        [{"t": 10.0, "text": "ノートに書き込んでいます。"}],
        [{"t": 10.0, "sound": "typing", "label": "ノートに書き込む音"}],
        3600.0,
    )
    check("手書きの typing は pen_write へ", (pen_se[0]["sound"], pen_fixed, pen_dropped), ("pen_write", 1, 0))
    check("手書きの差し替えで label も揃う", pen_se[0].get("label"), "ペンで書く音")
    # 合っている音はそのまま
    kept_se, kept_fixed, kept_dropped = repair_sfx_fit(
        [{"t": 10.0, "text": "キーボードを叩いています。"}],
        [{"t": 10.0, "sound": "typing", "label": "キーボードを叩く音"}],
        3600.0,
    )
    check("合っている音は残す", (kept_se[0]["sound"], kept_fixed, kept_dropped), ("typing", 0, 0))

    # 18. 枠の途中の退店（別れの挨拶つき）を落とし、外の描写も消す
    exit_lines = [
        {"t": 100.0, "speaker_id": "a", "text": "今日は楽しかったね。"},
        {"t": 105.0, "speaker_id": "b", "text": "じゃあ、お会計にしましょうか。"},
        {"t": 110.0, "speaker_id": "a", "text": "外の風、気持ちいいね。"},
        {"t": 120.0, "speaker_id": "b", "text": "それで、さっきの本の話だけど。"},
    ]
    exit_se = [
        {"t": 107.0, "sound": "chair_pull"},
        {"t": 108.0, "sound": "door_open"},
        {"t": 109.0, "sound": "door_close"},
    ]
    kept_lines, kept_se, _removed = repair_exit_flow(exit_lines, exit_se, 600.0)
    check("途中の退店ドア音を落とす", [item["sound"] for item in kept_se], [])
    check("退店後の外の描写を落とす", all("外の風" not in line["text"] for line in kept_lines), True)
    check("別れの挨拶も落とす", all("お会計" not in line["text"] for line in kept_lines), True)
    check("次の話題は残す", any("さっきの本" in line["text"] for line in kept_lines), True)

    # 19. 終盤の退店のあとにセリフを残さない
    end_lines, _end_se, _end_removed = repair_exit_flow(
        [{"t": 570.0, "text": "また来ます。"}, {"t": 590.0, "text": "余韻。"}],
        [{"t": 580.0, "sound": "door_close"}],
        600.0,
    )
    check("退店後のセリフを落とす", [line["text"] for line in end_lines], ["また来ます。"])

    # 19b. 「帰ろう」と言ったのに退店せず会話が続く → 予告（と返事）を落とす
    linger_lines = [{"t": float(30 * index), "text": "コーヒーの話をしよう。"} for index in range(1, 11)]
    linger_lines += [
        {"t": 330.0, "text": "そろそろ帰ろうか。"},
        {"t": 340.0, "text": "お会計にしよう。"},
        {"t": 350.0, "text": "まだ話してたいね。"},
    ]
    linger_lines += [{"t": float(380 + 30 * index), "text": "それでね。"} for index in range(8)]
    kept_linger, linger_dropped = repair_exit_linger(linger_lines, [], 900.0)
    check("帰らない帰るの予告を落とす", linger_dropped, 2)
    check(
        "退店の話だけを落とす",
        [line["text"] for line in kept_linger if "まだ話してたいね" in line["text"]],
        ["まだ話してたいね。"],
    )
    # すぐ退店する（ドアの音が来る）なら予告は残す
    kept_ok, dropped_ok = repair_exit_linger(
        linger_lines, [{"t": 345.0, "sound": "door_open"}], 900.0
    )
    check("退店するなら予告を残す", (dropped_ok, len(kept_ok)), (0, len(linger_lines)))

    # 19c. 枠の終わりで同じ別れの挨拶を言い直している行を落とす
    loop_tail = [
        {"t": 3300.0, "text": "今日は楽しかったね。"},
        {"t": 3460.0, "text": "お疲れ様でした。"},
        {"t": 3475.0, "text": "お疲れ様でした。"},
        {"t": 3490.0, "text": "お疲れ様でした。"},
        {"t": 3505.0, "text": "また来ます。"},
    ]
    trimmed_tail, trimmed_tail_n = trim_farewell_loop(loop_tail, 3600.0)
    check("締めの挨拶の言い直しを落とす", trimmed_tail_n, 1)
    check(
        "別の挨拶と話題は残す",
        [line["text"] for line in trimmed_tail],
        ["今日は楽しかったね。", "お疲れ様でした。", "お疲れ様でした。", "また来ます。"],
    )
    # 3 人が 1 回ずつ言う形は残す
    check(
        "3 人ぶんの挨拶は残す",
        trim_farewell_loop(
            [
                {"t": 3460.0, "text": "お疲れ様でした。"},
                {"t": 3475.0, "text": "おやすみなさい。"},
                {"t": 3490.0, "text": "またね。"},
            ],
            3600.0,
        )[1],
        0,
    )

    # 19d. 締めが入店のベル（door_bell）だけで終わるとき、閉まる音を足す
    door_tail = [
        {"t": 1700.0, "text": "今日は楽しかったね。"},
        {"t": 1760.0, "text": "さようなら。"},
    ]
    fixed_se, door_added = ensure_exit_door_close(
        door_tail, [{"t": 1750.0, "sound": "door_bell"}], 1800.0
    )
    check("締めのベルに閉まる音を足す", door_added, 1)
    check(
        "足した閉まる音は最後の台詞のあと",
        [item["sound"] for item in fixed_se],
        ["door_bell", "door_close"],
    )
    check(
        "足した閉まる音は台詞を言い終わってから",
        fixed_se[-1]["t"] > 1760.0 + estimate_line_sec(door_tail[-1]),
        True,
    )
    # すでに閉まる音がある枠は触らない
    kept_se2, door_added2 = ensure_exit_door_close(
        door_tail,
        [{"t": 1762.0, "sound": "door_open"}, {"t": 1765.0, "sound": "door_close"}],
        1800.0,
    )
    check(
        "閉まる音があれば足さない",
        (door_added2, [item["sound"] for item in kept_se2]),
        (0, ["door_open", "door_close"]),
    )
    # 締めに別れの挨拶が無くても、終盤に台詞があれば閉まる音は足す
    # （2026-12-13 の 5 枠は挨拶もドアも無いまま、環境音だけで終わっていた）
    no_close_se, no_close_added = ensure_exit_door_close(
        [{"t": 1700.0, "text": "今日は楽しかったね。"}],
        [{"t": 1765.0, "sound": "door_bell"}],
        1800.0,
    )
    check(
        "別れの挨拶が無くても閉まる音を足す",
        (no_close_added, sorted(item["sound"] for item in no_close_se)),
        (1, ["door_bell", "door_close"]),
    )
    # ドアの音も無い枠は、閉まる音だけを足す
    bare_se, bare_added = ensure_exit_door_close(
        [{"t": 1727.0, "text": "じゃあ、またね。"}], [], 1800.0
    )
    check(
        "ドアも挨拶も無い枠に閉まる音を足す",
        (bare_added, [item["sound"] for item in bare_se]),
        (1, ["door_close"]),
    )
    # 終盤に台詞が無い枠（早めに会話が終わって余韻を残す）は触らない
    check(
        "終盤に台詞が無い枠は足さない",
        ensure_exit_door_close(
            [{"t": 1200.0, "text": "今日は楽しかったね。"}],
            [{"t": 1210.0, "sound": "door_bell"}],
            1800.0,
        )[1],
        0,
    )
    # 入店のベルが締めに鳴っていても、閉まる音は足す（ベルの位置を避けて後ろへ）
    bell_se, bell_added = ensure_exit_door_close(
        door_tail, [{"t": 1763.0, "sound": "door_bell"}], 1800.0
    )
    check(
        "締めのベルのあとにも閉まる音を足す",
        (bell_added, [item["sound"] for item in bell_se]),
        (1, ["door_bell", "door_close"]),
    )
    check("足した音はベルの位置を避ける", bell_se[-1]["t"] > 1763.0 + 1.5, True)

    # 20. 「カップを置いた」の直後に鳴っていた音を、台詞の直前へ寄せる
    cue_se, cue_count = align_sfx_cues(
        [{"t": 50.0, "text": "あ、カップを置いたね。"}],
        [{"t": 55.0, "sound": "cup_put", "label": "カップを置く音"}],
        600.0,
    )
    check("効果音の位置を台詞の直前へ", round(cue_se[0]["t"], 1), 49.4)
    check("位置を直した件数", cue_count, 1)

    # 21. present の継承（人数が変わった行だけ指定しても全行へ配る）
    present_lines = apply_present_timeline(
        [
            {"t": 0.0, "present": ["a", "b"]},
            {"t": 10.0},
            {"t": 20.0, "present": ["b"]},
        ],
        ["a", "b", "c"],
    )
    check("present を継承", [line["present"] for line in present_lines], [["a", "b"], ["a", "b"], ["b"]])

    # 22. 隙間を埋める環境音（role: ambience）
    #     20 秒未満はそのまま、20〜120 秒は 15〜20 秒ごとに 1 つ、
    #     2 分以上は「ショートエピソードを入れる候補」として数える。
    dense_lines = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 6.0, "text": "こんにちは。", "speaker_id": "b"},
        {"t": 80.0, "text": "お待たせしました。", "speaker_id": "a"},
    ]
    filled, added_count, short_gaps = fill_ambience_gaps(dense_lines, [], 95.0)
    ambience = [item for item in filled if is_ambience_se(item)]
    check("隙間埋めの件数", added_count, len(ambience))
    check("隙間埋めは 1 つ以上", added_count > 0, True)
    check("隙間埋めの間隔は 10〜20 秒", all(
        10.0 <= later["t"] - earlier["t"] <= 20.0 for earlier, later in zip(ambience, ambience[1:])
    ), True)
    check("隙間埋めは行と重ならない", all(
        abs(item["t"] - line["t"]) >= 1.5 for item in ambience for line in dense_lines
    ), True)
    check("隙間埋めは状態を変えない音だけ", all(item["sound"] in AMBIENCE_SFX for item in ambience), True)
    check("隙間埋めに label が付く", all(item.get("label") for item in ambience), True)
    check("2 分未満の隙間はショート候補にしない", short_gaps, 0)

    # 20 秒未満の無言（呼吸）には何も置かない
    tight_lines = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 12.0, "text": "こんにちは。", "speaker_id": "b"},
    ]
    _tight, tight_added, _tight_short = fill_ambience_gaps(tight_lines, [], 20.0)
    check("20 秒未満の無言はそのまま", tight_added, 0)

    # 2 分以上あく箇所は「ショートエピソードの差し込み対象」として数える
    sparse_lines = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 200.0, "text": "お待たせしました。", "speaker_id": "a"},
    ]
    _sparse, sparse_added, sparse_short = fill_ambience_gaps(sparse_lines, [], 240.0)
    check("2 分以上の隙間を数える", sparse_short, 1)
    check(
        "1 つの隙間に置く上限を守る",
        len([item for item in _sparse if is_ambience_se(item) and item["t"] < 195.0]),
        AMBIENCE_GAP_MAX_PER_GAP,
    )
    check("2 分以上の隙間にも環境音は置く", sparse_added >= AMBIENCE_GAP_MAX_PER_GAP, True)

    # 深夜は 30 秒未満の無言をそのままにし、1 枠 4 個まで・24 秒間隔にする
    quiet_sparse, quiet_ambience_added, _quiet_short = fill_ambience_gaps(
        sparse_lines, [], 240.0, profile="quiet"
    )
    quiet_ambience = [item for item in quiet_sparse if is_ambience_se(item)]
    check("深夜の環境音は 1 枠 4 個まで", quiet_ambience_added, 4)
    check(
        "深夜の環境音は 24 秒以上あける",
        all(
            later["t"] - earlier["t"] >= 24.0
            for earlier, later in zip(quiet_ambience, quiet_ambience[1:])
        ),
        True,
    )
    _quiet_tight, quiet_tight_added, _ = fill_ambience_gaps(
        [
            {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
            {"t": 25.0, "text": "こんにちは。", "speaker_id": "b"},
        ],
        [],
        40.0,
        profile="quiet",
    )
    check("深夜は 30 秒未満の無言をそのままにする", quiet_tight_added, 0)

    # 電話（屋外）の枠には店内の気配を置かない
    _phone, phone_added, _phone_short = fill_ambience_gaps(dense_lines, [], 95.0, phone=True)
    check("電話枠は隙間を埋めない", phone_added, 0)

    # 作り直しても二重に増えない（--from-meta の再実行）
    twice, _added, _short = fill_ambience_gaps(dense_lines, filled, 95.0)
    check(
        "隙間埋めは増殖しない",
        len([item for item in twice if is_ambience_se(item)]),
        len(ambience),
    )

    # 既存の効果音と重ねない（同じ秒に鳴ると「音が固まった」と聞こえる）
    clash_se = [{"t": 60.0, "sound": "cup_put", "label": "カップを置く音"}]
    clash, _clash_added, _clash_short = fill_ambience_gaps(dense_lines, clash_se, 95.0)
    check("既存の効果音と重ならない", all(
        abs(item["t"] - 60.0) >= 3.0 for item in clash if is_ambience_se(item)
    ), True)

    # 枠末の退店ドア（door_close）より後ろには気配を置かない
    # （閉めたドアのあとに食器の音が続くと「出ていったのに誰かいる」ように聞こえる）
    tail_lines = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 6.0, "text": "こんにちは。", "speaker_id": "b"},
        {"t": 80.0, "text": "さようなら。", "speaker_id": "b"},
    ]
    plain_tail, _plain_added, _plain_short = fill_ambience_gaps(tail_lines, [], 130.0)
    check(
        "退店ドアが無ければ末尾にも気配を置く",
        any(item["t"] > 84.0 for item in plain_tail if is_ambience_se(item)),
        True,
    )
    door_tail_se = [{"t": 86.0, "sound": "door_close", "label": "ドアの閉まる音"}]
    with_door, _door_added, _door_short = fill_ambience_gaps(tail_lines, door_tail_se, 130.0)
    check(
        "退店ドアのあとに気配を置かない",
        [item["t"] for item in with_door if is_ambience_se(item) and item["t"] >= 86.0],
        [],
    )

    # 22b. 効果音の総数上限（2026-12-13T09:30 は 56 個で、ほぼ BGM のように鳴っていた）
    check("sfx 上限は 30 分 20 個", sfx_count_cap(1800.0), 20)
    check("sfx 上限は 60 分 36 個", sfx_count_cap(3600.0), 36)
    check("sfx 上限は 20 分 14 個", sfx_count_cap(1200.0), 14)
    check("sfx 上限は短い枠でも最低 8 個", sfx_count_cap(300.0), 8)
    # 深夜は 1 時間 10〜15 個に合わせて上限を下げる（20 分 5・30 分 7・60 分 15）
    check("深夜の sfx 上限は 30 分 7 個", sfx_count_cap(1800.0, "quiet"), 7)
    check("深夜の sfx 上限は 20 分 5 個", sfx_count_cap(1200.0, "quiet"), 5)
    check("深夜の sfx 上限は 60 分 15 個", sfx_count_cap(3600.0, "quiet"), 15)
    check("深夜の sfx 上限は短い枠でも最低 4 個", sfx_count_cap(300.0, "quiet"), 4)
    check("sfx 上限のプロファイル名は正規化する", sfx_count_cap(1800.0, " QUIET "), 7)
    cap_lines = [
        {"t": float(index * 100), "text": "あ。", "speaker_id": "a"} for index in range(20)
    ]
    near_se = [
        {"t": float(index * 100) + 2.0, "sound": "cup_put", "label": "カップを置く音"}
        for index in range(20)
    ]
    far_ambience = [
        {
            "t": float(index * 100) + 50.0,
            "sound": "page_turn",
            "label": "ページをめくる音",
            "role": "ambience",
        }
        for index in range(10)
    ]
    capped, capped_dropped = cap_sfx_count(cap_lines, near_se + far_ambience, 1800.0)
    check("sfx 上限を超えたら落とす", capped_dropped, 10)
    check("sfx 上限に収まる", len(capped), 20)
    check("sfx は気配から先に落とす", [item["sound"] for item in capped], ["cup_put"] * 20)
    quiet_capped, quiet_dropped = cap_sfx_count(
        cap_lines, near_se + far_ambience, 1800.0, profile="quiet"
    )
    check("深夜は sfx を上限まで絞る", (len(quiet_capped), quiet_dropped > 0), (7, True))

    far_plain = [
        {"t": float(index * 100) + 50.0, "sound": "typing", "label": "キーボードを叩く音"}
        for index in range(10)
    ]
    capped_far, dropped_far = cap_sfx_count(cap_lines, near_se + far_plain, 1800.0)
    check(
        "sfx は台詞から離れた音を先に落とす",
        (dropped_far, sorted({item["sound"] for item in capped_far})),
        (10, ["cup_put"]),
    )

    door_guard = [{"t": 1750.0, "sound": "door_close", "label": "ドアの閉まる音"}] + near_se
    capped_door, dropped_door = cap_sfx_count(cap_lines, door_guard, 1800.0)
    check(
        "sfx はドアを落とさない",
        (dropped_door, any(item["sound"] == "door_close" for item in capped_door)),
        (1, True),
    )

    # 22c. 別れの挨拶もドアも無い枠は、閉まる音を足してから気配を足しても枠末に残らない
    no_exit = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 6.0, "text": "こんにちは。", "speaker_id": "b"},
        {"t": 1727.0, "text": "じゃあ、またね。", "speaker_id": "b"},
    ]
    closed, closed_added = ensure_exit_door_close(no_exit, [], 1800.0)
    tail_filled, _tail_added, _tail_short = fill_ambience_gaps(no_exit, closed, 1800.0)
    check(
        "足したドアのあとに枠末の気配を置かない",
        [
            item["t"]
            for item in tail_filled
            if is_ambience_se(item) and item["t"] > closed[-1]["t"]
        ],
        [],
    )

    # 23. 2 分以上あいた無言をショートエピソードで埋める（gemini は差し替える）
    #     生成し終わった台本を測って、空いている所にだけ「入店→会話→退店」を足す。
    sparse = [
        {"t": 0.0, "text": "いらっしゃいませ。", "speaker_id": "a"},
        {"t": 30.0, "text": "お待たせしました。", "speaker_id": "a"},
        {"t": 330.0, "text": "ありがとうございます。", "speaker_id": "a"},
    ]
    gaps = spoken_gaps(sparse, 600.0)
    first_len = round(estimate_line_sec(sparse[0]), 2)
    check(
        "隙間を秒で出す",
        [(gap["start"], gap["end"]) for gap in gaps],
        [(first_len, 30.0), (round(30.0 + estimate_line_sec(sparse[1]), 2), 330.0)],
    )
    check("2 分未満の隙間も返す（長さで選ぶ）", gaps[1]["gap"] >= SHORT_EPISODE_GAP_SEC, True)
    check("最初の行より前の無言も返す", gaps[0]["start"], first_len)

    # 小話の行は窓へ均等に置く（モデルの t は使わない）
    rows = [{"t": 0.0, "speaker_id": "b", "text": "あの、すみません。"}] * 10
    placed = spread_short_lines(rows, 400.0, 560.0)
    check("小話の行数", len(placed), 10)
    check("小話は窓の中", [placed[0]["t"] >= 400.0, placed[-1]["t"] <= 555.0], [True, True])
    check(
        "小話の行間は上限以内",
        all(
            placed[i + 1]["t"] - placed[i]["t"] <= SHORT_FILL_GAP_MAX_SEC + 6.5
            for i in range(len(placed) - 1)
        ),
        True,
    )
    check(
        "小話の行は前へ戻らない",
        all(placed[i + 1]["t"] > placed[i]["t"] for i in range(len(placed) - 1)),
        True,
    )

    # 入店・退店の効果音（場面転換専用の door_bell / exit_sequence は使わない）
    scene_se = short_scene_se(400.0, 560.0)
    check(
        "入退店の音",
        [item["sound"] for item in scene_se],
        ["door_open", "chair_pull", "chair_pull", "footsteps", "door_close"],
    )
    check(
        "小話に場面転換専用の音は使わない",
        any(item["sound"] in ("door_bell", "exit_sequence") for item in scene_se),
        False,
    )
    check(
        "小話の音に short_scene の目印が付く",
        all(item.get("role") == "short_scene" for item in scene_se),
        True,
    )
    check(
        "入退店の音は窓の中",
        all(400.0 < item["t"] < 560.0 for item in scene_se),
        True,
    )
    check(
        "退店の音は末尾に固める",
        min(item["t"] for item in scene_se[2:]) >= 560.0 - 5.0,
        True,
    )

    # 応答の検算（cast に無い話者・入退店の音は落とす／行数が足りなければ見送る）
    good_rows = [
        {"t": index * 10.0, "speaker_id": "c" if index % 2 else "d", "text": f"{index} 行目です。"}
        for index in range(12)
    ]
    parsed = parse_short_scene(
        {
            "lines": good_rows + [{"t": 5.0, "speaker_id": "zzz", "text": "知らない人"}],
            "se": [
                {"t": 1.0, "sound": "door_bell"},
                {"t": 3.0, "sound": "ice_glass", "label": "グラスの氷"},
                {"t": 4.0, "sound": "unknown_sound"},
            ],
        },
        ["c", "d"],
        {"cup_put", "ice_glass"},
    )
    check("小話の行数（cast 外は落とす）", len(parsed[0]) if parsed else 0, 12)
    check(
        "小話の se（入退店と未定義は落とす）",
        [item["sound"] for item in parsed[1]],
        ["ice_glass"],
    )
    check(
        "契約に無い効果音は落とす",
        parse_short_scene(
            {"lines": good_rows, "se": [{"t": 1.0, "sound": "unknown_sound"}]},
            ["c", "d"],
            {"cup_put"},
        )[1],
        [],
    )
    check(
        "行数不足は見送る",
        parse_short_scene({"lines": good_rows[:5]}, ["c", "d"]),
        None,
    )
    # 1 人だけが喋る小話は捨てる（掛け合いになっていない。実測 2026-12-14 の 07:00 は
    # 1 人が 92 行続き、独白のまま配信された）。
    check(
        "1 人の独白の小話は見送る",
        parse_short_scene(
            {
                "lines": [
                    {"t": index * 10.0, "speaker_id": "c", "text": f"{index} 行目です。"}
                    for index in range(12)
                ]
            },
            ["c", "d"],
        ),
        None,
    )
    check(
        "同じ話者が続く小話も見送る",
        parse_short_scene(
            {
                "lines": [
                    {
                        "t": index * 10.0,
                        "speaker_id": "c" if index < 10 else "d",
                        "text": f"{index} 行目です。",
                    }
                    for index in range(12)
                ]
            },
            ["c", "d"],
        ),
        None,
    )

    # 話者は前後の会話の人物を避ける
    check(
        "小話の話者は前後を避ける",
        pick_short_speakers(
            [
                {"t": 400.0, "speaker_id": "a"},
                {"t": 420.0, "speaker_id": "b"},
                {"t": 560.0, "speaker_id": "a"},
            ],
            ["a", "b", "c", "d"],
            400.0,
            560.0,
        ),
        ["c", "d"],
    )
    check(
        "全員が前後に居ても 2 人返す",
        pick_short_speakers(
            [{"t": 400.0, "speaker_id": "a"}, {"t": 420.0, "speaker_id": "b"}],
            ["a", "b"],
            400.0,
            560.0,
        ),
        ["a", "b"],
    )

    # 実際に差し込む（Gemini は偽の応答に差し替える）
    test_config = {
        "slot": "2026-12-07T09:00",
        "durationSec": 600.0,
        "config": {"basePrompt": "あなたはカフェの会話を書く。{slot_time} / {time_of_day}"},
        "metaContract": {
            "soundKeys": [
                "cup_put",
                "page_turn",
                "pour_water",
                "door_open",
                "door_close",
                "door_bell",
                "chair_pull",
                "footsteps",
            ]
        },
        "cast": [
            {"id": "a", "gender": "male", "voicevox": {"speedScale": 1.0}},
            {"id": "b", "gender": "female", "voicevox": {"speedScale": 1.0}},
        ],
    }
    thin_meta = {
        "sceneNote": "朝のカフェ",
        "durationSec": 600.0,
        "cast": ["a", "b"],
        "attributes": {"a": "常連の男性", "b": "店員"},
        "lines": [dict(line, present=["a"]) for line in sparse],
        "se": [{"t": 160.0, "sound": "cup_put", "label": "カップを置く音"}],
    }
    fake_lines = [
        {"t": index * 12.0, "speaker_id": "b" if index % 2 else "a", "text": f"短い話の {index} 行目。"}
        for index in range(SHORT_FILL_MIN_LINES + 4)
    ]
    original_call = generate.call_gemini_any
    generate.call_gemini_any = lambda *a, **k: ({"lines": fake_lines, "se": []}, "fake")
    try:
        filled_meta, scenes = fill_short_episodes(
            thin_meta, test_config, "fake", "fake-key", 600.0
        )
    finally:
        generate.call_gemini_any = original_call
    check("ショートを差し込む", scenes, 1)
    check(
        "差し込みで行が増える",
        len(filled_meta["lines"]) > len(thin_meta["lines"]),
        True,
    )
    check("元の台本は書き換えない", len(thin_meta["lines"]), 3)
    check(
        "差し込んだ行は窓の中",
        all(
            34.0 <= line["t"] <= 326.0
            for line in filled_meta["lines"]
            if line["text"].startswith("短い話")
        ),
        True,
    )
    check(
        "差し込んだ行に present が付く",
        all(
            sorted(line.get("present") or []) == ["a", "b"]
            for line in filled_meta["lines"]
            if line["text"].startswith("短い話")
        ),
        True,
    )
    check(
        "差し込み後に入退店の音がある",
        [
            item["sound"]
            for item in filled_meta["se"]
            if item.get("sound") in ("door_open", "door_close")
        ],
        ["door_open", "door_close"],
    )
    check(
        "差し込んだ入退店の音に short_scene の目印が残る",
        all(
            item.get("role") == "short_scene"
            for item in filled_meta["se"]
            if item.get("sound") in ("door_open", "door_close", "chair_pull", "footsteps")
        ),
        True,
    )
    check(
        "差し込み後に 2 分以上の隙間は残らない",
        [
            gap
            for gap in spoken_gaps(filled_meta["lines"], 600.0)
            if gap["gap"] >= SHORT_EPISODE_GAP_SEC
            and 12.0 <= gap["start"]
            and gap["end"] <= 540.0
        ],
        [],
    )
    check(
        "小話を入れても後半の会話は消えない",
        any(line["text"] == "ありがとうございます。" for line in filled_meta["lines"]),
        True,
    )

    # present を使っていない旧台本には、片方だけ足さない（validate の警告になる）
    legacy = {**thin_meta, "lines": [dict(line) for line in sparse]}
    generate.call_gemini_any = lambda *a, **k: ({"lines": fake_lines, "se": []}, "fake")
    try:
        legacy_meta, legacy_scenes = fill_short_episodes(
            legacy, test_config, "fake", "fake-key", 600.0
        )
    finally:
        generate.call_gemini_any = original_call
    check("旧台本にも差し込む", legacy_scenes, 1)
    check(
        "旧台本には present を足さない",
        any("present" in line for line in legacy_meta["lines"]),
        False,
    )

    if FAILED:
        print(f"\n{FAILED} 件の失敗")
        return 1
    print("\nタイムライン（実測長での引き直し）のセルフテスト: すべて OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
