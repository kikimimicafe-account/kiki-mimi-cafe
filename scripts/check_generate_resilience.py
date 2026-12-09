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

2026-12-09: Gemini の無料枠（RPD）を「会話の生成」だけに使うため、日本語チェックを
AI 抜きへ切り替えた。ここでは次の契約を固定する:
  - 既定は `PROOFREAD_MODE=rules`（`autofix_proofread()` が機械で直し、Gemini 0 回）
  - `--no-proofread` は機械修正もしない／`suspect` / `full` は opt-in
  - `PROOFREAD_API_URL` があれば Gemini を呼ばず OpenAI 互換 API へ回す
  - 1 枠の呼び出し上限（`GEMINI_SLOT_MAX_CALLS`）で任意の処理だけを飛ばす
"""

from __future__ import annotations

import argparse
import os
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
    check("chunk floor", low, 36)
    check("chunk ceiling", high, 60)

    # 詰まりすぎ（出力トークンの浪費）の判定: 60 分枠の目安は 144〜240 行
    check("dense ok at ceiling", generate.is_script_too_dense(240, 3600), False)
    check("dense over ceiling", generate.is_script_too_dense(301, 3600), True)
    check("dense 616 lines", generate.is_script_too_dense(616, 3600), True)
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
    check("episode default segments", len(default_kinds), 6)
    check("episode default shorts", default_kinds.count("short"), 2)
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
    check("daily quota stops all slots", len(maintenance), 1)
    check(
        "daily quota sets maintenance_mode",
        (maintenance[0].get("maintenance_mode") if maintenance else None),
        "true",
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

    # 「ほぼ無音の枠」の判定（60 分枠の目安は 144 行、しきい値は 72 行）
    check("thin 28 lines", generate.is_thin_script(28, 3600), True)
    check("thin 60 lines", generate.is_thin_script(60, 3600), True)
    check("thin 72 lines", generate.is_thin_script(72, 3600), False)
    check("thin 117 lines", generate.is_thin_script(117, 3600), False)
    check("thin 600 lines", generate.is_thin_script(600, 3600), False)
    check("thin unknown count", generate.is_thin_script(None, 3600), False)
    check("thin zero duration", generate.is_thin_script(28, 0), False)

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

    # 誤読の自動フィードバック（合成したカナ列と辞書の照合）。
    # `/audio_query` の応答をそのまま渡すので、VOICEVOX は呼ばない。
    misread_query = {
        "accent_phrases": [
            {"moras": [{"text": char} for char in "アソコノカクヲマガルト"]},
        ]
    }
    findings = generate.readings_audit_findings(
        [{"t": 10.0, "speaker_id": "a", "text": "あそこの角を曲がると"}],
        {"あそこの角を曲がると": misread_query},
        {"あそこの角": "アソコノカド"},
    )
    check("readings audit catches pin miss", [item.word for item in findings], ["あそこの角"])
    check(
        "readings audit ignores correct kana",
        generate.readings_audit_findings(
            [{"t": 10.0, "speaker_id": "a", "text": "あそこの角を曲がると"}],
            {
                "あそこの角を曲がると": {
                    "accent_phrases": [
                        {"moras": [{"text": char} for char in "アソコノカドヲマガルト"]},
                    ]
                }
            },
            {"あそこの角": "アソコノカド"},
        ),
        [],
    )
    check("readings audit without queries", generate.readings_audit_findings([], {}, {}), [])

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

    # 枠ごとに開始位置がずれる（24 枠で両方のモデルが使われる＝負担が偏らない）
    starts = set()
    for hour in range(24):
        generate.reset_gemini_pool_cursor(f"2026-12-08T{hour:02d}:00")
        starts.add(generate.gemini_call_chain("gemini-3.5-flash-lite")[0])
    check("slots spread across pool", len(starts), 2)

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

    # キーを複数（カンマ区切り）持つときは、拒否・枠切れで次のキーへ回す。
    # 無料枠はプロジェクト単位なので、別プロジェクトのキーを混ぜたときだけ効く。
    os.environ.pop("GEMINI_MODEL_POOL", None)
    generate.reset_gemini_usage()
    check("split api keys", generate.split_api_keys(" a , b ,, "), ("a", "b"))
    check("split api keys keeps empty", generate.split_api_keys(""), ("",))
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
    check("key rotation uses next key", key_calls, ["bad", "good", "bad"])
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
    low1200, _high1200 = generate.density_target(1200)
    check("template row target from span", f"全体で{low1200}行前後" in template_prompt, True)
    check("template no duplicate cast block", template_prompt.count("【登場人物】"), 0)
    check("template no duplicate contract", template_prompt.count("【出力する JSON の形"), 0)
    check("template no duplicate sfx keys", template_prompt.count("【効果音キー"), 0)
    check("template no duplicate timeline", "【タイムコード（最重要）】" in template_prompt, False)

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

    generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()

    # ---------------------------------------------------------------------
    # 日本語チェックは AI 抜きが既定（2026-12）
    # RPD は「会話の生成」にだけ使う。誤字・表記の乱れは `autofix_lines` で
    # 決定的に直し、AI 校正は opt-in（suspect / full）にした。
    # ---------------------------------------------------------------------
    for name in ("PROOFREAD_MODE", "PROOFREAD_API_URL", "PROOFREAD_API_KEY", "PROOFREAD_MODEL"):
        os.environ.pop(name, None)
    check("proofread mode default", generate.proofread_mode(), "rules")
    check(
        "proofread mode rules alias",
        generate.proofread_mode(argparse.Namespace(proofread_mode="rules")),
        "rules",
    )
    os.environ["PROOFREAD_MODE"] = "suspect"
    check("proofread mode suspect from env", generate.proofread_mode(), "suspect")
    os.environ["PROOFREAD_MODE"] = "full"
    check("proofread mode full", generate.proofread_mode(), "full")
    check(
        "proofread mode cli wins",
        generate.proofread_mode(argparse.Namespace(proofread_mode="off")),
        "off",
    )
    os.environ.pop("PROOFREAD_MODE", None)
    check(
        "no-proofread is off",
        generate.proofread_mode(argparse.Namespace(no_proofread=True)),
        "off",
    )

    # 既定（rules）は Gemini を 1 回も呼ばずに直す
    def never_call_gemini(*_args, **_kwargs):
        raise AssertionError("PROOFREAD_MODE=rules で Gemini を呼んではいけない")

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
    # rules では AI 校正パスへ進まない（= Gemini 0 回）
    _, rules_ai_fixed = generate.proofread_meta(
        rules_meta, "m", "k", argparse.Namespace(no_proofread=False)
    )
    check("rules skips ai proofread", rules_ai_fixed, 0)
    # `--no-proofread` は機械修正もしない／`rules` では全文校正も呼ばない
    off_meta = {
        "lines": [{"t": 1.0, "speaker_id": "a", "text": "そうですね、、そう。"}]
    }
    off_out, off_fixed = generate.autofix_proofread(
        off_meta, argparse.Namespace(no_proofread=True)
    )
    check("no-proofread skips autofix", off_fixed, 0)
    check("no-proofread keeps text", off_out["lines"][0]["text"], "そうですね、、そう。")
    _, full_fixed = generate.proofread_full_pass(
        off_meta, "m", "k", argparse.Namespace(no_proofread=False)
    )
    check("rules skips full proofread", full_fixed, 0)
    generate.call_gemini = original_call_gemini

    # 校正の宛先: 未設定なら Gemini、`PROOFREAD_API_URL` があれば OpenAI 互換
    check("check api default gemini", generate.check_api_settings()["provider"], "gemini")
    os.environ["PROOFREAD_API_URL"] = "https://api.groq.com/openai/v1/chat/completions"
    check(
        "check api without key falls back",
        generate.check_api_settings()["provider"],
        "gemini",
    )
    os.environ["PROOFREAD_API_KEY"] = "gsk-test"
    settings = generate.check_api_settings()
    check("check api openai", settings["provider"], "openai")
    check("check api default model", settings["model"], generate.DEFAULT_CHECK_MODEL)
    os.environ["PROOFREAD_MODEL"] = "llama3.1-8b"
    check("check api model from env", generate.check_api_settings()["model"], "llama3.1-8b")

    # `PROOFREAD_API_URL` があれば Gemini は呼ばない（呼ぶと RPD を使う）
    def gemini_must_not_run(*_args, **_kwargs):
        raise AssertionError("PROOFREAD_API_URL があるのに Gemini を呼んだ")

    def fake_chat_api(prompt, url, api_key, model, retries=2):
        return {"fixes": [{"i": 0, "text": "今日は寒いですね。"}]}

    original_call_chat = generate.call_chat_api
    original_call_gemini_any = generate.call_gemini_any
    generate.call_gemini_any = gemini_must_not_run
    generate.call_chat_api = fake_chat_api
    chat_data, chat_model = generate.call_check_llm("prompt", "m", "k")
    check("call_check_llm uses chat api", chat_data["fixes"][0]["i"], 0)
    check("call_check_llm model", chat_model, "llama3.1-8b")
    generate.call_chat_api = original_call_chat
    generate.call_gemini_any = original_call_gemini_any
    for name in ("PROOFREAD_API_URL", "PROOFREAD_API_KEY", "PROOFREAD_MODEL"):
        os.environ.pop(name, None)

    # OpenAI 互換の応答はコードフェンス・前置きが付いても読む
    check(
        "parse_chat_json plain",
        generate.parse_chat_json('{"lines": [{"i": 0, "text": "あ"}]}'),
        {"lines": [{"i": 0, "text": "あ"}]},
    )
    check(
        "parse_chat_json fenced",
        generate.parse_chat_json('```json\n{"fixes": []}\n```'),
        {"fixes": []},
    )
    for bad in ("", "説明だけ", "[1, 2]"):
        try:
            generate.parse_chat_json(bad)
        except generate.GenerateError as err:
            check(f"parse_chat_json rejects {bad!r}", err.code.startswith("check_"), True)
        else:  # pragma: no cover - 例外が出ないのは異常
            check(f"parse_chat_json rejects {bad!r}", "no error", "error")

    # 1 枠の呼び出し上限（気づかないうちに呼びすぎるのを止める）
    os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
    generate.reset_gemini_usage()
    check("slot cap default", generate.gemini_slot_max_calls(), 10)
    check("slot budget fresh", generate.gemini_slot_budget_left(), 10)
    generate.touch_gemini_model("gemini-3.5-flash-lite")
    check("slot budget after 1 call", generate.gemini_slot_budget_left(), 9)
    check("slot calls used", generate.gemini_calls_used(), 1)
    check("slot not exhausted", generate.gemini_slot_budget_exhausted(), False)
    os.environ["GEMINI_SLOT_MAX_CALLS"] = "1"
    check("slot cap from env", generate.gemini_slot_budget_exhausted(), True)
    os.environ["GEMINI_SLOT_MAX_CALLS"] = "0"
    check("slot cap disabled", generate.gemini_slot_budget_exhausted(), False)
    os.environ.pop("GEMINI_SLOT_MAX_CALLS", None)
    generate.reset_gemini_usage()
    generate.reset_gemini_pool_cursor()

    if failed:
        print(f"結果: NG（{failed} 件）")
        return 1
    print("結果: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
