#!/usr/bin/env node
/* =========================================================
 * 配信キューの深さ・積み上げ・自動リトライのセルフテスト
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らない（完全キュー型）。キューは
 *   「いま流している回 → 再生できる回（尺の積み上げ順）」
 * の 1 本のスタックで、新しい回の slot は**キューに積んだときに
 * 配信が始まる予想時刻**（分へ切り下げ）にする。時刻窓（30 分刻みで
 * 何枠先、のようなもの）は使わない。
 *
 *   - 深さは行数（既定 6 = 再生中 1 行＋先読み 5 行。時刻の窓ではない）
 *   - 予想配信開始時刻の積み上げ（尺・用意できた時刻・分への切り下げ）
 *   - キューが満ちたら作らない／テール（pending / failed）は作り直す
 *   - 予約は「予約時刻を過ぎた最初に作る回」に 1 回だけ適用する
 *   - quality_blocked の待ち時間（失敗時点の残り時間で固定）
 *   - 呼び出し側の契約（stock-status / next-slot-config）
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

// queue.ts / stock.ts は time.ts・playhead.ts を import するので、ESM の
// 拡張子なし import を避けるため一度 commonjs へ落としてから読み込む
// （check_admin_api.mjs と同じやり方）。
execSync(
  `npx tsc functions/_lib/stock.ts functions/_lib/queue.ts --outDir "${OUT}" ` +
    '--target es2022 --module commonjs --moduleResolution node10 --skipLibCheck',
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
  isQualityRetryBlocked,
  isQualityRetryExhausted,
  parseStockDepth,
  qualityRetryCooldownMin,
} = require(path.join(OUT, 'stock.js'));
const {
  QUEUE_HEAD_CONFIG_KEY,
  REST_DURATION_MINUTES,
  REST_DURATION_MS,
  SPONSOR_FALLBACK_DURATION_SEC,
  decideQueueAction,
  effectiveTailSlot,
  pickDueReservation,
  predictNextStartMs,
  queueNextSlot,
  slotStartOrZero,
} = require(path.join(OUT, 'queue.js'));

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

/* --- 1. 既定の深さ（行数。時刻の窓ではない） --- */
check('既定の深さは 12 行（再生中 1＋先読み 11・短いシナリオで約 2.5 時間）', STOCK_DEPTH_DEFAULT, 12);
check('上限は 12 行', STOCK_DEPTH_MAX, 12);

/* --- 2. 深さの読み方（D1 の 1 行で変える値） --- */
check('未設定は既定', parseStockDepth(undefined), 12);
check('空文字は既定', parseStockDepth('  '), 12);
check('数値でない値は既定', parseStockDepth('two'), 12);
check('0 は 1 に丸める', parseStockDepth('0'), 1);
check('上限超えは 12 に丸める', parseStockDepth('24'), 12);
check('通常の値はそのまま', parseStockDepth(' 3 '), 3);
check('数値型も受ける', parseStockDepth(4), 4);

/* --- 3. 予想配信開始時刻の積み上げ（尺の合計。30 分へ丸めない） --- */
// 2026-12-10 18:00 JST = 09:00Z
const at = (hour, minute) => Date.UTC(2026, 11, 10, hour - 9, minute);
const cand = (slot, sec, readyAtMs = 0) => ({ slot, durationMs: sec * 1000, readyAtMs });

// 18:00 開始の回（20 分）→ 18:20 の回（25 分）→ 末尾は 18:45（30 分の刻みに乗らない）
const queueNow = at(18, 0);
const anchor1800 = { slot: '2026-12-10T18:00', startedAtMs: queueNow };
const item1800 = cand('2026-12-10T18:00', 1200);
const item1820 = cand('2026-12-10T18:20', 1500);
check(
  '予想配信開始時刻は尺の積み上げの末尾（18:45）',
  predictNextStartMs({
    nowMs: at(18, 5),
    anchor: anchor1800,
    item: item1800,
    candidates: [item1800, item1820],
  }),
  at(18, 45)
);
check(
  '次の slot は予想時刻を分へ切り下げたもの（:45 のまま）',
  queueNextSlot({
    nowMs: at(18, 5),
    anchor: anchor1800,
    item: item1800,
    candidates: [item1800, item1820],
  }),
  '2026-12-10T18:45'
);

// 末尾が 18:36:40 のような半端な時刻でも分へ切り下げる（:00 / :30 へ寄せない）
check(
  '半端な末尾は分へ切り下げる（18:37）',
  queueNextSlot({
    nowMs: at(18, 5),
    anchor: anchor1800,
    item: item1800,
    candidates: [item1800, cand('2026-12-10T18:20', 1060)],
  }),
  '2026-12-10T18:37'
);

// キューが空（待機中・開始前）→「いま」の分
check(
  'キューが空なら「いま」の分',
  queueNextSlot({ nowMs: at(18, 7) + 30 * 1000, anchor: null, item: null, candidates: [] }),
  '2026-12-10T18:07'
);

// 同じ分へ重ならない（最後の slot 以下なら 1 分進める）
check(
  '末尾が最後の回と同じ分なら 1 分進める',
  queueNextSlot({
    nowMs: at(18, 0),
    anchor: anchor1800,
    item: cand('2026-12-10T18:00', 10),
    candidates: [cand('2026-12-10T18:00', 10)],
    lastSlot: '2026-12-10T18:00',
  }),
  '2026-12-10T18:01'
);

// 用意できた時刻（completed_at）が遅い回は、その時刻から始まる
const lateNext = cand('2026-12-10T18:20', 1200, at(18, 30));
check(
  '遅れて届いた回は届いた時刻から積む（18:30 + 20 分 = 18:50）',
  queueNextSlot({
    nowMs: at(18, 5),
    anchor: anchor1800,
    item: item1800,
    candidates: [item1800, lateNext],
  }),
  '2026-12-10T18:50'
);

/* --- 4. 休止・案件の控え（枠の長さではない） --- */
check('休止 1 回の長さは 30 分（休止だけの固定長）', REST_DURATION_MINUTES, 30);
check('休止の長さ（ms）', REST_DURATION_MS, 30 * 60 * 1000);
check('案件 MP3 の尺が読めないときの控えは 60 秒', SPONSOR_FALLBACK_DURATION_SEC, 60);
check('再開位置のキーは broadcast_queue_head', QUEUE_HEAD_CONFIG_KEY, 'broadcast_queue_head');

/* --- 5. キューを見て次に何をするか --- */
const predicted = '2026-12-10T19:07';
check(
  '行数が深さに達していれば作らない（full）',
  decideQueueAction({ depth: 6, readyCount: 6, tailRow: null, predictedSlot: predicted }),
  { action: 'full', nextSlot: null, blockedSlot: null }
);
check(
  '行数が足りなければ予想時刻の回を作る（dispatch）',
  decideQueueAction({ depth: 6, readyCount: 5, tailRow: null, predictedSlot: predicted }),
  { action: 'dispatch', nextSlot: predicted, blockedSlot: null }
);
check(
  'テールの pending はその回を作り直す',
  decideQueueAction({
    depth: 6,
    readyCount: 3,
    tailRow: { slot: '2026-12-10T18:45', status: 'pending', retryBlocked: false },
    predictedSlot: predicted,
  }),
  { action: 'dispatch', nextSlot: '2026-12-10T18:45', blockedSlot: null }
);
check(
  'テールの失敗が待ち時間中なら枠を飛ばして先を作る（予想時刻が先）',
  decideQueueAction({
    depth: 6,
    readyCount: 5,
    tailRow: { slot: '2026-12-10T18:45', status: 'failed', retryBlocked: true },
    predictedSlot: predicted,
  }),
  { action: 'dispatch', nextSlot: predicted, blockedSlot: '2026-12-10T18:45' }
);
check(
  'テールの失敗が待ち時間中で予想時刻がその枠以前なら 1 分後を作る',
  decideQueueAction({
    depth: 6,
    readyCount: 5,
    tailRow: { slot: '2026-12-10T19:30', status: 'failed', retryBlocked: true },
    predictedSlot: predicted,
  }),
  { action: 'dispatch', nextSlot: '2026-12-10T19:31', blockedSlot: '2026-12-10T19:30' }
);
check(
  '在庫が 1 件でも足りなければ待ち時間中でも作る（止めない）',
  decideQueueAction({
    depth: 6,
    readyCount: 0,
    tailRow: { slot: '2026-12-10T18:45', status: 'failed', retryBlocked: true },
    predictedSlot: predicted,
  }),
  { action: 'dispatch', nextSlot: predicted, blockedSlot: '2026-12-10T18:45' }
);
check(
  '満ちていればテールがあっても作らない（full が優先）',
  decideQueueAction({
    depth: 6,
    readyCount: 6,
    tailRow: { slot: '2026-12-10T18:45', status: 'pending', retryBlocked: false },
    predictedSlot: predicted,
  }),
  { action: 'full', nextSlot: null, blockedSlot: null }
);
check(
  '深さ 1 では再生中の 1 行で満ちる',
  decideQueueAction({ depth: 1, readyCount: 1, tailRow: null, predictedSlot: predicted }),
  { action: 'full', nextSlot: null, blockedSlot: null }
);

/* --- 6. テール行の移し替え（予想時刻が過去なら現在の分へ） --- */
check(
  'テールの予想時刻が過去なら現在の分へ',
  effectiveTailSlot('2026-12-10T18:00', at(18, 12)),
  '2026-12-10T18:12'
);
check(
  'テールの予想時刻が先ならそのまま',
  effectiveTailSlot('2026-12-10T19:00', at(18, 12)),
  '2026-12-10T19:00'
);
check('slot の開始時刻', slotStartOrZero('2026-12-10T18:07'), at(18, 7));
check('読めない slot の開始時刻は 0', slotStartOrZero('bad'), 0);


/* --- 7. 予約は「予約時刻を過ぎた最初に作る回」に 1 回だけ --- */
const reservations = [
  { target_slot: '2026-12-10T18:00', theme: '適用済み' },
  { target_slot: '2026-12-10T18:50', theme: '次に適用' },
  { target_slot: '2026-12-10T19:30', theme: 'まだ先' },
];
check(
  '予約時刻を過ぎた最初の 1 件（18:50）を採る',
  pickDueReservation(reservations, '2026-12-10T19:07', '2026-12-10T18:45').theme,
  '次に適用'
);
check(
  'キュー末尾以下の予約は適用済みとして飛ばす',
  pickDueReservation(reservations, '2026-12-10T18:50', '2026-12-10T18:50'),
  null
);
check(
  '予約時刻がまだ先なら何も適用しない',
  pickDueReservation([{ target_slot: '2026-12-10T19:30' }], '2026-12-10T19:07', null),
  null
);
check(
  '予約時刻が同じ 2 件は先頭を採る（1 回だけ適用）',
  pickDueReservation(
    [
      { target_slot: '2026-12-10T19:00', theme: '先' },
      { target_slot: '2026-12-10T19:00', theme: '後' },
    ],
    '2026-12-10T19:07',
    null
  ).theme,
  '先'
);
check(
  '壊れた予約時刻は無視する',
  pickDueReservation([{ target_slot: '2026-12-10 19:00' }], '2026-12-10T19:07', null),
  null
);

/* --- 8. quality_blocked の待ち時間 --- */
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
check(
  '失敗時刻が無ければ待ち時間扱いにしない',
  isQualityRetryBlocked({ attempts: 1, failedAtMs: null, slotStartMs: slotStartAt(60), nowMs: retryNow }),
  false
);


/* --- 9. 呼び出し側の契約・残っている 30 分の格子の禁止 --- */
const sourceCheck = (label, ok) => {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}`);
  }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const timeTs = read('functions/_lib/time.ts');
const queueTs = read('functions/_lib/queue.ts');
const stockTs = read('functions/_lib/stock.ts');
const storeTs = read('functions/_lib/stock-store.ts');
const statusTs = read('functions/internal/stock-status.ts');
const nextTs = read('functions/internal/next-slot-config.ts');
const adminTs = read('functions/internal/admin.ts');

sourceCheck(
  'time.ts に固定の枠長（SLOT_MINUTES / SLOT_DURATION_MS）が無い',
  !/SLOT_MINUTES|SLOT_DURATION_MS|slotEndMs|nextSlot\(|previousSlot|elapsedSeconds/.test(timeTs)
);
sourceCheck(
  'time.ts の slot は分単位（00〜59 のどれでもよい）',
  /\[0-5\]\\d/.test(timeTs) && /shiftSlotMinutes/.test(timeTs)
);
sourceCheck('queue.ts は分単位の足し算（shiftSlotMinutes）を使う', /shiftSlotMinutes/.test(queueTs));
sourceCheck(
  'queue.ts に固定の枠長が無い（休止の長さだけ）',
  !/SLOT_MINUTES|SLOT_DURATION_MS/.test(queueTs) && /REST_DURATION_MINUTES = 30/.test(queueTs)
);
sourceCheck(
  '新しく作る回は予想配信開始時刻から決める（predictNextStartMs）',
  /predictNextStartMs/.test(queueTs) && /queueNextSlot/.test(storeTs)
);
sourceCheck(
  'テールの pending / failed は移し替え（rebase）できる',
  /effectiveTailSlot/.test(storeTs) && /rebase:\s*effective !== tailDb\.slot/.test(storeTs)
);
sourceCheck(
  '予約は予約時刻を過ぎた最初に作る回へ 1 回だけ（pickDueReservation）',
  /pickDueReservation/.test(storeTs)
);
sourceCheck(
  'D1 の失敗時刻と現在時刻から待ち時間を判定する（Worker の時計を混ぜない）',
  /strftime\('%s', 'now'\)/.test(storeTs) && /isQualityRetryBlocked/.test(storeTs)
);
sourceCheck('深さは system_configs.generation_stock_slots から読む', /generation_stock_slots/.test(storeTs));
sourceCheck('先読みは「slot の指定なし・本番」だけに効かせる', /!askedSlot && !dryRun/.test(nextTs));
sourceCheck('応答に stockDepth を返す', /stockDepth\s*,/.test(nextTs));
sourceCheck(
  'キューが満ちていれば alreadyGenerated で返す',
  /status: 'full'/.test(nextTs) && /alreadyGenerated: true/.test(nextTs)
);
sourceCheck(
  '待ち時間中の枠は飛ばして先を作る（retryBlocked で止めない）',
  !/retryBlocked: true/.test(nextTs) &&
    /tailRow\.skipped/.test(nextTs) &&
    /decideQueueAction/.test(storeTs) &&
    /skipped: true, rebase: false/.test(storeTs)
);
sourceCheck(
  '移し替えたテール行を D1 へ書き戻す（rebaseTailRow）',
  /rebaseTailRow\(env, snapshot\.tailRow\.fromSlot, snapshot\.tailRow\.slot\)/.test(nextTs)
);
sourceCheck(
  '予約を適用したら target_slot を生成した回へ移す（moveSlotPlan）',
  /moveSlotPlan\(env, snapshot\.plan\.target_slot, slot\)/.test(nextTs)
);
sourceCheck(
  '休止は生成した回へ確定する（materializeRest）',
  /materializeRest\(env, slot, snapshot\.plan, stockDepth\)/.test(nextTs)
);
sourceCheck('admin.ts に固定の枠長（slotMinutes / HORIZON_SLOTS）が無い', !/slotMinutes|HORIZON_SLOTS/.test(adminTs));
sourceCheck('stock.ts に窓の計算（stockWindow 等）が無い', !/stockWindow|pickStockSlot|summarizeStock/.test(stockTs));
sourceCheck(
  '在庫エンドポイントはキューを読む（loadQueueSnapshot）',
  /loadQueueSnapshot\(env/.test(statusTs) && !/stockSummaryForRequest|stockScanWindow/.test(statusTs)
);
sourceCheck(
  '在庫エンドポイントは action の 4 値を返す（skip_blocked で止めない）',
  /'skip_paused'/.test(statusTs) &&
    /'dispatch'/.test(statusTs) &&
    /'skip_full'/.test(statusTs) &&
    /'skip_running'/.test(statusTs) &&
    !/'skip_blocked'/.test(statusTs)
);
sourceCheck(
  '在庫の読み取り失敗は 503（「全部欠け」と誤って答えない）',
  /stock_unavailable/.test(statusTs)
);

if (failed > 0) {
  console.log(`\nstock checks failed (${failed})`);
  process.exit(1);
}
console.log('\nstock checks passed');

