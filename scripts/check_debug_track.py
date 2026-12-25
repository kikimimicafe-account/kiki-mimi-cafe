#!/usr/bin/env python3
"""デバッグの台本（シナリオ）とボイスオーバーのセルフテスト。

`scripts/debug_track.py` は「デバッグ（収録）用の台本」を作り、その台本から声を作って
**本番とは別系統**（R2 の `debug/`）へ置く。ここでは次を固定する。

  - 台本テキストの往復（`format_scenario` → `parse_scenario` で元に戻る）
  - 壊れたテキストは行番号つきで断る（`---` 無し・cast 無し・未知の話者・未知の効果音）
  - 尺の丸め（1〜180 分）と秒の丸め
  - **本番と同じ既定**（プロンプト・設定値の指定以外は本番に合わせる）:
    尺の既定 15 分（試聴用）・タイムコードの補足は既定 ON
    （`--no-prompt-timeline` で外す）・`max_seconds` を渡さない・声の尺は
    `max(durationSec, 最後の音の終わり)`・生成後の検査ログも本番と同じ
  - 別系統の契約（D1 を書かない・`debug/` に置く・`/api/current` を読まない・
    プレイヤーは本番へ落とさない・ローカル中継だけが Python を起こす・R2 は 1 日で消す）

Gemini も VOICEVOX も呼ばない（ネットワークなしで終わる）。

    npm run check:debug:track
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))

import debug_track  # noqa: E402
import generate as gen  # noqa: E402

SAMPLE = {
    "durationSec": 900,
    "sceneNote": "夕方の窓際で、店員と常連が今日のことを話しています",
    "cast": ["young_man", "schoolgirl"],
    "attributes": {"young_man": "店員", "schoolgirl": "女子高生"},
    "lines": [
        {"t": 12.5, "speaker_id": "young_man", "text": "……ここ、静かでいいですね。"},
        {"t": 16.0, "speaker_id": "schoolgirl", "text": "そうですね。今日は人が少ないですし。"},
    ],
    "se": [{"t": 30.2, "sound": "cup_put", "label": "カップを置く音"}],
}


def read(rel: str) -> str:
    return (REPO_ROOT / rel).read_text(encoding="utf-8").replace("\r\n", "\n")


def main() -> int:
    failed = 0

    def check(label: str, actual, expected) -> None:
        nonlocal failed
        if actual != expected:
            failed += 1
            print(f"[NG] {label}: actual={actual!r} expected={expected!r}")
        else:
            print(f"[OK] {label}")

    def check_true(label: str, value) -> None:
        check(label, bool(value), True)

    # ---------------------------------------------------------
    # 1. テキスト形式の往復（入力＝出力）
    # ---------------------------------------------------------
    text = debug_track.format_scenario(SAMPLE, "test")
    check_true("出力にヘッダ（version）が入る", debug_track.TEXT_VERSION in text)
    check_true("出力に区切り `---` が入る", "\n---\n" in text)
    parsed = debug_track.parse_scenario(text)
    check("往復: 尺", parsed["durationSec"], 900)
    check("往復: 場面", parsed["sceneNote"], SAMPLE["sceneNote"])
    check("往復: 出演", parsed["cast"], SAMPLE["cast"])
    check("往復: 属性名", parsed["attributes"], SAMPLE["attributes"])
    check("往復: セリフ", parsed["lines"], SAMPLE["lines"])
    check("往復: 効果音", parsed["se"], SAMPLE["se"])
    check("往復: ラベル", parsed["label"], "test")

    # 手で直した台本（全角コロン・全角カンマ・コメント）も読める
    edited = (
        "# 手で直した台本\n"
        "duration: 120\n"
        "cast: a=店員、 b=常連\n"
        "---\n"
        "[0] a：おはよう\n"
        "[5.5] b: おはようございます # 行末コメントは本文\n"
    )
    manual = debug_track.parse_scenario(edited)
    check("全角コロンを読む", manual["lines"][0]["text"], "おはよう")
    check("全角カンマの cast を読む", manual["cast"], ["a", "b"])
    check("尺はヘッダのとおり", manual["durationSec"], 120)

    # ---------------------------------------------------------
    # 2. 壊れたテキストは行番号つきで断る
    # ---------------------------------------------------------
    broken = {
        "missing_separator": "duration: 900\ncast: a=店員\n[0] a: やあ\n",
        "missing_cast": "duration: 900\n---\n[0] a: やあ\n",
        "unknown_speaker": "duration: 900\ncast: a=店員\n---\n[0] b: やあ\n",
        "unknown_sound": "duration: 900\ncast: a=店員\n---\n[0] a: やあ\n[1] se: not_a_sound 音\n",
        "invalid_line": "duration: 900\ncast: a=店員\n---\nこんにちは\n",
    }
    for code, source in broken.items():
        try:
            debug_track.parse_scenario(source)
            check(f"壊れた台本を断る（{code}）", "通ってしまった", code)
        except debug_track.DebugTrackError as err:
            check(f"壊れた台本を断る（{code}）", err.code, code)

    # ---------------------------------------------------------
    # 3. 丸め（尺・秒）
    # ---------------------------------------------------------
    short = debug_track.parse_scenario("duration: 5\ncast: a=店員\n---\n[0] a: やあ\n")
    check("尺の下限は 60 秒", short["durationSec"], 60)
    long = debug_track.parse_scenario("duration: 99999\ncast: a=店員\n---\n[0] a: やあ\n")
    check("尺の上限は 180 分", long["durationSec"], debug_track.MAX_DURATION_SEC)
    # 30 分（1800 秒）は丸めずに通す（以前の 30 分枠相当の密度も試せる）
    half = debug_track.parse_scenario("duration: 1800\ncast: a=店員\n---\n[0] a: やあ\n")
    check("30 分はそのまま", half["durationSec"], 1800)
    check("上限は 10800 秒", debug_track.MAX_DURATION_SEC, 10800)
    check("負の秒は 0", debug_track._clamp_time(-5, 900), 0.0)
    check("尺より後の秒は尺へ", debug_track._clamp_time(9999, 900), 900.0)
    check("秒は小数 2 桁", debug_track._clamp_time(12.345, 900), 12.35)

    # ---------------------------------------------------------
    # 3.5 既定の尺（試聴用の短い確認。プロンプト・設定値の指定以外は本番に合わせる）
    # ---------------------------------------------------------
    check("既定の尺は 15 分", debug_track.DEFAULT_MINUTES, 15)
    check("尺の上限は本番の台本と同じ", debug_track.MAX_MINUTES * 60, 180 * 60)
    # 直置きでも本番と同じく行数・タイムコードの補足を足す（外すときだけ --no-prompt-timeline）
    check(
        "タイムコードの補足は既定で足す（本番と同じ）",
        debug_track.parse_args(["scenario"]).prompt_timeline,
        True,
    )
    check(
        "--no-prompt-timeline で外せる",
        debug_track.parse_args(["scenario", "--no-prompt-timeline"]).prompt_timeline,
        False,
    )
    check(
        "--prompt-timeline は既定と同じ（互換のため残す）",
        debug_track.parse_args(["scenario", "--prompt-timeline"]).prompt_timeline,
        True,
    )
    # 完全キュー型（時間指定なし・1 ブロックを書く）は既定 OFF（本番と同じ）。
    check(
        "完全キュー型は既定 OFF（本番と同じ）",
        (debug_track.parse_args(["scenario"]).queue, debug_track.parse_args(["scenario"]).queue_lines),
        (False, gen.QUEUE_DEFAULT_LINES),
    )
    check(
        "--queue-lines で行目標を変えられる",
        debug_track.parse_args(["scenario", "--queue", "--queue-lines", "240"]).queue_lines,
        240,
    )
    # 完全キュー型（本番）: durationMode=scenario はサーバの minLines を下限にし、
    # 尺の上限は maxDurationSec（既定 3 時間）。デバッグ（durationMode なし）は従来どおり。
    check(
        "本番の完全キュー型は durationMode=scenario で有効",
        (
            gen.scenario_duration_mode({"durationMode": "scenario"}),
            gen.scenario_duration_mode({"durationMode": "fixed"}),
            gen.scenario_duration_mode({}),
        ),
        (True, False, False),
    )
    check(
        "下限行数はサーバの minLines（無ければ既定 100）",
        (gen.scenario_min_lines({"minLines": 160}), gen.scenario_min_lines({})),
        (160, gen.QUEUE_DEFAULT_LINES),
    )
    check(
        "完全キュー型の既定行目標は 100（1 ブロック）",
        (gen.QUEUE_DEFAULT_LINES, debug_track.parse_args(["scenario"]).queue_lines),
        (100, 100),
    )
    check(
        "尺の上限はサーバの maxDurationSec（無ければ 3 時間）",
        (
            gen.scenario_max_duration({"maxDurationSec": 3600}),
            gen.scenario_max_duration({}),
        ),
        (3600.0, float(gen.MAX_SCENARIO_DURATION_SEC)),
    )
    check(
        "本番の尺の上限は playhead の MAX_SCENARIO_DURATION_SEC（3 時間）と同じ",
        gen.MAX_SCENARIO_DURATION_SEC,
        3 * 60 * 60,
    )
    # 完全キュー型の指示: 中盤の解散・同じ話題のやり直し・役割の入れ替えを禁じる
    queue_hint = gen.queue_mode_hint(200)
    check(
        "完全キュー型の指示は中盤の解散と話題のやり直しを禁じる",
        "中盤で会話を締めない" in queue_hint
        and "同じ話題を最初から" in queue_hint
        and "役割を決めたら最後まで変えない" in queue_hint,
        True,
    )
    check(
        "完全キュー型の指示は基底プロンプトの8往復・短め終了を上書きする",
        "1つの話題を8往復ほど続け" in queue_hint
        and "収まるなら短めで終わってよい" in queue_hint
        and "200 行に届く前に会話を終わらせない" in queue_hint,
        True,
    )
    # 2026-12-17: 完全キュー型は尺が台本から決まるので、基底プロンプトの
    # 時間の下限・上限（8 分以上続ける・1 グループ 5〜25 分・15 分に 1 回）も
    # 適用しないと明示する。別れの挨拶は基底の「各人物につき1回ずつ」に合わせ、
    # 「別々の挨拶を 1 回ずつ」なら並べてよい（同じ言い回しの連呼だけ禁じる）。
    check(
        "完全キュー型の指示は基底の時間の下限・上限も上書きする",
        "「1グループを5〜25分とし」「そのグループで8分以上続ける」" in queue_hint
        and "「季節の話題は15分に1回まで」" in queue_hint
        and "時間の下限・上限（○分以上続ける・1 グループ○分）は使わない。" in queue_hint,
        True,
    )
    check(
        "完全キュー型の指示は別れの挨拶を書かせない",
        "「失礼します」「ありがとうございました」「またね」など）は書かない。" in queue_hint
        and "別れの挨拶（「失礼します」「お疲れ様」「お気をつけて」「また明日」など）と" in gen.queue_retry_hint(120, 200)
        and "最後の 30 行にも書かない" in gen.queue_retry_hint(120, 200),
        True,
    )
    check("完全キュー型は 200 行を 40 行 × 5 ブロックに割る", gen.queue_block_plan(200), (5, 40))
    check("100 行は 34 行 × 3 ブロックに割る", gen.queue_block_plan(100), (3, 34))
    check(
        "完全キュー型の指示はブロック連結と退店時の挨拶禁止を明示する",
        ("1 ブロック（途中経過）" in gen.queue_mode_hint(100))
        and ("尺は次のブロックへ繋いで足す" in gen.queue_mode_hint(100))
        and ("退店する場面でも最後の挨拶は書かない" in gen.queue_mode_hint(100))
        and ("最後の 10 行" in gen.queue_mode_hint(100))
        and ("行頭の「……」" in gen.queue_mode_hint(100)),
        True,
    )
    check(
        "完全キュー型の指示は人数に合わせる（1 人枠）",
        ("話し手は **1 人だけ**" in gen.queue_mode_hint(100, 1))
        and ("話し手は **2 人だけ**" in gen.queue_mode_hint(100, 2)),
        True,
    )
    check(
        "完全キュー型の指示はブロックと往復数を明示する",
        "5 ブロック（1 ブロック約 40 行）" in queue_hint
        and "約 100 往復" in queue_hint,
        True,
    )
    check(
        "完全キュー型の指示は最重要の行数契約を末尾に置く",
        "【最重要】`lines` 配列は **200 個以上**" in queue_hint
        and "65,536 トークン" in queue_hint,
        True,
    )
    check(
        "完全キュー型の指示はブロックの切れ目で締めない",
        "ブロックは台本の構造ではなく**行数の目安**" in queue_hint
        and "ブロックの切れ目でも挨拶・お礼・まとめ" in queue_hint
        and "ブロックの切れ目でも挨拶・お礼・まとめ"
        in gen.queue_retry_hint(120, 200)
        and "中盤に 1 行も書かない" in gen.queue_retry_hint(120, 200),
        True,
    )
    check(
        "完全キュー型の再指示もブロックと行数の数え直しを名指しする",
        "5 ブロック（約 40 行ずつ）" in gen.queue_retry_hint(38, 200)
        and "200 個未満なら書き足す" in gen.queue_retry_hint(38, 200)
        and "残り 5 ブロックも省略せず" in gen.queue_retry_hint(38, 200),
        True,
    )
    check(
        "完全キュー型の再指示は残りブロック数と最重要の行数契約を末尾に置く",
        "残り 2 ブロックも省略せず" in gen.queue_retry_hint(120, 200)
        and gen.queue_retry_hint(120, 200).rstrip().splitlines()[-2].startswith(
            "- 【最重要】`lines` 配列は **200 個以上**"
        ),
        True,
    )
    check(
        "完全キュー型の再指示は崩れを名指しできる",
        "前回の崩れ: 別れの挨拶のあとに同じ組が会話を再開している"
        in gen.queue_retry_hint(120, 200, blockers=["別れの挨拶のあとに同じ組が会話を再開している"]),
        True,
    )
    # 完全キュー型の追記（続きだけを書かせる）。尺不足の主因は「作り直しても
    # モデルが途中で締めて 100〜150 行で止まる」こと。丸ごと書き直す代わりに
    # 直前の台本の末尾を渡し、足りない行数だけを続きとして書かせる。
    check("完全キュー型の追記の依頼行数は不足＋余裕", gen.queue_continue_goal(120, 200), 96)
    check("完全キュー型の追記は足りていれば頼まない", gen.queue_continue_goal(200, 200), 0)
    cont_lines = [
        {"speaker_id": "a", "text": "新しい豆が入ったらしいよ。"},
        {"speaker_id": "b", "text": "へえ、飲んでみたいな。"},
    ]
    cont_prompt = gen.queue_continue_prompt(cont_lines, 200)
    check(
        "完全キュー型の追記は不足ぶんを名指しして続きだけを頼む",
        "2 行でした" in cont_prompt
        and "198 行足りません" in cont_prompt
        and "追加の 238 行だけ" in cont_prompt
        and "前回の行は書かない" in cont_prompt,
        True,
    )
    check(
        "完全キュー型の追記は直前の台本の末尾を渡す",
        "【直前の台本の末尾（この続きから書く）】" in cont_prompt
        and "a: 新しい豆が入ったらしいよ。" in cont_prompt
        and "b: へえ、飲んでみたいな。" in cont_prompt,
        True,
    )
    check(
        "完全キュー型の追記は中盤の別れの挨拶を禁じる",
        "終わりは締めの挨拶を書かず、会話の途中のまま動作の効果音と間で終える" in cont_prompt
        and "お気をつけて" in cont_prompt
        and "「……」だけの行で行数を増やさない" in cont_prompt,
        True,
    )
    merged, added = gen.append_continued_lines(
        {
            "lines": [{"speaker_id": "a", "text": "前の行", "t": 1.0}],
            "se": [{"sound": "ambience", "t": 5.0}],
            "cast": ["young_man"],
            "sceneNote": "元の場面",
        },
        {
            "lines": [
                {"speaker_id": "b", "text": "続きの行", "t": 3.0},
                {"speaker_id": "a", "text": "……"},
                {"speaker_id": "a", "text": "  "},
            ],
            "se": [{"sound": "cup_put", "t": 9.0}],
            "cast": ["schoolgirl"],
            "sceneNote": "別の場面",
        },
    )
    check("完全キュー型の追記は空行と「……」を数えない", added, 1)
    check(
        "完全キュー型の追記は末尾に足して t を消す",
        [(line.get("text"), line.get("t")) for line in merged["lines"]],
        [("前の行", 1.0), ("続きの行", None)],
    )
    check(
        "完全キュー型の追記は cast / sceneNote を変えない",
        (merged.get("cast"), merged.get("sceneNote")),
        (["young_man"], "元の場面"),
    )
    check(
        "完全キュー型の追記は se も足して t を消す",
        [item.get("sound") for item in merged["se"]],
        ["ambience", "cup_put"],
    )
    # 追記の呼び出し（1 回で伸びる → 途中の失敗で止めて、それまでの行を残す）
    cont_calls: list[str] = []
    original_call_any = gen.call_gemini_any
    original_budget_exhausted = gen.gemini_slot_budget_exhausted

    def fake_call_any(prompt: str, model: str, api_key: str, retries: int = 3):
        cont_calls.append(prompt)
        if len(cont_calls) == 1:
            extra = [{"speaker_id": "a", "text": f"追加 {i}"} for i in range(40)]
            return {"lines": extra}, "model-b"
        raise gen.GenerateError("gemini_timeout", "timeout")

    try:
        gen.gemini_slot_budget_exhausted = lambda: False
        gen.call_gemini_any = fake_call_any
        cont_raw = {"lines": [{"speaker_id": "a", "text": f"もと {i}"} for i in range(120)]}
        cont_merged, cont_model = gen.continue_queue_raw(
            cont_raw, "BASE_PROMPT", "model-a", "key", 200, max_rounds=3
        )
    finally:
        gen.call_gemini_any = original_call_any
        gen.gemini_slot_budget_exhausted = original_budget_exhausted
    check("完全キュー型の追記は続きを足して目標へ近づける", len(cont_merged["lines"]), 160)
    check("完全キュー型の追記は実際に使ったモデルを返す", cont_model, "model-b")
    check(
        "完全キュー型の追記は土台のプロンプトに追記の指示を足す",
        len(cont_calls) == 2
        and cont_calls[0].startswith("BASE_PROMPT")
        and "【追記（前回の続きを書く）】" in cont_calls[0],
        True,
    )
    check_true("完全キュー型の追記は失敗しても 1 回目ぶんの行を残す", len(cont_merged["lines"]) == 160)
    # 生成中の `[INFO] gemini chunk=… lines=…` / `追記で N 行` を残す
    # （2026-12-15 のデバッグはログが無く、latest.meta.json の present 有無から
    #  元の生成と追記の行数を逆算した）。
    with tempfile.TemporaryDirectory() as tmp:
        log_path = Path(tmp) / "generate.log"
        with debug_track.tee_stdout(log_path):
            print("chunk=1 lines=39")
        check(
            "デバッグの生成ログを残す",
            "chunk=1 lines=39" in log_path.read_text(encoding="utf-8"),
            True,
        )

    # ---------------------------------------------------------
    # 3.6 台本づくりは本番と同じ引数で走る（ネットワークに出ない）
    #     - 尺は「設定（dryRun の durationSec）」に任せる（`--max-seconds` を渡さない）
    #     - 直置きの補足は既定 ON・`--no-prompt-timeline` で OFF
    #     - 出力先の分離（D1・R2 の本番）だけが本番と違う
    # ---------------------------------------------------------
    captured: dict = {}

    class FakeApi:
        def post(self, name, payload, timeout=0.0):
            captured["endpoint"] = name
            captured["payload"] = payload
            result = {
                "ok": True,
                "dryRun": True,
                "slot": "2026-12-11T13:00",
                "durationSec": int(payload.get("durationSec") or 0),
                "cast": ["a"],
                "config": {"basePrompt": "D1 の本文", "tts": {}, "readings": None},
                "recent": [],
            }
            # `run_scenario` が下敷きの台本を差し込むので、返した辞書そのものを残す
            captured["config"] = result
            return result

    fake_meta = {
        "durationSec": 1800,
        "sceneNote": "夕方の窓際で店員が話しています",
        "cast": ["a"],
        "attributes": {"a": "店員"},
        "lines": [{"t": 10.0, "speaker_id": "a", "text": "やあ"}],
        "se": [],
    }

    def fake_resolve(args, config, work, extra_hint="", api_key=None):
        captured["args"] = args
        captured["api_key"] = api_key
        return fake_meta, "llm", None

    saved = (
        debug_track.open_api,
        gen.resolve_meta,
        debug_track.WORK_ROOT,
        os.environ.get("GEMINI_API_KEY_DEV"),
    )
    try:
        debug_track.open_api = lambda args: (FakeApi(), "https://prod.example", "tok")  # type: ignore[assignment]
        gen.resolve_meta = fake_resolve  # type: ignore[assignment]
        os.environ["GEMINI_API_KEY_DEV"] = "dev-key"
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            debug_track.run_scenario(debug_track.parse_args(["scenario"]))
            check(
                "run_scenario は generate.log を残す",
                bool(list(Path(tmp).glob("*/generate.log"))),
                True,
            )
        args = captured["args"]
        check("尺は本番と同じく未指定（設定に任せる）", args.max_seconds, None)
        check("本番と同じ試行回数", args.llm_attempts, 2)
        check("本番と同じ TTS の並列数", args.workers, 4)
        check("直置きの補足は既定 ON", args.prompt_timeline, True)
        check("本番の台帳は書かない（dryRun の読み出し）", captured["endpoint"], "next-slot-config")
        check("dryRun で枠を消費しない", captured["payload"].get("dryRun"), True)
        check("尺は既定 15 分を設定へ渡す", captured["payload"].get("durationSec"), 900)
        # キーの値はログに出さない（CodeQL の clear-text logging 対策。一致したかだけを見る）
        check("台本づくりは開発用キーで走る", captured["api_key"] == "dev-key", True)
        check("本番の R2・D1 へは書かない", (args.skip_upload, args.no_complete, args.no_notify), (True, True, True))
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            debug_track.run_scenario(
                debug_track.parse_args(["scenario", "--no-prompt-timeline", "--minutes", "15"])
            )
        check("--no-prompt-timeline で補足を外す", captured["args"].prompt_timeline, False)
        check("--minutes は設定の尺へ渡す", captured["payload"].get("durationSec"), 900)
        # 完全キュー型: 時間分割・ショート・追記・タイムコード補足を止め、2 人に絞る。
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            queue_result = debug_track.run_scenario(
                debug_track.parse_args(["scenario", "--queue", "--queue-lines", "240"])
            )
        queue_args = captured["args"]
        check(
            "--queue は時間分割・ショート・追記を止める",
            (queue_args.queue_lines, queue_args.no_episodes, queue_args.no_short_fill),
            (240, True, True),
        )
        check("--queue はタイムコード補足を外す", queue_args.prompt_timeline, False)
        check(
            "--queue の試行は既定 3 回（不足・崩れは全書き直し）",
            queue_args.llm_attempts,
            debug_track.QUEUE_ATTEMPTS,
        )
        check("--queue は 2 人に絞る", captured["payload"].get("members"), 2)
        check(
            "--queue は結果に queue と行目標を残す",
            (queue_result.get("queue"), queue_result.get("queueLines")),
            (True, 240),
        )
        # キャストの指定: 人数より優先し、API へ `cast` で渡す（抽選しない）。
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            cast_result = debug_track.run_scenario(
                debug_track.parse_args(["scenario", "--cast", "plain_woman,calm_woman"])
            )
        check(
            "--cast は API へ cast で渡す",
            captured["payload"].get("cast"),
            ["plain_woman", "calm_woman"],
        )
        check("--cast のときは人数を送らない", "members" in captured["payload"], False)
        check(
            "--cast は結果に残す",
            cast_result.get("castRequested"),
            ["plain_woman", "calm_woman"],
        )
        # 自作シナリオ: 台本は下敷きとして config へ渡す（プロンプトは generate 側が組む）。
        draft_text = "cast: 親しみやすい女性(plain_woman)\n親しみやすい女性: ねぇねぇ"
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            draft_path = Path(tmp) / "mine.txt"
            draft_path.write_text(draft_text, encoding="utf-8")
            draft_result = debug_track.run_scenario(
                debug_track.parse_args(["scenario", "--scenario-file", str(draft_path)])
            )
        check(
            "--scenario-file は下敷きを config へ渡す",
            captured["config"]["config"].get("draftScript"),
            draft_text,
        )
        check("自作シナリオの文字数を結果に残す", draft_result.get("draftChars"), len(draft_text))
        # キャストの指定が無いときは、台本に書かれた話者 ID を拾う
        auto_pool = [
            {"id": "plain_woman"},
            {"id": "calm_woman"},
            {"id": "young_man"},
        ][:3]

        class CastApi(FakeApi):
            def post(self, name, payload, timeout=0.0):
                result = super().post(name, payload, timeout)
                result["cast"] = (
                    [auto_pool[1], auto_pool[0]]
                    if payload.get("cast") == ["calm_woman", "plain_woman"]
                    else list(auto_pool)
                )
                return result

        saved_open = debug_track.open_api
        try:
            debug_track.open_api = (  # type: ignore[assignment]
                lambda args: (CastApi(), "https://prod.example", "tok")
            )
            with tempfile.TemporaryDirectory() as tmp:
                debug_track.WORK_ROOT = Path(tmp)
                draft_path = Path(tmp) / "mine.txt"
                draft_path.write_text(
                    "cast: 落ち着いた大人の女性(calm_woman), 親しみやすい女性(plain_woman)\n"
                    "親しみやすい女性: ねぇねぇ",
                    encoding="utf-8",
                )
                auto_result = debug_track.run_scenario(
                    debug_track.parse_args(["scenario", "--scenario-file", str(draft_path)])
                )
        finally:
            debug_track.open_api = saved_open
        check(
            "台本の cast から話者 ID を拾って指定する",
            auto_result.get("castRequested"),
            ["calm_woman", "plain_woman"],
        )
    finally:
        (
            debug_track.open_api,
            gen.resolve_meta,
            debug_track.WORK_ROOT,
            dev_key,
        ) = saved
        if dev_key is None:
            os.environ.pop("GEMINI_API_KEY_DEV", None)

    # ---------------------------------------------------------
    # 3b. キャストの指定（--cast）と自作シナリオ（--scenario-file）
    # ---------------------------------------------------------
    check(
        "キャストはカンマ区切りで受ける",
        debug_track.parse_cast_arg("plain_woman, calm_woman"),
        ["plain_woman", "calm_woman"],
    )
    check("キャストの指定が無ければ空", debug_track.parse_cast_arg(""), [])
    check(
        "台本の cast から話者 ID を拾う",
        debug_track.draft_cast_ids(
            "cast: 親しみやすい女性(plain_woman), 落ち着いた大人の女性(calm_woman)\n"
            "親しみやすい女性: ねぇねぇ",
            ["young_man", "plain_woman", "calm_woman", "office_man"],
        ),
        ["plain_woman", "calm_woman"],
    )
    check(
        "台本に ID が無ければ何も拾わない",
        debug_track.draft_cast_ids("日本語だけの台本です", ["plain_woman"]),
        [],
    )
    check(
        "拾う順番は台本に書かれた順",
        debug_track.draft_cast_ids("calm_woman と plain_woman", ["plain_woman", "calm_woman"]),
        ["calm_woman", "plain_woman"],
    )
    for label, raw in (("形の違うキャストは断る", "Plain Woman"), ("5 人は断る", "a1,a2,a3,a4,a5")):
        try:
            debug_track.parse_cast_arg(raw)
            check(label, "通ってしまった", "invalid_cast")
        except debug_track.DebugTrackError as err:
            check(label, err.code, "invalid_cast")

    # 古い配信（`cast` を知らない API）でも選んだ顔ぶれで作れるよう、手元で絞る
    filtered = {
        "cast": [{"id": "young_man"}, {"id": "office_man"}, {"id": "plain_woman"}, {"id": "calm_woman"}]
    }
    check(
        "選んだキャストに絞る（古い配信の保険）",
        debug_track.filter_debug_cast(filtered, ["calm_woman", "plain_woman"]),
        True,
    )
    check(
        "絞った並びは指定の順",
        [member["id"] for member in filtered["cast"]],
        ["calm_woman", "plain_woman"],
    )
    check(
        "既に選んだ人だけなら何もしない",
        debug_track.filter_debug_cast({"cast": [{"id": "plain_woman"}]}, ["plain_woman"]),
        False,
    )
    try:
        debug_track.filter_debug_cast({"cast": [{"id": "plain_woman"}]}, ["nobody"])
        check("有効なキャストに無い id は断る", "通ってしまった", "invalid_cast")
    except debug_track.DebugTrackError as err:
        check("有効なキャストに無い id は断る", err.code, "invalid_cast")

    # 下敷きの台本はプロンプトの 1 節になる（raw モードと従来モードの両方）。
    draft_config = {
        "slot": "2026-12-24T15:49",
        "durationSec": 900,
        "timeOfDay": "afternoon",
        "season": {"label": "冬", "month": 12},
        "cast": [
            {
                "id": "plain_woman",
                "gender": "female",
                "ageGroup": "twenties",
                "attributeHint": "親しみやすい女性",
                "persona": "p",
            },
            {
                "id": "calm_woman",
                "gender": "female",
                "ageGroup": "thirties",
                "attributeHint": "落ち着いた大人の女性",
                "persona": "q",
            },
        ],
        "config": {
            "basePrompt": "D1 の本文 {cast_blocks}",
            "draftScript": "cast: 親しみやすい女性(plain_woman)\n親しみやすい女性: ねぇねぇ",
        },
        "recent": [],
    }
    raw_draft = gen.build_raw_prompt(draft_config, 900.0)
    check_true(
        "raw プロンプトに下敷きの台本が入る",
        "【下敷きの台本（自作シナリオ" in raw_draft and "親しみやすい女性: ねぇねぇ" in raw_draft,
    )
    check_true(
        "raw プロンプトに下敷きの約束がある",
        "speaker_id は必ず上の【出演者】の id に置き換えます" in raw_draft,
    )
    check_true("下敷きのプレースホルダは残らない", "{draft_block}" not in raw_draft)
    plain_raw = gen.build_raw_prompt(
        {**draft_config, "config": {"basePrompt": "D1 の本文 {cast_blocks}"}}, 900.0
    )
    check_true("下敷きが無ければ節を足さない", "【下敷きの台本" not in plain_raw)
    legacy_draft = gen.build_prompt(draft_config, include_timeline=False, duration=900)
    check_true("従来プロンプトにも下敷きが入る", "【下敷きの台本（自作シナリオ" in legacy_draft)
    check_true(
        "下敷きは本番の scriptText（一字一句）とは別扱い",
        "一字一句この内容で" not in legacy_draft,
    )

    # ---------------------------------------------------------
    # 3c. 自作シナリオをそのまま本番用の台本にする（--scenario-mode verbatim）
    #     AI を使わない・本文/話者/効果音は一字一句そのまま・時刻だけ本番と同じ割り当て
    # ---------------------------------------------------------
    check("既定は下敷き（draft）", debug_track.parse_scenario_mode(""), "draft")
    check("そのままモード", debug_track.parse_scenario_mode("verbatim"), "verbatim")
    check("日本語の指定も受ける（下敷き）", debug_track.parse_scenario_mode("下敷き"), "draft")
    check("日本語の指定も受ける（そのまま）", debug_track.parse_scenario_mode("そのまま"), "verbatim")
    try:
        debug_track.parse_scenario_mode("maybe")
        check("知らない使い方は断る", "通ってしまった", "invalid_scenario_mode")
    except debug_track.DebugTrackError as err:
        check("知らない使い方は断る", err.code, "invalid_scenario_mode")

    verbatim_pool = [
        {"id": "plain_woman", "name": "親しみやすい女性", "attributeHint": "親しみやすい女性"},
        {"id": "calm_woman", "name": "落ち着いた大人の女性", "attributeHint": "落ち着いた大人の女性"},
    ]
    untimed_text = (
        "# KIKI-MIMI 台本\n"
        "cast: 親しみやすい女性(plain_woman), 落ち着いた大人の女性(calm_woman)\n"
        "sceneNote: 冬の午後のカフェ\n"
        "\n"
        "親しみやすい女性: ねぇねぇ、今日は静かだね。\n"
        "calm_woman: そうね。雪のせいかしら。\n"
        "SE: カップを置く音（cup_put）\n"
        "plain_woman: それにしても、いい匂い。\n"
    )
    parsed_untimed = debug_track.parse_custom_scenario(untimed_text, verbatim_pool)
    check("書き出し形式は時刻なし（untimed）", parsed_untimed["mode"], "untimed")
    check("書き出し形式の cast を読む", parsed_untimed["cast"], ["plain_woman", "calm_woman"])
    check(
        "書き出し形式の話者（属性名）を ID に解決する",
        [line["speaker_id"] for line in parsed_untimed["lines"]],
        ["plain_woman", "calm_woman", "plain_woman"],
    )
    check(
        "書き出し形式の効果音は次の行の直前",
        (parsed_untimed["se"][0]["sound"], parsed_untimed["se"][0]["after"]),
        ("cup_put", 2),
    )
    untimed_meta = debug_track.verbatim_scenario_meta(parsed_untimed, draft_config, minutes=15)
    check(
        "そのまま: 本文は一字一句そのまま",
        [line["text"] for line in untimed_meta["lines"]],
        ["ねぇねぇ、今日は静かだね。", "そうね。雪のせいかしら。", "それにしても、いい匂い。"],
    )
    check(
        "そのまま: 話者は書かれたとおり",
        [line["speaker_id"] for line in untimed_meta["lines"]],
        ["plain_woman", "calm_woman", "plain_woman"],
    )
    check("そのまま: 出演は cast のまま", untimed_meta["cast"], ["plain_woman", "calm_woman"])
    check(
        "そのまま: 属性名は台本かプールのもの",
        untimed_meta["attributes"],
        {"plain_woman": "親しみやすい女性", "calm_woman": "落ち着いた大人の女性"},
    )
    check_true(
        "そのまま: present は cast 全員（途中入店・退店をさせない）",
        all(line["present"] == ["plain_woman", "calm_woman"] for line in untimed_meta["lines"]),
    )
    check(
        "そのまま: 効果音は台本に書かれたものだけ（door_bell / exit_sequence を足さない）",
        [item["sound"] for item in untimed_meta["se"]],
        ["cup_put"],
    )
    check(
        "そのまま: 効果音は次の行の 1 秒前に置く",
        untimed_meta["se"][0]["t"],
        round(untimed_meta["lines"][2]["t"] - 1.0, 2),
    )
    check(
        "そのまま: 時刻は昇順（本番と同じ割り当て）",
        [line["t"] for line in untimed_meta["lines"]]
        == sorted(line["t"] for line in untimed_meta["lines"]),
        True,
    )
    check_true(
        "そのまま: 時刻の無い台本の尺は行数から逆算（--minutes に引きずられない）",
        60 <= untimed_meta["durationSec"] <= 15 * 60,
    )
    check("そのまま: sceneNote は書かれたとおり", untimed_meta["sceneNote"], "冬の午後のカフェ")
    bare_meta = debug_track.verbatim_scenario_meta(
        debug_track.parse_custom_scenario(
            "cast: 親しみやすい女性(plain_woman)\nplain_woman: やあ。\n", verbatim_pool
        ),
        draft_config,
        minutes=15,
    )
    check_true("そのまま: sceneNote が無ければ既定の 1 文", bool(bare_meta["sceneNote"].strip()))
    check("そのまま: 品質ゲートに当たらない台本は空", gen.raw_quality_blockers(untimed_meta), [])

    timed_text = (
        "# kikimimi-debug-scenario-v1\n"
        "label: 自作\n"
        "duration: 120\n"
        "scene: 夕方の窓際\n"
        "cast: plain_woman=店員, calm_woman=常連\n"
        "---\n"
        "[9.5] calm_woman: こんにちは。\n"
        "[5.0] plain_woman: いらっしゃいませ。\n"
        "[12.0] se: cup_put カップを置く音\n"
    )
    parsed_timed = debug_track.parse_custom_scenario(timed_text, verbatim_pool)
    check("デバッグ形式は時刻あり（timed）", parsed_timed["mode"], "timed")
    timed_meta = debug_track.verbatim_scenario_meta(parsed_timed, draft_config, minutes=15)
    check(
        "そのまま: 時刻の書かれた台本は書かれた順に並べ直す",
        [(line["t"], line["speaker_id"]) for line in timed_meta["lines"]],
        [(5.0, "plain_woman"), (9.5, "calm_woman")],
    )
    check("そのまま: 時刻の書かれた台本の効果音", timed_meta["se"], [{"t": 12.0, "sound": "cup_put", "label": "カップを置く音"}])
    check("そのまま: 尺は台本の duration:", timed_meta["durationSec"], 120.0)
    check("そのまま: 台本の cast の属性名を使う", timed_meta["attributes"], {"plain_woman": "店員", "calm_woman": "常連"})
    solo_config = {"cast": [{"id": "a", "name": "店員", "attributeHint": "店員"}], "config": {"tts": {}, "readings": None}}
    stretched = debug_track.verbatim_scenario_meta(
        debug_track.parse_custom_scenario("duration: 60\ncast: a=店員\n---\n[100] a: やあ。\n", [{"id": "a", "attributeHint": "店員"}]),
        solo_config,
        minutes=15,
    )
    check("そのまま: 尺が足りなければ最後の行 + 20 秒へ伸ばす", stretched["durationSec"], 120.0)

    for label, source, code in (
        ("そのまま: 誰か分からない話者は断る", "みんな: やあ。\n", "unknown_speaker"),
        (
            "そのまま: 知らない効果音のキーは断る",
            "cast: 親しみやすい女性(plain_woman)\nplain_woman: やあ。\nSE: 謎の音（nope）\n",
            "unknown_sound",
        ),
        ("そのまま: セリフが 1 行も無ければ断る", "cast: 親しみやすい女性(plain_woman)\n", "missing_lines"),
    ):
        try:
            debug_track.parse_custom_scenario(source, verbatim_pool)
            check(label, "通ってしまった", code)
        except debug_track.DebugTrackError as err:
            check(label, err.code, code)

    # 通し: AI もキーも使わずに、台本をそのまま本番用の台本にする（ネットワークに出ない）
    verbatim_calls: dict = {}

    class VerbatimApi:
        def post(self, name, payload, timeout=0.0):
            verbatim_calls["endpoint"] = name
            verbatim_calls["payload"] = payload
            return {
                "ok": True,
                "dryRun": True,
                "slot": "2026-12-25T10:00",
                "durationSec": int(payload.get("durationSec") or 0),
                "cast": list(verbatim_pool),
                "config": {"basePrompt": "D1 の本文", "tts": {}, "readings": None},
                "recent": [],
            }

    def refuse_resolve(*_args, **_kwargs):
        verbatim_calls["resolve"] = verbatim_calls.get("resolve", 0) + 1
        raise AssertionError("そのままモードは LLM を呼ばない")

    saved_verbatim = (
        debug_track.open_api,
        gen.resolve_meta,
        debug_track.WORK_ROOT,
        [os.environ.pop(name, None) for name in ("GEMINI_API_KEY_DEV", "GEMINI_API_KEY")],
    )
    try:
        debug_track.open_api = lambda args: (VerbatimApi(), "https://prod.example", "tok")  # type: ignore[assignment]
        gen.resolve_meta = refuse_resolve  # type: ignore[assignment]
        with tempfile.TemporaryDirectory() as tmp:
            debug_track.WORK_ROOT = Path(tmp)
            draft_path = Path(tmp) / "mine.txt"
            draft_path.write_text(untimed_text, encoding="utf-8")
            verbatim_result = debug_track.run_scenario(
                debug_track.parse_args(
                    [
                        "scenario",
                        "--scenario-file",
                        str(draft_path),
                        "--scenario-mode",
                        "verbatim",
                    ]
                )
            )
            saved_scenario = Path(verbatim_result["path"]).read_text(encoding="utf-8")
            latest = (Path(tmp) / "latest.txt").read_text(encoding="utf-8")
            kept_meta = json.loads((Path(tmp) / "latest.meta.json").read_text(encoding="utf-8"))
        check("そのままモードは AI を呼ばない（キーも要らない）", verbatim_calls.get("resolve", 0), 0)
        check(
            "そのままモードは結果で分かるようにする",
            (verbatim_result.get("verbatim"), verbatim_result.get("scenarioMode"), verbatim_result.get("llm")),
            (True, "verbatim", "none"),
        )
        check(
            "そのままモードも dryRun で設定を読む（本番の枠を消費しない）",
            (verbatim_calls.get("endpoint"), verbatim_calls["payload"].get("dryRun")),
            ("next-slot-config", True),
        )
        check_true("そのままモードは台本を保存する", "ねぇねぇ、今日は静かだね。" in saved_scenario)
        check("そのままモードの latest.txt も同じ", latest, saved_scenario)
        check(
            "そのままモードの保存形式を読み直しても本文は変わらない",
            [line["text"] for line in debug_track.parse_scenario(saved_scenario)["lines"]],
            ["ねぇねぇ、今日は静かだね。", "そうね。雪のせいかしら。", "それにしても、いい匂い。"],
        )
        check(
            "そのままモードの meta に品質ゲートの結果を残す（警告どまり）",
            verbatim_result.get("qualityBlockers"),
            [],
        )
        check_true(
            "そのままモードの meta は cast 全員が present",
            all(line["present"] == ["plain_woman", "calm_woman"] for line in kept_meta["lines"]),
        )
        check(
            "そのままモードは下敷き（draft）にしていない",
            ("draftScript" in json.dumps(verbatim_calls["payload"], ensure_ascii=False)),
            False,
        )
        try:
            debug_track.run_scenario(
                debug_track.parse_args(["scenario", "--scenario-mode", "verbatim"])
            )
            check("台本の無いそのままモードは断る", "通ってしまった", "missing_scenario")
        except debug_track.DebugTrackError as err:
            check("台本の無いそのままモードは断る", err.code, "missing_scenario")
    finally:
        (
            debug_track.open_api,
            gen.resolve_meta,
            debug_track.WORK_ROOT,
            dev_keys,
        ) = saved_verbatim
        for name, value in zip(("GEMINI_API_KEY_DEV", "GEMINI_API_KEY"), dev_keys):
            if value is not None:
                os.environ[name] = value

    # ---------------------------------------------------------
    # 4. 直置きのプロンプトと開発用キー（.env）
    # ---------------------------------------------------------
    import argparse

    def args_with(**kwargs):
        values = {"prompt": "", "prompt_file": "", "prompt_timeline": False, "model": ""}
        values.update(kwargs)
        return argparse.Namespace(**values)

    check("直置きの本文（--prompt）", debug_track.read_prompt(args_with(prompt=" 本文 ")), "本文")
    check("指定が無ければ空（D1 の base_prompt）", debug_track.read_prompt(args_with()), "")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "prompt.txt"
        path.write_text("ファイルの本文", encoding="utf-8")
        check(
            "直置きの本文（--prompt-file）",
            debug_track.read_prompt(args_with(prompt_file=str(path))),
            "ファイルの本文",
        )
        check(
            "--prompt が --prompt-file より優先",
            debug_track.read_prompt(args_with(prompt="直接", prompt_file=str(path))),
            "直接",
        )
        empty = Path(tmp) / "empty.txt"
        empty.write_text("  \n", encoding="utf-8")
        for label, target in (
            ("空のプロンプトは断る", empty),
            ("無いプロンプトは断る", Path(tmp) / "none.txt"),
        ):
            try:
                debug_track.read_prompt(args_with(prompt_file=str(target)))
                check(label, "通ってしまった", "prompt_missing")
            except debug_track.DebugTrackError as err:
                check(label, err.code, "prompt_missing")

    # 開発用キー: GEMINI_API_KEY_DEV → GEMINI_API_KEY（値は出さない）
    watched = ("GEMINI_API_KEY_DEV", "GEMINI_API_KEY", "GEMINI_MODEL_DEV", "GEMINI_MODEL")
    saved_env = {name: os.environ.get(name) for name in watched}
    try:
        for name in watched:
            os.environ.pop(name, None)
        check("どちらのキーも無ければ空", debug_track.debug_gemini_key(), ("", ""))
        os.environ["GEMINI_API_KEY"] = "main-key"
        check(
            "開発用キーが無ければ GEMINI_API_KEY",
            debug_track.debug_gemini_key(),
            ("main-key", "GEMINI_API_KEY"),
        )
        os.environ["GEMINI_API_KEY_DEV"] = "dev-key"
        check(
            "GEMINI_API_KEY_DEV を優先する",
            debug_track.debug_gemini_key(),
            ("dev-key", "GEMINI_API_KEY_DEV"),
        )
        os.environ.pop("GEMINI_API_KEY_DEV", None)
        os.environ.pop("GEMINI_API_KEY", None)

        # モデル: --model → GEMINI_MODEL_DEV → GEMINI_MODEL → 既定
        check(
            "モデルは GEMINI_MODEL_DEV を優先",
            debug_track.debug_gemini_model(args_with(model="cli-model")),
            "cli-model",
        )
        os.environ["GEMINI_MODEL"] = "base-model"
        check("--model が無ければ GEMINI_MODEL", debug_track.debug_gemini_model(args_with()), "base-model")
        os.environ["GEMINI_MODEL_DEV"] = "dev-model"
        check("GEMINI_MODEL_DEV が GEMINI_MODEL より優先", debug_track.debug_gemini_model(args_with()), "dev-model")
    finally:
        for name, value in saved_env.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    # generate 側: base を差し替えても差し込みは同じように行う
    config = {
        "slot": "2026-12-09T13:00",
        "durationSec": 900,
        "timeOfDay": "afternoon",
        "season": {"label": "冬", "month": 12},
        "cast": [
            {
                "id": "a",
                "gender": "male",
                "ageGroup": "20s",
                "attributeHint": "店員",
                "persona": "p",
            }
        ],
        "config": {"basePrompt": "D1 の本文 {slot_time}", "topicSeeds": "[]"},
        "recent": [],
    }
    custom = gen.build_prompt(
        config, include_timeline=False, duration=900, base="直置き {slot_time} / {cast_blocks}"
    )
    check_true("直置きの本文を使う（D1 は使わない）", "直置き 2026-12-09T13:00" in custom)
    check_true("D1 の base_prompt は混ざらない", "D1 の本文" not in custom)
    check_true("直置きでもプレースホルダを差し込む", "speaker_id: a" in custom)
    check_true("出力契約が無ければ足す", "コードフェンスを付けない" in custom)
    # 接続先の D1 が旧テンプレート（`{cast_blocks}` が無い）でも台本は作れる。
    # ここが壊れると、モデルが `A` / `B` の仮 id を書いて全行が捨てられ、
    # 「0 行 → validate NG」になる（2026-12-08 のデバッグで起きた）。
    legacy = gen.build_prompt(config, include_timeline=False, duration=900)
    check_true("旧テンプレートでも話者 ID を渡す（デバッグ）", "speaker_id: a" in legacy)
    plain = gen.build_prompt(config, include_timeline=False, duration=900, base="直置き")
    with_timeline = gen.build_prompt(config, include_timeline=True, duration=900, base="直置き")
    check_true("直置きはタイムコードの指示を足さない（既定）", len(with_timeline) > len(plain))
    check(
        "generate 側の直置き読み取り",
        gen.prompt_override_text(args_with(prompt="本文")),
        "本文",
    )

    # ---------------------------------------------------------
    # 5. 別系統の契約（本番の台帳・音声に触らない）
    # ---------------------------------------------------------
    internal = read("functions/internal/debug-track.ts")
    api = read("functions/api/debug-track.ts")
    player = read("public/js/app.js")
    options = read("public/js/debug-options.js")
    local = read("scripts/admin_local.mjs")
    config = read("functions/internal/next-slot-config.ts")
    middleware = read("functions/_middleware.ts")
    http = read("functions/_lib/http.ts")
    current = read("functions/api/current.ts")
    lifecycle = read("scripts/r2_lifecycle.py")
    readme = read("README.md")

    check_true("台本は debug/{id}/track.json に置く", "debug/${id}/track.json" in internal)
    check_true("声は debug/{id}/voice.mp3 に置く", "debug/${id}/voice.mp3" in internal)
    check_true("内部 API は D1 を読まない（本番の台帳を汚さない）", "env.DB" not in internal)
    check_true("公開 API も D1 を読まない", "env.DB" not in api)
    check_true("公開 API は本番と同じイベント組み立てを使う", "buildPublicEvents" in api)
    check_true(
        "イベント組み立ては 1 か所（本番と共有）",
        "buildPublicEvents" in current and "_lib/events" in current,
    )
    check_true("current.ts に組み立ての重複が無い", "function buildEvents(" not in current)
    check_true("デバッグの設定読み出しは dryRun", "dryRun" in config)
    check_true(
        "dryRun では attempts を書かない",
        "if (!dryRun) {" in config and "ON CONFLICT(slot) DO UPDATE SET attempts" in config,
    )
    check_true("音声の口は content-type: audio/ で分ける", "startsWith('audio/')" in internal)
    check_true("/api/media が debug/ を配信できる", "|debug)" in http)
    check_true("内部 API の本文上限は 1MB のまま", "MAX_INTERNAL_BODY_BYTES = 1024 * 1024" in middleware)
    check_true(
        "デバッグの音声だけ上限を上げる",
        "MAX_DEBUG_AUDIO_BYTES" in middleware and "/internal/debug-track" in middleware,
    )
    check_true("プレイヤーは track のとき /api/debug-track を読む", "/api/debug-track?id=" in player)
    check_true("プレイヤーは track のとき本番へ落とさない", "debugTrackFailurePayload" in player)
    check_true("URL の track は形を検証する", "dbg_" in options and "function trackParam(" in options)
    check_true(
        "ローカル中継だけが Python を起こす",
        "/local/debug/scenario" in local
        and "/local/debug/voice" in local
        and "debug_track.py" in local,
    )
    # 本番と同じ工程を通す（デバッグ用の別実装を作らない）
    debug_source = read("scripts/debug_track.py")
    check_true(
        "生成後の検査ログも本番と同じ（warn_scenario_quality）",
        "gen.warn_scenario_quality(" in debug_source,
    )
    check_true(
        "尺は本番と同じく未指定（枠の durationSec に従う）",
        "gen_args.max_seconds = None" in debug_source,
    )
    check_true(
        "声の尺は本番と同じ（枠の尺と最後の音の長いほう）",
        "total_sec = max(duration, last_end)" in debug_source,
    )
    check_true("debug/ は 1 日で消す", '("debug/", 1)' in lifecycle)
    check_true("README にデバッグの台本の説明がある", "デバッグの台本" in readme)
    # 直置きのプロンプトと「本番環境の流用」の切り替え（画面 → 中継 → Python）
    admin_html = read("tools/admin/admin.html")
    admin_js = read("tools/admin/admin.js")
    check_true(
        "コンソールに直置きの欄と切り替えがある",
        'id="debug-prompt"' in admin_html and 'id="debug-source"' in admin_html,
    )
    check_true(
        "コンソールは直置きと切り替えを配線する",
        "prompt: prompt," in admin_js
        and "withTimeline: withTimeline," in admin_js
        and "function syncDebugSource()" in admin_js,
    )
    check_true(
        "ローカル中継は直置きをファイルで渡す（--prompt-file）",
        "buildDebugArgs" in local and "'--prompt-file'" in local,
    )
    check_true(
        "補足は既定で足し、画面で外したときだけ --no-prompt-timeline",
        "'--no-prompt-timeline'" in local and "payload.withTimeline !== true" in local,
    )
    check_true(
        "コンソールの尺の初期値は試聴用の 15 分（1〜180 分）",
        'id="debug-scenario-minutes" min="1" max="180" step="1" value="15"' in admin_html
        and "debugNumber(minutes, 15, 1, 180)" in admin_js,
    )
    check_true(
        "タイムコードの補足は画面でも既定 ON",
        'id="debug-prompt-timeline" checked' in admin_html,
    )
    check_true(
        "開発用キーの名前だけを画面へ返す（値は返さない）",
        "debugGeminiKey" in local and "GEMINI_API_KEY_DEV" in local,
    )
    check_true(
        "README に直置きのプロンプトの説明がある",
        "直置き" in readme and debug_track.DEV_KEY_ENV in readme,
    )
    check_true(
        "コンソールに完全キュー型の切り替えがある",
        'id="debug-queue-mode"' in admin_html and 'id="debug-queue-lines"' in admin_html,
    )
    check_true(
        "コンソールは完全キュー型を配線する",
        "queue: queueMode," in admin_js and "queueLines: queueMode ? queueLines : 0," in admin_js,
    )
    check_true(
        "ローカル中継は --queue / --queue-lines を渡す",
        "'--queue'" in local and "'--queue-lines'" in local,
    )
    check_true(
        "コンソールにキャストの指定がある",
        'id="debug-cast-list"' in admin_html
        and 'id="debug-cast-load"' in admin_html
        and 'id="debug-cast-count"' in admin_html,
    )
    check_true(
        "コンソールはキャストを /internal/next-slot-config の dryRun で読む",
        "function loadDebugCast()" in admin_js
        and "dryRun: true, durationSec: 60" in admin_js
        and "function selectedDebugCast()" in admin_js,
    )
    check_true(
        "コンソールはキャストと自作シナリオを生成へ渡す",
        "cast: castIds," in admin_js and "customScenario: customScenario," in admin_js,
    )
    check_true(
        "コンソールに自作シナリオを許容する切り替えがある",
        'id="debug-custom-scenario"' in admin_html
        and "自作シナリオを許容" in admin_html
        and "ui.debugCustomScenario" in admin_js,
    )
    check_true(
        "コンソールに自作シナリオの使い方（下敷き / そのまま本番用）がある",
        'id="debug-scenario-mode"' in admin_html
        and 'value="draft" selected' in admin_html
        and 'value="verbatim"' in admin_html
        and "そのまま本番用" in admin_html
        and "ui.debugScenarioMode" in admin_js
        and "scenarioMode: scenarioMode," in admin_js,
    )
    check_true(
        "ローカル中継は --scenario-mode verbatim を渡す",
        "'--scenario-mode'" in local
        and "'verbatim'" in local
        and "invalid_scenario_mode" in local
        and "missing_scenario" in local,
    )
    check_true(
        "そのままモードの失敗は台本側を直すように案内する",
        "unknown_speaker" in admin_js and "そのまま本番用は台本を書き換えません" in admin_js,
    )
    check_true(
        "ローカル中継は --cast / --scenario-file を渡す",
        "'--cast'" in local
        and "'--scenario-file'" in local
        and "normalizeDebugCast" in local,
    )
    check_true(
        "デバッグの設定読み出しは cast（話者 ID）を人数より優先する",
        "debugCast(pool, body.members, body.cast)" in config
        and "invalid_cast" in config
        and "CAST_ID_PATTERN" in config,
    )
    check_true(
        "台本の cast から話者 ID を拾う（--cast が無いときだけ）",
        "draft_cast_ids" in debug_source and "if draft_text and not cast_ids:" in debug_source,
    )

    # 古い配信（dryRun 未対応）で止まったときの逃げ道
    env_example = read(".env.example")
    check_true(
        "接続先を差し替えられる（DEBUG_SITE_BASE_URL）",
        debug_track.SITE_OVERRIDE_ENV == "DEBUG_SITE_BASE_URL"
        and "DEBUG_SITE_BASE_URL" in env_example
        and "DEBUG_SITE_BASE_URL" in readme,
    )
    check_true(
        "dryRun 未対応のときは配信とローカル dev の両方を案内する",
        "dry_run_unsupported" in read("scripts/debug_track.py")
        and "pages:deploy:prod" in read("scripts/debug_track.py")
        and "DEBUG_SITE_BASE_URL" in read("scripts/debug_track.py"),
    )
    check_true(
        "画面は失敗の直し方を出す（文字化けしない UTF-8 で受ける）",
        "localErrorHint" in admin_js
        and "dry_run_unsupported" in admin_js
        and "PYTHONIOENCODING" in local,
    )

    # 接続先の優先順: --site-base-url > DEBUG_SITE_BASE_URL > SITE_BASE_URL
    original_env, original_require, original_api = gen.env, gen.require_env, gen.InternalApi
    try:
        gen.InternalApi = lambda site, token: {"site": site, "token": token}  # type: ignore[assignment]
        gen.require_env = lambda name, default="": {  # type: ignore[assignment]
            "SITE_BASE_URL": "https://prod.example",
            "INTERNAL_TOKEN": "tok",
        }.get(name) or default
        gen.env = lambda name, default="": {  # type: ignore[assignment]
            "DEBUG_SITE_BASE_URL": "http://127.0.0.1:8788"
        }.get(name, default)
        _, site, _ = debug_track.open_api(debug_track.parse_args(["scenario"]))
        check("DEBUG_SITE_BASE_URL で接続先を差し替える", site, "http://127.0.0.1:8788")
        _, site, _ = debug_track.open_api(
            debug_track.parse_args(["scenario", "--site-base-url", "http://local.example"])
        )
        check("--site-base-url が最優先", site, "http://local.example")
        gen.env = lambda name, default="": default  # type: ignore[assignment]
        _, site, _ = debug_track.open_api(debug_track.parse_args(["scenario"]))
        check("未指定なら SITE_BASE_URL（本番）", site, "https://prod.example")
        gen.require_env = lambda name, default="": {  # type: ignore[assignment]
            "SITE_BASE_URL": "kiki-mimi-cafe.pages.dev",
            "INTERNAL_TOKEN": "tok",
        }.get(name) or default
        _, site, _ = debug_track.open_api(debug_track.parse_args(["scenario"]))
        check(
            "スキーム省略の SITE_BASE_URL は https として扱う",
            site,
            "https://kiki-mimi-cafe.pages.dev",
        )
    finally:
        gen.env, gen.require_env, gen.InternalApi = original_env, original_require, original_api


    return finish(failed)


def finish(failed: int) -> int:
    if failed:
        print(f"結果: NG（{failed} 件）")
        return 1
    print("結果: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
