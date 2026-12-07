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
 * ただし鳴らしてよいのは tick が間引かれたときだけで、音声へ寄せ直して位置が
 * 飛んだ直後（入店・休止明け・再入店）は鳴らさない（突然鳴り出すのを防ぐ）。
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

// 6. 遅れた効果音を鳴らしてよいのは「tick が間引かれた」ときだけ。
//    音声とのズレを合わせ直して再生位置が飛んだ直後（間引きなし）は、
//    関係ない効果音が突然鳴らないよう捨てる。
{
  const events = [S, D];
  const baseMs = [1000, 1200];
  const allowed = nextIndexAfterGap(events, baseMs, 0, 2000, true); // 背面タブ相当（1 秒間隔）
  const resynced = nextIndexAfterGap(events, baseMs, 0, 2000, false); // 音声へ寄せ直した直後
  if (allowed === 0) ok('間引かれた tick では遅れた効果音を鳴らす', `index=${allowed}`);
  else ng('間引き時の効果音', `index=${allowed}（期待 0）`);
  if (resynced === 1) ok('合わせ直し直後は遅れた効果音を捨てる', `index=${resynced}`);
  else ng('合わせ直し直後の効果音', `index=${resynced}（期待 1）`);
}

// 7. app.js の tick が「間引き判定」を nextIndexAfterGap へ渡している（実装の取り違え防止）
{
  const passesFlag =
    /const allowLateSfx = tickGapMs > SFX_THROTTLE_GAP_MS;/.test(source) &&
    /nextIndexAfterGap\(state\.events, state\.baseMs, state\.currentIndex, posMs, allowLateSfx\)/.test(source);
  if (passesFlag) ok('tick は間引き判定を効果音の飛ばし方へ渡す');
  else ng('tick の間引き判定', 'allowLateSfx を nextIndexAfterGap へ渡していない');
}

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
