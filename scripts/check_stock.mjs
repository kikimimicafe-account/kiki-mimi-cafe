#!/usr/bin/env node
/* =========================================================
 * 先読み（ストック）枠の選び方のセルフテスト
 * ---------------------------------------------------------
 * 「次の枠」だけを作ると、生成が枠の頭をまたいだ時点でその枠が準備中の
 * まま 30 分止まる（60 分枠だった頃の本番の台帳では 76 枠中 10 枠）。
 * 30 分枠は生成 1 回（10 分前後）で 1 枠しか作れないが、生成の入口は
 * 30 分枠あたり 2 回（:10/:25/:40/:55）ある。そこで窓（次の枠から depth 枠）の
 * うち「まだ用意できていない一番早い枠」を毎回選べば、2 回目の実行で在庫が
 * 1 枠増える。既定の深さ 3 は「次の枠 + 在庫 2 枠（60 分）」で、窓が満ちて
 * いる回は null（＝alreadyGenerated で終わり、生成数は増えない）。
 *
 *   - 窓の作り方（既定 3 枠・月/年またぎを含む）
 *   - 深さの読み方（未設定・壊れた値・範囲外）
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
  STOCK_DEPTH_DEFAULT,
  STOCK_DEPTH_MAX,
  isStockSlotReady,
  parseStockDepth,
  pickStockSlot,
  stockWindow,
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

/* --- 1. 既定の深さ（次の枠 + 在庫 2 枠） --- */
check('既定の深さは 3 枠', STOCK_DEPTH_DEFAULT, 3);
check('上限は 6 枠', STOCK_DEPTH_MAX, 6);

/* --- 2. 深さの読み方（D1 の 1 行で変える値） --- */
check('未設定は既定', parseStockDepth(undefined), 3);
check('空文字は既定', parseStockDepth('  '), 3);
check('数値でない値は既定', parseStockDepth('two'), 3);
check('0 は 1 に丸める', parseStockDepth('0'), 1);
check('上限超えは 6 に丸める', parseStockDepth('24'), 6);
check('通常の値はそのまま', parseStockDepth(' 3 '), 3);
check('数値型も受ける', parseStockDepth(4), 4);

/* --- 3. 窓の作り方 --- */
check('既定は次の枠から 3 枠', stockWindow('2026-12-10T18:00'), [
  '2026-12-10T18:30',
  '2026-12-10T19:00',
  '2026-12-10T19:30',
]);
check('次の枠から 2 枠', stockWindow('2026-12-10T18:00', 2), [
  '2026-12-10T18:30',
  '2026-12-10T19:00',
]);
check('日をまたぐ', stockWindow('2026-12-10T23:00', 2), [
  '2026-12-10T23:30',
  '2026-12-11T00:00',
]);
check('年をまたぐ', stockWindow('2026-12-31T23:00', 2), [
  '2026-12-31T23:30',
  '2027-01-01T00:00',
]);
check('深さ 1 は従来どおり 1 枠', stockWindow('2026-12-10T18:00', 1), ['2026-12-10T18:30']);

/* --- 4. 用意済みの判定 --- */
check('done は用意済み', isStockSlotReady({ slot: 'a', status: 'done', planKind: null }), true);
check('休止枠は用意済み', isStockSlotReady({ slot: 'a', status: null, planKind: 'rest' }), true);
check('未生成は用意済みでない', isStockSlotReady({ slot: 'a', status: null, planKind: null }), false);
check('失敗した pending は作り直す', isStockSlotReady({ slot: 'a', status: 'pending', planKind: null }), false);
check('テーマ予約は生成する', isStockSlotReady({ slot: 'a', status: null, planKind: 'theme' }), false);

const window3 = stockWindow('2026-12-10T18:00'); // 既定の深さ 3
const window2 = stockWindow('2026-12-10T18:00', 2);
const row = (slot, status = null, planKind = null) => ({ slot, status, planKind });

/* --- 5. 窓から 1 枠を選ぶ（1 回の実行で 1 枠） --- */
// 3 枠とも未生成 → 一番早い枠
check('3 枠とも未生成なら次の枠', pickStockSlot(window3.map((slot) => row(slot))), '2026-12-10T18:30');
// 次の枠だけ done → 2 枠目を作る（＝在庫 1）
check(
  '次の枠が done なら 2 枠目を作る',
  pickStockSlot([row(window3[0], 'done'), row(window3[1]), row(window3[2])]),
  '2026-12-10T19:00'
);
// 次の枠とその次が done → 3 枠目を作る（＝在庫 2。30 分枠あたり 2 回目の実行）
check(
  '2 枠そろっていれば 3 枠目を作る（在庫 2 枠）',
  pickStockSlot([row(window3[0], 'done'), row(window3[1], 'done'), row(window3[2])]),
  '2026-12-10T19:30'
);
// 3 枠とも done → 何もしない（同じ枠を二度作らない）
check(
  '3 枠そろっていれば何も作らない',
  pickStockSlot(window3.map((slot) => row(slot, 'done'))),
  null
);
// 休止枠は飛ばす
check(
  '休止枠は飛ばす',
  pickStockSlot([row(window3[0], null, 'rest'), row(window3[1]), row(window3[2])]),
  '2026-12-10T19:00'
);
// 失敗した枠（pending のまま）は作り直す
check(
  '失敗した枠は作り直す',
  pickStockSlot([row(window3[0], 'pending'), row(window3[1]), row(window3[2])]),
  '2026-12-10T18:30'
);
// 順序がばらばらでも slot の昇順で見る
check(
  '順序は slot の昇順に直す',
  pickStockSlot([row(window3[2]), row(window3[0], 'done'), row(window3[1], 'done')]),
  '2026-12-10T19:30'
);
// 窓の外（3 枠目）は深さ 2 では作らない（D1 で 2 に戻したときの動き）
check(
  '深さ 2 なら 3 枠目は作らない',
  pickStockSlot([row(window3[0], 'done'), row(window3[1], 'done'), row(window3[2])], 2),
  null
);
check('深さ 1 では 2 枠目を作らない（従来の動き）', pickStockSlot([row(window2[0], 'done'), row(window2[1])], 1), null);

/* --- 6. 30 分枠あたり 2 回の実行で在庫 2 枠を積む（本番の並びを再現） --- */
// 18:00 枠の放送中。18:30 / 19:00 は前の実行までに done。
// 18:10 の 1 回目 → 19:30 を作る（在庫 2 枠）。
check(
  '1 回目（18:10）は 19:30 を作る',
  pickStockSlot([row('2026-12-10T18:30', 'done'), row('2026-12-10T19:00', 'done'), row('2026-12-10T19:30')]),
  '2026-12-10T19:30'
);
// 18:25 の 2 回目 → 窓が満ちているので何も作らない（alreadyGenerated）。
check(
  '2 回目（18:25）は窓が満ちていれば何も作らない',
  pickStockSlot([
    row('2026-12-10T18:30', 'done'),
    row('2026-12-10T19:00', 'done'),
    row('2026-12-10T19:30', 'done'),
  ]),
  null
);
// 18:40（枠が 18:30 へ進んだ）→ 窓は 19:00 / 19:30 / 20:00。20:00 を作る。
check(
  '枠が進んだら次の 1 枠を足す（在庫 2 枠を維持）',
  pickStockSlot([row('2026-12-10T19:00', 'done'), row('2026-12-10T19:30', 'done'), row('2026-12-10T20:00')]),
  '2026-12-10T20:00'
);

/* --- 7. 呼び出し側の契約（枠を勝手に動かさない・深さは D1 から読む） --- */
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

sourceCheck('深さは system_configs.generation_stock_slots から読む', /generation_stock_slots/.test(source));
sourceCheck('先読みは「枠の指定なし」だけに効かせる', /!\s*askedSlot\s*&&\s*!\s*dryRun/.test(source));
sourceCheck('応答に stockDepth を返す', /stockDepth\s*,/.test(source));
sourceCheck('先読みは休止枠の早期返却より前（休止枠でも次の枠を埋める）',
  source.indexOf('pickStockSlotForRequest(env, requested, stockDepth)') >= 0 &&
    source.indexOf('pickStockSlotForRequest(env, requested, stockDepth)') < source.indexOf("status: 'paused'"));

if (failed > 0) {
  console.log(`\nstock checks failed (${failed})`);
  process.exit(1);
}
console.log('\nstock checks passed');
