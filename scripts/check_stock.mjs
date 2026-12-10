#!/usr/bin/env node
/* =========================================================
 * 先読み（ストック）枠の選び方のセルフテスト
 * ---------------------------------------------------------
 * 「次の正時枠」だけを作ると、生成が正時をまたいだ時点でその枠が
 * 準備中のまま 1 時間止まる（本番の台帳では 76 枠中 10 枠）。
 * そこで窓（次の正時から depth 枠）のうち「まだ用意できていない
 * 一番早い枠」を選ぶ。ここでは純粋関数だけを検証する。
 *
 *   - 窓の作り方（月・年またぎを含む）
 *   - 深さの読み方（未設定・壊れた値・範囲外）
 *   - 用意済みの判定（done / 休止枠 / 未生成 / 失敗した pending）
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

/* --- 1. 既定の深さ --- */
check('既定の深さは 2 枠', STOCK_DEPTH_DEFAULT, 2);
check('上限は 6 枠', STOCK_DEPTH_MAX, 6);

/* --- 2. 深さの読み方（D1 の 1 行で変える値） --- */
check('未設定は既定', parseStockDepth(undefined), 2);
check('空文字は既定', parseStockDepth('  '), 2);
check('数値でない値は既定', parseStockDepth('two'), 2);
check('0 は 1 に丸める', parseStockDepth('0'), 1);
check('上限超えは 6 に丸める', parseStockDepth('24'), 6);
check('通常の値はそのまま', parseStockDepth(' 3 '), 3);
check('数値型も受ける', parseStockDepth(4), 4);

/* --- 3. 窓の作り方 --- */
check('次の正時から 2 枠', stockWindow('2026-12-10T18:00', 2), [
  '2026-12-10T19:00',
  '2026-12-10T20:00',
]);
check('日をまたぐ', stockWindow('2026-12-10T23:00', 2), [
  '2026-12-11T00:00',
  '2026-12-11T01:00',
]);
check('年をまたぐ', stockWindow('2026-12-31T23:00', 2), [
  '2027-01-01T00:00',
  '2027-01-01T01:00',
]);
check('深さ 1 は従来どおり 1 枠', stockWindow('2026-12-10T18:00', 1), ['2026-12-10T19:00']);

/* --- 4. 用意済みの判定 --- */
check('done は用意済み', isStockSlotReady({ slot: 'a', status: 'done', planKind: null }), true);
check('休止枠は用意済み', isStockSlotReady({ slot: 'a', status: null, planKind: 'rest' }), true);
check('未生成は用意済みでない', isStockSlotReady({ slot: 'a', status: null, planKind: null }), false);
check('失敗した pending は作り直す', isStockSlotReady({ slot: 'a', status: 'pending', planKind: null }), false);
check('テーマ予約は生成する', isStockSlotReady({ slot: 'a', status: null, planKind: 'theme' }), false);

const window2 = stockWindow('2026-12-10T18:00', 2);
const row = (slot, status = null, planKind = null) => ({ slot, status, planKind });

/* --- 5. 窓から 1 枠を選ぶ --- */
// 2 枠とも未生成 → 一番早い枠
check('両方未生成なら次の正時', pickStockSlot(window2.map((slot) => row(slot)), 2), '2026-12-10T19:00');
// 次の正時だけ done → 1 枠先を先に作る（＝これがストック）
check(
  '次の正時が done なら 2 枠目を作る',
  pickStockSlot([row(window2[0], 'done'), row(window2[1])], 2),
  '2026-12-10T20:00'
);
// 2 枠とも done → 何もしない（同じ枠を二度作らない）
check(
  '両方 done なら何も作らない',
  pickStockSlot([row(window2[0], 'done'), row(window2[1], 'done')], 2),
  null
);
// 休止枠は飛ばす
check(
  '休止枠は飛ばす',
  pickStockSlot([row(window2[0], null, 'rest'), row(window2[1])], 2),
  '2026-12-10T20:00'
);
// 失敗した枠（pending のまま）は作り直す
check(
  '失敗した枠は作り直す',
  pickStockSlot([row(window2[0], 'pending'), row(window2[1])], 2),
  '2026-12-10T19:00'
);
// 順序がばらばらでも slot の昇順で見る
check(
  '順序は slot の昇順に直す',
  pickStockSlot([row(window2[1]), row(window2[0], 'done')], 2),
  '2026-12-10T20:00'
);
// 窓の外（3 枠目）は深さ 2 では作らない
const window3 = stockWindow('2026-12-10T18:00', 3);
check(
  '深さの外は作らない',
  pickStockSlot(
    [row(window3[0], 'done'), row(window3[1], 'done'), row(window3[2])],
    2
  ),
  null
);
check('深さ 1 では 2 枠目を作らない（従来の動き）', pickStockSlot([row(window2[0], 'done'), row(window2[1])], 1), null);

/* --- 6. 止まらないための筋書き（本番の障害を再現） --- */
// 18:10 の生成が 19:00 をまたいで 19:26 に終わった日でも、
// 19:00 と 20:00 が先にできていれば 19 時台は止まらない。
const outageWindow = stockWindow('2026-12-10T18:00', 2);
check(
  '19 時台・20 時台が先にできていれば何も作らない',
  pickStockSlot([row(outageWindow[0], 'done'), row(outageWindow[1], 'done')], 2),
  null
);
check(
  '20 時台だけ抜けていれば 20 時台を作る',
  pickStockSlot([row(outageWindow[0], 'done'), row(outageWindow[1])], 2),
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
