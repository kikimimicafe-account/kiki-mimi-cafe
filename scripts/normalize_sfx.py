#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
se/ の Pixabay 素材を public/sounds/ 配信用に正規化する。

方針
  * 単発SE（oneshot）: 先頭の無音を削り、ラウドネスを -20 LUFS / True Peak -2 dB
    に揃えて 44.1kHz mono **64kbps AAC（`.m4a`）** で書き出す（素材ごとの音量差を
    吸収する）。2026-12 まで MP3 96kbps だったが、同じ音量・長さのまま
    1 ファイルあたり 3 割ほど小さくなることを実測して AAC へ移した
    （AAC-LC 64kbps mono は MP3 96kbps mono と同等以上。詳細は CREDITS.md）。
  * ループ素材（loop）: 指定区間だけを切り出し、1.5 秒フェード付きで
    44.1kHz mono 64kbps MP3 にする（代替の環境音 2 本）。
  * 再エンコードのみ（reexport）: 既存の配信ファイルを軽いビットレートへ落とす。
  * AAC で包み直すだけ（reexport_aac）: 音量・長さはそのまま、コンテナだけ
    `.m4a`（AAC-LC）にする。出力の拡張子で書式を決めるので、MP3 の行と同じ
    扱いで `.m4a` を指定できる。
  * ステレオのまま AAC 化（raw_aac）: 入店のドア 2 音（`open-door.mp3` /
    `close-door.mp3`）用。**チャンネル数・サンプルレート・長さ・音量を変えず**、
    256kbps stereo MP3 を 128kbps stereo AAC へ落とすだけ（左右の音像を残す）。
  * 入店SE（entrance）: 先頭の無音を残したまま（入店シーケンスのタイミングを
    変えない）、`PRE_FILTERS` の音色補正だけを通して 64kbps AAC にする。

入店3点のうち door-open / door-close はタイミング調整済みのため、先頭無音の削除
（`silenceremove`）と音量補正はしない（`raw_aac`）。ステレオ素材をモノラルへ
落とすと左右の音像が変わるので、この 2 音だけは `-ac 1` を付けない。
door-bell は 2026-12 の試聴で「ドアベルのあとにキーンという高音が残る」との
指摘があり、**素材の純音（5.9kHz / 9.0kHz / 11.5kHz）が刺さる**ため、
1 オクターブ弱ピッチを下げて高域を落とした版をこのスクリプトで作る
（`PRE_FILTERS["door_bell"]`。詳細は public/sounds/CREDITS.md）。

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
    ("chair_pull", "pull-chair.mp3", "chair-pull.m4a", "oneshot", None, 0.0, -20.0),
    ("cup_put", "put-cup-on-saucer.mp3", "cup-put.m4a", "oneshot", None, 0.0, -20.0),
    ("cup_put_table", "put-cup-on-table.mp3", "cup-put-table.m4a", "oneshot", None, 0.0, -20.0),
    ("pour_water", "Pour Hot Water In Cup.mp3", "pour-water.m4a", "oneshot", 7.0, 0.0, -20.0),
    ("page_turn", "Page flip ( smaller page ).mp3", "page-turn.m4a", "oneshot", None, 0.0, -20.0),
    ("typing", "Keyboard Typing Sound Effect.mp3", "typing.m4a", "oneshot", 6.0, 0.0, -22.0),
    ("phone_vibrate", "mobile phone vibration.mp3", "phone-vibrate.m4a", "oneshot", 4.0, 0.0, -20.0),
    ("ice_glass", "Ice Faling into Glass SFX.mp3", "ice-glass.m4a", "oneshot", None, 0.0, -20.0),
    ("footsteps", "Pasos (steps).mp3", "footsteps.m4a", "oneshot", None, 0.0, -20.0),
    ("coffee_grinder", "031079_Grannie's old coffee bean mill.mp3", "coffee-grinder.m4a", "oneshot", 8.0, 0.0, -20.0),
    # マスターが淹れている音（`coffee_brew` = ミル → エスプレッソの 2 音）の後半。
    # 以前ここには `Empty Cup.mp3`（食器が触れ合う音）を割り当てていたが、
    # 試聴で「金属音が不快」との指摘があり、エスプレッソマシンに差し替えた。
    ("espresso_machine", "Espresso Machine.mp3", "espresso-machine.m4a", "oneshot", None, 0.0, -20.0),
    # 布・衣擦れ（2026-12 追加）。効果音の無い動作（ノートに手で書く・上着を脱ぐ）に
    # typing や page_turn を当てていたため、専用の 2 音を用意した。
    # どちらも短く小さい音なので、他の店内SEより 2dB 控えめ（-22 LUFS）に揃える。
    ("cloth_rustle", "Cloth shift.mp3", "cloth-rustle.m4a", "oneshot", 2.0, 0.0, -22.0),
    ("cloth_fall", "Cloth Fall.mp3", "cloth-fall.m4a", "oneshot", 2.0, 0.0, -22.0),
    # 入店ベル。素材は「電子チャイム」で、エネルギーがほぼ全部 2kHz 以上・
    # 5.9kHz の純音が 1 秒以上持続する（試聴で「キーンと残る」との指摘）。
    # ピッチを約 1 オクターブ弱下げ（5.9kHz → 2.5kHz 付近）、4kHz で切って
    # 耳に刺さる帯を落とす。先頭無音は残す（入店 0.4 秒のタイミングを変えない）。
    # 2026-12: ピッチを下げただけでは「カランカランのあとに高音が残る」ため、
    # 下げたあとの純音（2.48kHz / 3.8kHz）をノッチで消し、余韻は 0.85 秒から
    # 0.35 秒で畳む（`seconds=1.30` でその先を切る）。
    ("door_bell", "door-bell.mp3", "door-bell.m4a", "entrance", 1.30, 0.0, -20.0),
    # --- 2026-12 追加の店内SE（動作に音源が無かったもの）---------------------
    # 試聴で「音の無い動作（物を置く・鞄を開ける・紙を広げる）が字幕だけになる」と
    # 指摘があり、専用の素材を足した。どれも短い動作音なので、他の店内SEと同じ
    # -20 LUFS に揃える（紙・布・ファスナーの擦れ系だけは耳に残るので -22 LUFS）。
    ("put_item", "put_item.mp3", "put-item.m4a", "oneshot", None, 0.0, -20.0),
    ("bag_open", "open bag.mp3", "bag-open.m4a", "oneshot", None, 0.0, -20.0),
    ("bag_put", "bag_put.mp3", "bag-put.m4a", "oneshot", None, 0.0, -22.0),
    ("zipper", "zipper.mp3", "zipper.m4a", "oneshot", None, 0.0, -22.0),
    ("zipper_2", "zipper 2.mp3", "zipper-2.m4a", "oneshot", None, 0.0, -22.0),
    ("cup_stir", "coffeeCupAndSpoon.mp3", "cup-stir.m4a", "oneshot", None, 0.0, -20.0),
    # 紙（包みを開ける・メモを破る）。素材は 7.0 秒と長いので 3.4 秒で切り、
    # `PRE_FILTERS["paper_rustle"]` のフェードで終わりを畳む（途中で切れた感じを出さない）。
    ("paper_rustle", "CRUMPING PAPER.mp3", "paper-rustle.m4a", "oneshot", 3.40, 0.0, -22.0),
    # --- 2026-12 追加（ペン・レジ）------------------------------------------
    # 「ノートに手で書く」動作は音源が無いため無音にしていた（`SFX_FIT_RULES`）が、
    # 試聴で「字幕だけ動いて手元が無音」との指摘があり、ペンの筆記音を用意した。
    # 素材は 0.30〜3.14 秒に筆記音、前後に無音。0.25 秒から 2.95 秒を切り出し、
    # 終わりは `PRE_FILTERS["pen_write"]` のフェードで畳む（途中で切れた感じを出さない）。
    # 擦れ系は耳に残るので、紙・布と同じ -22 LUFS に揃える。
    ("pen_write", "freesound_community-writingpensignaturepaper-102967.mp3", "pen-write.m4a", "oneshot", 2.95, 0.25, -22.0),
    # ペンの別テイク（`SFX_TAKES` が順番に鳴らす）。控えめな署名の 2 画で、
    # 素材のままでは -42.3 LUFS / -23.1 dBTP と小さいため、正規化で持ち上げる。
    ("pen_write_2", "oxidvideos-signature-189086.mp3", "pen-write-2.m4a", "oneshot", 1.40, 0.0, -22.0),
    # ペンを置く・ノックする音（0.54 秒の 1 打）。0.6 秒で切って余韻を落とす。
    ("pen_click", "soundreality-pen-click-411629.mp3", "pen-click.m4a", "oneshot", 0.60, 0.0, -22.0),
    # レジ（会計）を開ける音。0〜1.36 秒の「ガチャッ」。カウンターの奥で鳴る音なので、
    # 他の店内SEと同じ -20 LUFS に揃える。
    ("register_open", "register-open.mp3", "register-open.m4a", "oneshot", 1.45, 0.0, -20.0),
    # 食器の別テイク（`audio-engine.js` の SFX_TAKES が順番に鳴らす）。
    # 同じキーでも毎回同じ音だと「置いた音」が機械的に聞こえるため、素材を増やした。
    ("cup_put_2", "Cup and Saucer 2.mp3", "cup-put-2.m4a", "oneshot", None, 0.0, -20.0),
    ("cup_put_table_2", "cup_put_table2.mp3", "cup-put-table-2.m4a", "oneshot", None, 0.0, -20.0),
    ("mug_put", "mug hit.mp3", "mug-put.m4a", "oneshot", None, 0.0, -20.0),
    # 環境音。既定は下の `cafe_ambience`（店内のざわめき）。話し声が前に出るので、
    # ループは -28 LUFS に揃える（既定に戻すときは `AMBIENCE_GAIN` も見直す）。
    ("chatter_ambience", "voices in cafe.mp3", "chatter-ambience.mp3", "loop", 56.0, 0.0, -28.0),
    # 雨音（`system_configs.ambience_key = rain-ambience.mp3` で切り替える代替）。
    ("rain_ambience", "dragon-studio-relaxing-rain-444802.mp3", "rain-ambience.mp3", "loop", 60.0, 60.0, -30.0),
    # 店内のざわめき（既定）。2026-12 に「ループの継ぎ目でプツッと鳴る」との指摘があり、
    # 素材の末尾が振幅 3000 のまま切れている（＝毎分の継ぎ目で不連続）ことを実測した。
    # 原本を AAC にして**先頭 30ms／末尾 40ms をフェード**したものが `se/` に置かれた
    # ので、そこから配信用の `.m4a`（AAC-LC 64kbps mono）を作る。フェードは素材側に
    # 入っているので、書き出しでは音量も長さも変えない（再エンコードで継ぎ目が
    # 崩れていないことは実測で確認: 段差 8/32768・-27.7 LUFS＝`AMBIENCE_GAIN` は 1.0）。
    # 96kbps → 64kbps は 2026-12 のサイズ削減（726KB → 489KB）で、ラウドネスは
    # ビットレートに依存しないため `AMBIENCE_GAIN` は変更していない。
    ("cafe_ambience", "environmenat-cafe.AAC", "cafe-ambience.m4a", "reexport_aac", 60.7, 0.0, None),
    # --- 入店のドア 2 音（`raw_aac`）-----------------------------------------
    # 入店シーケンスは「0.0 秒にドアが開く → 0.4 秒にベル → 1.8 秒にドアが閉まる」の
    # 固定タイミングなので、先頭無音を削らない・音量を動かさない（`reexport` 系と
    # 同じ扱い）。素材が 256kbps stereo / 48kHz と重いため 128kbps stereo AAC へ
    # 落とすが、`-ac 1`（モノラル化）はしない（左右で 1〜3dB 差があり、音像が
    # 変わると「後ろで閉まった」感じが消える）。
    ("door_open", "open-door.mp3", "door-open.m4a", "raw_aac", None, 0.0, None),
    ("door_close", "close-door.mp3", "door-close.m4a", "raw_aac", None, 0.0, None),
]

# 音色補正（ラウドネス測定より前に通す。`entrance` のみ）。
# ffmpeg のフィルタ名はこのファイル内でしか使わないので、根拠を 1 行ずつ残す。
PRE_FILTERS = {
    # rubberband=pitch=0.42 … 約 -15 半音。5.9kHz → 2.49kHz / 9.0kHz → 3.79kHz
    # （`pitch` はテンポを変えないので、先頭無音＝0.4 秒の入店タイミングは動かない）
    # equalizer=f=2480:width_type=o:width=0.8:g=-30 … 下げたあとに残る**純音**を消す。
    #   素材の 5.9kHz は 1 秒以上持続するサイン波で、ピッチを下げても「キーン」が
    #   残る（2026-12 の試聴）。中心 2480Hz・0.8 オクターブ幅（≒1.9〜3.3kHz）を落とす。
    # equalizer=f=3800 … 9.0kHz（倍音）が下りてくる 3.8kHz も同じ理由で落とす
    # lowpass=f=3000 / 3400（2 段）… 24dB/oct。1 段（12dB/oct）だと 4.5kHz の
    #   「電子チャイムらしい」成分が残り、ベルのあとに高域が耳に残る
    # afade=t=out … 0.85 秒から 0.35 秒かけて畳む（余韻の「キーン」を残さない）
    # aformat=mono … ステレオ素材を先にモノラルへ落とす（書き出しと同じ信号で
    #                ラウドネスを測る。あとで -ac 1 すると 3dB 低く出る）
    "door_bell": (
        "rubberband=pitch=0.42,"
        "equalizer=f=2480:width_type=o:width=0.8:g=-30,"
        "equalizer=f=3800:width_type=o:width=0.8:g=-14,"
        "lowpass=f=3000:poles=2,"
        "lowpass=f=3400:poles=2,"
        "afade=t=out:st=0.85:d=0.35,"
        "aformat=channel_layouts=mono"
    ),
    # 紙（CRUMPING PAPER 7.0 秒）は 3.4 秒で切るため、切れ際を 0.4 秒で畳む。
    # 素材は最後まで「くしゃくしゃ」が続くので、急に無音になると不自然に聞こえる。
    "paper_rustle": "afade=t=out:st=3.00:d=0.40",
    # 筆記音は 2.95 秒で切るため、切れ際を 0.45 秒で畳む（書いている途中で
    # プツッと切れるのを避ける）。素材の筆記は 3.14 秒まで続いている。
    # 素材は「-33.4 LUFS に対してピーク -4.9 dBTP」と起伏が大きく、ピーク制限で
    # 音量を上げられない（他の店内SEの -20〜-22 LUFS に届かない）。そこで弱い
    # コンプで起伏をならしてから、ピークだけ `alimiter` で抑える。結果 -23.1 LUFS /
    # -3.3 dBTP（mp3 後）まで上がり、別テイク（`pen-write-2.mp3` の -22.9）と
    # 同じ帯になる。`level=disabled` を付けないと alimiter が自動でノーマライズする。
    "pen_write": (
        "afade=t=out:st=2.50:d=0.45,"
        "acompressor=threshold=-35dB:ratio=4:attack=3:release=130:makeup=8,"
        "alimiter=limit=0.6:level=disabled"
    ),
    # レジの「ガチャッ」は 1.36 秒で終わる。切れ際の跳ねを 0.20 秒で畳む。
    "register_open": "afade=t=out:st=1.25:d=0.20",
}

BITRATE = {"oneshot": "64k", "loop": "64k", "reexport": "64k", "reexport_aac": "64k", "entrance": "64k", "raw_aac": "128k"}

# チャンネル数・サンプルレートを変えないモード（`-ac 1` / `-ar 44100` を付けない）。
KEEP_CHANNELS_MODES = {"raw_aac"}


# 出力の拡張子がこれなら AAC（MP4 コンテナ）で書き出す。`.m4a` は Chrome / Safari /
# Firefox のどれでも `<audio>` で鳴り、長さも素材どおり（60.697 秒）になる。
# 生の ADTS（`.aac`）は再生できても 61.08 秒扱いになり（プリロール／パディング込み）、
# ループのたびに約 0.39 秒の余分が入るため、必ずコンテナに入れる。
AAC_SUFFIXES = {".m4a", ".mp4"}

TRIM_HEAD = "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.02"
# MP3 エンコード後のピーク超過（0.5〜1dB 程度）を見込んだマージン
PEAK_CEILING_DB = -3.0
# 0.3〜0.5 秒の短い素材は loudnorm が測れないため、ピークをこの値へ合わせる
# （会話（voiceGain 0.8）に埋もれず、かつ耳元で急に大きくならない帯）
SHORT_CLIP_PEAK_DB = -8.0


def run(cmd: list[str], dry_run: bool) -> str:
    print("$ " + " ".join(f'"{part}"' if " " in part else part for part in cmd))
    if dry_run:
        return ""
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode != 0:
        sys.stderr.write(result.stderr[-2000:])
        raise SystemExit(f"ffmpeg failed: {cmd[-1]}")
    return result.stderr


def measure(
    src: Path, start: float, seconds: float | None, trim: bool = False, pre: str = ""
) -> tuple[float, float]:
    """素材のラウドネス（LUFS）と True Peak（dBTP）を測る。

    短い効果音は無音部分の有無でゲーティングが変わり値がぶれるため、
    本番と同じ `silenceremove` を通した状態で測る（trim=True）。
    `pre` を渡すと音色補正を通したあとの値になる（補正後の音量で揃える）。
    """
    cmd = ["ffmpeg", "-hide_banner", "-nostats", "-vn"]
    if start:
        cmd += ["-ss", f"{start:.2f}"]
    if seconds:
        cmd += ["-t", f"{seconds:.2f}"]
    chain_parts = [part for part in (pre, TRIM_HEAD if trim else "") if part]
    chain_parts.append("loudnorm=print_format=json")
    chain = ",".join(chain_parts)
    cmd += ["-i", str(src), "-af", chain, "-f", "null", "-"]


    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    text = result.stderr
    begin = text.rfind("{")
    end = text.rfind("}")
    if begin < 0 or end <= begin:
        raise SystemExit(f"ラウドネスを測定できません: {src.name}")
    payload = json.loads(text[begin : end + 1])
    return float(payload["input_i"]), float(payload["input_tp"])


def measure_peak(src: Path, start: float, seconds: float | None, trim: bool = False, pre: str = "") -> float:
    """素材の最大ピーク（dBFS）を測る。

    0.3〜0.5 秒の「置く・当たる」系は、loudnorm のゲートが「短すぎる」と判断して
    integrated LUFS を -inf にする（`cup_put_table2` / `mug hit` が該当）。
    その場合はピーク基準（`SHORT_CLIP_PEAK_DB`）で音量を決めるための値。
    """
    cmd = ["ffmpeg", "-hide_banner", "-nostats", "-vn"]
    if start:
        cmd += ["-ss", f"{start:.2f}"]
    if seconds:
        cmd += ["-t", f"{seconds:.2f}"]
    chain_parts = [part for part in (pre, TRIM_HEAD if trim else "") if part]
    chain_parts.append("volumedetect")
    cmd += ["-i", str(src), "-af", ",".join(chain_parts), "-f", "null", "-"]
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    for line in result.stderr.splitlines():
        if "max_volume:" in line:
            try:
                return float(line.split("max_volume:")[1].replace("dB", "").strip())
            except ValueError:
                break
    raise SystemExit(f"ピークを測定できません: {src.name}")


def build_filters(mode: str, gain_db: float, seconds: float | None, pre: str = "") -> str:
    if mode == "oneshot":
        chain = [TRIM_HEAD, f"volume={gain_db:.2f}dB", "aresample=44100"]
    elif mode == "entrance":
        # 入店SEは先頭無音を残す（入店シーケンスの 0.4 秒タイミングを変えない）。
        chain = [f"volume={gain_db:.2f}dB", "aresample=44100"]
    elif mode == "loop":
        fade_out_at = max(0.0, (seconds or 60.0) - 1.5)
        chain = [
            "afade=t=in:st=0:d=1.5",
            f"afade=t=out:st={fade_out_at}:d=1.5",
            f"volume={gain_db:.2f}dB",
            "aresample=44100",
        ]
    elif mode == "raw_aac":
        # 入店のドア 2 音: 先頭無音・音量・チャンネル数・サンプルレートを触らない
        # （タイミングと左右の音像を素材のまま保つ）。
        chain = []
    else:  # reexport / reexport_aac（音量はそのまま）
        chain = ["aresample=44100"]
    if pre:
        chain.insert(0, pre)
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
        pre = PRE_FILTERS.get(key, "")
        if mode not in ("reexport", "reexport_aac", "raw_aac"):
            lufs, tp = measure(src, start, seconds, trim=(mode == "oneshot"), pre=pre)
            if not math.isfinite(lufs) or not math.isfinite(tp):
                # 0.3〜0.5 秒の「置く・当たる」系は loudnorm が測れない（ゲートで落ちる）。
                # 音源が無いわけではないので、ピーク基準で音量を決める。
                peak = measure_peak(src, start, seconds, trim=(mode == "oneshot"), pre=pre)
                if not math.isfinite(peak) or peak <= -60.0:
                    print(f"[skip] 無音に近いため測定不可: se/{source}")
                    continue
                gain_db = SHORT_CLIP_PEAK_DB - peak
                print(
                    f"[{key}] ピーク {peak:+.1f} dBFS（短すぎて LUFS は測れない）"
                    f" -> gain {gain_db:+.1f} dB (target peak {SHORT_CLIP_PEAK_DB:.1f} dBFS)"
                )
            else:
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
        # 出力の拡張子で書式を決める（`.m4a` は AAC-LC。MP4 コンテナなので
        # 長さが素材どおりになり、ループの継ぎ目に余分な無音が入らない）。
        if dst.suffix.lower() in AAC_SUFFIXES:
            codec = ["-c:a", "aac", "-b:a", BITRATE[mode], "-movflags", "+faststart"]
        else:
            codec = ["-c:a", "libmp3lame", "-b:a", BITRATE[mode]]
        filters = build_filters(mode, gain_db, seconds, pre)
        cmd += ["-i", str(src)]
        if filters:
            cmd += ["-af", filters]
        if mode not in KEEP_CHANNELS_MODES:
            # 店内SEは 44.1kHz mono に揃える（`raw_aac` だけは素材のステレオ/
            # 48kHz をそのまま残す＝左右の音像とタイミングを変えない）。
            cmd += ["-ac", "1", "-ar", "44100"]
        cmd += [*codec, "-map_metadata", "-1", str(dst)]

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
