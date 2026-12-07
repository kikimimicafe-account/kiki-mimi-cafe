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
    EPISODE_SHORT_MAX_SEC,
    EPISODE_SHORT_MIN_SEC,
    INDOOR_SFX,
    LINE_CHARS_MAX,
    LINE_CHARS_MIN,
    LINE_GAP_MIN_SEC,
    LINE_GAP_TARGET_SEC,
    LINE_INTERVAL_MAX_SEC,
    LINE_INTERVAL_MIN_SEC,
    LONG_GAP_WARN_SEC,
    RETIME_MIN_GAP_SEC,
    RETIME_SE_CLEARANCE_SEC,
    SPEECH_RATE_EST_CPS,
    SPEECH_RATE_MIN_CPS,
    SPEECH_RATE_MIN_SAMPLES,
    SPEECH_RATE_TARGET_CPS,
    SPEED_SCALE_MAX,
    SPEED_STEP_MAX,
    TAIL_SILENCE_WARN_SEC,
    align_sfx_cues,
    apply_present_timeline,
    audit_speech,
    bump_voice_speeds,
    chunk_hint,
    chunk_windows,
    clean_dialogue_lines,
    density_target,
    effective_chars,
    episode_hint,
    episode_plan,
    estimate_line_sec,
    estimate_speech_sec,
    is_phone_slot,
    lay_out_timeline,
    merge_chunks,
    plan_hint,
    relationship_hint,
    repair_exit_flow,
    repair_sfx_fit,
    retime_timeline,
    rhythm_hint,
    rotation_hint,
    sfx_hint,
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

    # 6. 行数密度（「平均して何秒に 1 行か」から逆算。60 分枠は 600〜679 行）
    #    実測の 1 行は約 2.4〜2.7 秒。間隔 6.0 秒なら無音は平均 3 秒台になる。
    check("密度（60 分）は 600〜679 行", density_target(3600.0), (600, 679))
    check("密度（10 分）", density_target(600.0), (100, 113))
    check("密度の下限 < 上限", density_target(3600.0)[0] < density_target(3600.0)[1], True)
    check("秒/行の範囲", LINE_INTERVAL_MAX_SEC > LINE_INTERVAL_MIN_SEC, True)
    # 短い行（18 文字）でも間を 2〜4 秒残す。長い行は間が詰まるが、行数側で調整する。
    short_speech = LINE_CHARS_MIN / SPEECH_RATE_EST_CPS * 1.08
    check(
        "短い行でも行間（2〜4 秒）",
        2.0 <= LINE_INTERVAL_MAX_SEC - short_speech <= 4.0,
        True,
    )
    check("行間の目標は 3 秒", LINE_GAP_TARGET_SEC, 3.0)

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
    check("行間の無音の上限を秒数で指定", f"長くても {LONG_GAP_WARN_SEC:.0f} 秒まで" in hint, True)
    check("行数の下限（60 分 -> 600 行）", "行数は必ず 600 行以上" in hint, True)
    check("1 行の長さを指定", f"1 行は {LINE_CHARS_MIN}〜{LINE_CHARS_MAX} 文字" in hint, True)
    check("行間の目標（平均 3 秒）", f"平均 {LINE_GAP_TARGET_SEC:.0f} 秒" in hint, True)
    check("最後まで喋らせる", f"最後の行は {3600 - max(10, round(3600 * 0.02)):.0f}〜3600 秒に置く" in hint, True)
    # 分割生成では「その範囲だけ」を作らせる
    part = timeline_hint(3600.0, 900.0, 1800.0)
    check("範囲を絶対秒で指定", "t は 900〜1800 秒に置く" in part, True)
    check("範囲外は作らせない", "この範囲の外は作らない" in part, True)
    check("範囲ぶんの行数（15 分 -> 150 行）", "行数は必ず 150 行以上" in part, True)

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
    plan = episode_plan(3600.0, "2026-12-07T15:00")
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
    check("同じ枠なら同じ並び", episode_plan(3600.0, "2026-12-07T15:00"), plan)
    check(
        "枠が違えば並びも変わる",
        len(
            {
                tuple(segment[:2] for segment in episode_plan(3600.0, f"2026-12-0{day}T15:00"))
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
    check("ショートの指示（席を立たせない）", "席を立たない" in short_hint, True)
    major_hint = episode_hint(
        "major", 2, 4, 750.0, 1500.0, "「じゃあ、それで」", segments_total=6, position=2
    )
    check("本編の指示（続き物）", "同じ会話の続き" in major_hint, True)
    check("本編の指示（境目で締めない）", "この範囲の終わりで会話を締めない" in major_hint, True)
    check("本編の指示（直前の範囲の最後を渡す）", "「じゃあ、それで」" in major_hint, True)
    check(
        "最後の範囲は退店で締める",
        "最後に一度だけ退店"
        in episode_hint("major", 4, 4, 2850.0, 3600.0, segments_total=6, position=6, is_last=True),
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

    # 13b. 3 秒ペース: 600 行（下限）・実測の短い行（15 文字）を 1 時間へ並べたときの平均の間
    #      （間は行数だけで決まる。lay_out_timeline は枠いっぱいに均等配分する）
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
        "600 行の平均の間（3 秒前後）",
        2.5 <= sum(dense_gaps) / len(dense_gaps) <= 4.0,
        True,
    )
    check("600 行なら最後まで喋る", dense_laid[-1]["t"] > 3500.0, True)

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
    relation = relationship_hint(2, False)
    check("関係の温度差", "温度差" in relation, True)
    check("cast に居ない人物の台詞を禁じる", "speaker_id を持てない" in relation, True)
    check("相槌の種類を列挙", "聞き返し" in rhythm_hint(), True)
    check("効果音は反応させる", "直後の 1〜2 行で誰かが反応" in sfx_hint(False), True)
    check("電話枠は屋内SEを禁止", all(key in sfx_hint(True) for key in INDOOR_SFX), True)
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
    check("括弧だけの行は落とす", len(cleaned), 2)
    check("「……」の連続を 1 行に", cleaned[1]["text"], "……")

    # 17. 動作に合わない効果音を直す（差し替え／無音）
    fixed_se, fixed_count, silent_count = repair_sfx_fit(
        [{"t": 10.0, "text": "スマホを操作してる。"}],
        [{"t": 10.0, "sound": "typing", "label": "スマートフォンを操作する音"}],
        3600.0,
    )
    check("スマホ操作は phone_tap", fixed_se[0]["sound"], "phone_tap")
    check("差し替え件数", (fixed_count, silent_count), (1, 0))
    # 手書きの音源は無い → typing を鳴らさない（無音）
    silent_se, silent_fixed, silent_dropped = repair_sfx_fit(
        [{"t": 10.0, "text": "ノートに書き込んでいます。"}],
        [{"t": 10.0, "sound": "typing", "label": "ノートに書き込む音"}],
        3600.0,
    )
    check("手書きの typing は無音にする", (len(silent_se), silent_fixed, silent_dropped), (0, 0, 1))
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

    # 20. 「ベルが鳴った」の直後に鳴っていたベルを、台詞の直前へ寄せる
    cue_se, cue_count = align_sfx_cues(
        [{"t": 50.0, "text": "あ、ベルが鳴ったね。"}],
        [{"t": 55.0, "sound": "door_bell", "label": "ドアベルの音"}],
        600.0,
    )
    check("ベルの位置を台詞の直前へ", round(cue_se[0]["t"], 1), 49.4)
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

    if FAILED:
        print(f"\n{FAILED} 件の失敗")
        return 1
    print("\nタイムライン（実測長での引き直し）のセルフテスト: すべて OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
