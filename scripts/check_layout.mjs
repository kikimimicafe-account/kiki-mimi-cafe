#!/usr/bin/env node
/* =========================================================
 * 着席画面のレイアウト（「隣のテーブル」・会話ログ・フッター）のセルフテスト
 * ---------------------------------------------------------
 * 「隣のテーブル」のメンバー欄（#table-roster-section）はヘッダーの直下に置く。
 * 誰がそこに座っているかを先に示し、その下へ会話を流す（話し手の点灯と
 * 最新のセリフが近いので、誰の発話かが目で追える）。
 *
 * 字幕は **最新行を一番上** に置き、古い行ほど下へ積み重ねる（#subtitle-stage は flex-col で
 * 最新行（内容の高さ）＋履歴（内容の高さ・`shrink-0` の行を、枠に収まるだけ））。
 * 字幕の枠は absolute で高さを持たないので、行数・行の長さで 100svh の枠が伸び縮みしない
 * （スクロールしない）。枠に収まらない古い行は下端のフェードで切る（行を潰さない＝
 * 文字が半端に見切れない）。音響はイヤホン基準の既定 30%（環境音・効果音）であることも固定する。
 *
 *   npm run check:layout
 * ========================================================= */

import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const appSource = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');

let failed = 0;
const ok = (label) => console.log(`[OK] ${label}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};

const count = (needle) => html.split(needle).length - 1;

if (count('id="table-roster-section"') === 1) ok('roster は 1 か所');
else ng('roster の数', `${count('id="table-roster-section"')} か所（1 か所にする）`);

const mainOpen = html.indexOf('<main ');
const mainClose = html.indexOf('</main>', mainOpen);
if (mainOpen < 0 || mainClose < 0) {
  ng('main が見つからない', '<main> ... </main> が必要');
} else {
  const main = html.slice(mainOpen, mainClose);
  const history = main.indexOf('id="subtitle-history"');
  const current = main.indexOf('id="subtitle-current"');

  if (history >= 0 && current >= 0 && current < history) ok('最新行は履歴の上（新しい順に下へ積む）');
  else ng('字幕ステージの順序', 'current < history の順にする（最新のセリフを一番上）');

  const historyTag = main.match(/<div id="subtitle-history"[^>]*>/)?.[0] || '';
  // 履歴は「上＝新しい」順に内容の高さで積み重なる（枠を超えた古い行は切る）
  if (/\bflex\b/.test(historyTag) && /\bflex-col\b/.test(historyTag) && /\bflex-1\b/.test(historyTag) && /\bmin-h-0\b/.test(historyTag)) {
    ok('履歴は最新から下へ積み重ねる（flex-col + flex-1）');
  } else {
    ng('履歴の積み方', '#subtitle-history は flex flex-col flex-1 min-h-0 にする');
  }
  if (/\bmin-h-0\b/.test(historyTag) && /\boverflow-hidden\b/.test(historyTag)) {
    ok('履歴は溢れを切って高さを固定する');
  } else {
    ng('履歴の高さ', '#subtitle-history に min-h-0 overflow-hidden を付ける');
  }
  if (/\baria-hidden="true"/.test(historyTag)) {
    ok('履歴は読み上げ対象外（現在行だけを通知する）');
  } else {
    ng('履歴の aria', '#subtitle-history は aria-hidden="true" にする（aria-live の二重読み上げ防止）');
  }
  // 古い行は「潰さず」に切る（潰すと 1 行の途中で見切れて汚く見える）
  if (/#subtitle-history\s*\{[^}]*mask-image/.test(html)) {
    ok('枠に収まらない古い行は下端のフェードで切る');
  } else {
    ng('履歴の切れ方', '#subtitle-history に mask-image（下端フェード）を付ける');
  }

  const currentTag = main.match(/<div id="subtitle-current"[^>]*>/)?.[0] || '';
  // 最新行は内容の高さ（潰さない）。長すぎるときだけ max-h-full で切る
  if (/\bshrink-0\b/.test(currentTag) && /\bmax-h-full\b/.test(currentTag) && /\boverflow-hidden\b/.test(currentTag)) {
    ok('最新行は内容の高さで潰さない（shrink-0 + max-h-full + overflow-hidden）');
  } else {
    ng('最新行の高さ', '#subtitle-current は shrink-0 max-h-full overflow-hidden にする');
  }

  const stageTag = main.match(/<div id="subtitle-stage"[^>]*>/)?.[0] || '';
  // absolute にして親の高さに影響させない（flex アイテムのままだと内容の高さが
  // 親の max-content になり、セリフが長いと画面（100svh）が伸びてスクロールが出る）
  if (
    /\babsolute\b/.test(stageTag) &&
    /\bflex\b/.test(stageTag) &&
    /\bflex-col\b/.test(stageTag) &&
    /inset-x-gutter-lg/.test(stageTag) &&
    /bottom-gutter-md/.test(stageTag)
  ) {
    ok('字幕ステージは absolute（高さを持たず、内容で画面が伸びない）');
  } else {
    ng(
      '字幕ステージの置き方',
      '#subtitle-stage は absolute inset-x-gutter-lg top-gutter-md bottom-gutter-md flex flex-col にする'
    );
  }
}

// フレーム自体が伸び縮みしないこと: main は高さを持ち、溢れを切る（絶対配置の基準）。
// min-h は「潰れすぎない」ための床で、小さくしないと 320×568 のような小型端末
// （PR バッジ + 4 人の混雑時）で合計が画面を超えてページにスクロールが出る。
const mainTag = html.match(/<main class="([^"]*)"[^>]*aria-live="polite"/)?.[1] || '';
if (/\boverflow-hidden\b/.test(mainTag) && /min-h-\[120px\]/.test(mainTag) && /\bflex-1\b/.test(mainTag)) {
  ok('字幕の枠は内容に依存しない（flex-1 + min-h-120px + overflow-hidden）');
} else {
  ng('字幕の枠の高さ', '<main> は flex-1 min-h-[120px] overflow-hidden にする（小画面でスクロールを出さない）');
}

if (/\brelative\b/.test(mainTag)) {
  ok('main は relative（字幕ステージの基準位置）');
} else {
  ng('main の位置指定', '<main> は relative にする（字幕ステージが absolute のため）');
}

// 着席画面は高さを画面（100svh）に固定する。min-h だけだと字幕の内容で
// セクションが伸び、ページにスクロールが出る。
const seatedTag = html.match(/<section id="state-seated" class="([^"]*)"/)?.[1] || '';
if (/h-\[100svh\]/.test(seatedTag)) {
  ok('着席画面は 100svh に固定（内容でページが伸びない）');
} else {
  ng('着席画面の高さ', '#state-seated に h-[100svh]（デスクトップは sm:h-auto）を付ける');
}

// 履歴は「最新の 1 行＋枠に収まるだけ」。4 行固定に戻すと、縦に空いたスペースが
// 使われないままになる（＝ユーザーの「スペースを最大限使う」要望に反する）。
const historyMaxRows = Number(appSource.match(/const HISTORY_MAX_ROWS = (\d+);/)?.[1] || 0);
if (historyMaxRows >= 8) ok(`字幕の履歴は枠に収まるだけ積む（HISTORY_MAX_ROWS=${historyMaxRows}）`);
else ng('字幕履歴の上限', 'app.js の HISTORY_MAX_ROWS を 8 以上にする（4 行固定に戻さない）');

// 表示は「最新が一番上」。state.history は古い→新しい順に溜めているので、描くときに反転する。
if (/state\.history\.slice\(\)\.reverse\(\)/.test(appSource)) {
  ok('履歴は最新を一番上に描く（新しい順に下へ積む）');
} else {
  ng('履歴の並び', 'renderHistory() は state.history.slice().reverse() で最新を先頭に描く');
}

// 保持している行を全部描く（固定スロットぶんだけ描くと、下が空いたままになる）
if (/subtitleHistory\.innerHTML = rows\s*\.map\(/.test(appSource)) {
  ok('履歴は保持している行を全部描く（＝空いた高さいっぱいまで下へ伸びる）');
} else {
  ng('履歴の描画', 'renderHistory() は rows.map(...) で保持している行をすべて描く');
}

// 濃さは「上（新しい）ほど濃く、下（古い）ほど薄い」＝単調減少（下限つき）。
const opacityTop = Number(appSource.match(/const HISTORY_OPACITY_TOP = ([\d.]+);/)?.[1] || 0);
const opacityStep = Number(appSource.match(/const HISTORY_OPACITY_STEP = ([\d.]+);/)?.[1] || 0);
const opacityFloor = Number(appSource.match(/const HISTORY_OPACITY_FLOOR = ([\d.]+);/)?.[1] || 0);
if (opacityTop > 0 && opacityStep > 0 && opacityFloor > 0 && opacityTop > opacityFloor) {
  ok('履歴の濃さは上（新しい）ほど濃い（下限つきの単調減少）');
} else {
  ng('履歴の濃さ', 'HISTORY_OPACITY_TOP / _STEP / _FLOOR を置き、下へ行くほど薄く（下限あり）にする');
}

if (/\bHISTORY_SLOTS\b|\bHISTORY_LIMIT\b|\bHISTORY_OPACITY\b/.test(appSource)) {
  ng('古い履歴定数の残骸', 'app.js に HISTORY_SLOTS / HISTORY_LIMIT / HISTORY_OPACITY を残さない');
} else {
  ok('履歴の定数は HISTORY_MAX_ROWS と濃さの 3 定数に統一されている');
}

// 履歴は innerHTML を写さず、名前と本文から小さめ（13px・最大2行）に描き直す。
// innerHTML を写すと 17px のまま入り、固定スロットから溢れて行が動いてしまう。
if (/state\.history\.push\(state\.lastEvent\)/.test(appSource)) {
  ok('履歴はイベント（名前・本文）で保持する');
} else if (/state\.history\.push\(subtitleCurrent\.innerHTML\)/.test(appSource)) {
  ng('履歴の保持', '履歴に innerHTML を積まない（state.lastEvent を積む）');
} else {
  ng('履歴の保持', 'pushHistory() は state.history.push(state.lastEvent) にする');
}

if (/line-clamp-2/.test(appSource)) {
  ok('履歴の行は最大2行に収める（スロットから溢れない）');
} else {
  ng('履歴の行数', 'historyHtml() で line-clamp-2 を付ける');
}

// 履歴の行は「属性ラベル（10px）」と「本文（13px）」を**行を分けて**描く（2026-12）。
// 同じ行に並べると 10px の名前と 13px の本文がひと続きの文に見え、
// 誰が話しているのか目で追えない（区切りの「：」を挟んでも足りなかった）。
{
  const historyFn = appSource.match(/function historyHtml\(entry\) \{([\s\S]*?)\n {2}\}/)?.[1] || '';
  if (/flex flex-col/.test(historyFn)) {
    ok('履歴の行は属性ラベルと本文を縦に分けて描く');
  } else {
    ng('履歴の区切り', 'historyHtml() は flex flex-col で名前と本文を別の行にする');
  }
  if (/entry\.speaker/.test(historyFn) && /text-\[10px\]/.test(historyFn)) {
    ok('履歴の行は属性ラベル（10px）を持つ');
  } else {
    ng('履歴のラベル', 'historyHtml() で話者名を text-[10px] のラベルとして描く');
  }
  if (/：/.test(historyFn)) {
    ng('履歴の区切り記号', 'ラベルと本文は行を分けるので「：」は付けない（付けると文が二重に区切られる）');
  } else {
    ok('履歴の行に「：」を挟まない（行を分けたので区切り記号は不要）');
  }
  if (/line-clamp-2[^`]*\$\{escapeHtml\(entry\.text/.test(historyFn)) {
    ok('履歴の本文は折り返し2行まで（ラベルは本文の外）');
  } else {
    ng('履歴の本文', 'historyHtml() は本文を line-clamp-2 の <p> に分けて描く');
  }
}

if (/const AMBIENCE_VOLUME_DEFAULT = 30;/.test(appSource)) {
  ok('環境音・効果音の既定値は 30%（イヤホン基準）');
} else {
  ng('音量の既定値', 'app.js の AMBIENCE_VOLUME_DEFAULT を 30 にする');
}

// 人数情報（presentIds）が無い旧台本でも、空配列でメンバー欄を消さない
if (/event\.presentIds && event\.presentIds\.length/.test(appSource)) {
  ok('人数情報の無い行は全員表示（メンバー欄が消えない）');
} else {
  ng('人数表示のフォールバック', 'renderSubtitleStage は空の presentIds を null として扱う');
}

// `present` は人数が変わった行にしか入らない。無い行（効果音など）で直前の人数を
// 引き継がないと、抜けた人が一瞬だけ復帰して見える（2026-12-08 の観察）。
if (
  /if \(event\.presentIds && event\.presentIds\.length\) \{/.test(appSource) &&
  /: state\.presentIds;/.test(appSource)
) {
  ok('人数は効果音の行でも保持（抜けた人が復帰しない）');
} else {
  ng(
    '人数の保持',
    'renderSubtitleStage は event.presentIds が無い行で state.presentIds を引き継ぐ'
  );
}

if (/\bid="slider-ambience"[^>]*\bvalue="30"/.test(html)) {
  ok('音量スライダーの初期値も 30%');
} else {
  ng('音量スライダーの初期値', '#slider-ambience の value を 30 にする');
}

if (/\bid="val-ambience"[^>]*>30</.test(html)) {
  ok('音量表示の初期値も 30%');
} else {
  ng('音量表示の初期値', '#val-ambience の初期表示を 30 にする');
}

/*
 * 音量の開閉ボタン（2026-12）。閉じているときも矢印（∨）をラベルのすぐ横に出す。
 * 要約（`ml-auto`）より後ろに置くと、狭い画面で要約に押し出されて右端へ飛び、
 * 開いている「音量を閉じる」だけ矢印がラベルの横、という不揃いになる。
 * ラベルは折り返さない（折り返すと矢印が 2 行目の横へずれる）。
 */
const volumeToggle = (html.match(/<button id="btn-volume-toggle"[\s\S]*?<\/button>/) || [''])[0];
const volumeIconAt = volumeToggle.indexOf('id="volume-toggle-icon"');
const volumeSummaryAt = volumeToggle.indexOf('id="volume-summary"');
if (volumeIconAt >= 0 && volumeSummaryAt > volumeIconAt) {
  ok('音量の開閉矢印はラベルの横（要約より前）');
} else {
  ng('音量の開閉矢印の位置', '#volume-toggle-icon は #volume-summary より前に置く');
}

const volumeLabelTag = volumeToggle.match(/<span id="volume-toggle-label"[^>]*>/)?.[0] || '';
if (/\bshrink-0\b/.test(volumeLabelTag) && /\bwhitespace-nowrap\b/.test(volumeLabelTag)) {
  ok('音量のラベルは折り返さない（矢印がラベルの横に残る）');
} else {
  ng('音量のラベル', '#volume-toggle-label に shrink-0 whitespace-nowrap を付ける');
}

const roster = html.indexOf('id="table-roster-section"');
const controls = html.indexOf('id="seated-controls"');
const headerClose = html.indexOf('</header>');
const prBanner = html.indexOf('id="pr-banner"');

// 「隣のテーブル」はヘッダーの直下（main の外）。誰が座っているかを最初に示し、
// その下へ会話を流す（下に置くと最新の会話の真上に来て、ログが分断される）。
if (headerClose >= 0 && roster > headerClose && roster < mainOpen) ok('roster はヘッダーの直下（main の外）');
else ng('roster の位置', '#table-roster-section は </header> の直後に置く');

if (roster >= 0 && roster < mainOpen) ok('roster は字幕より上');
else ng('roster と字幕の順序', 'roster < main（字幕）の順にする');

if (prBanner < 0 || (roster < prBanner && prBanner < mainOpen)) ok('PR バッジは roster の下・字幕の上');
else ng('PR バッジの位置', '#pr-banner は roster と main の間に置く');

if (roster >= 0 && controls > roster) ok('roster は音声コントロールより上');
else ng('roster とフッターの順序', 'roster < #seated-controls の順にする');

/*
 * 発話中の点灯（2026-12-10 の点検で発見）。
 * app.js はチップの `data-speaking` を付け替えるだけでクラス名を変えないため、
 * 点灯の色と明滅が index.html の <style> に無いと **誰が話しているかが出ない**
 * （実際、CSS が 1 行も無く、チップは灰色のまま・点（1.5px）は色が無くて
 * 見えていなかった）。
 */
const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
const cssRule = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return styleBlock.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] || '';
};
const speakingChip = cssRule('.roster-chip[data-speaking="true"]');
if (/border-color:\s*#FFB778/i.test(speakingChip) && /background-color:\s*#3B332D/i.test(speakingChip) && /color:\s*#FFB778/i.test(speakingChip)) {
  ok('発話中のチップは枠・地・文字を primary 系へ変える');
} else {
  ng('発話中のチップの色', '.roster-chip[data-speaking="true"] に border-color / background-color / color を書く');
}
if (/background-color:\s*#/i.test(cssRule('.roster-dot'))) ok('点は色を持つ（色が無いと 1.5px は見えない）');
else ng('点の色', '.roster-dot に background-color を書く');

const speakingDot = cssRule('.roster-chip[data-speaking="true"] .roster-dot');
if (/background-color:\s*#FFB778/i.test(speakingDot) && /animation:\s*softPulse/.test(speakingDot)) {
  ok('発話中の点は primary で明滅する（ON AIR と同じ softPulse）');
} else {
  ng('発話中の点', '.roster-chip[data-speaking="true"] .roster-dot に primary と animation: softPulse を書く');
}
if (/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.roster-chip\[data-speaking="true"\]\s+\.roster-dot\s*\{[^}]*animation:\s*none/.test(styleBlock)) {
  ok('動きを減らす設定では点を明滅させない');
} else {
  ng('点の明滅の配慮', 'prefers-reduced-motion: reduce で .roster-chip[data-speaking="true"] .roster-dot の animation を none にする');
}
if (/const next = speaking \? 'true' : 'false'/.test(appSource) && /dataset\.speaking = next/.test(appSource)) {
  ok('app.js は点灯を data-speaking の付け替えだけで行う（構造は作り直さない）');
} else {
  ng('点灯の付け替え', 'app.js の paintRosterActive は data-speaking を true/false で付け替える');
}

if (!/<!--\s*Subtle Divider\s*-->/.test(html)) ok('重複した区切り線は無い');
else ng('区切り線', '会話ログを分断する Subtle Divider を残さない');

// 再生画面の運営ロゴは中央に置く（スマホで右端に寄ると窮屈に見える）
const seatedStart = html.indexOf('id="state-seated"');
const seatedFooter = seatedStart >= 0 ? html.slice(seatedStart) : '';
const footerTag = seatedFooter.match(/<footer class="([^"]*)"[^>]*>\s*<nav aria-label="ご案内"/)?.[1] || '';
if (/\bflex-col\b/.test(footerTag) && /\bitems-center\b/.test(footerTag)) {
  ok('再生画面のフッターは中央寄せ（flex-col items-center）');
} else {
  ng('再生画面フッターの配置', '再生画面の <footer> は flex flex-col items-center にする');
}

/* --- 再生画面のフッターは運営ロゴだけ（2026-12。再生ボタンの近くの誤タップで別ページへ飛ばさない）
 * 入店前画面のフッターは表記・リンクとも残す（利用規約・プライバシーポリシー等の入口）。
 * ご案内リンクは DOM に残す（外部・検索からは辿れる）が、再生画面では表示しない。
 * `[hidden]` は Tailwind の flex に負けるため、インラインの `display: none` で消している。 */
const entranceFooter = seatedStart >= 0 ? html.slice(0, seatedStart) : html;

const seatedGuideNav = seatedFooter.match(/<nav aria-label="ご案内"[^>]*>/)?.[0] || '';
if (/style="display:\s*none"/.test(seatedGuideNav)) {
  ok('再生画面のご案内リンクは非表示');
} else {
  ng('再生画面のご案内リンク', 'id="seated-footer-nav" の <nav aria-label="ご案内"> に style="display: none" を書く');
}

const entranceGuideNavs = [...entranceFooter.matchAll(/<nav aria-label="ご案内"[^>]*>/g)].map((matched) => matched[0]);
const hiddenEntranceNavs = entranceGuideNavs.filter((tag) => /style="display:\s*none"/.test(tag));
if (entranceGuideNavs.length >= 1 && hiddenEntranceNavs.length === 0) {
  ok('入店前のご案内リンクは表示する（利用規約・プライバシーポリシー等の入口）');
} else {
  ng(
    '入店前のご案内リンク',
    `入店前の <nav aria-label="ご案内"> は非表示にしない（nav: ${entranceGuideNavs.length} / 非表示: ${hiddenEntranceNavs.length}）`
  );
}

// 運営ロゴ: 再生画面は画像だけ（誤タップで別タブへ飛ばない）、入店前はリンクを残す
const seatedLogoLinked = /<a[^>]*>\s*<img[^>]*lifewarelab-logo\.svg/.test(seatedFooter);
if (/lifewarelab-logo\.svg/.test(seatedFooter) && !seatedLogoLinked) {
  ok('再生画面の運営ロゴは画像だけ（lifewarelab.com へのリンクにしない）');
} else {
  ng('再生画面の運営ロゴ', `再生画面のロゴを <a> で囲まない（リンク: ${seatedLogoLinked ? 1 : 0}）`);
}

const entranceLogoLinked = /<a[^>]*href="https:\/\/lifewarelab\.com\/"[^>]*>\s*<img[^>]*lifewarelab-logo\.svg/.test(entranceFooter);
if (entranceLogoLinked) {
  ok('入店前の運営ロゴは lifewarelab.com へのリンク');
} else {
  ng('入店前の運営ロゴ', '入店前フッターのロゴは <a href="https://lifewarelab.com/"> で囲む（2026-12 の非リンク化は再生画面だけ）');
}

// 字幕の `cue`（調子・動き。読み上げない）。最新行と履歴の両方に出し、
// 本文（text）には混ぜない（TTS は text だけを読む）。
if (appSource.includes('data-line-cue') && /entry\.cue/.test(appSource)) {
  ok('字幕の cue を最新行と履歴に出す');
} else {
  ng('字幕の cue', 'app.js は event.cue を最新行（data-line-cue）と履歴の両方に描く');
}
if (!/cue[^;]{0,40}\$\{escapeHtml\([^)]*text/.test(appSource)) {
  ok('cue を本文に混ぜない');
} else {
  ng('cue の出し方', 'cue は text に連結せず、別の行として描く（TTS に読ませない）');
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nlayout checks passed');
