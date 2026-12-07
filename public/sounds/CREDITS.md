# 効果音クレジット（`public/sounds/`）

配信用に正規化（`scripts/normalize_sfx.py`）した後のファイル一覧。
原本はリポジトリ直下の `se/`（Git 管理外）に置いている。

## 入店演出

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `door-open.mp3` | 入店：ドアを開ける | `open-door.mp3` | [Pixabay](https://pixabay.com/) |
| `door-bell.mp3` | 入店：ドアベル | `door-bell.mp3` | [Pixabay](https://pixabay.com/) |
| `door-close.mp3` | 入店：ドアが閉まる | `close-door.mp3` | [Pixabay](https://pixabay.com/) |

## 環境音（ループ）

| 配信ファイル | 用途 | 元素材（`se/`） | 出典 |
| --- | --- | --- | --- |
| `cafe-ambience.mp3` | 店内のざわめき（既定） | `environmenat-cafe.mp3` | [Pixabay](https://pixabay.com/) |
| `rain-ambience.mp3` | 雨の環境音（`/api/current` の `ambienceUrl` で切替） | `dragon-studio-relaxing-rain-444802.mp3` | [Pixabay](https://pixabay.com/) |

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

- `cup_clink`（素材 `Empty Cup.mp3` の金属音）は試聴で「不快」との指摘があり 2026-12 に廃止し、
  抽出音 `espresso_machine` へ差し替えた。配信済みの古い `meta/*.json` に `cup_clink` が残っていても、
  `audio-engine.js` の `SFX_ALIASES` が `espresso_machine` として鳴らす。

## 共通事項

- 出典元サイト: **https://pixabay.com/**
- ライセンス: Pixabay Content License（https://pixabay.com/service/license-summary/）
- 取得日: 2026-12-04
- 形式: MP3 / 44.1kHz / mono / 単発SE 96kbps・ループ 64kbps（`scripts/normalize_sfx.py` で生成）
- 音量: 単発SE は -20 LUFS を目標に正規化（ピーク制約で届かない素材は `SFX_GAIN` 側で補正）。
- 備考: Pixabay のライセンスはクレジット表記を必須としていませんが、出典を明示する方針で記載しています。個別の作者名・素材ページ URL は取得時に控えていないため、再配布や差し替えの際に追記してください。

> VOICEVOX の話者名は音声合成のクレジットであり、効果音の出典ではありません。
