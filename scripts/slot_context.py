#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/slot_context.py — 枠の日付・時刻から `{calendar_context}` / `{daylight_hint}` を作る。

台本の「季節の誤認」は、モデルが今日がいつかを知らないまま書くことで起きる。
2026-12-11 の枠で「クリスマスは終わった」「飾りも片付けた」と書かれる、
11〜13 時の枠で「日が傾いてきた」と書かれる、といった食い違いを、生成前の
事実（日付・日の出・日の入り）として渡して防ぐ。

方針:
  - 行事は前・最中・後を区別して渡す。過ぎた行事を「これから」と書かせない。
  - 日中（11〜13 時台）は「日が傾く・暗くなる」を明示的に禁止する。
    日の出・日の入りの時刻も一緒に渡し、数字で裏付ける。
  - 日の出・日の入りは NOAA の簡易式（誤差 1〜2 分）。緯度経度は既定で東京
    （`CAFE_LAT` / `CAFE_LON` で変更できる。店の場所に合わせる）。

使い方:
  python scripts/slot_context.py --selftest
  python scripts/slot_context.py --slot 2026-12-11T12:00
"""

from __future__ import annotations

import argparse
import datetime as dt
import math
import os
import sys
from dataclasses import dataclass

# 店の位置（既定は東京・新宿付近）。`CAFE_LAT` / `CAFE_LON` で差し替えられる。
CAFE_LAT = float(os.environ.get("CAFE_LAT", "35.6812"))
CAFE_LON = float(os.environ.get("CAFE_LON", "139.7671"))
# 日本標準時（UTC+9）。夏時間は無い。
TZ_OFFSET_HOURS = 9.0

# 日中の「まだ日は高い」帯（この時間帯に夕方の表現を書かせない）
HIGH_SUN_START_MIN = 11 * 60
HIGH_SUN_END_MIN = 13 * 60 + 30

# 夕方の表現（日中の帯で出たら矛盾）
DUSK_TERMS: tuple[str, ...] = (
    "日が傾",
    "日が落ち",
    "日が沈",
    "夕暮れ",
    "薄暗",
    "暗くな",
    "暮れかけ",
    "夕方",
)


@dataclass(frozen=True)
class CalendarEvent:
    """暦の行事。`before` は「もうすぐ」、`during` は「最中」、`after` は「終わった」。"""

    key: str
    label: str
    start: tuple[int, int]
    end: tuple[int, int]
    before_days: int
    after_days: int
    before: str
    during: str
    after: str


# 行事の一覧（日本）。曜日で決まるもの（成人の日・母の日・父の日）は
# `_extra_events()` が年ごとに足す。
EVENTS: tuple[CalendarEvent, ...] = (
    CalendarEvent(
        "newyear", "正月（三が日）", (1, 1), (1, 3), 5, 7,
        "年が明けて間もない頃。初詣・新年の挨拶はこれからの話として扱う",
        "三が日の最中。初詣・新年の挨拶が話題になってよい",
        "三が日は終わった。初詣を「これから」と書かない",
    ),
    CalendarEvent(
        "valentine", "バレンタインデー", (2, 1), (2, 14), 10, 3,
        "バレンタイン前。店頭の陳列はこれから増える",
        "バレンタイン当日。渡す・渡さないの話は自然",
        "バレンタインは終わった。もう一度「これから」と書かない",
    ),
    CalendarEvent(
        "hinamatsuri", "ひな祭り", (2, 20), (3, 3), 10, 3,
        "ひな祭り前。飾りはこれから出す",
        "ひな祭りの最中",
        "ひな祭りは終わった。飾りを片付ける話はここから",
    ),
    CalendarEvent(
        "hanami", "花見の時期", (3, 20), (4, 10), 14, 5,
        "花見の時期が近づいている。桜はこれから（まだ咲いていない前提で書く）",
        "花見の時期の最中。桜が話題になってよい",
        "花見の時期は終わった。散った桜として扱う（「これから咲く」と書かない）",
    ),
    CalendarEvent(
        "gw", "ゴールデンウィーク", (4, 29), (5, 5), 14, 5,
        "連休前。予定を立てる話はこれから",
        "連休の最中",
        "連休は終わった。休みの予定を「これから」と書かない",
    ),
    CalendarEvent(
        "rainy_season", "梅雨", (6, 5), (7, 20), 10, 5,
        "梅雨入り前。雨の日はこれから増える",
        "梅雨の最中。雨具・湿気の話は自然",
        "梅雨は明けた。雨が続く前提で書かない",
    ),
    CalendarEvent(
        "tanabata", "七夕", (7, 1), (7, 7), 7, 3,
        "七夕前。短冊の話はこれから",
        "七夕の時期",
        "七夕は終わった",
    ),
    CalendarEvent(
        "obon", "お盆", (8, 13), (8, 16), 10, 5,
        "お盆前。帰省の段取りはこれから",
        "お盆の最中。帰省・墓参りの話は自然",
        "お盆は終わった。帰省を「これから」と書かない",
    ),
    CalendarEvent(
        "halloween", "ハロウィン", (10, 1), (10, 31), 14, 3,
        "ハロウィン前。飾りはこれから増える",
        "ハロウィンの時期",
        "ハロウィンは終わった。飾りを片付ける話になる",
    ),
    CalendarEvent(
        "shichigosan", "七五三", (11, 1), (11, 15), 10, 5,
        "七五三の時期が近づいている",
        "七五三の時期",
        "七五三は終わった",
    ),
    CalendarEvent(
        "thanksgiving", "勤労感謝の日", (11, 23), (11, 23), 7, 7,
        "祝日が近い（連休の予定はこれから）",
        "祝日当日",
        "祝日は過ぎた。連休を「これから」と書かない",
    ),
    CalendarEvent(
        "christmas", "クリスマス", (12, 1), (12, 25), 25, 3,
        "クリスマス前（街の飾り付けは出ている。当日はまだ先で、"
        "終わった・片付けたとは書かない）",
        "街の飾り付けは出ている。当日はまだ先で、終わった・片付けたとは書かない",
        "飾りを片付ける・ツリーをしまう話になる",
    ),
    CalendarEvent(
        "year_end", "年の瀬（大掃除・年末の買い物）", (12, 26), (12, 31), 14, 2,
        "年の瀬はこれから（大掃除・年末の買い物・帰省の段取りはまだ済んでいない）",
        "大掃除・買い出し・帰省の支度が話題になってよい",
        "年の瀬は終わった（年が明けた）",
    ),
)


def parse_slot(slot: str) -> dt.datetime | None:
    """`2026-12-11T12:00` 形式の枠を naive datetime（JST）にする。読めなければ None。"""
    text = str(slot or "").strip().replace("Z", "")
    if not text:
        return None
    for template in ("%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(text, template)
        except ValueError:
            continue
    return None


def _nth_weekday(year: int, month: int, weekday: int, nth: int) -> dt.date:
    """その月の第 n 曜日（weekday は月曜=0）。"""
    day = dt.date(year, month, 1)
    shift = (weekday - day.weekday()) % 7
    return day + dt.timedelta(days=shift + 7 * (nth - 1))


def _extra_events(year: int) -> list[CalendarEvent]:
    """曜日で決まる行事（成人の日・母の日・父の日）。"""

    def make(
        key: str,
        label: str,
        day: dt.date,
        before: str,
        during: str,
        after: str,
    ) -> CalendarEvent:
        spot = (day.month, day.day)
        return CalendarEvent(key, label, spot, spot, 7, 3, before, during, after)

    adults = _nth_weekday(year, 1, 0, 2)
    mothers = _nth_weekday(year, 5, 6, 2)
    fathers = _nth_weekday(year, 6, 6, 3)
    return [
        make(
            "adults_day",
            "成人の日",
            adults,
            "成人の日の連休が近い（式の予定はこれから）",
            "成人の日の連休の最中",
            "成人の日は過ぎた",
        ),
        make(
            "mothers_day",
            "母の日",
            mothers,
            "母の日が近い（贈り物はこれから）",
            "母の日当日",
            "母の日は過ぎた",
        ),
        make(
            "fathers_day",
            "父の日",
            fathers,
            "父の日が近い（贈り物はこれから）",
            "父の日当日",
            "父の日は過ぎた",
        ),
    ]


def _event_dates(event: CalendarEvent, year: int) -> tuple[dt.date, dt.date]:
    """行事の開始・終了日（年は `today` の年で決める）。"""
    return dt.date(year, *event.start), dt.date(year, *event.end)


def events_for(year: int) -> list[CalendarEvent]:
    """その年に使う行事（固定日＋曜日で決まるもの）。"""
    return list(EVENTS) + _extra_events(year)


def _event_line(event: CalendarEvent, today: dt.date) -> str | None:
    """今日から見た行事の状態を 1 行にする（遠すぎるときは None）。"""
    start, end = _event_dates(event, today.year)
    if today < start:
        days = (start - today).days
        if days > event.before_days:
            return None
        return f"{event.label}まであと{days}日（{event.before}）"
    if today <= end:
        return f"{event.label}の最中（{event.during}）"
    days = (today - end).days
    if days > event.after_days:
        return None
    return f"{event.label}は{days}日前に終わった（{event.after}）"


WEEKDAY_LABELS = ("月", "火", "水", "木", "金", "土", "日")


def calendar_context(day: dt.date) -> str:
    """`{calendar_context}` の文面（今日の日付と、行事の「前・最中・後」）。"""
    upcoming: list[str] = []
    ongoing: list[str] = []
    finished: list[str] = []
    for event in events_for(day.year):
        line = _event_line(event, day)
        if not line:
            continue
        if "まであと" in line:
            upcoming.append(line)
        elif "の最中" in line:
            ongoing.append(line)
        else:
            finished.append(line)

    label = f"{day.year}-{day.month:02d}-{day.day:02d}（{WEEKDAY_LABELS[day.weekday()]}）"
    lines = [f"【日付の前提（今日: {label}）】"]
    for heading, items in (("もうすぐ", upcoming), ("今が最中", ongoing), ("過ぎた", finished)):
        if items:
            lines.append(f"- {heading}: " + " / ".join(items))
        else:
            lines.append(f"- {heading}: なし")
    lines += [
        "- 「もうすぐ」の行事は、飾り付け・準備・予定の段階までにする。"
        "当日を過ぎたように書かない。",
        "- 「過ぎた」行事を「これから」「今年はまだ」と書かない。"
        "片付け・名残の話にする。",
        "- ここに無い行事・年中行事は話題にしない（分からないものは書かない）。",
        "- 台詞と `sceneNote` に年月日・西暦・曜日は書かない（「今年の冬は」程度まで）。",
    ]
    return "\n".join(lines)


def sun_times(
    day: dt.date,
    lat: float = CAFE_LAT,
    lon: float = CAFE_LON,
    tz: float = TZ_OFFSET_HOURS,
) -> tuple[float | None, float | None]:
    """日の出・日の入り（その日の 0 時からの分・JST）。極夜・白夜は None。

    NOAA の簡易式。東京では実測と 1〜2 分の差に収まる（分単位の目安に使う）。
    """
    doy = day.timetuple().tm_yday
    gamma = 2.0 * math.pi / 365.0 * (doy - 1)
    eqtime = 229.18 * (
        0.000075
        + 0.001868 * math.cos(gamma)
        - 0.032077 * math.sin(gamma)
        - 0.014615 * math.cos(2 * gamma)
        - 0.040849 * math.sin(2 * gamma)
    )
    decl = (
        0.006918
        - 0.399912 * math.cos(gamma)
        + 0.070257 * math.sin(gamma)
        - 0.006758 * math.cos(2 * gamma)
        + 0.000907 * math.sin(2 * gamma)
        - 0.002697 * math.cos(3 * gamma)
        + 0.00148 * math.sin(3 * gamma)
    )
    lat_r = math.radians(lat)
    cos_ha = math.cos(math.radians(90.833)) / (math.cos(lat_r) * math.cos(decl)) - math.tan(
        lat_r
    ) * math.tan(decl)
    if cos_ha >= 1.0 or cos_ha <= -1.0:
        return None, None
    hour_angle = math.degrees(math.acos(cos_ha))
    noon = 720.0 - 4.0 * lon - eqtime + tz * 60.0
    return noon - 4.0 * hour_angle, noon + 4.0 * hour_angle


def _clock(minutes: float | None) -> str:
    if minutes is None:
        return "—"
    total = int(round(minutes))
    return f"{total // 60:02d}:{total % 60:02d}"


# 明るさの帯（開始分・終了分・呼び名・書いてよいこと・書かないこと）
def _phase(minutes: float, sunrise: float, sunset: float) -> tuple[str, str, str]:
    """時刻（0 時からの分）から、明るさの帯と「書いてよい／書かない」を返す。"""
    if minutes < sunrise - 60:
        return (
            "夜明け前",
            "窓の外はまだ暗い。街灯・看板の灯り・静かな店内の灯りが主",
            "朝日が差し込む・明るくなってきた（この枠ではまだ暗い）",
        )
    if minutes < sunrise + 90:
        return (
            "朝（日の出の前後）",
            "低い朝日、伸びる影、開店したての静けさ",
            "夕方の表現・日が傾く・暗くなってきた",
        )
    if minutes < HIGH_SUN_START_MIN:
        return (
            "午前",
            "高くなった日差し、外を行き交う人の気配",
            "夕方の表現・日が沈む",
        )
    if minutes <= HIGH_SUN_END_MIN:
        return (
            "昼（日が高い）",
            "日はまだ高い。窓の外は明るく、影は短い",
            "日が傾く・日が落ちる・日が沈む・夕暮れ・夕方・薄暗い・"
            "暗くなってきた・暮れかけてきた（この時間帯の実感と合わない）",
        )
    if minutes < sunset - 90:
        return (
            "午後（斜光）",
            "斜めの光、少し長くなった影",
            "もう暗い・夜の帳（まだ明るい）",
        )
    if minutes <= sunset + 30:
        return (
            "夕暮れ",
            "日が傾き、空の色が変わる。店内の灯りが目立ち始める",
            "日はまだ高い・真昼の明るさ",
        )
    return (
        "夜",
        "窓の外は暗い。店内の灯りと、外の街灯・看板の灯り",
        "朝日・日差し・明るい窓の外",
    )


def daylight_hint(
    day: dt.date,
    hour: int,
    minute: int = 0,
    span_minutes: float = 60.0,
) -> str:
    """`{daylight_hint}` の文面（日の出・日の入りと、この枠で書いてよい明るさ）。"""
    start = float(hour) * 60.0 + float(minute)
    sunrise, sunset = sun_times(day)
    if sunrise is None or sunset is None:
        return (
            "【窓の外の明るさ】\n"
            "- この日は日の出・日の入りが特定できない（高緯度）。"
            "時刻から自然な明るさを選び、急な明暗の変化は書かない。"
        )
    name, allowed, banned = _phase(start, sunrise, sunset)
    lines = [
        f"【窓の外の明るさ（{_clock(start)} 開始・JST）】",
        f"- 日の出 {_clock(sunrise)} / 日の入り {_clock(sunset)}。",
        f"- この枠は「{name}」帯。{allowed}。",
        f"- 書かないこと: {banned}。",
    ]
    span = max(0.0, float(span_minutes or 0.0))
    if start < sunset <= start + span:
        lines.append(
            f"- この枠の後半（{_clock(sunset)} ごろ）に日が沈む。"
            "明るさの変化は枠で 1 回だけ、後半に置く。"
        )
    elif start < sunrise <= start + span:
        lines.append(
            f"- この枠の途中（{_clock(sunrise)} ごろ）に日が昇る。"
            "明るさの変化は枠で 1 回だけ、その前後に置く。"
        )
    lines.append("- 時刻・日の出・日の入りの数字は台詞に出さない（実感として書く）。")
    return "\n".join(lines)


# =========================================================
# セルフテスト（ネットワーク不要）
# =========================================================


def selftest() -> int:
    """日付・明るさの回帰テスト。失敗数を返す。"""
    failed = 0

    def check(label: str, actual: object, expected: object) -> None:
        nonlocal failed
        if actual == expected:
            print(f"[OK] {label} = {actual}")
            return
        failed += 1
        print(f"[NG] {label}: actual={actual!r} expected={expected!r}")

    winter = dt.date(2026, 12, 11)
    summer = dt.date(2026, 6, 21)
    w_rise, w_set = sun_times(winter)
    s_rise, s_set = sun_times(summer)
    check("winter sunrise in 6:30-6:55", 390 <= (w_rise or 0) <= 415, True)
    check("winter sunset in 16:20-16:40", 980 <= (w_set or 0) <= 1000, True)
    check("summer sunrise before 4:45", (s_rise or 999) < 285, True)
    check("summer sunset after 18:50", (s_set or 0) > 1130, True)

    noon = daylight_hint(winter, 12)
    check("noon is high sun", "昼（日が高い）" in noon, True)
    check("noon bans dusk words", all(term in noon for term in DUSK_TERMS), True)
    check("noon no sunset in span", "に日が沈む" in noon, False)
    check("late slot sees sunset", "に日が沈む" in daylight_hint(winter, 16), True)
    check("dawn slot sees sunrise", "に日が昇る" in daylight_hint(winter, 6), True)
    check("morning phase", "朝（日の出の前後）" in daylight_hint(winter, 7), True)
    check("dusk phase", "夕暮れ" in daylight_hint(winter, 16, 30), True)
    check("night phase", "夜" in daylight_hint(winter, 22), True)
    check("pre-dawn phase", "夜明け前" in daylight_hint(winter, 4), True)
    check("daylight hides numbers", "台詞に出さない" in noon, True)

    xmas_eve = calendar_context(winter)
    check("christmas ongoing", "今が最中: クリスマスの最中" in xmas_eve, True)
    check("christmas not finished", "クリスマスは" in xmas_eve, False)
    check("thanksgiving too far", "勤労感謝の日" in xmas_eve, False)
    check("year end not yet", "年の瀬まであと" in xmas_eve, False)
    check("date rule present", "年月日・西暦・曜日は書かない" in xmas_eve, True)

    day_after = calendar_context(dt.date(2026, 12, 26))
    check("christmas finished", "クリスマスは1日前に終わった" in day_after, True)
    check("year end ongoing", "年の瀬（大掃除・年末の買い物）の最中" in day_after, True)

    check(
        "holiday finished next day",
        "勤労感謝の日は1日前に終わった" in calendar_context(dt.date(2026, 11, 24)),
        True,
    )
    check(
        "newyear finished",
        "正月（三が日）は2日前に終わった" in calendar_context(dt.date(2026, 1, 5)),
        True,
    )
    check(
        "adults day is 2nd monday",
        _nth_weekday(2026, 1, 0, 2),
        dt.date(2026, 1, 12),
    )
    check(
        "adults day upcoming",
        "成人の日まであと7日" in calendar_context(dt.date(2026, 1, 5)),
        True,
    )
    check("event count", len(events_for(2026)), len(EVENTS) + 3)
    check("event keys unique", len({event.key for event in events_for(2026)}), len(EVENTS) + 3)

    check("parse_slot minutes", parse_slot("2026-12-11T12:00"), dt.datetime(2026, 12, 11, 12, 0))
    check("parse_slot date only", parse_slot("2026-12-11"), dt.datetime(2026, 12, 11, 0, 0))
    check("parse_slot garbage", parse_slot("あした"), None)
    check("parse_slot empty", parse_slot(""), None)

    print(f"[INFO] slot_context selftest: {'OK' if failed == 0 else f'{failed} failed'}")
    return failed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="枠の日付・明るさの前提を作る")
    parser.add_argument("--slot", default="", help="枠（2026-12-11T12:00）")
    parser.add_argument("--day", default="", help="日付だけ指定（2026-12-11）")
    parser.add_argument("--span-minutes", type=float, default=60.0, help="枠の長さ（分）")
    parser.add_argument("--lat", type=float, default=CAFE_LAT, help="緯度（既定は東京）")
    parser.add_argument("--lon", type=float, default=CAFE_LON, help="経度（既定は東京）")
    parser.add_argument("--selftest", action="store_true", help="ネットワークなしの回帰テスト")
    args = parser.parse_args(argv)

    if args.selftest:
        return 1 if selftest() else 0

    moment = parse_slot(args.slot or args.day)
    if moment is None:
        parser.error("--slot か --day に日付を渡してください（例: 2026-12-11T12:00）")
    print(calendar_context(moment.date()))
    print()
    print(
        daylight_hint(
            moment.date(),
            moment.hour,
            moment.minute,
            args.span_minutes,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())


