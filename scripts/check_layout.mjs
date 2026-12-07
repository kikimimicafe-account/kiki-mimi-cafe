#!/usr/bin/env node
/* =========================================================
 * 着席画面のレイアウト（会話ログ・「隣のテーブル」・フッター）のセルフテスト
 * ---------------------------------------------------------
 * 会話ログは上方向へ伸ばして画面の上半分も使い、話している人の点灯
 * （#table-roster-section）は会話ログの下・音声コントロール（#seated-controls）の
 * 直上に固定する。roster を字幕の途中に挟むと「最新の会話の真上」に来て、
 * ログが分断されて読みにくくなるため。
 *
 * 履歴が少ないときも画面上部を空けないよう、字幕は「現在行 + 履歴 4 行」の
 * 5 スロット固定（#subtitle-stage の grid。履歴 4 行は 1fr で等分、現在行は 2.5fr）にし、
 * 件数・行の長さで枠が伸び縮みしないようにする（100svh の枠を保つ）。
 * 音響はイヤホン基準の既定 30%（環境音・効果音）であることも固定する。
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

  if (history >= 0 && current >= 0 && history < current) ok('履歴は現在行の上');
  else ng('字幕ステージの順序', 'history < current の順にする');

  const historyTag = main.match(/<div id="subtitle-history"[^>]*>/)?.[0] || '';
  if (/\brow-span-4\b/.test(historyTag) && /\bgrid\b/.test(historyTag) && /\bgrid-rows-4\b/.test(historyTag)) {
    ok('履歴は 4 スロット固定（grid 1fr・行の長さで高さが変わらない）');
  } else {
    ng('履歴のスロット', '#subtitle-history は row-span-4 + grid grid-rows-4 にする');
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

  const currentTag = main.match(/<div id="subtitle-current"[^>]*>/)?.[0] || '';
  if (/\brow-span-1\b/.test(currentTag) && /\bmin-h-0\b/.test(currentTag) && /\boverflow-hidden\b/.test(currentTag)) {
    ok('現在行も固定スロット（内容で高さが変わらない）');
  } else {
    ng('現在行の高さ', '#subtitle-current は row-span-1 min-h-0 overflow-hidden にする');
  }

  const stageTag = main.match(/<div id="subtitle-stage"[^>]*>/)?.[0] || '';
  if (
    /\bgrid\b/.test(stageTag) &&
    /grid-rows-\[repeat\(4,minmax\(0,1fr\)\)_minmax\(120px,2\.5fr\)\]/.test(stageTag) &&
    /\bh-full\b/.test(stageTag)
  ) {
    ok('字幕ステージは 5 スロット固定（履歴 4 等分 + 現在行 2.5 倍・最低 120px）');
  } else {
    ng(
      '字幕ステージの行',
      '#subtitle-stage に grid grid-rows-[repeat(4,minmax(0,1fr))_minmax(120px,2.5fr)] h-full を付ける'
    );
  }
}

// フレーム自体が伸び縮みしないこと: main は高さを持ち、溢れを切る
const mainTag = html.match(/<main class="([^"]*)"[^>]*aria-live="polite"/)?.[1] || '';
if (/\boverflow-hidden\b/.test(mainTag) && /min-h-\[340px\]/.test(mainTag)) {
  ok('字幕ステージの高さは内容に依存しない（min-h-340px + overflow-hidden）');
} else {
  ng('字幕ステージの高さ', '<main> に min-h-[340px] overflow-hidden を付ける');
}

if (/const HISTORY_SLOTS = 4;/.test(appSource)) ok('字幕は現在行 + 履歴 4 行（計 5 行）を保持する');
else ng('字幕履歴の上限', 'app.js の HISTORY_SLOTS を 4 にする');

if (/\bHISTORY_LIMIT\b/.test(appSource)) {
  ng('古い履歴上限の残骸', 'app.js に HISTORY_LIMIT を残さない（HISTORY_SLOTS に統一）');
} else {
  ok('履歴上限の定数は HISTORY_SLOTS に統一されている');
}

if (/Array\.from\(\{ length: HISTORY_SLOTS \}/.test(appSource)) {
  ok('履歴は空きも含めて常に 4 スロットを描く（行が動かない）');
} else {
  ng('履歴の描画', 'renderHistory() は Array.from({ length: HISTORY_SLOTS }) で 4 行を描く');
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

const roster = html.indexOf('id="table-roster-section"');
const controls = html.indexOf('id="seated-controls"');

if (mainClose >= 0 && roster > mainClose) ok('roster は main の外（会話ログの下）');
else ng('roster の位置', 'roster は </main> の後ろに置く');

if (roster >= 0 && controls > roster) ok('roster は音声コントロールの直上');
else ng('roster とフッターの順序', 'roster < #seated-controls の順にする');

if (!/<!--\s*Subtle Divider\s*-->/.test(html)) ok('重複した区切り線は無い');
else ng('区切り線', '会話ログを分断する Subtle Divider を残さない');

const rosterBeforeMain = html.indexOf('id="table-roster-section"') < mainOpen;
if (!rosterBeforeMain) ok('roster は上部ヘッダー側に残っていない');
else ng('roster の残置', 'main の外（ヘッダー側）にも roster がある');

// 再生画面の運営ロゴは中央に置く（スマホで右端に寄ると窮屈に見える）
const seatedStart = html.indexOf('id="state-seated"');
const seatedFooter = seatedStart >= 0 ? html.slice(seatedStart) : '';
const footerTag = seatedFooter.match(/<footer class="([^"]*)"[^>]*>\s*<nav aria-label="ご案内"/)?.[1] || '';
if (/\bflex-col\b/.test(footerTag) && /\bitems-center\b/.test(footerTag)) {
  ok('再生画面のフッターは中央寄せ（flex-col items-center）');
} else {
  ng('再生画面フッターの配置', '再生画面の <footer> は flex flex-col items-center にする');
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nlayout checks passed');
