# 効果音クレジット（`public/sounds/`）

配信用に正規化（`scripts/normalize_sfx.py`）した後のファイル一覧。
原本はリポジトリ直下の `se/`（Git 管理外）に置いている。

## 入店演出

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `door-open.m4a` | 入店：ドアを開ける | `open-door.mp3` | [Pixabay](https://pixabay.com/) |
| `door-bell.m4a` | 入店：ドアベル | `door-bell.mp3` | [Pixabay](https://pixabay.com/) |
| `door-close.m4a` | 入店：ドアが閉まる | `close-door.mp3` | [Pixabay](https://pixabay.com/) |

### `door-bell.m4a` の音色補正（2026-12）

試聴で「ドアベルのあとにキーンという高音が残る」との指摘があった。素材を測ると
**ほぼ全部のエネルギーが 2kHz 以上**の電子チャイムで、5.9kHz / 9.0kHz / 11.5kHz の
純音が 1 秒以上持続していた（ピーク周波数 5.9kHz・スペクトル重心 9.4kHz・
4kHz 以上のエネルギーが全体の 99%）。音量（ゲイン）を下げても刺さる帯は残るため、
`scripts/normalize_sfx.py` の `PRE_FILTERS["door_bell"]` で音色ごと変えている。

1 度目（ピッチを下げるだけ）では、**下げた先の 2.48kHz が純音のまま残り**、
「カランカランのあとに高音が鳴っている」と再度の指摘があった（実測: 2.48kHz の帯が
ベルの余韻で全体の 76% を占め、1.3 秒時点でも鳴っていた）。そのため、
ノッチで純音を消し、余韻そのものを畳む版に作り直した。

| フィルタ | 目的 | 実測（素材 → 補正後） |
| --- | --- | --- |
| `rubberband=pitch=0.42` | 約 -15 半音。純音を耳に痛くない帯へ移す | ピーク周波数 5920Hz → 2487Hz |
| `equalizer=f=2480:width_type=o:width=0.8:g=-30` | 下げた先に残る**純音**（キーン）を消す | 2.48kHz の帯の占有率 76% → 20%（減衰後の微小音のみ） |
| `equalizer=f=3800:…:g=-14` | 9.0kHz の倍音が下りてくる帯を抑える | 3.8kHz の帯の占有率 16% → 8% |
| `lowpass=f=3000` + `lowpass=f=3400`（2 段） | 24dB/oct で電子チャイムらしい高域を落とす | 4kHz 以上の割合 39.8% → 21.4% |
| `afade=t=out:st=0.85:d=0.35` ＋ `-t 1.30` | 余韻の「キーン」を残さず畳む | 長さ 2.2988 秒 → 1.30 秒 |

- ベルの打音（カランカラン）は 0.15〜0.65 秒にあり、フェード開始（0.85 秒）より前なので
  打音は削っていない。0.85 秒以降は減衰のみで、1.20 秒で無音になる。
- 先頭の無音は残している（入店シーケンスが 0.4 秒の位置でベルを鳴らすため）。
  実測: 発音開始 0.164 秒（従来と同じ）。
- 音量は「補正後・モノラル化後」の信号で測って -20 LUFS に合わせている
  （補正前の値で合わせると 3dB 程度ずれる）。実測 -20.0 LUFS / -7.8 dBTP。

## 環境音（ループ）

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `cafe-ambience.m4a` | 店内のざわめき（既定。AAC 64kbps） | `environmenat-cafe.AAC` | [Pixabay](https://pixabay.com/) |
| `chatter-ambience.mp3` | 他の客の話し声（`ambience_key` で切替／2026-12 追加） | `voices in cafe.mp3` | [Pixabay](https://pixabay.com/) |
| `rain-ambience.mp3` | 雨の環境音（`/api/current` の `ambienceUrl` で切替） | `dragon-studio-relaxing-rain-444802.mp3` | [Pixabay](https://pixabay.com/) |

### `cafe-ambience` を AAC（`.m4a`）にした理由（2026-12）

`cafe-ambience.mp3` はループの継ぎ目で毎分「プツッ」と鳴っていた。波形を測ると
**末尾が振幅 3000 のまま切れており**（先頭は無音付近）、ループのたびに不連続が
入っていた（前後のサンプル差 169/32768）。拡張子を変えただけでは直らないため、
素材側で前後にフェードを入れた AAC（`se/environmenat-cafe.AAC`）を作り、そこから
配信用の `.m4a` を書き出す（`scripts/normalize_sfx.py` の `reexport_aac`）。

| 項目 | 旧 `cafe-ambience.mp3` | 新 `cafe-ambience.m4a` |
| --- | --- | --- |
| コーデック | MP3 64kbps mono | AAC-LC 64kbps mono（MP4 コンテナ） |
| 長さ | 60.70 秒 | 60.70 秒 |
| ラウドネス | -27.5 LUFS / -8.1 dBTP | -27.7 LUFS / -8.0 dBTP |
| 継ぎ目の段差 | 169/32768（末尾が振幅 3000 で切れる） | 8/32768（前後 30〜40ms のフェード。64kbps で再エンコード後の実測） |
| サイズ | 486KB | 489KB |

- 生の ADTS（`.aac`）でも再生自体はできるが、ブラウザは長さを **61.08 秒**として
  扱う（エンコーダのプリロール／パディングを含むため）。ループのたびに約 0.39 秒の
  余分が入るので、MP4 コンテナ（`.m4a`）で置く（実測: `.m4a` は 60.697 秒＝素材どおり。
  ヘッドレス Chrome で `loadedmetadata` の duration を比較）。`public/_headers` で
  `/sounds/*.m4a` に `Content-Type: audio/mp4` を明示している。
- 音量は変えていないので `audio-engine.js` の `AMBIENCE_GAIN` は 1.0 のまま。
  旧名（`cafe-ambience.mp3`）は `AMBIENCE_ALIASES` で `.m4a` へ読み替える。

## 配信サイズの削減（店内SE を AAC 64kbps へ、2026-12）

`public/sounds/` の 2.4MB のうち 3 分の 2 は環境音、残りが単発SE だった。単発SE は
MP3 96kbps mono、入店のドア 2 音は原本コピーの MP3 256kbps stereo のままだったため、
**同じ音量・同じ長さのままビットレートだけを落とす**方針で作り直した
（`scripts/normalize_sfx.py`）。

| 対象 | 変更 | サイズ |
| --- | --- | --- |
| `cafe-ambience.m4a`（既定の環境音） | AAC-LC 96kbps → **64kbps** mono | 726KB → 489KB |
| 単発SE 28 本（入店ベル含む） | MP3 96kbps → **AAC-LC 64kbps** mono | 704KB → 494KB |
| `door-open.m4a` / `door-close.m4a` | MP3 256kbps stereo → **AAC 128kbps stereo** | 115KB → 59KB |
| `phone-tap.m4a`（合成音） | MP3 96kbps → AAC 64kbps mono | 4KB → 3.5KB |
| `rain-ambience.mp3` / `chatter-ambience.mp3` | 変更なし（既に 64kbps） | 928KB（据え置き） |
| **合計** | | **2,456KB → 1,953KB（−503KB / −20%）** |

- **音量は変えていない**（生成時に -20 / -22 LUFS へ揃える仕組みはそのまま）。旧 mp3 と
  新 .m4a を `loudnorm` で測り直すと差は最大 1.2dB（`zipper-2` の -23.8 → -22.6）、
  大半は 0.5dB 以内なので、`audio-engine.js` の `SFX_GAIN` は据え置き。
- ビットレートは下げても、**コーデックを AAC にしたので MP3 96kbps と同等以上**に聞こえる
  （同じサイズなら AAC の方がノイズ系＝タイピング・紙・足音の高域が潰れにくい）。
  品質を優先したくなったら `scripts/normalize_sfx.py` の `BITRATE["oneshot"]` を
  `"80k"` に上げて `--only <キー> --force` で作り直せばよい（1 本あたり 1.25 倍）。
- 入店のドア 2 音（`door-open` / `door-close`）だけは **ステレオのまま**。素材の左右で
  RMS が 2.6dB / 1.3dB 違っており、モノラル化すると「後ろで閉まった」感じが消える。
  先頭無音・音量・長さも動かさない（`raw_aac` モード＝入店シーケンスの 0.4 秒
  タイミングを変えない）。
- MP4 コンテナ（`.m4a`）なので長さも素材どおり（例: `door-open` は 1.632 秒）。
  生の ADTS（`.aac`）はプリロール／パディングの分だけ長く報告されるため使わない。
  `public/_headers` は `/sounds/*.m4a` に `Content-Type: audio/mp4` を明示している。

## 店内SE（`meta/{slot}.json` の `se[].sound`）

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `chair_pull` | `chair-pull.m4a` | 椅子を引く | `pull-chair.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_put` | `cup-put.m4a` | カップをソーサーに置く | `put-cup-on-saucer.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_put_table` | `cup-put-table.m4a` | カップをテーブルに置く | `put-cup-on-table.mp3` | [Pixabay](https://pixabay.com/) |
| `pour_water` | `pour-water.m4a` | お湯を注ぐ | `Pour Hot Water In Cup.mp3` | [Pixabay](https://pixabay.com/) |
| `page_turn` | `page-turn.m4a` | ページをめくる | `Page flip ( smaller page ).mp3` | [Pixabay](https://pixabay.com/) |
| `typing` | `typing.m4a` | ノート PC のキーボード入力 | `Keyboard Typing Sound Effect.mp3` | [Pixabay](https://pixabay.com/) |
| `phone_tap` | `phone-tap.m4a` | スマートフォンの画面操作（短いタップ 2 回） | 合成音（ffmpeg で生成。44.1kHz mono 64kbps AAC） | 自作（このリポジトリ） |
| `phone_vibrate` | `phone-vibrate.m4a` | スマホの振動 | `mobile phone vibration.mp3` | [Pixabay](https://pixabay.com/) |
| `ice_glass` | `ice-glass.m4a` | 氷がグラスに入る | `Ice Faling into Glass SFX.mp3` | [Pixabay](https://pixabay.com/) |
| `cloth_rustle` | `cloth-rustle.m4a` | 衣擦れ（座り直す・上着を直す） | `Cloth shift.mp3` | [Pixabay](https://pixabay.com/) |
| `cloth_fall` | `cloth-fall.m4a` | 布が落ちる（上着を脱いで膝に置く） | `Cloth Fall.mp3` | [Pixabay](https://pixabay.com/) |
| `footsteps` | `footsteps.m4a` | 足音（退店など） | `Pasos (steps).mp3` | [Pixabay](https://pixabay.com/) |
| `coffee_grinder` | `coffee-grinder.m4a` | 豆を挽く（背景の淹れる音の前半） | `031079_Grannie's old coffee bean mill.mp3` | [Pixabay](https://pixabay.com/) |
| `espresso_machine` | `espresso-machine.m4a` | エスプレッソの抽出（背景の淹れる音の後半） | `Espresso Machine.mp3` | [Pixabay](https://pixabay.com/) |
| `coffee_brew` | `coffee-grinder.m4a` → `espresso-machine.m4a` | 背景でマスターがコーヒーを淹れている（合成キー。ミル→抽出を 6.2 秒あけて鳴らす） | 上記 2 素材 | [Pixabay](https://pixabay.com/) |
| `exit_sequence` | `exit-sequence.m4a` | 退店の一連の音（椅子 → 足音 → ドア開け → ドア閉め。約 8 秒） | `chair-pull.m4a` / `footsteps.m4a` / `door-open.m4a` / `door-close.m4a` を ffmpeg で 2 秒間隔にミックス（椅子・足音は 0.65 倍、ドア 2 音は等倍、モノラル 44.1kHz AAC 64kbps） | [Pixabay](https://pixabay.com/) |

### 2026-12 追加の店内SE

これまで「音源が無い動作」として無音にしていたもの（物を置く・鞄・ファスナー・紙・
スプーン）に専用の音を用意した。`se/` の素材名と配信ファイル名が対応する。

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `put_item` | `put-item.m4a` | 物を置く（スマホ・鍵・本） | `put_item.mp3` | [Pixabay](https://pixabay.com/) |
| `bag_open` | `bag-open.m4a` | 鞄を開ける | `open bag.mp3` | [Pixabay](https://pixabay.com/) |
| `bag_put` | `bag-put.m4a` | 鞄を置く（椅子・床） | `bag_put.mp3` | [Pixabay](https://pixabay.com/) |
| `zipper` | `zipper.m4a`（別テイク `zipper-2.m4a`） | ファスナー（上着・ポーチ） | `zipper.mp3` / `zipper 2.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_stir` | `cup-stir.m4a` | スプーンで混ぜる | `coffeeCupAndSpoon.mp3` | [Pixabay](https://pixabay.com/) |
| `paper_rustle` | `paper-rustle.m4a` | 紙を広げる・包みを開ける | `CRUMPING PAPER.mp3` | [Pixabay](https://pixabay.com/) |

### 2026-12 追加の店内SE（ペン・レジ）

手書き（ノート・手帳・サイン）は「音源が無い動作」として無音にしていたが、字幕だけ
動いて手元が静かなため、筆記音を用意した。`se/` の素材名と配信ファイル名が対応する。

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `pen_write` | `pen-write.m4a`（別テイク `pen-write-2.m4a`） | ペンで書く・サインする | `freesound_community-writingpensignaturepaper-102967.mp3` / `oxidvideos-signature-189086.mp3` | [Pixabay](https://pixabay.com/) |
| `pen_click` | `pen-click.m4a` | ペンを置く・ノックする（0.54 秒の 1 打） | `soundreality-pen-click-411629.mp3` | [Pixabay](https://pixabay.com/) |
| `register_open` | `register-open.m4a` | レジ（会計）を開ける | `register-open.mp3` | [Pixabay](https://pixabay.com/) |

#### `pen-write.m4a` の音量補正（2026-12）

素材は「-33.4 LUFS に対して True Peak -4.9 dBTP」と起伏が大きく、ピーク制限
（`PEAK_CEILING_DB = -3.0`）のため **+1.9 dB しか上げられず、-31.9 LUFS にしか
ならない**（他の店内SEは -20〜-22 LUFS）。そのままだと別テイク（`pen-write-2.m4a`、
-22.6 LUFS）と 9 dB 差が出て、交互に鳴らすと音量が跳ねる。

そこで `scripts/normalize_sfx.py` の `PRE_FILTERS["pen_write"]` で、弱いコンプ
（`acompressor=threshold=-35dB:ratio=4:attack=3:release=130:makeup=8`）で起伏を
ならしてから `alimiter=limit=0.6:level=disabled` でピークだけ抑えている。

| 項目 | 素材（0.25〜2.95 秒） | 正規化後（配信ファイル） |
| --- | --- | --- |
| 長さ | 3.74 秒（筆記は 0.30〜3.14 秒） | 2.95 秒（0.25 秒から切り出し＋0.45 秒フェード） |
| ラウドネス / True Peak | -33.4 LUFS / -4.9 dBTP | -22.7 LUFS / -2.2 dBTP |

- `alimiter` は既定で自動ノーマライズ（`level=1`）するため、`level=disabled` を明示しないと
  音量が 0dBFS まで持ち上がり、ラウドネス測定の意味がなくなる。
- 別テイクは控えめな署名 2 画（配信 1.33 秒）。切り出したまま（0〜1.40 秒）では
  -42.3 LUFS / -23.1 dBTP で、正規化で +20.1 dB 持ち上げて -22.6 LUFS に揃えている
  （`SFX_TAKES` で交互に鳴らす）。

### 別テイク（`SFX_TAKES`）

同じ動作の素材が複数あるときは、キーを増やさず `audio-engine.js` の `SFX_TAKES` に
並べる。鳴らすたびに次のテイクへ進むので、同じ「置く音」が続いても機械的に聞こえない。

| キー | 第 1 テイク（`SFX_FILES`） | 別テイク | 元素材（`se/`） |
| --- | --- | --- | --- |
| `cup_put` | `cup-put.m4a` | `cup-put-2.m4a` | `put-cup-on-saucer.mp3` / `Cup and Saucer 2.mp3` |
| `cup_put_table` | `cup-put-table.m4a` | `cup-put-table-2.m4a` / `mug-put.m4a` | `put-cup-on-table.mp3` / `cup_put_table2.mp3` / `mug hit.mp3` |
| `zipper` | `zipper.m4a` | `zipper-2.m4a` | `zipper.mp3` / `zipper 2.mp3` |
| `pen_write` | `pen-write.m4a` | `pen-write-2.m4a` | `freesound_community-writingpensignaturepaper-102967.mp3` / `oxidvideos-signature-189086.mp3` |

- 別テイクはキーではないため、プロンプトのキー一覧・`SFX_KEYS`（生成契約）には載せない。
  `npm run check:sfxmap` が「別テイクの音源が `public/sounds/` にあり、参照もされている」ことを検証する。
- 0.3〜0.5 秒の「置く・当たる」系（`cup-put-table-2.m4a` / `mug-put.m4a`）は、
  `loudnorm` が短すぎて LUFS を測れない。その場合は `normalize_sfx.py` が
  ピーク基準（`SHORT_CLIP_PEAK_DB = -8 dBFS`）で音量を決める。

- `cup_clink`（素材 `Empty Cup.mp3` の金属音）は試聴で「不快」との指摘があり 2026-12 に廃止し、
  抽出音 `espresso_machine` へ差し替えた。配信済みの古い `meta/*.json` に `cup_clink` が残っていても、
  `audio-engine.js` の `SFX_ALIASES` が `espresso_machine` として鳴らす。

## 共通事項

- 出典元サイト: **https://pixabay.com/**
- ライセンス: Pixabay Content License（https://pixabay.com/service/license-summary/）
- 取得日: 2026-12-04（追加分は 2026-12-09 / ペン・レジは 2026-12-10）
- 形式: 環境音の既定と全店内SE は **AAC-LC / 44.1kHz / mono**（単発SE 64kbps・ループの既定 64kbps、
  ドア 2 音だけ 48kHz stereo 128kbps）。代替の環境音 2 本（`rain` / `chatter`）は MP3 64kbps
  （`scripts/normalize_sfx.py` で生成）
- 音量: 単発SE は -20 LUFS を目標に正規化（ピーク制約で届かない素材は `SFX_GAIN` 側で補正）。

### `scripts/normalize_sfx.py` の処理モード

| モード | 対象 | 先頭の無音 | ビットレート | 備考 |
| --- | --- | --- | --- | --- |
| `oneshot` | 店内SE・足音など | 削る（`silenceremove`） | 64kbps AAC | -20 LUFS / True Peak -3dB へ正規化 |
| `loop` | 環境音（`rain` / `chatter`） | 削る（指定区間を切り出す） | 64kbps MP3 | 前後 1.5 秒フェード |
| `reexport` | 音量を変えない素材 | そのまま | 64kbps | ビットレートだけ落とす |
| `reexport_aac` | 既定の環境音（`cafe-ambience`） | そのまま | 64kbps AAC | 音量・長さを変えず `.m4a` にする |
| `entrance` | 入店ベル（`door-bell`） | **残す** | 64kbps AAC | 入店シーケンスの 0.4 秒タイミングを変えない。`PRE_FILTERS` の音色補正だけを通す |
| `raw_aac` | 入店のドア 2 音（`door-open` / `door-close`） | **残す** | 128kbps AAC（stereo） | `-ac 1` / `-ar 44100` を付けず、チャンネル数・サンプルレート・音量・長さを素材のまま保つ |

- `entrance` / `raw_aac` は `silenceremove` を通さない。入店演出は `audio-engine.js` が
  「0.4 秒後にベル」のような固定タイミングで鳴らすため、先頭を削ると音の出る位置がずれる。
- ラウドネスは `PRE_FILTERS` を通した**後**、モノラルへ落とした**後**の信号で測る
  （ステレオ素材を測ってから `-ac 1` すると 3dB 低く出る）。`raw_aac` はモノラル化しないので
  ステレオのまま測る。

- 備考: Pixabay のライセンスはクレジット表記を必須としていませんが、出典を明示する方針で記載しています。個別の作者名・素材ページ URL は取得時に控えていないため、再配布や差し替えの際に追記してください。

> VOICEVOX の話者名は音声合成のクレジットであり、効果音の出典ではありません。
