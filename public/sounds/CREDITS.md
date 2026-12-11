# 効果音クレジット（`public/sounds/`）

配信用に正規化（`scripts/normalize_sfx.py`）した後のファイル一覧。
原本はリポジトリ直下の `se/`（Git 管理外）に置いている。

## 入店演出

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `door-open.mp3` | 入店：ドアを開ける | `open-door.mp3` | [Pixabay](https://pixabay.com/) |
| `door-bell.mp3` | 入店：ドアベル | `door-bell.mp3` | [Pixabay](https://pixabay.com/) |
| `door-close.mp3` | 入店：ドアが閉まる | `close-door.mp3` | [Pixabay](https://pixabay.com/) |

### `door-bell.mp3` の音色補正（2026-12）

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
  （補正前の値で合わせると 3dB 程度ずれる）。実測 -20.4 LUFS / -8.2 dBTP。

## 環境音（ループ）

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `cafe-ambience.m4a` | 店内のざわめき（既定。AAC） | `environmenat-cafe.AAC` | [Pixabay](https://pixabay.com/) |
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
| コーデック | MP3 64kbps mono | AAC-LC 96kbps mono（MP4 コンテナ） |
| 長さ | 60.70 秒 | 60.70 秒 |
| ラウドネス | -27.5 LUFS / -8.1 dBTP | -27.7 LUFS / -8.1 dBTP |
| 継ぎ目の段差 | 169/32768（末尾が振幅 3000 で切れる） | 2/32768（前後 30〜40ms のフェード） |
| サイズ | 486KB | 743KB |

- 生の ADTS（`.aac`）でも再生自体はできるが、ブラウザは長さを **61.08 秒**として
  扱う（エンコーダのプリロール／パディングを含むため）。ループのたびに約 0.39 秒の
  余分が入るので、MP4 コンテナ（`.m4a`）で置く（実測: `.m4a` は 60.697 秒＝素材どおり。
  ヘッドレス Chrome で `loadedmetadata` の duration を比較）。`public/_headers` で
  `/sounds/*.m4a` に `Content-Type: audio/mp4` を明示している。
- 音量は変えていないので `audio-engine.js` の `AMBIENCE_GAIN` は 1.0 のまま。
  旧名（`cafe-ambience.mp3`）は `AMBIENCE_ALIASES` で `.m4a` へ読み替える。

## 店内SE（`meta/{slot}.json` の `se[].sound`）

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `chair_pull` | `chair-pull.mp3` | 椅子を引く | `pull-chair.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_put` | `cup-put.mp3` | カップをソーサーに置く | `put-cup-on-saucer.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_put_table` | `cup-put-table.mp3` | カップをテーブルに置く | `put-cup-on-table.mp3` | [Pixabay](https://pixabay.com/) |
| `pour_water` | `pour-water.mp3` | お湯を注ぐ | `Pour Hot Water In Cup.mp3` | [Pixabay](https://pixabay.com/) |
| `page_turn` | `page-turn.mp3` | ページをめくる | `Page flip ( smaller page ).mp3` | [Pixabay](https://pixabay.com/) |
| `typing` | `typing.mp3` | ノート PC のキーボード入力 | `Keyboard Typing Sound Effect.mp3` | [Pixabay](https://pixabay.com/) |
| `phone_tap` | `phone-tap.mp3` | スマートフォンの画面操作（短いタップ 2 回） | 合成音（ffmpeg で生成。44.1kHz mono 96kbps） | 自作（このリポジトリ） |
| `phone_vibrate` | `phone-vibrate.mp3` | スマホの振動 | `mobile phone vibration.mp3` | [Pixabay](https://pixabay.com/) |
| `ice_glass` | `ice-glass.mp3` | 氷がグラスに入る | `Ice Faling into Glass SFX.mp3` | [Pixabay](https://pixabay.com/) |
| `cloth_rustle` | `cloth-rustle.mp3` | 衣擦れ（座り直す・上着を直す） | `Cloth shift.mp3` | [Pixabay](https://pixabay.com/) |
| `cloth_fall` | `cloth-fall.mp3` | 布が落ちる（上着を脱いで膝に置く） | `Cloth Fall.mp3` | [Pixabay](https://pixabay.com/) |
| `footsteps` | `footsteps.mp3` | 足音（退店など） | `Pasos (steps).mp3` | [Pixabay](https://pixabay.com/) |
| `coffee_grinder` | `coffee-grinder.mp3` | 豆を挽く（背景の淹れる音の前半） | `031079_Grannie's old coffee bean mill.mp3` | [Pixabay](https://pixabay.com/) |
| `espresso_machine` | `espresso-machine.mp3` | エスプレッソの抽出（背景の淹れる音の後半） | `Espresso Machine.mp3` | [Pixabay](https://pixabay.com/) |
| `coffee_brew` | `coffee-grinder.mp3` → `espresso-machine.mp3` | 背景でマスターがコーヒーを淹れている（合成キー。ミル→抽出を 6.2 秒あけて鳴らす） | 上記 2 素材 | [Pixabay](https://pixabay.com/) |

### 2026-12 追加の店内SE

これまで「音源が無い動作」として無音にしていたもの（物を置く・鞄・ファスナー・紙・
スプーン）に専用の音を用意した。`se/` の素材名と配信ファイル名が対応する。

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `put_item` | `put-item.mp3` | 物を置く（スマホ・鍵・本） | `put_item.mp3` | [Pixabay](https://pixabay.com/) |
| `bag_open` | `bag-open.mp3` | 鞄を開ける | `open bag.mp3` | [Pixabay](https://pixabay.com/) |
| `bag_put` | `bag-put.mp3` | 鞄を置く（椅子・床） | `bag_put.mp3` | [Pixabay](https://pixabay.com/) |
| `zipper` | `zipper.mp3`（別テイク `zipper-2.mp3`） | ファスナー（上着・ポーチ） | `zipper.mp3` / `zipper 2.mp3` | [Pixabay](https://pixabay.com/) |
| `cup_stir` | `cup-stir.mp3` | スプーンで混ぜる | `coffeeCupAndSpoon.mp3` | [Pixabay](https://pixabay.com/) |
| `paper_rustle` | `paper-rustle.mp3` | 紙を広げる・包みを開ける | `CRUMPING PAPER.mp3` | [Pixabay](https://pixabay.com/) |

### 2026-12 追加の店内SE（ペン・レジ）

手書き（ノート・手帳・サイン）は「音源が無い動作」として無音にしていたが、字幕だけ
動いて手元が静かなため、筆記音を用意した。`se/` の素材名と配信ファイル名が対応する。

| キー | 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- | --- |
| `pen_write` | `pen-write.mp3`（別テイク `pen-write-2.mp3`） | ペンで書く・サインする | `freesound_community-writingpensignaturepaper-102967.mp3` / `oxidvideos-signature-189086.mp3` | [Pixabay](https://pixabay.com/) |
| `pen_click` | `pen-click.mp3` | ペンを置く・ノックする（0.54 秒の 1 打） | `soundreality-pen-click-411629.mp3` | [Pixabay](https://pixabay.com/) |
| `register_open` | `register-open.mp3` | レジ（会計）を開ける | `register-open.mp3` | [Pixabay](https://pixabay.com/) |

#### `pen-write.mp3` の音量補正（2026-12）

素材は「-33.4 LUFS に対して True Peak -4.9 dBTP」と起伏が大きく、ピーク制限
（`PEAK_CEILING_DB = -3.0`）のため **+1.9 dB しか上げられず、-31.9 LUFS にしか
ならない**（他の店内SEは -20〜-22 LUFS）。そのままだと別テイク（`pen-write-2.mp3`、
-22.9 LUFS）と 9 dB 差が出て、交互に鳴らすと音量が跳ねる。

そこで `scripts/normalize_sfx.py` の `PRE_FILTERS["pen_write"]` で、弱いコンプ
（`acompressor=threshold=-35dB:ratio=4:attack=3:release=130:makeup=8`）で起伏を
ならしてから `alimiter=limit=0.6:level=disabled` でピークだけ抑えている。

| 項目 | 素材（0.25〜2.95 秒） | 正規化後（配信ファイル） |
| --- | --- | --- |
| 長さ | 3.74 秒（筆記は 0.30〜3.14 秒） | 2.95 秒（0.25 秒から切り出し＋0.45 秒フェード） |
| ラウドネス / True Peak | -33.4 LUFS / -4.9 dBTP | -23.1 LUFS / -3.3 dBTP |

- `alimiter` は既定で自動ノーマライズ（`level=1`）するため、`level=disabled` を明示しないと
  音量が 0dBFS まで持ち上がり、ラウドネス測定の意味がなくなる。
- 別テイクは控えめな署名 2 画（配信 1.33 秒）。切り出したまま（0〜1.40 秒）では
  -42.3 LUFS / -23.1 dBTP で、正規化で +20.1 dB 持ち上げて -22.9 LUFS に揃えている
  （`SFX_TAKES` で交互に鳴らす）。

### 別テイク（`SFX_TAKES`）

同じ動作の素材が複数あるときは、キーを増やさず `audio-engine.js` の `SFX_TAKES` に
並べる。鳴らすたびに次のテイクへ進むので、同じ「置く音」が続いても機械的に聞こえない。

| キー | 第 1 テイク（`SFX_FILES`） | 別テイク | 元素材（`se/`） |
| --- | --- | --- | --- |
| `cup_put` | `cup-put.mp3` | `cup-put-2.mp3` | `put-cup-on-saucer.mp3` / `Cup and Saucer 2.mp3` |
| `cup_put_table` | `cup-put-table.mp3` | `cup-put-table-2.mp3` / `mug-put.mp3` | `put-cup-on-table.mp3` / `cup_put_table2.mp3` / `mug hit.mp3` |
| `zipper` | `zipper.mp3` | `zipper-2.mp3` | `zipper.mp3` / `zipper 2.mp3` |
| `pen_write` | `pen-write.mp3` | `pen-write-2.mp3` | `freesound_community-writingpensignaturepaper-102967.mp3` / `oxidvideos-signature-189086.mp3` |

- 別テイクはキーではないため、プロンプトのキー一覧・`SFX_KEYS`（生成契約）には載せない。
  `npm run check:sfxmap` が「別テイクの音源が `public/sounds/` にあり、参照もされている」ことを検証する。
- 0.3〜0.5 秒の「置く・当たる」系（`cup-put-table-2.mp3` / `mug-put.mp3`）は、
  `loudnorm` が短すぎて LUFS を測れない。その場合は `normalize_sfx.py` が
  ピーク基準（`SHORT_CLIP_PEAK_DB = -8 dBFS`）で音量を決める。

- `cup_clink`（素材 `Empty Cup.mp3` の金属音）は試聴で「不快」との指摘があり 2026-12 に廃止し、
  抽出音 `espresso_machine` へ差し替えた。配信済みの古い `meta/*.json` に `cup_clink` が残っていても、
  `audio-engine.js` の `SFX_ALIASES` が `espresso_machine` として鳴らす。

## 共通事項

- 出典元サイト: **https://pixabay.com/**
- ライセンス: Pixabay Content License（https://pixabay.com/service/license-summary/）
- 取得日: 2026-12-04（追加分は 2026-12-09 / ペン・レジは 2026-12-10）
- 形式: MP3 / 44.1kHz / mono / 単発SE 96kbps・ループ 64kbps（`scripts/normalize_sfx.py` で生成）
- 音量: 単発SE は -20 LUFS を目標に正規化（ピーク制約で届かない素材は `SFX_GAIN` 側で補正）。

### `scripts/normalize_sfx.py` の処理モード

| モード | 対象 | 先頭の無音 | ビットレート | 備考 |
| --- | --- | --- | --- | --- |
| `oneshot` | 店内SE・足音など | 削る（`silenceremove`） | 96kbps | -20 LUFS / True Peak -3dB へ正規化 |
| `loop` | 環境音 | 削る（指定区間を切り出す） | 64kbps | 前後 1.5 秒フェード |
| `reexport` | 音量を変えない素材 | そのまま | 64kbps | ビットレートだけ落とす |
| `entrance` | 入店3点（door-open / door-bell / door-close） | **残す** | 96kbps | 入店シーケンスの 0.4 秒タイミングを変えない。`PRE_FILTERS` の音色補正だけを通す |

- `entrance` は `silenceremove` を通さない。入店演出は `audio-engine.js` が
  「0.4 秒後にベル」のような固定タイミングで鳴らすため、先頭を削ると音の出る位置がずれる。
- ラウドネスは `PRE_FILTERS` を通した**後**、モノラルへ落とした**後**の信号で測る
  （ステレオ素材を測ってから `-ac 1` すると 3dB 低く出る）。

- 備考: Pixabay のライセンスはクレジット表記を必須としていませんが、出典を明示する方針で記載しています。個別の作者名・素材ページ URL は取得時に控えていないため、再配布や差し替えの際に追記してください。

> VOICEVOX の話者名は音声合成のクレジットであり、効果音の出典ではありません。
