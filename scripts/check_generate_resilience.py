#!/usr/bin/env python3
"""生成の再試行・診断まわりのセルフテスト（Gemini / TTS は呼ばない）。

毎時生成の失敗（2026-12-07T11:00 の validate_failed）から追加した:
  - 検証を通った薄い meta を、次の試行の契約エラーで捨てない
  - 契約エラーの本文を出さず、種類別の件数だけログに残す
  - 分割生成した範囲の相対秒を絶対秒へ直す

2026-12-08T10:00 の失敗（503 の代替モデルで読み取りタイムアウト → 生の TimeoutError が
`main()` をすり抜け、D1 も Discord も更新されずに run が落ちた）から追加した:
  - タイムアウト・接続断を `ApiError`（599 / 598）に寄せる
  - 応答なしは同じモデルで粘らず、代替モデルへ 1 回ずつ回す
  - 生成フェーズ全体の予算（`GEMINI_BUDGET_SEC`）を超えたら待たずに失敗させる
  - 想定外の例外でも枠を failed にし、通知に理由を出す（`handle_failure`）

2026-12-22T01:02 の失敗（全モデルが 503 high demand で、約 2 分で諦めて枠を failed に
した）から追加した:
  - 全モデルが 5xx のときは、少し待って同じ並びをやり直す（`gemini_outage_waits()`）
  - 待つと生成予算を超える／`GEMINI_OUTAGE_WAIT_SEC=0` のときは待たずに諦める
  - 外側のやり直し（raw 生成の `--llm-attempts`）では二重に待たない

2026-12-09 / 2026-12-12: Gemini は「会話を書く」ためだけに使い、チェック（校正）は
AI を使わない決定的な処理だけにした。ここでは次の契約を固定する:
  - 既定は `PROOFREAD_MODE=rules`（`autofix_proofread()` が機械で直し、Gemini 0 回）
  - `--no-proofread` は機械修正もしない／`off` だけが選べる
  - AI 校正（`suspect` / `full`・`PROOFREAD_API_*`）の関数と環境変数は持たない
  - 廃止した値が環境に残っていても `rules` で続行し、警告を 1 回だけ出す
  - 1 枠の呼び出し上限（`GEMINI_SLOT_MAX_CALLS`）で任意の処理だけを飛ばす

2026-12-09: 台本を書く AI の宛先を `LLM_BACKEND` で切り替えられるようにした（後付けの
バイパス）。ここでは次の契約を固定する:
  - 既定は `gemini`（`LLM_BACKEND` 未設定・不明な値でも Gemini で続行する）
  - `LLM_BACKEND=ollama` のときだけ `call_gemini()` / `call_gemini_any()` が
    `POST /api/chat`（`format: "json"`）へ行き、Gemini の API は叩かない
  - Ollama のときは `GEMINI_API_KEY` を要求しない（Gemini のときは従来どおり必須）
  - 呼び出し回数は `ollama:<model>` として `GEMINI_SLOT_MAX_CALLS` の天井で数える
  - Gemini の経路（プール巡回・日次上限・`call_gemini`）はそのまま残る
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402


def main() -> int:
    failed = 0

    # `.env` に `LLM_BACKEND=ollama` が残っていると、下の `generate_raw_meta` の
    # テストが `generate.call_gemini` の差し替えをすり抜けて**実際の Ollama** へ
    # 出る（モデルが無い機械ではここで落ちる）。ここで試すのは Gemini の経路だけ
    # なので、宛先の環境変数は外す（Ollama の契約は下で明示的に設定して試す）。
    for key in ("LLM_BACKEND", "OLLAMA_MODEL", "OLLAMA_URL"):
        os.environ.pop(key, None)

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
    # 深夜（quiet）は発話量の下限を 6% へ下げる（normal は 8%）
    check("dense quiet 7%", generate.is_meta_dense(620, 0.07, 620, "quiet"), True)
    check("dense quiet 6%", generate.is_meta_dense(620, 0.06, 620, "quiet"), True)
    check("dense quiet 5.9%", generate.is_meta_dense(620, 0.059, 620, "quiet"), False)
    check("dense normal 7%", generate.is_meta_dense(620, 0.07, 620, "normal"), False)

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
    check("chunk floor", low, 155)
    check("chunk ceiling", high, 170)

    # 詰まりすぎ（出力トークンの浪費）の判定: 60 分枠の目安は 620〜680 行
    check("dense ok at ceiling", generate.is_script_too_dense(850, 3600), False)
    check("dense over ceiling", generate.is_script_too_dense(851, 3600), True)
    # 旧 base_prompt（12〜20 秒間隔）で出た 616 行は、4〜8 秒間隔の新しい目安では範囲内
    check("dense 616 lines", generate.is_script_too_dense(616, 3600), False)
    check("dense unknown count", generate.is_script_too_dense(None, 3600), False)
    check("dense zero duration", generate.is_script_too_dense(616, 0), False)

    # 分割数・ショート本数は環境変数で減らせる（Gemini の呼び出し回数 = 無料枠の RPD）
    def plan_kinds(minutes: str | None, shorts: str | None) -> list[str]:
        keep = {key: os.environ.get(key) for key in (
            "GENERATION_SEGMENT_MINUTES",
            "GENERATION_SHORTS",
        )}
        try:
            if minutes is None:
                os.environ.pop("GENERATION_SEGMENT_MINUTES", None)
            else:
                os.environ["GENERATION_SEGMENT_MINUTES"] = minutes
            if shorts is None:
                os.environ.pop("GENERATION_SHORTS", None)
            else:
                os.environ["GENERATION_SHORTS"] = shorts
            return [segment[2] for segment in generate.episode_plan(3600.0, "2026-12-09T19:00")]
        finally:
            for key, value in keep.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    default_kinds = plan_kinds(None, None)
    check("episode default segments", len(default_kinds), 4)
    check("episode default shorts", default_kinds.count("short"), 0)
    auto_kinds = plan_kinds(None, "auto")
    check("episode auto segments", len(auto_kinds), 6)
    check("episode auto shorts", auto_kinds.count("short"), 2)
    wide_kinds = plan_kinds("30", "1")
    check("episode 30min segments", len(wide_kinds), 3)
    check("episode 30min shorts", wide_kinds.count("short"), 1)
    check("episode no shorts", plan_kinds("30", "0").count("short"), 0)
    check("episode 30min no shorts segments", len(plan_kinds("30", "0")), 2)
    # 範囲外の値は既定（15 分）へ戻す
    check("episode rejects 5min", len(plan_kinds("5", "0")), 4)
    check("episode rejects 90min", len(plan_kinds("90", "0")), 4)

    # 行数が足りない範囲だけを再生成する（全体を作り直さない）
    original_call = generate.call_gemini
    calls: list[str] = []

    def fake_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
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
    # 範囲の指示は、モデルが下限より 2 割ほど少なく返すぶんを上乗せして頼む
    check("chunk quota 900 秒は 155〜170 行", generate.density_quota(900.0), (155, 170))
    check(
        "chunk quota は 1.2 倍で上乗せ",
        generate.density_quota(900.0, generate.CHUNK_QUOTA_SCALE),
        (186, 204),
    )
    # 2026-12-13: 増やし直しは「行数を名指しして詰めさせる」のをやめ、同じ話題の
    # 中で往復を増やさせる（行数の数字を追わせると話題を撒く）。
    check(
        "chunk retry asks the pace floor",
        any(
            "【この範囲の行数が不足】" in prompt
            and f"{generate.pacing_target(900.0)[0]} 行前後" in prompt
            for prompt in calls
        ),
        True,
    )
    check("chunk retry merged lines", len(raw["lines"]), 600)
    check(
        "chunk retry keeps absolute times",
        (raw["lines"][0]["t"], raw["lines"][-1]["t"]),
        (0.0, 2849.0),
    )

    # 1 範囲が JSON エラーでも、成功した範囲を捨てずにその範囲だけ作り直す
    original_call = generate.call_gemini
    calls = []

    def flaky_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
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

    # 本編の「組」を次の本編の範囲へ名指しで渡す（2026-12-13: 範囲ごとに組を選び直すと
    # 境目で入店の音の無いまま別の組が喋り出す。実測 smoke-31 の `[WARN] group_swap=1`）
    check(
        "組はよく喋る順に 2 人",
        generate.chunk_speakers(
            {
                "lines": [
                    {"speaker_id": "a", "text": "1"},
                    {"speaker_id": "b", "text": "2"},
                    {"speaker_id": "a", "text": "3"},
                    {"speaker_id": "c", "text": "4"},
                ]
            }
        ),
        ["a", "b"],
    )
    check("chunk_speakers は 1 人でもそのまま返す", generate.chunk_speakers({"lines": [{"speaker_id": "a"}]}), ["a"])
    original_call = generate.call_gemini
    calls = []
    generate.reset_gemini_usage()

    def pair_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
        calls.append(prompt)
        return {
            "sceneNote": "夜のカフェ",
            "cast": ["calm_woman", "young_man"],
            "attributes": {"calm_woman": "落ち着いた女性", "young_man": "静かな男性"},
            "lines": [
                {
                    "t": index * 6.0,
                    "speaker_id": "calm_woman" if index % 2 else "young_man",
                    "text": "今日は冷えますね、そうですね。",
                }
                for index in range(150)
            ],
            "se": [],
        }

    try:
        generate.call_gemini = pair_call  # type: ignore[assignment]
        # 本番と同じ並び（本編 + ショート + 本編…）で呼ぶ。ショートは既定で
        # 0 本なので、この検証では明示的に 2 本入れる。
        generate.generate_raw_meta(
            "prompt", "model", "key", 3600, plan=generate.episode_plan(3600.0, "", 2)
        )
    finally:
        generate.call_gemini = original_call  # type: ignore[assignment]
    check(
        "本編の組を次の本編へ渡す",
        any("この範囲の組（本編の席）" in prompt for prompt in calls[1:]),
        True,
    )
    check(
        "渡す組は直前の本編の話者",
        any("本編の席）: **young_man, calm_woman**" in prompt for prompt in calls[2:]),
        True,
    )
    check(
        "ショートは本編の組を避ける",
        any(
            "前の本編で話していた young_man, calm_woman は使わない" in prompt
            for prompt in calls[1:]
        ),
        True,
    )

    # 3 人枠は 3 人目まで名指しする（2 人に絞ると、3 人目が範囲の途中で
    # 入店の音も無しに合流する）。cast_size は workflow の cast 人数から渡る。
    trio_calls: list[str] = []

    def trio_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
        trio_calls.append(prompt)
        return {
            "sceneNote": "夜のカフェ",
            "cast": ["a", "b", "c"],
            "attributes": {"a": "若い男性", "b": "落ち着いた女性", "c": "店員"},
            "lines": [
                {
                    "t": index * 6.0,
                    "speaker_id": ("a", "b", "c")[index % 3],
                    "text": "今日は冷えますね、そうですね。",
                }
                for index in range(150)
            ],
            "se": [],
        }

    try:
        generate.call_gemini = trio_call  # type: ignore[assignment]
        generate.generate_raw_meta(
            "prompt",
            "model",
            "key",
            1800,
            plan=[
                (0.0, 900.0, "major", 1, 2),
                (900.0, 1800.0, "major", 2, 2),
            ],
            cast_size=3,
        )
    finally:
        generate.call_gemini = original_call  # type: ignore[assignment]
    check(
        "3 人枠は 3 人目まで名指しする",
        any("**a, b, c**（3 人）" in prompt for prompt in trio_calls[1:]),
        True,
    )

    # 行数が足りない台本は、無言の長い区間へ「追加の行だけ」を足す（既存は触らない）
    base = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "attributes": {"young_man": "静かな男性"},
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 6.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
            {"t": 60.0, "speaker_id": "young_man", "text": "静かですね。"},
        ],
        "se": [],
    }
    check("sparse gap は内側だけ", generate.sparse_gaps(base["lines"], 120.0), [(6.0, 60.0)])
    extra = {
        "lines": [
            {"t": 20.0, "speaker_id": "young_man", "text": "今日は冷えますね。"},
            {"t": 26.0, "speaker_id": "ghost", "text": "知らない人です。"},
            {"t": 32.0, "speaker_id": "young_man", "text": "こんばんは"},
            {"t": 200.0, "speaker_id": "young_man", "text": "枠の外です。"},
            {"t": 38.0, "speaker_id": "young_man", "text": "……"},
            {"t": 44.0, "speaker_id": "calm_woman", "text": "あったかいの、ください。"},
        ]
    }
    topped, added = generate.merge_top_up(base, extra, 120.0, 10)
    check("追記は話者・重複・範囲外を捨てる", added, 2)
    check(
        "追記は t 順に並ぶ",
        [item["t"] for item in topped["lines"]],
        [0.0, 6.0, 20.0, 44.0, 60.0],
    )
    check("追記は既存の行を書き換えない", topped["lines"][0]["text"], "こんばんは。")
    capped, capped_added = generate.merge_top_up(base, extra, 120.0, 3)
    check("追記は上限を超えない", (len(capped["lines"]), capped_added), (3, 0))
    # 無言の区間を渡すと、重なった `t` は区間の中へ寄せる（2 回目の追記が捨てられない）
    snapped, snapped_added = generate.merge_top_up(
        base,
        {"lines": [{"t": 6.5, "speaker_id": "young_man", "text": "寄せてほしい一言です。"}]},
        120.0,
        10,
        [(6.0, 60.0)],
    )
    check("追記は t を区間へ寄せる", (snapped_added, snapped["lines"][2]["t"]), (1, 11.0))

    # 区間の前後に居ない人物を追記が持ち込んだら捨てる（合図の音の無い組の交代）。
    # 実測 2026-12-13 の 30 分デバッグ: 21 分続いた 2 人の会話の区間へ
    # plain_woman / office_man の組が入り、`group_swap=1`（t=1269）になった。
    trio = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman", "plain_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 6.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
            {"t": 60.0, "speaker_id": "young_man", "text": "静かですね。"},
        ],
        "se": [],
    }
    kept, kept_added = generate.merge_top_up(
        trio,
        {
            "lines": [
                {"t": 20.0, "speaker_id": "plain_woman", "text": "お腹、もう限界かな。"},
                {"t": 30.0, "speaker_id": "young_man", "text": "夜の空気が冷たいですね。"},
                {"t": 36.0, "speaker_id": "calm_woman", "text": "静かな夜ですね。"},
            ]
        },
        120.0,
        10,
    )
    check("追記は区間の前後に居ない人物を捨てる", kept_added, 2)
    check(
        "追記は区間の前後に居る人物を残す",
        [item["speaker_id"] for item in kept["lines"]],
        ["young_man", "calm_woman", "young_man", "calm_woman", "young_man"],
    )

    # 追記は `lay_out_timeline()` の**あと**に走る。切り替えの直前に置くと 6 秒の
    # 間が潰れる（実測 2026-12-13 の smoke-35: t=546.5 の 5.5 秒前・t=1178.7 の
    # 3.7 秒前に入り `[WARN] switch_pause=2`）。切り替えの手前へ寄せる。
    switch_base = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 30.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
            {
                "t": 40.0,
                "speaker_id": "young_man",
                "text": "……そういえば、冬の話なんだけど。",
            },
            {"t": 60.0, "speaker_id": "calm_woman", "text": "静かですね。"},
        ],
        "se": [],
    }
    guarded, guarded_added = generate.merge_top_up(
        switch_base,
        {"lines": [{"t": 36.0, "speaker_id": "young_man", "text": "冷えますね。"}]},
        120.0,
        10,
    )
    check("追記は切り替えの直前でも捨てない", guarded_added, 1)
    check(
        "追記は切り替えの 6 秒前へ寄せる",
        [item["t"] for item in guarded["lines"]],
        [0.0, 30.0, 33.95, 40.0, 60.0],
    )
    switch_only, switch_only_added = generate.merge_top_up(
        {
            "sceneNote": "夜のカフェ",
            "cast": ["young_man", "calm_woman"],
            "lines": [
                {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
                {"t": 10.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
                {"t": 60.0, "speaker_id": "young_man", "text": "静かですね。"},
            ],
            "se": [],
        },
        {
            "lines": [
                {
                    "t": 14.0,
                    "speaker_id": "young_man",
                    "text": "そういえば、昨日の話なんだけど。",
                }
            ]
        },
        120.0,
        10,
    )
    check("追記の行が切り替えなら 6 秒あける", switch_only_added, 1)
    check(
        "追記の切り替えは直前の行から 6 秒",
        switch_only["lines"][2]["t"],
        16.05,
    )
    # 寄せ先が既存の行に近すぎるときは足さない（間を潰すくらいなら行数を諦める）
    tight, tight_added = generate.merge_top_up(
        {
            "sceneNote": "夜のカフェ",
            "cast": ["young_man", "calm_woman"],
            "lines": [
                {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
                {"t": 10.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
                {
                    "t": 16.0,
                    "speaker_id": "young_man",
                    "text": "そういえば、大掃除の話なんだけど。",
                },
                {"t": 60.0, "speaker_id": "calm_woman", "text": "静かですね。"},
            ],
            "se": [],
        },
        {"lines": [{"t": 13.0, "speaker_id": "calm_woman", "text": "冷えますね。"}]},
        120.0,
        10,
    )
    check("追記は寄せ先が無ければ足さない", tight_added, 0)
    check("追記を足さないときは台本を変えない", len(tight["lines"]), 4)


    original_any = generate.call_gemini_any
    top_up_calls: list[str] = []

    def fake_top_up(prompt: str, model: str, api_key: str, retries: int = 3):
        top_up_calls.append(prompt)
        return (
            {
                "lines": [
                    {"t": 12.0 + index * 4,
                     "speaker_id": "young_man" if index % 2 == 0 else "calm_woman",
                     "text": f"追加の相槌 {index} です。"}
                    for index in range(10)
                ]
            },
            "model",
        )

    try:
        generate.call_gemini_any = fake_top_up  # type: ignore[assignment]
        topped = generate.top_up_script(base, 120.0, 20, 30, "model", "key", rounds=1)
        generate.top_up_script(base, 120.0, 3, 30, "model", "key", rounds=1)
    finally:
        generate.call_gemini_any = original_any  # type: ignore[assignment]
    check("追記は足りない分だけ呼ぶ", len(top_up_calls), 1)
    check("追記は不足ぶんを足す", len(topped["lines"]) > 10, True)
    check("追記の指示は追加行だけを頼む", "追加する行だけ" in top_up_calls[0], True)
    check("追記の指示は区間を名指しする", "6〜60 秒" in top_up_calls[0], True)
    check(
        "追記の指示は天気の水増しを禁じる",
        "天気や気温の観察だけの行は書かない" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は話題を変えさせない",
        "話題は変えない" in top_up_calls[0]
        and "別の話題へ移らない" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は区間の前後の台詞を渡す",
        "前は calm_woman「いらっしゃい。」" in top_up_calls[0]
        and "次は young_man「静かですね。」" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は新しい人物を出さない",
        "新しい人物を出さない" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は不足ぶんだけ頼む",
        "返す行数: **17 行**" in top_up_calls[0],
        True,
    )
    # 2026-12-15 のデバッグ（198 行中 159 行が追記・夜道/読書会/片付けが混線・
    # office_man がタメ口→敬語）への対策。追記の指示にも世界観・口調・本題を明示する。
    check(
        "追記の指示は店内のみを守らせる",
        "店内のみ" in top_up_calls[0]
        and "店外・帰り道・自宅・路上へ" in top_up_calls[0]
        and "窓の外は雨・灯り・人の気配の軽い言及まで" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は口調を固定する",
        "口調の見本" in top_up_calls[0]
        and "敬語とタメ口を切り替えない" in top_up_calls[0]
        and "young_man: 「こんばんは。」" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は本題を 1 つに絞る",
        "**本題は 1 つだけ**" in top_up_calls[0]
        and "既出の話題を繰り返さない" in top_up_calls[0],
        True,
    )
    check(
        "追記の指示は偽の別れの言い回しを禁じる",
        "「では、明日」「また来ます」" in top_up_calls[0]
        and "お付き合いくださり感謝します" in top_up_calls[0],
        True,
    )
    check("追記の文脈は 20 文字より広い", generate.TOP_UP_CONTEXT_CHARS >= 40, True)
    check("追記の文脈は直前 6 行", generate.TOP_UP_CONTEXT_LINES, 6)

    # 追記の行受け入れ検査（店外・移動・締めの一言を落とす）。
    blocked_base = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 60.0, "speaker_id": "calm_woman", "text": "静かですね。"},
        ],
        "se": [],
    }
    blocked, blocked_added = generate.merge_top_up(
        blocked_base,
        {
            "lines": [
                {"t": 20.0, "speaker_id": "young_man", "text": "夜道を歩いてきたところです。"},
                {"t": 26.0, "speaker_id": "calm_woman", "text": "では、明日の朝にまた。"},
                {"t": 32.0, "speaker_id": "young_man", "text": "今日はお付き合いくださり感謝します。"},
                {"t": 38.0, "speaker_id": "calm_woman", "text": "駅前の灯りがきれいでしたね。"},
                {"t": 44.0, "speaker_id": "calm_woman", "text": "豆の香りがしますね。"},
            ]
        },
        120.0,
        10,
        [(0.0, 60.0)],
    )
    check("追記は店外・締めの行を落とす", blocked_added, 1)
    check(
        "追記は残した行に source を付ける",
        any(
            line.get("text") == "豆の香りがしますね。"
            and line.get("source") == "topup"
            for line in blocked["lines"]
        ),
        True,
    )

    # 話者ごとの優勢な口調と食い違う追記を落とす（2026-12-15 の実測:
    # office_man は本体タメ口なのに追記だけ敬語 88%、別枠では逆に 83% タメ口）。
    tone_base = {
        "sceneNote": "夜のカフェ",
        "cast": ["office_man", "young_man"],
        "lines": [
            {"t": 0.0, "speaker_id": "office_man", "text": "ああ、今日は寒いね。"},
            {"t": 20.0, "speaker_id": "young_man", "text": "そうですね。雨が強いです。"},
            {"t": 40.0, "speaker_id": "office_man", "text": "雨の音は落ち着くな。"},
            {"t": 60.0, "speaker_id": "young_man", "text": "コーヒーが温かいですね。"},
            {"t": 80.0, "speaker_id": "office_man", "text": "そうだね、ゆっくりしよう。"},
            {"t": 100.0, "speaker_id": "young_man", "text": "店内は静かですね。"},
        ],
        "se": [],
    }
    tone_styles = generate.speaker_tone_styles(tone_base["lines"], tone_base["cast"])
    check(
        "優勢な口調を話者ごとに判定する",
        tone_styles,
        {"office_man": "casual", "young_man": "polite"},
    )
    check(
        "敬語の本体にタメ口の追記は落とす",
        generate.top_up_tone_mismatch(
            "young_man", "そうだね、休もうか。", tone_styles
        ),
        "casual",
    )
    check(
        "タメ口の本体に敬語の追記は落とす",
        generate.top_up_tone_mismatch(
            "office_man", "少し休みましょうか。", tone_styles
        ),
        "polite",
    )
    check(
        "口調が一致する追記は通す",
        generate.top_up_tone_mismatch(
            "office_man", "少し休んでいこうか。", tone_styles
        ),
        "",
    )
    tone_prompt = generate.top_up_prompt(
        tone_base, 120.0, 6, 20, 30, 4, [(20.0, 40.0)], profile="normal"
    )
    check(
        "追記の見本に優勢な口調を明記する",
        "office_man:" in tone_prompt
        and "タメ口寄り：です・ます調へ切り替えない" in tone_prompt
        and "young_man:" in tone_prompt
        and "敬語寄り：です・ます調を保つ" in tone_prompt,
        True,
    )
    tone_topped, tone_added = generate.merge_top_up(
        tone_base,
        {
            "lines": [
                {"t": 26.0, "speaker_id": "office_man", "text": "少し休んでいこうか。"},
                {"t": 32.0, "speaker_id": "young_man", "text": "そうしましょう。"},
                {"t": 66.0, "speaker_id": "office_man", "text": "お茶を頼みましょうか。"},
            ]
        },
        120.0,
        10,
        [(20.0, 40.0), (60.0, 80.0)],
    )
    check("口調の合う追記だけ残す", tone_added, 2)
    check(
        "口調の合わない追記は入らない",
        not any(
            line.get("text") == "お茶を頼みましょうか。" for line in tone_topped["lines"]
        ),
        True,
    )

    # 追記の上限（`max_add`）を超えて足さない。
    original_any_max = generate.call_gemini_any

    def fake_top_up_many(prompt: str, model: str, api_key: str, retries: int = 3):
        return (
            {
                "lines": [
                    {
                        "t": 12.0 + index * 4,
                        "speaker_id": "young_man" if index % 2 == 0 else "calm_woman",
                        "text": f"上限つきの相槌 {index} です。",
                    }
                    for index in range(10)
                ]
            },
            "model",
        )

    try:
        generate.call_gemini_any = fake_top_up_many  # type: ignore[assignment]
        limited = generate.top_up_script(
            base, 120.0, 20, 30, "model", "key", rounds=1, max_add=2
        )
    finally:
        generate.call_gemini_any = original_any_max  # type: ignore[assignment]
    check("追記は max_add を超えない", len(limited["lines"]) - len(base["lines"]), 2)
    # 全体の最終 4 行（別れの挨拶）を「直前」にすると、どの区間の追記も
    # 偽の別れになる。区間ごとの直前の流れを渡す。
    context_meta = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "今日は寒いね。"},
            {"t": 10.0, "speaker_id": "calm_woman", "text": "そうだね。"},
            {
                "t": 500.0,
                "speaker_id": "young_man",
                "text": "最後の別れですが、また会いましょう。",
            },
        ],
        "se": [],
    }
    context_prompt = generate.top_up_prompt(
        context_meta, 600.0, 3, 20, 30, 2, [(10.0, 500.0)]
    )
    check(
        "追記の指示は区間ごとの直前を使う",
        "この区間の直前の流れ" in context_prompt
        and "今日は寒いね。" in context_prompt
        and "最後の別れですが" not in context_prompt,
        True,
    )

    # 埋められる間隔が無ければ追記しない（「既存の行の合間へ薄く入れる」しかない
    # 状態で続けると、3 秒おきに別の話題が割り込み、閉めたドアの後ろにも 1 行入る。
    # 実測 2026-12-14 の 06:30 は 1〜2 行おきに話題が入れ替わった）。
    dense = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {
                "t": index * 4.0,
                "speaker_id": "young_man" if index % 2 else "calm_woman",
                "text": f"{index} 行目の会話を続けます。",
            }
            for index in range(30)
        ],
        "se": [],
    }
    dense_calls: list[str] = []

    def fake_dense(prompt: str, model: str, api_key: str, retries: int = 3):
        dense_calls.append(prompt)
        return {"lines": []}, "model"

    try:
        generate.call_gemini_any = fake_dense  # type: ignore[assignment]
        generate.top_up_script(dense, 120.0, 40, 50, "model", "key", rounds=3)
    finally:
        generate.call_gemini_any = original_any  # type: ignore[assignment]
    check("埋める間隔が無ければ追記を呼ばない", len(dense_calls), 0)

    # 追記の窓は、間の行が少ない隣どうしをまとめる（区間ごとに 1〜2 行ずつ別々の
    # 話題が入るのを防ぐ）。先頭より前・最後の行より後は返さない。
    spaced = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 20.0, "speaker_id": "calm_woman", "text": "いらっしゃい。"},
            {"t": 40.0, "speaker_id": "young_man", "text": "静かですね。"},
            {"t": 60.0, "speaker_id": "calm_woman", "text": "そうですね。"},
            {"t": 200.0, "speaker_id": "young_man", "text": "また来ます。"},
        ],
        "se": [],
    }
    check(
        "追記の窓は近い隙間をまとめる",
        generate.sparse_gaps(spaced["lines"], 240.0, merge_lines=2),
        [(0.0, 200.0)],
    )
    check(
        "まとめなければ従来どおり細かく返す",
        generate.sparse_gaps(spaced["lines"], 240.0),
        [(60.0, 200.0), (0.0, 20.0), (20.0, 40.0), (40.0, 60.0)],
    )

    # 閉めたドアの後ろには追記しない（`trim_after_exit_door()` は追記より前に走る）。
    closed = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 60.0, "speaker_id": "calm_woman", "text": "静かですね。"},
        ],
        "se": [{"t": 64.0, "sound": "door_close"}],
    }
    door_topped, door_added = generate.merge_top_up(
        closed,
        {"lines": [{"t": 66.0, "speaker_id": "young_man", "text": "豆の香りがしますね。"}]},
        120.0,
        10,
        [(60.0, 120.0)],
    )
    check("追記は閉めたドアのあとに足さない", door_added, 0)
    check("足さないときは台本を変えない", len(door_topped["lines"]), 2)

    # 追記で同じ話者が続いたら捨てる（1 行ごとに話者を交代する）。
    run_base = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "こんばんは。"},
            {"t": 6.0, "speaker_id": "young_man", "text": "今日は冷えますね。"},
            {"t": 12.0, "speaker_id": "young_man", "text": "コーヒーをください。"},
            {"t": 90.0, "speaker_id": "calm_woman", "text": "はい、どうぞ。"},
        ],
        "se": [],
    }
    run_topped, run_added = generate.merge_top_up(
        run_base,
        {
            "lines": [
                {"t": 20.0, "speaker_id": "young_man", "text": "豆の産地はどこですか。"},
                {"t": 26.0, "speaker_id": "young_man", "text": "香りがいいですね。"},
            ]
        },
        120.0,
        10,
        [(12.0, 90.0)],
    )
    check("追記は同じ話者の連続を作らない", run_added, 0)
    check("同じ話者だけの追記は足さない", len(run_topped["lines"]), 4)
    alt_topped, alt_added = generate.merge_top_up(
        run_base,
        {
            "lines": [
                {"t": 20.0, "speaker_id": "calm_woman", "text": "いらっしゃいませ。"},
                {"t": 26.0, "speaker_id": "young_man", "text": "香りがいいですね。"},
            ]
        },
        120.0,
        10,
        [(12.0, 90.0)],
    )
    check("追記は交互なら足す", alt_added, 2)
    check(
        "追記は交互の並びを保つ",
        [
            (line["t"], line["speaker_id"])
            for line in alt_topped["lines"]
            if 15.0 <= line["t"] < 90.0
        ],
        [(20.0, "calm_woman"), (26.0, "young_man")],
    )

    # 1 人枠の追記は「二人以上の掛け合い」を求めない（居ない相手の返事を書かせる）。
    solo_meta = {
        "sceneNote": "夜のカフェ",
        "cast": ["calm_woman"],
        "attributes": {"calm_woman": "落ち着いた女性"},
        "lines": [
            {"t": 0.0, "speaker_id": "calm_woman", "text": "静かな夜ですね。"},
            {"t": 60.0, "speaker_id": "calm_woman", "text": "そろそろ帰ります。"},
        ],
        "se": [],
    }
    solo_prompt = generate.top_up_prompt(solo_meta, 120.0, 2, 20, 30, 6, [(0.0, 60.0)])
    check(
        "1 人枠の追記は相手の返事を禁じる",
        "相手の返事・相槌・問い返しを書かない" in solo_prompt,
        True,
    )
    check(
        "1 人枠の追記は掛け合いを求めない",
        "二人以上の掛け合いにする" in solo_prompt,
        False,
    )

    # 独白（同じ話者の長い連続）は決定的に削る（作り直しの余力が無い枠でも直す）。
    # 物差しは `monologue_findings()` と同じ（8 行超かつ 90 秒以上）。
    mono_lines = [
        {"t": float(index * 5), "speaker_id": "young_man", "text": f"独白の {index} 行目です。"}
        for index in range(30)
    ] + [{"t": 150.0, "speaker_id": "calm_woman", "text": "そうですね。"}]
    mono_kept, mono_dropped = generate.trim_monologue_runs(mono_lines)
    check("90 秒を超えた独白は削る", mono_dropped, 12)
    check(
        "独白を削っても連続の頭は残す",
        [line["t"] for line in mono_kept[:2]],
        [0.0, 5.0],
    )
    short_run = [
        {"t": float(index * 5), "speaker_id": "young_man", "text": f"早口の {index} 行目です。"}
        for index in range(9)
    ] + [{"t": 60.0, "speaker_id": "calm_woman", "text": "そうですね。"}]
    check("短い連続は削らない", generate.trim_monologue_runs(short_run)[1], 0)
    solo_mono = [
        {"t": float(index * 5), "speaker_id": "calm_woman", "text": f"呟き {index} 行目です。"}
        for index in range(20)
    ]
    check("1 人枠は独白を削らない", generate.trim_monologue_runs(solo_mono)[1], 0)

    # 同じ役の連続行は 1 ターン = 1 行へまとめる（2 人以上の枠だけ）。
    same_merged_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
        {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
        {"t": 14.0, "speaker_id": "b", "text": "そうですね。"},
    ]
    merged_lines, merged_count = generate.merge_same_speaker_turns(same_merged_lines)
    check("同じ役の連続は 1 行へまとめる", merged_count, 1)
    check(
        "まとめた行は先頭の t と台詞を残す",
        [(line["t"], line["speaker_id"], line["text"]) for line in merged_lines],
        [
            (0.0, "a", "今日は寒いですね。マフラーを巻いてきました。"),
            (14.0, "b", "そうですね。"),
        ],
    )
    check(
        "交互の会話はまとめない",
        generate.merge_same_speaker_turns(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
                {"t": 7.0, "speaker_id": "b", "text": "そうですね。"},
            ]
        )[1],
        0,
    )
    check(
        "1 人枠は同じ役の連続をまとめない",
        generate.merge_same_speaker_turns(
            [
                {"t": 0.0, "speaker_id": "a", "text": "もしもし。"},
                {"t": 7.0, "speaker_id": "a", "text": "今大丈夫？"},
            ]
        )[1],
        0,
    )
    triple_lines, triple_merged = generate.merge_same_speaker_turns(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね"},
            {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました"},
            {"t": 14.0, "speaker_id": "a", "text": "手袋も出しました"},
            {"t": 21.0, "speaker_id": "b", "text": "そうですね。"},
        ]
    )
    check("3 連も 1 行にまとめる", triple_merged, 2)
    check(
        "句点が無い行は句点を補ってつなぐ",
        triple_lines[0]["text"],
        "今日は寒いですね。マフラーを巻いてきました。手袋も出しました。",
    )
    pause_lines, pause_merged = generate.merge_same_speaker_turns(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
            {"t": 7.0, "speaker_id": "a", "text": "……"},
            {"t": 14.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
            {"t": 21.0, "speaker_id": "b", "text": "そうですね。"},
        ]
    )
    check("間の行を挟んでも同じ役の連続をまとめる", pause_merged, 1)
    check(
        "まとめても間の行は残す",
        [line["text"] for line in pause_lines],
        ["今日は寒いですね。マフラーを巻いてきました。", "……", "そうですね。"],
    )
    long_line, long_merged = generate.merge_same_speaker_turns(
        [
            {"t": 0.0, "speaker_id": "a", "text": "あ" * 250 + "。"},
            {"t": 7.0, "speaker_id": "a", "text": "い" * 250 + "。"},
            {"t": 14.0, "speaker_id": "b", "text": "そうですね。"},
        ]
    )
    check("長い連続もまとめる", long_merged, 1)
    check("まとめた行は MAX_TEXT_LEN に収める", len(long_line[0]["text"]) <= generate.MAX_TEXT_LEN, True)
    check("まとめた行は句点で終える", long_line[0]["text"].endswith("。"), True)
    check(
        "present が変わったらまとめない",
        generate.merge_same_speaker_turns(
            [
                {
                    "t": 0.0,
                    "speaker_id": "a",
                    "present": ["a", "b"],
                    "text": "そろそろ行きましょうか。",
                },
                {
                    "t": 900.0,
                    "speaker_id": "a",
                    "present": ["a", "c"],
                    "text": "お待たせしました。",
                },
                {
                    "t": 907.0,
                    "speaker_id": "c",
                    "present": ["a", "c"],
                    "text": "こちらこそ。",
                },
            ]
        )[1],
        0,
    )
    merge_meta = {
        "sceneNote": "夜のカフェ",
        "cast": ["a", "b"],
        "lines": [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
            {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
            {"t": 14.0, "speaker_id": "b", "text": "そうですね。"},
        ],
        "se": [],
    }
    merged_meta, merge_repaired = generate.reapply_line_repairs(merge_meta, 1800.0)
    check("整形は同じ役の連続をまとめる", merge_repaired, 1)
    check(
        "整形後の行は同じ役が続かない",
        [line["speaker_id"] for line in merged_meta["lines"]],
        ["a", "b"],
    )

    # 整形は、追記のあとに残った「閉めたドアの後ろの台詞」も落とす。
    tail_meta = {
        "sceneNote": "夜のカフェ",
        "cast": ["young_man", "calm_woman"],
        "lines": [
            {"t": 0.0, "speaker_id": "young_man", "text": "今日は寒いですね。"},
            {"t": 1700.0, "speaker_id": "calm_woman", "text": "コーヒーがおいしいです。"},
            {"t": 1744.0, "speaker_id": "young_man", "text": "豆の香りがしますね。"},
        ],
        "se": [{"t": 1743.0, "sound": "door_close"}],
    }
    tail_fixed, tail_count = generate.reapply_line_repairs(tail_meta, 1800.0)
    check(
        "整形は閉めたドアの後ろの台詞を落とす",
        [line["t"] for line in tail_fixed["lines"]],
        [0.0, 1700.0],
    )
    check("整形は落とした行数を返す", tail_count, 1)

    # 近い時刻の言い直し（45 秒窓）を落とす。前の行は残す。
    near_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
        {"t": 397.4, "speaker_id": "a", "text": "冬の朝は空気が澄んでいて気持ちがいいですね。"},
        {"t": 419.3, "speaker_id": "b", "text": "冬の朝は空気が澄んでいて気持ちがいいですね。"},
    ]
    near_kept, near_dropped = generate.trim_near_duplicates(near_lines)
    check("整形は近い言い直しを落とす", near_dropped, 1)
    check("整形は言い直しの前を残す", [line["t"] for line in near_kept], [0.0, 397.4])

    # 枠のお題に無い家事・買い物・靴の話を落とす（お題にある語は残す）。
    errand_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "コーヒーがおいしいですね。"},
        {"t": 10.0, "speaker_id": "b", "text": "まずは大掃除から始めましょう。"},
        {"t": 20.0, "speaker_id": "a", "text": "靴を履き替えるタイミングを迷います。"},
    ]
    errand_kept, errand_dropped = generate.trim_off_topic_errands(errand_lines)
    check("整形はお題に無い家事の話を落とす", errand_dropped, 2)
    check(
        "整形はお題に無い家事の行を残さない",
        [line["t"] for line in errand_kept],
        [0.0],
    )
    allowed_kept, allowed_dropped = generate.trim_off_topic_errands(
        errand_lines, "年末の大掃除の話"
    )
    check("整形はお題にある家事の話を残す", allowed_dropped, 1)
    check(
        "整形はお題にある大掃除を残す",
        [line["t"] for line in allowed_kept],
        [0.0, 10.0],
    )

    # 冬の夜明け前に混ざった「春」の語を落とす（昼間は触らない）。
    season_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "朝の風が冷たいですね。"},
        {"t": 10.0, "speaker_id": "b", "text": "春物のコートで出かけましょう。"},
    ]
    season_dawn_kept, season_dawn_dropped = generate.trim_season_mismatch_lines(
        season_lines, {"slot": "2026-12-15T04:00"}
    )
    check("整形は夜明け前の春の語を落とす", season_dawn_dropped, 1)
    check(
        "整形は夜明け前の春の行を残さない",
        [line["t"] for line in season_dawn_kept],
        [0.0],
    )
    check(
        "整形は昼間の春の語を残す",
        generate.trim_season_mismatch_lines(
            season_lines, {"slot": "2026-12-15T13:00"}
        )[1],
        0,
    )

    # 終盤の退店を「最後の台詞 → 退店シーケンス（exit_sequence）」に組み直す。
    exit_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "こんにちは。"},
        {"t": 1742.8, "speaker_id": "b", "text": "ありがとうございました。"},
    ]
    exit_se = [
        {"t": 1705.2, "sound": "coffee_brew"},
        {"t": 1742.34, "sound": "chair_pull"},
        {"t": 1747.6, "sound": "footsteps"},
        {"t": 1748.2, "sound": "door_close"},
    ]
    repaired_se, exit_added = generate.repair_exit_sequence(
        exit_lines, exit_se, 1800.0
    )
    flow = [item for item in repaired_se if item["sound"] != "coffee_brew"]
    check("整形は退店シーケンスを 1 本置く", exit_added, 1)
    check(
        "整形は退店を exit_sequence 1 本に置き換える",
        [item["sound"] for item in flow],
        ["exit_sequence"],
    )
    check(
        "整形は退店シーケンスを最後の台詞より後ろへ置く",
        all(item["t"] > 1742.8 for item in flow),
        True,
    )
    check(
        "整形は退店シーケンスのあとに余白を残す",
        all(
            item["t"] + generate.EXIT_SEQUENCE_DURATION_SEC
            <= 1800.0 - generate.EXIT_SEQUENCE_END_PAD_SEC + 0.01
            for item in flow
        ),
        True,
    )
    # 2026-12-17: 終わりは「最後の一言 → 動作の効果音（1〜2 個） → 間 → 無言の余韻」。
    # 最後の台詞のあとに置かれた動作音は最大 2 個まで残し、そのあとに exit_sequence を置く。
    tail_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "こんにちは。"},
        {"t": 1742.8, "speaker_id": "b", "text": "じゃあ、やりますか。"},
    ]
    tail_se = [
        {"t": 1746.0, "sound": "typing"},
        {"t": 1750.0, "sound": "page_turn"},
        {"t": 1754.0, "sound": "cup_put_table"},
        {"t": 1758.0, "sound": "ambience"},
        {"t": 1748.0, "sound": "door_close"},
    ]
    tail_rebuilt, tail_added = generate.repair_exit_sequence(tail_lines, tail_se, 1800.0)
    check(
        "整形は終わりの動作音を 2 個まで残す",
        [item["sound"] for item in tail_rebuilt if item["t"] > 1742.8],
        ["typing", "page_turn", "exit_sequence"],
    )
    check("整形は動作音のあとに exit_sequence を足す", tail_added, 1)
    check(
        "整形は exit_sequence を最後の動作音より後ろへ置く",
        tail_rebuilt[-1]["sound"] == "exit_sequence"
        and tail_rebuilt[-1]["t"] > 1750.0,
        True,
    )
    # 完全キュー型（fit_end=False）は末尾の余韻が短い（RAW_END_TAIL_SEC）ので、
    # シーケンスを枠に収めるため 8 秒手前へずらさず、最後の台詞の直後へ置く
    # （raw の exit_sequence は公開イベントから落ち、公開の枠の境目は次の枠の頭の
    # 場面転換に置き換わる）。
    raw_exit_se, raw_exit_added = generate.repair_exit_sequence(
        exit_lines, exit_se, 1800.0, fit_end=False
    )
    raw_exit = next(
        (item for item in raw_exit_se if item.get("sound") == "exit_sequence"), {}
    )
    check("raw の exit_sequence は 1 本置く", raw_exit_added, 1)
    check(
        "raw は exit_sequence を最後の台詞の直後へ置く（枠に収めるため手前へずらさない）",
        raw_exit.get("t", 0.0) > 1742.8
        and raw_exit.get("t", 0.0)
        <= 1742.8
        + generate.estimate_line_sec(exit_lines[-1])
        + generate.EXIT_SEQUENCE_LEAD_SEC
        + 0.01,
        True,
    )
    # 終わり方の型（v17）: 枠の時刻から決定的に選び、隣り合う枠は必ず別の型になる。
    # 1 人（電話）枠・次の枠が案件枠（nextIsSponsor）は専用の巡回表を使う。
    slots = ["2026-12-17T09:00", "2026-12-17T09:30", "2026-12-17T10:00"]
    kinds = [generate.ending_type_for_slot(slot) for slot in slots]
    check("終わり方は枠ごとに決まる", kinds[0], generate.ending_type_for_slot(slots[0]))
    check("終わり方は隣り合う枠で変わる", len(set(kinds)), 3)
    nine_slots = [
        f"2026-12-17T{hour:02d}:{minute:02d}"
        for hour in range(0, 5)
        for minute in (0, 30)
    ][:9]
    check(
        "終わり方は 9 枠で A〜D の全型を巡回する",
        {
            generate.ending_type_for_slot(slot) for slot in nine_slots
        },
        set(generate.ENDING_TYPES),
    )
    check(
        "1 人（電話）枠は電話向けの型だけを使う",
        {
            generate.ending_type_for_slot(slot, solo=True) for slot in nine_slots
        },
        set(generate.ENDING_TYPE_CYCLE_SOLO),
    )
    check(
        "次の枠が案件枠なら静かな型だけを使う",
        {
            generate.ending_type_for_slot(slot, quiet=True) for slot in nine_slots
        },
        set(generate.ENDING_TYPE_CYCLE_QUIET),
    )
    phone_config = {
        "slot": "2026-12-17T09:00",
        "cast": [{"id": "a"}],
        "config": {},
        "plan": {},
    }
    check(
        "config の 1 人（電話）枠は電話向けの型",
        generate.ending_type_for_config(phone_config)
        in generate.ENDING_TYPE_CYCLE_SOLO,
        True,
    )
    sponsor_config = {
        "slot": "2026-12-17T09:00",
        "cast": [{"id": "a"}, {"id": "b"}],
        "nextIsSponsor": True,
    }
    check(
        "config の次の枠が案件枠なら静かな型",
        generate.ending_type_for_config(sponsor_config)
        in generate.ENDING_TYPE_CYCLE_QUIET,
        True,
    )
    history_text = generate.ending_type_text(
        {
            "slot": "2026-12-17T09:00",
            "recent": [{"slot": "2026-12-17T08:30", "sceneNote": "朝の話"}],
        }
    )
    check(
        "終わり方の指定は型の見出しと直近の型を含む",
        "系統" in history_text
        and "直近の枠の終わり方（同じ型を続けない）" in history_text
        and "2026-12-17T08:30=" in history_text,
        True,
    )
    recent_text = generate.recent_slots_text(
        [{"slot": "2026-12-17T08:30", "sceneNote": "朝の話"}]
    )
    check(
        "直近の枠の一覧に終わり方の型を添える",
        "（終わり方: " in recent_text
        and generate.ENDING_TYPES[generate.ending_type_for_slot("2026-12-17T08:30")]["label"]
        in recent_text,
        True,
    )
    # 冒頭の入店音（door_bell）は、冒頭にベルが無ければ置く。
    entrance_se, entrance_added = generate.ensure_entrance_sequence(
        exit_lines, [{"t": 1705.2, "sound": "coffee_brew"}], 1800.0
    )
    check("整形は冒頭に入店音を置く", entrance_added, 1)
    check(
        "整形は入店音を最初の台詞より前へ置く",
        [item["sound"] for item in entrance_se if item["t"] < 1742.8],
        ["door_bell", "coffee_brew"],
    )
    _, entrance_skip = generate.ensure_entrance_sequence(
        exit_lines, [{"t": 5.0, "sound": "door_bell"}], 1800.0
    )
    check("整形は冒頭に既存の入店音があれば足さない", entrance_skip, 0)

    # 合図になっていない入店ベルを落とす（冒頭は残す）。
    bell_lines = [{"t": 0.0, "speaker_id": "a", "text": "こんにちは。"}]
    bell_se = [
        {"t": 20.0, "sound": "door_bell"},
        {"t": 300.0, "sound": "door_bell"},
        {"t": 400.0, "sound": "cup_put"},
    ]
    bell_kept, bell_dropped = generate.prune_stray_door_bells(bell_lines, bell_se)
    check("整形は合図になっていないベルを落とす", bell_dropped, 1)
    check(
        "整形は冒頭のベルと気配を残す",
        [(item["t"], item["sound"]) for item in bell_kept],
        [(20.0, "door_bell"), (400.0, "cup_put")],
    )

    # 追記の目標は「整形で削られるぶん」を見越して上に取る（`top_up_goal()`）。
    # smoke-37 は 207 行まで追記したあと整形で 197 行になり、目標 200 を割ったまま
    # 全体の作り直しへ進んで 102 行まで落ちた。
    check("追記の目標は余裕を足す", generate.top_up_goal(200, 240), 212)
    check("追記の目標は上限で頭打ち", generate.top_up_goal(30, 32), 32)
    check(
        "追記の目標は下限を割らない",
        generate.top_up_goal(4, 14) >= 4,
        True,
    )

    original_top_up = generate.top_up_script
    fill_calls: list[int] = []
    fill_goals: list[int] = []
    fill_caps: list[int | None] = []
    fill_grow = [30]
    validated: list[int] = []
    # 追記のテスト用の台詞。近い間隔の言い直し（`trim_near_duplicates`）に
    # 落とされないよう、12 種類の文を順に使う。
    fill_texts = (
        "窓の外は静かで、遠くに電車の音が聞こえます。",
        "カップの縁から湯気がゆっくり立ちのぼっていますね。",
        "昔の音楽の話になると、どうしても熱が入ってしまいます。",
        "昨日の夜はよく眠れなくて、朝が早かったんです。",
        "本棚の奥にしまった写真のことを思い出しました。",
        "雨の日の匂いというのは、なぜか落ち着きますよね。",
        "この席は照明がちょうどよくて、長居したくなります。",
        "手帳の書き方を変えてから、予定を忘れなくなりました。",
        "旅先で食べた料理の味が、今でも忘れられません。",
        "温かい飲み物のありがたさが、この頃は身にしみます。",
        "店の角に置かれた鉢植えが、少しずつ大きくなりました。",
        "古い時計の針の音が、部屋の静けさを引き立てています。",
    )

    def fill_text(index: int) -> str:
        return f"{fill_texts[index % len(fill_texts)]}（{index}）"

    # 追記側は既存の台詞と別の文にする（同じ時刻帯に重なるため）。
    append_texts = (
        "棚の上のレコードは、子どもの頃の記憶につながっています。",
        "店員さんが豆を挽く音が、カウンターの向こうから届きます。",
        "帰り道に寄る公園のベンチは、意外と居心地がいいんです。",
        "友人から借りた小説の続きが、どうしても気になっています。",
        "上着を出すか迷うくらい、朝晩の気温が下がりました。",
        "写真を撮るのが好きな人は、光の向きをよく見ていますね。",
        "電車の待ち時間に読む短い記事が、ちょうどいい気分転換になります。",
        "机の引き出しから出てきた切符が、旅の記録を思い出させます。",
        "夜更けの通りは車の数も少なくて、歩いていて気持ちがいいです。",
        "甘いものを控えているのに、ショーケースの前で足が止まります。",
        "植物に水をやる時間は、一日の中で静かなひとときです。",
        "手紙を書くのは久しぶりで、言葉を選ぶのに時間がかかります。",
    )

    def append_text(index: int) -> str:
        return f"{append_texts[index % len(append_texts)]}（{index}）"

    def fake_fill_top_up(
        meta_: dict,
        duration: float,
        min_lines: int,
        max_lines: int,
        model: str,
        api_key: str,
        rounds: int = generate.TOP_UP_ROUNDS,
        profile: str = "normal",
        max_add: int | None = None,
    ) -> dict:
        fill_goals.append(int(min_lines))
        fill_caps.append(max_add)
        grow = fill_grow[0]
        fill_calls.append(grow)
        out = dict(meta_)
        out["lines"] = list(meta_.get("lines") or []) + [
            {
                "t": round(1200.0 + index * 5, 2),
                "speaker_id": "young_man" if index % 2 == 0 else "calm_woman",
                "text": append_text(index),
            }
            for index in range(grow)
        ]
        return out

    def tall_meta(count: int, duration: float = 1800.0) -> dict:
        # 追記のモックが後ろ（1200 秒〜）へ交互に足せるよう、冒頭 65% に収める。
        step = duration * 0.65 / (count + 1)
        return {
            "sceneNote": "夕方のカフェ",
            "cast": ["young_man", "calm_woman"],
            "lines": [
                {
                    "t": round(step * (index + 1), 2),
                    "speaker_id": "young_man" if index % 2 == 0 else "calm_woman",
                    "text": fill_text(index),
                }
                for index in range(count)
            ],
            "se": [],
        }

    def fake_validate(meta_: dict) -> dict:
        validated.append(1)
        return meta_

    try:
        generate.top_up_script = fake_fill_top_up  # type: ignore[assignment]
        # 1) 追記で目標に届いたら 1 周で止める
        thick, added_lines = generate.fill_line_gaps(
            tall_meta(190), 1800.0, 200, 240, "model", "key", validate=fake_validate
        )
        check("追記の目標は整形ぶんを上乗せ", fill_goals[0], 212)
        check(
            "追記の上限は目標の割合ぶん",
            fill_caps[0],
            int(round(generate.top_up_goal(200, 240) * generate.TOP_UP_MAX_SHARE)),
        )
        check(
            "追記の上限は本体の 80% より低い",
            generate.TOP_UP_MAX_SHARE <= 0.5,
            True,
        )
        check("追記で届いたら 1 周で止める", len(fill_calls), 1)
        check("追記で足した行数を返す", added_lines, 30)
        check("追記のあとは保存・検証する", len(validated), 1)
        check("追記で厚くなった台本を返す", len(thick["lines"]), 220)
        # 2) 届かなければ 2 周目を回す（`TOP_UP_PASSES`）
        fill_calls.clear()
        fill_goals.clear()
        fill_caps.clear()
        validated.clear()
        fill_grow[0] = 4
        generate.fill_line_gaps(
            tall_meta(190), 1800.0, 200, 240, "model", "key", validate=fake_validate
        )
        check("届かないときは 2 周目を回す", len(fill_calls), 2)
        check("2 周目の目標も同じ", fill_goals[-1], 212)
        check(
            "2 周目の追記上限は残りぶん",
            fill_caps[-1],
            int(round(generate.top_up_goal(200, 240) * generate.TOP_UP_MAX_SHARE)) - 4,
        )
        # 3) 薄すぎる生成本体は、追記より作り直しを優先する
        check("本体 39 行は作り直しを優先", generate.thin_raw_needs_rebuild(39, 200, 1, 2), True)
        check("本体 120 行は追記してよい", generate.thin_raw_needs_rebuild(120, 200, 1, 2), False)
        check("最終試行は追記を許す", generate.thin_raw_needs_rebuild(39, 200, 2, 2), False)
        check("本体 39 行は目安の 50% 未満", generate.TOP_UP_MIN_RAW_RATIO, 0.5)
        # 3b) 生成本体が目安の半分未満の枠は、追記の上限を目標まで広げる。
        # 最後の試行で半分の上限（目標 212 行の 106 行）のままだと、整形で
        # 減ったあとに「ほぼ無音」の下限 155 行へ届かない（実測 2026-12-15:
        # 本体 68 行 + 追記 106 行 → 整形 26 行減で 148 行＝公開できなかった）。
        goal_thick = generate.top_up_goal(200, 240)
        share_thick = int(round(goal_thick * generate.TOP_UP_MAX_SHARE))
        check(
            "薄い本体は追記の上限を目標まで広げる",
            generate.top_up_max_add(68, goal_thick, 200),
            goal_thick - 68,
        )
        check(
            "厚い本体の追記上限は目標の割合ぶん",
            generate.top_up_max_add(190, goal_thick, 200),
            share_thick,
        )
        check(
            "深夜の薄い本体も目標まで追記できる",
            generate.top_up_max_add(60, generate.top_up_goal(164, 200), 164),
            generate.top_up_goal(164, 200) - 60,
        )
        check(
            "薄い本体の上限は下限 155 行を超える",
            68 + generate.top_up_max_add(68, goal_thick, 200) >= 155,
            True,
        )
        check(
            "厚い本体の上限は 190 行に半分を足すだけ",
            190 + generate.top_up_max_add(190, goal_thick, 200),
            190 + share_thick,
        )
        # 実際の `fill_line_gaps()` にも薄い本体の上限が渡る
        fill_calls.clear()
        fill_goals.clear()
        fill_caps.clear()
        fill_grow[0] = 30
        generate.fill_line_gaps(tall_meta(68), 1800.0, 200, 240, "model", "key")
        check("薄い台本は上限を目標まで広げて追記する", fill_caps[0], goal_thick - 68)
        # 3) もう十分に厚ければ追記を呼ばない（整形だけ通す）
        fill_calls.clear()
        fill_grow[0] = 30
        generate.fill_line_gaps(tall_meta(240), 1800.0, 200, 240, "model", "key")
        check("厚い台本は追記を呼ばない", len(fill_calls), 0)
        # 4) 呼び出しの確保枠が無ければ 2 周目は回さない
        fill_calls.clear()
        os.environ["GEMINI_SLOT_MAX_CALLS"] = "1"
        generate.reset_gemini_usage()
        generate.touch_gemini_model("gemini-3.5-flash-lite")
        generate.fill_line_gaps(tall_meta(190), 1800.0, 200, 240, "model", "key")
        check("確保枠が無ければ 2 周目を回さない", len(fill_calls), 1)
    finally:
        generate.top_up_script = original_top_up  # type: ignore[assignment]
        os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
        generate.reset_gemini_usage()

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

    # 疎通確認（ping）は一時的な 5xx で諦めない（2026-12-07T22:00 の 503 対策）。
    # 以前は 1 回で落ちていたため、self-check 直後の 1 発で枠が止まった。
    original_http = generate.http_json
    original_sleep = generate.time.sleep
    calls = []

    def flaky_ping_http(*_args, **_kwargs) -> dict:
        calls.append(1)
        if len(calls) == 1:
            raise generate.ApiError(503, "unavailable")
        return {"modelVersion": "v1"}

    try:
        generate.http_json = flaky_ping_http  # type: ignore[assignment]
        generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
        version = generate.ping_gemini("model", "key")
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
        generate.time.sleep = original_sleep  # type: ignore[assignment]
    check("ping retries 503", version, "v1")
    check("ping retry calls", len(calls), 2)

    # 404（モデル廃止）は再試行しても直らないので即座に候補へ回す
    calls = []

    def missing_ping_http(*_args, **_kwargs) -> dict:
        calls.append(1)
        raise generate.ApiError(404, "no longer available")

    try:
        generate.http_json = missing_ping_http  # type: ignore[assignment]
        generate.ping_gemini("model", "key")
        ping_code = "none"
    except generate.GenerateError as err:
        ping_code = err.code
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
    check("ping 404 not retried", ping_code, "gemini_model_not_found")
    check("ping 404 calls", len(calls), 1)

    # 高需要（503 UNAVAILABLE）でも代替モデルへ回る（2026-12-07T22:00 の対策）。
    # self-check は通ったのに生成で落ちた＝モデル単位の障害なので、別モデルで救う。
    env_backup = generate.os.environ.get("GEMINI_MODEL_FALLBACKS")
    generate.os.environ["GEMINI_MODEL_FALLBACKS"] = "model-b, model-c, model-b"
    try:
        check(
            "model chain",
            generate.gemini_model_chain("model-a"),
            ("model-a", "model-b", "model-c"),
        )
        generate._MODEL_SWITCHES.clear()
        tried: list[str] = []

        def high_demand_http(url: str, **_kwargs) -> dict:
            tried.append(url)
            if "/model-a:" in url:
                raise generate.ApiError(503, "high demand")
            return {"modelVersion": "v2"}

        try:
            generate.http_json = high_demand_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            probed, probed_version = generate.probe_gemini_model("model-a", "key")
            switches = dict(generate._MODEL_SWITCHES)
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("probe 503 falls back", (probed, probed_version), ("model-b", "v2"))
        check("probe 503 retries first", len([url for url in tried if "/model-a:" in url]), 3)
        check("probe records switch", switches.get("model-a"), "model-b")

        # 生成中に 503 が続いた場合も切り替えて続行し、以後は切り替え先を優先する
        generate._MODEL_SWITCHES.clear()
        seen_models: list[str] = []

        def switch_http(url: str, **_kwargs) -> dict:
            name = url.split("/models/")[1].split(":")[0]
            seen_models.append(name)
            if name == "model-a":
                raise generate.ApiError(503, "high demand")
            return {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]}

        try:
            generate.http_json = switch_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            _data, used = generate.call_gemini_any("prompt", "model-a", "key")
            _data2, used_again = generate.call_gemini_any("prompt", "model-a", "key")
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("call 503 switches model", used, "model-b")
        check("call 503 remembers switch", used_again, "model-b")
        check("call 503 pings primary once", seen_models.count("model-a"), 3)

        # キー不正（403）はモデルを変えても直らないので切り替えない（無駄打ちしない）
        generate._MODEL_SWITCHES.clear()
        unauthorized_calls: list[str] = []

        def unauthorized_http(url: str, **_kwargs) -> dict:
            unauthorized_calls.append(url)
            raise generate.ApiError(403, "bad key")

        try:
            generate.http_json = unauthorized_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            generate.call_gemini_any("prompt", "model-a", "key")
            unauthorized_code = "none"
        except generate.GenerateError as err:
            unauthorized_code = err.code
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("call 403 does not switch", unauthorized_code, "gemini_unauthorized")
        check("call 403 single request", len(unauthorized_calls), 1)

        # Gemma は responseMimeType を無視して JSON 以外を返すことがある。JSON 不正は
        # 同じモデルで諦めず、次の候補へ回す（Gemini 系の JSON 不正は従来どおり即失敗）。
        generate._MODEL_SWITCHES.clear()
        generate.reset_gemini_usage()
        gemma_calls: list[str] = []

        def gemma_json_http(url: str, **_kwargs) -> dict:
            name = url.split("/models/")[1].split(":")[0]
            gemma_calls.append(name)
            if name == "gemma-4-26b-a4b-it":
                return {
                    "candidates": [
                        {"content": {"parts": [{"text": "Here is the script (not json)"}]}}
                    ]
                }
            return {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]}

        try:
            generate.http_json = gemma_json_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            _data, gemma_used = generate.call_gemini_any(
                "prompt", "gemma-4-26b-a4b-it", "key"
            )
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("gemma invalid json falls back to next model", gemma_used, "model-b")
        check(
            "gemma invalid json retries then switches",
            gemma_calls,
            ["gemma-4-26b-a4b-it"] * 3 + ["model-b"],
        )

        # 全モデルが 503（高需要）のときは、少し待って同じ並びをやり直す
        # （2026-12-22T01:02 は 4 モデルすべて 503 で、約 2 分で諦めて枠を落とした）。
        generate._MODEL_SWITCHES.clear()
        generate.reset_gemini_usage()
        outage_calls: list[str] = []
        outage_sleeps: list[float] = []

        def outage_http(url: str, **_kwargs) -> dict:
            name = url.split("/models/")[1].split(":")[0]
            outage_calls.append(name)
            # 1 周目（3 モデル × 3 回 = 9 呼び出し）はすべて 503、2 周目の先頭で通す
            if len(outage_calls) <= 9:
                raise generate.ApiError(503, "This model is currently experiencing high demand")
            return {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]}

        try:
            generate.http_json = outage_http  # type: ignore[assignment]
            generate.time.sleep = lambda seconds: outage_sleeps.append(float(seconds))  # type: ignore[assignment]
            _data, outage_used = generate.call_gemini_any("prompt", "model-a", "key")
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("outage retries chain and succeeds", outage_used, "model-a")
        check(
            "outage first round hits every model 3 times",
            outage_calls[:9],
            ["model-a"] * 3 + ["model-b"] * 3 + ["model-c"] * 3,
        )
        check("outage second round calls", len(outage_calls), 10)
        check("outage waits 30s before retry", 30.0 in outage_sleeps, True)

        # 予算が待ち時間より少なければ待たずに諦める（時間を使い切らない）
        generate._MODEL_SWITCHES.clear()
        generate.reset_gemini_usage()
        budget_outage_calls: list[str] = []
        budget_outage_sleeps: list[float] = []

        def budget_outage_http(url: str, **_kwargs) -> dict:
            budget_outage_calls.append(url)
            raise generate.ApiError(503, "high demand")

        try:
            generate.http_json = budget_outage_http  # type: ignore[assignment]
            generate.time.sleep = lambda seconds: budget_outage_sleeps.append(float(seconds))  # type: ignore[assignment]
            generate.start_gemini_budget(10.0)
            try:
                generate.call_gemini_any("prompt", "model-a", "key")
                budget_outage_code = "none"
            except generate.GenerateError as err:
                budget_outage_code = err.code
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
            generate.reset_gemini_budget()
        check("outage short budget fails with last code", budget_outage_code, "gemini_http_503")
        check("outage short budget does not wait 30s", 30.0 in budget_outage_sleeps, False)
        check("outage short budget single round", len(budget_outage_calls), 9)

        # `GEMINI_OUTAGE_WAIT_SEC=0` なら待ち直さない（待ちたくないときの逃げ道）
        generate._MODEL_SWITCHES.clear()
        generate.reset_gemini_usage()
        disabled_calls: list[str] = []
        previous_outage = generate.os.environ.get("GEMINI_OUTAGE_WAIT_SEC")
        generate.os.environ["GEMINI_OUTAGE_WAIT_SEC"] = "0"

        def disabled_outage_http(url: str, **_kwargs) -> dict:
            disabled_calls.append(url)
            raise generate.ApiError(503, "high demand")

        try:
            generate.http_json = disabled_outage_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            try:
                generate.call_gemini_any("prompt", "model-a", "key")
                disabled_code = "none"
            except generate.GenerateError as err:
                disabled_code = err.code
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
            if previous_outage is None:
                generate.os.environ.pop("GEMINI_OUTAGE_WAIT_SEC", None)
            else:
                generate.os.environ["GEMINI_OUTAGE_WAIT_SEC"] = previous_outage
        check("outage wait can be disabled", disabled_code, "gemini_http_503")
        check("outage wait disabled single round", len(disabled_calls), 9)

        # 外側のやり直しは二重に待たない（`全モデルで失敗` の 5xx だけを対象にする）
        check(
            "outage exhausted detects all-model 5xx",
            generate.gemini_outage_exhausted(
                generate.GenerateError(
                    "gemini_http_503", "全モデルで失敗（model-a / model-b）: 503 high demand"
                )
            ),
            True,
        )
        check(
            "outage exhausted ignores single model failure",
            generate.gemini_outage_exhausted(
                generate.GenerateError("gemini_http_503", "503 high demand")
            ),
            False,
        )

        # 22:00 の再現: 3.5-flash-lite が 503 UNAVAILABLE でも、分割生成の全範囲を
        # 代替モデルで作り切る（以前は 4 範囲すべてが落ちて枠ごと失敗した）。
        generate._MODEL_SWITCHES.clear()
        seen_models = []
        body = (
            '{"sceneNote": "静かな夜のカフェ", "cast": ["a"],'
            ' "attributes": {"a": "常連"}, "lines": ['
            + ",".join(
                '{"t": %d, "speaker_id": "a", "text": "……。"}' % index
                for index in range(150)
            )
            + "], \"se\": []}"
        )

        def demand_http(url: str, **_kwargs) -> dict:
            name = url.split("/models/")[1].split(":")[0]
            seen_models.append(name)
            if name == "model-a":
                raise generate.ApiError(503, "high demand")
            return {"candidates": [{"content": {"parts": [{"text": body}]}}]}

        try:
            generate.http_json = demand_http  # type: ignore[assignment]
            generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
            recovered = generate.generate_raw_meta("prompt", "model-a", "key", 3600)
        finally:
            generate.http_json = original_http  # type: ignore[assignment]
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check("503 recovery keeps all chunks", len(recovered["lines"]), 600)
        check("503 recovery hits primary", seen_models.count("model-a"), 3)
        check("503 recovery uses fallback for rest", seen_models.count("model-b"), 4)
    finally:
        if env_backup is None:
            generate.os.environ.pop("GEMINI_MODEL_FALLBACKS", None)
        else:
            generate.os.environ["GEMINI_MODEL_FALLBACKS"] = env_backup
        generate._MODEL_SWITCHES.clear()

    # 応答が返らない（読み取りタイムアウト・接続断）は `ApiError` に寄せる。
    # 生の TimeoutError のままだと GenerateError 系の except をすり抜け、D1 も Discord も
    # 更新されないまま run が落ちた（2026-12-08T10:00。15 分 49 秒で枠ごと失敗）。
    original_urlopen = generate.urllib.request.urlopen

    def stub_urlopen(exc: BaseException):
        def _open(*_args, **_kwargs):
            raise exc

        return _open

    for label, exc, expected in (
        ("read timeout", TimeoutError("The read operation timed out"), generate.HTTP_STATUS_TIMEOUT),
        (
            "connect timeout",
            generate.urllib.error.URLError(TimeoutError("timed out")),
            generate.HTTP_STATUS_TIMEOUT,
        ),
        ("connection reset", ConnectionResetError("reset by peer"), generate.HTTP_STATUS_NETWORK),
    ):
        try:
            generate.urllib.request.urlopen = stub_urlopen(exc)  # type: ignore[assignment]
            status = "none"
            try:
                generate.http_json("https://example.test/models/x:generateContent", timeout=1.0)
            except generate.ApiError as err:
                status = err.status
        finally:
            generate.urllib.request.urlopen = original_urlopen  # type: ignore[assignment]
        check(f"{label} is ApiError", status, expected)

    # 応答なしは同じモデルで粘らない（900 秒 × 3 回の待ちで枠を落とさない）。
    original_http = generate.http_json
    original_sleep = generate.time.sleep
    stall_calls: list[int] = []

    def stall_http(*_args, **_kwargs) -> dict:
        stall_calls.append(1)
        raise generate.ApiError(generate.HTTP_STATUS_TIMEOUT, "応答が 300 秒返りませんでした")

    try:
        generate.http_json = stall_http  # type: ignore[assignment]
        generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
        stall_code = "none"
        try:
            generate.call_gemini("prompt", "model", "key")
        except generate.GenerateError as err:
            stall_code = err.code
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
        generate.time.sleep = original_sleep  # type: ignore[assignment]
    check("timeout code", stall_code, "gemini_timeout")
    check("timeout not retried on same model", len(stall_calls), 1)

    # 応答なしでも代替モデルへ回れば枠は作れる
    env_backup = generate.os.environ.get("GEMINI_MODEL_FALLBACKS")
    generate.os.environ["GEMINI_MODEL_FALLBACKS"] = "model-b"
    generate._MODEL_SWITCHES.clear()
    stall_seen: list[str] = []

    def stall_then_ok(url: str, **_kwargs) -> dict:
        name = url.split("/models/")[1].split(":")[0]
        stall_seen.append(name)
        if name == "model-a":
            raise generate.ApiError(generate.HTTP_STATUS_TIMEOUT, "応答なし")
        return {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]}

    try:
        generate.http_json = stall_then_ok  # type: ignore[assignment]
        generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
        _data, stall_used = generate.call_gemini_any("prompt", "model-a", "key")
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
        generate.time.sleep = original_sleep  # type: ignore[assignment]
        if env_backup is None:
            generate.os.environ.pop("GEMINI_MODEL_FALLBACKS", None)
        else:
            generate.os.environ["GEMINI_MODEL_FALLBACKS"] = env_backup
        generate._MODEL_SWITCHES.clear()
    check("timeout falls back to next model", stall_used, "model-b")
    check("timeout tries each model once", stall_seen, ["model-a", "model-b"])

    # 生成フェーズの予算を超えたら、待たずに gemini_timeout で落とす（:25 の再試行に回す）
    original_monotonic = generate.time.monotonic
    clock = [1000.0]
    budget_calls: list[int] = []

    def budget_http(*_args, **_kwargs) -> dict:
        budget_calls.append(1)
        return {"candidates": [{"content": {"parts": [{"text": '{"lines": []}'}]}}]}

    try:
        generate.time.monotonic = lambda: clock[0]  # type: ignore[assignment]
        generate.http_json = budget_http  # type: ignore[assignment]
        generate.time.sleep = lambda _seconds: None  # type: ignore[assignment]
        generate.start_gemini_budget(60.0)
        left_at_start = generate.gemini_budget_left()
        clock[0] += 61.0
        budget_code = "none"
        try:
            generate.call_gemini("prompt", "model", "key")
        except generate.GenerateError as err:
            budget_code = err.code
    finally:
        generate.time.monotonic = original_monotonic  # type: ignore[assignment]
        generate.http_json = original_http  # type: ignore[assignment]
        generate.time.sleep = original_sleep  # type: ignore[assignment]
        generate.reset_gemini_budget()
    check("budget counts down", 0 < (left_at_start or 0) <= 60, True)
    check("budget exhausted code", budget_code, "gemini_timeout")
    check("budget exhausted sends nothing", len(budget_calls), 0)
    check("budget reset", generate.gemini_budget_left(), None)

    # 想定外の例外でも枠を failed にして終わる（main の except Exception が使う経路）
    class FakeApi:
        def __init__(self) -> None:
            self.posts: list[tuple[str, dict]] = []

        def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
            self.posts.append((endpoint, payload))
            return {"ok": True}

    fake_api = FakeApi()
    fail_args = generate.parse_args([])
    fail_args.no_notify = True
    fail_code = generate.handle_failure(
        fail_args,
        fake_api,  # type: ignore[arg-type]
        "2026-12-08T10:00",
        generate.GenerateError("unexpected_error", "TimeoutError: The read operation timed out"),
    )
    check("unexpected failure exit", fail_code, 1)
    check(
        "unexpected failure marks slot",
        (fake_api.posts[0][0], fake_api.posts[0][1].get("status")),
        ("complete-slot", "failed"),
    )
    unexpected_alert = generate.build_alert_message(
        "2026-12-08T10:00",
        generate.GenerateError("unexpected_error", "TimeoutError: read timed out"),
        "error",
        False,
        "",
    )
    check("unexpected alert shows reason", "想定外のエラー" in unexpected_alert, True)
    check("unexpected alert hides traceback", "Traceback" in unexpected_alert, False)
    # 失敗の理由も complete-slot へ送る（失敗時は R2 のログを上げないので、
    # これが無いと D1 には 1 語の code しか残らない）。
    check(
        "unexpected failure keeps the reason",
        "TimeoutError" in str(fake_api.posts[0][1].get("errorDetail") or ""),
        True,
    )
    # quality_blocked は「どの検査で落ちたか」まで通知に出す（2026-12-14 の 20:00 は
    # code だけで 3 回続けて止まり、原因は Actions のログを開くまで分からなかった）。
    quality_alert = generate.build_alert_message(
        "2026-12-14T20:00",
        generate.GenerateError(
            "quality_blocked",
            "t=0 から 21 行、隣の行と話題がつながっていない（1〜2 行おきに別の話題へ飛んでいる）",
        ),
        "error",
        False,
        "",
    )
    check("quality alert shows the blocker", "隣の行と話題がつながっていない" in quality_alert, True)
    check("quality alert keeps the code", "quality_blocked" in quality_alert, True)

    # quality_blocked は「その枠だけが落ちた」失敗。D1 に failed を書けたら
    # ワークフローへ QUALITY_BLOCKED=1 を渡し、失敗直後でも次の未生成枠へ連鎖させる。
    # 他の失敗・dry-run・D1 へ書けない場合は渡さない（同じ失敗を繰り返さない）。
    class BrokenApi(FakeApi):
        def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
            raise RuntimeError("D1 unavailable")

    with tempfile.TemporaryDirectory(prefix="check-env-") as env_dir:
        env_file = Path(env_dir) / "github_env"
        env_file.write_text("", encoding="utf-8")
        gh_env_backup = generate.os.environ.get("GITHUB_ENV")
        generate.os.environ["GITHUB_ENV"] = str(env_file)
        try:
            quality_api = FakeApi()
            quality_args = generate.parse_args([])
            quality_args.no_notify = True
            quality_code = generate.handle_failure(
                quality_args,
                quality_api,  # type: ignore[arg-type]
                "2026-12-14T20:00",
                generate.GenerateError("quality_blocked", "散らばり"),
            )
            check("quality_blocked failure exit", quality_code, 1)
            check(
                "quality_blocked marks slot failed",
                quality_api.posts[0][1].get("errorCode"),
                "quality_blocked",
            )
            check(
                "quality_blocked tells workflow to keep chaining",
                "QUALITY_BLOCKED=1" in env_file.read_text(encoding="utf-8"),
                True,
            )

            env_file.write_text("", encoding="utf-8")
            other_args = generate.parse_args([])
            other_args.no_notify = True
            generate.handle_failure(
                other_args,
                FakeApi(),  # type: ignore[arg-type]
                "2026-12-14T20:00",
                generate.GenerateError("tts_failed", "engine down"),
            )
            check(
                "other failure does not tell workflow to chain",
                "QUALITY_BLOCKED" in env_file.read_text(encoding="utf-8"),
                False,
            )

            env_file.write_text("", encoding="utf-8")
            dry_args = generate.parse_args(["--dry-run"])
            dry_args.no_notify = True
            generate.handle_failure(
                dry_args,
                FakeApi(),  # type: ignore[arg-type]
                "2026-12-14T20:00",
                generate.GenerateError("quality_blocked", "散らばり"),
            )
            check(
                "dry-run does not tell workflow to chain",
                "QUALITY_BLOCKED" in env_file.read_text(encoding="utf-8"),
                False,
            )

            env_file.write_text("", encoding="utf-8")
            broken_args = generate.parse_args([])
            broken_args.no_notify = True
            generate.handle_failure(
                broken_args,
                BrokenApi(),  # type: ignore[arg-type]
                "2026-12-14T20:00",
                generate.GenerateError("quality_blocked", "散らばり"),
            )
            check(
                "unrecorded failure does not tell workflow to chain",
                "QUALITY_BLOCKED" in env_file.read_text(encoding="utf-8"),
                False,
            )
        finally:
            if gh_env_backup is None:
                generate.os.environ.pop("GITHUB_ENV", None)
            else:
                generate.os.environ["GITHUB_ENV"] = gh_env_backup

    # プールの全モデルが日次上限に達したときだけ「臨時休業」へ切り替える
    # （1 モデル尽きても他で生成を続けるので、その場合は handle_failure まで来ない）
    quota_api = FakeApi()
    quota_args = generate.parse_args([])
    quota_args.no_notify = True
    quota_fail_code = generate.handle_failure(
        quota_args,
        quota_api,  # type: ignore[arg-type]
        "2026-12-08T10:00",
        generate.GenerateError(
            "gemini_quota_day",
            "全モデルが日次上限に達しました（gemini-3.5-flash-lite / gemini-3.1-flash-lite）",
        ),
    )
    maintenance = [
        payload.get("updates") or {}
        for endpoint, payload in quota_api.posts
        if endpoint == "system-config"
    ]
    check("daily quota failure exit", quota_fail_code, 1)
    check("daily quota stops the public page", len(maintenance), 1)
    check(
        "daily quota sets maintenance_mode",
        (maintenance[0].get("maintenance_mode") if maintenance else None),
        "true",
    )
    # 生成の停止は generation_hold_until（期限つき）。人の停止キー generation_paused は
    # 自動停止では書かない（管理画面の「自動生成を止める」専用）。
    check(
        "daily quota holds generation with an expiry",
        (
            maintenance[0].get("generation_hold_until")
            if maintenance
            else None
        ),
        (maintenance[0].get("maintenance_until") if maintenance else None),
    )
    check(
        "daily quota leaves generation_paused alone",
        "generation_paused" in (maintenance[0] if maintenance else {}),
        False,
    )

    # Gemini の日次クォータ日は PT（America/Los_Angeles）。JST で数えると 17:00 JST
    # （= PT 深夜）をまたいで別の日になり、日次上限の判定が実行時刻でずれる。
    # 冬時間（PST, UTC-8）と夏時間（PDT, UTC-7）、DST 切替の前後を固定する。
    utc = datetime.timezone.utc
    pt_cases = (
        # JST 2026-12-15 05:26（PT 2026-12-14 21:26）はまだ 12-14
        (datetime.datetime(2026, 12, 15, 5, 26, tzinfo=utc), "2026-12-14"),
        (datetime.datetime(2026, 12, 15, 7, 59, 59, tzinfo=utc), "2026-12-14"),
        (datetime.datetime(2026, 12, 15, 8, 0, 0, tzinfo=utc), "2026-12-15"),
        # JST 17:00 をまたいでも同じ PT 日付
        (datetime.datetime(2026, 12, 15, 8, 30, 0, tzinfo=utc), "2026-12-15"),
        # 夏時間は 07:00 UTC が PT 深夜
        (datetime.datetime(2026, 7, 15, 6, 59, 59, tzinfo=utc), "2026-07-14"),
        (datetime.datetime(2026, 7, 15, 7, 0, 0, tzinfo=utc), "2026-07-15"),
        # 春の DST 入り（2026-03-08 10:00 UTC）後
        (datetime.datetime(2026, 3, 9, 6, 59, 59, tzinfo=utc), "2026-03-08"),
        (datetime.datetime(2026, 3, 9, 7, 0, 0, tzinfo=utc), "2026-03-09"),
        # 秋の DST 明け（2026-11-01 09:00 UTC）後
        (datetime.datetime(2026, 11, 1, 8, 59, 59, tzinfo=utc), "2026-11-01"),
        (datetime.datetime(2026, 11, 2, 7, 59, 59, tzinfo=utc), "2026-11-01"),
        (datetime.datetime(2026, 11, 2, 8, 0, 0, tzinfo=utc), "2026-11-02"),
    )
    for moment, expected in pt_cases:
        check(
            f"pacific_date_key {moment.isoformat()}",
            generate.pacific_date_key(moment),
            expected,
        )
    check("pacific_date_key now is YYYY-MM-DD", bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", generate.pacific_date_key())), True)

    # 次に明けるのは次の PT 深夜 + 15 分（冬 08:15 UTC / 夏 07:15 UTC）
    reset_cases = (
        (
            datetime.datetime(2026, 12, 15, 5, 26, tzinfo=utc),
            "2026-12-15T08:15:00Z",
        ),
        (
            datetime.datetime(2026, 12, 15, 8, 15, tzinfo=utc),
            "2026-12-16T08:15:00Z",
        ),
        (
            datetime.datetime(2026, 7, 15, 5, 0, tzinfo=utc),
            "2026-07-15T07:15:00Z",
        ),
        # 春の DST 切替日: 翌日は夏時間なので 07:15 UTC
        (
            datetime.datetime(2026, 3, 8, 9, 0, tzinfo=utc),
            "2026-03-09T07:15:00Z",
        ),
        # 秋の DST 切替日: 翌日は冬時間なので 08:15 UTC
        (
            datetime.datetime(2026, 11, 1, 8, 30, tzinfo=utc),
            "2026-11-02T08:15:00Z",
        ),
    )
    for moment, expected in reset_cases:
        check(
            f"next_quota_reset_iso {moment.isoformat()}",
            generate.next_quota_reset_iso(moment.timestamp()),
            expected,
        )

    # 429 の本文から日次（PerDay）と毎分（PerMinute）を判別する。
    # 日次を毎分と読み違えると「待てば直る」と判断して同じ 429 を踏み直し、
    # 毎分を日次と読み違えると 1 時間で臨時休業にしてしまう。
    for detail, expected in (
        (
            '{"error":{"code":429,"details":[{"quotaId":"GenerateRequestsPerDay'
            'PerProjectPerModel-FreeTier"}]}}',
            "daily_quota",
        ),
        ("Quota exceeded: requests per day (free tier)", "daily_quota"),
        ("429 Daily Limit Exceeded", "daily_quota"),
        (
            '{"error":{"details":[{"quotaId":"GenerateRequestsPerMinute'
            'PerProjectPerModel-FreeTier"}]}}',
            "rate_limit",
        ),
        ("Resource has been exhausted (e.g. check quota).", "quota_unknown"),
    ):
        check(f"quota_kind → {expected}", generate.quota_kind(detail), expected)

    # 「ほぼ無音の枠」の判定（60 分枠の目安は 620 行、しきい値は 310 行）
    check("thin 28 lines", generate.is_thin_script(28, 3600), True)
    check("thin 60 lines", generate.is_thin_script(60, 3600), True)
    check("thin 309 lines", generate.is_thin_script(309, 3600), True)
    check("thin 310 lines", generate.is_thin_script(310, 3600), False)
    check("thin 320 lines", generate.is_thin_script(320, 3600), False)
    check("thin 600 lines", generate.is_thin_script(600, 3600), False)
    check("thin unknown count", generate.is_thin_script(None, 3600), False)
    check("thin zero duration", generate.is_thin_script(28, 0), False)
    # 深夜（quiet）はしきい値を 0.4 へ下げる（60 分の目安 620 行 -> 248 行）
    check("thin quiet 247 lines", generate.is_thin_script(247, 3600, "quiet"), True)
    check("thin quiet 248 lines", generate.is_thin_script(248, 3600, "quiet"), False)
    check("thin normal 248 lines", generate.is_thin_script(248, 3600), True)
    check("thin quiet 60 lines", generate.is_thin_script(60, 3600, "quiet"), True)

    # 枠の normal / quiet の決め方（環境変数 > timeOfDay > 枠の時刻）
    previous_profile = os.environ.pop("SCENE_PROFILE", None)
    try:
        check(
            "profile night timeOfDay",
            generate.scene_profile_for(
                {"slot": "2026-12-14T12:00", "timeOfDay": "night"}
            ),
            "quiet",
        )
        check(
            "profile daytime timeOfDay",
            generate.scene_profile_for(
                {"slot": "2026-12-14T23:30", "timeOfDay": "daytime"}
            ),
            "normal",
        )
        check(
            "profile from slot hour",
            generate.scene_profile_for({"slot": "2026-12-14T23:30"}),
            "quiet",
        )
        check(
            "profile config sceneProfile",
            generate.scene_profile_for(
                {"slot": "2026-12-14T12:00", "sceneProfile": "quiet"}
            ),
            "quiet",
        )
        check(
            "profile explicit config beats slot",
            generate.scene_profile_for(
                {"slot": "2026-12-14T23:30", "sceneProfile": "normal"}
            ),
            "normal",
        )
        os.environ["SCENE_PROFILE"] = "normal"
        check(
            "profile env beats night",
            generate.scene_profile_for(
                {"slot": "2026-12-14T23:30", "timeOfDay": "night"}
            ),
            "normal",
        )
    finally:
        if previous_profile is None:
            os.environ.pop("SCENE_PROFILE", None)
        else:
            os.environ["SCENE_PROFILE"] = previous_profile

    # 全モデルが使えなかったことは通知から分かり、JSON の生テキストは出さない
    alert = generate.build_alert_message(
        "2026-12-07T22:00",
        generate.GenerateError(
            "gemini_http_503",
            "全モデルで失敗（gemini-3.5-flash-lite / gemini-3.1-flash-lite）: 503 UNAVAILABLE",
        ),
        "error",
        False,
        "",
    )
    check("alert lists tried models", "gemini-3.1-flash-lite" in alert, True)
    plain = generate.build_alert_message(
        "2026-12-07T22:00",
        generate.GenerateError("gemini_invalid_json", '{"lines": [truncated'),
        "error",
        False,
        "",
    )
    check("alert hides raw json", "truncated" in plain, False)

    # 誤読の検出は本体では行わない（外部の比較プロジェクトが reading_issues へ書く）。
    # 生成バッチがモーラ照合を持たないことを、関数の不在で担保する。
    for name in ("readings_audit_findings", "notify_readings"):
        check(f"{name} is removed", hasattr(generate, name), False)

    # ---------------------------------------------------------------------
    # 無料枠の配分（GEMINI_MODEL_POOL）
    # 枠は「プロジェクト × モデル」単位。1 モデルに寄せると 1 日 200〜290 回に
    # なって 500 RPD のモデルでも余裕が消えるため、複数モデルへ巡回させて配る。
    # ---------------------------------------------------------------------
    os.environ.pop("GEMINI_MODEL_POOL", None)
    os.environ.pop("GEMINI_QUOTA_RATIO", None)
    generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()

    check("quota lite model", generate.model_quota("gemini-3.5-flash-lite")["rpd"], 500)
    check("quota flash model", generate.model_quota("gemini-3.8-flash")["rpd"], 20)
    check("quota unknown is conservative", generate.model_quota("unknown-model")["rpd"], 20)
    check("quota versioned name", generate.model_quota("gemini-3.5-flash-lite-001")["rpd"], 500)
    # 1 回の実行で日次上限の全部は使わない（安全マージン 25%）
    check("run cap keeps margin", generate.model_run_cap("gemini-3.5-flash-lite"), 375)
    check("run cap small model", generate.model_run_cap("gemini-3.8-flash"), 15)
    os.environ["GEMINI_QUOTA_RATIO"] = "0.5"
    check("quota ratio from env", generate.model_run_cap("gemini-3.5-flash-lite"), 250)
    os.environ.pop("GEMINI_QUOTA_RATIO", None)

    # 2026-12-22: 未使用の無料枠（Gemini 4 Hydrogen / 3.6 Flash / 3 Flash Preview /
    # Gemma 4 26B・31B）をフェイルセーフに追加した。プール（負担分散）には入れず、
    # 既定の代替チェーンの後ろに並べる（Gemma は JSON 不正を次の候補へ回す）。
    check("quota hydrogen model", generate.model_quota("gemini-4-hydrogen")["rpd"], 20)
    check(
        "quota gemma 26b model",
        generate.model_quota("gemma-4-26b-a4b-it"),
        {"rpm": 30, "tpm": 16_000, "rpd": 14_400},
    )
    check("quota gemma 31b model", generate.model_quota("gemma-4-31b-it")["rpd"], 14_400)
    check(
        "gemma models are recognized",
        (
            generate.is_gemma_model("gemma-4-26b-a4b-it"),
            generate.is_gemma_model("gemini-3.5-flash-lite"),
        ),
        (True, False),
    )
    saved_fallbacks = os.environ.pop("GEMINI_MODEL_FALLBACKS", None)
    try:
        default_chain = generate.gemini_model_chain("gemini-3.5-flash-lite")
    finally:
        if saved_fallbacks is not None:
            os.environ["GEMINI_MODEL_FALLBACKS"] = saved_fallbacks
    check(
        "default fallbacks keep lite first",
        default_chain[:3],
        ("gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-lite-latest"),
    )
    check(
        "default fallbacks include spare free-tier models",
        all(
            name in default_chain
            for name in (
                "gemini-3-flash-preview",
                "gemma-4-26b-a4b-it",
                "gemma-4-31b-it",
                "gemini-4-hydrogen",
                "gemini-3.6-flash",
            )
        ),
        True,
    )
    check(
        "default fallbacks skip retired 2.5 lite",
        "gemini-2.5-flash-lite" in default_chain,
        False,
    )

    check("pool empty by default", generate.gemini_model_pool(), ())
    check("pool disabled by default", generate.gemini_pool_enabled(), False)
    os.environ["GEMINI_MODEL_POOL"] = (
        "gemini-3.5-flash-lite, gemini-3.1-flash-lite,gemini-3.5-flash-lite"
    )
    check(
        "pool parses and dedupes",
        generate.gemini_model_pool(),
        ("gemini-3.5-flash-lite", "gemini-3.1-flash-lite"),
    )
    check("pool enabled", generate.gemini_pool_enabled(), True)
    # ワークフローは Variables 未設定でも 2 本プールを既定にするので、
    # 「1 モデルに戻す」手段（none）が効くことを固定する。
    for off_value in ("none", "NONE", "off", "-", "0", "false"):
        os.environ["GEMINI_MODEL_POOL"] = off_value
        check(f"pool off via {off_value!r}", generate.gemini_model_pool(), ())
    os.environ["GEMINI_MODEL_POOL"] = (
        "gemini-3.5-flash-lite, gemini-3.1-flash-lite,gemini-3.5-flash-lite"
    )

    # 巡回: 1 回成功するごとに次のモデルへ進む（同じモデルに連続で当たらない）
    generate.reset_gemini_pool_cursor()
    first = generate.gemini_call_chain("gemini-3.5-flash-lite")[0]
    generate.advance_gemini_pool(first)
    second = generate.gemini_call_chain("gemini-3.5-flash-lite")[0]
    generate.advance_gemini_pool(second)
    third = generate.gemini_call_chain("gemini-3.5-flash-lite")[0]
    check(
        "pool round robin",
        (first, second, third),
        ("gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"),
    )

    # 枠ごとに開始位置が交互になる（1 日の 48 本＝30 分ごとに 1 本を分単位の
    # キーで数えても 24:24 = 負担が完全に均等）。
    # 以前は sha256 の下位ビットで決めていたため、ある日の 48 枠が 30:18 に偏り、
    # 3.5-flash-lite だけ 1.5 倍使われた（実測 167 回 / 3.1 は 95 回）。
    starts = {"gemini-3.5-flash-lite": 0, "gemini-3.1-flash-lite": 0}
    for half in range(48):
        total = (half * 30 + (half % 2)) % (24 * 60)
        hour, minute = divmod(total, 60)
        generate.reset_gemini_pool_cursor(f"2026-12-08T{hour:02d}:{minute:02d}")
        starts[generate.gemini_call_chain("gemini-3.5-flash-lite")[0]] += 1
    check(
        "slots split evenly across pool",
        starts,
        {"gemini-3.5-flash-lite": 24, "gemini-3.1-flash-lite": 24},
    )

    # 同じ枠なら毎回同じ順（作り直しても再現できる）
    generate.reset_gemini_pool_cursor("2026-12-08T07:30")
    again = generate.gemini_call_chain("gemini-3.5-flash-lite")[0]
    generate.reset_gemini_pool_cursor("2026-12-08T07:30")
    check("same slot same start", generate.gemini_call_chain("gemini-3.5-flash-lite")[0], again)
    check("slot index", generate.slot_pool_index("2026-12-08T07:30"), 450)
    check("slot index is minute of day", generate.slot_pool_index("2026-12-08T07:07"), 427)
    check("slot index invalid", generate.slot_pool_index("nope"), None)

    # 疎通（self-check の 1 回）も巡回に参加させた状態で 1 日を回すと、
    # 48 枠 × 6 回（疎通 1 + 生成 5）がちょうど半々になる。
    generate.reset_gemini_usage()
    day_calls = {"gemini-3.5-flash-lite": 0, "gemini-3.1-flash-lite": 0}
    for half in range(48):
        hour, minute = divmod(half * 30, 60)
        generate.reset_gemini_pool_cursor(f"2026-12-08T{hour:02d}:{minute:02d}")
        for _ in range(6):
            used = generate.gemini_call_chain("gemini-3.5-flash-lite")[0]
            day_calls[used] += 1
            generate.advance_gemini_pool(used)
    check(
        "day split is even",
        day_calls,
        {"gemini-3.5-flash-lite": 144, "gemini-3.1-flash-lite": 144},
    )

    # 日次上限に当たったモデルは、その実行の候補から外れる
    generate.mark_model_exhausted("gemini-3.5-flash-lite", "429 PerDay")
    check(
        "exhausted model skipped",
        "gemini-3.5-flash-lite" in generate.gemini_call_chain("gemini-3.5-flash-lite"),
        False,
    )
    check("quota tight after exhaustion", generate.gemini_quota_tight(), True)

    # 同じモデルへの連続呼び出しは RPM から逆算した間隔を空ける（15 RPM → 4 秒）
    generate.reset_gemini_usage()
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    slept: list[float] = []
    original_sleep = generate.time.sleep
    generate.time.sleep = lambda sec: slept.append(sec)  # type: ignore[assignment]
    try:
        generate.pace_gemini_model("gemini-3.5-flash-lite")
        generate.pace_gemini_model("gemini-3.1-flash-lite")  # 別モデルは待たない
    finally:
        generate.time.sleep = original_sleep  # type: ignore[assignment]
    check("pace waits on same model", len(slept), 1)
    check("pace uses rpm interval", round(slept[0]) if slept else 0, 4)

    # Gemma は TPM が 16K と小さいので、RPM から逆算した 2 秒ではなく 60 秒待つ
    generate.reset_gemini_usage()
    generate.touch_gemini_model("gemma-4-26b-a4b-it")
    gemma_slept: list[float] = []
    original_sleep = generate.time.sleep
    generate.time.sleep = lambda sec: gemma_slept.append(sec)  # type: ignore[assignment]
    try:
        generate.pace_gemini_model("gemma-4-26b-a4b-it")
    finally:
        generate.time.sleep = original_sleep  # type: ignore[assignment]
    check("gemma pace waits for tpm", round(gemma_slept[0]) if gemma_slept else 0, 60)

    # 429（PerDay）は待っても戻らないので、同じモデルで再試行せず専用コードで返す
    daily_calls: list[str] = []

    def daily_quota_http(*args, **kwargs) -> dict:
        daily_calls.append(str(args[0] if args else ""))
        raise generate.ApiError(
            429, "quota exceeded: GenerateRequestsPerDayPerProjectPerModel-FreeTier"
        )

    generate.http_json = daily_quota_http  # type: ignore[assignment]
    try:
        try:
            generate.call_gemini("p", "gemini-3.5-flash-lite", "key")
            daily_code = "no-error"
        except generate.GenerateError as err:
            daily_code = err.code
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
    check("daily quota has own code", daily_code, "gemini_quota_day")
    check("daily quota is not retried", len(daily_calls), 1)

    # 日次上限のモデルは `call_gemini_any` が飛ばし、以後の呼び出しでも使わない
    os.environ["GEMINI_MODEL_POOL"] = "gemini-3.5-flash-lite,gemini-3.1-flash-lite"
    generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()
    pooled_calls: list[str] = []

    def pooled_http(url: str, **kwargs) -> dict:
        if "gemini-3.5-flash-lite" in url:
            pooled_calls.append("gemini-3.5-flash-lite")
            raise generate.ApiError(429, "GenerateRequestsPerDayPerProjectPerModel")
        pooled_calls.append("gemini-3.1-flash-lite")
        return {
            "candidates": [{"content": {"parts": [{"text": '{"ok": 1}'}]}}],
            "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5},
        }

    generate.http_json = pooled_http  # type: ignore[assignment]
    try:
        _data, used_model = generate.call_gemini_any("p", "gemini-3.5-flash-lite", "key")
        generate.call_gemini_any("p", "gemini-3.5-flash-lite", "key")
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
    check("pool switches on daily quota", used_model, "gemini-3.1-flash-lite")
    check(
        "pool skips exhausted next time",
        pooled_calls,
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.1-flash-lite"],
    )
    usage = generate.gemini_usage_summary()
    check("usage summary counts calls", "gemini-3.1-flash-lite:calls=2/375" in usage, True)
    check("usage summary counts tokens", ",tokens=30" in usage, True)
    check("usage summary marks exhausted", ",exhausted" in usage, True)

    # ---------------------------------------------------------------------
    # 日次使用量の共有（D1 `gemini_usage_daily` / GET・POST /internal/gemini-usage）
    #   無料枠は「プロジェクト × モデル」で 1 日 500 回。生成は 1 実行 1 プロセス
    #   なので、実行をまたいだ当日の合計は D1 に残す。`GEMINI_DAY_RATIO`（既定
    #   0.9）に達したモデルはその日は使わない → 「3.5 が 90% を超えたら 3.1 一本化」。
    # ---------------------------------------------------------------------
    saved_site = os.environ.get("SITE_BASE_URL")
    saved_token = os.environ.get("INTERNAL_TOKEN")
    os.environ["SITE_BASE_URL"] = "https://example.test"
    os.environ["INTERNAL_TOKEN"] = "test-token"
    os.environ.pop("GEMINI_DAY_RATIO", None)
    os.environ.pop("GEMINI_USAGE_SYNC", None)
    generate.reset_gemini_usage()
    generate.reset_gemini_day_usage()

    check("day ratio default", generate.gemini_day_ratio(), 0.9)
    os.environ["GEMINI_DAY_RATIO"] = "0.5"
    check("day ratio from env", generate.gemini_day_ratio(), 0.5)
    os.environ["GEMINI_DAY_RATIO"] = "2"
    check("day ratio clamped", generate.gemini_day_ratio(), 1.0)
    os.environ.pop("GEMINI_DAY_RATIO", None)
    check("usage sync enabled", generate.gemini_usage_sync_enabled(), True)

    class FakeDayApi:
        """`/internal/gemini-usage` の代役（GET で当日の回数・POST で記録）。"""

        def __init__(self, models: dict | None = None, fail: bool = False) -> None:
            self.models = models or {}
            self.fail = fail
            self.posts: list[tuple[str, dict]] = []

        def get(self, endpoint: str, params: dict | None = None, timeout: float = 30.0) -> dict:
            if self.fail:
                raise generate.GenerateError("api_gemini-usage_500", "boom")
            models = {name: {"calls": calls} for name, calls in self.models.items()}
            return {"ok": True, "date": "2026-12-12", "models": models, "totalCalls": 0}

        def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
            self.posts.append((endpoint, payload))
            return {"ok": True}

    # 取得（GET）: 1 プロセス 1 回だけ読む（2 回目はキャッシュ）
    day_api = FakeDayApi({"gemini-3.5-flash-lite": 449})
    check(
        "day usage fetched",
        generate.fetch_gemini_day_usage(day_api),
        {"gemini-3.5-flash-lite": 449},
    )
    check(
        "day usage cached",
        generate.fetch_gemini_day_usage(FakeDayApi({})),
        {"gemini-3.5-flash-lite": 449},
    )

    # 449/500（89.8%）はまだ使う
    generate.apply_gemini_day_usage(day_api)
    check(
        "day usage under ratio keeps model",
        "gemini-3.5-flash-lite" in generate.gemini_call_chain("gemini-3.5-flash-lite"),
        True,
    )
    # 実行の途中でも、この実行で使った 1 回を足した 450/500（90%）で外す
    generate.reset_gemini_usage()
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    generate.apply_gemini_day_usage()
    check(
        "day quota counts this run calls",
        "gemini-3.5-flash-lite" in generate.gemini_call_chain("gemini-3.5-flash-lite"),
        False,
    )

    # 450/500（90%）で 3.5 を候補から外す → 残りは 3.1 だけで回る
    generate.reset_gemini_usage()
    generate.reset_gemini_day_usage()
    over_api = FakeDayApi({"gemini-3.5-flash-lite": 450})
    generate.apply_gemini_day_usage(over_api)
    chain = generate.gemini_call_chain("gemini-3.5-flash-lite")
    check("day quota drops model", "gemini-3.5-flash-lite" in chain, False)
    check("day quota keeps other model", "gemini-3.1-flash-lite" in chain, True)

    # 両方のモデルが 90% に達したら、プールの 2 本は候補から外れる（残るのは
    # フォールバックの latest 系だけ。それぞれ別の枠を持つので 0 にはならない）
    generate.reset_gemini_usage()
    generate.reset_gemini_day_usage()
    both_api = FakeDayApi({"gemini-3.5-flash-lite": 450, "gemini-3.1-flash-lite": 450})
    generate.apply_gemini_day_usage(both_api)
    both_chain = generate.gemini_call_chain("gemini-3.5-flash-lite")
    check(
        "day quota drops both pool models",
        [name for name in both_chain if name in {"gemini-3.5-flash-lite", "gemini-3.1-flash-lite"}],
        [],
    )

    # 取得に失敗しても生成は止めない（判定はこの実行ぶんだけになる）
    generate.reset_gemini_usage()
    generate.reset_gemini_day_usage()
    fail_api = FakeDayApi({}, fail=True)
    check("day usage failure is empty", generate.fetch_gemini_day_usage(fail_api), {})
    generate.apply_gemini_day_usage(fail_api)
    fail_chain = generate.gemini_call_chain("gemini-3.5-flash-lite")
    check(
        "day usage failure keeps pool",
        [name for name in ("gemini-3.5-flash-lite", "gemini-3.1-flash-lite") if name in fail_chain],
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    # 記録（POST）: 差分だけ送る（成功後に増えたぶんは 2 回目で送る）
    generate.reset_gemini_usage()
    generate.reset_gemini_day_usage()
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    generate.record_gemini_tokens(
        "gemini-3.5-flash-lite",
        {"usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 20}},
    )
    sync_api = FakeDayApi({})
    generate.sync_gemini_usage(sync_api, "2026-12-12T08:00")
    check("usage sync endpoint", sync_api.posts[0][0] if sync_api.posts else "", "gemini-usage")
    synced = sync_api.posts[0][1]["usage"]["gemini-3.5-flash-lite"] if sync_api.posts else {}
    check("usage sync calls", synced.get("calls"), 1)
    check("usage sync prompt tokens", synced.get("promptTokens"), 100)
    check("usage sync output tokens", synced.get("outputTokens"), 20)
    check(
        "usage sync keeps slot",
        sync_api.posts[0][1].get("slot") if sync_api.posts else "",
        "2026-12-12T08:00",
    )
    check(
        "usage sync date is pacific",
        sync_api.posts[0][1].get("date") if sync_api.posts else "",
        generate.pacific_date_key(),
    )
    generate.sync_gemini_usage(sync_api)
    check("usage sync skips unchanged", len(sync_api.posts), 1)
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    generate.sync_gemini_usage(sync_api)
    check("usage sync sends delta", len(sync_api.posts), 2)
    check(
        "usage sync delta is one call",
        sync_api.posts[1][1]["usage"]["gemini-3.5-flash-lite"]["calls"],
        1,
    )

    # `GEMINI_USAGE_SYNC=off` で止められる（エンドポイント未デプロイの環境用）
    os.environ["GEMINI_USAGE_SYNC"] = "off"
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    generate.sync_gemini_usage(sync_api)
    check("usage sync can be disabled", len(sync_api.posts), 2)
    os.environ.pop("GEMINI_USAGE_SYNC", None)

    # 設定が無ければ同期しない（オフラインの単発実行）
    os.environ.pop("SITE_BASE_URL", None)
    os.environ.pop("INTERNAL_TOKEN", None)
    check("usage sync needs env", generate.gemini_usage_sync_enabled(), False)
    if saved_site is not None:
        os.environ["SITE_BASE_URL"] = saved_site
    if saved_token is not None:
        os.environ["INTERNAL_TOKEN"] = saved_token
    generate.reset_gemini_day_usage()

    # キーを複数（カンマ区切り）持つときは、拒否・枠切れで次のキーへ回す。
    # 無料枠はプロジェクト単位なので、別プロジェクトのキーを混ぜたときだけ効く。
    os.environ.pop("GEMINI_MODEL_POOL", None)
    generate.reset_gemini_usage()
    # キーそのものはログに出さず、分解結果が期待どおりか（bool）だけを見る。
    # （CodeQL の py/clear-text-logging-sensitive-data は `api_key` 名の値の print を指摘する）
    check("split api keys", generate.split_api_keys(" a , b ,, ") == ("a", "b"), True)
    check("split api keys keeps empty", generate.split_api_keys("") == ("",), True)
    key_calls: list[str] = []

    def key_http(url: str, **kwargs) -> dict:
        key = str((kwargs.get("headers") or {}).get("x-goog-api-key"))
        key_calls.append(key)
        if key == "bad":
            raise generate.ApiError(403, "API key not valid")
        return {"candidates": [{"content": {"parts": [{"text": '{"ok": 1}'}]}}]}

    generate.http_json = key_http  # type: ignore[assignment]
    try:
        rotated = generate.call_gemini("p", "model-a", "bad,good")
        try:
            generate.call_gemini("p", "model-a", "bad")
            single_key_code = "no-error"
        except generate.GenerateError as err:
            single_key_code = err.code
    finally:
        generate.http_json = original_http  # type: ignore[assignment]
    # 使われたキーの並びもログには出さない（比較の結果だけを見る）
    check("key rotation uses next key", key_calls == ["bad", "good", "bad"], True)
    check("key rotation returns json", rotated, {"ok": 1})
    check("single bad key raises", single_key_code, "gemini_unauthorized")

    # 新テンプレート（{cast_blocks} などを持つ base_prompt）を D1 に置いたときの組立。
    # 2026-12-08 の 20 分デバッグが「前半 4 人会話 → 後半 103 行の young_man 独白
    # （帰り道・自宅・布団）」になったのは、プレースホルダが未置換のまま送られ、
    # 60 分前提の「600 行前後」がそのまま残ったため。ここでは
    #   ① 未置換を残さない ② キャスト・履歴・季節が本文に入る
    #   ③ 行数の目標が尺から逆算される ④ キャスト/契約/効果音を二重に足さない
    # を確かめる（Gemini は呼ばない）。
    new_template = (
        "対象の時間枠: {slot_time}（時間帯: {time_of_day}）\n"
        "【世界観とトーン】舞台は店内のみ。\n"
        "【登場人物と属性・人数】\n- 候補キャストと設定:\n{cast_blocks}\n"
        "- 季節（{season_label}・{month}月）と時間帯の空気（{time_of_day_hint}）。\n"
        "【季節感・過去枠との差別化・話題の種】\n- 話題の種: {topic_seeds}\n"
        "- 時期を問わない種: {evergreen_seeds}\n{recent_slots}\n"
        "【日本語と効果音】door_open, cup_put のみ。\n"
        "【タイムコードと出力形式】\n"
        "- `lines[].t` と `se[].t` は 0〜3600 の絶対秒。"
        "1行は18〜38文字程度を目安に、全体で600行前後（600〜679行）を目標に"
        "テンポよく配置する。\n"
        '{"slot": "{slot_time}", "durationSec": 3600, "sceneNote": "…"}\n'
    )
    template_config = {
        "slot": "2026-12-09T15:00",
        "durationSec": 1200,
        "timeOfDay": "daytime",
        "nextIsSponsor": False,
        "season": {"label": "冬", "month": 12, "note": "乾いた冷気"},
        "cast": [
            {
                "id": "office_man",
                "gender": "male",
                "ageGroup": "thirties",
                "name": "会社員の男性",
            },
            {
                "id": "calm_woman",
                "gender": "female",
                "ageGroup": "thirties",
                "name": "落ち着いた女性",
            },
        ],
        "recent": [{"slot": "2026-12-09T13:00", "sceneNote": "手帳とペンの話"}],
        "config": {
            "basePrompt": new_template,
            "topicSeeds": '["年賀状", "手袋"]',
            "ngWords": "",
            "styleRules": "",
        },
        "metaContract": {
            "example": {"sceneNote": "…", "lines": []},
            "notes": ["店内のみ"],
            "soundKeys": ["door_open", "cup_put"],
        },
    }
    template_prompt = generate.build_prompt(template_config, duration=1200.0)
    check("template no placeholder", generate.unresolved_placeholders(template_prompt), [])
    check(
        "template fills cast",
        "speaker_id: office_man" in template_prompt
        and "speaker_id: calm_woman" in template_prompt,
        True,
    )
    check("template fills season", "冬" in template_prompt and "12" in template_prompt, True)
    check("template fills recent", "手帳とペンの話" in template_prompt, True)
    check("template fills seeds", "年賀状" in template_prompt, True)
    check("template aligns duration", '"durationSec": 1200' in template_prompt, True)
    check("template aligns span", "0〜1200 の絶対秒" in template_prompt, True)
    check("template drops 60min rows", "600行前後" in template_prompt, False)
    pace1200 = generate.pacing_target(1200.0)
    check("template row target from span", f"全体で{pace1200[0]}行前後" in template_prompt, True)
    check("template no duplicate cast block", template_prompt.count("【登場人物】"), 0)
    check("template no duplicate contract", template_prompt.count("【出力する JSON の形"), 0)
    check("template no duplicate sfx keys", template_prompt.count("【効果音キー"), 0)
    check("template no duplicate timeline", "【タイムコード（最重要）】" in template_prompt, False)
    # 深夜は「静けさ」の指示を足す。normal のプロンプトは変えない。
    quiet_template_config = dict(template_config, sceneProfile="quiet")
    quiet_template_prompt = generate.build_prompt(quiet_template_config, duration=1200.0)
    check(
        "quiet prompt has scene profile",
        "深夜" in quiet_template_prompt and "静けさ" in quiet_template_prompt,
        True,
    )
    check(
        "normal prompt has no scene profile",
        "静けさ" in template_prompt,
        False,
    )

    # 2026-12-10 テンプレート: お題の差し込み口（{request_topic}）を持つ場合、
    # コード側の【この枠のお題】を重ねない（テンプレート側が本題の作り方まで決める）。
    topic_template = (
        "対象の時間枠: {slot_time}\n"
        "リクエストされたお題（空なら無視）: {request_topic}\n"
        "【登場人物と属性・人数】\n{cast_blocks}\n"
        "【お題】\n{request_topic} が空でない場合：本題にする。\n"
        '【タイムコードと出力形式】\n{"sceneNote": "…"}\n'
    )
    topic_config = dict(template_config)
    topic_config["config"] = dict(
        template_config["config"], basePrompt=topic_template, theme="雨の日の過ごし方"
    )
    topic_prompt = generate.build_prompt(topic_config, duration=1200.0)
    check("template fills request topic", "雨の日の過ごし方 が空でない場合" in topic_prompt, True)
    check("template no duplicate theme block", topic_prompt.count("【この枠のお題】"), 0)
    check("template topic no leftover", generate.unresolved_placeholders(topic_prompt), [])

    # `lines[].cue`（調子・動きの字幕。TTS には渡さない）は前後の空白を落として
    # MAX_CUE_LEN で切る（字幕の行が伸びるのを防ぐ）。
    cue_meta = generate.normalize_meta(
        {
            "cast": ["office_man"],
            "attributes": {"office_man": "会社員の男性"},
            "lines": [
                {"t": 100.0, "speaker_id": "office_man", "text": "今日は少し寒いですね。", "cue": "  小声で  "},
                {
                    "t": 160.0,
                    "speaker_id": "office_man",
                    "text": "窓の外も暗くなってきました。",
                    "cue": "窓の外を見ながら長い補足",
                },
            ],
            "se": [],
        },
        topic_config,
        1200.0,
    )
    cue_lines = cue_meta.get("lines") or []
    check("cue trimmed", cue_lines[0].get("cue") if cue_lines else None, "小声で")
    check(
        "cue clamped",
        max((len(str(line.get("cue") or "")) for line in cue_lines), default=0)
        <= generate.MAX_CUE_LEN,
        True,
    )
    check("cue not in text", "小声で" in str(cue_lines[0].get("text") if cue_lines else ""), False)

    # 2026-12-17T15:00 は `validate errors=1 categories=sfx:1`（未定義キー）で
    # validate_failed。検証は 81〜120 文字の sceneNote も ERROR にする。
    # どちらも契約違反で枠ごと落とす前に、契約の形へ直せるものは normalize_meta で
    # 直す（未定義キーは再生側でも無音スキップされる。廃止キーは現行キーへ読み替え）。
    contract_config = dict(template_config)
    contract_config["durationSec"] = 300.0
    contract_config["cast"] = [
        {"id": "office_man", "name": "会社員の男性"},
        {"id": "calm_woman", "name": "落ち着いた女性"},
    ]
    contract_config["metaContract"] = {
        "soundKeys": [
            "cup_put",
            "espresso_machine",
            "door_bell",
            "chair_pull",
            "footsteps",
            "door_open",
            "door_close",
            "exit_sequence",
        ]
    }
    long_note = (
        "年の瀬を控えた夕暮れのカフェで、会社員の男性と落ち着いた女性が"
        "温かい飲み物を片手に仕事の区切りと帰り道のことをゆっくり話している。"
        "窓の外はもう暗くなり始めているのに、店内の灯りは暖かく二人の声も穏やかだ。"
    )
    contract_meta = generate.normalize_meta(
        {
            "sceneNote": long_note,
            "cast": ["office_man", "calm_woman"],
            "attributes": {"office_man": "会社員の男性", "calm_woman": "落ち着いた女性"},
            "lines": [
                {
                    "t": 10.0,
                    "speaker_id": "office_man",
                    "present": ["ghost"],
                    "text": "今日は少し寒いですね。温かいのをください。",
                },
                {
                    "t": 30.0,
                    "speaker_id": "calm_woman",
                    "present": [],
                    "text": "窓際の席が空いていますね。あちらにしましょう。",
                },
                {
                    "t": 60.0,
                    "speaker_id": "office_man",
                    "present": ["office_man", "calm_woman"],
                    "text": "手袋を忘れてしまいました。明日は気をつけます。",
                },
                {
                    "t": 90.0,
                    "speaker_id": "calm_woman",
                    "present": ["office_man", "calm_woman"],
                    "text": "駅前に新しい店ができたそうです。帰りに寄りますか。",
                },
            ],
            "se": [
                {"t": 20.0, "sound": "cup_put", "label": "カップを置く音"},
                {"t": 40.0, "sound": "magic_bell", "label": "どこかで鳴る音"},
                {"t": 50.0, "sound": "cup_clink", "label": "カップが触れる音"},
            ],
        },
        contract_config,
        300.0,
    )
    check(
        "contract sceneNote is clipped to 80 chars",
        len(str(contract_meta.get("sceneNote") or "")) <= 80,
        True,
    )
    check(
        "unknown sfx key is dropped before validation",
        any(
            str(item.get("sound") or "") == "magic_bell"
            for item in (contract_meta.get("se") or [])
            if isinstance(item, dict)
        ),
        False,
    )
    check(
        "deprecated sfx alias is mapped to the current key",
        any(
            str(item.get("sound") or "") == "espresso_machine"
            for item in (contract_meta.get("se") or [])
            if isinstance(item, dict)
        ),
        True,
    )
    check(
        "no line keeps an empty present list",
        any(
            isinstance(line.get("present"), list) and not line.get("present")
            for line in (contract_meta.get("lines") or [])
            if isinstance(line, dict)
        ),
        False,
    )

    # 組（顔ぶれ）が全員入れ替わるのに合図の音が無い台本は、入店のベルを機械的に
    # 足す（`ensure_group_swap_cues()`。2026-12-13 の smoke-32 は範囲の指示で組を
    # 名指ししてもショートが合図を置かず、t=456.9 / 1095.4 に音が無いままだった）。
    swap_config = dict(template_config)
    swap_config["durationSec"] = 320
    swap_config["cast"] = [
        {"id": "office_man", "gender": "male", "ageGroup": "thirties", "name": "会社員の男性"},
        {"id": "calm_woman", "gender": "female", "ageGroup": "thirties", "name": "落ち着いた女性"},
        {"id": "young_man", "gender": "male", "ageGroup": "twenties", "name": "若い男性"},
        {"id": "plain_woman", "gender": "female", "ageGroup": "twenties", "name": "素朴な女性"},
    ]
    swap_pairs = (
        ("office_man", "calm_woman"),
        ("young_man", "plain_woman"),
    )
    swap_texts = (
        (
            "今日は少し寒いですね。",
            "手袋を忘れてしまいました。",
            "駅前に新しい店ができたそうです。",
            "帰りに寄ってみましょうか。",
            "温かい飲み物を頼みましょう。",
            "窓際の席が空いていますね。",
            "ここは静かで落ち着きます。",
            "本を少し読みます。",
        ),
        (
            "この席、空いていますか。",
            "どうぞ、座ってください。",
            "冬の窓際は落ち着きますね。",
            "外はもう暗いですね。",
            "温かいお茶を飲みましょう。",
            "このあたりは静かでいいですね。",
            "明日は早いので助かります。",
            "ゆっくりしましょう。",
        ),
    )
    swap_raw_lines: list[dict] = []
    swap_at = 10.0
    for index, (pair, texts) in enumerate(zip(swap_pairs, swap_texts)):
        if index:
            swap_at += 30.0
        for offset, text in enumerate(texts):
            swap_raw_lines.append(
                {
                    "t": round(swap_at, 2),
                    "speaker_id": pair[offset % 2],
                    "present": list(pair),
                    "text": text,
                }
            )
            swap_at += 18.0
    swap_meta = generate.normalize_meta(
        {
            "cast": [member["id"] for member in swap_config["cast"]],
            "attributes": {member["id"]: member["name"] for member in swap_config["cast"]},
            "lines": swap_raw_lines,
            "se": [],
        },
        swap_config,
        320.0,
    )
    swap_se = [item for item in (swap_meta.get("se") or []) if isinstance(item, dict)]
    swap_lines = [item for item in (swap_meta.get("lines") or []) if isinstance(item, dict)]
    group_change_t = next(
        (
            float(line.get("t") or 0.0)
            for line in swap_lines
            if line.get("speaker_id") == "young_man"
        ),
        0.0,
    )
    check(
        "組の入れ替わりに入店の音（door_open）が入る",
        any(
            str(item.get("sound") or "") == "door_open"
            and group_change_t - 15.0 <= float(item.get("t") or 0.0) <= group_change_t + 1.0
            for item in swap_se
        ),
        True,
    )

    # 舞台が店の外（自宅・駅前）の sceneNote は、人数（`align_scene_note_cast()`）と
    # 同じく語だけ直す（作り直しは枠まるごと。実測 2026-12-13 の smoke-36 は
    # 「自宅の古い家電を買い替えるか迷う二人の会話」で `[WARN] premises=1`）。
    note_config = {
        "cast": [
            {"id": "young_man", "name": "若い男性"},
            {"id": "plain_woman", "name": "普通の女性"},
        ],
        "durationSec": 300.0,
    }
    note_meta = generate.normalize_meta(
        {
            "sceneNote": "年の瀬を控えた朝、自宅の古い家電を買い替えるか迷う二人の会話。",
            "cast": ["young_man", "plain_woman"],
            "attributes": {"young_man": "若い男性", "plain_woman": "普通の女性"},
            "lines": [
                {
                    "t": 5.0,
                    "speaker_id": "young_man",
                    "present": ["young_man", "plain_woman"],
                    "text": "今朝は冷えますね。温かいのをください。",
                },
                {
                    "t": 12.0,
                    "speaker_id": "plain_woman",
                    "present": ["young_man", "plain_woman"],
                    "text": "はい、すぐに淹れますね。",
                },
                {
                    "t": 42.0,
                    "speaker_id": "young_man",
                    "present": ["young_man", "plain_woman"],
                    "text": "冷蔵庫の買い替えを考えているんです。",
                },
                {
                    "t": 51.0,
                    "speaker_id": "plain_woman",
                    "present": ["young_man", "plain_woman"],
                    "text": "年の瀬は、家電も動きますからね。",
                },
                {
                    "t": 90.0,
                    "speaker_id": "young_man",
                    "present": ["young_man", "plain_woman"],
                    "text": "店員さんも、そう言っていました。",
                },
                {
                    "t": 98.0,
                    "speaker_id": "plain_woman",
                    "present": ["young_man", "plain_woman"],
                    "text": "ゆっくり選ぶのがいいですよ。",
                },
            ],
            "se": [],
        },
        note_config,
        300.0,
    )
    check(
        "sceneNote の舞台をカフェへ直す",
        note_meta.get("sceneNote"),
        "年の瀬を控えた朝、カフェの席で、古い家電を買い替えるか迷う二人の会話。",
    )
    check(
        "直した sceneNote は premises の警告を消す",
        generate.premises_findings(note_meta.get("sceneNote")),
        [],
    )

    # 旧テンプレート（現行 D1・1858 字）は今までどおり: コード側の追記が入る
    old_config = dict(template_config)
    old_config["config"] = {
        "basePrompt": "対象の時間枠: {slot_time}（時間帯: {time_of_day}）\n"
        "- t は枠内の絶対秒（0〜3600）。\n"
        '{"durationSec": 3600}\n',
        "topicSeeds": "",
        "ngWords": "",
        "styleRules": "",
    }
    old_prompt = generate.build_prompt(old_config, duration=1200.0)
    check("old prompt appends cast", "【登場人物】" in old_prompt, True)
    check("old prompt appends contract", "【出力する JSON の形" in old_prompt, True)
    check("old prompt appends timeline", "【タイムコード（最重要）】" in old_prompt, True)
    check("old prompt no placeholder", generate.unresolved_placeholders(old_prompt), [])
    check("old prompt aligns span", "（0〜1200）" in old_prompt, True)

    # v4（2026-12-11）の base_prompt を seed から読んで、そのまま組み立てる。
    # 新しい差し込み口（{calendar_context} {daylight_hint} {topic_card} {avoid_terms}）が
    # 埋まらないまま送られると、モデルには記号だけが渡り、日付・明るさ・本題が消える
    # （12/11 の枠で「クリスマスは終わった」、12 時の枠で「日が傾いてきた」が起きていた）。
    # seed/ は Git 管理外（.gitignore）なので、CI のチェックアウトには入っていない。
    # 無いときはこの節だけ飛ばす（本番 D1 へは `seed/update_base_prompt.sql` を手で流す）。
    seed_path = Path(__file__).resolve().parents[1] / "seed" / "update_base_prompt.sql"
    seed_sql = seed_path.read_text(encoding="utf-8") if seed_path.exists() else ""
    if seed_path.exists():
        # 改行は LF で保存する。CRLF のまま `wrangler d1 execute --file` すると
        # `\r` が混ざった本文が D1 に入る（`read_text` は CRLF→LF に直すので、
        # この自己テストが組む本文と 1 行あたり 1 文字ずつずれる。2026-12-12 に
        # v7 を CRLF のまま流して 7764 → 7892 文字になった）。
        for name in ("update_base_prompt.sql", "seed.sql"):
            path = seed_path.parent / name
            if path.exists():
                check(
                    f"seed/{name} は LF で保存する（CRLF 混入なし）",
                    path.read_bytes().count(b"\r\n"),
                    0,
                )
        # seed.sql（DB を作り直すときの初期データ）と update_base_prompt.sql（既存 DB の
        # 更新用）は同じ本文でなければならない。片方だけ直すと、DB を作り直した環境だけ
        # 古い規則で回る（2026-12-12 は seed.sql が 80 文字ぶん古く、本番 D1 もそちらと
        # 同じ 7896 文字で、`枠の途中で door_open` 禁止・別れの挨拶の蒸し返し禁止・
        # 30 分 12〜20 個の上限が本番だけ欠けていた）。
        init_path = seed_path.parent / "seed.sql"
        if init_path.exists():
            update_value = re.search(
                r"config_value = '(.*?)', updated_at = datetime\('now'\)", seed_sql, re.S
            )
            init_value = re.search(
                r"\('base_prompt',\s*'(.*?)',\s*datetime\('now'\)\);",
                init_path.read_text(encoding="utf-8"),
                re.S,
            )
            same = (
                bool(update_value and init_value)
                and update_value.group(1) == init_value.group(1)
            )
            check("seed.sql と update_base_prompt.sql の base_prompt が同じ", same, True)
            print(
                "[INFO] base_prompt: update="
                f"{len(update_value.group(1)) if update_value else 0} 文字 / init="
                f"{len(init_value.group(1)) if init_value else 0} 文字"
            )
    if not seed_sql:
        print(
            "[INFO] v4 seed prompt: seed/update_base_prompt.sql が無いためスキップ"
            "（CI では想定どおり。ローカルでは D1 用の SQL を置くと検証される）"
        )
    seed_match = (
        re.search(
            r"UPDATE system_configs SET config_value = '(.*?)', updated_at = datetime\('now'\)",
            seed_sql,
            re.S,
        )
        if seed_sql
        else None
    )
    if seed_sql:
        check("v4 seed prompt readable", bool(seed_match), True)
    if seed_match:
        v4_config = dict(template_config)
        v4_config["slot"] = "2026-12-11T12:00"
        v4_config["recent"] = [{"slot": "2026-12-11T11:00", "sceneNote": "傘を忘れた話"}]
        v4_config["config"] = dict(
            template_config["config"],
            basePrompt=seed_match.group(1).replace("''", "'"),
        )
        v4_prompt = generate.build_prompt(v4_config, duration=1200.0)
        check("v4 no placeholder", generate.unresolved_placeholders(v4_prompt), [])
        check("v4 calendar date", "今日: 2026-12-11（金）" in v4_prompt, True)
        check("v4 christmas ongoing", "クリスマスの最中" in v4_prompt, True)
        check("v4 christmas not over", "クリスマスは1日前に終わった" in v4_prompt, False)
        check("v4 daylight noon", "昼（日が高い）" in v4_prompt, True)
        check("v4 daylight bans dusk", "日が傾く" in v4_prompt, True)
        check("v4 topic card", "【この枠の本題（グループごとに 1 本）】" in v4_prompt, True)
        check("v4 topic card spare", "予備（グループが増えたとき）" in v4_prompt, True)
        check("v4 avoid header", "【避ける語（定番ネタ・直近の使い回し）】" in v4_prompt, True)
        check("v4 avoid recent topic", "直近の本題（そのまま繰り返さない）: 傘を忘れた話" in v4_prompt, True)
        check("v4 avoid keeps cafe words", "店の基本語彙は避けなくてよい" in v4_prompt, True)
        check("v4 caps duration", "（最大1200）" in v4_prompt, True)
        check("v4 no duplicate cast", v4_prompt.count("【登場人物】"), 0)
        check("v4 interval 5.5-8.5", "5.5〜8.5秒前後" in v4_prompt, True)
        # コード側の追記が古い数字を残すと、テンプレートの 5.5〜8.5 秒と食い違う
        # （同じプロンプトに 3〜8 秒・12〜20 秒が並んでいた）。テンプレート本文の
        # 間隔も `align_span_numbers()` がコードの定数（5.5〜8.5 秒・平均 7.5 秒）へ揃える。
        check("v4 no stale interval", "15〜25 秒前後" in v4_prompt, False)
        check("v4 no old interval", "12〜20秒前後" in v4_prompt, False)
        check("v4 no stale 3-8 interval", "3〜8秒前後" in v4_prompt, False)
        check("v4 hint interval matches", "5.5〜8.5 秒前後" in v4_prompt, True)
        # API の metaContract.notes は数字の前後に空白がある（「平均 7.5 秒」）。
        # テンプレート本文用の正規表現を流用すると一致せず、深夜でも normal の
        # 間隔・無言のまま残るので、空白付きの表記も置換できることを固定する。
        meta_note = (
            "会話の間隔（1 行の頭から次の行の頭まで）は 5.5〜8.5 秒（平均 7.5 秒）を目安に、"
            "5.5〜10 秒の範囲でテンポよくばらつかせる"
            "（1 行の発話が 2〜5 秒あるので、無言は 2〜6 秒）。"
        )
        quiet_note = generate.align_span_numbers(meta_note, 1800.0, "quiet")
        check("metaContract note quiet interval", "8.5〜10.5 秒（平均 9.5 秒）" in quiet_note, True)
        check("metaContract note quiet silence", "無言は 6〜8 秒" in quiet_note, True)
        check("metaContract note quiet hard max", "8.5〜13 秒の範囲" in quiet_note, True)
        old_meta_note = (
            "会話の間隔（1 行の頭から次の行の頭まで）は 5〜9 秒（平均 7.5 秒）を目安に、"
            "5〜10 秒の範囲でテンポよくばらつかせる"
            "（1 行の発話が 2〜5 秒あるので、無言は 2〜7 秒）。"
        )
        old_quiet_note = generate.align_span_numbers(old_meta_note, 1800.0, "quiet")
        check("old metaContract note quiet interval", "8.5〜10.5 秒（平均 9.5 秒）" in old_quiet_note, True)
        check("old metaContract note quiet silence", "無言は 6〜8 秒" in old_quiet_note, True)
        check("v4 no stale switch cap", "1 時間に 8 回まで" in v4_prompt, False)
        # 終わり方（v17・2026-12-17）: 「全員退店＋別れの挨拶」を既定にしていた
        # 旧規則（v7 の door_close で締める・各人物 1 回ずつまで）をやめ、枠ごとに
        # 指定する `{ending_type}` と動作の効果音で店内のまま締める。
        # 入店は `door_open`、枠末は `exit_sequence` を機械側が置く。
        # `door_bell` / `exit_sequence` は場面転換専用でモデルは出力しない。
        check("v17 ending_type expanded", "{ending_type}" not in v4_prompt, True)
        check("v17 ending section", "【終わり方（場面転換）】\n" in v4_prompt, True)
        check(
            "v17 ending type listed",
            generate.ENDING_TYPES[generate.ending_type_for_config(v4_config)]["label"]
            in v4_prompt,
            True,
        )
        check("v17 no farewell in last 30", "最後の30行に別れの挨拶・退店の言葉" in v4_prompt, True)
        check("v17 farewell example dayo", "お気をつけて" in v4_prompt, True)
        check(
            "v18 door cue machine owned (door_open entrance / exit_sequence tail)",
            "機械側が枠の冒頭（`door_open`）と枠末（`exit_sequence`" in v4_prompt,
            True,
        )
        check(
            "v18 door_bell is transition-only and not emitted by model",
            "`door_bell` / `exit_sequence` は場面転換専用なのでモデルは出力しない" in v4_prompt,
            True,
        )
        check(
            "v18 entrance uses door_open not door_bell",
            "`door_open` → `footsteps` → `chair_pull`" in v4_prompt,
            True,
        )
        check("v17 gouchisousama not farewell", "「ごちそうさま」は別れの挨拶ではない" in v4_prompt, True)
        check("v17 old exit premise removed", "各人物につき1回ずつまで" in v4_prompt, False)
        check("v17 old door_close ending removed", "枠の最後のドア音は必ず `door_close`" in v4_prompt, False)
        # 2026-12-15 (v15): 1 行 1〜2 文・直前の行への応答・切り替えは行頭「……」。
        check("v15 sentence cap", "1行は1〜2文" in v4_prompt, True)
        check("v15 reply to previous", "1文目で直前の行に必ず応答する" in v4_prompt, True)
        check(
            "v15 pause lead only on switch",
            "話題を切り替える行の行頭に付ける形だけにする" in v4_prompt,
            True,
        )
        check("v15 related topic switch", "前の話題と関連する話題へ移る" in v4_prompt, True)
        check("v4 switch cap 3", "「そういえば」「ところで」で始めるのだけに頼らない" in v4_prompt, True)
        # v16（2026-12-15）: 東京の決定的な架空天気。実 API・クォータなしで、同じ日付なら
        # 再生成しても「今日」の天気は変わらない。テンプレートへ差し込まれ、数字は出さず、
        # 日付が読めない枠では天気・気温を断定しない。天気は背景（主役にしない）ルールも持つ。
        check(
            "v16 weather placeholder whitelisted",
            "weather_hint" in generate.TEMPLATE_PLACEHOLDERS,
            True,
        )
        weather_block = generate.weather_text(v4_config, 1200.0)
        check(
            "v16 weather header",
            weather_block.startswith(
                "【今日の天気・気温の前提（東京・数字は台詞に出さない）】"
            ),
            True,
        )
        check("v16 weather today line", "- 今日: " in weather_block, True)
        check(
            "v16 weather this slot line",
            "- この枠（12:00 開始）: " in weather_block,
            True,
        )
        check(
            "v16 weather past week line",
            "- 過去7日（参照用・必要なときだけ最大1回）: " in weather_block,
            True,
        )
        check("v16 weather hides temperature numbers", "℃" not in weather_block, True)
        check(
            "v16 weather filled in prompt",
            "【今日の天気・気温の前提（東京・数字は台詞に出さない）】" in v4_prompt,
            True,
        )
        check(
            "v16 weather rule in prompt",
            "天気・気温: 上の【今日の天気・気温の前提】に従い" in v4_prompt,
            True,
        )
        check(
            "v16 weather light background rule",
            "天気・気温は背景として軽く触れる程度にし、1枠で1〜2往復まで"
            in v4_prompt,
            True,
        )
        check(
            "v16 weather past week once rule",
            "過去7日の天気は、必要なときだけ最大1回触れ、毎枠振り返らない"
            in v4_prompt,
            True,
        )
        check(
            "v16 cloudy slot bans sun imagery",
            "この枠は日差しが出ない前提。朝日・日差し・影・星の表現は書かない"
            in weather_block,
            True,
        )
        weather_evening = generate.weather_text(
            dict(v4_config, slot="2026-12-11T22:00"), 1200.0
        )
        today_noon = [
            line for line in weather_block.splitlines() if line.startswith("- 今日: ")
        ]
        today_evening = [
            line
            for line in weather_evening.splitlines()
            if line.startswith("- 今日: ")
        ]
        check(
            "v16 weather today line stable across slots",
            today_noon == today_evening and len(today_noon) == 1,
            True,
        )
        fallback_weather = generate.weather_text(dict(v4_config, slot=""), 1200.0)
        check(
            "v16 weather fallback withholds claim",
            "枠の日付が読めない。天気・気温を断定して書かない。" in fallback_weather,
            True,
        )
        check(
            "v16 weather fallback has no today claim",
            "- 今日: " in fallback_weather,
            False,
        )
        fallback_config = dict(old_config, slot="")
        fallback_config["config"] = dict(
            old_config["config"],
            basePrompt="【天気】\n{weather_hint}\n",
        )
        fallback_prompt = generate.build_prompt(fallback_config, duration=1200.0)
        check(
            "v16 weather fallback prompt no placeholder",
            generate.unresolved_placeholders(fallback_prompt),
            [],
        )
        check(
            "v16 weather fallback fills prompt",
            "枠の日付が読めない。天気・気温を断定して書かない。" in fallback_prompt,
            True,
        )
        # v10: 「30 分で話題が次々変わる」対策。本題 1 つ＋切り替え 1 回へ絞り、
        # 「話題は多くても 3 つ」を外す（3 つ並べると 1 つあたり 10 分で総ざらいになる）。
        check("v10 single main topic", "**話題は本題1つ**" in v4_prompt, True)
        check("v10 switch once per group", "1グループで1回まで" in v4_prompt, True)
        check("v10 no topic count three", "話題は多くても3つ" in v4_prompt, False)
        # 効果音の個数を機械側の上限（`sfx_count_cap()`）と同じ数字に揃える
        check("v10 se count 30min", "30分・1800秒枠では12〜20個前後" in v4_prompt, True)
        check("v10 se cap 30min", "30分20個" in v4_prompt, True)
        # 深夜はテンプレート本文の効果音の個数・上限・空け方も quiet へ揃える。
        quiet_v4_prompt = generate.build_prompt(
            dict(v4_config, sceneProfile="quiet"), duration=1200.0
        )
        check("quiet v4 interval 8.5-10.5", "8.5〜10.5秒前後" in quiet_v4_prompt, True)
        check(
            "quiet v4 no stale 5.5-8.5 interval",
            "5.5〜8.5秒前後" in quiet_v4_prompt,
            False,
        )
        check(
            "quiet v4 se count",
            "1時間あたり10〜15個（20分・1200秒枠では3〜5個前後、"
            "30分・1800秒枠では5〜8個前後）" in quiet_v4_prompt,
            True,
        )
        check(
            "quiet v4 se cap",
            "上限（1時間15個、30分7個、20分5個）" in quiet_v4_prompt,
            True,
        )
        check(
            "quiet v4 no normal se count",
            "1時間あたり20〜36個" in quiet_v4_prompt,
            False,
        )
        check("quiet v4 first se cap", "最初の3分は1個まで" in quiet_v4_prompt, True)
        check(
            "quiet v4 se gap",
            "6分以上効果音が空かない" in quiet_v4_prompt,
            True,
        )
        check("v4 pause rows discouraged", "「……。」だけの行は書かない" in v4_prompt, True)
        check("v4 no outdoor talk allowed", "客が自分の行動として話すのは可" in v4_prompt, False)
        # 本文の「台詞の量は、1800秒（30分）あたり310〜340行…」は尺に合わせて行ごと
        # 書き換わる（20 分のデバッグ枠で 30 分ぶんの物量を要求しない）。書き換え後は
        # 行数を名指しせず、自然なペース（1 行 5.5〜8.5 秒）の目安として添える。
        pace_v4 = generate.pacing_target(1200.0)
        check(
            "v4 density scaled to span",
            f"{int(1200)} 秒なら {pace_v4[0]}〜{pace_v4[1]} 行が自然" in v4_prompt,
            True,
        )
        check("v4 no fixed 30min density", "1800秒（30分）あたり310〜340行" in v4_prompt, False)
        check("v4 no fixed rate examples", "1200秒で約207〜226行" in v4_prompt, False)

        # 30 分枠（デバッグの上限 1800 秒 = `scripts/debug_track.py --minutes 30`）でも
        # 同じ組み立てが通る（`{duration_sec}` が 1800 になり、「（最大3600）」も 1800 へ）。
        # 本文の行数目安は尺から逆算した「自然なペース」（1 行 5.5〜8.5 秒・30 分 200〜240 行）
        # に置き換わり、検査用の `density_target(1800)` = 310〜340 行とは別物になる。
        v4_half = generate.build_prompt(v4_config, duration=1800.0)
        check("v4 30min no placeholder", generate.unresolved_placeholders(v4_half), [])
        check("v4 30min caps duration", "（最大1800）" in v4_half, True)
        check("v4 30min no stale cap", "（最大1200）" in v4_half, False)
        pace_half = generate.pacing_target(1800.0)
        check(
            "v4 30min keeps rate rule",
            f"1800 秒なら {pace_half[0]}〜{pace_half[1]} 行が自然" in v4_half,
            True,
        )
        check(
            "v4 30min per-range floors",
            sum(
                generate.density_target(seg[1] - seg[0])[0]
                for seg in generate.episode_plan(1800.0, "2026-12-11T12:00")
            )
            >= generate.density_target(1800.0)[0],
            True,
        )

    # ---------------------------------------------------------------------
    # 本題の履歴（topic_history）の読み書き（2026-12-12）。履歴を書き戻さないと
    # `pick_for_slot()` の id 除外が空振りし、同じ種が短い間隔で繰り返される
    # （実測: 19 枠で同じ種が 4 回）。
    # ---------------------------------------------------------------------
    history_config = dict(template_config)
    history_config["slot"] = "2026-12-12T14:00"
    history_config["timeOfDay"] = "daytime"
    history_config["season"] = {"label": "冬", "month": 12, "note": "", "key": "winter"}
    history_config["recent"] = [{"slot": "2026-12-12T13:00", "sceneNote": "傘を忘れた話"}]
    fallback = generate.recent_topic_history(history_config)
    check("history fallback sceneNote", [row["text"] for row in fallback], ["傘を忘れた話"])
    check("history fallback has no id", fallback[0]["id"], "")

    stored = [
        {"slot": "2026-12-12T13:00", "id": "book_half_read", "text": "読みかけの本", "domain": "book"}
    ]
    history_config["topicHistory"] = json.dumps(stored, ensure_ascii=False)
    loaded = generate.recent_topic_history(history_config)
    check("history prefers stored id", loaded[0]["id"], "book_half_read")
    picks = generate.topic_picks(history_config, 1800.0)
    check("history excludes stored seed", [p for p in picks if p["id"] == "book_half_read"], [])

    # 生成成功後の書き戻し（system-config へ JSON を 1 回だけ送る）
    write_config = dict(history_config)
    write_config.pop("topicHistory", None)
    write_api = FakeApi()
    check("history write ok", generate.remember_topic_picks(write_api, write_config, 1800.0), True)
    check("history write endpoint", write_api.posts[0][0], "system-config")
    sent = json.loads(write_api.posts[0][1]["updates"]["topic_history"])
    check("history write entries", len(sent), len(generate.topic_picks(write_config, 1800.0)))
    check("history write slot", sent[0]["slot"], "2026-12-12T14:00")
    check("history write has id", bool(sent[0]["id"]), True)
    check("history write keeps domain", sent[0]["domain"], generate.topic_picks(write_config, 1800.0)[0]["domain"])

    # 同じ枠を作り直しても履歴を増やさない（置き換え）
    write_config["topicHistory"] = write_api.posts[0][1]["updates"]["topic_history"]
    again = generate.remember_topic_picks(write_api, write_config, 1800.0)
    check("history write idempotent", again, True)
    check(
        "history write no duplicates",
        len(json.loads(write_api.posts[1][1]["updates"]["topic_history"])),
        len(sent),
    )

    # 送信に失敗しても枠は止めない（False を返すだけ）
    class FailingApi:
        def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
            raise generate.GenerateError("internal_500", "boom")

    check(
        "history write failure is soft",
        generate.remember_topic_picks(FailingApi(), write_config, 1800.0),
        False,
    )

    generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()

    # ---------------------------------------------------------------------
    # 日本語チェックは AI を使わない（2026-12）
    # Gemini は「会話を書く」ためだけに呼ぶ。誤字・表記の乱れは `autofix_lines` で
    # 決定的に直し、残りは `validate_meta.py` の警告と外部の誤読の指摘で扱う。
    # AI 校正の経路（`suspect` / `full` / `PROOFREAD_API_*`）は持たない。
    # ---------------------------------------------------------------------
    os.environ.pop("PROOFREAD_MODE", None)
    check("proofread mode default", generate.proofread_mode(), "rules")
    check(
        "proofread mode rules",
        generate.proofread_mode(argparse.Namespace(proofread_mode="rules")),
        "rules",
    )
    check(
        "no-proofread is off",
        generate.proofread_mode(argparse.Namespace(no_proofread=True)),
        "off",
    )
    check(
        "proofread mode cli wins",
        generate.proofread_mode(argparse.Namespace(proofread_mode="off")),
        "off",
    )
    # 廃止した値（suspect / full）は rules で続行する（警告を 1 回出して黙って変えない）
    for legacy in ("suspect", "full"):
        os.environ["PROOFREAD_MODE"] = legacy
        check(f"legacy proofread mode {legacy}", generate.proofread_mode(), "rules")
    os.environ["PROOFREAD_MODE"] = "off"
    check("proofread mode off from env", generate.proofread_mode(), "off")
    os.environ.pop("PROOFREAD_MODE", None)

    # AI 校正の関数は残っていない（Gemini は生成だけ）
    for name in (
        "call_check_llm",
        "call_chat_api",
        "check_api_settings",
        "check_provider_name",
        "parse_chat_json",
        "proofread_meta",
        "proofread_full_pass",
    ):
        check(f"no ai check helper {name}", hasattr(generate, name), False)
    generate_source = Path(generate.__file__).read_text(encoding="utf-8")
    for name in ("PROOFREAD_API_URL", "PROOFREAD_API_KEY", "PROOFREAD_MODEL"):
        check(
            f"no {name} in generate.py",
            name in generate_source,
            False,
        )

    # 既定（rules）は Gemini を 1 回も呼ばずに直す
    def never_call_gemini(*_args, **_kwargs):
        raise AssertionError("autofix_proofread で Gemini を呼んではいけない")

    original_call_gemini = generate.call_gemini
    generate.call_gemini = never_call_gemini
    generate.reset_gemini_usage()
    rules_meta = {
        "lines": [
            {"t": 1.0, "speaker_id": "a", "text": "そうですね、、そう。"},
            {"t": 4.0, "speaker_id": "b", "text": "今日は今日は寒い。"},
        ]
    }
    rules_out, rules_fixed = generate.autofix_proofread(
        rules_meta, argparse.Namespace(no_proofread=False)
    )
    check("autofix_proofread fixes", rules_fixed, 2)
    check(
        "autofix_proofread text",
        [line["text"] for line in rules_out["lines"]],
        ["そうですね、そう。", "今日は寒い。"],
    )
    check("autofix_proofread keeps t", [line["t"] for line in rules_out["lines"]], [1.0, 4.0])
    check("autofix_proofread no gemini", generate.gemini_calls_used(), 0)
    # 決定的（同じ入力なら同じ結果・2 回目は直すものが無い）
    again_out, again_fixed = generate.autofix_proofread(
        rules_meta, argparse.Namespace(no_proofread=False)
    )
    check("autofix_proofread idempotent fixed", again_fixed, 0)
    check(
        "autofix_proofread idempotent text",
        [line["text"] for line in again_out["lines"]],
        ["そうですね、そう。", "今日は寒い。"],
    )
    # `--no-proofread` は機械修正もしない
    off_meta = {
        "lines": [{"t": 1.0, "speaker_id": "a", "text": "そうですね、、そう。"}]
    }
    off_out, off_fixed = generate.autofix_proofread(
        off_meta, argparse.Namespace(no_proofread=True)
    )
    check("no-proofread skips autofix", off_fixed, 0)
    check("no-proofread keeps text", off_out["lines"][0]["text"], "そうですね、、そう。")
    generate.call_gemini = original_call_gemini

    # 1 枠の呼び出し上限（気づかないうちに呼びすぎるのを止める）
    os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
    generate.reset_gemini_usage()
    check("slot cap default", generate.gemini_slot_max_calls(), generate.DEFAULT_GEMINI_SLOT_MAX_CALLS)
    # 既定値は README / OVERVIEW の表（`20`）と揃える。48 枠/日 × 20 = 960 で
    # 1 モデル 2 本ぶんの 1000 RPD に収まる上限（24 にすると最悪 1152 で超える）。
    check("slot cap default is 20", generate.DEFAULT_GEMINI_SLOT_MAX_CALLS, 20)
    check("slot budget fresh", generate.gemini_slot_budget_left(), generate.DEFAULT_GEMINI_SLOT_MAX_CALLS)
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    check("slot budget after 1 call", generate.gemini_slot_budget_left(), generate.DEFAULT_GEMINI_SLOT_MAX_CALLS - 1)
    check("slot calls used", generate.gemini_calls_used(), 1)
    check("slot not exhausted", generate.gemini_slot_budget_exhausted(), False)
    os.environ["GEMINI_SLOT_MAX_CALLS"] = "1"
    check("slot cap from env", generate.gemini_slot_budget_exhausted(), True)
    os.environ["GEMINI_SLOT_MAX_CALLS"] = "0"
    check("slot cap disabled", generate.gemini_slot_budget_exhausted(), False)
    os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
    generate.reset_gemini_usage()
    # 締めの崩れは「作り直す余力」があるときだけ直す（追記で行数を戻したあとに
    # 作り直すと、行数が減って追記の残りも無くなる。実測 297 → 247 行）
    os.environ["GEMINI_SLOT_MAX_CALLS"] = "10"
    original_backend_call = generate.llm_backend_is_ollama
    generate.llm_backend_is_ollama = lambda: False  # type: ignore[assignment]
    try:
        generate.reset_gemini_usage()
        check("締めの作り直しは余力があるときだけ", generate.quality_rebuild_affordable(3), True)
        for _ in range(3):
            generate.touch_gemini_model("gemini-3.5-flash-lite")
        check("締めの作り直しは残りが少ないと止める", generate.quality_rebuild_affordable(3), False)
        check("締めの作り直しは範囲が少なければ許す", generate.quality_rebuild_affordable(1), True)
        # 作り直しのあとに追記の確保枠（`TOP_UP_RESERVE_CALLS` 回）を残せないなら
        # 作り直さない（smoke-37: 作り直しで 197 → 102 行になり追記も打ち切られた）
        reserve_cap = 3 * 2 + generate.TOP_UP_RESERVE_CALLS
        os.environ["GEMINI_SLOT_MAX_CALLS"] = str(reserve_cap)
        generate.reset_gemini_usage()
        check(
            "作り直しは追記の確保枠を残す",
            generate.quality_rebuild_affordable(3),
            True,
        )
        generate.touch_gemini_model("gemini-3.5-flash-lite")
        check(
            "確保枠を割るなら作り直さない",
            generate.quality_rebuild_affordable(3),
            False,
        )
    finally:
        generate.llm_backend_is_ollama = original_backend_call  # type: ignore[assignment]
        os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
        generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()

    # ---------------------------------------------------------------------
    # 宛先の切り替え（後付けのバイパス: `LLM_BACKEND=ollama`）
    # Gemini の経路は残したまま、`call_gemini` / `call_gemini_any` の入口だけで
    # ローカルの Ollama（`POST /api/chat`）へ回す。ここではその契約を固定する。
    # ---------------------------------------------------------------------
    os.environ.pop("LLM_BACKEND", None)
    check("llm backend default", generate.llm_backend(), "gemini")
    for value in ("ollama", "OLLAMA", "local"):
        os.environ["LLM_BACKEND"] = value
        check(f"llm backend {value}", generate.llm_backend(), "ollama")
    os.environ["LLM_BACKEND"] = "gemini"
    check("llm backend gemini", generate.llm_backend(), "gemini")
    # 不明な値は Gemini で続行する（黙って宛先を変えない）
    os.environ["LLM_BACKEND"] = "openai"
    check("llm backend unknown", generate.llm_backend(), "gemini")
    os.environ.pop("LLM_BACKEND", None)

    os.environ.pop("OLLAMA_URL", None)
    os.environ.pop("OLLAMA_MODEL", None)
    check("ollama url default", generate.ollama_url(), generate.OLLAMA_DEFAULT_URL)
    os.environ["OLLAMA_URL"] = "http://127.0.0.1:11434/api/"
    check("ollama url strips /api", generate.ollama_url(), "http://127.0.0.1:11434")
    os.environ.pop("OLLAMA_URL", None)
    check("ollama model default", generate.ollama_model(), generate.OLLAMA_DEFAULT_MODEL)
    os.environ["OLLAMA_MODEL"] = "qwen2.5:14b"
    check("ollama model from env", generate.ollama_model(), "qwen2.5:14b")
    check("ollama model explicit", generate.ollama_model("llama3.1:8b"), "llama3.1:8b")
    os.environ.pop("OLLAMA_MODEL", None)

    # キーは Ollama のとき不要（未設定でも止めない）。Gemini のときは従来どおり必須。
    os.environ.pop("GEMINI_API_KEY", None)
    os.environ["LLM_BACKEND"] = "ollama"
    # キーの値はログに出さない（空かどうかだけを見る）
    check("ollama needs no key", generate.llm_api_key() == "", True)
    os.environ["LLM_BACKEND"] = "gemini"
    try:
        generate.llm_api_key()
    except generate.GenerateError as err:
        check("gemini key required", err.code, "missing_env")
    else:
        check("gemini key required", "no error", "missing_env")
    os.environ.pop("LLM_BACKEND", None)

    # 打ち切りコード（Gemini 401/404 と同じ扱い）。範囲を変えても直らない失敗だけ。
    check("abort codes gemini", "gemini_model_not_found" in generate.LLM_ABORT_CODES, True)
    check("abort codes ollama", "ollama_model_not_found" in generate.LLM_ABORT_CODES, True)

    # エラーコードの対応（HTTP → 短いコード）
    check(
        "ollama 404 code",
        generate.error_from_ollama_status(404, "model 'x' not found").code,
        "ollama_model_not_found",
    )
    check(
        "ollama timeout code",
        generate.error_from_ollama_status(generate.HTTP_STATUS_TIMEOUT, "x").code,
        "ollama_timeout",
    )
    check(
        "ollama oom code",
        generate.error_from_ollama_status(500, "model requires more system memory").code,
        "ollama_oom",
    )
    check(
        "ollama network is unreachable",
        generate.ollama_transport_error(generate.GenerateError("network_error", "x")).code,
        "ollama_unreachable",
    )
    check(
        "ollama bad body is retryable",
        generate.ollama_transport_error(generate.GenerateError("invalid_json", "x")).code,
        "ollama_invalid_response",
    )
    check(
        "ollama text from chat",
        generate.extract_ollama_text({"message": {"content": ' {"a": 1} '}}),
        '{"a": 1}',
    )
    check("ollama text from generate", generate.extract_ollama_text({"response": "x"}), "x")

    # 送り先の切り替え: Ollama のときは /api/chat を叩き、Gemini の API は叩かない
    seen: list[dict] = []

    def fake_ollama(url, **kwargs):
        seen.append({"url": url, **kwargs})
        if url.endswith("/api/tags"):
            return {"models": [{"name": "qwen2.5:7b"}]}
        content = '{"sceneNote": "店内", "cast": ["a"], "attributes": {}, "lines": [], "se": []}'
        return {
            "model": "qwen2.5:7b",
            "message": {"role": "assistant", "content": content},
            "prompt_eval_count": 100,
            "eval_count": 50,
        }

    original_http_json = generate.http_json
    generate.http_json = fake_ollama  # type: ignore[assignment]
    generate.reset_gemini_usage()
    os.environ["LLM_BACKEND"] = "ollama"
    os.environ["OLLAMA_MODEL"] = "qwen2.5:7b"
    try:
        data = generate.call_gemini("prompt", "gemini-3.5-flash-lite", "")
        check("ollama call parses json", data.get("sceneNote"), "店内")
        check("ollama call url", seen[-1]["url"], "http://127.0.0.1:11434/api/chat")
        payload = seen[-1]["payload"]
        check("ollama payload model", payload["model"], "qwen2.5:7b")
        check("ollama payload format json", payload["format"], "json")
        check("ollama payload no stream", payload["stream"], False)
        check("ollama payload num_ctx", payload["options"].get("num_ctx"), 16384)
        check("ollama payload num_predict", payload["options"].get("num_predict"), 8192)
        check(
            "ollama never calls gemini",
            any("generativelanguage" in item["url"] for item in seen),
            False,
        )
        again, used = generate.call_gemini_any("prompt", "gemini-3.5-flash-lite", "")
        check("ollama any model", used, "qwen2.5:7b")
        check("ollama any parses json", again.get("sceneNote"), "店内")
        # 呼び出し回数は Gemini と同じ枠（GEMINI_SLOT_MAX_CALLS）で数える
        check("ollama counts slot calls", generate.gemini_calls_used(), 2)
        summary = generate.gemini_usage_summary()
        check("ollama usage summary", "ollama:qwen2.5:7b:calls=2" in summary, True)
        check("ollama usage tokens", "tokens=300" in summary, True)
        check("ollama not quota tight", generate.gemini_quota_tight(), False)
        check("self-check routes to ollama", generate.self_check_llm(argparse.Namespace(model="")), 0)

        # 枠の入口: モデル決めで 1 回だけ読み込む（ping は呼び出し回数に入れない）
        generate.reset_gemini_usage()
        check(
            "ollama models listed",
            generate.ollama_models(),
            ["qwen2.5:7b"],
        )
        check(
            "ollama resolve model",
            generate.resolve_ollama_model(argparse.Namespace(model=""), ""),
            "qwen2.5:7b",
        )
        check("ollama ping not counted", generate.gemini_calls_used(), 0)

        # Gemini の経路はそのまま（LLM_BACKEND を外すと Gemini のエンドポイントを叩く）
        gemini_urls: list[str] = []

        def fake_gemini(url, **_kwargs):
            gemini_urls.append(url)
            return {
                "candidates": [{"content": {"parts": [{"text": '{"sceneNote": "カフェ"}'}]}}],
                "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5},
            }

        os.environ.pop("LLM_BACKEND", None)
        os.environ.pop("OLLAMA_MODEL", None)
        generate.http_json = fake_gemini  # type: ignore[assignment]
        generate.reset_gemini_usage()
        out = generate.call_gemini("prompt", "gemini-3.5-flash-lite", "key")
        check("gemini path keeps working", out.get("sceneNote"), "カフェ")
        # URL の部分一致ではなく、パースしたホスト名で判定する（CodeQL の URL 検査対策）
        check(
            "gemini endpoint used",
            urlparse(gemini_urls[-1]).hostname == "generativelanguage.googleapis.com",
            True,
        )
        check("gemini usage summary", "gemini-3.5-flash-lite:calls=1" in generate.gemini_usage_summary(), True)
        # Ollama のモデル名は Gemini の候補に混ざらない（枯渇扱いもしない）
        check("gemini pool unaffected", generate.gemini_quota_tight(), False)
    finally:
        generate.http_json = original_http_json  # type: ignore[assignment]
        os.environ.pop("LLM_BACKEND", None)
        os.environ.pop("OLLAMA_MODEL", None)
        generate.reset_gemini_usage()

    # ---------------------------------------------------------------------
    # 日次使用量の置き場（スキーマ・内部 API）が揃っているか
    #   生成側だけ先にデプロイされると「記録は送るが受け皿が無い」状態になる
    #   （生成は止まらないが、90% の判定が効かない）。静的に突き合わせておく。
    # ---------------------------------------------------------------------
    root = Path(__file__).resolve().parents[1]
    schema_text = (root / "schema.sql").read_text(encoding="utf-8")
    check("schema has gemini_usage_daily", "CREATE TABLE IF NOT EXISTS gemini_usage_daily" in schema_text, True)
    check("schema keys usage by date+model", "PRIMARY KEY (usage_date, model)" in schema_text, True)
    usage_api = root / "functions" / "internal" / "gemini-usage.ts"
    check("gemini-usage endpoint exists", usage_api.is_file(), True)
    usage_src = usage_api.read_text(encoding="utf-8") if usage_api.is_file() else ""
    check("gemini-usage requires bearer", "isAuthorized(request, env)" in usage_src, True)
    check("gemini-usage increments", "ON CONFLICT (usage_date, model) DO UPDATE" in usage_src, True)
    check("gemini-usage reads pacific date", "pacificDateKey" in usage_src, True)
    check("gemini-usage does not read jst date", "jstDateKey" in usage_src, False)
    check("gemini-usage prefixes pt rows", "const PT_USAGE_KEY_PREFIX = 'pt:'" in usage_src, True)
    check("gemini-usage answers GET", "request.method === 'GET'" in usage_src, True)

    # --- 退店ドアより後ろの残り（2026-12-11 のデバッグ: `door_close` の 0.3 秒後に台詞）
    # 実測は `door_close` 1743.8 秒 →「ありがとうございました。」1744.1 秒 →
    # 環境音 1750.9 / 1768.9 / 1786.9。閉めた後に台詞が残ると「閉めたのに喋って
    # いる」ように聞こえ、そのあとの無言には気配が足されてしまう。
    def exit_lines(rows) -> list[dict]:
        return [
            {"t": t, "speaker_id": "a", "text": text, "present": ["a"]}
            for t, text in rows
        ]

    tail_case = exit_lines(
        [(1700.0, "じゃあ、そろそろ行きますね。"), (1744.1, "ありがとうございました。")]
    )
    tail_se = [
        {"t": 1743.8, "sound": "door_close"},
        {"t": 1750.9, "sound": "cup_put"},
        {"t": 1768.9, "sound": "page_turn"},
    ]
    kept, kept_se, dropped, door_added = generate.trim_after_exit_door(
        tail_case, tail_se, 1800.0
    )
    check("exit tail drops the line after door_close", dropped, 1)
    check("exit tail keeps the lines before the door", [line["t"] for line in kept], [1700.0])
    check(
        "exit tail drops the sounds after door_close",
        [item["t"] for item in kept_se],
        [1743.8],
    )
    check("exit tail keeps the existing door_close", door_added, 0)
    # 台詞はドアの前で終わっているが、**ドアのあとに効果音だけ**残る枠
    # （実測 2026-12-13 の 5 分デバッグ: door_close 292.0 秒の 0.6 秒後に chair_pull）。
    # 行を落とさず閉まる音も足さないため、以前は早期 return で `se` を捨てて
    # `[WARN] exit_tail=line0/se1` が残った。se の掃除だけでも返すことを固定する。
    se_only_lines = exit_lines([(280.0, "じゃあ、またね。")])
    se_only_se = [
        {"t": 292.0, "sound": "door_close"},
        {"t": 292.6, "sound": "chair_pull"},
    ]
    se_only_kept, se_only_kept_se, se_only_dropped, se_only_added = (
        generate.trim_after_exit_door(se_only_lines, se_only_se, 300.0)
    )
    check(
        "exit tail drops sounds after the door without dropping lines",
        (se_only_dropped, se_only_added),
        (0, 0),
    )
    check(
        "exit tail keeps only the door_close in that case",
        [str(item.get("sound")) for item in se_only_kept_se],
        ["door_close"],
    )
    check("exit tail keeps the last line in that case", len(se_only_kept), 1)
    # `fill_ambience_gaps()` は閉めたドアのあとに気配を置かない（逆転した枠でも）
    filled, _filled_count, _short_left = generate.fill_ambience_gaps(
        tail_case, [{"t": 1743.8, "sound": "door_close"}], 1800.0
    )
    check(
        "ambience does not follow door_close",
        [
            item["t"]
            for item in filled
            if generate.to_float(item.get("t"), 0.0) > 1743.8
        ],
        [],
    )
    check(
        "exit tail ignores slots without a tail door",
        generate.trim_after_exit_door(
            tail_case, [{"t": 60.0, "sound": "door_bell"}], 1800.0
        )[2:],
        (0, 0),
    )
    check(
        "exit tail keeps a correct ending",
        generate.trim_after_exit_door(
            exit_lines([(1740.0, "失礼します。")]),
            [{"t": 1743.0, "sound": "door_close"}],
            1800.0,
        )[2:],
        (0, 0),
    )
    bell_kept, bell_se, bell_dropped, bell_added = generate.trim_after_exit_door(
        exit_lines([(1700.0, "ごちそうさま。")]),
        [{"t": 1765.0, "sound": "door_bell"}],
        1800.0,
    )
    check(
        "exit tail adds door_close when only a bell sounds",
        (bell_dropped, bell_added),
        (0, 1),
    )
    check(
        "exit tail ends with door_close",
        [str(item.get("sound")) for item in bell_se],
        ["door_bell", "door_close"],
    )
    check("exit tail keeps the bell itself", len(bell_kept), 1)
    # 台詞の途中で鳴っている閉まる音は、最後の台詞のあとへ打ち直す（二重に残さない）
    moved_kept, moved_se, moved_dropped, moved_added = generate.trim_after_exit_door(
        exit_lines([(1740.0, "今日はありがとうございました。")]),
        [{"t": 1741.0, "sound": "door_close"}],
        1800.0,
    )
    check(
        "exit tail replaces a door_close inside the last line",
        (moved_dropped, moved_added),
        (0, 1),
    )
    check(
        "exit tail leaves one door_close at the end",
        [str(item.get("sound")) for item in moved_se],
        ["door_close"],
    )
    check("exit tail closes after the last line", moved_se[-1]["t"] > 1741.0, True)
    # ドアのあとに会話が続く枠は、行を消さずに閉まる音を最後へ打ち直す
    many_kept, many_se, many_dropped, many_added = generate.trim_after_exit_door(
        exit_lines(
            [
                (1740.0, "そろそろ出ましょうか。"),
                (1742.0, "そうですね。"),
                (1744.0, "また来ます。"),
                (1746.0, "お気をつけて。"),
            ]
        ),
        [{"t": 1739.0, "sound": "door_close"}],
        1800.0,
    )
    check(
        "exit tail keeps a conversation that continues after the door",
        (many_dropped, len(many_kept)),
        (0, 4),
    )
    check("exit tail moves the close after that conversation", many_added, 1)
    check(
        "exit tail leaves one door_close for that conversation",
        [str(item.get("sound")) for item in many_se],
        ["door_close"],
    )
    # 閉めたあとにベル＝別の組の入店。後ろの台詞は新しい客のものなので触らない
    swap_kept, swap_se_kept, swap_dropped, swap_added = generate.trim_after_exit_door(
        exit_lines([(1700.0, "また来ます。"), (1790.0, "こんばんは。")]),
        [{"t": 1743.8, "sound": "door_close"}, {"t": 1789.0, "sound": "door_bell"}],
        1800.0,
    )
    check(
        "exit tail leaves an arrival after the close",
        (swap_dropped, swap_added, len(swap_kept), len(swap_se_kept)),
        (0, 0, 2, 2),
    )
    # 同じ別れの挨拶の言い直しは、締めの窓の中で 3 回目から落とす。語彙は
    # `farewell_tail_term()` に揃えたので「また明日」も対象になる（2026-12-11）
    loop_kept, loop_dropped = generate.trim_farewell_loop(
        exit_lines(
            [
                (1700.0, "じゃあ、そろそろ。"),
                (1710.0, "また明日。"),
                (1720.0, "また明日。"),
                (1730.0, "また明日。"),
                (1740.0, "お気をつけて。"),
            ]
        ),
        1800.0,
    )
    check("farewell loop drops the third repeat", loop_dropped, 1)
    check("farewell loop keeps the first two", len(loop_kept), 4)
    check(
        "farewell loop leaves a different greeting",
        str(loop_kept[-1]["text"]),
        "お気をつけて。",
    )
    # 失敗理由の文面（2026-12-16）: 8 分の台本に別々の挨拶を 2 回並べた型は、
    # 「「お気をつけて」を 1 回使っている」では何が上限超えなのか読めなかった。
    # 合計と上限（1 時間換算）を書く。
    short_farewell = exit_lines(
        [(400.0, "それでは、お気をつけて。"), (470.0, "また来ますね。")]
    )
    check(
        "quality blockers spell out the farewell total and limit",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": short_farewell, "se": []}, 480.0
            )
            if "別れの挨拶が合計" in item
        ],
        [
            "別れの挨拶が合計 2 回（一番多い「お気をつけて」が 1 回）。"
            "8 分の台本では 1.7 回まで（締めの挨拶で尺を増やしている）"
        ],
    )
    # 完全キュー型の暫定緩和（2026-12-17）: 尺を台本から決めるため 8 分の台本に
    # 別々の挨拶を 1 回ずつ（1 人 1 行）並べただけで 1 時間換算の上限
    # （1.7 回）を超えて quality_blocked になっていた。緩和中は合計の 1 時間換算
    # で落とさず、同じ挨拶の連呼（上限 FAREWELL_GREETING_MAX_SAME 回超え）だけ残す。
    check(
        "queue blockers relax the per-hour farewell total",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": short_farewell, "se": []}, 480.0, queue=True
            )
            if "別れの挨拶" in item
        ],
        [],
    )
    queue_loop_farewell = exit_lines(
        [
            (300.0, "そろそろ出ますか。"),
            (320.0, "お疲れ様でした。"),
            (340.0, "お疲れ様でした。"),
            (360.0, "お疲れ様でした。"),
            (380.0, "お疲れ様でした。"),
            (400.0, "お疲れ様でした。"),
        ]
    )
    check(
        "queue blockers still flag the same farewell repeated",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": queue_loop_farewell, "se": []}, 480.0, queue=True
            )
            if "お疲れ様" in item
        ],
        ["別れの挨拶「お疲れ様」を 5 回使っている（締めの挨拶で尺を増やしている）"],
    )
    # 18:00 の枠（実測 2026-12-17）: 65 行・尺 860 秒（行が長いので尺が伸びる）で
    # 「ほぼ無音」の下限 74 行に届かず quality_blocked。完全キュー型は尺が行数から
    # 決まるので、緩和中はこの検査で落とさない（固定枠の検査は残す）。
    thin_65_lines = [
        {
            "t": float(index * 9),
            "speaker_id": "a" if index % 2 == 0 else "b",
            "text": f"これは{index}番目の確認用の台詞です。",
            "present": ["a", "b"],
        }
        for index in range(65)
    ]
    check(
        "queue blockers relax the thin floor (65 lines in 860s)",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": thin_65_lines, "se": []}, 860.0, queue=True
            )
            if "ほぼ無音" in item
        ],
        [],
    )
    check(
        "fixed-slot blockers still flag the thin floor",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": thin_65_lines, "se": []}, 860.0
            )
            if "ほぼ無音" in item
        ],
        ["行数が 65 行で「ほぼ無音」の下限 74 行未満（ほぼ無音）"],
    )
    # 緩和は既定で有効（QUEUE_RELAXED_GATES=0 で旧検査へ戻せる）。
    check(
        "queue gates are relaxed by default",
        (generate.QUEUE_RELAXED_GATES_ENV, generate.queue_gates_relaxed()),
        ("QUEUE_RELAXED_GATES", True),
    )
    saved_relax = os.environ.get(generate.QUEUE_RELAXED_GATES_ENV)
    try:
        os.environ[generate.QUEUE_RELAXED_GATES_ENV] = "0"
        check(
            "QUEUE_RELAXED_GATES=0 restores the farewell total blocker",
            [
                item
                for item in generate.script_quality_blockers(
                    {"lines": short_farewell, "se": []}, 480.0, queue=True
                )
                if "別れの挨拶が合計" in item
            ],
            [
                "別れの挨拶が合計 2 回（一番多い「お気をつけて」が 1 回）。"
                "8 分の台本では 1.7 回まで（締めの挨拶で尺を増やしている）"
            ],
        )
        check(
            "QUEUE_RELAXED_GATES=0 restores the thin floor blocker",
            [
                item
                for item in generate.script_quality_blockers(
                    {"lines": thin_65_lines, "se": []}, 860.0, queue=True
                )
                if "ほぼ無音" in item
            ],
            ["行数が 65 行で「ほぼ無音」の下限 74 行未満（ほぼ無音）"],
        )
        check(
            "queue_gates_relaxed is off with QUEUE_RELAXED_GATES=0",
            generate.queue_gates_relaxed(),
            False,
        )
    finally:
        if saved_relax is None:
            os.environ.pop(generate.QUEUE_RELAXED_GATES_ENV, None)
        else:
            os.environ[generate.QUEUE_RELAXED_GATES_ENV] = saved_relax
    # 締めの崩れは作り直しの対象（再指示に 1 行足す。2026-12-11）。
    # 1〜2 行の食い込みは `trim_after_exit_door()` が直すので作り直さない。
    check(
        "quality blockers leave a tail the trim can fix",
        [
            item
            for item in generate.script_quality_blockers({"lines": tail_case, "se": tail_se}, 1800.0)
            if "閉めたドア" in item
        ],
        [],
    )
    after_close = exit_lines(
        [(1740.0, "そろそろ出ますか。"), (1750.0, "そうですね。"), (1760.0, "また来ます。")]
    )
    check(
        "quality blockers flag a conversation after the close",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": after_close, "se": [{"t": 1739.0, "sound": "door_close"}]},
                1800.0,
            )
            if "閉めたドア" in item
        ],
        ["閉めたドア（t=1739）のあとに台詞が 3 行続いている"],
    )
    check(
        "quality blockers stay quiet for a correct ending",
        [
            item
            for item in generate.script_quality_blockers(
                {
                    "lines": exit_lines([(1740.0, "失礼します。")]),
                    "se": [{"t": 1743.0, "sound": "door_close"}],
                },
                1800.0,
            )
            if "閉めたドア" in item
        ],
        [],
    )
    check(
        "quality retry hint mentions the closed door",
        "閉めたドア（door_close）のあとには台詞も効果音も置かない" in generate.quality_retry_hint(["x"]),
        True,
    )
    # 組（顔ぶれ）の入れ替わりに合図の音が無い／同じ話題を別の組でやり直す、も
    # 作り直しの対象（2026-12-12。`present` が無い台本はペアの変化で推定する）。
    handover_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "今日は寒いね。"},
        {"t": 20.0, "speaker_id": "b", "text": "手が冷たいね。"},
        {"t": 40.0, "speaker_id": "a", "text": "コートを出そう。"},
        {"t": 60.0, "speaker_id": "b", "text": "そろそろ出そう。"},
        {"t": 300.0, "speaker_id": "c", "text": "こんばんは。"},
        {"t": 320.0, "speaker_id": "d", "text": "空いてますね。"},
        {"t": 340.0, "speaker_id": "c", "text": "窓際にしよう。"},
        {"t": 360.0, "speaker_id": "d", "text": "静かでいいね。"},
    ]
    check(
        "quality blockers flag a handover without a cue",
        [
            item
            for item in generate.script_quality_blockers({"lines": handover_lines, "se": []}, 1800.0)
            if "合図の音が無い" in item
        ],
        ["t=300 で全員入れ替えがあるのに合図の音が無い"],
    )
    check(
        "quality blockers accept a handover with a door_open (door_bell is transition-only)",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": handover_lines, "se": [{"t": 298.0, "sound": "door_open"}]},
                1800.0,
            )
            if "合図の音が無い" in item
        ],
        [],
    )
    motif_lines = [
        {"t": 0.0, "present": ["a", "b"], "speaker_id": "a", "text": "引き出しの整理をしたよ。"},
        {"t": 20.0, "present": ["a", "b"], "speaker_id": "b", "text": "片付けると気持ちいいね。"},
        {"t": 40.0, "present": ["a", "b"], "speaker_id": "a", "text": "小物も一軍だけ残した。"},
        {"t": 60.0, "present": ["a", "b"], "speaker_id": "b", "text": "それは進んだね。"},
        {"t": 600.0, "present": ["c", "d"], "speaker_id": "c", "text": "今日は片付けの話をしたよ。"},
        {"t": 620.0, "present": ["c", "d"], "speaker_id": "d", "text": "整理は大事だよね。"},
        {"t": 640.0, "present": ["c", "d"], "speaker_id": "c", "text": "引き出しも見直した。"},
        {"t": 660.0, "present": ["c", "d"], "speaker_id": "d", "text": "うちもやろうかな。"},
    ]
    check(
        "quality blockers flag a repeated motif",
        [
            item
            for item in generate.script_quality_blockers({"lines": motif_lines, "se": []}, 1800.0)
            if "同じ話題" in item
        ],
        ["同じ話題（片付け・整理）を 2 組で 6 行やり直している"],
    )
    check(
        "quality retry hint mentions the handover cue",
        "音の無いまま次の組の会話を始めない" in generate.quality_retry_hint(["x"]),
        True,
    )
    check(
        "quality retry hint mentions the motif rule",
        "組が変わったら話題も変える" in generate.quality_retry_hint(["x"]),
        True,
    )

    # --- 枠の途中の別れラリー（機械的に落とす）------------------------------
    # 2026-12-13 の 12 枠は 21:30 / 22:00 / 22:30 / 01:00 / 01:30 / 00:00 で
    # 8〜17 行の別れの挨拶を中盤に並べ、そのあと会話を再開していた。
    rally_lines = [
        {"t": 40.0, "speaker_id": "a", "text": "今日は寒いね。"},
        {"t": 46.0, "speaker_id": "b", "text": "ほんと、手がかじける。"},
        {"t": 60.0, "speaker_id": "a", "text": "お疲れ様でした。"},
        {"t": 66.0, "speaker_id": "b", "text": "ありがとうございました。"},
        {"t": 72.0, "speaker_id": "a", "text": "また明日。"},
        {"t": 78.0, "speaker_id": "b", "text": "お気をつけて。"},
        {"t": 84.0, "speaker_id": "a", "text": "さようなら。"},
        {"t": 90.0, "speaker_id": "b", "text": "またね。"},
        {"t": 96.0, "speaker_id": "a", "text": "おやすみなさい。"},
        {"t": 100.0, "speaker_id": "b", "text": "失礼します。"},
        {"t": 120.0, "speaker_id": "a", "text": "そういえば、新しい豆が入ったらしいよ。"},
        {"t": 126.0, "speaker_id": "b", "text": "へえ、飲んでみたいな。"},
        {"t": 132.0, "speaker_id": "a", "text": "明日にでも頼んでみよう。"},
        {"t": 138.0, "speaker_id": "b", "text": "いいね、楽しみにしてる。"},
    ]
    kept, dropped = generate.compress_mid_farewell_rallies(rally_lines, [], 1800.0)
    check("mid farewell drops the rally", dropped, 8)
    check(
        "mid farewell keeps the conversation",
        [line["text"] for line in kept],
        [
            "今日は寒いね。",
            "ほんと、手がかじける。",
            "そういえば、新しい豆が入ったらしいよ。",
            "へえ、飲んでみたいな。",
            "明日にでも頼んでみよう。",
            "いいね、楽しみにしてる。",
        ],
    )
    # 中盤のラリーは機械的に落とすが、**作り直しの対象にはしない**（2026-12-14 の
    # 較正）。公開済み 40 本のうち 14 本が「枠の途中で別れの挨拶が 4〜6 行」で
    # 落ちており、4 行の「お疲れ様でした」は自然会話でも出る。警告（ログ）だけ残す。
    check(
        "mid farewell warns but does not block the rally",
        [
            item
            for item in generate.script_quality_blockers({"lines": rally_lines, "se": []}, 1800.0)
            if "枠の途中" in item
        ],
        [],
    )
    # ドア音（本物の入れ替わり）が近い塊は落とさない＝ブロッカーも出さない
    door_se = [{"t": 80.0, "sound": "door_close"}]
    again, kept_door = generate.compress_mid_farewell_rallies(rally_lines, door_se, 1800.0)
    check("mid farewell keeps a real group swap", kept_door, 0)
    check(
        "mid farewell does not block a real group swap",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": rally_lines, "se": door_se}, 1800.0
            )
            if "枠の途中" in item
        ],
        [],
    )

    # --- 1 行だけの偽の別れ（クラスタにならない）----------------------------
    # 2026-12-14 の 894 秒は「ではこれで」の 1 行だけで、前後に通常会話が
    # 続いていた。2 行クラスタの検査にも掛からないため、単発の窓で落とす。
    solo_lines = [
        {"t": 300.0, "speaker_id": "a", "text": "今日は寒いね。"},
        {"t": 400.0, "speaker_id": "b", "text": "ほんと、手がかじける。"},
        {"t": 420.0, "speaker_id": "a", "text": "ではこれで。"},
        {"t": 426.0, "speaker_id": "b", "text": "うん、わかった。"},
        {"t": 432.0, "speaker_id": "a", "text": "気をつけてね。"},
        {"t": 480.0, "speaker_id": "b", "text": "そういえば、新しい豆が入ったらしいよ。"},
        {"t": 490.0, "speaker_id": "a", "text": "へえ、飲んでみたいな。"},
        {"t": 500.0, "speaker_id": "b", "text": "明日にでも頼んでみよう。"},
    ]
    solo_kept, solo_dropped = generate.compress_mid_farewell_rallies(solo_lines, [], 1800.0)
    check("mid farewell drops a solo goodbye", solo_dropped, 3)
    check(
        "mid farewell keeps the talk after a solo goodbye",
        [line["text"] for line in solo_kept],
        [
            "今日は寒いね。",
            "ほんと、手がかじける。",
            "そういえば、新しい豆が入ったらしいよ。",
            "へえ、飲んでみたいな。",
            "明日にでも頼んでみよう。",
        ],
    )
    solo_door_kept, solo_door_dropped = generate.compress_mid_farewell_rallies(
        solo_lines, [{"t": 430.0, "sound": "door_close"}], 1800.0
    )
    check("mid farewell keeps a solo goodbye next to a door", solo_door_dropped, 0)
    check("mid farewell keeps all lines next to a door", len(solo_door_kept), len(solo_lines))

    # --- 動作の説明（ト書き）がセリフに混ざる--------------------------------
    tokugaki_lines = [
        {"t": 10.0, "present": ["a"], "speaker_id": "a", "text": "今夜は冷えますね。"},
        {"t": 20.0, "present": ["a"], "speaker_id": "a", "text": "カップを丁寧に受け皿へと戻す。"},
        {"t": 30.0, "present": ["a"], "speaker_id": "a", "text": "伝票を端に寄せる。"},
    ]
    check(
        "quality blockers flag tokugaki",
        [
            item
            for item in generate.script_quality_blockers({"lines": tokugaki_lines, "se": [], "cast": [{"id": "a"}]}, 1800.0)
            if "ト書き" in item
        ],
        ["動作の説明（ト書き）がセリフに 2 行混ざっている"],
    )

    # --- 1 人枠なのに居ない相手へ呼びかけている------------------------------
    solo_lines = [
        {"t": 10.0, "present": ["a"], "speaker_id": "a", "text": "夜が明けるのは早いな。"},
        {"t": 20.0, "present": ["a"], "speaker_id": "a", "text": "ねえ、先輩はどうしてる？"},
        {"t": 30.0, "present": ["a"], "speaker_id": "a", "text": "先輩の言う通りだな。"},
    ]
    check(
        "quality blockers flag a phantom partner",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": solo_lines, "se": [], "cast": [{"id": "a"}]}, 1800.0
            )
            if "呼びかけ" in item
        ],
        ["出演が 1 人なのに居ない相手へ呼びかけている（ねえ など）"],
    )
    check(
        "quality blockers ignore call-outs with two cast members",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": solo_lines, "se": [], "cast": [{"id": "a"}, {"id": "b"}]}, 1800.0
            )
            if "呼びかけ" in item
        ],
        [],
    )
    # 1 人枠は電話の相手（声は無い）と話す枠だけ。電話の効果音も「もしもし」も
    # 無ければ、店内の独白で会話が成立していない（実測 2026-12-14T08:00 は
    # 出演 1 人・電話の効果音なし・同じ人が 116 行のまま公開された）。
    check(
        "quality blockers flag a solo monologue without a phone",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": solo_lines, "se": [], "cast": [{"id": "a"}]}, 1800.0
            )
            if "電話の効果音" in item
        ],
        ["出演が 1 人なのに電話の効果音・通話の書き出しが無い（独白で会話が成立していない）"],
    )
    check(
        "quality blockers accept a solo phone call",
        [
            item
            for item in generate.script_quality_blockers(
                {
                    "lines": solo_lines,
                    "se": [{"t": 5.0, "sound": "phone_vibrate"}],
                    "cast": [{"id": "a"}],
                },
                1800.0,
            )
            if "電話の効果音" in item
        ],
        [],
    )
    check(
        "quality blockers ignore a phone-less scene with two cast members",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": solo_lines, "se": [], "cast": [{"id": "a"}, {"id": "b"}]}, 1800.0
            )
            if "電話の効果音" in item
        ],
        [],
    )
    # --- 話題が毎行入れ替わる（語彙が一致しないピンポン）----------------------
    scatter_words = [
        "水彩", "掃除", "料理", "旅行", "写真", "音楽", "読書", "映画", "庭仕事",
        "盆栽", "陶芸", "登山", "将棋", "華道", "茶道", "書道", "編物", "刺繍",
        "鉄道", "模型", "絵画",
        # ゲートのしきい値（40 行）を超える長さを作るための続き（隣の行と重ならない語）。
        # `topic_words()` が内容語を拾えない短い語（「釣り」「器」など）は使わない
        # （内容語が空の行は連続を切るので、散らばりにならない）。
        "自転車", "天体観測", "昆虫", "ヨガ", "ランニング", "手帳", "地図",
        "コーヒー", "パン焼き", "漬物", "味噌", "古着", "アクセサリー",
        "パズル", "ボードゲーム", "カメラ", "レコード", "演劇", "園芸", "水槽",
        "パスタ", "紅茶",
    ]

    def scatter_lines(count: int) -> list[dict]:
        return [
            {
                "t": float(index * 10),
                "present": ["a", "b"],
                "speaker_id": "a" if index % 2 == 0 else "b",
                "text": f"{scatter_words[index]}の話をしています。",
            }
            for index in range(count)
        ]

    check(
        "quality blockers flag a long topic scatter",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": scatter_lines(41), "se": [], "cast": [{"id": "a"}, {"id": "b"}]},
                1800.0,
            )
            if "隣の行と話題" in item
        ],
        [
            "t=0 から 40 行、隣の行と話題がつながっていない"
            "（1〜2 行おきに別の話題へ飛んでいる）"
        ],
    )
    # 20 行でゲートしていた頃は、公開済みの台本でも 40 本中 17 本が落ちた
    # （18:30=21 行 / 19:00=20 行 / 19:30=14 行）。通っていた長さは通す。
    check(
        "quality blockers allow a 21-line topic scatter (was blocked at 20)",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": scatter_lines(21), "se": [], "cast": [{"id": "a"}, {"id": "b"}]},
                1800.0,
            )
            if "隣の行と話題" in item
        ],
        [],
    )
    check(
        "quality blockers allow a short topic scatter",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": scatter_lines(8), "se": [], "cast": [{"id": "a"}, {"id": "b"}]},
                1800.0,
            )
            if "隣の行と話題" in item
        ],
        [],
    )
    # しきい値を 20 行へ戻すと、また公開済みの台本が散らばりだけで落ちる
    # （2026-12-14 の 20:00 枠は 3 回続けて quality_blocked になった）。
    check(
        "scatter threshold stays calibrated (>= 40 lines)",
        generate.TOPIC_SCATTER_BLOCK_RUN >= 40,
        True,
    )
    # --- 同じ役の行の重複（同じ話者が続けて話す・言い直し）--------------------
    # 2 連以上は `merge_same_speaker_turns()` でまとめるが、補修後に残ったら
    # ブロッカーにする（プロンプトの「1 行ごとに話者を交代」と同じ線引き）。1 人枠は対象外。
    same_run_lines = [
        {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
        {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
        {"t": 14.0, "speaker_id": "a", "text": "手袋も出しました。"},
        {"t": 21.0, "speaker_id": "a", "text": "朝は特に冷えます。"},
        {"t": 28.0, "speaker_id": "b", "text": "そうですね。"},
    ]
    check(
        "quality blockers flag a 4-line same-speaker run",
        [
            item
            for item in generate.script_quality_blockers(
                {"lines": same_run_lines, "se": [], "cast": [{"id": "a"}, {"id": "b"}]},
                1800.0,
            )
            if "同じ役が" in item
        ],
        [
            "t=0 から同じ役が 4 行続けて話している"
            "（1 行ごとに話者を交代する。1 人枠は除く）"
        ],
    )
    check(
        "quality blockers flag a 2-line same-speaker run",
        [
            item
            for item in generate.script_quality_blockers(
                {
                    "lines": same_run_lines[:2] + [same_run_lines[-1]],
                    "se": [],
                    "cast": [{"id": "a"}, {"id": "b"}],
                },
                1800.0,
            )
            if "同じ役が" in item
        ],
        [
            "t=0 から同じ役が 2 行続けて話している"
            "（1 行ごとに話者を交代する。1 人枠は除く）"
        ],
    )
    check(
        "quality blockers flag a same-speaker near duplicate",
        [
            item
            for item in generate.script_quality_blockers(
                {
                    "lines": [
                        {
                            "t": 16.0,
                            "speaker_id": "a",
                            "text": "この席で眺めていると、遠い世界のことのように思えてくる。",
                        },
                        {
                            "t": 23.0,
                            "speaker_id": "a",
                            "text": "この席で眺めていると、遠い世界のことのように思える",
                        },
                        {"t": 30.0, "speaker_id": "b", "text": "そうですね。"},
                    ],
                    "se": [],
                    "cast": [{"id": "a"}, {"id": "b"}],
                },
                1800.0,
            )
            if "言い直している" in item
        ],
        [
            "t=16 と t=23 で同じ役がほぼ同じ台詞を言い直している"
            "（直前の行と同じ内容・言い回しを書かない）"
        ],
    )
    check(
        "quality blockers exempt a 1-person slot from same-speaker runs",
        [
            item
            for item in generate.script_quality_blockers(
                {
                    "lines": [
                        {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
                        {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
                        {"t": 14.0, "speaker_id": "a", "text": "手袋も出しました。"},
                        {"t": 21.0, "speaker_id": "a", "text": "朝は特に冷えます。"},
                    ],
                    "se": [],
                    "cast": [{"id": "a"}],
                },
                1800.0,
            )
            if "同じ役が" in item or "言い直している" in item
        ],
        [],
    )
    check(
        "quality retry hint mentions same-speaker duplication",
        "同じ役の行を重複させない" in generate.quality_retry_hint(["x"]),
        True,
    )
    check(
        "quality retry hint mentions narration",
        "動作の説明" in generate.quality_retry_hint(["x"]),
        True,
    )
    check(
        "quality retry hint mentions topic pingpong",
        "A→B→A" in generate.quality_retry_hint(["x"]),
        True,
    )
    check(
        "quality retry hint makes a solo slot a phone call",
        (
            "電話" in generate.quality_retry_hint(["x"])
            and "もしもし" in generate.quality_retry_hint(["x"])
            and "phone_vibrate" in generate.quality_retry_hint(["x"])
        ),
        True,
    )
    check(
        "quality retry hint mentions the phantom partner",
        "居ない相手への呼びかけ" in generate.quality_retry_hint(["x"]),
        True,
    )

    # --- プロンプト実験モード（SCENARIO_RAW_MODE・既定 ON）-------------------------
    # チェック・修復・設定の反映を止め、scripts/prompt_raw.txt だけで台本を作る。
    # 既定 ON、`SCENARIO_RAW_MODE=0` で従来の全工程へ戻せる。
    saved_raw = os.environ.get(generate.RAW_MODE_ENV)
    try:
        os.environ.pop(generate.RAW_MODE_ENV, None)
        check("raw mode is on by default", generate.scenario_raw_mode(), True)
        os.environ[generate.RAW_MODE_ENV] = "0"
        check(
            "SCENARIO_RAW_MODE=0 restores the legacy pipeline",
            generate.scenario_raw_mode(),
            False,
        )
    finally:
        if saved_raw is None:
            os.environ.pop(generate.RAW_MODE_ENV, None)
        else:
            os.environ[generate.RAW_MODE_ENV] = saved_raw

    raw_config = {
        "slot": "2026-12-18T06:30",
        "timeOfDay": "morning",
        "season": {"label": "冬", "month": "12月"},
        "cast": [
            {
                "id": "a",
                "gender": "女性",
                "ageGroup": "20代",
                "name": "佐藤",
                "persona": "落ち着き",
            },
            {
                "id": "b",
                "gender": "男性",
                "ageGroup": "30代",
                "name": "鈴木",
                "persona": "冗談好き",
            },
        ],
        "config": {
            "basePrompt": "D1_BASE_PROMPT_MARKER",
            "theme": "お題マーカー",
            "topicSeeds": "種マーカー",
        },
        "durationSec": 1500,
        "durationMode": "scenario",
        "minLines": 200,
        "maxDurationSec": 10800,
    }
    raw_prompt = generate.build_raw_prompt(raw_config, 1500.0)
    check(
        "raw prompt fills cast blocks",
        "speaker_id: a" in raw_prompt and "speaker_id: b" in raw_prompt,
        True,
    )
    check(
        "raw prompt ignores D1 base_prompt / topic seeds",
        ("D1_BASE_PROMPT_MARKER" in raw_prompt) or ("種マーカー" in raw_prompt),
        False,
    )
    # デバッグ / 枠プランの指定は結果に反映する（お題・人数・尺・行目標）。
    check(
        "raw prompt reflects the slot theme",
        ("お題: 「お題マーカー」" in raw_prompt) and ("【この枠のお題】" in raw_prompt),
        True,
    )
    check(
        "raw prompt asks every cast member to speak",
        "この枠は 2 人です。" in raw_prompt and "2 人全員の speaker_id" in raw_prompt,
        True,
    )
    check(
        "raw prompt reflects the queue line target (minLines)",
        ("約 200 行" in raw_prompt)
        and ("240 行前後" in raw_prompt)
        and ("最低 140 行" in raw_prompt),
        True,
    )
    check(
        "raw queue floor is 70% of the line target (min 20)",
        (
            generate.raw_queue_floor(100),
            generate.raw_queue_floor(200),
            generate.raw_queue_floor(0),
        ),
        (70, 140, 0),
    )
    repaired = generate.parse_json_object(
        '{"lines": [{"speaker_id": "a", "text": "雪ですね。"},'
        ' {"speaker_id": "b", "text": "本当に。"\n  ], "se": []}'
    )
    check(
        "parse_json_object closes a missing brace before ]",
        len(repaired.get("lines") or []),
        2,
    )
    repaired_eof = generate.parse_json_object(
        '{"lines": [{"speaker_id": "a", "text": "雪ですね。"'
    )
    check(
        "parse_json_object closes a missing brace at EOF",
        repaired_eof["lines"][0]["text"],
        "雪ですね。",
    )
    invalid_raised = ""
    try:
        generate.parse_json_object('{"lines": [truncated')
    except generate.GenerateError as err:
        invalid_raised = err.code
    check("parse_json_object still rejects broken json", invalid_raised, "gemini_invalid_json")
    check(
        "raw prompt treats the script as one self-contained slot",
        ("その枠だけで聞いて完結する 1 本の会話です" in raw_prompt)
        and ("前後の枠とは別の会話として配信されます" in raw_prompt)
        and ("1 回分の配信枠です" in raw_prompt)
        and ("この 1 本だけで着地させます" in raw_prompt)
        and ("前のブロックの会話の続きから始まり" not in raw_prompt),
        True,
    )
    check(
        "raw prompt bans farewells even when someone leaves",
        ("退店する場面でも" in raw_prompt)
        and ("最後の挨拶" in raw_prompt)
        and ("最後の 10 行" in raw_prompt)
        and ("行頭の「……」" in raw_prompt),
        True,
    )
    check(
        "raw prompt reflects --queue-lines",
        "約 500 行" in generate.build_raw_prompt(raw_config, 900.0, 500),
        True,
    )
    saved_scene_profile = os.environ.get("SCENE_PROFILE")
    try:
        os.environ["SCENE_PROFILE"] = "normal"
        raw_fixed_prompt = generate.build_raw_prompt(
            {**raw_config, "durationMode": "fixed", "minLines": None, "durationSec": 900},
            900.0,
        )
    finally:
        if saved_scene_profile is None:
            os.environ.pop("SCENE_PROFILE", None)
        else:
            os.environ["SCENE_PROFILE"] = saved_scene_profile
    check(
        "raw prompt reflects the fixed duration (--minutes)",
        ("約 15 分" in raw_fixed_prompt) and ("100〜120 行" in raw_fixed_prompt),
        True,
    )
    check(
        "raw prompt scales the topic count to the line target",
        ("6〜8 個" in raw_prompt) and ("3〜4 個" in raw_fixed_prompt),
        True,
    )
    check("raw prompt has no unresolved placeholders", generate.unresolved_placeholders(raw_prompt), [])
    check(
        "raw prompt bans farewells and exit scenes",
        ("別れ" in raw_prompt)
        and ("exit_sequence" in raw_prompt)
        and ("{ending_type}" not in raw_prompt),
        True,
    )
    # 2026-12-20 06:08 の 33 本の実測: 最後が問いかけ（8 本）・天気の出だし（21 本）・
    # 日付の数え方/干支・キャスト属性の重複。どれもプロンプトの規則で抑える。
    check(
        "raw prompt bans ending the script on a question",
        ("最後の台詞は、小さな結論や気づいた事実・つぶやきの具体的な一言" in raw_prompt)
        and ("質問・確認・同意を求める形" in raw_prompt)
        and ("具体的な一言か質問" not in raw_prompt)
        and ("一言・質問・言いかけ" not in raw_prompt),
        True,
    )
    # 2026-12-23: 「会話の途中で終える」設計は、枠ごとに別の会話として配信される
    # 完全キュー型と食い違い、試聴で「会話が途中で切れた」と聞こえていた。
    # 最後の 3〜5 行で今の話題に区切りをつけて着地させる（挨拶・総括は書かない）。
    check(
        "raw prompt lands the conversation instead of stopping mid-thought",
        ("会話が途中で切れたように聞こえる終わり方もしません" in raw_prompt)
        and ("最後の 3〜5 行で" in raw_prompt)
        and ("小さな区切り" in raw_prompt)
        and ("着地させます" in raw_prompt)
        and ("台本は会話の途中で終えます" not in raw_prompt)
        and ("会話は途中のまま終わります" not in raw_prompt)
        and ("言いかけたまま・直前の台詞への相槌だけ・新しい話題の振り出しで終わらせません" in raw_prompt),
        True,
    )
    check(
        "raw prompt keeps dialogue in Japanese only",
        ("台詞は日本語だけで書きます" in raw_prompt)
        and ("英単語・ローマ字の単語・日本語以外の文字" in raw_prompt),
        True,
    )
    check(
        "raw prompt limits same-speaker runs to two lines",
        ("同じ話者が続けられるのは 2 行まで（3 行以上は続けません）" in raw_prompt),
        True,
    )
    # 2026-12-23: 1 人（「軽やかな口調の若い男性」）が「〜っすね」を 30 行使った枠があった。
    check(
        "raw prompt keeps colloquial tics from dominating",
        ("語尾の癖（「〜っす」「〜じゃん」など）を連発しません" in raw_prompt)
        and ("台本全体の 1 割程度までにします" in raw_prompt),
        True,
    )
    # 2026-12-23: アーカイブに実名（Suica・無印）が残っていた。禁止の対象を広げ、
    # 一般名詞への言い換え先をプロンプトに持たせる（raw では機械的にも置き換える）。
    check(
        "raw prompt bans real company and service names with generic rewrites",
        (
            "実在の企業・店・チェーン・サービス・アプリ・SNS・動画配信・決済・交通系ICカード・商品の名前は出しません"
            in raw_prompt
        )
        and ("一般名詞で言い換えます" in raw_prompt)
        and ("近所の喫茶店" in raw_prompt)
        and ("交通系ICカード" in raw_prompt),
        True,
    )
    check(
        "raw prompt keeps weather talk out of the opening lines",
        ("天気・気温・空気の冷たさ・窓の外の明るさの話から始めず" in raw_prompt)
        and ("最初の 5 行では触れません" in raw_prompt),
        True,
    )
    check(
        "raw prompt decides the relationship, reason to be there and distinct attributes",
        ("二人（または組）の関係と呼び方" in raw_prompt)
        and ("今日この店に来た理由" in raw_prompt)
        and ("同じ雰囲気語を人数ぶん使い回さず" in raw_prompt),
        True,
    )
    check(
        "raw prompt bans counting days and zodiac years",
        ("日付から日数を数える言い方" in raw_prompt) and ("干支" in raw_prompt),
        True,
    )
    check(
        "raw prompt bans lecture-style summaries",
        ("説明・講義調" in raw_prompt) and ("〜の一つですね" in raw_prompt),
        True,
    )
    check(
        "raw prompt bans narration-style lines",
        ("三人称のナレーション" in raw_prompt)
        and ("静かな店内に小さく響いています" in raw_prompt)
        and ("ナレーション・動作説明・情景描写で行数を埋めません" in raw_prompt)
        and ("ナレーションや動作説明で行数を埋めることはしません" in raw_prompt),
        True,
    )
    check(
        "raw prompt fixes the label text per sound",
        "「ペンを置く」と「ペンを置く音」を混ぜません" in raw_prompt,
        True,
    )
    raw_sound_line = next(
        (line for line in raw_prompt.splitlines() if "sound は次のキーだけを使います:" in line),
        "",
    )
    check(
        "raw prompt keeps door_bell out of the normal sound keys",
        ("door_bell" not in raw_sound_line)
        and ("chair_pull" in raw_sound_line)
        and ("register_open" in raw_sound_line),
        True,
    )
    check(
        "raw prompt marks door_bell as a scenario-transition-only sound",
        ("door_bell はシナリオ転換" in raw_prompt)
        and ("通常の効果音とは別扱い" in raw_prompt)
        and ("door_bell / door_open / door_close / exit_sequence は書きません" in raw_prompt),
        True,
    )
    check(
        "transition sfx are separated from normal sfx",
        (
            tuple(generate.TRANSITION_SFX),
            tuple(generate.ENTRANCE_SFX),
            tuple(generate.TRANSITION_SFX_LABELS.items()),
        ),
        (
            ("door_bell", "exit_sequence"),
            ("door_open",),
            (("door_bell", "場面転換のベル"), ("exit_sequence", "店のドアが閉まる音")),
        ),
    )

    raw_meta = generate.normalize_meta_raw(
        {
            "sceneNote": "朝の窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {"a": "落ち着いた女性", "b": "冗談好きな男性"},
            "lines": [
                {"t": 5.0, "speaker_id": "a", "text": "……窓の外は雨ですね。"},
                {"t": 9.0, "speaker_id": "c", "text": "候補に無い話者"},
                {"t": 10.0, "speaker_id": "b", "text": "……"},
                {"t": 12.0, "speaker_id": "b", "text": "失礼します、少し席を外します。"},
                {"t": 14.0, "speaker_id": "a", "text": "コーヒーが冷めてきましたね。"},
                {"t": 16.0, "speaker_id": "b", "text": "穏やかな一日になりますように。"},
                {"t": 18.0, "speaker_id": "a", "text": "では、また明日。"},
                {"t": 20.0, "speaker_id": "b", "text": "……そうですね。"},
            ],
            "se": [
                {"t": 3.0, "sound": "cup_put"},
                {"t": 4.0, "sound": "unknown_sound_key"},
            ],
        },
        raw_config,
        600.0,
    )
    raw_texts = [line["text"] for line in raw_meta["lines"]]
    check(
        "raw normalize keeps the body and drops tail closings (block boundary)",
        [line["speaker_id"] for line in raw_meta["lines"]],
        ["a", "b", "a"],
    )
    check(
        "raw normalize strips leading ellipsis and drops pause-only lines",
        all(not text.startswith("…") for text in raw_texts)
        and ("……" not in raw_texts),
        True,
    )
    check(
        "raw normalize trims trailing prayers, farewells and short acks",
        ("穏やかな一日" not in raw_texts)
        and ("では、また明日。" not in raw_texts)
        and ("そうですね。" not in raw_texts),
        True,
    )
    check(
        "raw normalize keeps a farewell in the middle (quality repairs are off)",
        "失礼します、少し席を外します。" in raw_texts,
        True,
    )

    # 2026-12-23 の実測: 「舞っている flakes が」「ざわざواした」の異物混入と、
    # 「店内のBGM」の話題が raw 経路（検証なし）を素通りして配信されていた。
    foreign_lines = [f"手元のカップを見る {index}。" for index in range(1, 13)]
    foreign_input = (
        foreign_lines[:4]
        + ["外の街灯に照らされて、舞っている flakes がはっきり見えますもんね。"]
        + foreign_lines[4:8]
        + ["普段のざわざواした時間帯とは全く違う響きがしますね。"]
        + foreign_lines[8:]
        + ["このカフェに流れているBGMとはまた違った、自分だけのリズムができあがりそうです。"]
    )
    foreign_meta = generate.normalize_meta_raw(
        {
            "sceneNote": "朝の窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {"a": "穏やかな女性", "b": "軽やかな男性"},
            "lines": [
                {
                    "t": float(index + 1),
                    "speaker_id": "a" if index % 2 == 0 else "b",
                    "text": text,
                }
                for index, text in enumerate(foreign_input)
            ],
            "se": [],
        },
        raw_config,
        600.0,
    )
    foreign_texts = [line["text"] for line in foreign_meta["lines"]]
    check(
        "raw normalize drops lines with English words or foreign scripts",
        ("flakes" not in "".join(foreign_texts))
        and ("وا" not in "".join(foreign_texts))
        and (len(foreign_texts) == len(foreign_lines)),
        True,
    )
    check(
        "raw normalize drops in-cafe BGM topics",
        all("BGM" not in text for text in foreign_texts),
        True,
    )
    check(
        "raw trim keeps short scripts untouched when dropping anomalies",
        generate.trim_raw_anomaly_lines(
            [{"t": 1.0, "text": "舞っている flakes がきれいですね。"}]
        ),
        ([{"t": 1.0, "text": "舞っている flakes がきれいですね。"}], 0),
    )

    # 2026-12-23 の実測: 語の誤変換（「いいんばあ配」「ホームペジ」）が raw 経路を
    # 素通りして配信されていた。校正は回さないが、語だけは置き換えて残す。
    garbled_lines = [f"手元のカップを見る {index}。" for index in range(1, 13)]
    garbled_input = list(garbled_lines)
    garbled_input[2] = "照明の明るさも、強すぎず弱すぎずでちょうどいいんばあ配ですね。"
    garbled_input[7] = "歩道の雪かき用のスコップも、ホームペジで早めに探しておきましょう。"
    # 2026-12-24 のアーカイブで実測した誤変換と半角ピリオド（raw は校正を回さない）
    garbled_input[4] = "オレンジの香りのつちついたペンを選びました。"
    garbled_input[6] = "勇気はいりるけれど、たまには休むと決めました。"
    garbled_input[9] = "ちょっといびきが効いた形に見えそうで面白いですね。"
    garbled_input[10] = "そういう仕組みも、最近は少なくなりました."
    garbled_meta = generate.normalize_meta_raw(
        {
            "sceneNote": "朝の窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {"a": "穏やかな女性", "b": "軽やかな男性"},
            "lines": [
                {
                    "t": float(index + 1),
                    "speaker_id": "a" if index % 2 == 0 else "b",
                    "text": text,
                }
                for index, text in enumerate(garbled_input)
            ],
            "se": [],
        },
        raw_config,
        600.0,
    )
    garbled_texts = [line["text"] for line in garbled_meta["lines"]]
    garbled_joined = "".join(garbled_texts)
    check(
        "raw normalize fixes garbled words instead of dropping the line",
        ("いいんばあ配" not in garbled_joined)
        and ("ホームペジ" not in garbled_joined)
        and ("つちついた" not in garbled_joined)
        and ("はいりる" not in garbled_joined)
        and ("いびきが効いた" not in garbled_joined)
        and ("いい塩梅" in garbled_joined)
        and ("ホームセンター" in garbled_joined)
        and ("香りのついたペン" in garbled_joined)
        and ("勇気はいるけれど" in garbled_joined)
        and ("いびつな形" in garbled_joined)
        and ("少なくなりました。" in garbled_joined)
        and ("少なくなりました." not in garbled_joined)
        and (len(garbled_texts) == len(garbled_lines)),
        True,
    )

    # 2026-12-23 の指摘: 末尾が「…」で途切れた台本。モデルが言いかけたまま返した
    # ときのために、末尾の途切れ行だけを落とす（アーカイブ 127 枠では実測 0 件）。
    dangled = [
        {"t": float(index * 6), "speaker_id": "a", "text": f"手元のカップを見る {index}。"}
        for index in range(1, 13)
    ] + [{"t": 80.0, "speaker_id": "b", "text": "生姜のあともさっと洗えばすぐ..."}]
    dangling_kept, dangling_removed = generate.trim_raw_tail_lines(dangled)
    check("raw tail trim drops a dangling ellipsis line", dangling_removed, 1)
    check(
        "raw tail trim leaves the rest of the script",
        [line["text"] for line in dangling_kept],
        [line["text"] for line in dangled[:12]],
    )

    # 2026-12-23: 実名（Suica・無印）が raw 経路を素通りしていた。行ごと落とさず、
    # 一般名詞へ置き換えて会話を残す（PASMO は大文字だけなので異物判定を通る）。
    brand_lines = [f"手元のカップを見る {index}。" for index in range(1, 13)]
    brand_input = list(brand_lines)
    brand_input[2] = "駅の改札でPASMOが反応しない時くらい焦ります。"
    brand_input[5] = "細身のものは特にそうよね。無印の小さなブラシがあると便利ですよ。"
    brand_meta = generate.normalize_meta_raw(
        {
            "sceneNote": "スタバの窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {"a": "穏やかな女性", "b": "軽やかな男性"},
            "lines": [
                {
                    "t": float(index + 1),
                    "speaker_id": "a" if index % 2 == 0 else "b",
                    "text": text,
                }
                for index, text in enumerate(brand_input)
            ],
            "se": [],
        },
        raw_config,
        600.0,
    )
    brand_texts = [line["text"] for line in brand_meta["lines"]]
    brand_joined = "".join(brand_texts)
    check(
        "raw normalize rewrites real brand names with generic words",
        (
            all(name not in brand_joined for name in ("PASMO", "無印", "スタバ")),
            "駅の改札で交通系ICカードが反応しない時くらい焦ります。" in brand_texts,
            "細身のものは特にそうよね。雑貨店の小さなブラシがあると便利ですよ。"
            in brand_texts,
            brand_meta.get("sceneNote"),
            len(brand_texts) == len(brand_lines),
        ),
        (
            True,
            True,
            True,
            "喫茶店の窓際で話す二人",
            True,
        ),
    )
    # 非 raw 経路の最後の掃除（`sanitize_meta_brands()`）も同じ置き換えをする。
    cleaned_meta = generate.sanitize_meta_brands(
        {
            "sceneNote": "Suicaの話で盛り上がる二人",
            "lines": [
                {"t": 1.0, "text": "駅の改札でSuicaが反応しない時くらい焦ります。"},
                {"t": 5.0, "text": "手元のカップを見る。"},
            ],
        }
    )
    check(
        "sanitize_meta_brands rewrites lines and the scene note",
        (
            cleaned_meta["lines"][0]["text"],
            cleaned_meta["lines"][1]["text"],
            cleaned_meta["sceneNote"],
        ),
        (
            "駅の改札で交通系ICカードが反応しない時くらい焦ります。",
            "手元のカップを見る。",
            "交通系ICカードの話で盛り上がる二人",
        ),
    )

    # 最後の台詞が問いかけ・同意を求める形で終わったときは、末尾から最大 2 行だけ落とす
    # （2026-12-20 の 33 本では 8 本が「？／〜ますか」で終わっていた。返事が来ないまま
    # 切れて聞こえるため）。会話の途中の問いかけ・短い台本の末尾は触らない。
    def _question_tail_meta(texts):
        return generate.normalize_meta_raw(
            {
                "sceneNote": "朝の窓際で話す二人",
                "cast": ["a", "b"],
                "attributes": {"a": "穏やかな女性", "b": "軽やかな男性"},
                "lines": [
                    {
                        "t": float(index + 1),
                        "speaker_id": "a" if index % 2 == 0 else "b",
                        "text": text,
                    }
                    for index, text in enumerate(texts)
                ],
                "se": [],
            },
            raw_config,
            600.0,
        )

    quiet_twelve = [f"手元のカップを見る {index}。" for index in range(1, 13)]
    mid_question = list(quiet_twelve)
    mid_question[4] = "この席は窓際ですか？"
    question_end_texts = [
        line["text"]
        for line in _question_tail_meta(mid_question + ["明日も晴れますか。"])["lines"]
    ]
    check(
        "raw normalize drops a trailing question (no reply comes)",
        (len(question_end_texts), question_end_texts[-1]),
        (len(quiet_twelve), "手元のカップを見る 12。"),
    )
    check(
        "raw normalize keeps a question in the middle of the talk",
        "この席は窓際ですか？" in question_end_texts,
        True,
    )
    capped_question_texts = [
        line["text"]
        for line in _question_tail_meta(
            quiet_twelve + ["そう思いませんか？", "明日も晴れますか。", "雨は降りますか。"]
        )["lines"]
    ]
    check(
        "raw normalize drops at most two trailing questions",
        (len(capped_question_texts), capped_question_texts[-1]),
        (len(quiet_twelve) + 1, "そう思いませんか？"),
    )
    short_question = _question_tail_meta(
        ["手元のカップを見る 1。", "手元のカップを見る 2。", "明日も晴れますか。"]
    )
    check(
        "raw normalize keeps a trailing question in a short script",
        [line["text"] for line in short_question["lines"]][-1],
        "明日も晴れますか。",
    )

    # 2026-12-20T15:29 の実測: 会話が尽きた後半 25 行が「〜の音が静かに響いています」
    # 「〜を眺め直します」「〜を確かめました」のナレーションに置き換わった。
    # 行単位では普通の丁寧な発話も混ざるため、連続 3 行以上の塊だけを落とす。
    narration_run = [
        "カップの持ち手を指先で軽く拭いて確かめます。",
        "窓ガラスの向こう側を通り過ぎる人の影をぼんやりと目で追っています。",
        "テーブルの上のスプーンをソーサーの上に静かに載せ直します。",
    ]
    narration_tail_texts = [
        line["text"]
        for line in _question_tail_meta(
            quiet_twelve
            + [
                "お皿の上のフォークの音が、静かな店内に小さく響いています。",
                "カップをテーブルに置くときの乾いた音が、次の話題への合図のようです。",
                "飲み終わったあとのティーカップの中をふと覗き込んでしまいます。",
            ]
        )["lines"]
    ]
    check(
        "raw normalize drops a trailing narration run",
        (len(narration_tail_texts), narration_tail_texts[-1]),
        (len(quiet_twelve), "手元のカップを見る 12。"),
    )
    narration_mid_texts = [
        line["text"]
        for line in _question_tail_meta(
            quiet_twelve[:6] + narration_run + quiet_twelve[6:]
        )["lines"]
    ]
    check(
        "raw normalize drops a narration run in the middle of the talk",
        narration_mid_texts,
        quiet_twelve,
    )
    check(
        "raw normalize keeps a short narration run (2 lines or fewer)",
        len(_question_tail_meta(quiet_twelve + narration_run[:2])["lines"]),
        len(quiet_twelve) + 2,
    )
    short_narration_texts = [
        line["text"]
        for line in _question_tail_meta(
            ["手元のカップを見る 1。", "手元のカップを見る 2。"] + narration_run
        )["lines"]
    ]
    check(
        "raw normalize keeps a narration run in a short script",
        short_narration_texts,
        ["手元のカップを見る 1。", "手元のカップを見る 2。"] + narration_run,
    )
    check(
        "raw normalize drops non-cast speakers",
        any(line["speaker_id"] == "c" for line in raw_meta["lines"]),
        False,
    )
    check(
        "raw normalize keeps known sounds only (save contract)",
        [item["sound"] for item in raw_meta["se"]],
        ["cup_put"],
    )
    check(
        "raw normalize adds no entrance/exit sfx",
        any(item["sound"] in {"door_bell", "exit_sequence"} for item in raw_meta["se"]),
        False,
    )
    boundary_meta = generate.raw_block_boundaries(
        {
            "sceneNote": "朝の窓際で話す二人",
            "durationSec": 120.0,
            "cast": ["a", "b"],
            "attributes": {},
            "lines": [{"t": 10.0, "speaker_id": "a", "text": "窓の外は雨ですね。"}],
            "se": [],
        },
        120.0,
    )
    boundary_sounds = [item["sound"] for item in boundary_meta["se"]]
    check(
        "raw block boundaries add an entrance bell and an exit sequence",
        ("door_bell" in boundary_sounds) and ("exit_sequence" in boundary_sounds),
        True,
    )
    check(
        "raw block boundaries put the exit sequence last",
        boundary_sounds[-1] if boundary_sounds else "",
        "exit_sequence",
    )
    boundary_bell = next(
        (item for item in boundary_meta["se"] if item.get("sound") == "door_bell"),
        {},
    )
    check(
        "raw block boundaries label the door bell as a scene transition",
        boundary_bell.get("label"),
        "場面転換のベル",
    )
    # 完全キュー型の並べ直し（`raw_lay_out`）は、最後の台詞のあとに短い余韻
    # （RAW_END_TAIL_SEC）だけを残す（2026-12-22: 末尾の 25〜40 秒の無音をなくす）。
    raw_tail_fill = {
        "sceneNote": "朝の窓際で話す二人",
        "durationSec": 1800.0,
        "cast": ["a", "b"],
        "attributes": {},
        "lines": [
            {"t": float(index * 5), "speaker_id": "a", "text": "あ" * 20}
            for index in range(300)
        ],
        "se": [],
    }
    raw_tail_laid = generate.raw_lay_out(raw_tail_fill, 1800.0)
    raw_tail_last = raw_tail_laid["lines"][-1]
    raw_tail_gap = 1800.0 - (
        raw_tail_last["t"] + generate.estimate_line_sec(raw_tail_last) * 1.08
    )
    check(
        "raw lay_out leaves only the short end tail",
        abs(raw_tail_gap - generate.RAW_END_TAIL_SEC) < 0.1,
        True,
    )
    # 自然尺（`queue_layout_duration`）は話し終わり＋行間＋先頭の余白（0.5%・最大 10 秒）
    # ＋末尾の余韻（RAW_END_TAIL_SEC）で、退店シーケンスの 8 秒や旧 24 秒は足さない。
    queue_items = [{"text": "あ" * 20} for _ in range(300)]
    queue_natural = generate.queue_layout_duration(queue_items, {}, max_duration=3600.0)
    queue_floor = (
        sum(generate.estimate_line_sec(item, {}) for item in queue_items) * 1.08
        + 299 * generate.QUEUE_GAP_MEAN_SEC
    )
    check(
        "完全キュー型の自然尺は末尾の余韻 1.5 秒ぶんだけ足す",
        abs(queue_natural - (queue_floor + generate.RAW_END_TAIL_SEC + min(10.0, queue_natural * 0.005)))
        < 0.05,
        True,
    )
    raw_tail_boundary = generate.raw_block_boundaries(raw_tail_laid, 1800.0)
    raw_tail_exit = next(
        (
            item
            for item in raw_tail_boundary["se"]
            if item.get("sound") == "exit_sequence"
        ),
        {},
    )
    check(
        "raw block boundaries put the exit sequence right after the last line",
        raw_tail_exit.get("t", 0.0) > raw_tail_last["t"]
        and raw_tail_exit.get("t", 0.0) <= 1800.0,
        True,
    )
    # モデルが会話の途中に書いた door_bell / exit_sequence は通常効果音ではない。
    # 境界処理で落とし、機械側が置く境界の 1 組（冒頭のベル・末尾のシーケンス）だけにする。
    dirty_boundary = generate.raw_block_boundaries(
        {
            "sceneNote": "朝の窓際で話す二人",
            "durationSec": 300.0,
            "cast": ["a", "b"],
            "attributes": {},
            "lines": [
                {"t": 10.0, "speaker_id": "a", "text": "窓の外は雨ですね。"},
                {"t": 40.0, "speaker_id": "b", "text": "午後は晴れるそうです。"},
            ],
            "se": [
                {"t": 25.0, "sound": "door_bell", "label": "ドアベルの音"},
                {"t": 30.0, "sound": "exit_sequence", "label": "店のドアが閉まる音"},
                {"t": 50.0, "sound": "cup_put", "label": "カップを置く音"},
            ],
        },
        300.0,
    )
    dirty_sounds = [item.get("sound") for item in dirty_boundary["se"]]
    check(
        "raw boundaries drop model-written transition sounds",
        (
            dirty_sounds.count("door_bell"),
            dirty_sounds.count("exit_sequence"),
            "cup_put" in dirty_sounds,
        ),
        (1, 1, True),
    )
    dirty_mid_bell = [
        item
        for item in dirty_boundary["se"]
        if item.get("sound") == "door_bell"
        and 1.0 < float(item.get("t") or 0.0) < 100.0
    ]
    check(
        "raw boundaries keep only the opening door bell",
        len(dirty_mid_bell) == 1 and float(dirty_mid_bell[0].get("t") or 0.0) < 10.0,
        True,
    )

    # resolve_meta は raw モードで resolve_meta_raw へ委譲し、validate_meta_file を呼ばない
    original_raw = generate.resolve_meta_raw
    original_any = generate.call_gemini_any
    original_model = generate.resolve_gemini_model
    original_validate = generate.validate_meta_file
    validate_calls: list[int] = []
    seen_raw: dict[str, bool] = {}

    def fake_delegate(args, config, work, extra_hint="", api_key=None):
        seen_raw["called"] = True
        return {"lines": []}, "llm", None

    def fake_validate(*_args, **_kwargs):
        validate_calls.append(1)

    seen_prompts: list[str] = []
    continuation_prompts: list[str] = []

    def fake_any(_prompt, _model, _api_key):
        seen_prompts.append(_prompt)
        if "【追記（前回の続きを書く）】" in _prompt:
            continuation_prompts.append(_prompt)
            return {"lines": [], "se": []}, "fake-model"
        return (
            {
                "sceneNote": "窓際で話す二人",
                "cast": ["a", "b"],
                "attributes": {},
                "lines": [
                    {"speaker_id": "a", "text": "窓の外は雨ですね。"},
                    {"speaker_id": "b", "text": "窓の外は雨ですね。"},
                ],
                "se": [{"sound": "cup_put"}],
            },
            "fake-model",
        )

    try:
        os.environ[generate.RAW_MODE_ENV] = "1"
        generate.resolve_meta_raw = fake_delegate  # type: ignore[assignment]
        try:
            generate.resolve_meta(
                generate.parse_args([]), raw_config, Path(tempfile.mkdtemp())
            )
        finally:
            generate.resolve_meta_raw = original_raw  # type: ignore[assignment]
        check(
            "resolve_meta delegates to resolve_meta_raw in raw mode",
            seen_raw.get("called"),
            True,
        )

        generate.call_gemini_any = fake_any  # type: ignore[assignment]
        generate.resolve_gemini_model = lambda *_a, **_k: "fake-model"  # type: ignore[assignment]
        generate.validate_meta_file = fake_validate  # type: ignore[assignment]
        raw_args = generate.parse_args([])
        raw_args.from_meta = None
        raw_args.prompt = ""
        raw_args.prompt_file = None
        raw_args.llm_attempts = 1
        raw_work = Path(tempfile.mkdtemp())
        raw_out, raw_source, _raw_window = generate.resolve_meta(
            raw_args, raw_config, raw_work, api_key="k"
        )
        check("raw resolve_meta skips validate_meta_file", validate_calls, [])
        check(
            "raw resolve_meta keeps repeated lines (no quality gate)",
            len(raw_out["lines"]),
            2,
        )
        check("raw resolve_meta writes meta.json", (raw_work / "meta.json").exists(), True)
        check(
            "raw resolve_meta assigns t in order",
            all(b["t"] > a["t"] for a, b in zip(raw_out["lines"], raw_out["lines"][1:])),
            True,
        )
        check("raw resolve_meta reports source", raw_source, "llm")
        check(
            "raw resolve_meta asks for continuation below the queue floor",
            bool(continuation_prompts)
            and ("目標は 200 行" in continuation_prompts[-1]),
            True,
        )
        check(
            "raw resolve_meta sends the line target to the model",
            ("約 200 行" in (seen_prompts[0] if seen_prompts else ""))
            and ("最低 140 行" in (seen_prompts[0] if seen_prompts else "")),
            True,
        )
        # 直置きプロンプト + `--prompt-timeline`（デバッグ画面の既定 ON）は
        # raw モードでも行数・タイムコードの補足を足す。
        fixed_config = {**raw_config, "durationMode": "fixed", "minLines": None, "durationSec": 900}
        raw_args.prompt = "CUSTOM_PROMPT_MARKER {cast_blocks}"
        raw_args.prompt_timeline = True
        seen_prompts.clear()
        generate.resolve_meta(raw_args, fixed_config, Path(tempfile.mkdtemp()), api_key="k")
        custom_prompt = seen_prompts[-1] if seen_prompts else ""
        check(
            "raw mode honors --prompt-timeline on a custom prompt",
            ("CUSTOM_PROMPT_MARKER" in custom_prompt)
            and ("【タイムコード（最重要）】" in custom_prompt),
            True,
        )
        # 直置き + 完全キュー型（`--queue-lines`）は行目標を足す（秒数補足は足さない）。
        raw_args.prompt = "CUSTOM_PROMPT_MARKER {cast_blocks}"
        raw_args.prompt_timeline = True
        raw_args.queue_lines = 120
        seen_prompts.clear()
        generate.resolve_meta(raw_args, fixed_config, Path(tempfile.mkdtemp()), api_key="k")
        queue_prompt = seen_prompts[-1] if seen_prompts else ""
        check(
            "raw mode passes --queue-lines to a custom prompt",
            ("120 行以上" in queue_prompt)
            and ("退店する場面でも最後の挨拶は書かない" in queue_prompt)
            and ("【タイムコード（最重要）】" not in queue_prompt),
            True,
        )
        # 完全キュー型で下限未満（2 行）のとき、続きの追記で下限以上まで伸ばす。
        cont_calls: list[int] = []

        def fake_append_any(_prompt, _model, _api_key):
            if "【追記（前回の続きを書く）】" in _prompt:
                cont_calls.append(1)
                return (
                    {
                        "lines": [
                            {"speaker_id": "a" if i % 2 == 0 else "b",
                             "text": f"追記の具体的な会話 {i} ですね。"}
                            for i in range(75)
                        ],
                        "se": [],
                    },
                    "fake-model",
                )
            return (
                {
                    "sceneNote": "窓際で話す二人",
                    "cast": ["a", "b"],
                    "attributes": {},
                    "lines": [
                        {"speaker_id": "a", "text": "窓の外は雨ですね。"},
                        {"speaker_id": "b", "text": "窓の外は雨ですね。"},
                    ],
                    "se": [],
                },
                "fake-model",
            )

        generate.call_gemini_any = fake_append_any  # type: ignore[assignment]
        raw_args.prompt = "CUSTOM_PROMPT_MARKER {cast_blocks}"
        raw_args.prompt_timeline = False
        raw_args.queue_lines = 100
        appended_out, _appended_source, _appended_window = generate.resolve_meta(
            raw_args, fixed_config, Path(tempfile.mkdtemp()), api_key="k"
        )
        check(
            "raw queue mode appends a continuation below the floor",
            bool(cont_calls) and len(appended_out.get("lines") or []) >= 70,
            True,
        )

        # --- raw の保存前ハードゲート（`raw_quality_blockers()`） ---
        # raw は validate_meta.py も script_quality_blockers() も回さないため、
        # 機械で確実に分かる 3 型（同じ話者 3 行以上・ト書き 2 行以上・末尾の
        # 途切れ）だけを 1 枠 1 回の作り直しに回す（2026-12-24 の 114 枠で較正）。
        gate_base = {
            "sceneNote": "窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {},
            "lines": [
                {"t": 5.0, "speaker_id": "a", "text": "窓の外は雨ですね。"},
                {"t": 12.0, "speaker_id": "b", "text": "午後は晴れるそうです。"},
            ],
            "se": [],
        }
        check(
            "raw gate passes a clean script",
            generate.raw_quality_blockers(gate_base),
            [],
        )
        check(
            "raw gate allows a two-line same-speaker run",
            generate.raw_quality_blockers(
                {
                    **gate_base,
                    "lines": [
                        {"t": 5.0, "speaker_id": "a", "text": "窓の外は雨ですね。"},
                        {"t": 12.0, "speaker_id": "a", "text": "傘を持ってきましたよ。"},
                        {"t": 20.0, "speaker_id": "b", "text": "午後は晴れるそうです。"},
                    ],
                }
            ),
            [],
        )
        gate_three = generate.raw_quality_blockers(
            {
                **gate_base,
                "lines": [
                    {"t": 5.0, "speaker_id": "a", "text": "窓の外は雨ですね。"},
                    {"t": 12.0, "speaker_id": "a", "text": "傘を持ってきましたよ。"},
                    {"t": 20.0, "speaker_id": "a", "text": "足元に気をつけて。"},
                    {"t": 30.0, "speaker_id": "b", "text": "午後は晴れるそうです。"},
                ],
            }
        )
        check(
            "raw gate flags a three-line same-speaker run",
            len(gate_three) == 1 and "同じ役が 3 行" in gate_three[0],
            True,
        )
        check(
            "raw gate allows a single tokugaki line",
            generate.raw_quality_blockers(
                {
                    **gate_base,
                    "lines": [
                        {"t": 5.0, "speaker_id": "a", "text": "カップを丁寧に受け皿へ戻す。"},
                        {"t": 12.0, "speaker_id": "b", "text": "午後は晴れるそうです。"},
                    ],
                }
            ),
            [],
        )
        gate_tokugaki = generate.raw_quality_blockers(
            {
                **gate_base,
                "lines": [
                    {"t": 5.0, "speaker_id": "a", "text": "カップを丁寧に受け皿へ戻す。"},
                    {"t": 12.0, "speaker_id": "b", "text": "伝票を端に寄せる。"},
                ],
            }
        )
        check(
            "raw gate flags two tokugaki lines",
            len(gate_tokugaki) == 1 and "ト書き" in gate_tokugaki[0],
            True,
        )
        gate_dangle = generate.raw_quality_blockers(
            {
                **gate_base,
                "lines": [
                    {"t": 5.0, "speaker_id": "a", "text": "窓の外は雨ですね。"},
                    {"t": 12.0, "speaker_id": "b", "text": "午後は晴れるそうで…"},
                ],
            }
        )
        check(
            "raw gate flags a dangling last line",
            len(gate_dangle) == 1 and "途中で途切れ" in gate_dangle[0],
            True,
        )
        check(
            "raw gate omits the dialogue text from the retry hint",
            ("窓の外は雨" not in generate.raw_quality_retry_hint(gate_three))
            and ("【再指示" in generate.raw_quality_retry_hint(gate_three)),
            True,
        )

        # ゲートに当たったら 1 回だけ作り直す（2 回目は通る台本を返す）。
        gate_calls: list[str] = []
        gate_bad = {
            "sceneNote": "窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {},
            "lines": [
                {"speaker_id": "a", "text": "窓の外は雨ですね。"},
                {"speaker_id": "a", "text": "傘を持ってきましたよ。"},
                {"speaker_id": "a", "text": "足元に気をつけて。"},
                {"speaker_id": "b", "text": "午後は晴れるそうです。"},
            ],
            "se": [],
        }
        gate_good = {
            "sceneNote": "窓際で話す二人",
            "cast": ["a", "b"],
            "attributes": {},
            "lines": [
                {"speaker_id": "a", "text": "窓の外は雨ですね。"},
                {"speaker_id": "b", "text": "午後は晴れるそうです。"},
                {"speaker_id": "a", "text": "折りたたみ傘がありますよ。"},
                {"speaker_id": "b", "text": "それなら安心ですね。"},
            ],
            "se": [],
        }

        def fake_gate_any(_prompt, _model, _api_key):
            gate_calls.append(_prompt)
            return (gate_bad if len(gate_calls) == 1 else gate_good), "fake-model"

        original_sleep = generate.time.sleep
        generate.time.sleep = lambda *_a, **_k: None  # type: ignore[assignment]
        try:
            generate.call_gemini_any = fake_gate_any  # type: ignore[assignment]
            raw_args.prompt = "CUSTOM_PROMPT_MARKER {cast_blocks}"
            raw_args.prompt_timeline = False
            raw_args.queue_lines = 0
            raw_args.llm_attempts = 2
            gate_out, _gate_source, _gate_window = generate.resolve_meta(
                raw_args, fixed_config, Path(tempfile.mkdtemp()), api_key="k"
            )
        finally:
            generate.time.sleep = original_sleep  # type: ignore[assignment]
        check(
            "raw gate retries once with a re-instruction",
            (len(gate_calls), "【再指示" in gate_calls[-1]),
            (2, True),
        )
        check(
            "raw gate returns the regenerated script",
            [item.get("speaker_id") for item in gate_out.get("lines") or []],
            ["a", "b", "a", "b"],
        )
    finally:
        generate.call_gemini_any = original_any  # type: ignore[assignment]
        generate.resolve_gemini_model = original_model  # type: ignore[assignment]
        generate.validate_meta_file = original_validate  # type: ignore[assignment]
        if saved_raw is None:
            os.environ.pop(generate.RAW_MODE_ENV, None)
        else:
            os.environ[generate.RAW_MODE_ENV] = saved_raw

    # R2 へのアップロードが一時的な 429 などで落ちたときは、少し待ってやり直す
    # （2026-12-24 06:52 UTC の `upload_failed exit=1` は `wrangler r2 object put` の
    # 429 Too Many Requests。台本と TTS を作り直さずに済ませる）。
    upload_calls: list[str] = []
    upload_sleeps: list[float] = []
    original_run_external = generate.run_external  # type: ignore[assignment]
    original_upload_sleep = generate.time.sleep
    try:
        generate.time.sleep = lambda seconds: upload_sleeps.append(float(seconds))  # type: ignore[assignment]

        def flaky_upload(cmd, error_code, timeout=900.0):
            upload_calls.append(error_code)
            if len(upload_calls) < 3:
                raise generate.GenerateError(error_code, "exit=1")

        generate.run_external = flaky_upload  # type: ignore[assignment]
        generate.upload_mp3(Path("dummy.mp3"), "audio/2026-12-24T16:42.mp3", "bucket", False)
        check("upload retries until it succeeds", len(upload_calls), 3)
        check("upload waits between retries", upload_sleeps, [15.0, 30.0])

        upload_calls.clear()
        upload_sleeps.clear()

        def always_fail_upload(cmd, error_code, timeout=900.0):
            upload_calls.append(error_code)
            raise generate.GenerateError(error_code, "exit=1")

        generate.run_external = always_fail_upload  # type: ignore[assignment]
        upload_error = ""
        try:
            generate.upload_mp3(Path("dummy.mp3"), "audio/2026-12-24T16:42.mp3", "bucket", False)
        except generate.GenerateError as err:
            upload_error = f"{err.code}:{err.detail}"
        check("upload gives up as upload_failed", upload_error, "upload_failed:exit=1（3回試行）")
        check("upload attempts (default 3)", len(upload_calls), 3)

        upload_calls.clear()
        upload_sleeps.clear()
        os.environ["R2_UPLOAD_ATTEMPTS"] = "2"
        os.environ["R2_UPLOAD_RETRY_SEC"] = "5"
        try:
            try:
                generate.upload_mp3(Path("dummy.mp3"), "audio/2026-12-24T16:42.mp3", "bucket", False)
            except generate.GenerateError:
                pass
        finally:
            os.environ.pop("R2_UPLOAD_ATTEMPTS", None)
            os.environ.pop("R2_UPLOAD_RETRY_SEC", None)
        check("upload attempts from env", (len(upload_calls), upload_sleeps), (2, [5.0]))
    finally:
        generate.run_external = original_run_external  # type: ignore[assignment]
        generate.time.sleep = original_upload_sleep  # type: ignore[assignment]

    if failed:
        print(f"結果: NG（{failed} 件）")
        return 1
    print("結果: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
