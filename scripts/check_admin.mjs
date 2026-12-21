#!/usr/bin/env node
/* =========================================================
 * 運用コンソール（/admin）のセルフテスト
 * ---------------------------------------------------------
 * コンソールは「会話テーマの予約・時間指定・停止（中断）のオン/オフ・
 * 再開予定のセット」をブラウザから行う画面。ここでは次を固定する。
 *
 *   - tools/admin/admin.js の JST 変換が端末 TZ に依存しない（+9h 固定）
 *   - 入力の組み立て（未入力＝既定文 / 休止はお題を持たない など）
 *   - 状態の見出し（停止中／休止中／配信中／準備中）
 *   - API（functions/internal/admin.ts）が
 *       * Bearer 認証・no-store を必ず通す
 *       * 書き込むのは system_configs と slot_plans だけ（秘匿プロンプトに触れない）
 *       * 予約は 31 日先まで（誤操作で遠い未来を潰さない）
 *   - 画面（tools/admin/admin.html）と JS の id が一致する
 *   - **公開サイト（public/）には置かない**（本番の /admin は 404・fail-closed）
 *   - ローカル配信（scripts/admin_local.mjs ＋ admin.bat）が揃っている
 *   - レート制限・package.json・CI に組み込まれている
 *
 *   npm run check:admin
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

// admin.js は window に生える（ブラウザと同じ形で読み込む）
globalThis.window = globalThis;
await import('../tools/admin/admin.js');
const A = globalThis.cafeAdmin;

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}
const eq = (label, actual, expected) =>
  check(label, actual === expected, `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);

/* --- 1. JST 変換（端末 TZ に依存しない） --- */
eq('JST 09:00 → UTC 00:00', A.jstInputToIso('2026-12-08T09:00'), '2026-12-08T00:00:00.000Z');
eq('JST 23:00 → UTC 14:00（日付跨ぎ）', A.jstInputToIso('2026-12-08T23:00'), '2026-12-08T14:00:00.000Z');
eq('JST 00:00 → 前日 UTC 15:00', A.jstInputToIso('2026-12-08T00:00'), '2026-12-07T15:00:00.000Z');
eq('実在しない日（2/30）は null', A.jstInputToIso('2026-02-30T09:00'), null);
eq('区切りが違えば null', A.jstInputToIso('2026-12-08 09:00'), null);
eq('空文字は null', A.jstInputToIso(''), null);
eq('ISO → JST 入力値', A.isoToJstInput('2026-12-08T00:00:00.000Z'), '2026-12-08T09:00');
eq('epoch ms → JST 入力値', A.isoToJstInput(Date.UTC(2026, 11, 7, 15, 5)), '2026-12-08T00:05');
eq('読めない値は空文字', A.isoToJstInput('n/a'), '');
eq(
  'JST 変換の往復（分まで）',
  A.isoToJstInput(A.jstInputToIso('2026-12-08T09:30')),
  '2026-12-08T09:30'
);

/* --- 2. 入力の組み立て --- */
eq('空白を潰す', A.cleanText('  雨の  日の\u0000珈琲豆 '), '雨の 日の 珈琲豆');
eq('空だけなら null', A.cleanText('   \n '), null);
eq('長すぎれば切る', A.cleanText('あ'.repeat(300), 200).length, 200);

const on = A.buildMaintenancePayload({ mode: 'on', message: '', untilMode: 'none' });
check('中断（解除予定なし）は until: null', on.ok && on.payload.until === null, JSON.stringify(on));
eq('中断の既定文は null（＝DB から消して既定へ）', on.payload.message, null);

const scheduleNoUntil = A.buildMaintenancePayload({ mode: 'schedule', untilMode: 'none' });
check('「再開予定だけ更新」は解除予定が必須', !scheduleNoUntil.ok && scheduleNoUntil.error === 'until_required');

const scheduleAtSlot = A.buildMaintenancePayload({
  mode: 'schedule',
  untilMode: 'slot',
  untilSlot: '2026-12-08T09:00',
});
eq('解除予定（枠）は ISO8601（UTC）で送る', scheduleAtSlot.payload.until, '2026-12-08T00:00:00.000Z');

const badUntil = A.buildMaintenancePayload({ mode: 'on', untilMode: 'custom', untilCustom: '2026-02-30T09:00' });
check('読めない解除予定は送らない', !badUntil.ok && badUntil.error === 'until_required');

const off = A.buildMaintenancePayload({ mode: 'off' });
check('解除は mode だけ送る（メッセージを消さない）', off.ok && !('message' in off.payload), JSON.stringify(off));
check('未知のモードは拒否', !A.buildMaintenancePayload({ mode: 'stop' }).ok);

/* --- 2b. 自動生成の停止（配信は止めない別 action） --- */
const genOn = A.buildGenerationPayload('on');
check(
  '自動生成を止めるのは action=generation / mode=on',
  genOn.ok && genOn.payload.action === 'generation' && genOn.payload.mode === 'on',
  JSON.stringify(genOn)
);
const genOff = A.buildGenerationPayload('off');
check(
  '自動生成の再開は action=generation / mode=off',
  genOff.ok && genOff.payload.action === 'generation' && genOff.payload.mode === 'off'
);
check('自動生成に未知のモードは拒否', !A.buildGenerationPayload('schedule').ok);
check(
  '自動生成の状態を 1 行で出す（停止中／稼働中）',
  A.describeGeneration({ paused: true }).startsWith('停止中') &&
    A.describeGeneration({ paused: false }).startsWith('稼働中') &&
    A.describeGeneration(null).startsWith('稼働中')
);

/* --- 2b2. テストモード（表は入店不可・裏は通常どおり。停止とは別 action） --- */
const testOn = A.buildTestModePayload('on');
check(
  'テストモードを始めるのは action=test-mode / mode=on',
  testOn.ok && testOn.payload.action === 'test-mode' && testOn.payload.mode === 'on',
  JSON.stringify(testOn)
);
const testOff = A.buildTestModePayload('off');
check(
  'テストモードを終えるのは action=test-mode / mode=off',
  testOff.ok && testOff.payload.action === 'test-mode' && testOff.payload.mode === 'off'
);
check('テストモードに未知のモードは拒否', !A.buildTestModePayload('toggle').ok);
check(
  'テストモードの状態を 1 行で出す（テスト中／通常／停止中は切り替え案内／停止が優先）',
  A.describeTestMode({ active: true }, { active: false }).startsWith('テスト中') &&
    A.describeTestMode({ active: false }, { active: false }).startsWith('通常') &&
    A.describeTestMode(null, null).startsWith('通常') &&
    A.describeTestMode({ active: false }, { active: true }).startsWith('停止中（テストモードではありません') &&
    A.describeTestMode({ active: true }, { active: true }).startsWith('停止中（停止が優先')
);

const themeMissing = A.buildPlanPayload({ slot: '2026-12-08T09:00', kind: 'theme', theme: '  ' });
check('テーマ予約はお題が必須', !themeMissing.ok && themeMissing.error === 'theme_required');
const badSlot = A.buildPlanPayload({ slot: '2026-12-08 09:00', kind: 'theme', theme: '雨' });
check('枠の区切りが違えば拒否', !badSlot.ok && badSlot.error === 'invalid_slot');
// 配信は 30 分の枠で区切らないので、分単位の予約（:07 など）も通す
const halfSlot = A.buildPlanPayload({ slot: '2026-12-08T09:30', kind: 'theme', theme: '雨の日の珈琲豆' });
check(':30 の枠を予約できる', halfSlot.ok && halfSlot.payload.slot === '2026-12-08T09:30');
const minuteSlot = A.buildPlanPayload({ slot: '2026-12-08T09:07', kind: 'theme', theme: '雨' });
check(':07 の分も予約できる（分単位）', minuteSlot.ok && minuteSlot.payload.slot === '2026-12-08T09:07');
const badMinuteSlot = A.buildPlanPayload({ slot: '2026-12-08T09:60', kind: 'theme', theme: '雨' });
check(':60 は拒否（invalid_slot）', !badMinuteSlot.ok && badMinuteSlot.error === 'invalid_slot');
const rest = A.buildPlanPayload({
  slot: '2026-12-08T09:00',
  kind: 'rest',
  theme: '無視される',
  brief: '無視される',
  message: '休止の一文',
});
check(
  '休止はお題・ねらいを持たない（メッセージだけ）',
  rest.ok && rest.payload.theme === null && rest.payload.brief === null && rest.payload.prLabel === null,
  JSON.stringify(rest.payload)
);
eq('休止のメッセージは残す', rest.payload.message, '休止の一文');
const themed = A.buildPlanPayload({ slot: '2026-12-08T09:00', kind: 'theme', theme: '雨の日の珈琲豆' });
check('テーマ予約に休止メッセージは入れない', themed.ok && themed.payload.message === null);
check('テーマ予約に台本は入れない', themed.ok && themed.payload.scriptText === null);

// 一字一句の台本（kind='script'）: 本文だけを渡す
const scriptMissing = A.buildPlanPayload({ slot: '2026-12-08T09:00', kind: 'script', scriptText: '  \n \n' });
check(
  '台本の予約は本文が必須',
  !scriptMissing.ok && scriptMissing.error === 'script_text_required'
);
const scripted = A.buildPlanPayload({
  slot: '2026-12-08T09:00',
  kind: 'script',
  theme: '無視される',
  brief: '無視される',
  message: '無視される',
  scriptText: '  こんばんは。\r\n\r\n\r\n  今日は雨ですね。  ',
  prLabel: 'PR：琥珀堂珈琲店 提供',
  note: '企画回',
});
check(
  '台本の予約は本文だけ（お題・ねらい・休止文は持たない）',
  scripted.ok &&
    scripted.payload.theme === null &&
    scripted.payload.brief === null &&
    scripted.payload.message === null,
  JSON.stringify(scripted.payload)
);
eq(
  '台本は改行を残し、余白と空行を詰める',
  scripted.payload.scriptText,
  'こんばんは。\n\n今日は雨ですね。'
);
eq('台本でも PR 表記とメモは残す', `${scripted.payload.prLabel}/${scripted.payload.note}`, 'PR：琥珀堂珈琲店 提供/企画回');
eq('台本をそろえる（改行は残す）', A.cleanScriptText('a\r\nb\n\n\n\nc  ', 100), 'a\nb\n\nc');
eq('台本が空なら null', A.cleanScriptText(' \n\t\n ', 100), null);
eq('台本の上限は 2000 文字', A.MAX_SCRIPT_TEXT, 2000);
eq('台本は上限で切る', A.cleanScriptText('あ'.repeat(3000), A.MAX_SCRIPT_TEXT).length, 2000);

/* --- 3. 状態の見出し（サーバーのプレイヘッド data.air で決まる） --- */
const slotBase = { slot: '2026-12-08T09:00', startMs: Date.UTC(2026, 11, 8, 0, 0) };
const now = slotBase.startMs + 5 * 60 * 1000;
eq(
  '停止中は「停止中」',
  A.describeStatus({ maintenance: { active: true }, air: { status: 'live' }, slots: [slotBase] }).label,
  '停止中'
);
eq(
  'テストモード中は「テスト中」（裏では配信が続いている）',
  A.describeStatus({
    maintenance: { active: false },
    testMode: { active: true },
    air: { status: 'live' },
    slots: [slotBase],
  }).label,
  'テスト中'
);
eq(
  '台本か案件の回を流していれば「配信中」',
  A.describeStatus({ maintenance: { active: false }, air: { status: 'live' }, slots: [slotBase] }).label,
  '配信中'
);
eq(
  '休止の回を流していれば「休止中」',
  A.describeStatus({ maintenance: { active: false }, air: { status: 'paused' }, slots: [slotBase] }).label,
  '休止中'
);
eq(
  '流せる回がまだ無ければ「準備中」',
  A.describeStatus({ maintenance: { active: false }, air: { status: 'pending' }, slots: [slotBase] }).label,
  '準備中'
);
eq(
  'air を返さない古いサーバーは今の枠で見る（音声あり）',
  A.describeStatus({ maintenance: { active: false }, slots: [{ ...slotBase, ready: true }] }).label,
  '配信中'
);
eq(
  'air を返さない古いサーバーは今の枠で見る（音声なし）',
  A.describeStatus({ maintenance: { active: false }, slots: [{ ...slotBase, ready: false }] }).label,
  '準備中'
);
eq(
  '枠の状態（テーマ＋案件＋音声）',
  A.describeSlot({ ...slotBase, ready: true, isSponsor: true, plan: { kind: 'theme' } }, now),
  'テーマ予約・案件・音声あり'
);
eq(
  '枠の状態（未生成・まもなく）',
  A.describeSlot({ ...slotBase, ready: false, logStatus: null }, now),
  '未生成・まもなく開始'
);
eq(
  '枠の状態（生成中）',
  A.describeSlot({ ...slotBase, ready: false, logStatus: 'pending' }, now - 7200 * 1000),
  '生成中'
);
eq(
  '再生予定が先なら「まもなく開始」は出さない（枠の頭ではなく再生予定で見る）',
  A.describeSlot(
    { ...slotBase, ready: false, logStatus: null, airStartMs: slotBase.startMs + 90 * 60 * 1000 },
    now
  ),
  '未生成'
);
eq(
  '再生予定が近ければ「まもなく開始」',
  A.describeSlot(
    { ...slotBase, ready: false, logStatus: null, airStartMs: now + 10 * 60 * 1000 },
    now
  ),
  '未生成・まもなく開始'
);

/* --- 3b. 配信キュー（サーバーのプレイヘッド: いまの回と、そこから先の再生予定） --- */
eq('分の表示', A.durationText(65 * 60 * 1000), '1時間5分');
eq('時間ちょうど', A.durationText(3 * 60 * 60 * 1000), '3時間');
eq('1 分未満は「まもなく」', A.durationText(20 * 1000), 'まもなく');

const qBase = Date.UTC(2026, 11, 8, 0, 0); // 2026-12-08 09:00 JST
const MIN = 60 * 1000;
const queueData = {
  nowMs: qBase + 15 * MIN, // 09:15（09:00 開始の 30 分の回を 50% 消化）
  air: {
    status: 'live',
    slot: '2026-12-08T09:00',
    label: '12月8日 09:00',
    kind: 'program',
    startMs: qBase,
    endMs: qBase + 30 * MIN,
    durationSec: 30 * 60,
    elapsedSec: 15 * 60,
    waitingSlot: null,
    waitingLabel: null,
  },
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 30 * 60,
      isSponsor: false,
      hasGenerated: true,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 30 * MIN,
    },
    {
      // まだ音声が無い（生成中）→ プレイヘッドも再生予定を返さない
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: 'pending',
      durationSec: 30 * 60,
      isSponsor: false,
      hasGenerated: true,
      plan: { kind: 'theme', theme: '雨の日の珈琲豆' },
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
    {
      // 案件は常に音声がある → 前の回の尺の続き（09:30）から 15 分
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: null,
      durationSec: 15 * 60,
      isSponsor: true,
      hasGenerated: false,
      plan: null,
      airing: false,
      airStartMs: qBase + 30 * MIN,
      airEndMs: qBase + 45 * MIN,
    },
    {
      // 休止（配信しない）。再生予定はプレイヘッド任せ（尺が無ければ未定）
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * MIN,
      label: '12月8日 10:30',
      ready: false,
      logStatus: 'failed',
      isSponsor: false,
      hasGenerated: false,
      plan: { kind: 'rest', message: 'この時間帯の席は静かです' },
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
  ],
  plans: [
    // 24 時間の中にある予約は、枠の行と重ねない（二重に出さない）
    { slot: '2026-12-08T09:30', label: '12月8日 09:30', kind: 'theme', theme: '雨の日の珈琲豆' },
    // 24 時間より先の予約はキュー末尾に足す
    { slot: '2026-12-20T09:00', label: '12月20日 09:00', kind: 'theme', theme: '年末の挨拶' },
  ],
};
const queue = A.queueRows(queueData);
eq('キューは 再生できる回（2 行）＋未定（2 行）＋24 時間より先（1 行）', queue.length, 5);
eq('先頭はいま流している回（配信中）', `${queue[0].statusText}/${queue[0].current}`, '配信中/true');
eq('いま流している回は経過 50%', queue[0].progress, 50);
eq('いま流している回の残り時間', queue[0].note, '残り 15分');
eq('いま流している回の開始〜終了', `${queue[0].airStartLabel} 〜 ${queue[0].airEndLabel}`, '09:00 〜 09:30');
eq('いま流している回の開始予定は日付つき', queue[0].scheduleText, '12/8 09:00 〜 09:30');
eq('先頭はいま配信中の回で、開始予定ありとして扱う', `${queue[0].slot}/${queue[0].scheduled}`, '2026-12-08T09:00/true');
eq('案件枠は「案件」', queue[1].statusText, '案件');
eq('案件枠の再生予定はサーバーの時刻（09:30 〜 09:45）', `${queue[1].airStartLabel} 〜 ${queue[1].airEndLabel}`, '09:30 〜 09:45');
eq('案件枠までのめやすは予定時刻から', queue[1].note, 'あと 15分');
eq('次の枠は生成中＋テーマ予約（音声がまだ無いので未定へ）', `${queue[2].statusText}/${queue[2].planText}`, '生成中/雨の日の珈琲豆');
eq('未定の行は開始予定「未定」で、注記に時刻を出さない', `${queue[2].scheduleText}/${queue[2].note}`, '未定/');
eq('未定の行の予約枠は title 用に残す（行の文字には出さない）', queue[2].settingLabel, '予約枠 12/8 09:30');
eq('未定の枠は予定時刻も出さない', `${queue[2].airStartLabel}/${queue[2].airEndLabel}`, '/');
eq('未定の行は scheduled=false', queue[2].scheduled, false);
eq('休止枠は止めて見せる', `${queue[3].statusText}/${queue[3].tone}`, '休止/stop');
eq(
  '24 時間より先の予約を末尾に足す',
  `${queue[4].slot}/${queue[4].note}`,
  '2026-12-20T09:00/24時間より先'
);
eq('24 時間より先の行も予約枠は title 用に残す', queue[4].settingLabel, '予約枠 12/20 09:00');
eq(
  '24 時間内の予約は二重に出さない',
  queue.filter((row) => row.slot === '2026-12-08T10:00').length,
  1
);
// 行の操作（台本を読む・編集・取消・消去）を出してよいかの材料
eq(
  '台本がある枠だけ「台本」「消去」を出す',
  queue.map((row) => row.hasGenerated).join(','),
  'true,false,true,false,false'
);
eq(
  '始まった枠は「消去」を出さない（started）',
  queue.map((row) => row.started).join(','),
  'true,false,false,false,false'
);
eq('予約が無い枠は hasPlan=false', queue[0].hasPlan, false);
eq('予約の種類を持ち回る（取消の確認に使う）', queue[3].planKind, 'rest');
eq(
  '生成の成否を持ち回る（「作成」の可否に使う）',
  queue.map((row) => row.logStatus ?? '-').join(','),
  'done,-,pending,failed,-'
);
check(
  '未生成の未来枠は「作成」を出せる',
  A.canCreateSlot({ started: false, hasGenerated: false, ready: false, planKind: null, logStatus: null, isSponsor: false })
);
check('生成中の枠は「作成」を出さない（二重になる）', !A.canCreateSlot({ logStatus: 'pending' }));
check('台本がある枠は「作成」を出さない（消してから作る）', !A.canCreateSlot({ hasGenerated: true }));
check('音声がある枠は「作成」を出さない', !A.canCreateSlot({ ready: true }));
check('始まった枠は「作成」を出さない', !A.canCreateSlot({ started: true }));
check('休止の枠は「作成」を出さない', !A.canCreateSlot({ planKind: 'rest' }));
check('案件の枠は「作成」を出さない', !A.canCreateSlot({ isSponsor: true }));
// 古い `admin.bat`（`/local/generate` を知らない中継）は `/local/status` に
// `githubDispatchConfigured` を返さない。画面はその差で「起動し直し」を案内する。
check('古い中継（フラグ無し）を見分ける', A.localGenerateKnown({ ok: true, tokenConfigured: true }) === false);
check(
  '新しい中継（フラグあり・トークン未設定）も見分ける',
  A.localGenerateKnown({ ok: true, githubDispatchConfigured: false }) === true
);
check('状態を読めなかった（null）ときは「知らない」と返す', A.localGenerateKnown(null) === false);
eq(
  '24 時間より先の予約は台本の有無を持たない',
  `${queue[4].hasPlan}/${queue[4].hasGenerated}`,
  'true/false'
);

// 30 分の空枠（音声も台本も予約も無い枠）はキューに出さない。
// 開始予定時刻が決まる回（再生中＋再生できる回）を先に、未定は末尾にまとめる。
const sparseQueue = A.queueRows({
  nowMs: qBase + 10 * MIN, // 09:10
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
    },
    {
      // 30 分の空枠（何も無い）→ 出さない
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
    {
      // 予約だけ（音声がまだ無い）→ 末尾の未定
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: false,
      logStatus: null,
      isSponsor: false,
      hasGenerated: false,
      plan: { kind: 'theme', theme: '雨の日の珈琲豆' },
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
    {
      // 30 分の空枠（何も無い）→ 出さない
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * MIN,
      label: '12月8日 10:30',
      ready: false,
      logStatus: null,
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
  ],
  plans: [],
});
eq(
  '30 分の空枠は出さない（再生中の回と予約だけ）',
  sparseQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:00,2026-12-08T10:00'
);
eq(
  '予約だけの行は「予約」（トーンは plan）',
  `${sparseQueue[1].statusText}/${sparseQueue[1].tone}`,
  '予約/plan'
);
eq(
  '予約だけの行は開始予定「未定」（時刻は注記に出さない）',
  `${sparseQueue[1].scheduled}/${sparseQueue[1].scheduleText}/${sparseQueue[1].note}`,
  'false/未定/'
);

// サーバーの queue（開始予定時刻順＋末尾に未定）があれば、画面はそれをそのまま並べる
const serverQueue = A.queueRows({
  nowMs: qBase + 10 * MIN,
  slots: [
    {
      // slots 側には 30 分の空枠が居るが、queue があるときは見ない
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
  ],
  queue: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
      scheduled: true,
      beyondHorizon: false,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      isSponsor: false,
      hasGenerated: false,
      plan: { kind: 'script' },
      airing: false,
      airStartMs: null,
      airEndMs: null,
      scheduled: false,
      beyondHorizon: false,
    },
  ],
  plans: [],
});
eq(
  'サーバーの queue をそのまま並べる（slots の空枠は見ない）',
  serverQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:00,2026-12-08T09:30'
);
eq(
  'サーバーの区分（scheduled）をそのまま使う',
  serverQueue.map((row) => row.scheduled).join(','),
  'true,false'
);
eq(
  '台本指定の予約は「予約」「台本指定」',
  `${serverQueue[1].statusText}/${serverQueue[1].planText}`,
  '予約/台本指定'
);
eq('JST の日付つき時刻表示', A.jstShortDateTime(qBase), '12/8 09:00');

// 再生予定はサーバーのプレイヘッドが決める。画面は airStartMs / airEndMs / airing を
// そのまま使い、枠の頭（30 分）や尺から計算し直さない。
eq('尺の表示（20 分）', A.durationLabel(20 * 60), '20分');
eq('尺の表示（1 分未満は秒）', A.durationLabel(45), '45秒');
eq('尺が無ければ空', A.durationLabel(null), '');
eq('JST の時刻表示', A.jstClock(qBase), '09:00');

const fullQueue = A.queueRows({
  nowMs: qBase + 10 * MIN, // 09:10
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
    },
    {
      // 20 分の回の後ろなので、枠の頭（09:30）ではなく 09:20 から
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 20 * MIN,
      airEndMs: qBase + 45 * MIN,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 15 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 45 * MIN,
      airEndMs: qBase + 60 * MIN,
    },
  ],
  plans: [],
});
eq('尺が分かる回はその尺で進行度を出す', fullQueue[0].progress, 50);
eq('いま流している回の残りは尺から出す', fullQueue[0].note, '残り 10分');
eq('いま流している回の尺の表示', fullQueue[0].durationLabel, '20分');
eq('次の枠の再生予定はサーバーの時刻（09:20）', fullQueue[1].airStartLabel, '09:20');
eq('次の枠までのめやすは予定時刻から', fullQueue[1].note, 'あと 10分');
eq('その次の枠は 09:45（25 分の回の後ろ）', fullQueue[2].airStartLabel, '09:45');
eq('流していない枠は進行度を出さない', fullQueue.map((row) => row.progress ?? '-').join(','), '50,-,-');

// 尺は 30 分に限定しない（40 分の回は 40 分ぶん進む。枠の頭 09:30 ではなく 09:40）
const longQueue = A.queueRows({
  nowMs: qBase + 20 * MIN, // 09:20（40 分の回の半分）
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 40 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 40 * MIN,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 12 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 40 * MIN,
      airEndMs: qBase + 52 * MIN,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 45 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 52 * MIN,
      airEndMs: qBase + 97 * MIN,
    },
  ],
  plans: [],
});
eq('40 分の回の次は 09:40（枠の頭 09:30 ではなくプレイヘッドの時刻）', longQueue[1].airStartLabel, '09:40');
eq('12 分の回の次は 09:52', longQueue[2].airStartLabel, '09:52');
eq('尺の表示もそのまま（40分）', longQueue[0].durationLabel, '40分');
eq('30 分より長い回（40 分）の進行度も尺で数える', longQueue[0].progress, 50);
eq('30 分より長い回の残りも尺から', longQueue[0].note, '残り 20分');
eq('枠の頭を過ぎても回は続く（終わりは 09:40）', longQueue[0].airEndLabel, '09:40');

// 音声がまだ無い枠・尺が未記録の枠はプレイヘッドが再生予定を返さない → 「再生予定は未定」
const unknownQueue = A.queueRows({
  nowMs: qBase + 10 * MIN, // 09:10
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
    },
    {
      // 台本はあるが尺が未記録 → サーバーは予定を出さない
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
    {
      // その先の枠も、尺が決まるまで再生予定は未定
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
  ],
  plans: [],
});
eq(
  '尺が無い枠は開始予定「未定」（時刻は注記に出さない）',
  `${unknownQueue[1].scheduleText}/${unknownQueue[1].note}`,
  '未定/'
);
eq('尺が無い行の尺は —', unknownQueue[1].durationLabel, '');
eq('尺が無い行は予定時刻も出さない', unknownQueue[1].airStartLabel, '');
eq('その先の枠も開始予定は未定（画面で 30 分を補わない）', unknownQueue[2].note, '');

// いま流している回の尺が分からないときは、進行度も残りも出さない
const unknownCurrent = A.queueRows({
  nowMs: qBase + 10 * MIN,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: null, // 尺が未記録（古い回）
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      plan: null,
      airing: false,
      airStartMs: null,
      airEndMs: null,
    },
  ],
  plans: [],
});
eq('尺が未定の回は進行度なし', unknownCurrent[0].progress, null);
eq('尺が未定の回は残りも出さない', unknownCurrent[0].note, '');
eq('尺が未定でも開始時刻は出す', unknownCurrent[0].scheduleText, '12/8 09:00');
eq('空枠（次に何も無い 30 分枠）は出さない', unknownCurrent.length, 1);

// 並び順はサーバーが決めた slots の順をそのまま使う（画面で繰り上げ・並べ替えをしない）
const serverOrderQueue = A.queueRows({
  nowMs: qBase + 10 * MIN, // 09:10
  slots: [
    // 長めの回（90 分）の最中。サーバーは 10:00 の予約枠を次に並べて返してくる
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 90 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 90 * MIN,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: { kind: 'theme', theme: '雨の日の珈琲豆' },
      airing: false,
      airStartMs: qBase + 90 * MIN,
      airEndMs: qBase + 110 * MIN,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 110 * MIN,
      airEndMs: qBase + 135 * MIN,
    },
  ],
  plans: [],
});
eq(
  '並びはサーバーが返した順（画面で並べ替えない）',
  serverOrderQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:00,2026-12-08T10:00,2026-12-08T09:30'
);
eq(
  'サーバーが繰り込んだ枠の再生予定は 10:30（90 分の回の後ろ）',
  serverOrderQueue[1].airStartLabel,
  '10:30'
);
eq('その次の枠もサーバーの時刻（10:50）', serverOrderQueue[2].airStartLabel, '10:50');

/* --- 3c. いま配信中（カードの一番上に出す data.air の読み取り） --- */
const airLive = A.describeAir({
  air: {
    status: 'live',
    slot: '2026-12-08T09:00',
    label: '12月8日 09:00',
    kind: 'program',
    startMs: qBase,
    endMs: qBase + 20 * MIN,
    durationSec: 20 * 60,
    elapsedSec: 5 * 60,
    waitingSlot: null,
    waitingLabel: null,
  },
});
eq('配信中の見出し', `${airLive.heading}/${airLive.kindText}`, '配信中/通常配信');
eq('配信中の表示名は実際の開始〜終わり（枠の頭ではない）', airLive.label, '12/8 09:00 〜 09:20');
eq('配信中の時刻範囲', airLive.range, '09:00 〜 09:20');
eq('経過は実際に流し始めた時刻から（05:00）', airLive.elapsedText, '05:00');
eq('残りは尺の残り', airLive.remainText, '残り 15分');
eq('進行度は経過 / 尺', airLive.progress, 25);
const airSponsor = A.describeAir({
  air: {
    status: 'live',
    slot: '2026-12-08T10:00',
    label: '12月8日 10:00',
    kind: 'sponsor',
    startMs: qBase,
    endMs: qBase + 5 * MIN,
    durationSec: 5 * 60,
    elapsedSec: 60,
  },
});
eq('案件の回は「案件を配信中」', `${airSponsor.heading}/${airSponsor.kindText}`, '案件を配信中/案件');
const airPaused = A.describeAir({
  air: {
    status: 'paused',
    slot: '2026-12-08T09:00',
    label: '12月8日 09:00',
    kind: 'rest',
    startMs: qBase,
    endMs: qBase + 30 * MIN,
    durationSec: 30 * 60,
    elapsedSec: 10 * 60,
  },
});
eq('休止の回は「休止中」', `${airPaused.heading}/${airPaused.tone}`, '休止中/stop');
check('休止の回は注記を出す', airPaused.note.includes('休止の枠'));
eq('休止の回も残りは尺から', airPaused.remainText, '残り 20分');
const airPending = A.describeAir({
  air: {
    status: 'pending',
    slot: null,
    label: null,
    kind: null,
    startMs: null,
    endMs: null,
    waitingSlot: '2026-12-08T09:30',
    waitingLabel: '12月8日 09:30',
  },
});
eq('流せる回が無ければ「準備中」', `${airPending.heading}/${airPending.tone}`, '準備中/pending');
check('準備中は待機中の枠を案内する', airPending.note.includes('12月8日 09:30'), airPending.note);
eq('準備中は進行度なし', airPending.progress, null);
const airMaintenance = A.describeAir({ air: { status: 'maintenance', slot: null, label: null } });
eq('停止中は「停止中」', `${airMaintenance.heading}/${airMaintenance.tone}`, '停止中/stop');
eq('air が無ければ「不明」', A.describeAir({}).heading, '不明');
eq('air が null でも落ちない', A.describeAir(null).heading, '不明');
eq(
  '開始時刻を返さない古いサーバーは枠の見出しに戻す（表示名）',
  A.describeAir({
    air: { status: 'live', slot: '2026-12-08T09:00', label: '12月8日 09:00', kind: 'program' },
  }).label,
  '12月8日 09:00'
);
eq(
  '開始時刻だけ分かる回は「12/8 09:00 〜」',
  A.describeAir({
    air: {
      status: 'live',
      slot: '2026-12-08T09:00',
      label: '12月8日 09:00',
      kind: 'program',
      startMs: qBase,
      endMs: null,
    },
  }).label,
  '12/8 09:00 〜'
);

/* --- 3d. 「いまの状態」の 1 行（いま流している回）: 枠の頭ではなく実際の開始時刻 --- */
eq(
  'いま流している回は実際の開始〜終わり＋種類',
  A.currentSlotText({
    air: { status: 'live', slot: '2026-12-08T09:00', kind: 'program', startMs: qBase + 12 * MIN, endMs: qBase + 32 * MIN },
    slots: [{ slot: '2026-12-08T09:00', label: '12月8日 09:00', ready: true }],
    nowMs: qBase + 20 * MIN,
  }),
  '12/8 09:12 〜 09:32（通常配信）'
);
eq(
  '案件の回は「案件」',
  A.currentSlotText({
    air: { status: 'live', slot: '2026-12-08T10:00', kind: 'sponsor', startMs: qBase, endMs: qBase + 5 * MIN },
  }),
  '12/8 09:00 〜 09:05（案件）'
);
eq(
  '休止の回は「休止」',
  A.currentSlotText({
    air: { status: 'paused', slot: '2026-12-08T09:00', kind: 'rest', startMs: qBase, endMs: qBase + 30 * MIN },
  }),
  '12/8 09:00 〜 09:30（休止）'
);
eq(
  '流せる回が無いときは「準備中」',
  A.currentSlotText({ air: { status: 'pending', slot: null, waitingSlot: '2026-12-08T09:30' } }),
  '準備中（いま流せる回がありません）'
);
eq('停止中は「停止中」', A.currentSlotText({ air: { status: 'maintenance', slot: null } }), '停止中');
eq(
  'air を返さない古いサーバーはいまの枠（枠の頭）で見る',
  A.currentSlotText({
    slots: [{ slot: '2026-12-08T09:00', label: '2026年12月8日 09時00分', ready: true, logStatus: 'done' }],
    nowMs: qBase,
  }),
  '2026年12月8日 09時00分（音声あり）'
);
eq('何も無ければ「—」', A.currentSlotText({}), '—');
eq(
  '経過が尺を超えても進行度は 100% で止める',
  A.describeAir({
    air: {
      status: 'live',
      slot: '2026-12-08T09:00',
      label: '12月8日 09:00',
      kind: 'program',
      startMs: qBase,
      endMs: qBase + 20 * MIN,
      elapsedSec: 99999,
    },
  }).progress,
  100
);

// 24 時間より先の予約（data.plans）は末尾に足すだけ（再生予定は未定・状態は「予約」）
const plansQueue = A.queueRows({
  nowMs: qBase,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
    },
  ],
  plans: [
    // 窓の中（slots に居る枠）は二重に足さない
    { slot: '2026-12-08T09:00', label: '12月8日 09:00', kind: 'theme', theme: '重複' },
    { slot: '2026-12-10T10:00', label: '12月10日 10:00', kind: 'rest', message: '静かな時間' },
    { slot: '2026-12-10T11:00', label: '12月10日 11:00', kind: 'script' },
  ],
});
eq(
  '24 時間より先の予約は末尾に足す（窓の中は二重にしない）',
  plansQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:00,2026-12-10T10:00,2026-12-10T11:00'
);
eq('24 時間より先の休止は「休止」', `${plansQueue[1].statusText}/${plansQueue[1].tone}`, '休止/stop');
eq('休止の理由をそのまま出す', plansQueue[1].planText, '静かな時間');
eq('24 時間より先の行は理由を出す', plansQueue[1].note, '24時間より先');
eq('24 時間より先の行も予約枠は title 用に残す', plansQueue[1].settingLabel, '予約枠 12/10 10:00');
eq(
  '24 時間より先の行は再生予定も尺も出さない',
  `${plansQueue[1].airStartLabel}/${plansQueue[1].durationLabel}`,
  '/'
);
eq('台本指定の予約は「台本指定」', plansQueue[2].planText, '台本指定');
eq('台本指定の予約も状態は「予約」', `${plansQueue[2].statusText}/${plansQueue[2].tone}`, '予約/plan');

const queueJsSrc = read('tools/admin/admin.js');
const queueHtmlSrc = read('tools/admin/admin.html');
check(
  '画面は開始予定・尺・いま配信中を描く',
  /item\.durationLabel/.test(queueJsSrc) &&
    /item\.scheduleText/.test(queueJsSrc) &&
    /describeAir\(data\)/.test(queueJsSrc) &&
    /currentSlotText\(data\)/.test(queueJsSrc) &&
    /queue-now/.test(queueHtmlSrc) &&
    /<th scope="col">開始予定<\/th><th scope="col">状態<\/th>/.test(queueHtmlSrc)
);
check(
  '「いまの状態」の 1 行は枠の頭ではなく実際の開始時刻（見出しも「いま流している回」）',
  !/現在の枠/.test(queueHtmlSrc) &&
    /<dt>いま流している回<\/dt>/.test(queueHtmlSrc) &&
    /function currentSlotText/.test(queueJsSrc) &&
    /ui\.currentSlot\.textContent = currentSlotText\(data\)/.test(queueJsSrc)
);

/* --- 3e. カードの概要文だけを畳んでおく（タイトル・操作・表は畳まない・既定は閉じる） --- */
const countOf = (src, re) => (src.match(re) || []).length;
const cardCount = countOf(queueHtmlSrc, /<section class="card"/g);
const foldBlocks = queueHtmlSrc.match(/<details class="fold">[\s\S]*?<\/details>/g) || [];
check(
  `概要文は details.fold で畳む（${foldBlocks.length} か所・カードは ${cardCount} 枚）`,
  foldBlocks.length >= cardCount && cardCount === 9,
  `${foldBlocks.length}/${cardCount}`
);
check(
  '既定は閉じている（details に open を付けない）',
  !/<details class="fold"[^>]*\bopen\b/.test(queueHtmlSrc)
);
check(
  'タイトル（h2）は畳まない（summary の中に h2 を入れず、h2 の直下に折りたたみを置く）',
  !/<summary>\s*<h2/.test(queueHtmlSrc) &&
    /<h2>接続<\/h2>\s*<details class="fold">/.test(queueHtmlSrc) &&
    /<h2 id="queue-heading">配信キュー<\/h2>\s*<details class="fold">/.test(queueHtmlSrc) &&
    /<h2 id="plan-heading">枠の予約（テーマ・台本・休止）<\/h2>\s*<details class="fold">/.test(queueHtmlSrc)
);
check(
  '畳むのは概要文だけ（各 fold は「概要」の summary と p.lead だけ。h2・表・フォーム・kv は入らない）',
  foldBlocks.every(
    (b) =>
      /<summary>概要<\/summary>/.test(b) &&
      /<p class="lead"/.test(b) &&
      !/<h2\b|<table\b|<form\b|<dl\b/.test(b)
  )
);
check(
  '配信キューの「作成」の注記も概要文と同じ折りたたみに入れる',
  /「作成」は admin\.bat[^<]*<\/p>\s*<\/details>/.test(queueHtmlSrc)
);
check(
  '折りたたみの見た目（▸ / 開いたら ▾・p.lead の余白は .card と .fold の両方で持つ）',
  /\.fold > summary::before/.test(queueHtmlSrc) &&
    /\.fold\[open\] > summary::before \{ content: "▾"; \}/.test(queueHtmlSrc) &&
    /\.fold > p\.lead/.test(queueHtmlSrc) &&
    /\.card > p\.lead/.test(queueHtmlSrc)
);
check(
  '予約フォームは畳まないので「編集」は折りたたみを開かない（操作タブを開くだけ）',
  !/openFold/.test(queueJsSrc) &&
    !/openFold/.test(queueHtmlSrc) &&
    /activateTab\('ops'\)/.test(queueJsSrc)
);
check(
  '30 分の枠（枠の列・再生予定の列・「再生予定は未定」）はキューから消した',
  !/<th scope="col">枠<\/th><th scope="col">状態<\/th>/.test(queueHtmlSrc) &&
    !/<th scope="col">再生予定<\/th>/.test(queueHtmlSrc) &&
    !/再生予定は未定/.test(queueHtmlSrc) &&
    !/再生予定は未定/.test(queueJsSrc) &&
    /queue-group/.test(queueJsSrc)
);
check(
  '未定の行に 30 分の枠（設定時刻）を出さない（予約枠は title にだけ）',
  !/設定時刻/.test(queueJsSrc) &&
    !/設定時刻/.test(queueHtmlSrc) &&
    /item\.settingLabel/.test(queueJsSrc) &&
    /でだけ|だけ|予約した順/.test(queueJsSrc)
);
check(
  '画面は枠の長さ・尺から再生予定を作らない（古い計算を消した）',
  !/SLOT_MS|queueRowMs|queueDurationMs|slotMsOf|slotWarning|predictedStartMs/.test(queueJsSrc)
);
check('画面は 24 時間より先の予約も同じ行の形で末尾に足す', /queuePlanRow/.test(queueJsSrc));

/* --- 3f. 過去の台本（アーカイブ）は配信時間順の台本一覧（枠の列・空の枠を出さない） --- */
const archiveCases = [
  [{ slot: '2026-12-17T15:37', logStatus: 'done' }, '配信済み/live'],
  [{ slot: '2026-12-17T15:37', isSponsor: true, logStatus: 'done' }, '案件/ready'],
  [{ slot: '2026-12-17T15:37', logStatus: 'failed' }, '生成失敗/failed'],
  [{ slot: '2026-12-17T15:37', logStatus: 'pending' }, '生成中/pending'],
  [{ slot: '2026-12-17T15:37', logStatus: null }, '台本あり/ready'],
];
for (const [row, expected] of archiveCases) {
  const got = A.describeArchive(row);
  eq(
    `アーカイブの状態: ${row.isSponsor ? '案件' : row.logStatus ?? '配信ログなし'}`,
    `${got.text}/${got.tone}`,
    expected
  );
}
eq(
  'アーカイブの状態: 行が無ければ「—」',
  `${A.describeArchive(null).text}/${A.describeArchive(null).tone}`,
  '—/'
);
eq(
  'アーカイブの実配信開始: 記録済みはそのまま',
  A.formatArchiveAirStart({
    slot: '2026-12-17T15:37',
    label: '2026年12月17日 15時37分',
    airStartedAtLabel: '2026年12月17日 15時41分',
    airStartedAtRecorded: true,
  }),
  '2026年12月17日 15時41分'
);
eq(
  'アーカイブの実配信開始: 記録が無ければ現在時刻の暫定と分かる',
  A.formatArchiveAirStart({
    slot: '2026-12-17T15:37',
    label: '2026年12月17日 15時37分',
    airStartedAtLabel: '2026年12月18日 10時00分',
    airStartedAtRecorded: false,
  }),
  '2026年12月18日 10時00分（暫定）'
);
eq('アーカイブの実配信開始: 行が無ければ「—」', A.formatArchiveAirStart(null), '—');
eq('アーカイブのクエリ（読めない日数は既定の 3 日）', A.archiveQuery('abc'), '?archive=3');
eq('アーカイブのクエリは 30 日で頭打ち', A.archiveQuery(99), '?archive=30');
eq('アーカイブのクエリは下限 1 日', A.archiveQuery(0), '?archive=1');

/* --- 9b. 台本はまとめて取る（1 日分の書き出しで 429 にしない） --- */
eq(
  'まとめて取得のクエリ（?scripts=<枠>,<枠>）',
  A.scriptsQuery(['2026-12-21T09:00', '2026-12-21T09:30']),
  '?scripts=2026-12-21T09%3A00%2C2026-12-21T09%3A30'
);
eq('まとめて取得のクエリは空の枠を落とす', A.scriptsQuery([' 2026-12-21T09:00 ', '']), '?scripts=2026-12-21T09%3A00');
const batchOf49 = A.scriptBatches(
  Array.from({ length: 49 }, (_, index) => `2026-12-21T${String(index).padStart(2, '0')}:00`)
);
eq(
  '1 日分（119 本）は 24 本ずつに分ける（5 往復）',
  A.scriptBatches(Array.from({ length: 119 }, (_, index) => `slot-${index}`))
    .map((batch) => batch.length)
    .join(','),
  '24,24,24,24,23'
);
eq('端数は最後の組に入れる', batchOf49.map((batch) => batch.length).join(','), '24,24,1');
eq(
  '組分けは重複を 1 回だけにする',
  JSON.stringify(A.scriptBatches(['a', 'b', 'a'])),
  JSON.stringify([['a', 'b']])
);
check('組分けの既定は 24 本', A.SCRIPT_BATCH_SIZE === 24, String(A.SCRIPT_BATCH_SIZE));
check(
  'まとめて取る本数はサーバーの上限（admin.ts の SCRIPTS_BATCH_MAX）より小さい',
  Number((read('functions/internal/admin.ts').match(/const SCRIPTS_BATCH_MAX = (\d+);/) || [])[1]) >
    A.SCRIPT_BATCH_SIZE
);
const fetchScriptsSrc = (queueJsSrc.match(/async function fetchScripts[\s\S]*?\r?\n  \}\r?\n/) || [''])[0];
check(
  '書き出しは台本をまとめて取る（まとめて取れない古い版だけ 1 本ずつに落とす）',
  /scriptsQuery\(batch\)/.test(fetchScriptsSrc) &&
    /scriptBatches\(missing, SCRIPT_BATCH_SIZE\)/.test(fetchScriptsSrc) &&
    /Array\.isArray\(data\.scripts\)/.test(fetchScriptsSrc) &&
    fetchScriptsSrc.indexOf('scriptsQuery(batch)') < fetchScriptsSrc.indexOf('scriptQuery(slot)'),
  fetchScriptsSrc.slice(0, 80)
);
eq('Retry-After（秒）はそのまま待ち時間（ms）に', A.rateLimitWaitMs('7'), 7000);
eq('Retry-After が読めなければ 1 秒待つ', A.rateLimitWaitMs(null), 1000);
eq('Retry-After が 0 以下でも 1 秒待つ', A.rateLimitWaitMs('0'), 1000);
eq('Retry-After が長すぎるときは 61 秒で頭打ち', A.rateLimitWaitMs('600'), 61000);
check(
  '429 は Retry-After のぶん待って 1 回だけやり直す',
  /if \(response\.status === 429\)/.test(queueJsSrc) &&
    /rateLimitWaitMs\(response\.headers\.get\('retry-after'\)\)/.test(queueJsSrc)
);

const archiveText = A.formatScriptText({
  slot: '2026-12-17T15:37',
  label: '2026年12月17日 15時37分',
  lines: [{ t: 0, attribute: 'こはる', text: 'こんばんは' }],
  se: [],
  lineCount: 1,
  sfxCount: 0,
  durationSec: 600,
});
check(
  '台本の書き出しは配信時間を頭に付ける（slot は --rebuild 用に残す）',
  archiveText.startsWith(
    '# KIKI-MIMI 台本 2026-12-17T15:37\nslot: 2026-12-17T15:37\n配信時間: 2026年12月17日 15時37分'
  ) && archiveText.includes('こはる: こんばんは'),
  archiveText.split('\n').slice(0, 4).join(' / ')
);
const archiveList = A.formatArchiveText([
  { slot: '2026-12-17T15:49', label: '2026年12月17日 15時49分', lines: [], se: [] },
  { slot: '2026-12-17T15:37', label: '2026年12月17日 15時37分', lines: [], se: [] },
]);
check(
  'まとめ書き出しは本数で数える（「枠」と書かない）',
  archiveList.startsWith('# KIKI-MIMI 台本 2 本') && !archiveList.includes('2 枠'),
  archiveList.split('\n')[0]
);
eq(
  'ID のコピーは配信時間（slot）を 1 行ずつ',
  A.formatSlotList([{ slot: '2026-12-17T15:49' }, { slot: '2026-12-17T15:37' }]),
  '2026-12-17T15:49\n2026-12-17T15:37'
);
check(
  'アーカイブの表は「実配信開始（JST）」列で、枠の列を出さない',
  /<th scope="col">実配信開始（JST）<\/th>/.test(queueHtmlSrc) &&
    !/<th scope="col">枠（JST）<\/th>/.test(queueHtmlSrc) &&
    /id="archive-copy-slots">[^<]*ID[^<]*<\/button>/.test(queueHtmlSrc)
);
check(
  'アーカイブは台本の一覧（scripts）を描き、枠の一覧（slots）は見ない',
  /archive\.scripts/.test(queueJsSrc) &&
    !/archive\.slots/.test(queueJsSrc) &&
    /list\.scripts \|\| \[\]/.test(read('scripts/check_admin_api.mjs'))
);

// 生成失敗の理由（error_code / error_detail）を画面に出す。失敗時は R2 のログが
// 残らないので、これが無いと管理画面では「生成失敗」としか分からない。
// ただし生成失敗だけの枠は再生されずスキップされるのでキューには出さない（2026-12-17。
// 失敗の理由は「生成失敗の履歴」に出す）。台本がある失敗枠（TTS で落ちた等、
// キューから操作できる枠）だけ残す。
const failQueue = A.queueRows({
  nowMs: qBase,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: false,
      logStatus: 'failed',
      errorCode: 'quality_blocked',
      errorDetail:
        't=814 から 40 行、隣の行と話題がつながっていない（1〜2 行おきに別の話題へ飛んでいる）' +
        '／同じ話者が 92 行続けている（会話が独白になっている）' +
        '／同じ一文を 12 回繰り返している（締めの挨拶で尺を増やしている）',
      isSponsor: false,
      hasGenerated: true,
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: false,
      logStatus: 'failed',
      errorCode: 'gemini_quota_day',
      errorDetail: null,
      isSponsor: false,
      hasGenerated: true,
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: false,
      logStatus: 'failed',
      isSponsor: false,
      hasGenerated: true,
      plan: null,
    },
    {
      // 失敗だけ（台本・予約・音声なし）→ スキップされるのでキューに出さない
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * 60 * 1000,
      label: '12月8日 10:30',
      ready: false,
      logStatus: 'failed',
      errorCode: 'quality_blocked',
      errorDetail: '別れの挨拶「お気をつけて」を 1 回使っている（締めの挨拶で尺を増やしている）',
      isSponsor: false,
      hasGenerated: false,
      plan: null,
    },
    {
      slot: '2026-12-08T11:00',
      startMs: qBase + 120 * 60 * 1000,
      label: '12月8日 11:00',
      ready: true,
      logStatus: 'done',
      errorCode: null,
      errorDetail: null,
      isSponsor: false,
      plan: null,
    },
  ],
  plans: [],
});
check(
  '生成失敗だけの枠はキューに出さない（スキップされるので読む意味が無い）',
  failQueue.length === 4 && !failQueue.some((row) => row.slot === '2026-12-08T10:30'),
  failQueue.map((row) => row.slot).join(',')
);
check(
  '生成失敗の理由（error_detail）を出す',
  failQueue[0].failure.includes('隣の行と話題がつながっていない'),
  failQueue[0].failure
);
check(
  '長い理由は 1 行に切る（全文は title で読む）',
  failQueue[0].failure.length <= 91 && failQueue[0].failure.endsWith('…'),
  failQueue[0].failure
);
eq('理由が無ければ code を出す', failQueue[1].failure, 'gemini_quota_day');
eq('理由も code も無ければ「不明」と出す', failQueue[2].failure, '理由は不明（旧版の失敗）');
eq('成功した枠には失敗の理由を出さない', failQueue[3].failure, '');

// サーバーが `data.queue` で返す古い形（生成失敗だけの枠が混ざる）でも画面側で落とす。
// 台本がある失敗枠は操作できるので残す（2026-12-17）。
const legacyFailQueue = A.queueRows({
  nowMs: qBase,
  slots: [],
  queue: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: false,
      logStatus: 'failed',
      errorCode: 'quality_blocked',
      errorDetail: '別れの挨拶「お気をつけて」を 1 回使っている',
      isSponsor: false,
      hasGenerated: false,
      plan: null,
      scheduled: false,
      beyondHorizon: false,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: false,
      logStatus: 'failed',
      errorCode: 'tts_failed',
      errorDetail: '音声の合成に失敗しました',
      isSponsor: false,
      hasGenerated: true,
      plan: null,
      scheduled: false,
      beyondHorizon: false,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      isSponsor: false,
      hasGenerated: true,
      plan: null,
      scheduled: true,
      beyondHorizon: false,
      airStartMs: qBase,
      airEndMs: qBase + 20 * MIN,
    },
  ],
  plans: [],
});
eq(
  'サーバーの queue に失敗だけの枠が残っていても画面で落とす（台本がある失敗枠は残す）',
  legacyFailQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:30,2026-12-08T10:00'
);
check(
  '画面は失敗の理由を描く（fail-detail）',
  /fail-detail/.test(read('tools/admin/admin.js')) &&
    /item\.failure/.test(read('tools/admin/admin.js')) &&
    /\.fail-detail/.test(read('tools/admin/admin.html'))
);

// 生成失敗の履歴（generation_failures）。broadcast_logs は 1 枠 1 行で、
// 同じ枠を作り直して done になると error_code / error_detail は消える。
// 失敗の理由はあとから見返せるように履歴の表へ出す。
const failureRows = A.failureHistoryRows({
  failures: [
    {
      slot: '2026-12-10T12:00',
      label: '2026年12月10日 12時00分',
      errorCode: 'quality_blocked',
      errorDetail: '別れの挨拶が合計 6 回\n（一番多い「お気をつけて」が 4 回）',
      attempts: 2,
      createdAtLabel: '12/10 11:55',
    },
    {
      slot: '2026-12-10T12:30',
      label: '2026年12月10日 12時30分',
      errorCode: 'gemini_quota_day',
      errorDetail: null,
      attempts: null,
      createdAtLabel: null,
    },
    {
      slot: '2026-12-10T13:00',
      label: '',
      errorCode: null,
      errorDetail: null,
      attempts: null,
      createdAtLabel: null,
    },
  ],
});
eq('履歴の行数をそのまま返す', failureRows.length, 3);
eq('履歴の理由は改行を 1 行に潰す', failureRows[0].detail, '別れの挨拶が合計 6 回 （一番多い「お気をつけて」が 4 回）');
eq('履歴の記録時刻を出す', failureRows[0].at, '12/10 11:55');
eq('履歴の枠ラベルを出す', failureRows[0].label, '2026年12月10日 12時00分');
eq('履歴の理由が無ければ code を出し「（詳細なし）」と添える', failureRows[1].detail, '（詳細なし）');
eq('履歴の記録時刻が無ければ「—」', failureRows[1].at, '—');
eq('履歴の code が無ければ「—」', failureRows[2].code, '—');
eq('履歴の理由も code も無ければ「理由は不明（詳細なし）」', failureRows[2].detail, '理由は不明（詳細なし）');
eq('履歴のラベルが無ければ枠で代用する', failureRows[2].label, '2026-12-10T13:00');
eq('履歴が無い data でも空配列', A.failureHistoryRows(null).length, 0);
eq('failures が無い data でも空配列', A.failureHistoryRows({}).length, 0);
check(
  '画面は生成失敗の履歴を描く（queue-failures-block）',
  /queueFailuresBlock/.test(read('tools/admin/admin.js')) &&
    /renderFailures/.test(read('tools/admin/admin.js')) &&
    /queue-failures-block/.test(read('tools/admin/admin.html')) &&
    /queue-failure-rows/.test(read('tools/admin/admin.html'))
);

// 枠の長さ（slotMinutes）は画面の計算に使わない。再生予定・進行度はサーバーの
// プレイヘッドが返す airStartMs / airEndMs / airing をそのまま出す（枠の長さの案内も不要）。
check(
  '画面は slotMinutes で計算しない（枠の長さの案内も消した）',
  !/slotMinutes/.test(read('tools/admin/admin.js')) &&
    !/queue-slot-warn/.test(read('tools/admin/admin.html'))
);
// サーバーが 60 分枠を返しても、画面はサーバーの時刻をそのまま出すだけ
const staleQueue = A.queueRows({
  nowMs: qBase + 20 * MIN, // 09:20
  slotMinutes: 60,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 15 * 60,
      plan: null,
      airing: true,
      airStartMs: qBase,
      airEndMs: qBase + 15 * MIN,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * MIN,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      plan: { kind: 'rest', message: '静かな時間' },
      airing: false,
      airStartMs: qBase + 15 * MIN,
      airEndMs: qBase + 75 * MIN,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * MIN,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 15 * 60,
      plan: null,
      airing: false,
      airStartMs: qBase + 75 * MIN,
      airEndMs: qBase + 90 * MIN,
    },
  ],
  plans: [],
});
eq('休止の枠はサーバーの時刻どおり（09:15 〜 10:15）', `${staleQueue[1].airStartLabel} 〜 ${staleQueue[1].airEndLabel}`, '09:15 〜 10:15');
eq('60 分枠のサーバーでも次はサーバーの時刻（10:15）', staleQueue[2].airStartLabel, '10:15');

/* --- 4. エラー表示 --- */
check('401 はトークンの案内', A.errorText('', 401).includes('INTERNAL_TOKEN'));
check('429 は待つ案内', A.errorText('', 429).includes('多すぎます'));
check('未知のコードはコード付きで出す', A.errorText('weird_code', 500).includes('weird_code'));
check('HTTP 0 は通信の案内', A.errorText('network', 0).includes('つながりませんでした'));


/* --- 5. API（functions/internal/admin.ts） --- */
const apiSource = read('functions/internal/admin.ts');
check('onRequest を公開している', /export const onRequest: PagesFunction<Env>/.test(apiSource));
check(
  'Bearer 認証を通す',
  /isAuthorized\(request, env\)/.test(apiSource) && /unauthorizedResponse\(\)/.test(apiSource)
);
check('GET / POST 以外は 405', /methodNotAllowed\('GET, POST'\)/.test(apiSource));
check(
  '応答は no-store（状態をブラウザに残さない）',
  (apiSource.match(/'cache-control': NO_STORE/g) || []).length >= 3
);
const insertTables = [...apiSource.matchAll(/(?:INSERT INTO|UPDATE)\s+([a-z_]+)/g)].map(
  (matched) => matched[1]
);
check(
  '書き込む（INSERT / UPDATE）のは system_configs と slot_plans だけ',
  insertTables.length > 0 &&
    insertTables.every((table) => table === 'system_configs' || table === 'slot_plans'),
  insertTables.join(', ')
);
// 「消去」は台本・音声・配信ログの行を消す（本文の書き換えはしない）。
// system_configs の DELETE は「値を消して既定へ戻す」ためのもの（停止の解除など）
const deletedTables = [...apiSource.matchAll(/DELETE FROM\s+([a-z_]+)/g)].map(
  (matched) => matched[1]
);
check(
  '消すのは設定・台本・音声・配信ログの行だけ（DELETE）',
  deletedTables.length > 0 &&
    deletedTables.every((table) =>
      ['system_configs', 'slot_scripts', 'slot_audio', 'broadcast_logs'].includes(table)
    ),
  deletedTables.join(', ')
);
check('秘匿プロンプト（base_prompt 等）を読み書きしない', !/['"]base_prompt['"]|['"]prompt_/.test(apiSource));
check(
  '3 つの操作（停止／枠プラン／取消）を持つ',
  /'maintenance'/.test(apiSource) && /'cancel-plan'/.test(apiSource)
);
check(
  '台本の消去（action=discard-script）を持つ',
  /'discard-script'/.test(apiSource) && /async function discardScript/.test(apiSource)
);
check(
  '台本の予約（kind=script）を受け付ける',
  /const PLAN_KINDS = \['theme', 'script', 'rest'\]/.test(apiSource) &&
    /script_text = excluded\.script_text/.test(apiSource)
);
check('台本の長さを制限する', /const MAX_SCRIPT_TEXT_LEN = 2000;/.test(apiSource));
// 生成失敗の理由（error_code / error_detail）を枠の一覧に載せる。error_detail は
// 2026-12-14 に足した列なので、古い DB でも 500 にならないよう読み直しを持つ。
check(
  '失敗の理由（error_code / error_detail）を読んで返す',
  /SELECT slot, status, is_sponsor, r2_mp3_key, error_code, error_detail/.test(apiSource) &&
    /errorCode: logStatus === 'failed'/.test(apiSource) &&
    /errorDetail: logStatus === 'failed'/.test(apiSource)
);
check(
  'error_detail 列が無い古い DB でも読める（従来の列で読み直す）',
  /async function readLogRows/.test(apiSource) &&
    /SELECT slot, status, is_sponsor, r2_mp3_key, duration_sec FROM broadcast_logs/.test(apiSource)
);
const playheadStoreSource = read('functions/_lib/playhead-store.ts');
const currentApiSource = read('functions/api/current.ts');
check(
  '再生を始めた時刻を broadcast_logs.air_started_at に残す（最初の 1 回だけ・best effort）',
  /export async function recordAirStarted/.test(playheadStoreSource) &&
    /UPDATE broadcast_logs SET air_started_at = \? WHERE slot = \? AND air_started_at IS NULL/.test(
      playheadStoreSource
    ) &&
    /new Date\(state\.startedAtMs\)\.toISOString\(\)/.test(playheadStoreSource) &&
    /recordAirStarted\(env, state\)/.test(playheadStoreSource) &&
    /recordAirStarted\(env, airStartState\)/.test(currentApiSource)
);
check(
  'アーカイブは実配信開始を返し、無い古い回は読み込み時刻で暫定にする（air_started_at 列が無い DB でも読める）',
  /async function readArchiveLogRows/.test(apiSource) &&
    /SELECT slot, status, is_sponsor, duration_sec, air_started_at FROM broadcast_logs/.test(
      apiSource
    ) &&
    /airStartedAtMs/.test(apiSource) &&
    /airStartedAtRecorded/.test(apiSource) &&
    /airRecordedMs > 0 \? airRecordedMs : nowMs/.test(apiSource) &&
    /SELECT slot, status, is_sponsor, duration_sec FROM broadcast_logs/.test(apiSource)
);
check(
  'schema に air_started_at 列がある',
  /air_started_at\s+TEXT/.test(read('schema.sql'))
);
check(
  '消去は始まった枠・案件枠を受け付けない',
  /'slot_started'/.test(apiSource) && /'sponsor_slot'/.test(apiSource)
);
check(
  '消去は台本・音声・配信ログの行と R2 のファイルを消す',
  /DELETE FROM slot_scripts/.test(apiSource) &&
    /DELETE FROM slot_audio/.test(apiSource) &&
    /DELETE FROM broadcast_logs/.test(apiSource) &&
    /env\.BUCKET\.delete\(key\)/.test(apiSource) &&
    /r2_mp3_key/.test(apiSource) &&
    /r2_meta_key/.test(apiSource)
);
check(
  'キューは台本の有無（hasGenerated）を返す',
  /hasGenerated: generatedSlots\.has\(slot\)/.test(apiSource)
);
check(
  '再生尺（durationSec）と予約の設定時刻（startMs）を返す（完全キュー型）',
  /SELECT slot, duration_sec FROM slot_scripts/.test(apiSource) &&
    /durationSec: numberOrNull\(log\?\.duration_sec\) \?\? scriptDurationBySlot\.get\(slot\) \?\? null/.test(
      apiSource
    ) &&
    /startMs: slotStartMs\(row\.target_slot\)/.test(apiSource)
);
check(
  '自動生成の停止（action=generation）は配信を止めない別操作',
  /'generation'/.test(apiSource) && /generation_paused/.test(apiSource)
);
check(
  'テストモード（action=test-mode）は test_mode を書き、公開の停止とは別操作（停止中から始めると停止を解除する）',
  /'test-mode'/.test(apiSource) &&
    /function normalizeTestMode/.test(apiSource) &&
    /test_mode/.test(apiSource) &&
    /readTestMode\(env\)/.test(apiSource) &&
    /testMode: \{/.test(apiSource) &&
    /\['maintenance_mode', null\]/.test(apiSource) &&
    /\['maintenance_until', null\]/.test(apiSource) &&
    /releasedStop/.test(apiSource)
);
check(
  'テストモードの公開 API（/api/current）は入店不可を返しつつ配信は進める（停止が優先）',
  (() => {
    const currentSource = read('functions/api/current.ts');
    const maintenanceAt = currentSource.indexOf('if (snapshot.maintenance)');
    const testModeAt = currentSource.indexOf('if (snapshot.testMode)');
    const clearAt = currentSource.indexOf('clearPlayheadForMaintenance(env)');
    return (
      /TEST_MODE_KEYS/.test(currentSource) &&
      /if \(snapshot\.testMode\)/.test(currentSource) &&
      maintenanceAt >= 0 &&
      testModeAt > maintenanceAt &&
      clearAt > maintenanceAt &&
      clearAt < testModeAt &&
      !/if \(snapshot\.testMode\)[\s\S]{0,400}clearPlayhead/.test(currentSource) &&
      /testMode: testModeState\.active/.test(currentSource) &&
      /testMessage: normalizeMessage/.test(currentSource)
    );
  })()
);
check('予約は 31 日先まで', /const MAX_PLAN_DAYS = 31;/.test(apiSource));
check('解除予定も 31 日先まで', /const MAX_UNTIL_DAYS = 31;/.test(apiSource));
check('枠の形式を検証する', /isValidSlot\(slot\)/.test(apiSource));
check('終わった枠への予約を弾く', /'slot_in_past'/.test(apiSource));
check(
  '案件枠・生成済みの枠は注意を返す',
  /isSponsor[\s\S]{0,200}案件枠/.test(apiSource) && /ready[\s\S]{0,200}反映されません/.test(apiSource)
);

/* --- 6. レート制限（コンソールは別枠） --- */
const ratelimit = read('functions/_lib/ratelimit.ts');
check(
  'コンソールは 60 回/分の別枠',
  /scope: 'admin'/.test(ratelimit) && /limit: 60, windowMs: 60_000/.test(ratelimit)
);
check(
  'コンソールの枠を /internal/ より先に見る',
  ratelimit.indexOf("scope: 'admin'") > 0 &&
    ratelimit.indexOf("scope: 'admin'") < ratelimit.indexOf("scope: 'internal'")
);

/* --- 7. 画面（tools/admin）と JS の結線 --- */
const html = read('tools/admin/admin.html');
const adminJs = read('tools/admin/admin.js');
const debugOptions = read('public/js/debug-options.js');

const ids = [...adminJs.matchAll(/byId\('([A-Za-z0-9_-]+)'\)/g)].map((matched) => matched[1]);
const missingIds = ids.filter((id) => !html.includes(`id="${id}"`));
check(`admin.html が JS の id をすべて持つ（${ids.length} 個）`, missingIds.length === 0, missingIds.join(', '));
check(
  '停止の 3 操作（中断・再開予定の更新・解除）がボタンにある',
  ['on', 'schedule', 'off'].every((mode) => new RegExp(`data-maintenance-mode="${mode}"`).test(html))
);
check(
  '停止の 3 ボタンは状態で押せるものだけ（稼働中は「中断する」だけ・停止中は「再開予定だけ更新」と「解除する」）',
  /function syncMaintenanceButtons\(\)/.test(adminJs) &&
    /data\.maintenance && data\.maintenance\.active === true/.test(adminJs) &&
    /mode === 'on' \? !active : active/.test(adminJs)
);
check(
  '停止カードにもいまの状態を出し、未接続・読み込み前は 3 ボタンを押せない',
  /id="maintenance-view">—<\/p>/.test(html) &&
    ['on', 'schedule', 'off'].every((mode) =>
      new RegExp(`data-maintenance-mode="${mode}"[^>]*\\bdisabled\\b`).test(html)
    ) &&
    /if \(ui\.maintenanceCardView\) ui\.maintenanceCardView\.textContent = maintenanceText/.test(adminJs) &&
    /if \(ui\.maintenanceCardView\) ui\.maintenanceCardView\.textContent = '—'/.test(adminJs)
);
check(
  '自動生成の停止／再開のボタンがある（配信は止めない）',
  /id="generation-pause"/.test(html) && /id="generation-resume"/.test(html)
);
check(
  'テストモードのボタン・状態表示がある（未接続・読み込み前は両方押せない・停止中からでも開始できる）',
  /id="test-mode-view">—<\/p>/.test(html) &&
    /id="admin-test-mode-view">—<\/dd>/.test(html) &&
    /id="test-mode-on"[^>]*\bdisabled\b/.test(html) &&
    /id="test-mode-off"[^>]*\bdisabled\b/.test(html) &&
    /function syncTestModeButtons\(\)/.test(adminJs) &&
    /data\.testMode && data\.testMode\.active === true/.test(adminJs) &&
    /const usable = !!data && !active;/.test(adminJs) &&
    /停止を解除してテストモードに切り替えます/.test(adminJs) &&
    /action: 'test-mode'/.test(adminJs)
);
check(
  '予約フォームに「一字一句の台本」がある（本文は 2000 文字まで）',
  /name="plan-kind" value="script"/.test(html) && /id="plan-script-text"[^>]*maxlength="2000"/.test(html)
);
check(
  'デバッグの尺は 1〜180 分（既定 15 分）・目標時間も 0〜180 分・seek は 10800 秒まで',
  // 生成する台本の尺（`debug-scenario-minutes`）と、プレイヤーが着席から数える
  // 目標時間（`debug-duration`）は別物。配信は 30 分の枠で区切らないので、
  // どちらも上限 3 時間（180 分）。`seek` も 10800 秒まで。生成の尺の既定は試聴用の
  // 15 分（`scripts/debug_track.py` の `DEFAULT_MINUTES`）。
  /id="debug-scenario-minutes"[^>]*min="1"[^>]*max="180"[^>]*value="15"/.test(html) &&
    /id="debug-duration"[^>]*min="0"[^>]*max="180"/.test(html) &&
    /id="debug-seek"[^>]*min="0"[^>]*max="10800"/.test(html) &&
    /debugNumber\(minutes, 15, 1, 180\)/.test(adminJs) &&
    /Math\.min\(10800, Math\.max\(1, Math\.round\(minutes \* 60\)\)\)/.test(debugOptions)
);
check(
  '配信キューに操作の列と台本の表示枠がある',
  /<th scope="col">操作<\/th>/.test(html) &&
    /id="queue-script-block"/.test(html) &&
    /id="queue-script-copy"/.test(html) &&
    /id="queue-script-save"/.test(html)
);
check(
  '配信キューの「作成」はローカル中継の /local/generate を叩く（admin.bat のときだけ）',
  /canCreateSlot\(item\)/.test(adminJs) &&
    adminJs.includes("'/local/generate'") &&
    /githubDispatchConfigured/.test(adminJs) &&
    /POST \/local\/generate/.test(adminJs)
);
check(
  '「作成」の案内に GITHUB_DISPATCH_TOKEN を書く（未設定でも画面は開く）',
  /GITHUB_DISPATCH_TOKEN/.test(html) && /GITHUB_DISPATCH_TOKEN/.test(adminJs)
);
check(
  '古いローカル中継（/local/generate が無い）は起動し直しを案内する',
  /RELAY_STALE_TEXT/.test(adminJs) &&
    /admin\.bat を Ctrl\+C で止めて/.test(adminJs) &&
    /error\.status === 404 \|\| error\.status === 405/.test(adminJs)
);
check(
  'JS を相対パスで読み込む（ローカル配信が /js/* を差し替える）',
  /src="\.\/js\/notice-time\.js(\?v=[0-9a-f]+)?"/.test(html) &&
    /src="\.\/js\/admin\.js(\?v=[0-9a-f]+)?"/.test(html)
);
check(
  'notice-time.js を admin.js より先に読む（時刻表記を共有）',
  html.indexOf('js/notice-time.js') < html.indexOf('js/admin.js')
);
check('外部 CDN を読まない', !/<script src="https?:/.test(html));
check('検索結果に出さない（meta robots）', /<meta name="robots" content="noindex, nofollow">/.test(html));
check('トークンを URL に載せない', !/[?&](token|key)=/.test(html) && !/[?&](token|key)=/.test(adminJs));
check(
  'トークンは sessionStorage だけ（localStorage に残さない）',
  /sessionStorage/.test(adminJs) && !/localStorage/.test(adminJs)
);
check(
  'JST 変換に端末のローカル時刻を使わない',
  !/\.getHours\(|\.getDate\(|\.getMonth\(|\.getFullYear\(/.test(adminJs)
);
check('ローカル配信なので ?v=（内容ハッシュ）を要求しない', !/\?v=[0-9a-f]{8}/.test(html));

/* --- 7b. 公開サイト（public/）には置かない＝本番の /admin は 404 --- */
check('public/admin.html を置かない', !exists('public/admin.html'));
check('public/js/admin.js を置かない', !exists('public/js/admin.js'));
check(
  'tools/admin に画面と JS がある',
  exists('tools/admin/admin.html') && exists('tools/admin/admin.js')
);

/* --- 7c. ローカル中継モード（admin.bat）の配線 --- */
check(
  'ADMIN_LOCAL_PROXY を見て中継モードを判定する',
  /global\.ADMIN_LOCAL_PROXY === true/.test(adminJs)
);
check(
  '空トークンで繋がるのはローカル中継のときだけ',
  A.canConnect('', false) === false && A.canConnect('', true) === true && A.canConnect('x', false) === true
);
check(
  'トークンが無ければ Authorization を付けない（空の Bearer を送らない）',
  JSON.stringify(A.authHeaders('')) === '{}' && A.authHeaders(' t ').authorization === 'Bearer t'
);
check(
  '接続中の表示にトークンの置き場所を出す',
  A.connectionNote('', true).includes('.dev.vars') && A.connectionNote('t', false).includes('このタブ')
);

/* --- 7c-2. トークンは「伏字」で見せる（.env から読んだ値は画面に出さない） --- */
const tokenInput = (/<input[^>]*id="admin-token"[^>]*>/.exec(html) || [''])[0];
check('トークン欄を伏字にする（type="password"）', /type="password"/.test(tokenInput), tokenInput);
check(
  'ブラウザの「表示」ボタン・パスワード保存を誘わない',
  /autocomplete="off"/.test(tokenInput) && !/current-password/.test(html) && /::-ms-reveal/.test(html),
  tokenInput
);
check('伏字の案内（読み込み元）を画面に出す', /id="admin-token-status"/.test(html) && /••••/.test(html));
check(
  '保存したトークンを入力欄の value に書き戻さない',
  !/ui\.token\.value = state\.token/.test(adminJs) && /ui\.token\.placeholder = state\.token/.test(adminJs)
);
check('中継のときは /local/status で読み込み元を聞く', adminJs.includes("'/local/status'"));
check(
  '設定状況の 1 行は伏字＋読み込み元で出す（値は出さない）',
  (() => {
    const label = A.tokenStatusLabel({ tokenConfigured: true, tokenSource: '.env' }, '');
    return label.includes(A.TOKEN_MASK) && label.includes('.env') && !label.includes('Bearer');
  })()
);
check(
  '未設定のときは入れ方を案内する',
  A.tokenStatusLabel({ tokenConfigured: false }).includes('未設定') &&
    A.tokenStatusLabel(null).includes('.env')
);
check(
  '素の HTML では保存済みかどうかだけ出す（値は出さない）',
  (() => {
    const label = A.tokenStatusLabel(null, 'pasted-token');
    return label.includes(A.TOKEN_MASK) && !label.includes('pasted-token');
  })()
);
check(
  '中継だが状況不明のときは「サーバー側で付く」と出し、未設定と誤解させない',
  (() => {
    const label = A.tokenStatusLabel(null, '', true);
    return label.includes(A.TOKEN_MASK) && !label.includes('未設定');
  })()
);
check(
  'api() は authHeaders を通す（Bearer を直書きしない）',
  /const headers = authHeaders\(state\.token\)/.test(adminJs) &&
    !/authorization: `Bearer \$\{state\.token\}`/.test(adminJs)
);
check(
  '接続可否は canConnect で判定する（state.token を直接見ない）',
  !/if \(!state\.token\)/.test(adminJs) &&
    (adminJs.match(/canConnect\(state\.token, LOCAL_PROXY\)/g) || []).length >= 3
);

/* --- 7d. 生成の宛先（Gemini / ローカルの Ollama）を画面から切り替える --- */
check(
  '画面に「生成の宛先」の切り替えがある',
  /id="llm-backend"/.test(html) && /id="llm-model"/.test(html) && /id="llm-save"/.test(html)
);
check(
  '宛先は Gemini と Ollama の 2 択（Ollama はキー不要と書く）',
  /<option value="gemini"[^>]*>/.test(html) && /<option value="ollama"[^>]*>/.test(html)
);
eq('未知の宛先は Gemini（既定）', A.normalizeLlmBackend('openai'), 'gemini');
eq('空・未設定も Gemini', A.normalizeLlmBackend(''), 'gemini');
eq('ollama はそのまま', A.normalizeLlmBackend(' Ollama '), 'ollama');
eq('local / localhost も Ollama（generate.py と同じ）', A.normalizeLlmBackend('localhost'), 'ollama');
eq('見出しは宛先で変わる', A.describeLlmBackend('ollama'), 'Ollama（ローカル）');
eq('見出しは宛先で変わる（gemini）', A.describeLlmBackend('gemini'), 'Gemini');
{
  const ok = A.describeLlmStatus({
    ok: true,
    backend: 'ollama',
    ollamaModel: 'qwen2.5:7b',
    ollama: { reachable: true, models: [{ name: 'qwen2.5:7b' }], modelPresent: true },
  });
  check('宛先とモデルを 1 行で出す', ok.text.includes('Ollama') && ok.text.includes('qwen2.5:7b'), ok.text);
  eq('揃っていれば注意は出さない', ok.kind, 'info');
  const unreachable = A.describeLlmStatus({
    ok: true,
    backend: 'ollama',
    ollamaModel: 'qwen2.5:7b',
    ollama: { reachable: false, models: [], modelPresent: false, detail: 'unreachable' },
  });
  eq('Ollama に届かなければ注意', unreachable.kind, 'warn');
  check('起動の仕方（ollama serve）を案内する', unreachable.text.includes('ollama serve'), unreachable.text);
  const notPulled = A.describeLlmStatus({
    ok: true,
    backend: 'ollama',
    ollamaModel: 'gemma3:12b',
    ollama: { reachable: true, models: [{ name: 'qwen2.5:7b' }], modelPresent: false },
  });
  eq('未取得のモデルは注意', notPulled.kind, 'warn');
  check('pull の仕方を案内する', notPulled.text.includes('ollama pull gemma3:12b'), notPulled.text);
  const locked = A.describeLlmStatus({ ok: true, backend: 'ollama', backendLocked: true, ollamaModel: 'x' });
  check(
    '環境変数が勝っていることを黙って隠さない',
    locked.kind === 'warn' && locked.text.includes('LLM_BACKEND'),
    locked.text
  );
  eq('読めなければエラー', A.describeLlmStatus(null).kind, 'error');
  const gemini = A.describeLlmStatus({ ok: true, backend: 'gemini', geminiModel: 'gemini-3.5-flash-lite' });
  check('Gemini のときはモデル名を出す', gemini.text.includes('gemini-3.5-flash-lite'), gemini.text);
}
{
  const payload = A.buildLlmPayload('Ollama', '  qwen2.5:7b  ');
  eq('送る本文は宛先とモデルだけ', JSON.stringify(payload), JSON.stringify({ backend: 'ollama', model: 'qwen2.5:7b' }));
  eq('空のモデルは空のまま送る（サーバーが既定を決める）', A.buildLlmPayload('gemini', '').model, '');
}
check('切り替えは /local/llm にだけ聞く（/internal へは流さない）', /'\/local\/llm'/.test(adminJs));
check(
  '中継でないときは「admin.bat から」と案内する（黙って失敗しない）',
  /admin\.bat（ローカル中継）から開くと/.test(adminJs)
);

/* --- 8. /admin を「配らない」（_headers に守りの記述を残さない） --- */
// 作業ツリーは CRLF になりうるので、ブロックの区切りは LF に揃えてから見る
const headers = read('public/_headers').replace(/\r\n/g, '\n');
const headerBlocks = headers.split(/\n\n+/);
const blockFor = (target) =>
  headerBlocks.find((block) => block.split('\n').map((line) => line.trim()).includes(target)) || '';
check(
  '_headers に /admin・/admin.html のブロックを置かない（配らないファイルのヘッダは意味がない）',
  !blockFor('/admin') && !blockFor('/admin.html')
);
check(
  'その理由が _headers に書いてある（公開しない・middleware が 404）',
  /運用コンソール（\/admin）は公開しない/.test(headers) && /404/.test(headers)
);

/* --- 8b. 本番の /admin は 404・ローカルは素通し（middleware） --- */
const middleware = read('functions/_middleware.ts').replace(/\r\n/g, '\n');
check(
  '/admin（拡張子あり・なし・末尾スラッシュ）を対象にしている',
  /ADMIN_PATHS = new Set\(\[[^\]]*'\/admin'[^\]]*'\/admin\.html'[^\]]*\]\)/.test(middleware) &&
    /ADMIN_PATHS = new Set\(\[[^\]]*'\/admin\/'/.test(middleware)
);
check(
  '本番・プレビューの /admin は 404（fail-closed）',
  /isAdminPath && !isLoopbackHostname\(url\.hostname\)/.test(middleware) &&
    /errorResponse\(404, 'not_found'/.test(middleware)
);
check(
  'ローカル（localhost / 127.0.0.1 / ::1）は素通しする',
  ['localhost', '127.0.0.1', '::1'].every((host) => middleware.includes(host))
);
check(
  'その 404 にも noindex を付ける',
  /errorResponse\(404, 'not_found', \{ 'x-robots-tag': NOINDEX \}\)/.test(middleware)
);
check(
  'CSP は middleware で持たない（画面はローカル配信側が付ける）',
  !/ADMIN_CSP/.test(middleware) && !/'permissions-policy'/.test(middleware)
);

/* --- 9. 実行経路（npm scripts / CI） --- */
const pkg = JSON.parse(read('package.json'));
eq('npm run admin:local', pkg.scripts['admin:local'], 'node scripts/admin_local.mjs --open');
eq('npm run check:admin', pkg.scripts['check:admin'], 'node scripts/check_admin.mjs');
eq('npm run check:admin:api', pkg.scripts['check:admin:api'], 'node scripts/check_admin_api.mjs');
eq('npm run check:admin:local', pkg.scripts['check:admin:local'], 'node scripts/check_admin_local.mjs');
eq('npm run check:security', pkg.scripts['check:security'], 'node scripts/check_security.mjs');
const ci = read('.github/workflows/ci.yml');
check('CI で構文チェックする（tools/admin/admin.js）', /node --check tools\/admin\/admin\.js/.test(ci));
check('CI でセルフテストを回す', /node scripts\/check_admin\.mjs/.test(ci));
check('CI で API のセルフテストも回す', /node scripts\/check_admin_api\.mjs/.test(ci));
check('CI でローカル配信のセルフテストも回す', /node scripts\/check_admin_local\.mjs/.test(ci));
check('CI でミドルウェアのセルフテストも回す', /node scripts\/check_security\.mjs/.test(ci));

/* --- 10. ローカル配信（admin.bat / scripts/admin_local.mjs） --- */
const local = read('scripts/admin_local.mjs');
const bat = read('admin.bat');
check('127.0.0.1 にだけ bind する', /const BIND_HOST = '127\.0\.0\.1'/.test(local));
check(
  'Host ヘッダを検証する（DNS リバインディング対策）',
  /isLoopbackHostname\(hostnameOf\(req\.headers\.host\)\)/.test(local)
);
check('Origin を検証する（他サイトのページから叩かせない）', /!origins\.has\(origin\)/.test(local));
check(
  'プリフライトは 405・中継先の CORS ヘッダを素通ししない',
  /req\.method === 'OPTIONS'/.test(local) && !/['"]access-control-[a-z-]+['"]/i.test(local)
);
check(
  '中継するのは /internal/* だけ（オープンプロキシにしない）',
  /url\.pathname\.startsWith\('\/internal\/'\)/.test(local)
);
check(
  '画面を配るときも CSP は厳しくする',
  /default-src 'none'/.test(local) && /frame-ancestors 'none'/.test(local)
);
check(
  'tools/admin を配る（public/ を見ない）',
  /path\.join\(root, 'tools', 'admin', 'admin\.html'\)/.test(local) &&
    /path\.join\(root, 'tools', 'admin', 'admin\.js'\)/.test(local)
);
check('admin.bat が scripts\\admin_local.mjs を起動する', /node scripts\\admin_local\.mjs --open/.test(bat));
check(
  'admin.bat は ASCII だけで書く（chcp と日本語行を混ぜると cmd が行を見失う）',
  /^[\x09\x0a\x0d\x20-\x7e]*$/.test(bat),
  '日本語（UTF-8）が混ざっています'
);
check(
  '二重起動はエラーにせず、起動中の URL を開く',
  /error\.code === 'EADDRINUSE'/.test(local) && /既に起動しています/.test(local)
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nadmin checks passed');
