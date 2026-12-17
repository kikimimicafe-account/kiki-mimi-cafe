#!/usr/bin/env node
/* =========================================================
 * 先読み（ストック）枠の選び方のセルフテスト
 * ---------------------------------------------------------
 * 「次の枠」だけを作ると、生成が枠の頭をまたいだ時点でその枠が準備中の
 * まま 30 分止まる（60 分枠だった頃の本番の台帳では 76 枠中 10 枠）。
 * 30 分枠は生成 1 回（6〜12 分）で 1 枠しか作れないが、生成の入口は
 * 30 分枠あたり 2 回（:10/:25/:40/:55）に加え、generate-dispatch.yml が
 * 在庫の欠けを見て 1 本ずつ起こす。そこで窓（いまの枠＝再生中の枠から
 * depth 枠）のうち「まだ用意できていない一番早い枠」を毎回選べば、薄い間は
 * 30 分に 2 本以上積める。既定の深さ 6 は「再生中の枠＋5 枠先＝配信キューの
 * 上限 6 件（再生中＋再生できる回）」で、窓が満ちている回は null
 * （＝alreadyGenerated で終わり、生成数は増えない）。
 * 窓の先頭は必ず「再生中の枠」（1 枠ずらさない）。
 *
 *   - 窓の作り方（再生中の枠を含む・月/年またぎを含む）
 *   - 深さの読み方（未設定・壊れた値・範囲外）
 *   - 配信キューの上限（再生中＋再生できる回で 6 件）
 *   - 用意済みの判定（done / 休止枠 / 未生成 / 失敗した pending）
 *   - 1 回目で 1 枠目、2 回目で 2 枠目（在庫 2 枠）を積む
 *   - 全部そろっていれば null（＝同じ枠を二度作らない）
 *
 *   npm run check:stock
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'stock');

// stock.ts は time.ts を import するので、ESM の拡張子なし import を避けるため
// 一度 commonjs へ落としてから読み込む（check_admin_api.mjs と同じやり方）。
execSync(
  `npx tsc functions/_lib/stock.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const {
  QUALITY_RETRY_COOLDOWN_MIN,
  QUALITY_RETRY_MAX_ATTEMPTS,
  QUALITY_RETRY_MIN_COOLDOWN_MIN,
  STOCK_DEPTH_DEFAULT,
  STOCK_DEPTH_MAX,
  STOCK_SCAN_EXTRA_SLOTS,
  isQualityRetryBlocked,
  isQualityRetryExhausted,
  isStockSlotReady,
  parseStockDepth,
  pickStockSlot,
  qualityRetryCooldownMin,
  stockScanWindow,
  stockWindow,
  summarizeStock,
} = require(path.join(OUT, 'stock.js'));

let failed = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`[OK] ${label} = ${JSON.stringify(actual)}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label} actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
  }
};

/* --- 1. 既定の深さ（次の枠から 6 枠＝3 時間先） --- */
check('既定の深さは 6 枠', STOCK_DEPTH_DEFAULT, 6);
check('上限は 6 枠', STOCK_DEPTH_MAX, 6);

/* --- 2. 深さの読み方（D1 の 1 行で変える値） --- */
check('未設定は既定', parseStockDepth(undefined), 6);
check('空文字は既定', parseStockDepth('  '), 6);
check('数値でない値は既定', parseStockDepth('two'), 6);
check('0 は 1 に丸める', parseStockDepth('0'), 1);
check('上限超えは 6 に丸める', parseStockDepth('24'), 6);
check('通常の値はそのまま', parseStockDepth(' 3 '), 3);
check('数値型も受ける', parseStockDepth(4), 4);

/* --- 3. 窓の作り方（再生中の枠を含む） --- */
check('既定は再生中の枠から 6 枠（＝配信キューの上限 6 件）', stockWindow('2026-12-10T18:00'), [
  '2026-12-10T18:00',
  '2026-12-10T18:30',
  '2026-12-10T19:00',
  '2026-12-10T19:30',
  '2026-12-10T20:00',
  '2026-12-10T20:30',
]);
check('深さ 3 は 3 枠', stockWindow('2026-12-10T18:00', 3), [
  '2026-12-10T18:00',
  '2026-12-10T18:30',
  '2026-12-10T19:00',
]);
check('再生中の枠から 2 枠（先読みは 1 枠）', stockWindow('2026-12-10T18:00', 2), [
  '2026-12-10T18:00',
  '2026-12-10T18:30',
]);
check('日をまたぐ', stockWindow('2026-12-10T23:00', 2), [
  '2026-12-10T23:00',
  '2026-12-10T23:30',
]);
check('年をまたぐ', stockWindow('2026-12-31T23:30', 2), [
  '2026-12-31T23:30',
  '2027-01-01T00:00',
]);
check('深さ 1 は再生中の枠だけ（先読みしない）', stockWindow('2026-12-10T18:00', 1), ['2026-12-10T18:00']);

/* --- 3b. 読み込みの窓（自動リトライ待ちの枠を飛ばす余白つき） --- */
check('余白は最大の深さ（6 枠）', STOCK_SCAN_EXTRA_SLOTS, 6);
check('読み込みは深さ＋余白（既定は 12 枠）', stockScanWindow('2026-12-10T18:00').length, 12);
check(
  '読み込みの先頭は窓と同じ（再生中の枠）',
  stockScanWindow('2026-12-10T18:00', 2).slice(0, 2),
  stockWindow('2026-12-10T18:00', 2)
);
check(
  '深さ 1 の読み込みは 7 枠',
  stockScanWindow('2026-12-10T18:00', 1).length,
  1 + STOCK_SCAN_EXTRA_SLOTS
);

/* --- 4. 用意済みの判定 --- */
check('done は用意済み', isStockSlotReady({ slot: 'a', status: 'done', planKind: null }), true);
check('休止枠は用意済み', isStockSlotReady({ slot: 'a', status: null, planKind: 'rest' }), true);
check('未生成は用意済みでない', isStockSlotReady({ slot: 'a', status: null, planKind: null }), false);
check('失敗した pending は作り直す', isStockSlotReady({ slot: 'a', status: 'pending', planKind: null }), false);
check('テーマ予約は生成する', isStockSlotReady({ slot: 'a', status: null, planKind: 'theme' }), false);

// 窓（再生中の枠から depth 枠）と、その先読みぶん（再生中の枠を除いた残り）。
// 集計のテストは「候補の並び」に対する振る舞いを見るので、先読みぶんを直接渡す。
const window2 = ['2026-12-10T18:30', '2026-12-10T19:00'];
const window6 = [
  '2026-12-10T18:30',
  '2026-12-10T19:00',
  '2026-12-10T19:30',
  '2026-12-10T20:00',
  '2026-12-10T20:30',
  '2026-12-10T21:00',
];
const row = (slot, status = null, planKind = null, retryBlocked = false) => ({
  slot,
  status,
  planKind,
  retryBlocked,
});

/* --- 4b. 配信キューの上限（再生中＋再生できる回で 6 件） --- */
// 窓は再生中の枠（18:00）を含む 6 枠（18:00 〜 20:30）。再生中の枠は done なので
// 1 件ぶんを使い、生成してよいのは先読みの 5 枠だけ（＝キューは 6 件で止まる）。
const queueWindow6 = stockWindow('2026-12-10T18:00', 6);
check('窓は再生中の枠を含む 6 枠（18:00 〜 20:30）', queueWindow6, [
  '2026-12-10T18:00',
  '2026-12-10T18:30',
  '2026-12-10T19:00',
  '2026-12-10T19:30',
  '2026-12-10T20:00',
  '2026-12-10T20:30',
]);
const queueWithActive = (filled) =>
  queueWindow6.map((slot, index) => row(slot, index <= filled ? 'done' : null));
// 再生中（18:00）＋18:30〜19:30 が done（4 件）→ 次は 20:00（キュー 5 件目）
check('再生中＋4 件がそろっていれば次の 1 件（20:00）を作る', pickStockSlot(queueWithActive(3), 6), '2026-12-10T20:00');
// 再生中＋5 枠（18:30〜20:30）が done → 何も作らない（キューは 6 件で止まる）
check('再生中＋5 枠がそろっていれば何も作らない（キュー上限 6 件）', pickStockSlot(queueWithActive(5), 6), null);
check(
  'キュー上限の集計は readyCount 6・欠けなし',
  summarizeStock(queueWithActive(5), 6),
  {
    readyCount: 6,
    missingSlots: [],
    blockedSlots: [],
    nextSlotToBuild: null,
  }
);
// 再生中の枠が未生成（壁時計の枠から始め直すとき）→ まずその枠を作る
check(
  '再生中の枠が未生成なら、まずその枠を作る',
  pickStockSlot(queueWindow6.map((slot) => row(slot)), 6),
  '2026-12-10T18:00'
);

/* --- 5. 窓から 1 枠を選ぶ（1 回の実行で 1 枠） --- */
// 2 枠とも未生成 → 一番早い枠（次の枠）
check('2 枠とも未生成なら次の枠', pickStockSlot(window2.map((slot) => row(slot))), '2026-12-10T18:30');
// 次の枠だけ done → その次を作る（＝在庫 1）
check(
  '次の枠が done なら 2 枠目を作る',
  pickStockSlot([row(window2[0], 'done'), row(window2[1])]),
  '2026-12-10T19:00'
);
// 2 枠とも done → 何もしない（在庫 2 枠・同じ枠を二度作らない）
check(
  '2 枠そろっていれば何も作らない（在庫 2 枠）',
  pickStockSlot(window2.map((slot) => row(slot, 'done'))),
  null
);
// 休止枠は飛ばす
check(
  '休止枠は飛ばす',
  pickStockSlot([row(window2[0], null, 'rest'), row(window2[1])]),
  '2026-12-10T19:00'
);
// 失敗した枠（pending のまま）は作り直す
check(
  '失敗した枠は作り直す',
  pickStockSlot([row(window2[0], 'pending'), row(window2[1])]),
  '2026-12-10T18:30'
);
// 順序がばらばらでも slot の昇順で見る
check(
  '順序は slot の昇順に直す',
  pickStockSlot([row(window2[1]), row(window2[0], 'done')]),
  '2026-12-10T19:00'
);
// D1 の generation_stock_slots を 3 にすると「再生中＋2 枠先」まで積む
check(
  '深さ 3 なら先読みの 2 枠目まで作る（再生中＋2 枠）',
  pickStockSlot(
    stockWindow('2026-12-10T18:00', 3).map((slot, index) => row(slot, index < 2 ? 'done' : null)),
    3
  ),
  '2026-12-10T19:00'
);
check(
  '深さ 6 なら先読みの 5 枠目まで作る（再生中＋5 枠＝キュー上限 6 件）',
  pickStockSlot(
    queueWindow6.map((slot, index) => row(slot, index < queueWindow6.length - 1 ? 'done' : null)),
    6
  ),
  '2026-12-10T20:30'
);
check(
  '深さ 1 では先読みの 2 枠目を作らない（再生中の枠だけ数える）',
  pickStockSlot([row(window2[0], 'done'), row(window2[1])], 1),
  null
);

/* --- 6. 30 分枠あたり 2 回の実行で在庫 2 枠を維持する（本番の並びを再現） --- */
// 18:00 枠の放送中。18:30 / 19:00 は前の実行までに done（＝在庫 2 枠）。
// 18:10 の 1 回目 → 窓が満ちているので何も作らない（alreadyGenerated で数分で終了）。
check(
  '1 回目（18:10）は在庫 2 枠がそろっていれば何も作らない',
  pickStockSlot([row('2026-12-10T18:30', 'done'), row('2026-12-10T19:00', 'done')]),
  null
);
// 18:25 の 2 回目 → 18:30 が抜けていれば埋める（1 回目の失敗・遅延を拾う）。
check(
  '2 回目（18:25）は欠けていれば次の枠を埋める',
  pickStockSlot([row('2026-12-10T18:30', 'pending'), row('2026-12-10T19:00', 'done')]),
  '2026-12-10T18:30'
);
// 18:40（枠が 18:30 へ進んだ）→ 窓は 19:00 / 19:30。19:30 を作って在庫 2 枠を維持。
check(
  '枠が進んだら次の 1 枠を足す（在庫 2 枠を維持）',
  pickStockSlot([row('2026-12-10T19:00', 'done'), row('2026-12-10T19:30')]),
  '2026-12-10T19:30'
);

// 在庫が薄いとき（深さ 6 で 6 枠とも空）は、1 本目が次の枠、完了後の 2 本目が
// その次を埋める。生成が 6〜12 分なので、30 分に 2 本を積める。
check(
  '薄いときの 1 本目は次の枠',
  pickStockSlot(window6.map((slot) => row(slot))),
  '2026-12-10T18:30'
);
check(
  '1 本目完了後の 2 本目はその次（30 分に 2 本）',
  pickStockSlot([
    row('2026-12-10T18:30', 'done'),
    ...window6.slice(1).map((slot) => row(slot)),
  ]),
  '2026-12-10T19:00'
);

/* --- 6b. quality_blocked の枠は作り直さず、別の枠を埋める --- */
// 2026-12-14 の 20:00 は 1 時間に 3 回続けて同じ枠で落ち、その間ほかの枠が
// 空いたままだった。直近の失敗から、その枠の待ち時間（放送開始までの残り時間に
// 応じて 15〜60 分）が経つまでは同じ枠を作り直さず、次の枠を埋める。
// 3 回試して落ちた枠は自動リトライの上限として飛ばす。
check('作り直しの最大待ち時間は 60 分', QUALITY_RETRY_COOLDOWN_MIN, 60);
check('作り直しの最小待ち時間は 15 分', QUALITY_RETRY_MIN_COOLDOWN_MIN, 15);
check('自動リトライの上限は 3 回（初回を含む）', QUALITY_RETRY_MAX_ATTEMPTS, 3);
check('残り 180 分の待ち時間は 60 分（上限）', qualityRetryCooldownMin(180), 60);
check('残り 120 分の待ち時間は 40 分', qualityRetryCooldownMin(120), 40);
check('残り 90 分の待ち時間は 30 分', qualityRetryCooldownMin(90), 30);
check('残り 60 分の待ち時間は 20 分', qualityRetryCooldownMin(60), 20);
check('残り 45 分の待ち時間は 15 分（下限）', qualityRetryCooldownMin(45), 15);
check('残り 30 分でも待ち時間は 15 分', qualityRetryCooldownMin(30), 15);
check('数値でない残り時間は最大待ち 60 分', qualityRetryCooldownMin(Number.NaN), 60);
check('試行 2 回はまだ上限でない', isQualityRetryExhausted(2), false);
check('試行 3 回は上限', isQualityRetryExhausted(3), true);

// 失敗時点の残り時間で待ち時間を固定する。
// 放送 60 分前に失敗した枠の待ち時間は 20 分。
const retryNow = Date.UTC(2026, 11, 14, 23, 30, 0);
const slotStartAt = (minutesAfterNow) => retryNow + minutesAfterNow * 60000;
const failedWhenRemaining = (remainingMin) => slotStartAt(remainingMin) - remainingMin * 60000;
check(
  '放送 60 分前に失敗した枠は 19 分後なら待ち時間中',
  isQualityRetryBlocked({
    attempts: 1,
    failedAtMs: failedWhenRemaining(60),
    slotStartMs: slotStartAt(60),
    nowMs: failedWhenRemaining(60) + 19 * 60000,
  }),
  true
);
check(
  '放送 60 分前に失敗した枠は 21 分後なら作り直す',
  isQualityRetryBlocked({
    attempts: 1,
    failedAtMs: failedWhenRemaining(60),
    slotStartMs: slotStartAt(60),
    nowMs: failedWhenRemaining(60) + 21 * 60000,
  }),
  false
);
// 11:30 枠（残り 180 分）の待ち時間は 60 分のまま（判定時点で残りが減っても変わらない）。
check(
  '放送 180 分前に失敗した枠は 59 分後なら待ち時間中',
  isQualityRetryBlocked({
    attempts: 1,
    failedAtMs: failedWhenRemaining(180),
    slotStartMs: slotStartAt(180),
    nowMs: failedWhenRemaining(180) + 59 * 60000,
  }),
  true
);
check(
  '放送 180 分前に失敗した枠は 61 分後なら作り直す',
  isQualityRetryBlocked({
    attempts: 1,
    failedAtMs: failedWhenRemaining(180),
    slotStartMs: slotStartAt(180),
    nowMs: failedWhenRemaining(180) + 61 * 60000,
  }),
  false
);
check(
  '放送 180 分前に失敗した枠は途中で残り時間が減っても 59 分は待つ',
  isQualityRetryBlocked({
    attempts: 1,
    failedAtMs: failedWhenRemaining(180),
    slotStartMs: slotStartAt(180),
    nowMs: failedWhenRemaining(180) + 50 * 60000,
  }),
  true
);
check(
  '試行 3 回に達した枠は待ち時間が過ぎても作り直さない',
  isQualityRetryBlocked({
    attempts: 3,
    failedAtMs: failedWhenRemaining(60) - 24 * 60 * 60000,
    slotStartMs: slotStartAt(60),
    nowMs: retryNow,
  }),
  true
);
check('失敗時刻が無ければ待ち時間扱いにしない', isQualityRetryBlocked({ attempts: 1, failedAtMs: null, slotStartMs: slotStartAt(60), nowMs: retryNow }), false);
check(
  '待ち時間中の枠は飛ばして次の枠を埋める',
  pickStockSlot([row(window2[0], 'failed', null, true), row(window2[1])]),
  '2026-12-10T19:00'
);
check(
  '待ち時間中の枠は窓の数に入れない（在庫を減らさない）',
  summarizeStock([row(window2[0], 'failed', null, true), row(window2[1], 'done')]),
  {
    readyCount: 1,
    missingSlots: [],
    blockedSlots: ['2026-12-10T18:30'],
    nextSlotToBuild: null,
  }
);
check(
  '待ち時間が明けた枠は作り直す（窓に残っていれば）',
  pickStockSlot([row(window2[0], 'failed', null, false), row(window2[1], 'done')]),
  '2026-12-10T18:30'
);
check(
  '待ち時間中の枠しか無ければ何も作らない（同じ枠を繰り返さない）',
  pickStockSlot(window2.map((slot) => row(slot, 'failed', null, true))),
  null
);
// 2026-12-17 の本番: 窓 6 枠のうち 2 枠が quality_blocked の待ち時間中で、残り 4 枠は
// done。以前は欠け 2 枠が窓を埋めて nextSlotToBuild が null になり、キューが残って
// いるのに生成が skip_blocked で止まっていた。今は飛ばした先の枠で 6 枠を数える。
const window6Scan = stockScanWindow('2026-12-10T18:00', 6);
// 窓 6 枠のうち 2 枠（先頭と 4 枠目）が待ち時間中、飛ばした先の 7 枠目がまだ未生成
const blockedIndexes = new Set([0, 3]);
const missingIndex = 7;
const prodWindow = window6Scan.map((slot, index) =>
  row(
    slot,
    blockedIndexes.has(index) ? 'failed' : index === missingIndex ? null : 'done',
    null,
    blockedIndexes.has(index)
  )
);
check(
  '待ち時間中の枠を飛ばして、その先の枠を作る（キューが残っていても止まらない）',
  pickStockSlot(prodWindow, 6),
  window6Scan[missingIndex]
);
check(
  '待ち時間中の枠は窓の数に入れない（飛ばした先の 6 枠で数える）',
  summarizeStock(prodWindow, 6),
  {
    readyCount: 5,
    missingSlots: [window6Scan[missingIndex]],
    blockedSlots: [window6Scan[0], window6Scan[3]],
    nextSlotToBuild: window6Scan[missingIndex],
  }
);
check(
  '飛ばした先まで含めて 6 枠そろっていれば何も作らない',
  pickStockSlot(
    window6Scan.map((slot, index) =>
      row(slot, blockedIndexes.has(index) ? 'failed' : 'done', null, blockedIndexes.has(index))
    ),
    6
  ),
  null
);
check(
  '深さ 6 で読み込む枠が足りないと埋められない（読み込みは深さ＋余白）',
  pickStockSlot(
    // 余白を付けずに 6 枠だけ読んだ場合（呼び出し側が stockWindow を使ったとき）
    window6.map((slot) => row(slot, slot === window6[0] ? 'failed' : 'done', null, slot === window6[0])),
    6
  ),
  null
);

/* --- 7. Actions 停止後の復旧は「次の枠」から（窓を 1 枠ずらさない） --- */
// 11:50（11:30 枠の放送中）に「いまの枠」を渡すと、窓は 11:30（再生中の枠）から 6 枠。
check('窓の先頭は再生中の枠（11:30）', stockWindow('2026-12-13T11:30')[0], '2026-12-13T11:30');
check('先読みは 5 枠（12:00 〜 14:00）＝再生中と合わせて 6 件', stockWindow('2026-12-13T11:30').slice(1), [
  '2026-12-13T12:00',
  '2026-12-13T12:30',
  '2026-12-13T13:00',
  '2026-12-13T13:30',
  '2026-12-13T14:00',
]);
// 再生中の 11:30 は done。先読みが空 → まず 12:00 を作る（1 枠先の 12:30 を先に作らない）。
check(
  '停止後はまず次の枠を作る（飛ばさない）',
  pickStockSlot(
    stockWindow('2026-12-13T11:30').map((slot, index) => row(slot, index === 0 ? 'done' : null))
  ),
  '2026-12-13T12:00'
);

/* --- 8. 呼び出し側の契約（枠を勝手に動かさない・深さは D1 から読む） --- */
// 純粋関数が正しくても、呼び出し側が「枠を明示された要求」や
// デバッグ（dryRun）まで枠を進めてしまうと、管理画面・収録の対象がずれる。
const source = fs.readFileSync(path.join(ROOT, 'functions/internal/next-slot-config.ts'), 'utf8');
const sourceCheck = (label, ok) => {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}`);
  }
};

// 完全キュー型: 窓の起点は「壁時計の枠」と「再生位置（broadcast_playhead）の枠」の
// 遅い方（短い回が続いて再生が先へ進んでも在庫が尽きないように）。
const stockCall = 'stockSummaryForRequest(env, stockBaseSlot, stockDepth)';
sourceCheck('深さは system_configs.generation_stock_slots から読む', /generation_stock_slots/.test(source));
sourceCheck('先読みは「枠の指定なし」だけに効かせる', /!\s*askedSlot\s*&&\s*!\s*dryRun/.test(source));
sourceCheck('応答に stockDepth を返す', /stockDepth\s*,/.test(source));
sourceCheck(
  '窓は「いまの枠（再生中の枠）」から数える（いまの枠を渡す＝1 枠ずらさない）',
  source.includes(stockCall)
);
sourceCheck(
  '起点は壁時計の枠と再生位置の遅い方（broadcast_playhead）',
  /stockBaseSlot\s*=\s*wallSlot/.test(source) &&
    /readPlayheadRow\(env\)/.test(source) &&
    /playhead\.slot\s*>\s*stockBaseSlot/.test(source)
);
sourceCheck(
  '指定なしの枠も起点（stockBaseSlot）から解決する',
  /resolveSlot\(\s*body\.slot\s*,\s*stockBaseSlot\s*\)/.test(source)
);
sourceCheck(
  '次の枠（requested）を渡していない（渡すと窓が 1 枠ずれて次の枠を飛ばす）',
  !/stockSummaryForRequest\(\s*env\s*,\s*requested\s*,/.test(source)
);
sourceCheck('先読みは休止枠の早期返却より前（休止枠でも次の枠を埋める）',
  source.indexOf(stockCall) >= 0 && source.indexOf(stockCall) < source.indexOf("status: 'paused'"));
sourceCheck(
  '待ち時間中の枠だけなら retryBlocked を返す（同じ枠を作り直さない）',
  /retryBlocked:\s*true/.test(source)
);
sourceCheck(
  'D1 の失敗時刻と現在時刻から待ち時間を判定する（Worker の時計を混ぜない）',
  /loadStockCandidates/.test(
    fs.readFileSync(path.join(ROOT, 'functions/_lib/stock-store.ts'), 'utf8')
  ) &&
    /strftime\('%s', 'now'\)/.test(
      fs.readFileSync(path.join(ROOT, 'functions/_lib/stock-store.ts'), 'utf8')
    ) &&
    /isQualityRetryBlocked/.test(
      fs.readFileSync(path.join(ROOT, 'functions/_lib/stock-store.ts'), 'utf8')
    )
);

/* --- 9. 窓の集計（/internal/stock-status・Cloudflare Cron の判定材料） --- */
// 外から「あと何枠そろっているか」を見るための集計。用意済みの基準は
// pickStockSlot と同じ（done と休止枠だけ）。ここが緩むと、外から
// 生成を起こす判定（在庫が欠けている）が狂う。
check(
  'そろっている数を数える（done + 休止枠）',
  summarizeStock([
    row('2026-12-13T12:30', 'done'),
    row('2026-12-13T13:00', null, 'rest'),
  ]),
  { readyCount: 2, missingSlots: [], blockedSlots: [], nextSlotToBuild: null }
);
check(
  '欠けている枠を古い順に返す',
  summarizeStock([row('2026-12-13T13:00'), row('2026-12-13T12:30')], 2),
  {
    readyCount: 0,
    missingSlots: ['2026-12-13T12:30', '2026-12-13T13:00'],
    blockedSlots: [],
    nextSlotToBuild: '2026-12-13T12:30',
  }
);
check(
  '1 枠だけ欠けている（在庫 1 枠）',
  summarizeStock([row('2026-12-13T12:30', 'done'), row('2026-12-13T13:00')]),
  {
    readyCount: 1,
    missingSlots: ['2026-12-13T13:00'],
    blockedSlots: [],
    nextSlotToBuild: '2026-12-13T13:00',
  }
);
check(
  '深さより多い枠が渡されても深さで切る',
  summarizeStock(
    [
      row('2026-12-13T12:30', 'done'),
      row('2026-12-13T13:00', 'done'),
      row('2026-12-13T13:30', 'done'),
    ],
    2
  ),
  { readyCount: 2, missingSlots: [], blockedSlots: [], nextSlotToBuild: null }
);
check('pending は用意済みに数えない', summarizeStock([row('2026-12-13T12:30', 'pending')]), {
  readyCount: 0,
  missingSlots: ['2026-12-13T12:30'],
  blockedSlots: [],
  nextSlotToBuild: '2026-12-13T12:30',
});
check('nextSlotToBuild は pickStockSlot と一致する', summarizeStock([row('a'), row('b', 'done')]).nextSlotToBuild, pickStockSlot([row('a'), row('b', 'done')]));

if (failed > 0) {
  console.log(`\nstock checks failed (${failed})`);
  process.exit(1);
}
console.log('\nstock checks passed');
