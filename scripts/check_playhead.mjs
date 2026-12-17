#!/usr/bin/env node
/* =========================================================
 * 再生位置（プレイヘッド・完全キュー型）のセルフテスト（check_playhead.mjs）
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らず、台本の尺（再生時間）のぶんだけ再生して
 * 次の枠へ進む（完全キュー型）。ここが壊れると、回の途中で音声が飛んだり
 * 同じ回が繰り返されたり、尺の違う回が枠の頭に無理やり揃えられたりする。
 *
 *   - 定数（保存キー・尺の下限/上限・既定の尺）
 *   - 尺の読み替え（durationMsOf。壊れた値は下限 60 秒で補う）
 *   - broadcast_playhead の読み取り（parsePlayhead / parseD1UtcMs）
 *   - 積み上げ（resolvePlayhead。尺でつながる／遅れて届いた回は届いた時刻から）
 *   - 経過秒（elapsedSecInItem）
 *
 *   npm run check:playhead
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'playhead');

// playhead.ts は純粋関数だけなので、単体で commonjs へ落としてから読み込む
// （check_slots.mjs / check_stock.mjs と同じやり方）。time.ts も一緒に出る。
execSync(
  `npx tsc functions/_lib/playhead.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const {
  FALLBACK_DURATION_SEC,
  MAX_SCENARIO_DURATION_SEC,
  MIN_SCENARIO_DURATION_SEC,
  PLAYHEAD_CONFIG_KEY,
  durationMsOf,
  elapsedSecInItem,
  parseD1UtcMs,
  parsePlayhead,
  projectPlayheadTimeline,
  resolvePlayhead,
} = require(path.join(OUT, 'playhead.js'));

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

/* --- 1. 定数 --- */
// 15:00 JST = 06:00Z
const at = (hour, minute, second = 0) => Date.UTC(2026, 11, 16, hour - 9, minute, second);
const MIN = 60 * 1000;

check('保存キー', PLAYHEAD_CONFIG_KEY, 'broadcast_playhead');
check('尺の下限（秒）', MIN_SCENARIO_DURATION_SEC, 60);
check('尺の上限（秒）は 3 時間', MAX_SCENARIO_DURATION_SEC, 3 * 60 * 60);
check('補う尺（秒）は下限の 60 秒', FALLBACK_DURATION_SEC, 60);

/* --- 2. 尺の読み替え --- */
check('40 分の回', durationMsOf(2400), 40 * MIN);
check('15 分の回', durationMsOf(900), 15 * MIN);
check('未設定は 60 秒で補う', durationMsOf(undefined), MIN);
check('0 は 60 秒で補う', durationMsOf(0), MIN);
check('負の値は 60 秒で補う', durationMsOf(-5), MIN);
check('壊れた値は 60 秒で補う', durationMsOf('abc'), MIN);

/* --- 3. broadcast_playhead の読み取り --- */
check(
  '保存された基準を読む',
  parsePlayhead(JSON.stringify({ slot: '2026-12-16T14:00', startedAtMs: at(14, 0) })),
  { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) }
);
check('空文字は null', parsePlayhead(''), null);
check('null は null', parsePlayhead(null), null);
check('壊れた JSON は null', parsePlayhead('{oops'), null);
check('配列は null', parsePlayhead('[1,2]'), null);
check('枠の形式が違うと null', parsePlayhead(JSON.stringify({ slot: '14:00', startedAtMs: at(14, 0) })), null);
check(':15 の分も有効（分単位）', parsePlayhead(JSON.stringify({ slot: '2026-12-16T14:15', startedAtMs: at(14, 0) })), { slot: '2026-12-16T14:15', startedAtMs: at(14, 0) });
check(':60 の枠は無効', parsePlayhead(JSON.stringify({ slot: '2026-12-16T14:60', startedAtMs: at(14, 0) })), null);
check('開始時刻が 0 なら null', parsePlayhead(JSON.stringify({ slot: '2026-12-16T14:00', startedAtMs: 0 })), null);

/* --- 4. D1 の UTC 文字列 → epoch ms --- */
check("datetime('now') 形式", parseD1UtcMs('2026-12-16 05:00:00'), at(14, 0));
check('Z 付き', parseD1UtcMs('2026-12-16T05:00:00Z'), at(14, 0));
check('空は 0', parseD1UtcMs(''), 0);
check('壊れた値は 0', parseD1UtcMs('not-a-date'), 0);
check('null は 0', parseD1UtcMs(null), 0);

/* --- 5. 積み上げ（resolvePlayhead） --- */
const cand = (slot, minutes, readyAtMs = 0) => ({ slot, durationMs: minutes * MIN, readyAtMs });

// 5-1. 尺の途中（40 分の回の 20 分地点）: 基準は変えず、その回を流し続ける
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(14, 20),
    anchor,
    candidates: [cand('2026-12-16T14:00', 40)],
    baseSlot: '2026-12-16T14:00',
  });
  check('40 分の回の 20 分地点は同じ回', res.item && res.item.slot, '2026-12-16T14:00');
  check('書き戻しは不要（null）', res.next, null);
  check('待機ではない', res.waiting, false);
  check('経過秒は 1200', elapsedSecInItem(res.anchor, res.item.durationMs, at(14, 20)), 1200);
}

// 5-2. 尺を越えたら次の枠へ。次の枠は前の回の終わり（14:40）から始まる（枠の頭 14:30 ではない）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(14, 41),
    anchor,
    candidates: [cand('2026-12-16T14:00', 40), cand('2026-12-16T14:30', 20)],
    baseSlot: '2026-12-16T14:00',
  });
  check('40 分を過ぎたら次の枠', res.item && res.item.slot, '2026-12-16T14:30');
  check('次の枠は前の回の終わりに続く', res.next, {
    slot: '2026-12-16T14:30',
    startedAtMs: at(14, 40),
  });
  check('経過秒は 60（14:40 開始）', elapsedSecInItem(res.anchor, res.item.durationMs, at(14, 41)), 60);
}

// 5-3. 遅れて届いた回は、届いた時刻（readyAtMs）から始める（冒頭を飛ばさない）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(14, 50),
    anchor,
    candidates: [
      cand('2026-12-16T14:00', 30),
      { slot: '2026-12-16T14:30', durationMs: 20 * MIN, readyAtMs: at(14, 45) },
    ],
    baseSlot: '2026-12-16T14:00',
  });
  check('遅れて届いた回も流す', res.item && res.item.slot, '2026-12-16T14:30');
  check('開始は届いた時刻（14:45）', res.anchor.startedAtMs, at(14, 45));
  check('経過秒は 300（14:45 開始）', elapsedSecInItem(res.anchor, res.item.durationMs, at(14, 50)), 300);
}

// 5-4. 短い回が続くと再生位置が壁時計より先へ進む（尺でつながる）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(14, 15),
    anchor,
    candidates: [cand('2026-12-16T14:00', 10), cand('2026-12-16T14:30', 10)],
    baseSlot: '2026-12-16T14:00',
  });
  check('10 分の回の次は 14:10 から始まる', res.anchor, {
    slot: '2026-12-16T14:30',
    startedAtMs: at(14, 10),
  });
  check('14:15 は次の回の 5 分地点', elapsedSecInItem(res.anchor, res.item.durationMs, at(14, 15)), 300);
}

// 5-5. 尺の積み上げで 3 枠を越える（14:00 40 分 → 14:40 → 15:00 30 分 → 15:30）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(15, 25),
    anchor,
    candidates: [
      cand('2026-12-16T14:00', 40),
      cand('2026-12-16T14:30', 20),
      cand('2026-12-16T15:00', 30),
    ],
    baseSlot: '2026-12-16T14:00',
  });
  check('積み上げの 3 枠目', res.anchor, { slot: '2026-12-16T15:00', startedAtMs: at(15, 0) });
  check('15:25 は 15:00 の回の 25 分地点', elapsedSecInItem(res.anchor, res.item.durationMs, at(15, 25)), 1500);
}

// 5-6. 用意できた回をすべて消化したら待機（次の枠ができたら続きから進む）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const res = resolvePlayhead({
    nowMs: at(14, 31),
    anchor,
    candidates: [cand('2026-12-16T14:00', 30)],
    baseSlot: '2026-12-16T14:00',
  });
  check('消化しきったら item は null', res.item, null);
  check('待機中', res.waiting, true);
  check('基準は変えない（書き戻し不要）', res.next, null);
  check('待機中の基準は最後の枠', res.anchor, anchor);
}

// 5-7. 消化して基準が進んだあと待機 → 次の枠が来たら前の終わりから（遅れなければ）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const waiting = resolvePlayhead({
    nowMs: at(14, 50),
    anchor,
    candidates: [cand('2026-12-16T14:00', 30), cand('2026-12-16T14:30', 10)],
    baseSlot: '2026-12-16T14:00',
  });
  check('待機中は item なし', waiting.item, null);
  check('最後の枠を消化したら基準を進める', waiting.next, {
    slot: '2026-12-16T14:30',
    startedAtMs: at(14, 30),
  });
  const nextRes = resolvePlayhead({
    nowMs: at(14, 55),
    anchor: waiting.next,
    candidates: [cand('2026-12-16T14:30', 10), cand('2026-12-16T15:00', 20)],
    baseSlot: '2026-12-16T14:00',
  });
  check('次の枠は前の回の終わり（14:40）から', nextRes.anchor, {
    slot: '2026-12-16T15:00',
    startedAtMs: at(14, 40),
  });
}

// 5-8. 基準が無い（初回・メンテナンス明け）: 壁時計の枠以降で最初の回を「いま」から始める
{
  const res = resolvePlayhead({
    nowMs: at(14, 12),
    anchor: null,
    candidates: [cand('2026-12-16T13:30', 30), cand('2026-12-16T14:00', 40)],
    baseSlot: '2026-12-16T14:00',
  });
  check('過去の枠は選ばない', res.anchor, { slot: '2026-12-16T14:00', startedAtMs: at(14, 12) });
  check('初回は基準を保存する', res.next, { slot: '2026-12-16T14:00', startedAtMs: at(14, 12) });
  check('経過秒は 0 から', elapsedSecInItem(res.anchor, res.item.durationMs, at(14, 12)), 0);
}

// 5-9. 基準の枠が消えた（discard 等）: 基準を捨てて壁時計の枠からやり直す
{
  const res = resolvePlayhead({
    nowMs: at(15, 5),
    anchor: { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) },
    candidates: [cand('2026-12-16T15:00', 40)],
    baseSlot: '2026-12-16T15:00',
  });
  check('消えた基準は使わない', res.anchor, { slot: '2026-12-16T15:00', startedAtMs: at(15, 5) });
}

// 5-10. 候補が無い（まだ何も用意できていない）
{
  const res = resolvePlayhead({
    nowMs: at(14, 0),
    anchor: null,
    candidates: [],
    baseSlot: '2026-12-16T14:00',
  });
  check('候補なしは待機', res.waiting, true);
  check('候補なしは item なし', res.item, null);
  check('候補なしは基準なし', res.next, null);
}

/* --- 5b. 再生予定（projectPlayheadTimeline・管理画面の曲） --- */
const planOf = (timeline) =>
  timeline.map((entry) => [entry.slot, entry.startMs, entry.endMs, entry.live, entry.aired]);

// 5b-1. 再生中の回と、その後に用意済みの回を尺でつなぐ（枠の頭に揃えない）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 10) };
  const item = cand('2026-12-16T14:00', 20);
  const timeline = projectPlayheadTimeline({
    nowMs: at(14, 20),
    anchor,
    item,
    // 並びは不問（slot 昇順に直す）
    candidates: [cand('2026-12-16T15:00', 15), item, cand('2026-12-16T14:30', 25)],
  });
  check('再生予定は尺の積み上げで並ぶ', planOf(timeline), [
    ['2026-12-16T14:00', at(14, 10), at(14, 30), true, false],
    ['2026-12-16T14:30', at(14, 30), at(14, 55), false, false],
    ['2026-12-16T15:00', at(14, 55), at(15, 10), false, false],
  ]);
}

// 5b-2. 休止（30 分）も時間だけ使って次へ進む／流し終わった回は aired
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const item = cand('2026-12-16T14:00', 15);
  const timeline = projectPlayheadTimeline({
    nowMs: at(14, 40),
    anchor,
    item,
    candidates: [item, cand('2026-12-16T14:30', 30), cand('2026-12-16T15:00', 12)],
  });
  check('流し終わった回は aired・次の回が live', planOf(timeline), [
    ['2026-12-16T14:00', at(14, 0), at(14, 15), false, true],
    ['2026-12-16T14:30', at(14, 15), at(14, 45), true, false],
    ['2026-12-16T15:00', at(14, 45), at(14, 57), false, false],
  ]);
}

// 5b-3. 遅れて届いた回は「届いた時刻」から（前の回の終わりより後なら届いた時刻）
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  const item = cand('2026-12-16T14:00', 10);
  const timeline = projectPlayheadTimeline({
    nowMs: at(14, 5),
    anchor,
    item,
    candidates: [
      item,
      { slot: '2026-12-16T14:30', durationMs: 20 * MIN, readyAtMs: at(14, 20) },
      { slot: '2026-12-16T15:00', durationMs: 20 * MIN, readyAtMs: at(14, 15) },
    ],
  });
  check('遅れて届いた回の開始は届いた時刻', planOf(timeline), [
    ['2026-12-16T14:00', at(14, 0), at(14, 10), true, false],
    ['2026-12-16T14:30', at(14, 20), at(14, 40), false, false],
    ['2026-12-16T15:00', at(14, 40), at(15, 0), false, false],
  ]);
}

// 5b-4. 待機中（再生中の回が無い）は再生予定を出さない
{
  check(
    '再生中の回が無ければ空',
    projectPlayheadTimeline({
      nowMs: at(14, 40),
      anchor: { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) },
      item: null,
      candidates: [cand('2026-12-16T14:00', 30)],
    }).length,
    0
  );
  check(
    '基準が無ければ空',
    projectPlayheadTimeline({
      nowMs: at(14, 10),
      anchor: null,
      item: cand('2026-12-16T14:00', 30),
      candidates: [cand('2026-12-16T14:00', 30)],
    }).length,
    0
  );
}

/* --- 6. 経過秒の丸め（elapsedSecInItem） --- */
{
  const anchor = { slot: '2026-12-16T14:00', startedAtMs: at(14, 0) };
  check('始まる前は 0', elapsedSecInItem(anchor, 30 * MIN, at(13, 59)), 0);
  check('開始ちょうどは 0', elapsedSecInItem(anchor, 30 * MIN, at(14, 0)), 0);
  check('尺を越えたら尺-1 に丸める', elapsedSecInItem(anchor, 30 * MIN, at(14, 45)), 1799);
  check('20 分の回の終わり際は 1199', elapsedSecInItem(anchor, 20 * MIN, at(14, 30)), 1199);
}

if (failed > 0) {
  console.error(`\n${failed} 件が NG です`);
  process.exit(1);
}
console.log('\nplayhead checks passed');
