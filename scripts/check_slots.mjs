#!/usr/bin/env node
/* =========================================================
 * 配信の枠（30 分）の契約のセルフテスト（check_slots.mjs）
 * ---------------------------------------------------------
 * 枠の長さは配信・生成・管理画面・告知のすべての基準になる。ここが 60 分へ
 * 戻ると、台本（310〜340 行）と音声（30 分）はそのままに枠だけが 2 倍になり、
 * 後半が丸ごと無音になる。逆に台本側だけ 60 分の密度へ戻すと、30 分で音声が
 * 溢れて途中で切れる。片方だけ直して片方を忘れる事故を、ここで止める。
 *
 *   - slot 形式（:00 / :30）と 30 分への切り下げ
 *   - 次の枠・前の枠・枠の終わり・枠内の経過秒
 *   - 生成 cron（:10 / :40、2 本目・再試行 :25 / :55）
 *   - 管理画面のキュー（再生予定はサーバーのプレイヘッド。枠の頭から計算しない）
 *   - デバッグの上限（尺 30 分・目標時間 30 分・seek 1800 秒）
 *   - 告知（public/js/notice-time.js）の :30 表記
 *   - 生成・レポート側の既定尺 1800 秒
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
  SLOT_DURATION_MS,
  SLOT_MINUTES,
  elapsedSeconds,
  isValidSlot,
  jstSlotLabel,
  nextSlot,
  previousSlot,
  slotEndMs,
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

/* --- 1. 枠の長さ --- */
// 15:00 JST = 06:00Z / 15:30 JST = 06:30Z
const at = (hour, minute) => Date.UTC(2026, 11, 11, hour - 9, minute);

check('枠は 30 分', SLOT_MINUTES, 30);
check('枠の長さ（ms）', SLOT_DURATION_MS, 30 * 60 * 1000);

/* --- 2. 切り下げ（:29 は :00、:30 は :30） --- */
check('15:29 は 15:00', slotFromMs(at(15, 29)), '2026-12-11T15:00');
check('15:30 は 15:30', slotFromMs(at(15, 30)), '2026-12-11T15:30');
check('15:59 は 15:30', slotFromMs(at(15, 59)), '2026-12-11T15:30');
check('深夜 00:05 は 00:00', slotFromMs(at(0, 5)), '2026-12-11T00:00');

/* --- 3. 開始・終了・次・前 --- */
check('15:30 の開始（epoch ms）', slotStartMs('2026-12-11T15:30'), Date.UTC(2026, 11, 11, 6, 30));
check('15:30 の終了', slotEndMs('2026-12-11T15:30'), Date.UTC(2026, 11, 11, 7, 0));
check('次の枠', nextSlot('2026-12-11T15:30'), '2026-12-11T16:00');
check('日をまたぐ次の枠', nextSlot('2026-12-11T23:30'), '2026-12-12T00:00');
check('前の枠', previousSlot('2026-12-12T00:00'), '2026-12-11T23:30');

/* --- 4. 検証（:15 や秒つきは枠にしない） --- */
check(':00 は枠', isValidSlot('2026-12-11T15:00'), true);
check(':30 は枠', isValidSlot('2026-12-11T15:30'), true);
check(':15 は枠でない', isValidSlot('2026-12-11T15:15'), false);
check('秒つきは枠でない', isValidSlot('2026-12-11T15:30:00'), false);
check('存在しない日は枠でない', isValidSlot('2026-02-30T10:00'), false);

/* --- 5. 枠内の経過秒（0〜1799 に丸める） --- */
check('経過 60 秒', elapsedSeconds('2026-12-11T15:30', at(15, 31)), 60);
check('終わりは 1799 で止める', elapsedSeconds('2026-12-11T15:30', at(16, 30)), 1799);
check('始まる前は 0', elapsedSeconds('2026-12-11T15:30', at(15, 0)), 0);

/* --- 6. 日本語表記 --- */
check('枠の表記（:30）', jstSlotLabel('2026-12-11T15:30'), '2026年12月11日 15時30分');
check('枠の表記（:00）', jstSlotLabel('2026-12-11T15:00'), '2026年12月11日 15時00分');

/* --- 7. 生成の cron（30 分枠あたり 2 回・2 本目は在庫づくりと再試行） --- */
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/hourly-generate.yml'), 'utf8');
check('生成は :10 / :40', /-\s*cron:\s*'10,40 \* \* \* \*'/.test(workflow), true);
check('2 本目（在庫づくり・再試行）は :25 / :55', /-\s*cron:\s*'25,55 \* \* \* \*'/.test(workflow), true);
check('60 分ごとの cron は残っていない', /cron:\s*'(10|25|40|55) \* \* \* \*'/.test(workflow), false);

/* --- 8. 管理画面（キュー・デバッグ） --- */
const adminJs = fs.readFileSync(path.join(ROOT, 'tools/admin/admin.js'), 'utf8');
const adminTs = fs.readFileSync(path.join(ROOT, 'functions/internal/admin.ts'), 'utf8');
const adminHtml = fs.readFileSync(path.join(ROOT, 'tools/admin/admin.html'), 'utf8');
// 管理画面の配信キューは、枠の頭（30 分）ではなくサーバーのプレイヘッドが決めた
// 再生予定（airStartMs / airEndMs / airing）をそのまま出す。枠の長さから足し直さない。
check('キューはサーバーの再生予定（airStartMs）をそのまま使う', /airStartMs/.test(adminJs), true);
check('キューは枠の長さ（SLOT_MS / slotMsOf）から計算し直さない', /SLOT_MS|slotMsOf/.test(adminJs), false);
check('サーバーは枠の長さ（slotMinutes）を返す', /slotMinutes: SLOT_MINUTES/.test(adminTs), true);
check('予約フォームの枠は :00 / :30', /T\(\[01\]\\d\|2\[0-3\]\):\(00\|30\)\$/.test(adminJs), true);
check('キューの先頭に「いま配信中」のカードがある', /id="queue-now"/.test(adminHtml), true);
check('24 時間の枠数は SLOT_MINUTES から', /\(HORIZON_HOURS \* 60\) \/ SLOT_MINUTES/.test(adminTs), true);
check('デバッグの尺は 0〜30 分', /id="debug-duration"[^>]*min="0"[^>]*max="30"/.test(adminHtml), true);
check('デバッグの開始位置は 0〜1800 秒', /id="debug-seek"[^>]*min="0"[^>]*max="1800"/.test(adminHtml), true);

/* --- 9. 告知（notice-time.js は time.ts と同じ形式） --- */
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
  '告知の :30 表記',
  notice.jstSlotLabel && notice.jstSlotLabel('2026-12-11T15:30'),
  '2026年12月11日 15時30分'
);

/* --- 10. 生成・レポートの既定尺 --- */
const generate = fs.readFileSync(path.join(ROOT, 'scripts/generate.py'), 'utf8');
check('生成の既定尺は 1800 秒', /^SLOT_DURATION_SEC = 1800$/m.test(generate), true);
check('生成の slot 形式は :00 / :30', /SLOT_RE = re\.compile\(r"\^\\d\{4\}-\\d\{2\}-\\d\{2\}T\(\?:\[01\]\\d\|2\[0-3\]\):\(\?:00\|30\)\$"\)/.test(generate), true);
check(
  '60 分の既定尺は残っていない（config）',
  generate.includes('config.get("durationSec"), 3600.0'),
  false
);
check(
  '60 分の既定尺は残っていない（meta）',
  generate.includes('meta.get("durationSec"), 3600.0'),
  false
);

const report = fs.readFileSync(path.join(ROOT, 'scripts/scenario_report.py'), 'utf8');
check('レポートの枠は 30 分', /^SLOT_MINUTES = 30$/m.test(report), true);
check('レポートの枠数は時間 × 2', /float\(hours\) \* 60 \/ SLOT_MINUTES/.test(report), true);

const validateMeta = fs.readFileSync(path.join(ROOT, 'scripts/validate_meta.py'), 'utf8');
check('検証の既定尺は 1800 秒', /^DEFAULT_DURATION_SEC = 1800$/m.test(validateMeta), true);

/* --- 11. 台本の密度（30 分 = 310〜340 行。generate.density_target と同じ式） --- */
const density = (duration) => {
  const low = Math.max(4, Math.ceil(duration / 5.81));
  const high = Math.max(low + 10, Math.floor(duration / 5.29));
  return [low, high];
};
check('30 分の行数', density(1800), [310, 340]);

/* --- 12. 生成契約（metaContract.notes）の間隔がコード側と揃っている --- */
// プロンプトが名指しするのは `generate.py` の PACE_INTERVAL_MIN/MAX_SEC と
// LINE_GAP_TARGET_SEC。`next-slot-config.ts` の注記だけ古い数字のまま残ると、
// モデルは「3〜8 秒」で書いて機械側の検査（5.5〜8.5 秒）と食い違う。
const generateSrc = fs.readFileSync(path.join(ROOT, 'scripts/generate.py'), 'utf8');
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

