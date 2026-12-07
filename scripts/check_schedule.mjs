#!/usr/bin/env node
/* =========================================================
 * 字幕・効果音の進行（取りこぼしの飛ばし方）のセルフテスト
 * ---------------------------------------------------------
 * 字幕は setTimeout の連鎖ではなく「予定時刻との比較」で進む（app.js の tick）。
 * 背面タブでは setInterval が 1 秒（5 分経過後は 1 分）に間引かれるため、
 * 1 回の tick で再生位置が大きく飛ぶ。
 *
 * 効果音は「次のセリフの 0.45 秒前」に置かれる（generate.py の retime_timeline）。
 * 以前は飛んだ分をまとめて捨てていたので、**セリフだけ進んで効果音が消えて**いた。
 * app.js の実装（nextIndexAfterGap）をそのまま読み出して、その挙動を固定する。
 *
 *   npm run check:schedule
 * ========================================================= */

import fs from 'node:fs';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

let failed = 0;
const ok = (label, extra = '') => console.log(`[OK] ${label}${extra ? ' = ' + extra : ''}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};

// 定数（CATCHUP_GRACE_MS / SFX_LATE_SKIP_MS）と nextIndexAfterGap をそのまま評価する
const graceMatch = source.match(/const CATCHUP_GRACE_MS = (\d+);/);
const lateMatch = source.match(/const SFX_LATE_SKIP_MS = (\d+);/);
const fnMatch = source.match(/function nextIndexAfterGap\([\s\S]*?\n {2}\}\n/);

if (!graceMatch || !lateMatch || !fnMatch) {
  ng('実装が見つからない', 'app.js に CATCHUP_GRACE_MS / SFX_LATE_SKIP_MS / nextIndexAfterGap が必要');
  process.exit(1);
}

const nextIndexAfterGap = new Function(
  [
    `const CATCHUP_GRACE_MS = ${graceMatch[1]};`,
    `const SFX_LATE_SKIP_MS = ${lateMatch[1]};`,
    fnMatch[0],
    'return nextIndexAfterGap;',
  ].join('\n')
)();

const S = { type: 'sfx' };
const D = { type: 'dialogue' };

// 1. セリフの 0.45 秒前に置いた効果音は、1 秒遅れても鳴らす（背面タブ相当）
{
  const events = [S, D];
  const baseMs = [1000, 1450];
  const index = nextIndexAfterGap(events, baseMs, 0, 2000); // 効果音の 1.0 秒後
  if (index === 0) ok('効果音は 1 秒遅れても飛ばさない');
  else ng('効果音が飛ばされた', `index=${index}（0 のまま鳴らす）`);
}

// 2. 3 秒以上遅れた効果音は捨てる（復帰時にまとめて鳴らさない）
{
  const events = [S, D, { type: 'dialogue' }];
  const baseMs = [1000, 1450, 14000];
  const index = nextIndexAfterGap(events, baseMs, 0, 6000);
  if (index === 1) ok('3 秒以上遅れた効果音は捨てる', `index=${index}`);
  else ng('古い効果音の扱い', `index=${index}（期待 1）`);
}

// 3. 会話の行は従来どおり飛ばす（遅れた字幕を積み上げない）
//    一度に飛ばすのは「次も既に 600ms 以上過ぎている」分だけ（1 tick で 1 行は必ず出す）
{
  const events = [D, D, D];
  const baseMs = [1000, 2000, 3000];
  const index = nextIndexAfterGap(events, baseMs, 0, 3000);
  if (index === 1) ok('遅れたセリフを 1 つずつ追いつかせる', `index=${index}`);
  else ng('セリフの飛ばし方', `index=${index}（期待 1）`);
}

// 4. 同時刻の行・効果音は落とさない（0.45 秒差の並び）
{
  const events = [D, S, D];
  const baseMs = [5000, 5450, 5900];
  const index = nextIndexAfterGap(events, baseMs, 0, 5500);
  if (index === 0) ok('直前のイベントは飛ばさない（同時刻の連なり）', `index=${index}`);
  else ng('同時刻イベントの扱い', `index=${index}（期待 0）`);
}

// 5. 遅れが小さい（600ms 未満）ときは何も飛ばさない
{
  const events = [S, D];
  const baseMs = [1000, 1450];
  const index = nextIndexAfterGap(events, baseMs, 0, 1500);
  if (index === 0) ok('通常の tick では飛ばさない', `index=${index}`);
  else ng('通常 tick の扱い', `index=${index}（期待 0）`);
}

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
