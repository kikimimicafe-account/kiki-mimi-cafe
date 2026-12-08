# KIKI-MIMI — 聞き耳カフェ メアリー

隣の席の他愛ない会話を 24 時間聴ける、作業用 BGM 型の Web プレイヤー。
Cloudflare（Pages / D1 / R2）＋ GitHub Actions ＋ Gemini API ＋ VOICEVOX で、**無料枠のみ**で 24/7 稼働する構成です。

- 公開 URL: `https://kikimimi.lifewarelab.com`（準備中）
- 完全無料・サーバーレス（自宅 PC を使わない）

## 仕組み

1. GitHub Actions が毎時、次の正時枠の会話脚本を生成（Gemini）
2. VOICEVOX（Docker / CPU）で音声合成し、MP3 を R2 へ、台本（セリフ・SE・sceneNote）を D1 `slot_scripts` と R2 `meta/` `logs/` へ保存
3. Cloudflare Pages Functions が「現在の枠」を配信（音声・字幕・PR 表記）
4. ブラウザは「席に着く」を押すと入店演出（ドア・ベル・環境音）のあと、枠内の途中から疑似ライブ再生
5. 画面の時計は **日本時間（JST）固定**（端末のタイムゾーンは参照しない）。日本語版のみの配信なので、海外からアクセスしても枠（JST の正時）とズレない

```text
kikimimi/
├── public/                     # プレイヤー（静的配信）
│   ├── index.html
│   ├── js/audio-engine.js      # 入店演出・3トラック制御
│   ├── js/notice-time.js       # 準備中・停止中の告知（次に開く時刻・カウントダウン）の純関数
│   ├── js/app.js               # 状態遷移・字幕・設定
│   └── sounds/                 # 効果音素材（出典は CREDITS.md）
├── functions/
│   ├── _middleware.ts          # クローズドテスト保護（本番ホスト以外は noindex）
│   ├── robots.txt.ts           # GET /robots.txt（本番ホストのみ Allow）
│   ├── api/current.ts          # GET /api/current（公開）
│   ├── api/media/[[path]].ts   # GET /api/media/*（R2 中継・Range 対応）
│   ├── internal/next-slot-config.ts  # POST /internal/next-slot-config（Bearer）
│   ├── internal/save-script.ts       # POST /internal/save-script（Bearer・台本を D1/R2 へ保存）
│   ├── internal/slot-script.ts       # POST /internal/slot-script（Bearer・台本の読み出し＝音声復元用）
│   └── internal/complete-slot.ts     # POST /internal/complete-slot（Bearer）
├── schema.sql                  # D1 スキーマ（DDL のみ）
├── seed.example.sql            # 初期データのテンプレート（値は空）
├── scripts/
│   ├── generate.py             # 1枠の生成（Gemini → VOICEVOX → R2/D1）。--rebuild で音声復元
│   ├── gen_pages.py            # about / terms / privacy / disclaimer の生成
│   ├── asset_versions.py       # HTML が読む JS に内容ハッシュ ?v= を付け、効果音の SOUND_VERSION も更新＝npm run assets:stamp
│   ├── check_audio_recovery.mjs  # メディアエラーからの復旧（位置復元・リトライ上限）＝npm run check:audio
│   ├── check_clock.mjs           # 画面の時計が JST 固定か（端末 TZ 非依存か）を検証＝npm run check:clock
│   ├── check_layout.mjs          # 字幕と「隣のテーブル」の位置（点灯と現在行を近づける）＝npm run check:layout
│   ├── check_media_headers.mjs   # /api/media のヘッダ契約（音声に 304 を返さない）＝npm run check:media
│   ├── check_mute.mjs            # ミュート／解除（音量だけ 0・再生は止めない・消音中の見せ方）＝npm run check:mute
│   ├── check_notice.mjs          # 準備中・停止中の告知（次に開く時刻・カウントダウン）＝npm run check:notice
│   ├── check_scenario_quality.py # 読み辞書・季節語・sceneNote 類似度のセルフテスト＝npm run check:quality
│   ├── audit_readings.py         # VOICEVOX のモーラと読み辞書を照合し誤読候補を出す＝npm run check:readings / ユーザー辞書の書き出し＝npm run readings:export
│   ├── check_sfx_map.mjs         # 効果音のキー・音源・生成契約・プロンプトの一致＝npm run check:sfxmap
│   ├── check_sfx_playback.mjs    # 合成キー（coffee_brew）・旧キー・アンロック競合・途中入店のシーク＝npm run check:sfx
│   ├── check_schedule.mjs        # 字幕・効果音の進行（背面タブでの取りこぼし）＝npm run check:schedule
│   ├── check_timeline.py         # 実測長での t 引き直し・速さ/会話量の判定を検証＝npm run check:timeline
│   ├── scenario_quality.py       # 読み辞書・季節語・sceneNote の重複判定（generate/validate で共有）
│   ├── r2_lifecycle.py         # R2 の自動削除ルール（容量対策）の確認・適用
│   ├── normalize_sfx.py        # se/ の生素材を public/sounds/ 用に正規化
│   └── validate_meta.py        # meta/{slot}.json の契約チェック（NG ワード・属性・効果音キー・季節/電話）
├── wrangler.toml.example       # Pages 設定テンプレート（実体の wrangler.toml は .env から生成・Git 管理外）
└── .env.example                # ローカル/生成バッチ用の環境変数テンプレート
```

## 効果音の追加・差し替え

Pixabay から取得した生素材はリポジトリ直下の `se/`（Git 管理外）に置き、
配信用のファイルだけを `public/sounds/` に生成します（ffmpeg が必要）。

```bash
npm run sfx:normalize                 # 未生成のものだけ変換
npm run sfx:normalize -- --force      # 全部作り直す
npm run sfx:normalize -- --only cup_put chair_pull
```

変換後は `public/js/audio-engine.js` の `SFX_FILES`（キー → ファイル名）と
`SFX_GAIN`（音量補正）に追記してください。キー一覧は `/internal/next-slot-config`
の `metaContract.soundKeys` として生成側にも渡されます。

複数の素材を決まった順番で鳴らす場合は `SFX_SEQUENCES` に合成キーを足します
（例: `coffee_brew` = ミル → エスプレッソ。「背景でマスターがコーヒーを淹れている」）。
合成キーは `functions/_lib/sfx.ts` の `SFX_KEYS` にも足すと、シナリオ側の
`sound` として指定できるようになります。キー・ファイル・プロンプトの対応が
ずれていないかは `npm run check:sfxmap` で検証できます。

### 効果音が鳴らないとき

| 症状 | 原因 | 対策（実装済み） |
|---|---|---|
| 字幕に `* 椅子を引く音 *` は出るが音がしない | `sound` のキーが `SFX_FILES` に無い／音源が 404 | 未定義キーは `console.warn`（`[kiki-mimi] 効果音を読み込めませんでした: …`）で分かる。`npm run check:sfxmap` がキーと音源の突き合わせを検証 |
| 入店直後のドア音が鳴らないことがある | `unlock()`（自動再生の解除）の後片付けが、同じタップで始まった再生を止めていた | 音源ごとの世代番号（`_playTokens`）で、本物の再生が始まっていたら後片付けしない（`npm run check:sfx`） |
| 背面タブ（別アプリを見ている間）だけ効果音が減る | ブラウザが `setInterval` を 1 秒〜1 分に間引き、その飛んだ分をまとめて捨てていた（効果音はセリフの 0.45 秒前にある） | 効果音は 3 秒まで遅れても鳴らし、それ以上遅れた分だけ捨てる（`nextIndexAfterGap` / `npm run check:schedule`）。ただし tick が間引かれたときだけで、音声へ寄せ直して位置が飛んだ直後は鳴らさない（`SFX_THROTTLE_GAP_MS`） |
| 途中入店・再入店で字幕と音声がずれる／効果音が突然鳴る | 同じ枠の音声を「読み込み済み」と判断してシークし直さず、字幕の基準（`startOffsetSec`）だけが進んでいた（席を立っていた時間・開店待ちの時間・休止明けのぶん） | `setDialogueSource()` は同じ URL でも基準が 1 秒以上進んでいればシークし直す（`DIALOGUE_RESYNC_TOLERANCE_SEC`）。入店時は入店演出の裏で `/api/current` を取り直してから字幕を始める（`npm run check:sfx`） |
| 特定の効果音がいつまでも出てこない | シナリオが同じ音（`cup_put` 等）に偏っている | プロンプトで動作音の分散を指示し、`validate_meta.py` が偏り・密度・背景の淹れる音の有無を警告 |
| ミュートボタンを押しても色が変わらない | 状態を Tailwind のクラス名（`bg-primary` 等）の付け替えで表していたため、CDN が生成するクラスの順番に負けていた | 状態を `aria-pressed` に持たせ、`index.html` の `<style>` が `#btn-mute-stream[aria-pressed="true"]` で色を固定する（`npm run check:mute` が検証） |
| PC の再生／一時停止キーで音だけ消えて字幕が進む | ブラウザが MediaSession 経由で `<audio>` を直接 `pause` させ、アプリの状態が変わらなかった | キーを `pause`→「席を立つ」・`play`→「席に着く」に割り当てる（`runMediaAction`）。外側から止められた `pause` も `onExternalPause` 経由で「席を立つ」に読み替える |
| 準備中の画面でドアの音だけして会話が無い／音声が無いのに字幕だけ進む | `/api/current` は `broadcast_logs.status='done'` で `live` を返すが、生成直後・R2 への反映待ちで mp3 がまだ 404 のことがある（自動で入り直すたびにドアの音だけ鳴り、字幕は壁時計で進む） | `audio.probeDialogue()` で実際の読み込みを確かめ、読み直しても駄目なときは告知（準備中）へ戻す。復帰も音声が読めるまで入店演出を鳴らさない（`confirmDialogueAudio` / `resumeAfterNotice`）。枠の途中で読めなくなったら `onDialogueUnavailable` で同じ扱い |

### コンソールに注意書きが出るとき

| 表示 | 意味 | 対処 |
|---|---|---|
| `cdn.tailwindcss.com should not be used in production. …` | **Tailwind 公式 CDN 版が出す注意書き**。このサイトはビルド無しの静的サイトなので CDN 版を意図的に使っている（`<script id="tailwind-config">` の設定を CDN がその場で適用する）。表示・動作への影響は無い | 消すには CSS をビルドして配信する（`tailwindcss@3` ＋ `@tailwindcss/forms` / `@tailwindcss/container-queries` を入れて `public/css` を生成し、5 ページの `<script src=cdn…>` を `<link>` に差し替え、`pages:deploy` にビルドを挟む）。それ以外に警告だけを消す方法は無い（開発者向けの通知なので、そのままでも実害は無い） |
| `[kiki-mimi] /api/current を取得できませんでした。フォールバックで再生します` | `/api/current` が一時的に取れない（通信断・429）。モックの会話で再生を続ける | 自動で復帰する（次の見直しで本番の枠へ戻る）。429 は「待て」の合図なのでエラー画面にはしない |
| `[kiki-mimi] 会話音声を読み込めませんでした（準備中の案内へ戻して取り直します）` | `audio/{slot}.mp3` が 404、または読み直しても復旧しなかった | プレイヤーは告知（準備中）へ戻して 60 秒ごとに取り直す。R2 のオブジェクトと `broadcast_logs` の `status` / `r2_mp3_key` を確認する |

## 一時停止をやめてミュートにした理由

24/7 のライブ配信では「一時停止」がユーザーの期待とズレます。止めている間も店内の
会話は進むため、再開すると話が飛び、字幕と音声の位置も合いません。そこで画面の
ボタンは **ミュート**（音量だけ 0・再生は止めない）に差し替えました。

| 操作 | 動き |
|---|---|
| ミュート | 会話・環境音・効果音の音量を 0 にする。字幕と会話は進み続ける |
| ミュート解除 | いま流れている会話の位置からそのまま聞こえる（話が飛ばない） |
| ミュート中に効果音の時刻が来た | 鳴らさない（解除後に遅れて鳴ることもない） |

- 状態は端末内（`localStorage`）に保存し、再入店・再読み込みでも引き継ぎます。
- 字幕の進行はミュートで止めません（`tick()` はミュートを見ない）。戻ったときに
  置いていかれる感覚がなく、聞き耳の「意識を向ければ会話、逸らせば生活音」を保てます。
- 枠が切り替わって音声 URL が変わったときは、`audio.resumeTracks()` で現在位置から
  鳴らし直します（`<audio>` は `src` の差し替えだけでは再生が始まらないため）。
- 長い離席・休止明けで音声が古い位置のままになる問題は、入店時に `/api/current` を
  取り直して `setDialogueSource()` がシークし直すことで防いでいます。
- 挙動は `npm run check:mute` で固定しています。

### ミュート中だと分かる見せ方

「音が出ない＝壊れた」と受け取られないよう、消音中は **3 か所** で示します。

| 場所 | 消音していないとき | 消音中 |
|---|---|---|
| ミュートボタン | `volume_up` ＋「ミュート」＋小型スイッチが**左**（地の色） | `volume_off` ＋「ミュート中」＋スイッチが**右**（ブランド色で塗りつぶし） |
| 字幕の一番下（帯） | 出さない | 「消音中です ・ タップで音を出します」（帯自体も押せる） |
| 音量の要約 | `会話音声 80% ・ 環境音・効果音 30%` | `消音中 ・ 音が出ません`（ブランド色） |

- 色は **`aria-pressed` を CSS の条件にしています**（`#btn-mute-stream[aria-pressed="true"]`）。
  以前はクラス名（`bg-primary` 等）を付け替えていましたが、Tailwind CDN が生成する
  クラスの順番に左右され、**押しても色が変わらないことがありました**。状態は属性 1 つに
  持たせ、`index.html` の `<style>` で色を固定しています（`npm run check:mute` で固定）。
- 小型スイッチ（`#mute-switch` / `#mute-knob`）は左＝音が出る・右＝消音中。色だけでなく
  **位置**でも分かるようにしています（色覚に依存しません）。
- 入店前（着席していない）でもミュートは切り替えられます。入店前画面のトグルと同じく
  「先に決めておく」操作を許し、押しても何も起きないボタンにしないためです
  （音そのものは着席時に反映されます）。
- 帯は `#mute-banner`（`absolute` ＋ `bottom-0`）。**高さを持たない**ので、出し入れで
  字幕の枠が動きません。最新のセリフは字幕の一番上に出るため、帯は下端に置いて最新行を
  隠さないようにしています（重なるのはいちばん古い履歴の行だけ）。
- 帯を出すのは「着席中かつ音が出せる（休止中はミュートボタンが無効）とき」だけです。
- 読み上げ名も状態で変えます（`aria-pressed` ＋ `aria-label`＝「音を出す（現在は消音中）」）。
- 見せ方は `npm run check:mute` で固定しています。

### PC のメディアキー（再生／一時停止・ミュート）

PC のキーボードにある再生／一時停止キーは、ブラウザが `<audio>` を直接 `pause` させる
ことがあります。そのままだと **音だけ止まって字幕は進む**状態になり、アプリの状態と
ズレます。そこでキーをアプリの操作に割り当てています。

| キー | 動き |
|---|---|
| 一時停止／停止（`MediaPlayPause`・`MediaStop`／MediaSession の `pause`・`stop`） | **「席を立つ」**（音を止めて入店前の画面へ戻る） |
| 再生（`MediaPlayPause`／MediaSession の `play`） | **「席に着く」**（入店前なら着席し直す） |
| ミュート（`AudioVolumeMute` を `keydown` で渡す環境のみ） | ミュートの切り替え |

- MediaSession の操作は `navigator.mediaSession.setActionHandler` で受けます
  （`play` / `pause` / `stop`）。OS の再生パネルにアプリ名（`MediaMetadata`）も出します。
- 同じキーが `keydown` と MediaSession の**両方**で届く環境があるため、同じ操作の
  300ms 以内の重複は捨てます（`MEDIA_ACTION_GUARD_MS`。入店・退席が二重に走らないように）。
- 端末のイヤホン操作などで **外側から止められた** `pause` も「席を立つ」に読み替えます
  （`audio-engine.js` の `onExternalPause`）。自分で止めた `pause`（席を立つ・休止・
  音源の差し替え・フェードの後片付け）と区別するため、止めた瞬間に印（`_pauseMarks`）を
  積み、印の無い `pause` だけを外側とみなします。さらに、**再生位置が 0 のまま**の
  `pause`（`src` を入れた直後にブラウザが投げる暗黙の停止）と、**音源の差し替え直後**
  （`SOURCE_CHANGE_GUARD_MS`＝1.5 秒）の `pause` は外側扱いしません。ここを見落とすと、
  入店した瞬間に「席を立つ」が走って入店前画面へ戻ってしまいます。
- **OS が握っている音量ミュートキー**（Windows の音量 0 など）は Web からは取れません。
  その場合は画面のミュートボタン（および上記のとおり再生／一時停止キー＝席を立つ）を
  使ってください。


### 字幕の行数と高さ（画面が伸び縮みしない理由）

字幕は **「最新の 1 行 ＋ 履歴（枠に収まるだけ）」を上から下へ積む**形です。最新のセリフを
ヘッダー（隣のテーブル）の直下に置き、古い行ほど下へ積み重ね、**空いた高さいっぱいまで
下へ伸ばします**（履歴の行数を固定しない）。理由は、行数や行の長さで枠の高さが変わると、
読んでいる最中に行が上下に動いて視線が外れるためです。

| 要素 | 動き |
|---|---|
| `#subtitle-stage` | `absolute`（`inset-x-gutter-lg top-gutter-md bottom-gutter-md`）＋ `flex flex-col`。**高さを持たない**ので内容でカード（100svh）が伸びない |
| `#subtitle-current` | 最新の 1 行。内容の高さ（`shrink-0`）で、長すぎるときだけ `max-h-full` + `overflow-hidden` で切る |
| `#subtitle-history` | `flex-1 min-h-0` の縦積み。保持している行（最大 `HISTORY_MAX_ROWS`=20 行）を**全部描き**、行は `shrink-0` で内容の高さ（34〜52px）、枠に収まらない古い行は下端のフェード（`mask-image`・56px）で切る |
| `<main>` | `flex-1 min-h-[120px]` + `overflow-hidden`。内容でカード（100svh）が伸びない |

- 行の高さは内容（名前 14px ＋ 本文 最大 2 行 = 38px）で決まるので、古い行が増えても上の新しい行は動きません。
  スロットを `fr` で等分していた頃は、行が 1 行ぶんの高さに満たない画面で文字が半端に
  見切れていたため、内容の高さで積む形にしました。
- 履歴の行数を 4 行で打ち切ると画面下が空くため、**保持している行をすべて描いて枠の
  高さいっぱいまで伸ばし**、入りきらない古い行だけを下端で切ります（4 行固定に戻さない）。
- 履歴は現在行を写さず、**役柄（10px）と本文（13px・`line-clamp-2` で最大 2 行）を
  別の行に分けて**描き直します。同じ行に並べると 10px の名前と 13px の本文がひと続きの
  文に見え、誰のセリフか目で追えないためです（`：` で区切るだけでは足りませんでした）。
  写すと 17px のまま入って溢れ、行が動いてしまいます。
- 濃さは新しい行ほど濃く（0.88 から 0.06 ずつ薄くし、下限 0.34）、下＝古い行ほど薄くなります。
  （以前は 0.14 ずつ・下限 0.2 で、3 行目で早くも読めなくなっていました＝「グラデーションが急」との指摘）
- 履歴全体は `aria-hidden="true"`（`aria-live` が履歴を読み直さず、**新しい行だけ** を
  読み上げます）。
- 小型端末（320×568 など）や PR バッジ + 4 人の混雑時は、字幕の枠が 240px を切ると
  潰れた履歴を見せず履歴ごと畳み（`@container`）、さらに 160px を切るときは最新行を
  一段小さい字（15px）にして、行の途中で切れないようにしています。
- 以前は履歴 10 件を `flex-col-reverse` + `justify-between` で可変に並べていたため、
  行が増えるたびに間隔が変わり、画面が伸び縮みして見えました。
- レイアウトは `npm run check:layout` で固定しています。

### 字幕と音声のどちらを基準にするか

**音声を基準にします**（字幕が音声に合わせる）。字幕の表示位置を基準に音声をシークすると、
読み込み待ち・バッファリングのたびに音声が飛び、会話が途切れて聞こえます。現在は

- 音声が鳴っている間: `currentTime - startOffsetSec` を字幕の位置として使う（200ms ごと）
- 音声が無い・読み込み前: 壁時計（`posMs`）で進める（ミュート中も音声は鳴っているので 1 行目のまま）
- 音声との差が 900ms を超えたら、字幕の基準を音声へ寄せ直す（`AUDIO_DRIFT_TOLERANCE_MS`）

という順で、**音声が使えるときは音声が正**、使えないときだけ時計で補います。
字幕を先に進めて音声を後から合わせる方式にすると、外部要因（回線・端末の負荷）で
音が飛ぶたびに会話が不自然に切れるため、採用していません。

### 枠の終わり際（会話のループと、次の枠までの無言）

枠（毎時 00 分〜）の最後まで再生し終えたあと、次の枠が始まるまでの見せ方を固定しています。
「終わり際に同じ会話がもう一度流れる」「枠の変わり目で 1 分ほど無言になる」の再発防止です。

| 症状 | 原因 | 対策（`app.js`） |
|---|---|---|
| 終わり際に会話が最初から流れ直す | 枠の境目で `/api/current` の応答が前後し、同じ枠を古い `startOffsetSec` 付きで受け取り直す／`ended` の `<audio>` を `play()` するとブラウザが先頭から鳴らし直す | 同じ枠の再受信では字幕を作り直さず音声だけ合わせ直す（`state.scheduleSlot`）。古い枠の応答（`payload.slot < state.scheduleSlot`）は捨てる。終端では `play()` しない（`_dialogueAtEnd()`）。大きく巻き戻すシークは無視（`DIALOGUE_REWIND_GUARD_SEC`） |
| 枠の変わり目で 1 分ほど無言になる | イベントを使い切ったあと 60 秒おきにしか次の枠を見に行かなかった | 次の枠の開始時刻（`/api/current` の `nextSlot`、無ければ毎時 00 分）に合わせて待ち、越えたら 10 秒おきに取り直す（`slotWaitDelayMs()`） |

- 会話が尽きたあとは最後の字幕と環境音をそのまま残し、枠が変わり次第 **枠頭から** 再開します
  （`sceneNote` → 最初のセリフの順）。
- セルフテストは `npm run check:schedule` と `npm run check:sfx`（`check_audio_recovery.mjs`）。

## シナリオ JSON の検証

生成した `meta/{slot}.json` は、配信前に `scripts/validate_meta.py` で機械チェックできます
（`sceneNote` の長さ・`attributes` の統一・`speaker_id` の妥当性・効果音キー・NG ワード）。

```bash
python scripts/validate_meta.py --meta .tmp/meta.json --ng-words-file seed/ng_words.json
python scripts/validate_meta.py --meta .tmp/meta.json --ng-words "差別,ヘイト,死ね" --strict
python scripts/validate_meta.py --meta .tmp/meta.json --min-lines 78   # 1時間枠の行数下限を警告
python scripts/validate_meta.py --meta .tmp/meta.json \
  --cast-gender young_man=male,plain_woman=female   # 属性名と性別の食い違いを警告
python scripts/validate_meta.py --meta .tmp/meta.json --phone   # 1人（電話）枠として屋内SEを警告
```

終了コードは 0（OK）/ 1（契約違反）/ 2（入力エラー）。有効な効果音キーは
`audio-engine.js` の `SFX_FILES` から自動で読み取ります。

構成の見張り（すべて**警告**。`--strict` で NG にできます）:

| 警告 | 内容 |
|---|---|
| 退場の効果音のあとにセリフ | `chair_pull` / `door_open` / `door_close` が枠の終盤（85% 以降）に鳴ったあと会話が続く |
| 枠の途中で退店 | `door_open` / `door_close` が枠の 8〜90% に鳴る（全員退店は最後の 1 回だけ。15 分チャンクの境目で場面を完結させない） |
| 退店後に店の外の描写 | 途中の退店から 60 秒以内に「外の風」「帰り道」「駅まで」など（聞き手は店内の席にいる） |
| 店内 BGM を話題にしている | 「店内のBGM」「有線」「音楽が流れ」など（実際には流していない） |
| 括弧書きが残っている | `（ドアが開く）` や `積読（つんどく）` のような演出・読み（TTS がそのまま読む） |
| 動作に合わない効果音 | 手書き・メモに `typing`、スマホに `typing` など。**音源が無い動作は効果音を置かない（無音）**。ある音に当てはまれば差し替え（スマホ → `phone_tap`） |
| 誤字脱字の疑い | 同じ語の二重（「今日は今日は」）・句読点の連続（「、、」「。。」）・文末の読点・括弧の開閉不一致・助詞の重複（「をを」）。**文法の崩れ**（「かもしれないだけど」＝接続の重なり、「ペースが忘れた」＝無生物を「が」で受ける）も拾う。畳語（いろいろ・ますます）と話し言葉の省略は拾わない |
| 同じ語の繰り返し | 15 分の窓で同じ内容語（漢字・カタカナ）が 8 行以上、または枠全体で 20 行以上かつ内容語を含む行の 6% 以上（同じ話題を引き延ばしている） |
| 枠の終わりを「……」で埋めている | 最後の 90 秒に「……」だけの行がある／末尾が「……。」（残り時間を記号で埋めない） |
| 退店した組が会話を再開 | ドア音の前後に別れの挨拶があり、`present` の顔ぶれが変わらないまま会話が続く（同じ枠で再入店させない） |
| 人が入れ替わるのに音が無い | `present` が増減する行の前後 30 秒に動作の音（入店は `door_bell`/`door_open`、退席は `chair_pull`）が無い。**組が丸ごと入れ替わるときは入店の音だけ**を認める（椅子だけでは別の組だと分からない）。ログは件数と `t` だけ |
| 「……」が多い | 記号だけの行が 1 時間 10 行超、または 2 行以上連続（「……」だけの行は**音声合成せず無音**を置く） |
| 同じ一文の繰り返し | 記号を除いて同じ台詞が 3 回以上（別れの挨拶ループ。生成ログは回数と `t` だけ・日次レポートは 12 文字までの抜粋付き） |
| 別れの挨拶の使い回し | 「お疲れ様」「おやすみなさい」「失礼します」などが同じ挨拶で 4 回超、または 1 時間あたり合計 10 回超（`おやすみなさい` ⊃ `おやすみ` は長い方だけで数える） |
| 話題の切り替えが定型句 | 「そういえば」などが 1 時間あたり 8 回超（毎回同じ運びに聞こえる） |
| 切り替えの前に「間」が無い | 話題（「そういえば」等が**行頭**に来る行）や `present` の入れ替えの直前に「……」だけの行が 2 行未満で、効果音も無い（唐突な切り替え）。生成側は `ensure_switch_pauses()` が「……。」を 1 枠 8 行まで自動で差し込む |
| 同じ組が居続ける | `present` の顔ぶれが変わらないまま 20 分超（1 枠 1 組のままだと中盤が間延びする）。組の入れ替えは 1 枠 2〜3 回（15〜25 分ごと） |
| 無言が長すぎる | 隣り合う行の間隔が 2 分超（20〜120 秒は生成側が店内の気配の効果音で埋め、2 分以上は 1 枠 3 本までショートエピソードを差し込む。それでも残った箇所を警告） |
| ドアの開閉が同時 | `door_open` と `door_close` が 1.5 秒以内に鳴る（開いてすぐ閉じた＝人来た情報として矛盾する） |
| 隙間埋めに状態を変える音 | `role: "ambience"` の効果音に `door_open` / `door_bell` / `chair_pull` / `footsteps` が入っている（入退店の情報になるので環境音だけにする） |
| 1人（電話）に屋内SE | `--phone` のとき `cup_put` / `page_turn` / `chair_pull` など屋外で鳴らない音が入っている |
| 1人（電話）の通話手がかり不足 | `--phone` のとき冒頭 10 行に「もしもし」「電話」などが無い（独り言に聞こえる） |
| 店内の枠に屋外の情景 | 信号・横断歩道・交差点・駅前・電車の音・街路樹・帰り道・「窓の外を眺め」など（窓の外は雨・灯り・人の気配まで） |
| 地の文がセリフに混ざる | 「冷たい空気が入ってくる。」「遠くで電車の音が聞こえる。」のような情景描写（終助詞・一人称の無い短い行だけを拾う。情景は `sceneNote` にだけ書く） |
| 身体接触（べたべたした退店） | 「肩を叩く」「手を握る」「腕を組む」「ハグ」など。聞き手は隣の席で、音のしない接触は字幕だけで浮く |
| 約束の時期が食い違う | 10 分以内に「週末にまた来よう」と「来週も来よう」が並ぶ（同じ会話では時期を 1 つに決める） |
| 効果音の説明が制作側の言葉 | `se[].label` に「背景音」「環境音」「BGM」（字幕に `* … *` でそのまま出る） |
| 廃止キーが残っている | `cup_clink` など旧キー（フロントは `SFX_ALIASES` で鳴らすが、台本は現行キーに直す） |
| sceneNote が定番の言い回し | 「静かなカフェ」「温かい飲み物」「冬の朝」「年の瀬」「ぼんやり」「穏やかな」「窓際」が入っている |
| 季節語が多すぎる | 1 時間あたり 50 語超、または「温かい飲み物」が 4 行以上（季節を話題の主役にしない） |
| 効果音がセリフから離れている | 鳴った前後 8 秒にセリフが無い（「鳴ったら誰かが反応する」形にする。背景の `coffee_brew` は対象外） |
| 効果音の密度 | 1 時間あたり 20〜60 個の範囲外（少ないと「静かすぎる」、多いと耳につく） |
| 効果音の偏り | 同じ音が SE 全体の 35% 超（`cup_put` ばかり等） |
| 背景の淹れる音が無い | `coffee_brew`（ミル → エスプレッソ）が 0 回、または 1 時間あたり 3 回未満 |
| 相槌が3回続く | 「うん」「はい」などだけの行が 3 連続（単調に聞こえる） |
| 「……」が足りない | 記号だけの行（間）が 3 行未満 |
| 「お会計」が早い | 会計・退場の宣言が枠の 90% より前にある |
| 話題の使い回し | `充電` / `積読` / `肉まん` / `おでん` / `歩幅` / `コンビニ` が 1 枠で 3 行以上（`--repeat-topics` で変更可） |

生成側（`scripts/generate.py`）はこれに加えて、直近 12 枠の `sceneNote` と似すぎているとき
（文字 2-gram の類似度 0.62 以上）に `[WARN] scene_note similar=...` を出します
（本文はログに出さず、件数・類似度だけ）。

## シナリオの構成ルール（プロンプト側）

`scripts/generate.py` は D1 の `base_prompt` に加えて、毎回次のブロックを足します
（D1 を触らずにリポジトリで版管理する＝差分が見える）。

- **【この枠の設計】** 台詞より先に「関係・きっかけ・山場・退場」を決めさせる（逆算構成）。
  時間配分は 0〜8% 入店 / 8〜75% 本題 / 75〜92% 余韻 / 92〜100% 退場。
- **【関係と「今日話す理由」】** 関係と呼び方を固定し、二人のあいだに温度差を 1 つ作る。
  `cast` に居ない人物（マスター・電話の相手）は `speaker_id` を持てないので台詞を書かせず、
  気配は `se[].label` で表させる。1人枠は**電話**として書き、冒頭 3 行以内に「もしもし」を入れる。
- **【会話の呼吸】** 台詞の長さを不揃いにし、相槌の種類を混ぜ、感想の言い換えを禁じる。
  **同じ一文を繰り返さない**（別れの挨拶は 1 人 1 回ずつ。同じ挨拶を 3 回以上言い直さない）。
  話題の切り替えは「そういえば」だけに頼らない（1 時間 8 回まで）。
  「間」は「……」の行か効果音で作る。ただし「……」だけの行は 1 時間 18 回まで・連続 3 行まで
  （ひたすら「……」が続くと、会話ではなく無音の羅列になる）。**話題や席の組が変わるときは
  「……。」を 2〜3 行続けて間を置く**（同じ組のまま話題がいきなり変わると唐突に聞こえる。
  機械側は `switch_pause_findings()` が警告し、`ensure_switch_pauses()` が不足分を差し込む）。
  「……」だけの行は**音声合成せず無音**として置く（読む中身が無いまま尺だけ食わない）。
  1 つの小話は 6〜8 分で着地させ、**席の組は 1 枠 2〜3 回（15〜25 分ごと）入れ替える**
  （`group_segment_findings()` が 20 分超を警告する）。
  行間は「前の行の発話が終わってから平均 3 秒（2.6〜4 秒）」を指示し、並べ直しでも
  2.6 秒の下限を置く（試聴で「普通〜食い気味」と感じたため）。
- **【日本語（話し言葉でも崩さない）】** 接続は「だけど」か「けど」の片方だけ
  （「かもしれないだけど」を書かせない）／無生物を「が」で受けない
  （「ペースが忘れた」→「ペースを忘れちゃって」）／助詞を落としたまま文を続けない。
  守られなかった行は生成後の校正パス（`proofread_meta()`）が `grammar` 種別として直し、
  `validate_meta.py` も同じ判定を警告する（2026-12-08 の聞き取りで実際に出た崩れ）。
- **【場面の動かし方（説明台詞と地の文を書かない）】** セリフは**その場の誰かが実際に
  口に出す言葉**だけにする（「冷たい空気が入ってくる。」「風が通り過ぎる。」「遠くで電車の
  音が聞こえる。」のような情景の描写は `sceneNote` にだけ書く）。店内の枠では店の外
  （信号・駅前・一駅・電車の音・街の音・街路樹・帰り道）を情景として描写しない。
  「そろそろ作業しよう」と言ったら動作の音（`typing`/`page_turn`）に切り替え、宣言のあと
  3 行以上その話を続けない。退店は動作だけ（会計 → 立ち上がる → ドア）の 2〜4 行にし、
  肩を叩く・手を握る・腕を組む・ハグは書かない（音のしない接触は字幕だけで浮く）。
  約束の時期は 1 つに決める（「週末にまた来よう」のあとに「来週も来ようか」を足さない）。
  効果音の `label` は字幕にそのまま出るので短い「〜音」にする（「背景音」「環境音」は不可）。
  2026-12-07 の試聴で出た 6 つの指摘をまとめたブロック。
- **【聞き耳の心理（方向性）】** 聞き手は店内の別の席で、会話に参加せず返事も求められない。
  「自分宛てではない気楽さ」、断片から情景を想像する余白、誰かがそばにいる薄い繋がりを
  壊さない。大きな事件・強いオチ・複雑な伏線・情報量の多い講義は作らない。
  途中から聴いても、席を立って戻っても置いていかれない、その場かぎりの日常の話にする。
- **【人数（`lines[].present`）】** 人数は固定しない。全員を必ず登場させなくてよく、
  途中参加・途中退席も可。`present` は「人数が変わった最初の行」だけに入れ、
  省略時は前の行と同じ扱いにする（最大 4 名）。画面の「n 人」もこの値で更新する。
  プレイヤーは人数を**保持**するので、`present` の無い行（効果音など）で元の人数に戻らない。
  **組を丸ごと入れ替えるのは 1 枠に 2〜3 回（15〜25 分ごと。同じ組は 20 分まで）**。入れ替える前に同じやり取りをループさせず、
  新しい組は到着（入店の音 → 着席 → 注文か挨拶）から始める。
- **【退店は最後に 1 回だけ】** 舞台は店内の同じ席。15 分ごとの場面転換で店を出させず、
  話題の切り替えも同じ席のまま続ける。切り替えの入り方は毎回変えさせ（相手の発言を受ける／
  効果音に反応する／目の前の物に触る／小さな出来事を挟む）、「そういえば」で入るのは
  1 範囲（本編・ショート）に 2 回まで。全員が退店するのは枠の最後の 1 回だけ。
  退店した組を同じ枠で再入店させない（実測 2026-12-07T11:00 は t=935 で退店 → t=994 から再開）。
- **【時期を問わない話題の種】** 季節の種だけに寄らないよう、時期を問わない話題を 20 個渡し、
  「15 分ごとの小話の半分以上はここから」と指示する（D1 実測で 16 枠中 13 枠に
  `充電` / `コンビニ` / `マフラー` / `コート` / `歩幅` が出ていた）。
  同じ話題は切り口を変える（買ったきっかけ／失敗談／こだわり／相手とのズレ）。
  さらに時間帯（朝・昼・夕方・夜）ごとの話題プールを先に渡し、短時間に同じ話題が
  重ならないようにする。
- **【季節感】** 季節は**背景**として 2 つまで（窓の外・服装・飲み物）。季節の話題は
  15 分に 1 回まで、`sceneNote` に季節語を入れなくてよい。冬の「温かい飲み物」などに
  話題が寄ると `[WARN] season_terms=.../h` を出す。
- **【効果音の置き方】** 動作に紐づける／鳴った直後に反応する／退場の音のあとに新話題を出さない。
  **人が増減する行（`present` を変える最初の行）の前後 30 秒には動作の音を置く**
  （加わる → `door_bell` / `door_open`、抜ける → `chair_pull`。組が丸ごと入れ替わるときは
  入店の音。音が無いと「唐突に人が入れ替わった」ように聞こえる。生成ログは
  `[WARN] group_swap=...`、`validate_meta.py` も同じ判定を警告する）。
  セリフで音を話題にしたら、その台詞の**直前か同時**に鳴らす（「ベルが鳴ったね」の数秒後に
  ベルを鳴らさない。生成後に `align_sfx_cues()` が同じ音を 0.6 秒前へ寄せる）。
  店内 BGM・有線は**話題にしない**（実際には流していない）。
  スマホの操作音に `typing`（キーボード音）を使わず `phone_tap` にする。
  布は `cloth_rustle`（座り直す・上着を直す）と `cloth_fall`（上着を脱いで膝に置く）。
  **音源の無い動作（ノートに手で書く・メモを取る・食事など）は効果音を置かない**
  （無音でよい。`typing` や `page_turn` で代用すると「違う音」と分かる）。
  生成後は `repair_sfx_fit()` が `SFX_FIT_RULES`（`scripts/scenario_quality.py`）と
  ラベル・近くのセリフを突き合わせ、当てはまる音へ差し替え／音源が無ければ**その
  効果音を落とす**（`[INFO] scenario repair sfx_fit=… sfx_silent=…`）。
  動作の音は偏らせず（`cup_put` ばかりにしない）、背景でマスターがコーヒーを淹れている音は
  `coffee_brew`（ミル → エスプレッソの合成キー）を 1 時間に 3〜6 回、鳴ったことに誰も触れさせない。
  1人（電話）の枠では屋内の音を禁止し、足音・ドア・通知音に限定する。
- **【直近の枠と重ならないようにする】** `/internal/next-slot-config` が返す直近 12 枠の
  `sceneNote`（`recent`）を渡し、同じ関係・同じ切り口の繰り返しを避けさせる。
  「静かなカフェで」「温かい飲み物を片手に」「冬の朝」「年の瀬」「ぼんやり」「穏やかな」
  「窓際」は `sceneNote` で使わせない（D1 実測で 16 枠中 9〜10 枠に出ていた）。
  台本本文やプロンプトは返しません（配信済みの `sceneNote` と同じ粒度だけ）。

効果音の位置は生成後にも補正します。`lay_out_timeline()` は行間の無音を詰めるために
`lines[].t` を置き直しますが、そのとき `se[].t` も「何行目の後ろで鳴ったか」を保って
移します（`_remap_se_along()`。以前は se が元のままで、台詞と無関係な位置で鳴っていました）。

### 隙間の埋め方（環境音とショートエピソード）

行数が足りない枠は `lay_out_timeline()` でも間を詰めきれず、20〜90 秒の無言が残ります
（実測 2026-12-07 の 01:00〜06:00・10:00 は平均 23〜94 秒間隔）。無言そのものは
エピソードの切れ目の呼吸として 20 秒ほどなら自然ですが、それを超えると
「放送が止まった」ように聞こえます。`fill_ambience_gaps()` が推定発話長で隙間を測り、
長さ別に埋めます（`[INFO] 隙間の環境音を置きました ambience=…`）。

| 隙間 | 埋め方 |
|---|---|
| 20 秒未満 | そのまま（切れ目の呼吸） |
| 20〜120 秒 | 15〜20 秒ごとに環境音を 1 つ（`cup_put` / `page_turn` / `pour_water` / `cloth_rustle`） |
| 2 分以上 | **ショートエピソードを 1 話差し込む**（`fill_short_episodes()`）。残りは環境音 |

環境音は `se[].role = "ambience"` を付けた「店内の気配」で、台詞に反応させません
（遠くの席の物音）。`validate_meta.py` は反応・動作の一致・偏りの判定から外します。

- **状態を変えない音だけを使う**: 食器・ページ・お湯・衣擦れはいつ鳴っても矛盾しません。
  一方 `door_open` / `door_bell` / `chair_pull` / `footsteps` は「誰か来た／出た」という
  情報になるため、隙間埋めには使いません（入退店と対応させる）。`--phone`（屋外）の枠では
  店内の気配を置きません。
- **ドアの開閉は同時に鳴らさない**: 実測 2026-12-07 の 13:00（12:27）と 18:00（01:55）は
  `door_open` と `door_close` が同じ秒に鳴り、誰も反応していませんでした
  （`validate_meta.py` が警告）。
- **2 分以上の隙間は環境音では持たない**: `fill_short_episodes()` が空いている秒を測り、
  **既存 cast の 2 人**で「入店→会話→退店」の 1 話を書き足します（`1 枠 3 本まで`）。
  話者は前後 45 秒に喋っている人物を避け、行の位置は窓へ均等に置き直し（モデルの `t` は
  使わない）、入店は `door_bell` 1 音・退店は `chair_pull` → `footsteps` → `door_bell`
  （`door_open` / `door_close` は「全員退店」の合図として枠の最後に残す）。
  Gemini を 1 話につき最大 1 回呼び、失敗したら環境音だけで埋めて枠は止めません。
  `--no-short-fill` で差し込みを止められます。ログは
  `[INFO] ショートエピソードを差し込みました scenes=… lines=+…`。



## VOICEVOX の読み間違い（読み辞書）

漢字の読み違い（「珈琲」「焙煎」「淹れる」など）は、**字幕の文字をひらがなにせず**、
TTS へ渡す文字だけを置き換えて直します。字幕・台本（`meta`）は漢字のままです。

- 既定の辞書は `scripts/scenario_quality.py` の `DEFAULT_READINGS`（約150語。
  店・コーヒー・季節・日常の読み違いやすい語）。値はカタカナ（ひらがなも自動変換）。
- 運用中に足したいときは D1 `system_configs.tts_readings` に JSON を入れます
  （既定より優先。1 文字キー・カタカナ以外の値は無視＝誤爆防止）。

```bash
npx wrangler d1 execute kiki-mimi --remote --command \
  "INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES ('tts_readings','{\"珈琲\":\"コーヒー\",\"焙煎\":\"バイセン\",\"淹れる\":\"イレル\"}',datetime('now'))"
```

- 置換は**長い語から 1 回だけ**（`珈琲店` → `コーヒーテン` が `珈琲` より優先、連鎖しない）。
- 「行」は単独だと **「くだり」** と読まれます（試聴で「行こっか」→「くだりこっか」が頻発）。
  `DEFAULT_READINGS` は活用形をまるごと固定します（`行こっか`/`行こうか`/`行こう`/`行こ`/
  `行っとく`/`行っとこ`）。**「銀行」「流行」などを巻き込まないよう、`行` 1 文字は登録しません**
  （`scripts/check_scenario_quality.py` が「銀行に寄ってから行こう」で担保）。
- 新しい誤読を見つけたら、まず `npm run check:readings -- --slot <枠>` で候補を出し、
  **耳で確認した語だけ** を `DEFAULT_READINGS` か D1 `tts_readings` に足します。
  2026-12 の試聴で見つかった誤読は、`焦る`（コゲル→アセル）・`一興`（イチオコ→イッキョウ）・
  `続き`（ゾクキ→ツヅキ）で、活用形ごと固定しています（`焦らない`/`焦らな`/`焦り`/`焦っ`、
  `続く`/`続け`/`続い`）。`焦れったい`（ジレッタイ）と `焦らす`（ジラス）は正しく読めるので
  **登録しません**（`焦ら` を置くと `ジラス` まで `アセラ` に壊れるため）。
  2026-12-07 の試聴では `得した`（エシタ→トクシタ）・`歩き出そう`（アルキデソウ→アルキダソウ）・
  `空いて`（アイテ→スイテ）を追加しました。`得` 1 文字（`得る`＝エル）と `開いて`（ドア）は
  読みが違うので登録せず、送り仮名・漢字まで含めた形だけを固定します。
  2026-12-08 の聞き取りでは `隣の方`（トナリノホウ→トナリノカタ）・`お腹`（オハラ→オナカ）・
  `秋の分`（アキノワカ→アキノブン）・`歩こっか`（フコッカ→アルコッカ）・
  `入ろっか`（ニュウロッカ→ハイロッカ）を追加しました。`方` は「この方向（ホウ）」のように
  方向の意味で読むのが正しい場合があるため、人を指すと分かる `隣の方` だけを固定します
  （`この方` を登録すると `この方向` まで `コノカタ向` に壊れる）。
  同じ理由で `歩こう`・`入ろう` は正しく読めるので登録しません（促音の口語だけを固定）。
  同じ日の継続観察では `気取りすぎ`（ケドリスギ→キドリスギ）と笑いの `はは、`（ワワ→ハハ）を
  追加しました。`気取り` だけを置くと「空気取り入れ」「湿気取り」まで壊れるので、よく出る形
  （`気取りすぎ`/`気取り屋`/`お気取り`/`気取りのない`/`気取る`/`気取った`/`気取って`/`気取ら`）だけを
  固定します。`はは` も助詞の「は」＋語頭の「は」（「母は話す」）を巻き込まないよう、`あはは`/
  `ははは`/`ははっ`/`はは、`/`はは。` の形だけを登録します（`check:quality` が両方を担保）。
  2026-12-07 の第 2 回試聴では `角`（カク→カド）・`出た`（シュッタ→デタ）・
  `同じ人`（ドウジジン→オナジヒト）を追加しました。`角` 1 文字は `角砂糖`（カクザトウ）・
  `角度`（カクド）と衝突するため登録せず、`あそこの角`/`この角`/`その角`/`あの角`/
  `曲がり角`/`角を曲が`/`角を左`/`角を右` の形だけを固定します。`出た` は
  `飛び出た`（トビデタ）・`駆け出た`（カケデタ）でも同じ読みなので 2 文字のまま登録できます。
  `同じ人` は連濁で人まで濁るため、`同じ人たち`/`同じ人` の形を置きます。
  2026-12-07 の第 3 回試聴では `カップも空`（カップモソラ→カップモカラ）と
  `楽みたい`（イチバンタノシみたい→イチバンラクミタイ）を追加しました。`空` は
  「空（そら）に浮かぶ」と衝突するため、器が空く形（`カップも空`/`カップが空`/`グラスも空`/
  `お皿も空`/`空っぽ`）と `空にな` だけを固定します。`楽みたい` は「楽しい」の語幹ではなく
  「楽（らく）＋みたい」なので読みを ラクミタイ に固定し、**台本側でも書かせません**
  （意味が「楽しい」なら「楽しいみたい」と書き、校正パスが `wording` として直す）。
- `--rebuild`（音声の復元）でも同じ辞書を使います（`/internal/slot-script` が
  `tts_readings` を返す）。
- 辞書を変えると TTS のキャッシュキーも変わるため、古い音声は再利用されません。
- セルフテストは `npm run check:quality`。

### 読みの自動監査（誤読候補の洗い出し）

出力音声を音声認識で聞き直すのではなく、**VOICEVOX が合成に使う
`audio_query` のモーラ列**（`accent_phrases[].moras[].text`）を、台本の読みと
照合します。音声そのものより確実で、追加の音声認識モデルも要りません。

**生成直後にも自動で照合します**（`scripts/generate.py` の `readings_audit_findings`）。
TTS が `/audio_query` から受け取ったカナ列をそのまま使うので、監査のためだけに
VOICEVOX を叩き直しません（通信ゼロ）。候補があればログに件数だけ出し、語・期待読み・
実際のカナを Discord（`DISCORD_WEBHOOK_SCENARIO`）へ送ります。セリフ本文は出しません。
辞書への自動登録は行いません（**耳で確認した語だけ**を足す方針）。

- 辞書の語が正しく読めたか（`kind=dictionary`）は常に照合します。
- 辞書に無い語の候補出しには **SudachiPy** を使います（任意依存）。毎時生成の
  ワークフローは `sudachipy` / `sudachidict_core` を `continue-on-error` で入れるため、
  入らない環境では辞書の語だけを監査します（生成は止まりません）。
  `python -m pip install sudachipy sudachidict_core` で手元でも有効になります。

```bash
# 1 枠ぶんの候補を .tmp/readings/{slot}.json / .md に出す
python scripts/audit_readings.py --slot 2026-12-07T15:00

# SudachiPy を使わず、辞書に登録済みの語だけを監査する
python scripts/audit_readings.py --slot 2026-12-07T15:00 --no-sudachi

# IPADic（MeCab 辞書）を第 2 の基準として足す（任意）
python scripts/audit_readings.py --slot 2026-12-07T15:00 --ipadic-dir ipadic

# 固定した読みと参照辞書（SudachiPy / IPADic）の食い違いだけを見る（VOICEVOX 不要）
python scripts/audit_readings.py --slot 2026-12-07T15:00 --check-pins

# ネットワークなしのセルフテスト
npm run check:readings
npm run check:dictlicense   # 辞書を同梱していないことの検査
```

#### IPADic を読みの第 2 基準にする（任意）

YukkuriMovieMaker_ipadic（ゆっくりMovieMaker の「漢字→読み変換」を IPADic で行う
パッチ。配布物は各自で入手）と同じ考え方で、**IPADic の読み**も参照できます。
VOICEVOX（OpenJTalk）と完全には一致しないため、SudachiPy と同じく**候補出し専用**です
（辞書への自動登録はしません）。SudachiPy と併用するときは、同じ位置の語は
SudachiPy の読みを優先し、IPADic にしか無い語（固有名詞・複合名詞）だけを足します。

```bash
# 1) MeCab バインディング（任意依存・MIT ライセンス）
python -m pip install fugashi

# 2) 辞書フォルダを指定する（sys.dic / unk.dic / char.bin / matrix.bin が揃った階層）
#    YukkuriMovieMaker_ipadic を展開した場合の例
#    .env に書く（毎時生成・日次レポートでも効く）
IPADIC_DIR=C:/Users/<you>/Downloads/YukkuriMovieMaker_ipadic/dic/ipadic
```

- 辞書の探索順は **`--ipadic-dir` → 環境変数 `IPADIC_DIR` → リポジトリ直下の
  `ipadic/` `tools/ipadic/` `YukkuriMovieMaker_ipadic/ipadic/`**。辞書一式が揃って
  いるフォルダだけを使います（`sys.dic` だけの壊れたフォルダでは落ちません）。
- IPADic の `sys.dic` は fugashi 同梱の MeCab とは辞書形式が違うため、通常の
  `fugashi.Tagger` では `Unknown dictionary format` になります。`scripts/audit_readings.py`
  は自動で `fugashi.GenericTagger`（辞書の素の CSV を返す MeCab）へ切り替えます。
- MeCab は `-d` を指定しても既定の `c:/mecab/mecabrc` を探すため、空の rc を
  `.tmp/mecabrc.empty` に用意して渡します（設定は辞書側の `dicrc` が持ちます）。
- 使わないときは `--no-ipadic`。`fugashi` が無い環境では
  `[WARN] IPADic を使うには fugashi が要ります` を出して SudachiPy だけで続行します
  （毎時生成のワークフローは `continue-on-error` なので生成は止まりません）。
- **辞書は同梱しません**（下の「ライセンス」）。`npm run check:dictlicense` が
  辞書の実体（`sys.dic` / `unk.dic` / `char.bin` / `matrix.bin` / `dicrc`）や
  辞書フォルダが git 管理下に入っていないこと、`.gitignore` の除外と本節の注意書きが
  残っていることを CI で検査します。

**ライセンス（同梱しない理由）**

IPADic は奈良先端科学技術大学院大学（NAIST）と ICOT の成果物で、
`dic/ipadic/COPYING` の条件は「**再配布は可能。ただし複製物には著作権表示と
無保証条項を必ず添える**」です（BSD 系に近いが表示義務が明確）。したがって

- 辞書そのものは**このリポジトリに置きません**（配ると COPYING の同梱義務と
  メンテナンス責任が発生し、約 50MB のバイナリを CI に載せる意味もありません）。
  各自が入手し、`.env` の `IPADIC_DIR` でローカルの場所を指すだけにします。
- 参照するのは**語と読みの対応（事実）だけ**で、そこから採るのは
  「VOICEVOX が読み間違えた語を、耳で確認して `DEFAULT_READINGS` に固定する」
  ためのヒントです（辞書の語彙を丸ごと取り込むことはしません）。
- 将来どうしても辞書を配る場合は、`COPYING`（NAIST の著作権表示＋無保証条項＋
  ICOT Free Software の条項）を配布物に同梱し、本節と `CREDITS.md` に
  出典を書いてください。`check_dictionary_license.py` はその状態を検出できます。

`--slot` の実行には `.env` の `SITE_BASE_URL` / `INTERNAL_TOKEN` と、起動中の
VOICEVOX ENGINE（既定 `http://127.0.0.1:50021`）が必要です。

#### 固定した読みの裏取り（`--check-pins`、VOICEVOX 不要）

`DEFAULT_READINGS` と D1 `tts_readings` に固定した読みが、参照辞書（SudachiPy /
IPADic）と食い違っていないかだけを見ます。VOICEVOX を起動しないので速く、
台本の取得（`SITE_BASE_URL` / `INTERNAL_TOKEN`）だけで動きます。

```bash
python scripts/audit_readings.py --slot 2026-12-08T17:00 --check-pins
# [INFO] slot=... stage=check-pins pinned=170 conflicts=0 words=0 references=SudachiReference,IpadicReference
```

- 参照辞書は語の切り方が違うため、**固定した語が 1 トークンとして現れた箇所だけ**を
  比べます（部分一致から読みを推測しない）。長音・連濁の揺れは一致扱いです。
- 出力は語・固定した読み・参照辞書の読み・出現回数・行番号（`t`）だけ。
  **台詞の本文は出しません**（ログや Discord に流しても本文が漏れない）。
- `conflicts` が 0 なら「辞書の読みは 2 つの辞書と矛盾していない」という確認になります。
  1 件でも出たら、その語だけ耳で聞き直して直します（自動では書き換えません）。

- 辞書に無い語の候補出しには **SudachiPy** を使います（任意依存）。
  `python -m pip install sudachipy sudachidict_core` で有効になります。
  SudachiPy が無い場合は、`tts_readings` に登録済みの語だけを監査します。
- 出力はあくまで**候補**です。VOICEVOX と SudachiPy の読みが違っても、
  文脈によってはどちらも正しいことがあります（「明日」＝アス/アシタ など）。
  **聞いて確認した語だけ**を D1 `tts_readings` へ追加してください。
  自動登録は、形態素解析の誤りを辞書へ固定してしまうため行いません。
- `{slot}.suggested.json` には、辞書に無い語のうち**読みが 1 つに定まった
  ものだけ**を `{"語":"カナ"}` の形で出します。これは貼り付け用の下書きで、
  そのまま採用するものではありません。同じ語に複数の読み候補がある場合は
  空になります（人が聞いて決めてください）。
- SudachiPy の候補では、連濁（書き心地→カキゴコチ/ガキゴコチ）や 1 文字
  だけの濁りは一致扱いにします（濁音→清音は誤読として残します）。一方、
  辞書に登録した語は登録した読みそのものを照合します。複合語・文脈依存の
  読み（家用＝カヨウ/イエヨウ、平積み＝ヒラズミ/タイラズミ）は候補に残る
  ことがあります。候補は必ず耳で確認してください。実際に `行こっか` を
  VOICEVOX が `クダリコッカ` と読んだ例もこの監査で検出できます
  （`行こっ` → `イコッ` を辞書へ足す）。
- 文脈で読みが変わる語（明日＝アス/アシタ、銀杏＝ギンナン/イチョウ）は
  `scripts/audit_readings.py` の `SKIP_UNKNOWN_WORDS` で候補から外しています。
  同種の語が増えたらここへ足してください（辞書に登録した語は別枠で監査されます）。
- 監査できるのは**読み（カナ）**です。イントネーション・アクセントの誤りは
  検出できません（必要なら将来 `accent_phrases` の pitch とアクセント辞書を
  比べる拡張が考えられます）。
- 過去枠の監査は現在の `tts_readings` で `/audio_query` を引き直します。
  辞書を変えたあとに過去音声を監査すると、当時と違う読みが出る点に注意して
  ください（将来の誤読防止の確認には使えます）。
- 監査する前に過去 1 日ぶんの台本を通して読み返したいときは、下記
  「シナリオの日次レポート」の Actions 手動実行（`hours=24` / `end_slot`）で
  `.txt` を取得できます。

### 辞書の学習状況（日次レポート）と VOICEVOX ユーザー辞書への書き出し

「今日どの補正が効いたか」「まだ読みを固定していない箇所はどこか」は、日次レポートの
先頭に **「読み（TTS）と辞書の学習状況」** として載ります（`--no-readings` で省略）。

| 行 | 意味 |
|---|---|
| `辞書: 既定 105 語 + D1 12 語 = 117 語` | 効いている辞書の規模。D1 ぶんが「運用中に覚えた語」 |
| `今日の適用: 48 語 / 221 回（未使用の登録語 69 語）` | 登録語が本文のどこかに出た数。未使用が多いほど辞書が過剰 |
| `よく効いた語: 珈琲 ×21、焙煎 ×9 …` | どの補正が実際に効いたか |
| `読みが未固定の箇所: 2 種（読みの割れる漢字）` | 辞書の語に一致しない「漢字＋送り仮名」。**次の誤読候補**（例: 行ってきます） |
| `VOICEVOX 照合: … → 誤読候補 3 語` | ENGINE に繋がるときだけ。`⚠️` は**辞書が効いていない**語（表記揺れ・辞書漏れ） |

- 「読みが未固定の箇所」は、`DEFAULT_READINGS` の語頭に出る漢字のうち **読みが割れる
  漢字**（行＝イ/ユ など）だけを対象にします。読みが 1 つに決まる漢字は
  出しません（＝雑音を増やさない）。直前が漢字の場合は複合語の後ろ側（銀行・流行）と
  みなして除きます。
- ENGINE が無い環境（GitHub Actions の日次レポート）では ③ をスキップし、
  ① ② だけを出します（`VOICEVOX 照合: スキップ（エンジンに接続できません: …）`）。
  ローカルや常時起動のエンジンに向けたいときは `--readings-engine <URL>` を指定します。
  ③ は **行数ぶん `/audio_query` を叩く**（1 日＝約 2,000 行）ので、軽く見たいときは
  `--readings-lines 50`（1 枠 50 行まで）で絞ってください。SudachiPy を使わないなら
  `--no-sudachi`。
- 同じ辞書を **VOICEVOX のユーザー辞書（JSON）** として書き出せます。語 → UUID は
  固定なので、作り直しても差分が出ません（`accent_type` は 1 固定。ENGINE の GUI で
  聞いて直してください）。

```bash
# 既定辞書だけ書き出す → .tmp/readings/voicevox-user_dict.json
npm run readings:export

# 日次レポートと一緒に、D1 の tts_readings も含めて書き出す
python scripts/scenario_report.py --export-dict
```

- 出力形式は `{uuid: {word, pronunciation, accent_type, word_type, priority}}`。
  `pronunciation` がカタカナでない語は書き出さず、`[WARN] 書き出せない語: …` に出します。
- 置換は `apply_readings`（TTS へ渡す文字の置換）で先に済んでいるため、この JSON は
  **ENGINE 上の試聴**や他のツールと読みを揃えるための副産物です。ENGINE へ入れるには
  VOICEVOX の「ユーザー辞書」画面から読み込みます（ENGINE を再起動すると消えます）。

## しゃべる速さ・会話量の点検

生成スクリプトは TTS の直後に、合成した WAV の実測長から **速さ（文字/秒）** と
**発話量（枠に対する割合）** を測ります（`stage=audit`）。

```bash
python scripts/generate.py --keep-work              # [INFO] ... stage=audit speech=... coverage=... cps=... longest_gap=...
python scripts/generate.py --no-speed-fix           # 遅くても speedScale を上げない
python scripts/generate.py --retake-on-audio        # 実測でも足りなければ台本を作り直す（Gemini +1 回）
```

- `cps < 5.2` なら **VOICEVOX の `speedScale` を自動で上げて TTS だけやり直します**
  （Gemini は呼ばない＝クォータ消費なし。D1 の `speed_scale` は変更しません）。
  実測（本番 183 行）の中央値は 6.2〜6.6 文字/秒ですが、2026-12-07 の試聴で
  「気持ち速い」との指摘があったため、**1 回の調整は 1.10 倍・上限 1.20・目標 6.0** に
  抑えています（以前は 1.25 倍・上限 1.32・目標 6.9）。
- しきい値を超える `coverage` 不足（8% 未満）・長い無音（30 秒超）・末尾の無音（60 秒超）
  は `[WARN]` で知らせます。無音は台本の置き方の問題なので、台本側で直します。
  いまは **「平均して 5.3〜6.0 秒に 1 行（行間は平均 3 秒）」** を狙って 60 分枠で
  **600〜679 行** を要求し（1 行は 18〜38 文字）、
  1 時間を **「本編 + ショートエピソード」に分けて生成**（`episode_plan()`）、生成後に
  `lay_out_timeline()` が行間の無音を上限まで詰めます（実測 2026-12-07T06:00 の
  133 行に適用して、最長の無音 274 秒 → 23 秒・末尾 540 秒 → 31 秒）。
  詰めきれずに 2 分以上あいた所は `fill_short_episodes()` が既存 cast の 2 人で
  「入店→会話→退店」の 1 話を差し込みます（1 枠 3 本まで。`--no-short-fill` で停止）。
  並びは 60 分枠で「本編 12〜13 分 × 4 本 + 5 分のショート × 2 本」で、ショートの
  差し込み位置は枠ごとにランダム（`episode_plan(duration, slot)`）。本編は続き物と
  して書かせ、範囲の境目で会話を締めさせません（締め → 無言 → やり直しが
  「ループ」に聞こえていたため）。`--no-episodes` を付けると従来の 15 分等分割です。
  行間は行数だけで決まるため、間を詰めたいときは `LINE_INTERVAL_MAX_SEC` /
  `LINE_INTERVAL_MIN_SEC` を下げます（2026-12-06 に 10/7.5 秒 → 7.8/7.0 秒、
  2026-12-07 に「声と声の間が 7 秒近い」との指摘で 6.0/5.3 秒へ変更）。
- 話す速さを変えたい場合は D1 の `characters.speed_scale` を調整してください
  （自動調整は「DB の値 × 1.10 倍、上限 1.20」までなので、DB 側が正になります）。
- 行数を変えたいときは `scripts/generate.py` の `LINE_INTERVAL_MAX_SEC` /
  `LINE_INTERVAL_MIN_SEC`（秒/行）と `CHUNK_MINUTES`（1 回に作る分数）を調整します
  （TTS の時間は行数ではなく発話量に比例して増えます）。
- ロジックのセルフテストは `python scripts/check_timeline.py`（CI でも実行）。

## 台本の仕上げ（校正・末尾の間・退店のあと）

試聴レビューで出た 4 つの指摘は、プロンプトの指示だけでなく**生成後の修復**でも直します。

| 指摘 | 対策 | 実装 |
|---|---|---|
| ノートに書く音がタイプ音 | 音源の無い動作は**無音**（当てはまる音があれば差し替え） | `SFX_FIT_RULES` / `repair_sfx_fit()`（`sfx_fit=… sfx_silent=…`） |
| 誤字脱字・同じ話題 | 校正パス（Gemini 1 回・`text` 以外は変えない）＋ `validate_meta.py` の警告 | `proofread_meta()` / `proofread_issues()` |
| 枠の最後を「……。」で埋める | 終盤 90 秒と末尾の記号だけの行を落とす | `trim_tail_pauses()`（`tail_pause=…`） |
| 退店した組がまた話し出す | 途中の退店（ドア音＋別れの挨拶／顔ぶれが同じ）を落とす | `repair_exit_flow()`（`exit_flow=…`） |
| 「……」だけの行を合成している | 記号だけの行は**TTS にかけず無音**（1.3〜3.2 秒）にする。読む中身が無いまま尺だけ食うのを防ぐ | `synth_all()`（`tts paused=…`） / `pause_silence_sec()` |
| 字幕に「* コーヒーを淹れる背景音 *」 | `se[].label` の「背景音」「環境音」をキーの既定文（「コーヒーを淹れる音」）へ。**配信時にも直す**ので、直した前の枠も表示が揃う | `normalize_meta()`（`sfx_label=…`） / `functions/_lib/sfx.ts` の `sfxCaption()` |

```bash
python scripts/generate.py --no-proofread     # 校正パス（Gemini を最大 1 回）を行わない
python scripts/generate.py --no-short-fill    # 隙間のショートエピソード（最大 3 回）を差し込まない
python scripts/validate_meta.py --meta .tmp/meta.json   # 同じ判定を警告として確認
```

- 校正パスは**誤字脱字の疑いがある行だけ**を送ります（疑いが無ければ Gemini を呼びません）。
  返ってきた行数が変わった場合や、長さが 6 文字を超えて変わる行は採用しません
  （内容の書き直しではなく校正だけを通すため）。
- 効果音の「適否」は `scripts/scenario_quality.py` の `SFX_FIT_RULES` が唯一の定義です
  （`generate.py` の修復と `validate_meta.py` の警告が同じ表を読みます）。


## 音声配信のキャッシュ（304 を返さない理由）

`<audio>` は会話音声を **Range 付き**で取りに来ます。ここで CDN が
「Range 付きの条件付き GET」に `304 Not Modified` を返すと、本体が返らないため
Chrome は `net::ERR_HTTP2_PROTOCOL_ERROR` で再生を止めます（2026-12 に実測）。
とくに一度再生した枠を聴き直すとき、ブラウザが古い `ETag` を持っていて再検証に
入るため起きます。

そのため `functions/api/media/[[path]].ts` は次の契約にしています。

- **音声（`mp3` / `m4a` など）には `ETag` / `Last-Modified` を付けない**
  （＝ブラウザが再検証しない）＋ `Cache-Control: public, max-age=3600, immutable`
- **`Range` 付きの要求には `304` を返さない**（`206` で本体を返す）
- 字幕・台本の `meta/{slot}.json` は従来どおり `ETag` あり（`304` で再取得を省く）

それでも通信が切れた場合に備えて、`public/js/audio-engine.js` はメディアエラーを
検知すると **クエリを変えて読み直し、エラー時点の位置から鳴らし直します**
（同じ枠で 2 回まで。それ以上は字幕だけの再生に切り替えて警告を 1 度出します）。

```bash
npm run check:media          # 配信ヘッダの契約（音声に 304 を返さない）＝CI でも実行
npm run check:audio          # メディアエラーからの復旧（位置復元・リトライ上限）
npm run check:layout         # 字幕と「隣のテーブル」の位置（点灯と現在行を近づける）
npm run check:mute           # ミュート／解除（音量だけ 0・再生は止めない）
npm run check:notice         # 準備中・停止中の告知（次に開く時刻・カウントダウン）
npm run check:quality        # VOICEVOX の読み辞書・季節語・sceneNote の重複
npm run check:security       # 本番 /admin が 404・no-store・レート制限（ハンドラごと）
npm run check:admin          # 運用コンソールの画面・JS の結線・ローカル配信の配線
npm run check:admin:local    # admin.bat のローカル配信と中継（127.0.0.1・トークン注入）
npm run check:admin:api      # /internal/admin の通し試験
```

> デプロイ直後は、ブラウザや CDN が以前の `ETag` を掴んでいる間だけ同じ症状が
> 残ることがあります（CDN の TTL は最大 4 時間）。その間は上記の読み直しが効きます。

## 画面の JS のキャッシュ（`?v=` を付ける理由）

`public/_headers` で指定していないファイルには、Cloudflare Pages の既定で
`Cache-Control: public, max-age=14400, must-revalidate`（4時間）が付きます。
`must-revalidate` は「期限内なら**再検証せず**キャッシュを使ってよい」という意味なので、
**デプロイ直後でもブラウザは最大 4 時間ぶん古い JS を使い続けます**。HTML は
`max-age=0` で毎回取り直されるため、「HTML は新しいのに JS だけ古い」画面が起きます。

実際にこれで「隣のテーブルはヘッダー直下へ移ったのに、字幕の履歴だけ以前の
底上げ（下から積み上がる）表示のまま」という食い違いが出ました。さらに JS は
ゾーンの **Browser Cache TTL（4 時間）が下限**になり、`public/_headers` で
`max-age=0` を書いても 4 時間はブラウザに残ります（2026-12 に実測）。つまり
ヘッダだけで「常に最新」にはできないため、**参照 URL を変える**のが対策です。

- `scripts/asset_versions.py` が `public/*.html` の `./js/*.js` 参照に
  `?v=<内容ハッシュ8桁>` を付ける（JS が変われば URL も変わる＝必ず取り直される）
- ハッシュは**改行コードを LF に揃えて**計算する。Windows の作業ツリーは CRLF、
  CI（Linux）のチェックアウトは LF になるため、生のバイト列で取ると同じ内容でも
  手元と CI で `?v=` が食い違い、`check:assets` が**CI だけ**落ちる（2026-12 に発生）。
  `--check` は毎回この性質の自己テストも走らせる
- `public/_headers` の `/js/*` はその前提で長めの `max-age`（24 時間）を明示する
  （URL が内容で変わるので、長く持たせても古い JS を掴まない）
- 同じ理由で `/sounds/*`（`max-age=86400`）も、`audio-engine.js` の `SOUND_VERSION`
  （`public/sounds/*` 全体の内容ハッシュ）を `sounds/xxx.mp3?v=…` として付ける。
  2026-12 にドアベルの音色を直したとき、**URL が同じままだと edge のキャッシュ
  （`cf-cache-status: HIT`, `Age: 12 時間`）が古い音を返し続けた**ため追加した

`?v=` と `SOUND_VERSION` は `npm run pages:build`（`gen_pages.py` の最後）と
`npm run pages:deploy:*` でも自動で更新されます。JS・効果音を直したら手元で 1 回走らせ、
`?v=` / `SOUND_VERSION` の差分も一緒にコミットします。

```bash
npm run assets:stamp         # public/*.html の ?v= と audio-engine.js の SOUND_VERSION を更新
npm run check:assets         # 最新か（古ければ 1 で終了）
```

## セットアップ

```bash
npm install

# 1) D1 と R2 を作成（D1 の name は既定で kiki-mimi）
npx wrangler d1 create kiki-mimi
npx wrangler r2 bucket create kikimimi-media

# 2) .env を作り、D1 の uuid を書いてローカル用 wrangler.toml を生成
cp .env.example .env        # D1_DATABASE_ID は `npx wrangler d1 list` の uuid 列
npm run config:sync         # = python scripts/sync_wrangler.py

# 3) スキーマ投入
npm run db:schema:remote

# 4) 初期データ（キャスト・設定）投入
mkdir -p seed && cp seed.example.sql seed/seed.sql   # 値を埋めてから
npm run db:seed:remote

# 5) Internal API のトークン（GitHub Secrets と同名で登録）
openssl rand -hex 32
npx wrangler pages secret put INTERNAL_TOKEN

# 6) ローカル起動
npm run dev     # http://localhost:8788
```

### `wrangler.toml` とアカウント固有値（公開リポジトリ向け）

このリポジトリは PUBLIC のため、D1 の `database_id` はコミットしません。
リポジトリにあるのはテンプレート（`wrangler.toml.example`）だけで、実体の
`wrangler.toml` は **`.env` から生成する Git 管理外のファイル**です。

| コマンド | 動き |
| --- | --- |
| `npm run config:sync` | `.env` の `D1_DATABASE_ID` / `D1_DATABASE_NAME` を差し込んで `wrangler.toml` を生成（`npm run dev` などの前に自動実行される） |
| `npm run config:check` | 生成物が最新かを検査（0=最新 / 1=要再生成） |
| `npm run pages:deploy:*` / `db:*:remote` | `--require-id` 付きで生成するため、ID 未設定なら**その場で停止**（誤デプロイ防止） |
| `npm run check:deploy` | 配信後の確認。`/` がプレイヤー・**`/admin`・`/admin/`・`/admin.html` が 404（JSON）**・その 404 の `no-store` / `noindex`・`/js/admin.js` が JS として配られていない・`/internal/admin` が 401・**配信中の `js/*.js` が手元と同じ**（HTML の `?v=` を全部拾って内容ハッシュを照合）を GET だけで見る。`.env` を自動で読むので、`INTERNAL_TOKEN` があれば API 通し確認、`CLOUDFLARE_API_TOKEN` があれば **Pages 権限（＝次にデプロイできるか）** まで判定。`--base` でローカルやプレビュー |

- `npx wrangler d1 execute kiki-mimi --remote ...` のように **データベース名で解決**されるため、D1 の参照・更新に `database_id` は不要です。
- `database_id` が要るのは **Pages へのデプロイ（本番の D1 バインディング）だけ**。`wrangler.toml` は `.gitignore` 済みなので、生成してもコミットされません。
- D1 の名前を変えた場合は `.env` の `D1_DATABASE_NAME` を変えて `npm run config:sync` し直します。

### 環境変数 / シークレット

ページ配信（Pages Functions）が読むのは次の2つだけです。`DB` / `BUCKET` は `wrangler.toml`（`.env` から生成）のバインディングです。

| 名前 | 種別 | 用途 |
| --- | --- | --- |
| `INTERNAL_TOKEN` | Secret（必須） | `/internal/*` の Bearer トークン。未設定なら**全リクエスト拒否**。Pages と GitHub Secrets に**同一値**を登録する |
| `MEDIA_BASE_URL` | Variable（任意） | 空なら同一オリジンの `/api/media` 経由で配信。R2 カスタムドメイン運用時のみ設定 |

トークンなどの実値は **リポジトリに置かない**（`.dev.vars` / `wrangler pages secret put`）。
テンプレートは Pages 用が `.dev.vars.example`、生成バッチ用が `.env.example` です。

### GitHub Actions の設定

`Settings → Secrets and variables → Actions` に登録します。CI（`.github/workflows/ci.yml`）は秘匿情報を使いません。

**Secrets（秘匿）**

| 名前 | 用途 |
| --- | --- |
| `INTERNAL_TOKEN` | Pages の同名 Secret と同じ値（`openssl rand -hex 32`）。`/internal/next-slot-config` の認証に使う |
| `GEMINI_API_KEY` | 脚本生成（Google AI Studio の無料枠キー） |
| `CLOUDFLARE_ACCOUNT_ID` | R2 へのアップロード（`wrangler r2 object put`）用 |
| `CLOUDFLARE_API_TOKEN` | 同上。権限は **Account → Workers R2 Storage:Edit** のみで足りる（**Pages へデプロイするなら `Cloudflare Pages:Edit` も必須**。無いと `wrangler pages deploy` が `Authentication error [code: 10000]` で止まる） |
| `DISCORD_WEBHOOK_ALERT` | 任意。停止・失敗の通知先（`https://discord.com/api/webhooks/...`）。未設定なら通知しない |
| `DISCORD_WEBHOOK_SCENARIO` | 任意。生成された場面・話題の記録先／日次シナリオレポート（.txt 添付）の送信先。未設定なら `DISCORD_WEBHOOK_ALERT` へ送る |

**Variables（秘匿でない設定値）**

| 名前 | 既定値 | 用途 |
| --- | --- | --- |
| `SITE_BASE_URL` | （必須） | 例 `https://kikimimi.pages.dev`。`/internal/*` の呼び出し先 |
| `VOICEVOX_ENGINE_URL` | `http://127.0.0.1:50021` | VOICEVOX ENGINE の接続先。既定はジョブ内サービスコンテナ（＝GitHub のランナー上で起動）。常時起動のサーバーに置く場合はその URL を設定（下記「VOICEVOX ENGINE の置き場所」） |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | 使用モデル。404（提供終了）・503（高需要 = `UNAVAILABLE`）・429・応答なし（タイムアウト）の場合は `gemini-3.1-flash-lite` → `gemini-flash-lite-latest` 等へ自動フォールバック（生成中も切替） |
| `GEMINI_MODEL_POOL` | `gemini-3.5-flash-lite,gemini-3.1-flash-lite`（Actions の既定） | 無料枠の負担分散。カンマ区切りで並べたモデルへ **枠ごとに開始位置をずらして巡回**させる。**Variables 未設定でもワークフローが 2 本プールを既定にする**ので設定は任意。`none`（`off` / `0`）で 1 モデルに戻せる。ローカルの `.env` では未設定＝従来どおり `GEMINI_MODEL`（＋代替）だけ。下記「Gemini 無料枠の配分」を参照 |
| `GEMINI_QUOTA_RATIO` | `0.75` | 1 回の実行で、そのモデルの **日次上限の何割まで**使うか。残りは安全マージン（上限を超えると自然回復しないため）。日次上限（429 `PerDay`）に当たったモデルはその実行では使わない |
| `GEMINI_PACE_FACTOR` | `1.0` | `GEMINI_MODEL_POOL` 使用時、同じモデルへの連続呼び出しの間隔（RPM から逆算）に掛ける倍率。`0` で無効 |
| `GEMINI_SHORT_FILL_MAX` | `3` | 無音の穴を埋める小話（入店→会話→退店）の上限。枠が苦しいときは `1`〜`2` に下げる |
| `GEMINI_TIMEOUT_SEC` | `300` | 1 リクエストの待ち時間（秒・下限 30）。応答が返らないときは同じモデルで粘らず、すぐ代替モデルへ回す |
| `GEMINI_BUDGET_SEC` | `1200` | 生成フェーズ全体の予算（秒・0 以下で無制限）。超えたら `gemini_timeout` で failed にし、:25 の再試行に回す（TTS 30 分と合わせて 60 分のジョブに収める） |
| `R2_BUCKET` | `kikimimi-media` | アップロード先バケット名 |

- 生成バッチは `.github/workflows/hourly-generate.yml`（毎時10分 UTC・25分は取りこぼし再試行 / `workflow_dispatch` で任意枠も可）。`ffmpeg` はジョブ内で自動インストールし、`--self-check` が VOICEVOX 起動前に ffmpeg・認証・UA・Gemini をまとめて検証します。ローカルでは `python scripts/generate.py`（`--dry-run` / `--from-meta` / `--no-notify` / `--no-auto-stop` / `--force-retry` あり）。
- Gemini の応答が返らない（読み取りタイムアウト・接続断）ときは、待ち続けずに `gemini_timeout` / `gemini_network` として代替モデルへ回し、それでも駄目なら **`complete-slot(failed)` と Discord 通知を必ず出して** 次の実行（:25）に渡します（2026-12-08 の `#67` は生の `TimeoutError` が `main()` をすり抜け、15 分 49 秒待ったうえで failed 記録も通知も残しませんでした）。待ち時間は `GEMINI_TIMEOUT_SEC`、生成フェーズ全体は `GEMINI_BUDGET_SEC` で調整できます。
- 台本のレビュー用に `.github/workflows/daily-scenario.yml`（毎日 00:10 JST / `workflow_dispatch` で任意期間）があります。下記「シナリオの日次レポート」を参照してください。
- 実行ログには `slot` と `status` のみを出し、プロンプト・人格・案件内容は出力しません。Discord 通知も同じ方針（枠・状態・件数・`sceneNote` まで）。
- `wrangler.toml` は `.env` から生成します（`npm run config:sync`）。R2 のバケット名を変えるときは `wrangler.toml.example` を編集してください（`database_name` / `database_id` は生成時に `.env` で上書きされます）。

### Gemini 無料枠の配分（`GEMINI_MODEL_POOL`）

無料枠の上限は **「プロジェクト × モデル」単位**です。同じプロジェクトでキーを増やしても枠は増えない（同じ枠を共有する）ので、**負担はキーではなくモデルとプロジェクトで分けます**。

1 枠（1 時間）で Gemini を呼ぶ回数は、分割生成（60 分枠 = 本編 4 回＋ショート）・行数不足の作り直し・無音の穴埋め（最大 3 回）・校正パス・疎通で **8〜12 回**。24 枠/日だと **200〜290 回/日** になり、500 RPD のモデル 1 本では余裕が残りません（実測でも 500/500 に到達して枯れました）。

`GEMINI_MODEL_POOL` を設定すると、並べたモデルへ **枠ごとに開始位置をずらして巡回**します（同じ枠を作り直すと同じ順＝再現可能）。1 本あたりの負担は 1/N になり、`GEMINI_QUOTA_RATIO`（既定 0.75）に届きそうなモデルはその実行では使わず、別モデルへ回します。

**設定は任意です。** `hourly-generate.yml` が Variables 未設定でも 2 本プールを既定にしているため、push した時点で配分が効きます（`GEMINI_QUOTA_RATIO` は未設定なら既定 0.75）。1 モデルに戻したいときだけ、Variables に `GEMINI_MODEL_POOL=none` を入れてください。

```bash
# 推奨（どちらも 15 RPM / 250K TPM / 500 RPD の無料枠）
GEMINI_MODEL_POOL=gemini-3.5-flash-lite,gemini-3.1-flash-lite
GEMINI_QUOTA_RATIO=0.75
```

- 2 本のプールなら 1 本あたり **100〜145 回/日（枠の 20〜29%）**。作り直しが続いても 500 に届きません。
- **日次上限（429 `PerDay`）は待っても戻りません**。当たったモデルはその実行では使わず（`GEMINI_MODEL_SKIP` として次のステップにも引き継ぎ）、すぐ別モデルへ回します（`PerMinute` は従来どおり短い再試行）。
- `--self-check` で確定したモデルは `GEMINI_MODEL_RESOLVED` として生成ステップへ渡し、疎通 ping を 1 回節約します（`GEMINI_MODEL_SKIP` も同じ経路）。
- 本番（Actions の `GEMINI_API_KEY`）と開発（ローカルの `.env`）を **別プロジェクトのキー**にすると、試行錯誤で本番の日次枠を削りません。同じプロジェクトの 2 本目のキーでは枠が増えないため、`GEMINI_API_KEY` のカンマ区切り（`key1,key2`）は「別プロジェクトのキーを混ぜたとき」だけ意味があります。
- 使用量は実行ごとに 1 行でログに出ます（`[INFO] gemini usage stage=script gemini-3.5-flash-lite:calls=5/375,tokens=52000 ...`）。ここを見れば、どのモデルにどれだけ使ったか＝残りの目安が分かります。
- 枠が苦しいとき（日次上限に当たったモデルがある、または実行内の上限の 8 割に達した）は、**会話量が足りない台本の作り直しを止めて** 1 回目の台本で進めます（`--force-retry` で強制できます）。

### VOICEVOX ENGINE の置き場所（ローカル依存にするか / サーバー側に置くか）

音声合成は **Pages Functions では行いません**。台本生成と音声合成は `scripts/generate.py` を実行する側（＝生成バッチ）で完結し、`VOICEVOX_ENGINE_URL` はそのプロセスから見た ENGINE の URL です。

| 置き場所 | 設定 | 特徴 |
| --- | --- | --- |
| GitHub Actions のジョブ内（既定） | 何も設定しない（`http://127.0.0.1:50021`） | `hourly-generate.yml` の `services:` で CPU 版コンテナを起動。**あなたの PC には依存しません**（毎回 GitHub のランナー上で起動します） |
| 常時起動の自前サーバー / VPS | GitHub Variable `VOICEVOX_ENGINE_URL=https://voicevox.example.com`（`.env` も同じ値に） | 起動待ちが無くなり、話者 ID を固定できる。ENGINE には**認証機構がない**ため、公開するなら Cloudflare Tunnel + Access・IP 制限・リバースプロキシの Basic 認証などで必ず保護する（メモリ 4GB 以上を推奨） |
| セルフホストランナー | `runs-on: self-hosted` に変更 | Actions の実行時間制限を避けられる。ENGINE はランナー上で起動しておく |

- どの場合も `VOICEVOX_ENGINE_URL` はワークフローの「VOICEVOX の起動待ち」と `generate.py` の両方が同じ変数を見ます（`/version` に到達できなければ失敗します）。
- ローカルで `python scripts/generate.py` を回すときだけは、手元の Docker（`docker run --rm -p 50021:50021 voicevox/voicevox_engine:cpu-latest`）か、上記サーバーの URL が必要です。
- Pages（Cloudflare Workers）上で VOICEVOX を動かすことはできません（Python / C++ の重量級プロセスで、Workers の実行モデルに載りません）。


## シナリオの日次レポート（レビュー用）

生成された会話劇（シナリオ）をまとめて読み返すための仕組みです。
`scripts/scenario_report.py` が `POST /internal/slot-script` で D1 `slot_scripts` を
1 枠ずつ読み、R2 の `logs/{date}/{slot}.txt` と同じ体裁（`[MM:SS] 属性名: セリフ`）で
1 枚のテキストに連結します。プロンプト・人格・NG ワードは API が返さないため含まれません。

```bash
# 直近 24 時間（既定）→ .tmp/reports/scenario-*.txt
npm run report:scenario

# 期間を指定（終了枠は JST）・Discord へ .txt 添付で送る
python scripts/scenario_report.py --hours 6 --end-slot 2026-12-06T23:00 --discord

# 効果音の行を出さない / 読みの節を出さない / ネットワークなしのセルフテスト
python scripts/scenario_report.py --no-se
python scripts/scenario_report.py --no-readings
npm run report:scenario:test

# 読み辞書を VOICEVOX のユーザー辞書 JSON としても書き出す
python scripts/scenario_report.py --export-dict
```

- **手動取得（Actions）:** `Actions → Daily scenario report → Run workflow`。`hours`（既定 24）と
  必要なら `end_slot` を指定して実行し、実行結果ページの成果物
  `scenario-report-<run_number>` をダウンロードします。Discord にも送りたいときは
  `send_discord=1` にします。
- **毎日の送信:** 毎日 **00:10 JST** に前日 00:00〜23:00 の 24 枠を集計し、
  `DISCORD_WEBHOOK_SCENARIO`（未設定なら `DISCORD_WEBHOOK_ALERT`）へ **.txt 添付**で送ります。
  Discord のメッセージ本文には枠数・行数・台本が無かった枠だけを出します
  （セリフ全文は 2000 文字に収まらないため添付側）。定期実行でどちらも未設定のときは、
  黙って成功に見えないよう preflight で失敗します。
- **公開範囲（このリポジトリは PUBLIC）:** **手動実行の成果物（artifact）は GitHub に
  ログインしていれば誰でもダウンロードできます**（＝台本が公開されます）。台本は配信サイトの
  字幕 API でも配信しているため機密ではありませんが、成果物を残したくない場合は
  `send_discord=1` で Discord だけに送ってください（成果物を残さない条件に変えることもできます）。
  定期実行は成果物を作らず Discord のみです。
- **ログ秘匿:** 標準出力には枠・件数・出力パスだけを出し、セリフ本文は出しません。
  台本が 0 件のときは失敗（赤）にし、`DISCORD_WEBHOOK_ALERT` へ通知します
  （`--allow-empty` で成功扱いにもできます）。
- 出力は `.tmp/reports/`（Git 管理外）に置かれます。ファイル名は
  `scenario-<開始枠>-<終了枠>.txt` です。
- **構成の見張り（繰り返し・無言）:** 台本の前に、**閾値を超えた枠だけ**を
  `2026-12-07T21:00: 「……」12 行 / 同一文×18 / お疲れ様×18` の形で並べます
  （同じ一文の繰り返し・別れの挨拶の使い回し・「そういえば」の多用・30 秒超の無言）。
  21:00 の「お疲れ様でした。」×18、19:00 の「……」315 行のような**尺を埋めるための
  水増し**を、レポートを開いた時点で気づけるようにするためです（判定は
  `scripts/scenario_quality.py` の `repeated_line_findings()` /
  `farewell_greeting_findings()` / `topic_switch_findings()` / `long_gap_findings()`、
  `validate_meta.py` の警告と同じ関数）。Discord の本文にも該当枠だけ 1 行で出します。
- **読み（TTS）と辞書の学習状況:** 台本の直前に、辞書の語数・今日適用された語/回数・
  未使用の登録語・**読みが未固定の箇所**・VOICEVOX の誤読候補を出します
  （`--no-readings` で省略）。VOICEVOX のモーラ照合は ENGINE に到達できるときだけ
  実行し、Actions のランナーには ENGINE が無いため通常はスキップします
  （常時起動のエンジンへ向けるときは `--readings-engine https://…`）。詳しくは
  「VOICEVOX の読み間違い（読み辞書）」の「辞書の学習状況」を参照してください。
- **VOICEVOX のユーザー辞書:** Actions の実行では毎回 `--export-dict` を付けており、
  辞書（既定＋D1 `tts_readings`）を `voicevox-user_dict.json` として残します。
  手動実行の成果物には `.txt` と一緒に入ります（定期実行は残しません）。
- **誤読候補（VOICEVOX に繋がったときだけ）:** 照合できた場合は
  `readings-candidates.json`（`suggestedReadings`・候補の語/期待/実際/回数・
  読みが未固定の箇所）も残します。耳で確認した語だけを辞書へ足してください。

## 音声の保存期間（容量対策）と復元

音声 mp3 は 1 枠あたり約 28.8MB（3600 秒 × 64kbps モノラル）。そのままだと
1 日で約 690MB、1 か月で 20GB を超え、R2 の無料枠（10GB）を超えて課金が発生します。
そこで **mp3 は短命にし、会話の復元に必要なデータだけを残す** 方針にしています。

| R2 キー / D1 | 保存期間 | 中身 |
| --- | --- | --- |
| `audio/{slot}.mp3` | **1 日で自動削除** | 会話音声（いつでも再生成できる） |
| `meta/{slot}.json` | 3 日で自動削除 | 字幕・SE のタイムライン（D1 `slot_scripts.meta_json` と同一内容） |
| `logs/{date}/{slot}.txt` | 削除しない | 人が読むテキストアーカイブ（1 枠 20〜40KB） |
| `sponsors/*` | 削除しない | 案件枠の固定音声（運用側で管理） |
| D1 `slot_scripts` | 削除しない | 台本・キャスト・属性名・SE（**復元の元データ**） |

ライフサイクルは Cloudflare のダッシュボード（R2 → 対象バケット → Settings →
Object lifecycle rules）でも設定できますが、API からも入れられます。

```bash
npm run r2:lifecycle          # 現在のルールを表示
npm run r2:lifecycle:apply    # audio/ 1日・meta/ 3日・tmp/ 1日 を適用
```

### 削除された音声を戻す（会話の復元）

台本と配役は D1 `slot_scripts` に残っているため、**Gemini を使わずに音声だけ**を
作り直せます（VOICEVOX ENGINE が必要）。

```bash
# ローカル（VOICEVOX が 127.0.0.1:50021 で動いている場合）
python scripts/generate.py --rebuild 2026-12-06T18:00

# GitHub Actions から（Actions → Hourly generate → Run workflow）
#   slot: 2026-12-06T18:00 / rebuild: 1
```

`--rebuild` は `POST /internal/slot-script` で台本と VOICEVOX パラメータを読み、
TTS → ミックス → R2 アップロード → `complete-slot` をやり直します。
失敗しても配信中の枠を `failed` に落としません（`--no-complete` 相当の扱い）。

### 毎時生成の枠が丸ごと抜けたとき（スケジュールが落ちた）

2026-12-08 の 16:00 枠は、`broadcast_logs` にも `slot_scripts` にも行が無く、
**生成そのものが走っていませんでした**。原因はコードではなく GitHub Actions の
スケジューラで、`06:10Z`（＝16:00 枠の生成）と `06:25Z`（予備）の実行が
**記録ごと作られず**、次の実行は `07:22Z`（16:22 JST。この時点の「次の正時」＝
17:00 枠）でした。Actions の実行履歴が飛んでいるかどうかで見分けられます。

```bash
# 実行履歴（記録が飛んでいれば スケジューラの取りこぼし）
https://github.com/<owner>/<repo>/actions/workflows/hourly-generate.yml

# D1 に枠の行があるか（無ければ生成が一度も走っていない）
npx wrangler d1 execute kiki-mimi --remote --command \
  "SELECT slot, status, attempts FROM broadcast_logs WHERE slot = '2026-12-08T16:00'"
```

- **対策（実装済み）:** `.github/workflows/hourly-generate.yml` の発火口を
  `:10` / `:25` に加えて **`:40` / `:55`** へ増やした。生成済みの枠なら
  `alreadyGenerated` で数分で終わるため、増やしてもコストはほぼ変わらない。
- **抜けた枠をあとから埋める:** すでに終わった枠は
  `python scripts/generate.py --slot 2026-12-08T16:00`（または Actions →
  Hourly generate → Run workflow で `slot` 指定）。ただし TTS に 30 分前後かかる
  ため、**枠の終了間際に埋めても配信には間に合いません**（アーカイブ目的）。
- **気づくための見張り:** 日次レポート（`scripts/scenario_report.py`）は
  台本が無い枠を `status=missing` として一覧に残す（§7.5）。時間単位で気づきたい
  ときは `/api/current` の `status` が `pending` のまま正時を過ぎていないかを見る。

### 毎時生成が `validate_failed` になったとき

`validate_failed` は「警告が多い」ではなく、**契約エラー**（cast / attributes /
効果音キー / `t` の範囲 / NG ワードなど）で台本を採用できなかった状態です。
ログにはセリフを出さず、種類別の件数だけを残します。

```
[INFO] validate warnings=23（内容はセリフを含むため出しません）
[INFO] validate errors=2 categories=line:1,sfx:1
```

- 15 分ごとの分割生成で JSON が途中で切れた場合は、同じ範囲をやり直します
  （1 範囲の失敗で、成功した他の範囲まで捨てません）。
- 行数が足りない範囲は、**その範囲だけ**行数を増やして 1 回作り直します
  （全体を作り直す前に）。
- 再試行が契約エラーで落ちても、**前の試行で検証を通った台本**が残っていれば、
  行数が薄くてもそちらを採用します（「無音の枠」よりは会話が続く方を優先）。
- それでも失敗した枠は、Actions → Hourly generate → Run workflow で
  `slot` を指定して手動再実行できます（`rebuild` は不要）。
- 警告だけを NG にしたいときは `--strict-validate` を付けます（CI では使いません）。

## 運用スイッチ（メンテナンス・枠の休止・テーマ差し込み）

デプロイもワークフロー停止もせず、**D1 の 1〜2 行だけ**で配信を止める／差し込める。
反映は `/api/current` のキャッシュ（最大15秒）＋プレイヤーの見直し（最大5分）。

### 0) 運用コンソール（`admin.bat`。本番の `/admin` は 404）

リポジトリ直下の **`admin.bat` をダブルクリック**（＝`npm run admin:local`）すると、
`http://127.0.0.1:8789/` に運用コンソールが開きます。下の 1)〜3) を画面から操作でき
（`tools/admin/admin.html` ＋ `tools/admin/admin.js` ＋ `functions/internal/admin.ts`）、SQL を打たずに済み、
**書いた直後に「危ないところ」を警告で返す**（解除予定の枠にまだ音声が無い / スポンサー枠を休止しようとしている /
開始まで 1 時間を切っている / 停止中に予約した）。

- 画面は `public/` に置いていません（＝Cloudflare に上がらない）。本番・プレビューの `/admin` は
  `functions/_middleware.ts` が **404** を返します（`npm run check:security`・`npm run check:deploy` が毎回確認）。
- `admin.bat` は `127.0.0.1` だけで待ち受け、`/internal/*` を本番へ中継します。トークンは `.env` / `.dev.vars` から
  **サーバー側で**付けます（画面の JS には渡しません）。画面には **伏字（`••••••••`）と読み込み元だけ**を出します。
  手元で別トークンを試すときだけ画面に貼ります（貼った値も伏字のままで、入力を確定すると欄から消えます）。

- **いまの状態**: 現在枠・停止中か・解除予定・次の開店時刻・24 枠の見込み（配信済み／案件／台本と音声が揃ったか／予約）。
- **配信キュー**: いまの枠から 24 時間ぶんを上から順に並べる（いまの枠は経過バーと「残り◯分」、次以降は「あと◯時間◯分」）。
  テーマ・休止の予約と 24 時間より先の予約も同じ並びに入り、時間が来た枠から消えて自然に消化されていく。
- **全枠の停止**: 停止（解除予定は JST で入力）／解除／解除予定だけ更新。メッセージは空なら既定文。
- **枠の予約**: `theme`（お題＋ひとことメモ）か `rest`（休止の一文）を登録・取消。有効な予約 50 件を一覧。
- **トークンは画面に置きません**（`admin.bat` の中継がサーバー側で付けます）。手元で貼った場合だけ `sessionStorage`（タブを閉じれば消える。URL・localStorage・Cookie には残さない）。**欄は `type="password"` の伏字で、保存した値は入力欄に書き戻しません**（`••••••••` と読み込み元だけを表示。ブラウザの「表示」ボタン・パスワード保存の誘いも出しません）。ローカル配信も `noindex, nofollow` ＋ `no-store` ＋ `Referrer-Policy: no-referrer` ＋ CSP `default-src 'none'`（外部スクリプトを 1 本も読まない）。
- 触れるのは `system_configs`（停止の 3 キー）と `slot_plans` だけ。`base_prompt` 等の秘匿キーと
  `script_text`（一字一句固定の告知）はコンソールからは変更できない＝SQL のみ（下の 3) の注記）。
- 期限は 31 日先まで、過去の枠・過去の解除予定は 400。レート制限は `/internal/admin` だけ 60 回 / 分
  （画面は 60 秒ごとに自動更新する。`/internal/*` の 30 回 / 5 分とは別枠）。
- アクセス手順の詳細（URL・トークンの用意／ローテーション・うまくいかないとき）は **`docs/ADMIN.md`**（Git 管理外・push しない）。

#### 誰でもアクセスできませんか（管理画面の守り）

**本番には画面がありません。** `/admin`・`/admin/`・`/admin.html` は `functions/_middleware.ts` が
**404（JSON・`noindex`・`no-store`）** を返します（ループバックのホストだけは素通し＝ローカル開発を壊さない）。
画面（HTML/JS）は `tools/admin/` にあり、Cloudflare Pages には上がりません。

| 層 | 動き |
| --- | --- |
| データ | `/internal/*` は `Authorization: Bearer <INTERNAL_TOKEN>` が無いと 401。未設定なら**全拒否**（fail-closed）、比較は長さ・内容とも定時間（`functions/_lib/auth.ts`） |
| 画面 | 本番は 404。ローカル配信は `127.0.0.1` にだけ bind し、`Host` と `Origin` を検証（一致しなければ 403/421）、`/internal/*` 以外は中継しない。CSP `default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'` ＋ `Referrer-Policy: no-referrer` ＋ `Cache-Control: no-store` ＋ `noindex, nofollow` |
| トークン | `.env` / `.dev.vars` から**中継サーバーだけ**が読み、上流へ付ける（画面の JS・HTML には出さない）。画面は**伏字（`••••••••`）と読み込み元だけ**（`/local/status` は真偽と出どころを返すだけで、値も桁数も返さない）。手元で貼った場合のみ `sessionStorage` |
| 連打 | IP ごとに `/internal/admin` 60 回/分、その他 `/internal/*` 30 回/5 分で 429（`Retry-After` 付き）。256bit のトークンに総当たりは意味を持たない |
| CSRF / CORS | Cookie を使わず Bearer だけなので **CSRF は成立しない**。`Access-Control-Allow-Origin` を返さないので他サイトの JS からは読めない・操作できない（ローカル配信も CORS ヘッダを付けない） |
| 権限 | 触れるのは `system_configs` の 3 キーと `slot_plans` だけ（秘匿プロンプト・`script_text` は変更不可） |

- 本番 `/admin` が **404** であること・無認証の `GET /internal/admin` が **401** であることは `npm run check:deploy` が毎回確かめます。
  ハンドラを直接呼ぶ自己テスト（`npm run check:security`）と、ローカル配信の中継（`npm run check:admin:local`）も CI で回ります。
- **トークンは「合鍵」**です。漏れると `/internal/*` 全体（秘匿プロンプトの取得＝`next-slot-config`、音声・メタの差し替え＝`save-script`）が開きます。
  `openssl rand -hex 32`（32 バイト＝64 桁）で作り、パスワードマネージャで管理し、スクショ・チャット・URL に貼らないこと。
  漏れた疑いがあれば Pages の Secret と GitHub Secrets を**同じ新しい値**に更新してください（旧トークンはその瞬間から 401）。
- さらに絞りたい場合は **Cloudflare Zero Trust の Access** を `/internal` に付けるのが最短です（コード変更なし・無料枠 50 ユーザー）。
  Zero Trust → Access → Applications → Add（Self-hosted）→ 本番ホストのパス `/internal` → ポリシー `Allow` + `Emails`（自分のメールだけ）＋ Actions 用に Service Token。
  `/internal` まで Access で囲うと GitHub Actions の生成バッチが Service Token を要求されるため、付けるときは
  `.github/workflows/` 側にもヘッダを足してください（付けないなら Bearer のままでも守られています）。
- **ローカルの HTML にトークンを埋めたり、Electron で管理用 UI だけを作るのは？** → そのままは**動きません**（動かすには守りを壊す）。
  - 本番の `/internal/*` は **CORS ヘッダを返さない**ので、`file://`（`Origin: null`）や `http://127.0.0.1:xxxx` のページから `fetch` しても応答を読めません。JSON の POST はプリフライト（`OPTIONS`）が **405** で止まり、送信すらされません。
  - 回避策は `--disable-web-security` / Electron の `webSecurity: false` / 本番に `Access-Control-Allow-Origin` を足す、のどれか＝**守りを壊すこと**になります。
  - トークンを HTML に直書きすると、そのファイルがクラウド同期・共有・誤コミットで漏れた瞬間に「合鍵」（GitHub Actions と共用）ごと漏れます。
- **手元から本番を操作したいとき**は `admin.bat`（`npm run admin:local`）を使います。`127.0.0.1` の中継サーバーが
  トークンを付けて `/internal/*` へ流すので、CORS を緩めずに（＝本番の守りを壊さずに）操作できます。
  - `ADMIN_UPSTREAM` で中継先（既定は本番ホスト）、`--port` で待ち受けポートを変えられます。
- **ローカルの D1/R2 を相手にしたいとき**（本番は触らない）は、`npm run dev` を起動してから
  `ADMIN_UPSTREAM=http://127.0.0.1:8788 npm run admin:local` で中継先を切り替えます（画面は同じ `tools/admin/`）。
  `npm run dev` の `/admin` は画面を配らない（`public/` に置いていない）ため、UI を複製する必要はありません。

### 1) 全枠を緊急停止する（メンテナンス）

```bash
# 停止（status: "maintenance" を返し、生成バッチも動かなくなる）
npx wrangler d1 execute kiki-mimi --remote --command "INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES ('maintenance_mode','true',datetime('now')),('maintenance_message','* 本日は店内の調整のため、隣の席はお休みしています *',datetime('now'))"

# 期限つき停止（ISO8601 UTC を過ぎたら自動で再開＝止めっぱなし防止）
npx wrangler d1 execute kiki-mimi --remote --command "INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES ('maintenance_mode','true',datetime('now')),('maintenance_until','2026-12-06T08:15:00Z',datetime('now'))"

# 再開
npx wrangler d1 execute kiki-mimi --remote --command "UPDATE system_configs SET config_value='false', updated_at=datetime('now') WHERE config_key='maintenance_mode'"
```

- 再生中は 450ms のフェードで止まり、**いったん席を立たされる**（店内に残したまま無音にはしない。エラー画面は出さない）。
  入店前画面へ戻り、#entrance-alert に「お席のご案内を中断しました」＋店内アナウンス＋再開予定を出す。
- **停止中は席に着けない（締め出し）**: 停止・休止・準備中に「席に着く」を押すと、店内へ通さず
  アラートで断る（`ただいまはご入店いただけません` ＋ 次に開く時刻 ＋ 補足）。音も字幕も無い席に
  通さないので、「入ったのに何も起きない」「ドアの音だけ鳴る」状態にならない。アラートは
  `role="alert"` / `aria-live="assertive"`、表示中はボタン下の常設告知（`#entrance-notice`）を隠して
  同じ文を 2 か所に出さない。停止が明けるとアラートは `ただいま開店しました` に変わり（10 秒で自動的に消える）、
  「席に着く」で入店できる。
- **停止中は環境音も止める**: 席を立つので `cafeAudio.leave()` で環境音・効果音・会話をすべてフェードアウトする（閉店中の店内にざわめきを残さない）。
- **再開告知**: 準備中・停止中は 1 行目に店内アナウンス（`message` か既定の一文）、
  2 行目に **次に開く時刻**（例: `次の配信予定: 2026年12月7日 20時00分（あと 12 分）`。
  残り時間は時刻が確定しているときだけ）、
  3 行目に補足（`準備ができ次第、自動で開店します`）を出す。2 行目は次の順で決める
  （`public/js/notice-time.js` の `resumePlan`）。
  1. `resumeLabel`（台本と音声が用意済みの枠。API が返す。例 `2026年12月6日 19時00分より営業を再開いたします`）
  2. `maintenanceUntil`（自動停止の解除予定。分単位。例 `2026年12月8日 17時15分に再開を予定しています`）
  3. `nextSlot`（生成待ち・枠休止のときの「次の枠」。休止枠は `次の配信予定: 2026年12月7日 20時00分`、
     **生成待ち `pending` と「配信中だが音声がまだ無い」`live` は `2026年12月7日 20時00分までに開店します`**）
  4. どれも無い手動停止は「再開日時は分かり次第、この画面でお知らせします」
- **生成待ち（`pending`）・音声待ち（`live`）は「までに」と書き、残り時間も出さない**: 準備ができれば告知した
  次の枠の頭より**早く**開く。「次の配信予定」と書くとその時刻ちょうどの約束に見え、早く開いたときに告知と
  食い違う。同じ理由で `atIsUpperBound` のときは「（あと 1 時間）」も伏せる（2026-12-08 07:00 の枠は
  「あと 1 時間」と出して 11 分で開店した）。2 行目の「〜までに開店します」と 3 行目の
  「準備ができ次第、自動で開店します」だけで足りる。伏せる判定は `app.js` の `noticeCountdownAtMs(plan)`
  1 か所（告知の HTML と毎秒の描き直しが同じ関数を通る）。
- **「配信中」でも音声がまだ無い枠は、字幕を始めない**: `/api/current` は `broadcast_logs.status='done'` で
  `live` を返すが、生成直後・R2 への反映待ちで mp3 がまだ 404 のことがある。そのまま始めると
  **ドアの音だけして会話が無く、字幕だけが進む**。プレイヤーは `audio.probeDialogue()` で実際の
  読み込みを確かめ、**読み直しても駄目だった（確定）ときだけ**告知へ戻して `retryAfterSec` 後に取り直す
  （時間切れ＝遅い回線は再生を続ける）。告知からの復帰も、音声が読めるまで入店の演出（ドアの音）を鳴らさない。
  枠の途中で読めなくなった場合も `audio.onDialogueUnavailable` で同じ扱いにする。
- **生成が失敗した枠（`status: "pending"`）も告知に含める**: その枠の台本・音声が無い＝
  開店できていない状態なので、「* ただいま店内の準備をしております *」に次の枠の時刻を添える
  （`NOTICE_STATUSES` に `pending` を含む）。生成バッチの取りこぼしで 1 時間空いても、
  来店者は「いつ戻ればよいか」が分かる。
- **残り時間はサーバ時刻基準**: `/api/current` の `serverNowMs` との差（`state.serverSkewMs`）を
  足して数えるので、端末の時計が数分ずれていても「あと何分」がずれない（1 秒ごとに更新）。
- **入店前画面の順序**: 停止中に入店すると「* ただいま店内の準備をしております *」と次に開く時刻を
  最初に表示し、「* 隣の席の気配に耳を澄ませています *」は挟まない。入店前画面はふだん 5 分ごとに
  見直し、**停止中（告知を出している間）は 15 秒ごと**に見直して開店を早く見つける（`NOTICE_POLL_MS`）。
- **再開の準備（メンテナンス中の例外生成）**: `maintenance_until` があるとき、その時刻に**重なる枠**だけは生成バッチが生成を許可する（`next-slot-config` の `resumable` 判定＋ `scripts/should_skip_generation.py` が `/api/current` の `maintenanceUntil` を見て `SKIP_GENERATE` を決める）。これにより再開後の台本と音声が用意でき、`resumeLabel` を出せる。解除予定が無い（手動停止の）ときは従来どおり何も生成しない。
- 生成バッチは開始直後の判定で終了し、Gemini / VOICEVOX / R2 を消費しない。
- **期限つき停止（自動復旧）**: `maintenance_until`（ISO8601 UTC）を併記すると、その時刻を過ぎた時点で `/api/current` は通常配信へ自動で戻る（止めっぱなし防止）。
- **クォータ枯渇時の自動停止**: 生成バッチが Gemini の **日次クォータ枯渇（429 / `PerDay`）** を検知すると、自分で `POST /internal/system-config` を叩いて `maintenance_mode='true'`（`maintenance_message`＝臨時休業の一文、`maintenance_until`＝翌 08:15 UTC）へ切り替え、Discord へ通知する。**毎分のレート制限（`PerMinute`）では停止しない**（次の枠で自然回復するため）。`GEMINI_MODEL_POOL` を使っているときは、**プールの全モデルが尽きた場合だけ**停止する（1 本尽きても他のモデルで生成を続ける。`gemini_quota_day`）。止めたくないときは `scripts/generate.py --no-auto-stop`。
- **D1 を直接触らずに切り替える**: 同じ更新は `POST /internal/system-config`（Bearer）でもできる。`{"updates":{"maintenance_mode":"true","maintenance_message":"…","maintenance_until":"…"}}` を送り、解除は `null` を渡す（キーは allowlist のみ・それ以外は 400）。

### 2) 特定の枠だけ休止する

```bash
npx wrangler d1 execute kiki-mimi --remote --command "INSERT OR REPLACE INTO slot_plans (target_slot, kind, message, is_active) VALUES ('2026-12-06T21:00','rest','* この時間帯の席は少し静かにしております *',1)"
```

### 3) テーマでシナリオを差し込む（推奨）

```bash
npx wrangler d1 execute kiki-mimi --remote --command "INSERT OR REPLACE INTO slot_plans (target_slot, kind, theme, brief, pr_label, is_active, note) VALUES ('2026-12-06T21:00','theme','雨の日の珈琲豆','焙煎の話は軽く触れる程度',NULL,1,'企画回')"
```

- お題だけ渡して、キャストに自由に喋らせる（既存のプロンプト・NGワード検証に乗る）。
- 一字一句固定したい告知だけ `kind='script'` ＋ `script_text`。
- **前枠の生成（毎時10分）までに登録**する。done 済みの枠は再生成されない。
- 取り消しは `UPDATE slot_plans SET is_active=0, updated_at=datetime('now') WHERE target_slot='...'`。

### 4) 1人枠（電話）を出す・出さない

```bash
# 出さない（2人以上に固定。既定は 'phone' = 1人枠は電話として出す）
npx wrangler d1 execute kiki-mimi --remote --command \
  "INSERT OR REPLACE INTO system_configs (config_key, config_value, updated_at) VALUES ('solo_mode','off',datetime('now'))"

# 電話の1人枠に戻す（行を消す）
npx wrangler d1 execute kiki-mimi --remote --command \
  "DELETE FROM system_configs WHERE config_key='solo_mode'"
```

- 1人枠は相手が `cast` に居ないため、**電話**として書かせます（冒頭 3 行以内に「もしもし」）。
  独り言の枠は `validate_meta.py --phone` が警告します。
- カウンターでマスターと話している形にしたい場合は、マスターを `characters` に足して
  2 人枠にしてください（マスターの声だけ字幕だけ、という片側発話は台本の契約外）。

### 5) VOICEVOX の読みを直す

`system_configs.tts_readings` に JSON を入れます（既定辞書は `scripts/scenario_quality.py`）。
詳細は「VOICEVOX の読み間違い（読み辞書）」を参照してください。

案件枠（`sponsor_schedules` の固定 MP3）と重なった場合は案件が優先される。詳細は `docs/OVERVIEW.md` §6.3・§7.4。

---

## クローズドテスト（オンライン先行確認）

ローカル確認が済んだら、まず **限定公開のオンライン環境**で確認します。
`closed-test` ブランチとしてデプロイすると `https://closed-test.kiki-mimi-cafe.pages.dev` が払い出され、本番ドメインはまだ触りません。

```bash
# 1) Cloudflare へログイン（ブラウザが開く）
npx wrangler login

# 2) D1 / R2 を作成し、.env の D1_DATABASE_ID を実値にして wrangler.toml を生成
npx wrangler d1 create kiki-mimi
npx wrangler r2 bucket create kikimimi-media
npm run config:sync

# 3) リモート DB にスキーマとシード（キャスト設定・システム設定）を投入
npm run db:schema:remote
npm run db:seed:remote

# 4) Pages プロジェクト作成（初回のみ）＋ Internal API のトークン
npm run pages:project:create
npx wrangler pages secret put INTERNAL_TOKEN --project-name kiki-mimi-cafe

# 5) クローズドテスト用にデプロイ
npm run pages:deploy:closed

# 6) 確認
curl -s  https://closed-test.kiki-mimi-cafe.pages.dev/api/current | head -c 400
curl -sI https://closed-test.kiki-mimi-cafe.pages.dev/ | grep -i x-robots-tag
curl -s  https://closed-test.kiki-mimi-cafe.pages.dev/robots.txt
```

**クローズドテスト中の保護（設定不要・自動）**

| 仕組み | 動き |
| --- | --- |
| `functions/_middleware.ts` | `PRODUCTION_HOST` と一致しないホストの全レスポンスに `X-Robots-Tag: noindex, nofollow` を付与 |
| `functions/robots.txt.ts` | 本番以外は `Disallow: /`、本番ホストのみ `Allow: /` を返す |
| `wrangler.toml.example` の `PRODUCTION_HOST` | `kikimimi.lifewarelab.com`。**カスタムドメインを変えたらここも変えて `npm run config:sync`**（未設定なら全ホスト noindex の安全側） |
| `public/_headers` | `nosniff` / `X-Frame-Options: DENY` などの静的配信ヘッダ |

さらに URL 自体を限定したい場合は、Cloudflare Zero Trust の **Access** で
`closed-test.kiki-mimi-cafe.pages.dev` にアプリケーションを作成し、メール許可リストのポリシーを付けます（無料枠 50 ユーザー）。

**本番公開時の手順**

```bash
npm run pages:deploy:prod      # 中で assets:stamp → branch=main へ本番デプロイ
npm run check:deploy           # 配信後の確認（--token "$INTERNAL_TOKEN" で API まで）
```

> デプロイのたびに `scripts/asset_versions.py` が走り、`public/*.html` の `?v=` を
> 最新の内容ハッシュへ更新します（古い JS を掴ませないため。詳細は
> 「画面の JS のキャッシュ（`?v=` を付ける理由）」）。
>
> 確認を `curl -sI` で行わないこと：HEAD は Functions に届かず、Pages の
> SPA フォールバックが **200 + `index.html`** を返します（未配信でも 200）。
> `npm run check:deploy` は GET だけを使い、`?v=` 付きで取った中身の
> ハッシュまで照合するので「配信したつもり」を見逃しません。
>
> `wrangler pages deploy` が `Authentication error [code: 10000]` で止まる場合は、
> `CLOUDFLARE_API_TOKEN` に **Account → Cloudflare Pages:Edit** が足りていません
> （R2/D1 だけの権限ではデプロイできません）。

1. Pages のカスタムドメインに `kikimimi.lifewarelab.com` を追加（DNS は同アカウントの `lifewarelab.com` ゾーン）
2. `PRODUCTION_HOST` が実際のドメインと一致していることを確認（一致しないと本番でも noindex になる）
3. 余裕があれば Access のポリシーを外す（`*.pages.dev` は noindex のままなので直接アクセスは残る点に注意）

> `INTERNAL_TOKEN` は Pages の Secret と GitHub Secrets に**同じ値**を入れます。未設定の場合 `/internal/*` はすべて拒否（fail-closed）され、生成バッチが台本を保存できません。

## 設計方針（公開リポジトリの前提）

- **キャラクターは属性名で表示**する（例:「若い男性」「落ち着いた女性」）。属性名は枠ごとに生成側が決め（`meta.attributes`）、1時間の枠内では変わりません。作中に VOICEVOX の話者名は出さず、クレジット欄にのみ表記します。
- **シナリオの方向性**: 1時間を通して会話が続く形（話題は3〜5分ごとに切り替え）／中庸〜ポジティブ寄り／不快・差別・マウント表現なし。入店時は `* 隣の席の気配に耳を澄ませています *` に続けて、その枠の空気感を1行だけ表示します（方針の詳細は非公開ドキュメントで管理）。
- **プロンプト・人格・NG ワード・VOICEVOX の話者割当は D1 にのみ保存**します。`schema.sql` は DDL のみ、実データは Git 管理外の `seed/seed.sql` から投入します。
- GitHub Actions のログには `[INFO] slot=... status=done` 等のステータスのみを出し、プロンプトやキャスト設定は出力しません。

## クレジット

- 音声合成: [VOICEVOX](https://voicevox.hiroshiba.jp/)（各キャラクターの規約に従います）
  - 画面表記: `VOICEVOX:青山龍星 / 玄野武宏 / 白上虎太郎 / 九州そら / 春日部つむぎ / 雨晴はう`
- 効果音: [Pixabay](https://pixabay.com/)（詳細は `public/sounds/CREDITS.md`）
- ホスティング: Cloudflare Pages / D1 / R2, GitHub Actions, Google Gemini API
- 運営: [LifeWareLab](https://lifewarelab.com/)（フッターはロゴ `public/img/lifewarelab-logo.svg` のみ。URL のテキスト表記は置かず、ロゴ自体をリンクにしている）

## ご案内ページ

`public/` 配下に以下の静的ページがあります（本文は `scripts/gen_pages.py` で生成、`npm run pages:build` で再生成）。

| パス | 内容 |
| --- | --- |
| `about.html` | KIKI-MIMIについて（コンセプト・名前の由来・楽しみ方・仕組み・クレジット・運営） |
| `terms.html` | 利用規約 |
| `privacy.html` | プライバシーポリシー |
| `disclaimer.html` | 免責事項 |

## アイコン / ファビコン

配布用のアイコン一式は **`kiki-mimi icon.svg` と `favicon.ico`（リポジトリ直下）から生成**します。手作業でサイズ違いを作らないでください。

```bash
npm run icons:build   # = node scripts/build_icons.mjs（sharp を使用）
```

| 出力 | 用途 |
| --- | --- |
| `public/favicon.ico` | ブラウザのタブ（16/24/32/48/64/128/256 の 7 サイズ入り。元 ICO のコピー） |
| `public/apple-touch-icon.png` | iOS のホーム画面（180×180。透過は背景色 `#18120D` で埋める） |
| `public/img/icon-32.png` | タブ・ブックマークの高解像度向け |
| `public/img/icon-192.png` / `icon-512.png` | Android・PWA（`purpose: any`） |
| `public/img/icon-maskable-512.png` | Android のアダプティブアイコン（`purpose: maskable`。外周 10% を内側に寄せてセーフゾーンを確保） |
| `public/site.webmanifest` | PWA マニフェスト（名前・テーマ色 `#18120D`・上記アイコン） |

- `<head>` に読み込むタグは 5 ページ共通で次の 6 行（`index.html` と `scripts/gen_pages.py` の `page_head()` に入れてあります）:
  ```html
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/img/icon-32.png">
  <link rel="icon" type="image/png" sizes="192x192" href="/img/icon-192.png">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta name="theme-color" content="#18120D">
  ```
- キャッシュは `public/_headers` で指定（`/favicon.ico`・`/apple-touch-icon.png`・`/img/*` は 24 時間、`/site.webmanifest` は 1 時間＋`application/manifest+json`、`/js/*` は 24 時間＝URL に内容ハッシュが付く前提）
- JS は参照 URL に内容ハッシュ（`?v=…`）を付ける（`npm run assets:stamp` / `gen_pages.py` / デプロイ時に自動更新）。理由は「画面の JS のキャッシュ（`?v=` を付ける理由）」を参照
- アイコンを差し替えるときは元ファイルを置き換えて `npm run icons:build` → `git status` で `public/` の生成物を確認 → コミット（生成物もリポジトリに含めます）

## アクセス解析（Google Analytics 4）

測定IDを入れるのは **`public/js/analytics.js` の 1 行だけ**です。全ページ（`index.html` と生成した 4 ページ）が同じファイルを `defer` で読み込みます。

```js
// public/js/analytics.js
const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';   // ← GA4 の測定IDに置き換える（例: 'G-ABC123XYZ9'）
```

- **測定IDの場所:** GA4 管理画面 → 管理 → データストリーム → ウェブ → 「測定ID」（`G-` で始まる ID。`UA-` のユニバーサル アナリティクスは不可）
- **未設定でも安全:** プレースホルダ（`G-XXXXXXXXXX`）のまま／空文字なら、タグを読み込まないだけで 404 も警告も出ません
- **ローカルは計測しない:** `localhost` / `127.0.0.1` では自動的に無効（開発中のデータ混入を防ぐ）
- **計測するホストの制御:** `GA_ALLOWED_HOSTS = []`（既定 = localhost 以外すべて）。本番ドメインだけで計測したい場合は `['kikimimi.lifewarelab.com']` を設定
- **ページを増やすとき:** `<head>` に `<script src="./js/analytics.js" defer></script>` を 1 行足す（`scripts/gen_pages.py` の `page_head()` は対応済み）
- **表記:** `privacy.html` の「5. 外部サービスの利用」「6. Cookie・アクセス解析・広告について」に GA4・Cookie・オプトアウトを記載済み。解析ツールを変えたらこの記載も更新すること
- 測定IDは計測タグとして HTML に載る公開情報です（秘匿扱い不要）。`G-` ID を知っていれば誰でもイベントを送れる点だけ留意

## ライセンス

コードは MIT 相当の扱いを想定していますが、音声・効果音・キャラクターには各提供元のライセンスが適用されます。
