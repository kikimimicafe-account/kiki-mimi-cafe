#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/pick_topic.py — 枠ごとの「本題」を生成前に決める（pick_topic）。

生成プロンプト（v4 以降）は `{topic_card}` と `{avoid_terms}` を受け取る。
ここでは D1 の `topic_seeds`（可変・運用で差し替え可）ではなく、
**リポジトリ同梱の `scripts/topic_seeds.json`（60 種・タグ付き）** を土台にして、

  1. 時間帯（`times`）と時期（`season`）で候補を絞る
  2. 直近 24 グループの履歴（`history`）と同じ id を除外する
  3. 枠名（slot）から決定的に選ぶ（同じ枠は何度作っても同じ。作り直しで話題が
     変わると「同じ時間帯の別の台本」になり、視聴側の一貫性が崩れる）
  4. グループ数ぶんの `{topic_card}` と、`{avoid_terms}` の文面を作る

を持たせる。台本本文は書かない（生成側だけが読む前処理）。

`history` は `system_configs.topic_history` に置く JSON 配列
（`[{"slot": "...", "id": "...", "text": "...", "domain": "..."}]`）。
`scripts/generate.py` が生成成功後に `append_history()` の結果を書き戻す。

使い方:
  python scripts/pick_topic.py --selftest
  python scripts/pick_topic.py --slot 2026-12-11T12:00 --time-of-day daytime --duration 3600
  python scripts/pick_topic.py --slot 2026-12-11T12:00 --history-file .tmp/topic_history.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SEEDS_PATH = Path(__file__).resolve().parent / "topic_seeds.json"

# 履歴の保持件数（グループ単位）。1 枠 2〜3 グループなので 24 件 ≒ 8〜12 枠ぶん。
HISTORY_LIMIT = 24

# 種に付けるタグの許可値。増やすときは `topic_seeds.json` の `_comment` も直す。
TOPIC_TIMES = ("all", "morning", "daytime", "evening", "night")
TOPIC_SEASONS = ("all", "spring", "summer", "autumn", "winter", "christmas", "newyear")

# 定番ネタ（プロンプト v4 の「定番ネタは 1 枠に 1 つまで」と同じ語）。
# ここは**避ける語**として渡す。種（topic_seeds.json）には入れない。
CLASSIC_TOPIC_TERMS: tuple[str, ...] = (
    "手帳",
    "ノート",
    "メモ",
    "文房具",
    "積読",
    "充電",
    "レシート",
    "靴紐",
)

# 店の基本語彙。**避けさせない**（ここまで縛ると会話が不自然になり、
# 「カフェの話をしないカフェの台本」になって再生成（RPD 増）を招く）。
CAFE_CORE_TERMS: tuple[str, ...] = (
    "コーヒー",
    "珈琲",
    "カフェ",
    "席",
    "注文",
    "メニュー",
    "カップ",
    "店内",
    "店員",
    "マスター",
    "ケーキ",
    "ラテ",
    "紅茶",
    "会計",
    "窓",
    "椅子",
    "テーブル",
    "カウンター",
    "お冷",
    "水",
    "砂糖",
    "ミルク",
)

# 動的語彙（直近の履歴）から渡す上限。増やすと縛りが強くなり、行数不足
# （1200 秒で 100 行前後まで落ちる）や再生成の原因になるので小さく保つ。
RECENT_TOPIC_LIMIT = 4
RECENT_DOMAIN_LIMIT = 6

# domain → 日本語ラベル（`{avoid_terms}` / `{topic_card}` の表示用）
DOMAIN_LABELS: dict[str, str] = {
    "drink": "飲み物",
    "food": "食べ物",
    "seat": "席・居場所",
    "weather": "天気",
    "work": "仕事",
    "study": "勉強・作業",
    "people": "人づきあい",
    "city": "街・歩くこと",
    "body": "体調",
    "shopping": "買い物",
    "home": "家のこと",
    "memory": "昔の記憶",
    "plan": "予定",
    "phone": "スマホ",
    "book": "本・読書",
    "clothing": "服装",
    "transit": "電車・移動",
    "tidying": "片付け",
    "sleep": "眠り",
    "hobby": "趣味",
}

# 1 グループの尺（秒）→ 枠全体のグループ数。プロンプトの
# 「約3000秒以上なら2〜4グループ、約1200秒なら1〜2グループ」に合わせる。
GROUP_SECONDS_MIN = 300.0


def load_seeds(path: Path | str = SEEDS_PATH) -> list[dict]:
    """`topic_seeds.json` を読み、種のリストを返す（形式が崩れていれば ValueError）。"""
    raw = Path(path).read_text(encoding="utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("topic_seeds.json の最上位はオブジェクトにしてください")
    seeds = data.get("seeds")
    if not isinstance(seeds, list) or not seeds:
        raise ValueError("topic_seeds.json の seeds が空です")
    problems: list[str] = []
    seen: set[str] = set()
    for index, seed in enumerate(seeds):
        problems.extend(seed_problems(seed, index, seen))
    if problems:
        raise ValueError("topic_seeds.json が不正です: " + " / ".join(problems[:8]))
    return [dict(seed) for seed in seeds]


def seed_problems(seed: object, index: int, seen: set[str]) -> list[str]:
    """1 件ぶんの検証。`id` の重複は `seen` を見て判定する（追加時に壊れやすい）。"""
    if not isinstance(seed, dict):
        return [f"seeds[{index}] がオブジェクトではありません"]
    problems: list[str] = []
    for field in ("id", "text", "domain"):
        value = seed.get(field)
        if not isinstance(value, str) or not value.strip():
            problems.append(f"seeds[{index}].{field} が空です")
    seed_id = str(seed.get("id") or "").strip()
    if seed_id:
        if seed_id in seen:
            problems.append(f"id が重複しています: {seed_id}")
        seen.add(seed_id)
    domain = str(seed.get("domain") or "").strip()
    if domain and domain not in DOMAIN_LABELS:
        problems.append(f"seeds[{index}].domain が未知です: {domain}")
    for field, allowed in (("times", TOPIC_TIMES), ("season", TOPIC_SEASONS)):
        tags = seed.get(field)
        if not isinstance(tags, list) or not tags:
            problems.append(f"seeds[{index}].{field} が空です")
            continue
        for tag in tags:
            if tag not in allowed:
                problems.append(f"seeds[{index}].{field} に未知のタグ: {tag}")
    text = str(seed.get("text") or "")
    for term in CLASSIC_TOPIC_TERMS:
        if term in text:
            problems.append(f"seeds[{index}].text に定番ネタ（{term}）が入っています")
    return problems



def groups_for_duration(seconds: float) -> int:
    """枠の尺から「本題を渡すグループ数」を決める（プロンプトの構成指示と揃える）。

    1200 秒（20 分）のデバッグ枠は 1〜2 グループ、1800 秒（30 分＝本番）は 2 グループ、3600 秒は 3 グループ。
    本題は「グループ数 + 予備 1 件」を渡すので、ここでは控えめに数える。
    """
    sec = float(seconds or 0.0)
    if sec <= 0:
        return 3
    if sec < 1200:
        return 1
    if sec < 2400:
        return 2
    return 3


def parse_history(raw: object, limit: int = HISTORY_LIMIT) -> list[dict]:
    """`system_configs.topic_history`（JSON 文字列 or 配列）を履歴リストにする。

    壊れた値・古い形式でも生成を止めない（空リストへ倒す）。
    並びは**新しい順**（先頭が直近）。
    """
    data: object = raw
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return []
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            return []
    if isinstance(data, dict):
        data = data.get("entries")
    if not isinstance(data, list):
        return []
    entries: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        seed_id = str(item.get("id") or "").strip()
        text = str(item.get("text") or "").strip()
        if not seed_id and not text:
            continue
        entries.append(
            {
                "slot": str(item.get("slot") or "").strip(),
                "id": seed_id,
                "text": text,
                "domain": str(item.get("domain") or "").strip(),
            }
        )
    return entries[: max(0, int(limit))]


def append_history(
    history: object,
    slot: str,
    picks: list[dict],
    limit: int = HISTORY_LIMIT,
) -> list[dict]:
    """生成に使った本題を履歴へ足す（同じ枠の作り直しでは置き換える）。

    `id` で重複を畳む（同じ話題を 24 グループ以内に二度出さない）。
    新しい順・最大 `limit` 件。
    """
    current = [
        entry for entry in parse_history(history) if entry["slot"] != str(slot or "").strip()
    ]
    added: list[dict] = []
    for pick in picks or []:
        if not isinstance(pick, dict):
            continue
        seed_id = str(pick.get("id") or "").strip()
        text = str(pick.get("text") or "").strip()
        if not seed_id and not text:
            continue
        added.append(
            {
                "slot": str(slot or "").strip(),
                "id": seed_id,
                "text": text,
                "domain": str(pick.get("domain") or "").strip(),
            }
        )
    merged: list[dict] = []
    seen_ids: set[str] = set()
    for entry in added + current:
        seed_id = entry.get("id") or ""
        if seed_id and seed_id in seen_ids:
            continue
        if seed_id:
            seen_ids.add(seed_id)
        merged.append(entry)
        if len(merged) >= max(1, int(limit)):
            break
    return merged


def _rank(slot: str, seed_id: str) -> str:
    """枠と種から決まる並び順（同じ枠は何度作っても同じ話題になる）。"""
    return hashlib.sha1(f"{slot}|{seed_id}".encode("utf-8")).hexdigest()


def _matches_times(seed: dict, time_of_day: str) -> bool:
    tags = [str(tag) for tag in (seed.get("times") or [])]
    return "all" in tags or (bool(time_of_day) and time_of_day in tags)


def _matches_season(seed: dict, season_key: str) -> bool:
    tags = [str(tag) for tag in (seed.get("season") or [])]
    return "all" in tags or (bool(season_key) and season_key in tags)


def pick_for_slot(
    slot: str,
    time_of_day: str = "",
    duration_sec: float = 1800.0,
    season_key: str = "",
    seeds: list[dict] | None = None,
    history: object = None,
    count: int | None = None,
) -> list[dict]:
    """枠に使う本題を選ぶ（`{topic_card}` の元）。

    候補が足りないときは制約を弱める（履歴 → 時期 → 時間帯の順）。
    「候補なし」で生成を止めるより、近い種を渡して自然な台本を優先する。
    """
    source = list(seeds) if seeds else load_seeds()
    recent = parse_history(history)
    recent_ids = {entry["id"] for entry in recent if entry.get("id")}
    want = max(1, int(count or (groups_for_duration(duration_sec) + 1)))
    clock = str(time_of_day or "").strip().lower()
    season = str(season_key or "").strip().lower()

    # 制約の強い順に候補を作り、必要な件数を満たす最初の段を使う。
    passes: list[list[dict]] = [
        [
            seed
            for seed in source
            if _matches_times(seed, clock)
            and _matches_season(seed, season)
            and str(seed.get("id")) not in recent_ids
        ],
        [seed for seed in source if _matches_times(seed, clock) and _matches_season(seed, season)],
        [seed for seed in source if _matches_times(seed, clock)],
        list(source),
    ]
    pool = next((candidates for candidates in passes if len(candidates) >= want), None)
    if pool is None:
        pool = max(passes, key=len)

    ordered = sorted(pool, key=lambda seed: _rank(slot, str(seed.get("id"))))
    picks: list[dict] = []
    used_domains: set[str] = set()
    for seed in ordered:
        domain = str(seed.get("domain") or "")
        if domain in used_domains:
            continue
        picks.append(_pick_entry(seed))
        used_domains.add(domain)
        if len(picks) >= want:
            return picks
    for seed in ordered:
        if any(seed.get("id") == pick.get("id") for pick in picks):
            continue
        picks.append(_pick_entry(seed))
        if len(picks) >= want:
            break
    return picks


def _pick_entry(seed: dict) -> dict:
    domain = str(seed.get("domain") or "")
    return {
        "id": str(seed.get("id") or ""),
        "text": str(seed.get("text") or ""),
        "domain": domain,
        "label": DOMAIN_LABELS.get(domain, domain),
    }


def topic_card(
    picks: list[dict],
    request_topic: str = "",
    groups: int | None = None,
) -> str:
    """`{topic_card}` の文面（グループごとの本題）。"""
    topics = [pick for pick in (picks or []) if isinstance(pick, dict) and pick.get("text")]
    if not topics:
        return (
            "【この枠の本題】\n"
            "- 候補の指定なし。時間帯に合う話題を 1 グループ 1 本選ぶ。"
        )
    total = max(1, int(groups or min(len(topics), 3)))
    expected = min(total, len(topics))
    lines = ["【この枠の本題（グループごとに 1 本）】"]
    for index in range(expected):
        topic = topics[index]
        lines.append(
            f"- グループ{index + 1}: {topic.get('text')}"
            f"（題材: {topic.get('label') or topic.get('domain')}）"
        )
    for spare in topics[expected:]:
        lines.append(
            f"- 予備（グループが増えたとき）: {spare.get('text')}（題材: {spare.get('label')}）"
        )
    if str(request_topic or "").strip():
        lines.append(
            "- この枠にはお題の指定がある。お題をグループ1の本題にし、この候補はグループ2以降へ回す。"
        )
    lines += [
        "- 候補は切り口の指定。台詞をその通りに書く必要はなく、噛み合わなければ"
        "同じ題材の別の話題へ置き換えてよい（不自然に押し込むより流れを優先する）。",
        "- 1 グループ 1 本。1 つの話題は最低 8 往復させ、隣のグループとは題材も関係も変える。",
    ]
    return "\n".join(lines)


def avoid_terms_text(history: object = None, seeds: list[dict] | None = None) -> str:
    """`{avoid_terms}` の文面（定番ネタ＋直近の使い回しだけに絞る）。

    `seeds` は将来の拡張用（domain ラベルを種から引きたいとき）。
    店の基本語彙（`CAFE_CORE_TERMS`）は**避けさせない**。ここまで縛ると
    行数が落ちて再生成（RPD 増）になる。
    """
    del seeds  # 現状は DOMAIN_LABELS で足りる（互換のため引数は残す）
    recent = parse_history(history)
    domains: list[str] = []
    for entry in recent:
        label = DOMAIN_LABELS.get(entry.get("domain") or "", entry.get("domain") or "")
        if label and label not in domains:
            domains.append(label)
        if len(domains) >= RECENT_DOMAIN_LIMIT:
            break
    texts: list[str] = []
    for entry in recent:
        text = entry.get("text") or ""
        if text and text not in texts:
            texts.append(text)
        if len(texts) >= RECENT_TOPIC_LIMIT:
            break
    lines = [
        "【避ける語（定番ネタ・直近の使い回し）】",
        "- "
        + " / ".join(CLASSIC_TOPIC_TERMS)
        + " は題材にしない（どうしても要る場面でも 1 枠 1 行まで、`sceneNote` には入れない）。",
    ]
    if domains:
        lines.append(
            "- 直近で使った題材: " + " / ".join(domains) + "（同じ切り口・同じ結論を繰り返さない）"
        )
    if texts:
        lines.append("- 直近の本題（そのまま繰り返さない）: " + " / ".join(texts))
    lines.append(
        "- コーヒー・カップ・席・注文・メニュー・店内・店員など、店の基本語彙は避けなくてよい"
        "（会話の土台なので普通に使う）。"
    )
    return "\n".join(lines)


# =========================================================
# セルフテスト（CI / ローカル共通・ネットワーク不要）
# =========================================================


def selftest() -> int:
    """タグ・抽選・履歴の回帰テスト。失敗数を返す。"""
    failed = 0

    def check(label: str, actual: object, expected: object) -> None:
        nonlocal failed
        if actual == expected:
            print(f"[OK] {label} = {actual}")
            return
        failed += 1
        print(f"[NG] {label}: actual={actual!r} expected={expected!r}")

    seeds = load_seeds()
    check("seeds count", len(seeds), 60)
    check("seeds unique", len({seed["id"] for seed in seeds}), 60)
    check(
        "classic terms not in seeds",
        [seed["id"] for seed in seeds if any(t in seed["text"] for t in CLASSIC_TOPIC_TERMS)],
        [],
    )
    check("groups 900s", groups_for_duration(900), 1)
    check("groups 1200s", groups_for_duration(1200), 2)
    check("groups 3600s", groups_for_duration(3600), 3)

    # 同じ枠は何度選んでも同じ（作り直しで話題が変わらない）
    first = pick_for_slot("2026-12-11T12:00", "daytime", 3600, "winter", seeds=seeds)
    second = pick_for_slot("2026-12-11T12:00", "daytime", 3600, "winter", seeds=seeds)
    check("deterministic", [pick["id"] for pick in first], [pick["id"] for pick in second])
    check("picks count", len(first), 4)
    check("picks domains unique", len({pick["domain"] for pick in first}), 4)
    # 時間帯・時期のタグを満たす（候補が足りている前提）
    check(
        "picks match daytime/winter",
        [
            pick["id"]
            for pick in first
            if not _matches_times(next(s for s in seeds if s["id"] == pick["id"]), "daytime")
        ],
        [],
    )

    # 履歴に入っている id は選ばない（候補が足りる限り）
    history = [{"slot": f"2026-12-0{index}T12:00", "id": seed["id"], "text": seed["text"], "domain": seed["domain"]} for index, seed in enumerate(seeds[:10], 1)]
    picked = pick_for_slot("2026-12-11T13:00", "daytime", 3600, "winter", seeds=seeds, history=history)
    check("history excluded", [pick["id"] for pick in picked if pick["id"] in {h["id"] for h in history}], [])

    # 履歴は新しい順・24 件まで
    wide = [
        {"slot": f"2026-12-{day:02d}T12:00", "id": f"seed_{day}", "text": f"話題{day}", "domain": "drink"}
        for day in range(1, 31)
    ]
    trimmed = parse_history(wide)
    check("history limit", len(trimmed), HISTORY_LIMIT)
    check("history newest first", trimmed[0]["id"], "seed_1")
    check("history garbage", parse_history("{not json"), [])
    check("history dict form", parse_history({"entries": wide[:2]}), parse_history(wide[:2]))

    # 同じ枠を作り直したら置き換える（重複を増やさない）
    grown = append_history(history, "2026-12-11T13:00", picked)
    check("append adds", len(grown), len(history) + len(picked))
    again = append_history(grown, "2026-12-11T13:00", picked)
    check("append idempotent", len(again), len(grown))
    # 同じ id を別の枠で使っても 1 件に畳む
    duplicated = append_history([{"slot": "2026-12-11T14:00", "id": "drink_temperature", "text": "x", "domain": "drink"}], "2026-12-11T15:00", [{"id": "drink_temperature", "text": "x", "domain": "drink"}])
    check("append dedupe by id", len(duplicated), 1)
    check("append trims to limit", len(append_history(wide, "2026-12-31T12:00", picked)), HISTORY_LIMIT)

    # 文面（テンプレートに差し込む形）
    card = topic_card(first, request_topic="", groups=3)
    check("topic_card groups", all(f"グループ{index}" in card for index in (1, 2, 3)), True)
    check("topic_card spare", "予備" in card, True)
    check("topic_card no request note", "お題の指定がある" in card, False)
    check("topic_card request note", "お題の指定がある" in topic_card(first, "年末の挨拶"), True)
    check("topic_card empty", "候補の指定なし" in topic_card([], ""), True)

    avoid = avoid_terms_text(history)
    check("avoid classic terms", all(term in avoid for term in CLASSIC_TOPIC_TERMS), True)
    check("avoid cafe core allowed", "避けなくてよい" in avoid, True)
    dynamic = avoid.count("直近の本題")
    check("avoid dynamic present", dynamic, 1)
    recent_texts = avoid.split("直近の本題（そのまま繰り返さない）: ")[-1].split("\n")[0].split(" / ")
    check("avoid dynamic bounded", len(recent_texts) <= RECENT_TOPIC_LIMIT, True)
    check("avoid empty history", "直近の本題" in avoid_terms_text([]), False)

    print(f"[INFO] pick_topic selftest: {'OK' if failed == 0 else f'{failed} failed'}")
    return failed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="枠ごとの本題（topic_card / avoid_terms）を作る")
    parser.add_argument("--slot", default="", help="枠（2026-12-11T12:00）")
    parser.add_argument("--time-of-day", default="", help="morning / daytime / evening / night")
    parser.add_argument("--duration", type=float, default=1800.0, help="枠の尺（秒）")
    parser.add_argument("--season", default="", help="spring / summer / autumn / winter")
    parser.add_argument("--request-topic", default="", help="slot_plans のお題（あれば）")
    parser.add_argument("--history-file", default="", help="topic_history の JSON（既定は空）")
    parser.add_argument("--json", action="store_true", help="選んだ本題を JSON で出す")
    parser.add_argument("--selftest", action="store_true", help="ネットワークなしの回帰テスト")
    args = parser.parse_args(argv)

    if args.selftest:
        return 1 if selftest() else 0

    history_raw = ""
    if args.history_file:
        history_raw = Path(args.history_file).read_text(encoding="utf-8")
    picks = pick_for_slot(
        args.slot or "unknown",
        args.time_of_day,
        args.duration,
        args.season,
        history=history_raw,
    )
    if args.json:
        print(json.dumps(picks, ensure_ascii=False, indent=2))
        return 0
    print(topic_card(picks, args.request_topic, groups_for_duration(args.duration)))
    print()
    print(avoid_terms_text(history_raw))
    return 0


if __name__ == "__main__":
    sys.exit(main())

