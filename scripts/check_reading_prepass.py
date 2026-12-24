#!/usr/bin/env python3
"""読みの先読み（Gemini・`READING_PREPASS`）のセルフテスト。

Gemini / D1 / SudachiPy は呼ばない（`call_gemini_any` と内部 API を差し替える）。
固定する契約:
  - 既定は off（`READING_PREPASS` 未設定・不明な値でも何も呼ばない）
  - `record` のときだけ、未固定の語を 1 回だけ聞き、1 枠 1 行を D1 へ送る
  - 送るのは「消費（calls / tokens）」と「効き具合（accepted / applied など）」の両方
  - クォータ不足・予算切れ・Ollama・候補なしは飛ばして記録だけ残す（例外にしない）
  - 応答の語ごとの判定（accepted / context_dependent / low_confidence /
    reference_mismatch / invalid / missing）が正しく分かれる
  - 候補に無い語は words に入れず件数だけ数える

    python scripts/check_reading_prepass.py
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402

FAILED = 0


def check(label: str, actual, expected) -> None:
    global FAILED
    if actual != expected:
        FAILED += 1
        print(f"[NG] {label}: actual={actual!r} expected={expected!r}")
    else:
        print(f"[OK] {label}: {actual!r}")


class FakeApi:
    """`InternalApi` の代役。POST された中身を覚えるだけ。"""

    def __init__(self, fail: bool = False) -> None:
        self.sent: list[tuple[str, dict]] = []
        self.fail = fail

    def post(self, endpoint: str, payload: dict, timeout: float = 60.0) -> dict:
        if self.fail:
            raise generate.GenerateError("api_timeout", "test")
        self.sent.append((endpoint, payload))
        return {"ok": True}


def main() -> int:
    for key in ("LLM_BACKEND", "OLLAMA_MODEL", "OLLAMA_URL", "READING_PREPASS"):
        os.environ.pop(key, None)

    readings = {"行く": "イク", "行方": "ユクエ"}
    lines = [
        {"text": "行ってきます。"},
        {"text": "明日も行ってきます。"},
        {"text": "行ってきます、行ってきます。"},
    ]

    # --- 1. モード（既定 off・不明は off・apply は record で続行） ---
    generate._READING_PREPASS_WARNED = False
    check("既定は off", generate.reading_prepass_mode(), "off")
    os.environ["READING_PREPASS"] = "record"
    check("record は record", generate.reading_prepass_mode(), "record")
    os.environ["READING_PREPASS"] = "log"
    check("log は record", generate.reading_prepass_mode(), "record")
    os.environ["READING_PREPASS"] = "off"
    check("off は off", generate.reading_prepass_mode(), "off")
    os.environ["READING_PREPASS"] = "auto"
    check("不明な値は off", generate.reading_prepass_mode(), "off")
    generate._READING_PREPASS_WARNED = False
    os.environ["READING_PREPASS"] = "apply"
    check("apply は record で続行", generate.reading_prepass_mode(), "record")
    os.environ.pop("READING_PREPASS", None)
    check("上限は 40 語", generate.reading_prepass_max_words(), 40)
    check("最低出現数は 1", generate.reading_prepass_min_count(), 1)

    # --- 2. 候補（未固定の語だけ・文脈依存は除く・多い順） ---
    candidates = generate.reading_prepass_candidates(lines, readings)
    check("候補は行ってきますだけ", [item["word"] for item in candidates], ["行ってきます"])
    check("候補の出現回数", candidates[0]["count"], 4)
    check("候補の初出行", candidates[0]["line"], 1)
    check("文脈依存（明日）は除く", any(item["word"] == "明日" for item in candidates), False)
    check(
        "上限を 1 語にすると 1 語",
        len(generate.reading_prepass_candidates(lines, readings, max_words=1)),
        1,
    )
    check(
        "最低出現数 5 なら空",
        generate.reading_prepass_candidates(lines, readings, min_count=5),
        [],
    )
    check("辞書に無い漢字は候補にしない", generate.reading_prepass_candidates(lines, {}), [])
    prompt = generate.reading_prepass_prompt(candidates)
    check("プロンプトに語を並べる", "- 行ってきます" in prompt, True)
    check("プロンプトに台詞は入れない", "明日も" in prompt, False)
    check("プロンプトは JSON を指定する", '"readings"' in prompt, True)

    # --- 3. 応答の突き合わせ（判定と件数） ---
    words = [
        {"word": "焙煎", "count": 3, "line": 2},
        {"word": "行ってきます", "count": 2, "line": 4},
        {"word": "銀杏", "count": 1, "line": 6},
        {"word": "電波", "count": 1, "line": 8},
        {"word": "取消", "count": 1, "line": 9},
        {"word": "無回答", "count": 1, "line": 10},
    ]
    response = {
        "readings": [
            {"word": "焙煎", "reading": "バイセン", "confidence": 0.95},
            {"word": "行ってきます", "reading": "いってきます", "confidence": 0.9},
            {"word": "銀杏", "reading": "イチョウ", "context_dependent": True, "confidence": 0.8},
            {"word": "電波", "reading": "デンパ", "confidence": 0.3},
            {"word": "取消", "reading": "torikeshi", "confidence": 0.9},
            {"word": "候補外", "reading": "コウホガイ", "confidence": 0.9},
        ]
    }
    summary = generate.summarize_reading_prepass(
        words, response, reference_readings={"焙煎": "バイセン"}
    )
    decisions = {item["word"]: item["decision"] for item in summary["words"]}
    check("参照辞書と一致は accepted", decisions["焙煎"], "accepted")
    check("ひらがなはカタカナへ寄せて accepted", decisions["行ってきます"], "accepted")
    check("読みの表記", summary["words"][1]["reading"], "イッテキマス")
    check("文脈依存は context_dependent", decisions["銀杏"], "context_dependent")
    check("確信度が低いと low_confidence", decisions["電波"], "low_confidence")
    check("カナでない読みは invalid", decisions["取消"], "invalid")
    check("応答に無い語は missing", decisions["無回答"], "missing")
    check("候補に無い語は words に入れない", "候補外" in decisions, False)
    check("応答の件数は候補に在る語だけ", summary["returned"], 5)
    check("accepted の件数", summary["accepted"], 2)
    check("context_dependent の件数", summary["contextDependent"], 1)
    check("rejected は low_confidence + invalid", summary["rejected"], 2)
    check("候補の件数", summary["candidates"], 6)
    check("出現数の合計", summary["occurrences"], 9)
    check("送った件数", summary["sent"], 6)

    mismatch = generate.summarize_reading_prepass(
        [{"word": "焙煎", "count": 1, "line": 1}],
        {"readings": [{"word": "焙煎", "reading": "ハイセン", "confidence": 0.95}]},
        reference_readings={"焙煎": "バイセン"},
    )
    check(
        "参照辞書と食い違うと reference_mismatch",
        mismatch["words"][0]["decision"],
        "reference_mismatch",
    )
    check("食い違いは rejected", mismatch["rejected"], 1)
    # 構造が壊れた応答でも落ちない（全語 missing）
    broken = generate.summarize_reading_prepass(
        [{"word": "焙煎", "count": 1, "line": 1}], ["not", "a", "dict"]
    )
    check("壊れた応答は missing", broken["words"][0]["decision"], "missing")
    check("壊れた応答は失敗にしない（accepted=0）", broken["accepted"], 0)

    # --- 3.5 応答の取り出し（解析済み dict と生の API 応答の両方を受ける） ---
    answer = {"readings": [{"word": "焙煎", "reading": "バイセン", "confidence": 1.0}]}
    check(
        "解析済み dict はそのまま読む",
        generate.reading_prepass_response(answer)["readings"][0]["reading"],
        "バイセン",
    )
    envelope = {
        "candidates": [
            {"content": {"parts": [{"text": json.dumps(answer, ensure_ascii=False)}]}}
        ]
    }
    check(
        "生の API 応答（candidates）も読む",
        generate.reading_prepass_response(envelope)["readings"][0]["reading"],
        "バイセン",
    )
    try:
        generate.reading_prepass_response({"words": []})
        check("readings が無い応答は失敗", "no error", "gemini_invalid_json")
    except generate.GenerateError as err:
        check("readings が無い応答は失敗", err.code, "gemini_invalid_json")
    try:
        generate.reading_prepass_response(["a", "b"])
        check("dict でない応答は失敗", "no error", "gemini_invalid_json")
    except generate.GenerateError as err:
        check("dict でない応答は失敗", err.code, "gemini_invalid_json")

    # --- 4. 消費の差分（先読みで使った呼び出し・トークン） ---
    before = {"a": {"calls": 3, "prompt": 100, "output": 20}}
    after = {
        "a": {"calls": 3, "prompt": 100, "output": 20},
        "b": {"calls": 1, "prompt": 320, "output": 48},
    }
    delta = generate.reading_prepass_usage_delta(before, after)
    check("消費した呼び出し", delta["calls"], 1)
    check("消費した入力トークン", delta["promptTokens"], 320)
    check("消費した出力トークン", delta["outputTokens"], 48)
    check("使ったモデル", delta["model"], "b")
    check(
        "差が無ければモデルは空",
        generate.reading_prepass_usage_delta(before, before)["model"],
        "",
    )

    # --- 5. run_reading_prepass（off は何もしない） ---
    generate.reset_gemini_usage()
    api = FakeApi()
    off = generate.run_reading_prepass(
        slot="2026-12-15T08:00", lines=lines, readings=readings, api=api
    )
    check("off は skipped", off["skipped"], True)
    check("off は D1 へ送らない", api.sent, [])

    # --- 6. record（1 回だけ聞いて 1 行送る） ---
    os.environ["READING_PREPASS"] = "record"
    calls: list[str] = []

    def fake_call_gemini_any(prompt: str, model: str, api_key: str, retries: int = 3):
        calls.append(prompt)
        usage = generate.model_usage("gemini-x")
        usage["calls"] = usage.get("calls", 0) + 1
        usage["prompt"] = usage.get("prompt", 0) + 320
        usage["output"] = usage.get("output", 0) + 48
        answer = {
            "readings": [
                {"word": "行ってきます", "reading": "イッテキマス", "confidence": 0.9}
            ]
        }
        # `call_gemini_any()` は**解析済みの JSON（dict）**を返す（生の API 応答ではない）。
        # 2026-12-24 の実測では、生応答の形を前提にしていたせいで毎回 gemini_invalid_json
        # になっていた（`reading_prepass_response()` で両方の形を受ける）。
        return answer, "gemini-x"

    originals = {
        "call_gemini_any": generate.call_gemini_any,
        "llm_api_key": generate.llm_api_key,
        "llm_backend_is_ollama": generate.llm_backend_is_ollama,
        "gemini_quota_tight": generate.gemini_quota_tight,
        "gemini_slot_budget_left": generate.gemini_slot_budget_left,
        "reading_prepass_reference": generate.reading_prepass_reference,
        "internal_api": generate.internal_api,
        "env": generate.env,
    }
    generate.call_gemini_any = fake_call_gemini_any  # type: ignore[assignment]
    generate.llm_api_key = lambda explicit=None: "test-key"  # type: ignore[assignment]
    generate.llm_backend_is_ollama = lambda: False  # type: ignore[assignment]
    generate.gemini_quota_tight = lambda: False  # type: ignore[assignment]
    generate.gemini_slot_budget_left = lambda: 10  # type: ignore[assignment]
    generate.reading_prepass_reference = lambda words: (  # type: ignore[assignment]
        {"行ってきます": "イッテキマス"},
        "sudachi",
    )
    generate.internal_api = lambda: api  # type: ignore[assignment]
    generate.env = (  # type: ignore[assignment]
        lambda name, default="": ""
        if name in ("SITE_BASE_URL", "INTERNAL_TOKEN")
        else {"GEMINI_MODEL": "gemini-x"}.get(name, os.environ.get(name, default))
    )
    try:
        generate.reset_gemini_usage()
        api = FakeApi()
        record = generate.run_reading_prepass(
            slot="2026-12-15T08:00", lines=lines, readings=readings
        )
        check("record は 1 回だけ聞く", len(calls), 1)
        check("record は mode=record", record["mode"], "record")
        check("record は候補 1 語", record["candidates"], 1)
        check("record は送った件数", record["sent"], 1)
        check("record は応答の件数", record["returned"], 1)
        check("record は accepted=1", record["accepted"], 1)
        check("record は当てないので applied=0", record["applied"], 0)
        check("record は台詞を変えない（linesChanged=0）", record["linesChanged"], 0)
        check("record は呼び出しを数える", record["calls"], 1)
        check("record は入力トークンを数える", record["promptTokens"], 320)
        check("record は出力トークンを数える", record["outputTokens"], 48)
        check("record は使ったモデルを残す", record["model"], "gemini-x")
        check("record は参照辞書の名前を残す", record["reference"], "sudachi")
        check("record は skip しない", record["skipReason"], None)
        check("record は D1 へ 1 行送る", len(api.sent), 1)
        check("record の送り先は reading-prep", api.sent[0][0], "reading-prep")
        sent = api.sent[0][1]
        check("送る枠", sent["slot"], "2026-12-15T08:00")
        check("送る語の判定", sent["words"][0]["decision"], "accepted")
        check("送る参照の読み", sent["words"][0]["reference"], "イッテキマス")
        check("送る保存フラグは saved=True", record["saved"], True)

        # クォータ不足で飛ばす（呼ばない・記録は残す）
        generate.reset_gemini_usage()
        api = FakeApi()
        calls.clear()
        generate.gemini_quota_tight = lambda: True  # type: ignore[assignment]
        skipped = generate.run_reading_prepass(
            slot="2026-12-15T08:30", lines=lines, readings=readings
        )
        check("quota_tight は聞かない", len(calls), 0)
        check("quota_tight の理由", skipped["skipReason"], "quota_tight")
        check("quota_tight も記録は残す", len(api.sent), 1)
        check("quota_tight は候補を数える", skipped["candidates"], 1)
        generate.gemini_quota_tight = lambda: False  # type: ignore[assignment]

        # 予算切れで飛ばす
        generate.reset_gemini_usage()
        api = FakeApi()
        generate.gemini_slot_budget_left = lambda: 0  # type: ignore[assignment]
        kept = generate.run_reading_prepass(
            slot="2026-12-15T09:00", lines=lines, readings=readings
        )
        check("予算切れは聞かない", len(calls), 0)
        check("予算切れの理由", kept["skipReason"], "slot_budget")
        generate.gemini_slot_budget_left = lambda: 10  # type: ignore[assignment]

        # 候補が無い枠（呼ばない）
        generate.reset_gemini_usage()
        api = FakeApi()
        empty = generate.run_reading_prepass(
            slot="2026-12-15T09:30", lines=[{"text": "こんにちは。"}], readings=readings
        )
        check("候補なしの理由", empty["skipReason"], "no_candidates")
        check("候補なしは聞かない", len(calls), 0)
        check("候補なしも記録は残す", len(api.sent), 1)

        # Ollama のときは聞かない
        generate.reset_gemini_usage()
        api = FakeApi()
        generate.llm_backend_is_ollama = lambda: True  # type: ignore[assignment]
        ollama = generate.run_reading_prepass(
            slot="2026-12-15T10:00", lines=lines, readings=readings
        )
        check("Ollama の理由", ollama["skipReason"], "ollama")
        check("Ollama は聞かない", len(calls), 0)
        generate.llm_backend_is_ollama = lambda: False  # type: ignore[assignment]

        # Gemini の失敗（先読みで枠を落とさない・消費は数える）
        generate.reset_gemini_usage()
        api = FakeApi()

        def failing(prompt: str, model: str, api_key: str, retries: int = 3):
            usage = generate.model_usage("gemini-x")
            usage["calls"] = usage.get("calls", 0) + 1
            raise generate.GenerateError("gemini_503", "test")

        generate.call_gemini_any = failing  # type: ignore[assignment]
        failed = generate.run_reading_prepass(
            slot="2026-12-15T10:30", lines=lines, readings=readings
        )
        check("失敗しても例外にしない", failed["skipReason"], "failed")
        check("失敗も消費に数える", failed["calls"], 1)
        check("失敗した枠も記録は残す", len(api.sent), 1)
        check("失敗は accepted=0", failed["accepted"], 0)

        # D1 への記録が失敗しても例外にしない
        generate.call_gemini_any = fake_call_gemini_any  # type: ignore[assignment]
        generate.reset_gemini_usage()
        generate.internal_api = lambda: FakeApi(fail=True)  # type: ignore[assignment]
        unsaved = generate.run_reading_prepass(
            slot="2026-12-15T11:00", lines=lines, readings=readings
        )
        check("記録の失敗は saved=False", unsaved["saved"], False)
        check("記録の失敗でも値を返す", unsaved["accepted"], 1)
    finally:
        for name, value in originals.items():
            setattr(generate, name, value)
        os.environ.pop("READING_PREPASS", None)
        generate.reset_gemini_usage()

    if FAILED:
        print(f"\n{FAILED} 件の NG")
        return 1
    print("\nreading prepass checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
