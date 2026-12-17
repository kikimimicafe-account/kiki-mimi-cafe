#!/usr/bin/env node
/* =========================================================
 * 運用コンソール（/admin）のセルフテスト
 * ---------------------------------------------------------
 * コンソールは「会話テーマの予約・時間指定・停止（中断）のオン/オフ・
 * 再開予定のセット」をブラウザから行う画面。ここでは次を固定する。
 *
 *   - tools/admin/admin.js の JST 変換が端末 TZ に依存しない（+9h 固定）
 *   - 入力の組み立て（未入力＝既定文 / 休止はお題を持たない など）
 *   - 状態の見出し（停止中／休止中／開店中／準備中）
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

const themeMissing = A.buildPlanPayload({ slot: '2026-12-08T09:00', kind: 'theme', theme: '  ' });
check('テーマ予約はお題が必須', !themeMissing.ok && themeMissing.error === 'theme_required');
const badSlot = A.buildPlanPayload({ slot: '2026-12-08 09:00', kind: 'theme', theme: '雨' });
check('枠の区切りが違えば拒否', !badSlot.ok && badSlot.error === 'invalid_slot');
// 配信は 30 分枠なので :30 の予約も通す（:15 は枠にならない）
const halfSlot = A.buildPlanPayload({ slot: '2026-12-08T09:30', kind: 'theme', theme: '雨の日の珈琲豆' });
check(':30 の枠を予約できる（30 分枠）', halfSlot.ok && halfSlot.payload.slot === '2026-12-08T09:30');
const quarterSlot = A.buildPlanPayload({ slot: '2026-12-08T09:15', kind: 'theme', theme: '雨' });
check(':15 は枠でない（拒否）', !quarterSlot.ok && quarterSlot.error === 'invalid_slot');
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

/* --- 3. 状態の見出し --- */
const slotBase = { slot: '2026-12-08T09:00', startMs: Date.UTC(2026, 11, 8, 0, 0) };
const now = slotBase.startMs + 5 * 60 * 1000;
eq(
  '停止中は「停止中」',
  A.describeStatus({ maintenance: { active: true }, slots: [slotBase] }).label,
  '停止中'
);
eq(
  'この枠が休止なら「休止中」',
  A.describeStatus({ maintenance: { active: false }, slots: [{ ...slotBase, plan: { kind: 'rest' } }] }).label,
  '休止中（この枠）'
);
eq(
  '音声ありは「開店中」',
  A.describeStatus({ maintenance: { active: false }, slots: [{ ...slotBase, ready: true }] }).label,
  '開店中'
);
eq(
  '音声が無ければ「準備中」',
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

/* --- 3b. 配信キュー（いまの枠から時間ごとに消化していく並び） --- */
eq('分の表示', A.durationText(65 * 60 * 1000), '1時間5分');
eq('時間ちょうど', A.durationText(3 * 60 * 60 * 1000), '3時間');
eq('1 分未満は「まもなく」', A.durationText(20 * 1000), 'まもなく');

const qBase = Date.UTC(2026, 11, 8, 0, 0); // 2026-12-08 09:00 JST
const queueData = {
  nowMs: qBase + 15 * 60 * 1000, // 09:15（30 分枠を 50% 消化）
  slotMinutes: 30,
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
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: false,
      logStatus: 'pending',
      durationSec: 30 * 60,
      isSponsor: false,
      hasGenerated: true,
      plan: { kind: 'theme', theme: '雨の日の珈琲豆' },
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: false,
      logStatus: null,
      isSponsor: true,
      plan: null,
    },
    {
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * 60 * 1000,
      label: '12月8日 10:30',
      ready: false,
      logStatus: 'failed',
      isSponsor: false,
      plan: { kind: 'rest', message: 'この時間帯の席は静かです' },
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
eq('キューは 24 枠ぶん＋先の予約', queue.length, 5);
eq('先頭は現在の枠（配信中）', `${queue[0].statusText}/${queue[0].current}`, '配信中/true');
eq('現在の枠は経過 50%', queue[0].progress, 50);
eq('現在の枠の残り時間', queue[0].note, '残り 15分');
eq('次の枠は生成中＋テーマ予約', `${queue[1].statusText}/${queue[1].planText}`, '生成中/雨の日の珈琲豆');
eq('次の枠までのめやす', queue[1].note, 'あと 15分');
eq('案件枠は「案件」', queue[2].statusText, '案件');
eq('休止枠は止めて見せる', `${queue[3].statusText}/${queue[3].tone}`, '休止/stop');
eq(
  '24 時間より先の予約を末尾に足す',
  `${queue[4].slot}/${queue[4].note}`,
  '2026-12-20T09:00/24時間より先'
);
eq(
  '24 時間内の予約は二重に出さない',
  queue.filter((row) => row.slot === '2026-12-08T10:00').length,
  1
);
// 行の操作（台本を読む・編集・取消・消去）を出してよいかの材料
eq(
  '台本がある枠だけ「台本」「消去」を出す',
  queue.map((row) => row.hasGenerated).join(','),
  'true,true,false,false,false'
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
  'done,pending,-,failed,-'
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

// 完全キュー型: 再生予定は枠の頭ではなく、シナリオの尺（durationSec）の積み上げで逆算する
eq('尺の表示（20 分）', A.durationLabel(20 * 60), '20分');
eq('尺の表示（1 分未満は秒）', A.durationLabel(45), '45秒');
eq('尺が無ければ空', A.durationLabel(null), '');
eq('再生尺は durationSec をそのまま使う', A.queueDurationMs({ durationSec: 1200 }), 20 * 60 * 1000);
eq('再生尺は 30 分を超えてもそのまま（上限なし）', A.queueDurationMs({ durationSec: 45 * 60 }), 45 * 60 * 1000);
eq('尺が無ければ null（30 分で補わない）', A.queueDurationMs({}), null);
eq(
  '休止の行は枠の長さぶん時間を使う',
  A.queueRowMs({ plan: { kind: 'rest' } }, 30 * 60 * 1000),
  30 * 60 * 1000
);
eq(
  '休止でない行は尺をそのまま使う',
  A.queueRowMs({ durationSec: 1200 }, 30 * 60 * 1000),
  20 * 60 * 1000
);
eq('JST の時刻表示', A.jstClock(qBase), '09:00');

const fullQueue = A.queueRows({
  nowMs: qBase + 10 * 60 * 1000, // 09:10
  slotMinutes: 30,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 15 * 60,
      plan: null,
    },
  ],
  plans: [],
});
eq('尺が分かる枠はその尺で進行度を出す', fullQueue[0].progress, 50);
eq('現在の枠の残りは尺から出す', fullQueue[0].note, '残り 10分');
eq('現在の枠の尺の表示', fullQueue[0].durationLabel, '20分');
eq('次の枠の再生予定は 09:00 + 20 分 = 09:20', fullQueue[1].predictedLabel, '09:20');
eq('次の枠までのめやすは逆算した時刻から', fullQueue[1].note, 'あと 10分');
eq('その次の枠は 09:20 + 25 分 = 09:45', fullQueue[2].predictedLabel, '09:45');
eq('予約が無ければ繰り上げない', fullQueue.map((row) => row.promoted).join(','), 'false,false,false');

// 尺は 30 分に限定しない（40 分の回は 40 分ぶん、12 分の回は 12 分ぶん積む）
const longQueue = A.queueRows({
  nowMs: qBase,
  slotMinutes: 30,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 40 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 12 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 45 * 60,
      plan: null,
    },
  ],
  plans: [],
});
eq('40 分の回はそのまま 40 分ぶん積む（09:00 + 40 分 = 09:40）', longQueue[1].predictedLabel, '09:40');
eq('12 分の回の次は 09:52', longQueue[2].predictedLabel, '09:52');
eq('尺の表示もそのまま（40分）', longQueue[0].durationLabel, '40分');

// 尺が分からない行は 30 分で補わず、そこから先の再生予定を未定にする
const unknownQueue = A.queueRows({
  nowMs: qBase + 10 * 60 * 1000, // 09:10
  slotMinutes: 30,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done', // 尺だけが無い（古いサーバー・尺未記録）
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
    },
  ],
  plans: [],
});
eq('尺が無い行の開始は前の尺の続き（09:00 + 20 分 = 09:20）', unknownQueue[1].predictedLabel, '09:20');
eq('尺が無い行の尺は —', unknownQueue[1].durationLabel, '');
eq('尺が無い行の先は未定（30 分で補わない）', unknownQueue[2].predictedLabel, '');
eq('未定の行は理由を出す', unknownQueue[2].note, '尺が未定');
eq('尺が無い行の予定時刻は残る（あと 10分）', unknownQueue[1].note, 'あと 10分');

// 尺が無い行が先頭（いまの枠）なら、進行度も残り時間も出さない
const unknownCurrent = A.queueRows({
  nowMs: qBase + 10 * 60 * 1000,
  slotMinutes: 30,
  slots: [
    { slot: '2026-12-08T09:00', startMs: qBase, label: '12月8日 09:00', ready: false, plan: null },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
    },
  ],
  plans: [],
});
eq('尺が未定の現在枠は進行度なし', unknownCurrent[0].progress, null);
eq('尺が未定の現在枠は「尺が未定」', unknownCurrent[0].note, '尺が未定');
eq('先頭の尺が未定なら次も未定', unknownCurrent[1].predictedLabel, '');

// 完全キュー型: 予約は設定時刻が来たら「次に再生」へ繰り上げる（休止は再生しない）
const promotedQueue = A.queueRows({
  nowMs: qBase + 10 * 60 * 1000, // 09:10
  slotMinutes: 30,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 90 * 60, // 長めの回 → 10:30 まで
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 25 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: { kind: 'theme', theme: '雨の日の珈琲豆' },
    },
    {
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * 60 * 1000,
      label: '12月8日 10:30',
      ready: false,
      logStatus: null,
      plan: { kind: 'rest', message: '静かな時間' },
    },
  ],
  plans: [],
});
eq('設定時刻（10:00）が来た予約は次に再生へ繰り上がる', promotedQueue[1].slot, '2026-12-08T10:00');
eq(
  '繰り上げた行に印と理由を付ける',
  `${promotedQueue[1].promoted}/${promotedQueue[1].promotionText}`,
  'true/予約の時刻になったので次に再生'
);
eq(
  '繰り上げた行の予定時刻は前の尺の続き（09:00 + 90 分 = 10:30）',
  promotedQueue[1].predictedLabel,
  '10:30'
);
eq(
  '繰り上げた後の並びは残りの枠の順',
  promotedQueue
    .slice(2)
    .map((row) => row.slot)
    .join(','),
  '2026-12-08T09:30,2026-12-08T10:30'
);
eq('休止は繰り上げない', promotedQueue[3].promoted, false);

// 設定時刻がまだ来ていない予約は、枠の順番のまま
const waitingQueue = A.queueRows({
  nowMs: qBase + 10 * 60 * 1000, // 09:10
  slotMinutes: 30,
  slots: [
    {
      slot: '2026-12-08T09:00',
      startMs: qBase,
      label: '12月8日 09:00',
      ready: true,
      logStatus: 'done',
      durationSec: 10 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 20 * 60,
      plan: { kind: 'script', hasScript: true, scriptText: '台本' },
    },
  ],
  plans: [],
});
eq(
  '設定時刻より前なら繰り上げない',
  waitingQueue.map((row) => row.slot).join(','),
  '2026-12-08T09:00,2026-12-08T09:30,2026-12-08T10:00'
);
eq('予約の行の予定時刻も尺の積み上げ（09:10 + 20 分 = 09:30）', waitingQueue[2].predictedLabel, '09:30');
check(
  '画面は尺・再生予定・繰り上げの理由を描く',
  /item\.durationLabel/.test(read('tools/admin/admin.js')) &&
    /item\.predictedLabel/.test(read('tools/admin/admin.js')) &&
    /item\.promotionText/.test(read('tools/admin/admin.js')) &&
    /<th scope="col">尺<\/th><th scope="col">再生予定<\/th>/.test(read('tools/admin/admin.html'))
);

// 生成失敗の理由（error_code / error_detail）を画面に出す。失敗時は R2 のログが
// 残らないので、これが無いと管理画面では「生成失敗」としか分からない。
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
      plan: null,
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: false,
      logStatus: 'failed',
      isSponsor: false,
      plan: null,
    },
    {
      slot: '2026-12-08T10:30',
      startMs: qBase + 90 * 60 * 1000,
      label: '12月8日 10:30',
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
check(
  '画面は失敗の理由を描く（fail-detail）',
  /fail-detail/.test(read('tools/admin/admin.js')) &&
    /item\.failure/.test(read('tools/admin/admin.js')) &&
    /\.fail-detail/.test(read('tools/admin/admin.html'))
);

// 枠の長さはサーバーの値を使う（古いサーバー＝60 分枠でも残り時間が狂わない）
eq('枠の長さはサーバーの 30 分', A.slotMsOf({ slotMinutes: 30 }), 30 * 60 * 1000);
eq('枠の長さはサーバーの 60 分', A.slotMsOf({ slotMinutes: 60 }), 60 * 60 * 1000);
eq('slotMinutes が無ければ 30 分', A.slotMsOf({}), 30 * 60 * 1000);
eq('30 分枠なら案内は出さない', A.slotWarning({ slotMinutes: 30 }), '');
check(
  'サーバーが 60 分枠のままなら案内を出す（未デプロイ検知）',
  A.slotWarning({ slotMinutes: 60 }).includes('60 分枠のまま')
);
// 休止は再生しない枠の予約なので、時間の積み上げだけは枠の長さ（サーバーの slotMinutes）を使う
const staleQueue = A.queueRows({
  nowMs: qBase + 20 * 60 * 1000, // 09:20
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
    },
    {
      slot: '2026-12-08T09:30',
      startMs: qBase + 30 * 60 * 1000,
      label: '12月8日 09:30',
      ready: false,
      logStatus: null,
      plan: { kind: 'rest', message: '静かな時間' },
    },
    {
      slot: '2026-12-08T10:00',
      startMs: qBase + 60 * 60 * 1000,
      label: '12月8日 10:00',
      ready: true,
      logStatus: 'done',
      durationSec: 15 * 60,
      plan: null,
    },
  ],
  plans: [],
});
eq('60 分枠を返すサーバーでは休止の時間も 60 分（09:15 + 60 分 = 10:15）', staleQueue[2].predictedLabel, '10:15');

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
  '自動生成の停止／再開のボタンがある（配信は止めない）',
  /id="generation-pause"/.test(html) && /id="generation-resume"/.test(html)
);
check(
  '予約フォームに「一字一句の台本」がある（本文は 2000 文字まで）',
  /name="plan-kind" value="script"/.test(html) && /id="plan-script-text"[^>]*maxlength="2000"/.test(html)
);
check(
  'デバッグの尺は 1〜30 分（既定 30 分 = 本番の枠と同じ）・目標時間（再生タイマー）も 0〜30 分',
  // 生成する台本の尺（`debug-scenario-minutes`）と、プレイヤーが着席から数える
  // 目標時間（`debug-duration`）は別物。配信が 30 分枠になったので、どちらも上限
  // 30 分。`seek` も 30 分（1800 秒）まで。生成の尺の既定は**本番の枠と同じ 30 分**
  // （`scripts/debug_track.py` の `DEFAULT_MINUTES` = `SLOT_DURATION_SEC // 60`）。
  /id="debug-scenario-minutes"[^>]*min="1"[^>]*max="30"[^>]*value="30"/.test(html) &&
    /id="debug-duration"[^>]*min="0"[^>]*max="30"/.test(html) &&
    /id="debug-seek"[^>]*min="0"[^>]*max="1800"/.test(html) &&
    /debugNumber\(minutes, 30, 1, 30\)/.test(adminJs) &&
    /Math\.min\(1800, Math\.max\(1, Math\.round\(minutes \* 60\)\)\)/.test(debugOptions)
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
