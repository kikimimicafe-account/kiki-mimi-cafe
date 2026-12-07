#!/usr/bin/env node
/* =========================================================
 * 着席画面のレイアウト（会話ログ・「隣のテーブル」・フッター）のセルフテスト
 * ---------------------------------------------------------
 * 会話ログは上方向へ伸ばして画面の上半分も使い、話している人の点灯
 * （#table-roster-section）は会話ログの下・音声コントロール（#seated-controls）の
 * 直上に固定する。roster を字幕の途中に挟むと「最新の会話の真上」に来て、
 * ログが分断されて読みにくくなるため。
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
  const history = main.indexOf('id="subtitle-history"');
  const current = main.indexOf('id="subtitle-current"');

  if (history >= 0 && current >= 0 && history < current) ok('履歴は現在行の上');
  else ng('字幕ステージの順序', 'history < current の順にする');

  const historyTag = main.match(/<div id="subtitle-history"[^>]*>/)?.[0] || '';
  if (/\bflex-1\b/.test(historyTag) && /\bmin-h-0\b/.test(historyTag)) {
    ok('履歴は残りの高さを使う（flex-1 / min-h-0）');
  } else {
    ng('履歴の高さ', '#subtitle-history に flex-1 min-h-0 を付ける');
  }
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

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nlayout checks passed');
