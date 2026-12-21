#!/usr/bin/env node
/* =========================================================
 * シナリオのキー（slot・分単位）の契約のセルフテスト（check_slots.mjs）
 * ---------------------------------------------------------
 * 配信は 30 分の枠で区切らない（完全キュー型）。slot は「予想される
 * 配信開始時刻」を分単位で表す `YYYY-MM-DDTHH:MM`（JST 固定）で、
 * 新しい回の時刻は配信キューの末尾に尺を積み上げた予想時刻から決める
 * （`_lib/queue.ts`）。ここが 30 分の格子へ戻ると、実際の尺とずれた
 * 空枠ができて台本と再生が噛み合わなくなる。片方だけ直して片方を
 * 忘れる事故を、ここで止める。
 *
 *   - slot 形式（分単位）と分への切り下げ・分の足し算
 *   - 30 分の格子（SLOT_MINUTES / :00 / :30 固定）が残っていないこと
 *   - 生成 cron（:10 / :40、2 本目・再試行 :25 / :55）
 *   - 管理画面のキュー（再生予定はサーバーのプレイヘッド。枠の頭から計算しない）
 *   - デバッグの上限（尺 3 時間・seek 10800 秒・台本 1〜180 分）
 *   - 告知（public/js/notice-time.js）が分単位の表記に追従していること
 *   - 生成・レポート側の既定尺（1500 秒 = 25 分）と SLOT_RE
 *
 *   npm run check:slots
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'slots');

// time.ts は純粋関数だけなので、単体で commonjs へ落としてから読み込む
// （check_stock.mjs / check_admin_api.mjs と同じやり方）。
execSync(
  `npx tsc functions/_lib/time.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const {
  isValidSlot,
  jstSlotLabel,
  shiftSlotMinutes,
  slotFromMs,
  slotStartMs,
} = require(path.join(OUT, 'time.js'));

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

/* --- 1. 分単位の slot（30 分の格子に乗せない） --- */
// 15:00 JST = 06:00Z / 15:30 JST = 06:30Z
const at = (hour, minute) => Date.UTC(2026, 11, 11, hour - 9, minute);

check('15:29 は 15:29（切り下げない）', slotFromMs(at(15, 29)), '2026-12-11T15:29');
check('15:29:59 も 15:29（秒を落とす）', slotFromMs(at(15, 29) + 59 * 1000), '2026-12-11T15:29');
check('15:30 は 15:30', slotFromMs(at(15, 30)), '2026-12-11T15:30');
check('15:07 も 15:07（分は 00/30 だけではない）', slotFromMs(at(15, 7)), '2026-12-11T15:07');
check('深夜 00:05 は 00:05', slotFromMs(at(0, 5)), '2026-12-11T00:05');

/* --- 2. 開始時刻・分の足し算 --- */
check('15:07 の開始（epoch ms）', slotStartMs('2026-12-11T15:07'), at(15, 7));
check('分を足す（15:07 + 23 分 = 15:30）', shiftSlotMinutes('2026-12-11T15:07', 23), '2026-12-11T15:30');
check(
  '日をまたぐ（23:59 + 2 分 = 翌日 00:01）',
  shiftSlotMinutes('2026-12-11T23:59', 2),
  '2026-12-12T00:01'
);
check('分を引く（15:07 - 7 分 = 15:00）', shiftSlotMinutes('2026-12-11T15:07', -7), '2026-12-11T15:00');

/* --- 3. 検証（分は 00〜59・秒つきや実在しない日は slot にしない） --- */
check(':00 は slot', isValidSlot('2026-12-11T15:00'), true);
check(':30 は slot', isValidSlot('2026-12-11T15:30'), true);
check(':07 は slot', isValidSlot('2026-12-11T15:07'), true);
check(':59 は slot', isValidSlot('2026-12-11T15:59'), true);
check(':60 は slot でない', isValidSlot('2026-12-11T15:60'), false);
check('秒つきは slot でない', isValidSlot('2026-12-11T15:30:00'), false);
check('存在しない日は slot でない', isValidSlot('2026-02-30T10:00'), false);

/* --- 4. 日本語表記 --- */
check('slot の表記（:30）', jstSlotLabel('2026-12-11T15:30'), '2026年12月11日 15時30分');
check('slot の表記（:07）', jstSlotLabel('2026-12-11T15:07'), '2026年12月11日 15時07分');

/* --- 5. 生成の cron（短いシナリオを短時間に連続生成して在庫を積む） --- */
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/hourly-generate.yml'), 'utf8');
check('生成の保険 cron は 10 分ごと', /-\s*cron:\s*'\*\/10 \* \* \* \*'/.test(workflow), true);

/* --- 6. 管理画面（キュー・デバッグ） --- */
const adminJs = fs.readFileSync(path.join(ROOT, 'tools/admin/admin.js'), 'utf8');
const adminTs = fs.readFileSync(path.join(ROOT, 'functions/internal/admin.ts'), 'utf8');
const adminHtml = fs.readFileSync(path.join(ROOT, 'tools/admin/admin.html'), 'utf8');
// 管理画面の配信キューは、枠の頭ではなくサーバーのプレイヘッドが決めた
// 再生予定（airStartMs / airEndMs / airing）をそのまま出す。
check('キューはサーバーの再生予定（airStartMs）をそのまま使う', /airStartMs/.test(adminJs), true);
check('キューは枠の長さ（SLOT_MS / slotMsOf）から計算し直さない', /SLOT_MS|slotMsOf/.test(adminJs), false);
check('管理画面に slotMinutes が残っていない', /slotMinutes/.test(adminJs), false);
check('サーバー（admin.ts）に slotMinutes を返さない', /slotMinutes/.test(adminTs), false);
check('サーバー（admin.ts）に HORIZON_SLOTS が無い', /HORIZON_SLOTS/.test(adminTs), false);
check('管理画面の slot は分単位（:00 / :30 固定でない）', /\(\[0-5\]\\d\)\$/.test(adminJs), true);
check('予約フォームに :00 / :30 の固定が無い', /\(00\|30\)/.test(adminJs), false);
check('キューの先頭に「いま配信中」のカードがある', /id="queue-now"/.test(adminHtml), true);
check('デバッグの seek は 0〜10800 秒（3 時間）', /id="debug-seek"[^>]*min="0"[^>]*max="10800"/.test(adminHtml), true);
check('デバッグの目標時間は 0〜180 分', /id="debug-duration"[^>]*min="0"[^>]*max="180"/.test(adminHtml), true);
check(
  'デバッグの台本の尺は 1〜180 分（既定 15 分）',
  /id="debug-scenario-minutes" min="1" max="180" step="1" value="15"/.test(adminHtml) &&
    adminJs.includes('debugNumber(minutes, 15, 1, 180)'),
  true
);
check('デバッグの目標時間の上限は 10800 秒', /DEBUG_DEFAULTS\.targetSec, 0, 10800/.test(adminJs), true);
const debugOptions = fs.readFileSync(path.join(ROOT, 'public/js/debug-options.js'), 'utf8');
check('再生側の seek 上限も 10800 秒', debugOptions.includes("'seek', DEFAULTS.seekSec, 0, 10800"), true);
check('再生側の目標時間の上限も 10800 秒', debugOptions.includes('Math.min(10800, Math.max(1, Math.round(minutes * 60)))'), true);

/* --- 7. 告知（notice-time.js は time.ts と同じく分単位） --- */
const noticeSrc = fs.readFileSync(path.join(ROOT, 'public/js/notice-time.js'), 'utf8');
const browser = {};
new Function('window', noticeSrc)(browser);
const notice = browser.cafeNoticeTime || {};
check(
  '告知の :30 の開始',
  notice.slotStartMs && notice.slotStartMs('2026-12-11T15:30'),
  Date.UTC(2026, 11, 11, 6, 30)
);
check(
  '告知の :07 の開始（分単位）',
  notice.slotStartMs && notice.slotStartMs('2026-12-11T15:07'),
  Date.UTC(2026, 11, 11, 6, 7)
);
check(
  '告知の :30 表記',
  notice.jstSlotLabel && notice.jstSlotLabel('2026-12-11T15:30'),
  '2026年12月11日 15時30分'
);
check(
  '告知の :07 表記',
  notice.jstSlotLabel && notice.jstSlotLabel('2026-12-11T15:07'),
  '2026年12月11日 15時07分'
);
check('告知は :00 / :30 固定のパターンに戻っていない', /\(00\|30\)/.test(noticeSrc), false);


/* --- 8. 生成・レポートの既定尺（30 分固定をやめた） --- */
const generate = fs.readFileSync(path.join(ROOT, 'scripts/generate.py'), 'utf8');
const generateSrc = generate;
check('生成の既定尺（1 本の目安）は 1500 秒', /^DEFAULT_SCENARIO_SPAN_SEC = 1500\.0$/m.test(generate), true);
check('生成に SLOT_DURATION_SEC が残っていない', /SLOT_DURATION_SEC/.test(generate), false);
check(
  '生成の slot 形式は分単位（[0-5]\\d）',
  /SLOT_RE = re\.compile\(r"\^\\d\{4\}-\\d\{2\}-\\d\{2\}T\(\?:\[01\]\\d\|2\[0-3\]\):\[0-5\]\\d\$"\)/.test(generate),
  true
);
check('60 分の既定尺は残っていない（config）', generate.includes('config.get("durationSec"), 3600.0'), false);
check('60 分の既定尺は残っていない（meta）', generate.includes('meta.get("durationSec"), 3600.0'), false);

const report = fs.readFileSync(path.join(ROOT, 'scripts/scenario_report.py'), 'utf8');
check('レポートに 30 分の格子（SLOT_MINUTES）が無い', /SLOT_MINUTES/.test(report), false);
check('レポートは実在する回を窓で拾う', /def window_slots/.test(report), true);
check('レポートは audit-manifest から回の一覧を読む', /audit-manifest/.test(report), true);
// 一覧は 30 日 × 最大 500 件。withAudio=0 は R2 を HEAD しない契約（500 件を
// 直列に HEAD すると 30 秒を超え、日次レポートが api_timeout で落ちた）。
const auditManifest = fs.readFileSync(path.join(ROOT, 'functions/internal/audit-manifest.ts'), 'utf8');
check(
  'audit-manifest は withAudio=0 で R2 を HEAD しない',
  auditManifest.includes('const head = withAudio ? await headOf(env, mp3Key) : null;'),
  true
);
check(
  'レポートの一覧取得は 60 秒待つ',
  /"withAudio": "0"\},\s*\n\s*timeout=60\.0/.test(report),
  true
);
check('レポートの既定の末尾は分単位', /def report_end_slot/.test(report), true);

const validateMeta = fs.readFileSync(path.join(ROOT, 'scripts/validate_meta.py'), 'utf8');
check('検証の既定尺は 1500 秒', /^DEFAULT_DURATION_SEC = 1500$/m.test(validateMeta), true);
check('検証の効果音密度の下限も 1500 秒', /duration < 1500/.test(validateMeta), true);
check('検証の効果音密度の判定も 1500 秒から', /duration >= 1500/.test(validateMeta), true);

const pickTopic = fs.readFileSync(path.join(ROOT, 'scripts/pick_topic.py'), 'utf8');
check('本題選びの既定尺も 1500 秒', pickTopic.includes('duration_sec: float = 1500.0'), true);

const debugTrack = fs.readFileSync(path.join(ROOT, 'scripts/debug_track.py'), 'utf8');
check('デバッグの尺の既定は 15 分', /^DEFAULT_MINUTES = 15$/m.test(debugTrack), true);
check('デバッグの尺の上限は 180 分', /^MAX_MINUTES = 180$/m.test(debugTrack), true);

/* --- 9. 台本の密度（generate.density_target と同じ式） --- */
const density = (duration) => {
  const low = Math.max(4, Math.ceil(duration / 5.81));
  const high = Math.max(low + 10, Math.floor(duration / 5.29));
  return [low, high];
};
check('30 分の行数（式の確認）', density(1800), [310, 340]);
check('25 分（既定の目安）の行数', density(1500), [259, 283]);

/* --- 10. 生成契約（metaContract.notes）の間隔がコード側と揃っている --- */
// プロンプトが名指しするのは `generate.py` の PACE_INTERVAL_MIN/MAX_SEC と
// LINE_GAP_TARGET_SEC。`next-slot-config.ts` の注記だけ古い数字のまま残ると、
// モデルは「3〜8 秒」で書いて機械側の検査（5.5〜8.5 秒）と食い違う。
const numConst = (name) => {
  const m = generateSrc.match(new RegExp(`^${name} = ([0-9.]+)`, 'm'));
  if (!m) throw new Error(`${name} が scripts/generate.py に無い`);
  return Number(m[1]);
};
const paceMin = numConst('PACE_INTERVAL_MIN_SEC');
const paceMax = numConst('PACE_INTERVAL_MAX_SEC');
const paceAvg = numConst('LINE_GAP_TARGET_SEC');
const nextSlotTs = fs.readFileSync(path.join(ROOT, 'functions/internal/next-slot-config.ts'), 'utf8');
check('プロンプトの間隔（下限 / 上限 / 平均）', [paceMin, paceMax, paceAvg], [5.5, 8.5, 7.5]);
check(
  'metaContract.notes が同じ間隔を書く',
  nextSlotTs.includes(`${paceMin}〜${paceMax} 秒（平均 ${paceAvg.toFixed(1)} 秒）`),
  true
);
check('metaContract.notes に古い 3〜8 秒が残っていない', nextSlotTs.includes('3〜8 秒（平均 5.5 秒）'), false);
check(
  'metaContract.notes が上限と無言も同じ数字',
  nextSlotTs.includes(`${paceMin}〜10 秒の範囲`) && nextSlotTs.includes('無言は 2〜6 秒'),
  true
);
check('metaContract.notes に古い無言 2〜7 秒が残っていない', nextSlotTs.includes('無言は 2〜7 秒'), false);

if (failed > 0) {
  console.error(`\n${failed} 件が NG です`);
  process.exit(1);
}
console.log('\nslot checks passed');

