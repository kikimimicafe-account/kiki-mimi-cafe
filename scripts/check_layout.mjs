#!/usr/bin/env node
/* =========================================================
 * 着席画面のレイアウト（字幕と「隣のテーブル」の距離）のセルフテスト
 * ---------------------------------------------------------
 * 話している人の点灯（#table-roster-section）が画面上部、字幕（#subtitle-current）が
 * 下部にあると、視線が上下に離れて「いま誰が話しているか」が追いにくい。
 * そのため roster は <main> の中・字幕履歴の後ろ・現在行の直前に置く。
 *
 *   npm run check:layout
 * ========================================================= */

import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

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
  const roster = main.indexOf('id="table-roster-section"');
  const history = main.indexOf('id="subtitle-history"');
  const current = main.indexOf('id="subtitle-current"');
  const divider = main.indexOf('<!-- Subtle Divider -->');

  if (history >= 0 && roster >= 0 && current >= 0) {
    if (history < roster && roster < current) ok('roster は履歴と現在行のあいだ');
    else ng('roster の位置', 'history < roster < current の順にする');
    if (divider >= 0 && roster < divider && divider < current) ok('区切り線は roster と現在行のあいだ');
    else ng('区切り線の位置', 'roster の下・現在行の上に置く');
  } else {
    ng('字幕ステージの要素', 'history / roster / current が main の中に揃っていない');
  }
}

const rosterBeforeMain = html.indexOf('id="table-roster-section"') < mainOpen;
if (!rosterBeforeMain) ok('roster は上部ヘッダー側に残っていない');
else ng('roster の残置', 'main の外（ヘッダー側）にも roster がある');

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nlayout checks passed');
