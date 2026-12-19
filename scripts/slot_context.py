#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/slot_context.py — 枠の日付・時刻から `{calendar_context}` / `{daylight_hint}` / `{weather_hint}` を作る。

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
  - 天気・気温は**東京固定の決定的な架空モデル**（日付から SHA-256 で算出）。
    実天気 API は使わないのでクォータ 0・オフラインでも同じ結果になる。
    再生成・デバッグ・過去7日の参照でも日付が同じなら天気は変わらない。
    将来、実データへ差し替えるときは `weather_hint()` の中だけを置き換える。

使い方:
  python scripts/slot_context.py --selftest
  python scripts/slot_context.py --slot 2026-12-11T12:00
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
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
        "- 行事までの日数を数える言い方（「あと六日」）・干支（「来年は巳年」）・年号は書かない。",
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
# 東京の架空天気（決定的な気候モデル）
# =========================================================
# 実天気 API には依存しない。日付（と 3 日単位の天気システム）から SHA-256 で
# 決めるので、再生成・--rebuild・過去日の参照でも同じ日付なら必ず同じ天気になる。
# 2〜3 日単位の「天気システム」を共有し、連続する日が極端に飛ばないようにする。
# 地域は東京固定（`CAFE_LAT` / `CAFE_LON` の既定と同じ）。

WEATHER_SYSTEM_DAYS = 3
WEATHER_LABELS: dict[str, str] = {
    "clear": "晴れ",
    "partly_cloudy": "薄曇り",
    "cloudy": "曇り",
    "light_rain": "小雨",
    "rain": "雨",
    "snow": "雪",
}
WEATHER_ORDER: tuple[str, ...] = (
    "clear",
    "partly_cloudy",
    "cloudy",
    "light_rain",
    "rain",
    "snow",
)
_WEATHER_KEYS_BY_LABEL = {label: key for key, label in WEATHER_LABELS.items()}
# 月別の平年並みの出やすさ（重み、合計 100）。順番は WEATHER_ORDER と同じ:
# 晴れ / 薄曇り / 曇り / 小雨 / 雨 / 雪。
# 雪は 3 日続く天気システムには乗せず、12〜2 月だけ日単位の稀な抽選で足す
# （東京で雪が 3 日続くのは不自然なため。下の `_SNOW_DAY_ROLL_LIMIT`）。
TOKYO_WEATHER_WEIGHTS: dict[int, tuple[int, ...]] = {
    1: (45, 20, 20, 7, 8, 0),
    2: (42, 20, 20, 8, 10, 0),
    3: (40, 22, 20, 9, 9, 0),
    4: (40, 22, 20, 9, 9, 0),
    5: (38, 22, 20, 10, 10, 0),
    6: (20, 25, 25, 15, 15, 0),  # 梅雨
    7: (25, 25, 22, 13, 15, 0),
    8: (45, 22, 13, 8, 12, 0),
    9: (35, 20, 20, 10, 15, 0),  # 台風期
    10: (42, 23, 18, 8, 9, 0),
    11: (44, 22, 18, 7, 9, 0),
    12: (46, 20, 18, 8, 8, 0),
}
# 12〜2 月の日単位の雪の抽選（0〜999 の roll がこの値未満なら雪）。
_SNOW_DAY_ROLL_LIMIT: dict[int, int] = {12: 15, 1: 25, 2: 25}
# 東京の月別の平年値（平均最高 / 平均最低、℃）。台詞には数字を出さない。
TOKYO_TEMP_NORMALS: dict[int, tuple[float, float]] = {
    1: (9.8, 1.2),
    2: (10.5, 2.0),
    3: (13.9, 5.0),
    4: (18.9, 10.0),
    5: (23.2, 14.8),
    6: (26.0, 18.8),
    7: (29.6, 22.6),
    8: (31.3, 24.3),
    9: (27.6, 20.7),
    10: (22.5, 14.9),
    11: (17.1, 8.9),
    12: (12.1, 3.7),
}
# 1 日の天気の変化（午前 / 午後 / 夜）。基本は一日同じで、前線の通過などで
# 1 回だけ変わる形も許す（急に晴れ→大雨にはしない）。
_WEATHER_PATTERNS: dict[str, tuple[tuple[str, str, str], ...]] = {
    "clear": (
        ("clear", "clear", "clear"),
        ("clear", "partly_cloudy", "partly_cloudy"),
        ("clear", "clear", "partly_cloudy"),
    ),
    "partly_cloudy": (
        ("partly_cloudy", "partly_cloudy", "partly_cloudy"),
        ("clear", "partly_cloudy", "partly_cloudy"),
        ("partly_cloudy", "cloudy", "cloudy"),
    ),
    "cloudy": (
        ("cloudy", "cloudy", "cloudy"),
        ("cloudy", "partly_cloudy", "partly_cloudy"),
        ("cloudy", "light_rain", "light_rain"),
    ),
    "light_rain": (
        ("light_rain", "light_rain", "light_rain"),
        ("cloudy", "light_rain", "light_rain"),
        ("light_rain", "light_rain", "cloudy"),
    ),
    "rain": (
        ("rain", "rain", "rain"),
        ("light_rain", "rain", "rain"),
        ("rain", "rain", "light_rain"),
    ),
    "snow": (
        ("snow", "snow", "snow"),
        ("cloudy", "snow", "snow"),
        ("snow", "snow", "cloudy"),
    ),
}
_WEATHER_CHAIN: tuple[str, ...] = (
    "clear",
    "partly_cloudy",
    "cloudy",
    "light_rain",
    "rain",
)
_WEATHER_PHRASES: dict[str, str] = {
    "clear": "日差しがある",
    "partly_cloudy": "日差しは弱め",
    "cloudy": "日差しはない",
    "light_rain": "弱い雨が続く",
    "rain": "しっかり降っている",
    "snow": "雪が降っている",
}
_NIGHT_WEATHER_PHRASES: dict[str, str] = {
    "clear": "夜空が澄んでいる",
    "partly_cloudy": "雲は少なめ",
    "cloudy": "雲が広がっている",
    "light_rain": "弱い雨が続く",
    "rain": "しっかり降っている",
    "snow": "雪が降っている",
}
_TEMP_BAND_LABELS: dict[str, str] = {
    "low": "平年より低め",
    "normal": "平年並み",
    "high": "平年より高め",
}
_NO_SUN_WEATHER: tuple[str, ...] = ("cloudy", "light_rain", "rain", "snow")


@dataclass(frozen=True)
class DailyWeather:
    """東京の 1 日の天気（決定的な架空モデル）。台詞には数字を出さない。"""

    day: dt.date
    weather: str  # clear / partly_cloudy / cloudy / light_rain / rain / snow
    label: str  # 晴れ / 薄曇り / 曇り / 小雨 / 雨 / 雪
    temp_band: str  # low / normal / high
    temp_label: str  # 平年より低め / 平年並み / 平年より高め
    temp_note: str  # 朝晩は冷え込む / 湿気が多い など
    wind: str  # 弱い / やや強い
    am: str  # 午前の天気（ラベル）
    pm: str  # 午後の天気（ラベル）
    night: str  # 夜の天気（ラベル）
    high: int  # 目安の最高気温（台詞には出さない・自己テスト用）
    low: int  # 目安の最低気温（台詞には出さない・自己テスト用）


def _stable_roll(key: str) -> int:
    """SHA-256 から 0〜999 の安定した値を作る（日付・ブロックごとに再現可能）。"""
    digest = hashlib.sha256(key.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % 1000


def _month_weather_weights(day: dt.date) -> tuple[int, ...]:
    """月の重み。梅雨明け（7/20〜）と台風期（8/25〜）は次の月の傾向へ寄せる。"""
    if day.month == 7 and day.day >= 20:
        return TOKYO_WEATHER_WEIGHTS[8]
    if day.month == 8 and day.day >= 25:
        return TOKYO_WEATHER_WEIGHTS[9]
    return TOKYO_WEATHER_WEIGHTS[day.month]


def _pick_weighted(options: tuple[str, ...], weights: tuple[int, ...], roll: int) -> str:
    """0〜999 の roll から重み付きで 1 つ選ぶ。"""
    total = sum(weights)
    if total <= 0:
        return options[0]
    point = roll % total
    acc = 0
    for option, weight in zip(options, weights):
        acc += weight
        if point < acc:
            return option
    return options[-1]


def _weather_block(day: dt.date) -> int:
    """3 日単位の天気システムの番号（連続する日が同じシステムを共有する）。"""
    return (day.toordinal() + 2) // WEATHER_SYSTEM_DAYS


def _vary_weather(system_kind: str, day_roll: int) -> str:
    """システムの天気を、日ごとに 1 段だけ晴れ寄り／曇り寄りへ動かす（26%）。"""
    if system_kind == "snow" or day_roll >= 260:
        return system_kind
    idx = _WEATHER_CHAIN.index(system_kind)
    idx += -1 if day_roll % 2 == 0 else 1
    return _WEATHER_CHAIN[max(0, min(len(_WEATHER_CHAIN) - 1, idx))]


def _temp_note(month: int, weather: str) -> str:
    """季節らしい体感の一言（数字は使わない）。"""
    if month in (12, 1, 2):
        return "朝晩は冷え込む"
    if month == 6:
        return "湿気が多い"
    if month in (7, 8):
        return "蒸し暑い" if weather in ("clear", "partly_cloudy") else "雨で少ししのぎやすい"
    if month in (3, 4):
        return "朝晩はまだ肌寒い"
    if month in (5, 9):
        return "朝晩は過ごしやすい"
    return "朝晩は涼しい"


def daily_weather(day: dt.date) -> DailyWeather:
    """東京の 1 日の天気（決定的な架空モデル）。同じ日付なら常に同じ結果を返す。"""
    day = dt.date(day.year, day.month, day.day)
    block = _weather_block(day)
    system_kind = _pick_weighted(
        WEATHER_ORDER,
        _month_weather_weights(day),
        _stable_roll(f"tokyo-weather:system:{block}"),
    )
    kind = _vary_weather(
        system_kind,
        _stable_roll(f"tokyo-weather:day:{day.isoformat()}"),
    )
    if _stable_roll(f"tokyo-weather:snow:{day.isoformat()}") < _SNOW_DAY_ROLL_LIMIT.get(
        day.month, 0
    ):
        kind = "snow"

    block_temp_roll = _stable_roll(f"tokyo-weather:system-temp:{block}")
    anomaly = -1.0 if block_temp_roll < 300 else (1.0 if block_temp_roll >= 700 else 0.0)
    day_temp_roll = _stable_roll(f"tokyo-weather:day-temp:{day.isoformat()}")
    if day_temp_roll < 250:
        anomaly -= 0.5
    elif day_temp_roll >= 750:
        anomaly += 0.5
    if kind == "clear":
        anomaly += 0.3
    elif kind in ("cloudy", "light_rain"):
        anomaly -= 0.3
    elif kind in ("rain", "snow"):
        anomaly -= 0.7
    if kind == "snow":
        anomaly = min(anomaly, -2.5)
    if anomaly <= -0.6:
        temp_band = "low"
    elif anomaly >= 0.6:
        temp_band = "high"
    else:
        temp_band = "normal"
    high_norm, low_norm = TOKYO_TEMP_NORMALS[day.month]
    high = int(round(high_norm + anomaly))
    low = int(round(low_norm + anomaly))

    pattern_roll = _stable_roll(f"tokyo-weather:pattern:{day.isoformat()}")
    patterns = _WEATHER_PATTERNS[kind]
    if pattern_roll < 500:
        parts = patterns[0]
    else:
        others = patterns[1:]
        idx = min(((pattern_roll - 500) * len(others)) // 500, len(others) - 1)
        parts = others[idx] if others else patterns[0]

    wind_roll = _stable_roll(f"tokyo-weather:wind:{day.isoformat()}")
    if kind in ("rain", "snow"):
        strong_wind = wind_roll < 350
    elif day.month in (3, 4, 9):
        strong_wind = wind_roll < 300
    else:
        strong_wind = wind_roll < 120

    return DailyWeather(
        day=day,
        weather=kind,
        label=WEATHER_LABELS[kind],
        temp_band=temp_band,
        temp_label=_TEMP_BAND_LABELS[temp_band],
        temp_note=_temp_note(day.month, kind),
        wind="やや強い" if strong_wind else "弱い",
        am=WEATHER_LABELS[parts[0]],
        pm=WEATHER_LABELS[parts[1]],
        night=WEATHER_LABELS[parts[2]],
        high=high,
        low=low,
    )


def weather_history(day: dt.date, days: int = 7) -> list[DailyWeather]:
    """`day` の前日から `days` 日ぶんを古い順に返す（過去7日の参照用）。"""
    count = max(0, int(days))
    return [daily_weather(day - dt.timedelta(days=offset)) for offset in range(count, 0, -1)]


def _weather_phase(day: dt.date, hour: int, minute: int) -> tuple[str, str]:
    """枠の開始時刻が午前 / 午後 / 夜のどれか（日の入りで夜に切り替える）。"""
    start = float(hour) * 60.0 + float(minute)
    if start < 12 * 60:
        return "am", "午前"
    _, sunset = sun_times(day)
    if sunset is not None and start >= sunset:
        return "night", "夜"
    if sunset is None and start >= 17 * 60:
        return "night", "夜"
    return "pm", "午後"


def _history_trend(history: list[DailyWeather]) -> str:
    low = sum(1 for item in history if item.temp_band == "low")
    high = sum(1 for item in history if item.temp_band == "high")
    if high >= low + 2:
        return "平年より高めの日が多め"
    if low >= high + 2:
        return "平年より低めの日が多め"
    return "平年並みの日が多め"


def weather_hint(
    day: dt.date,
    hour: int,
    minute: int = 0,
    span_minutes: float = 60.0,
) -> str:
    """`{weather_hint}` の文面（東京の今日・この枠・過去7日の天気）。

    `span_minutes` は `daylight_hint()` と同じ呼び出し形に揃えるための引数。
    天気は日付と時間帯（午前/午後/夜）で決まるため、現在は長さに使わない。
    """
    today = daily_weather(day)
    phase, phase_label = _weather_phase(day, hour, minute)
    part_label = today.am if phase == "am" else (today.pm if phase == "pm" else today.night)
    part_key = _WEATHER_KEYS_BY_LABEL[part_label]
    phrases = _NIGHT_WEATHER_PHRASES if phase == "night" else _WEATHER_PHRASES
    start_min = float(hour) * 60.0 + float(minute)

    lines = ["【今日の天気・気温の前提（東京・数字は台詞に出さない）】"]
    if today.am == today.pm == today.night:
        lines.append(
            f"- 今日: {today.label}（一日を通して同じ天気）。"
            f"気温は{today.temp_label}（{today.temp_note}）。風は{today.wind}。"
        )
    else:
        lines.append(
            f"- 今日: {today.label}（午前: {today.am} / 午後: {today.pm} / 夜: {today.night}）。"
            f"気温は{today.temp_label}（{today.temp_note}）。風は{today.wind}。"
        )
    lines.append(
        f"- この枠（{_clock(start_min)} 開始）: {phase_label}は{part_label}"
        f"（{phrases[part_key]}）。"
    )
    history = weather_history(day)
    if history:
        days_text = " / ".join(f"{w.day.month}/{w.day.day:02d} {w.label}" for w in history)
        lines.append(
            f"- 過去7日（参照用・必要なときだけ最大1回）: {days_text}。"
            f"気温は{_history_trend(history)}。"
        )
    if part_key in _NO_SUN_WEATHER:
        lines.append(
            "- この枠は日差しが出ない前提。朝日・日差し・影・星の表現は書かない"
            "（明るさの帯は守る）。"
        )
    lines.append("- 天気・気温の数字は台詞に出さない（実感として書く）。")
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

    # --- 東京の架空天気（決定的モデル・ネットワーク不要） -----------------
    w_day = dt.date(2026, 12, 11)
    check("weather deterministic", daily_weather(w_day) == daily_weather(w_day), True)
    morning_hint = weather_hint(w_day, 9)
    evening_hint = weather_hint(w_day, 22)
    check(
        "weather header",
        morning_hint.startswith("【今日の天気・気温の前提（東京・数字は台詞に出さない）】"),
        True,
    )
    check(
        "weather today line stable across slots",
        morning_hint.splitlines()[1],
        evening_hint.splitlines()[1],
    )
    check("weather slot line", "- この枠（09:00 開始）: 午前は" in morning_hint, True)
    check(
        "weather 11am is morning",
        "- この枠（11:00 開始）: 午前は" in weather_hint(w_day, 11),
        True,
    )
    check(
        "weather noon is afternoon",
        "- この枠（12:00 開始）: 午後は" in weather_hint(w_day, 12),
        True,
    )
    check(
        "weather past 7 oldest first",
        morning_hint.index("12/04 ") < morning_hint.index("12/10 "),
        True,
    )
    check("weather year wrap", "12/27 " in weather_hint(dt.date(2027, 1, 3), 12), True)
    check("weather history length", len(weather_history(w_day)), 7)
    check(
        "weather winter colder than summer",
        daily_weather(dt.date(2026, 1, 15)).high < daily_weather(dt.date(2026, 8, 15)).high,
        True,
    )
    sample_days = [dt.date(2026, 1, 1) + dt.timedelta(days=i) for i in range(365 * 6)]
    bad_snow = [
        day
        for day in sample_days
        if daily_weather(day).weather == "snow" and day.month not in (12, 1, 2)
    ]
    check("weather snow only winter", bad_snow, [])
    snow_days = [day for day in sample_days if daily_weather(day).weather == "snow"]
    check("weather snow is rare", 0 < len(snow_days) < 30, True)

    def _wet_days(year: int, month: int) -> int:
        start = dt.date(year, month, 1)
        end = dt.date(year + (1 if month == 12 else 0), 1 if month == 12 else month + 1, 1)
        return sum(
            1
            for i in range((end - start).days)
            if daily_weather(start + dt.timedelta(days=i)).weather
            in ("light_rain", "rain", "snow")
        )

    check(
        "weather june wetter than december",
        sum(_wet_days(year, 6) for year in range(2024, 2028))
        > sum(_wet_days(year, 12) for year in range(2024, 2028)),
        True,
    )
    wet_day = next(
        day
        for day in sample_days[:365]
        if daily_weather(day).pm in ("曇り", "小雨", "雨", "雪")
    )
    check(
        "weather no-sun guard",
        "朝日・日差し・影・星の表現は書かない" in weather_hint(wet_day, 14),
        True,
    )
    clear_day = next(
        day
        for day in sample_days[:365]
        if daily_weather(day).am == daily_weather(day).pm == daily_weather(day).night == "晴れ"
    )
    check(
        "weather clear no guard",
        "朝日・日差し・影・星の表現は書かない" in weather_hint(clear_day, 14),
        False,
    )
    clear_night = weather_hint(clear_day, 22)
    check("weather clear night phrase", "夜空が澄んでいる" in clear_night, True)
    check("weather clear night no sun phrase", "日差しがある" in clear_night, False)
    check("weather hides temp numbers", "℃" not in weather_hint(w_day, 12), True)

    print(f"[INFO] slot_context selftest: {'OK' if failed == 0 else f'{failed} failed'}")
    return failed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="枠の日付・明るさ・天気の前提を作る")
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
    print()
    print(
        weather_hint(
            moment.date(),
            moment.hour,
            moment.minute,
            args.span_minutes,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())


