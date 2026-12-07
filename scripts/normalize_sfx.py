#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
se/ の Pixabay 素材を public/sounds/ 配信用に正規化する。

方針
  * 単発SE（oneshot）: 先頭の無音を削り、ラウドネスを -20 LUFS / True Peak -2 dB
    に揃えて 44.1kHz mono 96kbps MP3 で書き出す（素材ごとの音量差を吸収する）。
  * ループ素材（loop）: 指定区間だけを切り出し、1.5 秒フェード付きで
    44.1kHz mono 64kbps MP3 にする。
  * 再エンコードのみ（reexport）: 既存の配信ファイルを軽いビットレートへ落とす。

既存の入店3点（door-open / door-bell / door-close）は入店シーケンスの
タイミング調整済みのため、このスクリプトでは触らない。

使い方
    python scripts/normalize_sfx.py              # 未生成＋--force 以外をすべて変換
    python scripts/normalize_sfx.py --force      # 既存の出力も上書き
    python scripts/normalize_sfx.py --only chair_pull cup_put
    python scripts/normalize_sfx.py --dry-run    # 実行するコマンドだけ表示

前提: ffmpeg / ffprobe が PATH にあること。
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "se"
OUT_DIR = ROOT / "public" / "sounds"

# (key, 素材, 出力名, mode, 最大秒, 開始秒, 目標LUFS)
# 目標LUFS は入店ドア音（約 -20 LUFS）に合わせ、店内SEの音量差を揃える。
TRACKS = [
    ("chair_pull", "pull-chair.mp3", "chair-pull.mp3", "oneshot", None, 0.0, -20.0),
    ("cup_put", "put-cup-on-saucer.mp3", "cup-put.mp3", "oneshot", None, 0.0, -20.0),
    ("cup_put_table", "put-cup-on-table.mp3", "cup-put-table.mp3", "oneshot", None, 0.0, -20.0),
    ("pour_water", "Pour Hot Water In Cup.mp3", "pour-water.mp3", "oneshot", 7.0, 0.0, -20.0),
    ("page_turn", "Page flip ( smaller page ).mp3", "page-turn.mp3", "oneshot", None, 0.0, -20.0),
    ("typing", "Keyboard Typing Sound Effect.mp3", "typing.mp3", "oneshot", 6.0, 0.0, -22.0),
    ("phone_vibrate", "mobile phone vibration.mp3", "phone-vibrate.mp3", "oneshot", 4.0, 0.0, -20.0),
    ("ice_glass", "Ice Faling into Glass SFX.mp3", "ice-glass.mp3", "oneshot", None, 0.0, -20.0),
    ("footsteps", "Pasos (steps).mp3", "footsteps.mp3", "oneshot", None, 0.0, -20.0),
    ("coffee_grinder", "031079_Grannie's old coffee bean mill.mp3", "coffee-grinder.mp3", "oneshot", 8.0, 0.0, -20.0),
    # マスターが淹れている音（`coffee_brew` = ミル → エスプレッソの 2 音）の後半。
    # 以前ここには `Empty Cup.mp3`（食器が触れ合う音）を割り当てていたが、
    # 試聴で「金属音が不快」との指摘があり、エスプレッソマシンに差し替えた。
    ("espresso_machine", "Espresso Machine.mp3", "espresso-machine.mp3", "oneshot", None, 0.0, -20.0),
    # 布・衣擦れ（2026-12 追加）。効果音の無い動作（ノートに手で書く・上着を脱ぐ）に
    # typing や page_turn を当てていたため、専用の 2 音を用意した。
    # どちらも短く小さい音なので、他の店内SEより 2dB 控えめ（-22 LUFS）に揃える。
    ("cloth_rustle", "Cloth shift.mp3", "cloth-rustle.mp3", "oneshot", 2.0, 0.0, -22.0),
    ("cloth_fall", "Cloth Fall.mp3", "cloth-fall.mp3", "oneshot", 2.0, 0.0, -22.0),
    ("rain_ambience", "dragon-studio-relaxing-rain-444802.mp3", "rain-ambience.mp3", "loop", 60.0, 60.0, -30.0),
    ("cafe_ambience", "environmenat-cafe.mp3", "cafe-ambience.mp3", "reexport", 60.7, 0.0, None),
]

BITRATE = {"oneshot": "96k", "loop": "64k", "reexport": "64k"}
TRIM_HEAD = "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.02"
# MP3 エンコード後のピーク超過（0.5〜1dB 程度）を見込んだマージン
PEAK_CEILING_DB = -3.0


def run(cmd: list[str], dry_run: bool) -> str:
    print("$ " + " ".join(f'"{part}"' if " " in part else part for part in cmd))
    if dry_run:
        return ""
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode != 0:
        sys.stderr.write(result.stderr[-2000:])
        raise SystemExit(f"ffmpeg failed: {cmd[-1]}")
    return result.stderr


def measure(src: Path, start: float, seconds: float | None, trim: bool = False) -> tuple[float, float]:
    """素材のラウドネス（LUFS）と True Peak（dBTP）を測る。

    短い効果音は無音部分の有無でゲーティングが変わり値がぶれるため、
    本番と同じ `silenceremove` を通した状態で測る（trim=True）。
    """
    cmd = ["ffmpeg", "-hide_banner", "-nostats", "-vn"]
    if start:
        cmd += ["-ss", f"{start:.2f}"]
    if seconds:
        cmd += ["-t", f"{seconds:.2f}"]
    chain = f"{TRIM_HEAD},loudnorm=print_format=json" if trim else "loudnorm=print_format=json"
    cmd += ["-i", str(src), "-af", chain, "-f", "null", "-"]

    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    text = result.stderr
    begin = text.rfind("{")
    end = text.rfind("}")
    if begin < 0 or end <= begin:
        raise SystemExit(f"ラウドネスを測定できません: {src.name}")
    payload = json.loads(text[begin : end + 1])
    return float(payload["input_i"]), float(payload["input_tp"])


def build_filters(mode: str, gain_db: float, seconds: float | None) -> str:
    if mode == "oneshot":
        chain = [TRIM_HEAD, f"volume={gain_db:.2f}dB", "aresample=44100"]
    elif mode == "loop":
        fade_out_at = max(0.0, (seconds or 60.0) - 1.5)
        chain = [
            "afade=t=in:st=0:d=1.5",
            f"afade=t=out:st={fade_out_at}:d=1.5",
            f"volume={gain_db:.2f}dB",
            "aresample=44100",
        ]
    else:  # reexport（音量はそのまま）
        chain = ["aresample=44100"]
    return ",".join(chain)


def probe(path: Path) -> str:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration,size",
        "-show_entries", "stream=channels,sample_rate",
        "-of", "default=nw=1:nk=1",
        str(path),
    ]
    out = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    values = [line.strip() for line in out.stdout.splitlines() if line.strip()]
    return " / ".join(values)


def main() -> int:
    parser = argparse.ArgumentParser(description="se/ の素材を public/sounds/ 用に正規化する")
    parser.add_argument("--only", nargs="*", metavar="KEY", help="指定キーだけ変換する")
    parser.add_argument("--force", action="store_true", help="既存の出力も上書きする")
    parser.add_argument("--dry-run", action="store_true", help="コマンドを表示するだけ")
    args = parser.parse_args()

    if not args.dry_run:
        for tool in ("ffmpeg", "ffprobe"):
            if shutil.which(tool) is None:
                print(f"{tool} が見つかりません（PATH を確認してください）", file=sys.stderr)
                return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    selected = [t for t in TRACKS if not args.only or t[0] in args.only]
    if not selected:
        print("--only に一致するキーがありません", file=sys.stderr)
        return 1

    for key, source, output, mode, seconds, start, target in selected:
        src = SRC_DIR / source
        dst = OUT_DIR / output
        if not src.exists():
            print(f"[skip] 素材なし: se/{source}")
            continue
        if dst.exists() and not args.force:
            print(f"[skip] 生成済み: public/sounds/{output}（--force で上書き）")
            continue

        gain_db = 0.0
        if mode != "reexport":
            lufs, tp = measure(src, start, seconds, trim=(mode == "oneshot"))
            if not math.isfinite(lufs) or not math.isfinite(tp):
                print(f"[skip] 無音に近いため測定不可: se/{source}")
                continue
            gain_db = min(target - lufs, PEAK_CEILING_DB - tp)
            print(
                f"[{key}] {lufs:.1f} LUFS / {tp:+.1f} dBTP -> gain {gain_db:+.1f} dB "
                f"(target {target:.1f} LUFS)"
            )

        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-vn"]
        if start:
            cmd += ["-ss", f"{start:.2f}"]
        if seconds:
            cmd += ["-t", f"{seconds:.2f}"]
        cmd += [
            "-i", str(src),
            "-af", build_filters(mode, gain_db, seconds),
            "-ac", "1",
            "-ar", "44100",
            "-c:a", "libmp3lame",
            "-b:a", BITRATE[mode],
            "-map_metadata", "-1",
            str(dst),
        ]
        run(cmd, args.dry_run)
        if args.dry_run:
            continue

        # 1回のエンコードで決める（測定は先頭無音除去後で行うため、追い込みはしない）
        out_lufs, out_tp = measure(dst, 0.0, None, trim=(mode == "oneshot"))
        print(
            f"  -> public/sounds/{output}  ({probe(dst)})  "
            f"{out_lufs:.1f} LUFS / {out_tp:+.1f} dBTP / gain {gain_db:+.1f} dB"
        )

    print("\n完了。`public/sounds/CREDITS.md` と docs の素材表を更新してください。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
