#!/usr/bin/env node
/* =========================================================
 * 「Cloudflare Cron → GitHub Actions の発火」のセルフテスト
 * ---------------------------------------------------------
 * GitHub の schedule は混雑時に発火そのものが落ちる（本番実測:
 * 2026-12-08〜12-13 で予定 96 回/日に対し 36〜55 回・遅延 0〜14 分・
 * 最長 106 分の空白）。そのため Cloudflare Cron から在庫を見て
 * 「欠けているときだけ」workflow_dispatch を叩く。ここでは
 *
 *   - 判定（decide.ts）が「起こす / 起こさない」を誤らないこと
 *     （秘密が無い・在庫が満ちている・停止中・実行中は起こさない。
 *       在庫の読み取り失敗は沈黙、実行中の確認失敗は起こす）
 *   - 在庫エンドポイント（/internal/stock-status）が読み取り専用で、
 *     Bearer 認証と GET だけを受けること
 *   - Worker が公開ルートを持たない（route を書かない）こと
 *   - GitHub 側の cron（保険）が残っていること
 *   - トークンをログに出さないこと
 *
 *   npm run check:cron
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'cron-decide');

execSync(
  `npx tsc workers/cron-dispatch/decide.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));
const require = createRequire(import.meta.url);
const { evaluateRuns, evaluateStockProbe } = require(path.join(OUT, 'decide.js'));
const nodeDispatch = await import(pathToFileURL(path.join(ROOT, 'scripts/dispatch_generate.mjs')).href);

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

const sourceCheck = (label, ok) => {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}`);
  }
};

/* --- 1. 在庫エンドポイントの応答の判定 --- */
const base = {
  hasSiteUrl: true,
  hasInternalToken: true,
  hasGithubToken: true,
  httpStatus: 200,
  body: JSON.stringify({ ok: true, action: 'dispatch', nextSlotToBuild: '2026-12-13T12:30' }),
};

const probe = (patch) => evaluateStockProbe({ ...base, ...patch });

check('在庫に欠けがある → 実行中の確認へ進む', probe({}), {
  action: 'check_runs',
  reason: 'stock_missing',
  slot: '2026-12-13T12:30',
});
check(
  '在庫が満ちている（action=skip_full）→ 起こさない',
  probe({ body: JSON.stringify({ ok: true, action: 'skip_full', nextSlotToBuild: null }) }),
  { action: 'skip', reason: 'stock_full', slot: null }
);
check(
  '生成の停止中（action=skip_paused）→ 起こさない',
  probe({ body: JSON.stringify({ ok: true, action: 'skip_paused', nextSlotToBuild: '2026-12-13T12:30' }) }),
  { action: 'skip', reason: 'generation_paused', slot: null }
);
// quality_blocked の待ち時間中（窓はそろっているが、次の枠は作り直し待ち）
check(
  '作り直しの待ち時間中（action=skip_blocked）→ 起こさない',
  probe({
    body: JSON.stringify({
      ok: true,
      action: 'skip_blocked',
      missingSlots: [],
      blockedSlots: ['2026-12-13T12:30'],
      nextSlotToBuild: null,
    }),
  }),
  { action: 'skip', reason: 'retry_blocked', slot: null }
);
// 別の 1 本（台本＋音声）を生成中（2026-12-18）。1 本の音声作成中は次のシナリオを作らない。
check(
  '別の 1 本を生成中（action=skip_running）→ 起こさない',
  probe({
    body: JSON.stringify({
      ok: true,
      action: 'skip_running',
      generationInProgress: true,
      activeSlot: '2026-12-13T12:30',
      nextSlotToBuild: '2026-12-13T12:30',
    }),
  }),
  { action: 'skip', reason: 'generation_in_progress', slot: null }
);
// 待ち時間中の枠は窓の数に入れない（2026-12-17）。飛ばした先の枠が欠けていれば起こす。
check(
  '待ち時間中の枠を飛ばした先が欠けている（action=dispatch）→ 起こす',
  probe({
    body: JSON.stringify({
      ok: true,
      action: 'dispatch',
      missingSlots: ['2026-12-13T16:30'],
      blockedSlots: ['2026-12-13T12:30', '2026-12-13T14:00'],
      nextSlotToBuild: '2026-12-13T16:30',
    }),
  }),
  { action: 'check_runs', reason: 'stock_missing', slot: '2026-12-13T16:30' }
);
check('GITHUB_DISPATCH_TOKEN 未設定 → 起こさない', probe({ hasGithubToken: false }), {
  action: 'skip',
  reason: 'missing_github_token',
  slot: null,
});
check('INTERNAL_TOKEN 未設定 → 起こさない', probe({ hasInternalToken: false }), {
  action: 'skip',
  reason: 'missing_internal_token',
  slot: null,
});
check('SITE_BASE_URL 未設定 → 起こさない', probe({ hasSiteUrl: false }), {
  action: 'skip',
  reason: 'missing_site_base_url',
  slot: null,
});
check('認証エラー（401）→ 起こさない', probe({ httpStatus: 401, body: '' }), {
  action: 'skip',
  reason: 'internal_token_rejected',
  slot: null,
});
check('在庫の読み取り失敗（500）→ 起こさない', probe({ httpStatus: 500, body: '' }), {
  action: 'skip',
  reason: 'stock_http_500',
  slot: null,
});
check('在庫の応答が壊れている → 起こさない', probe({ body: '<html>' }), {
  action: 'skip',
  reason: 'stock_invalid_json',
  slot: null,
});
check('ok:false → 起こさない', probe({ body: JSON.stringify({ ok: false }) }), {
  action: 'skip',
  reason: 'stock_not_ok',
  slot: null,
});
check(
  'action=dispatch でも枠が無い → 起こさない（無限に起こさない）',
  probe({ body: JSON.stringify({ ok: true, action: 'dispatch', nextSlotToBuild: null }) }),
  { action: 'skip', reason: 'no_slot_to_build', slot: null }
);
check(
  '知らない action → 起こさない（既定は沈黙）',
  probe({ body: JSON.stringify({ ok: true, action: 'weird', nextSlotToBuild: '2026-12-13T12:30' }) }),
  { action: 'skip', reason: 'no_slot_to_build', slot: null }
);

/* --- 1b. GitHub Actions 側の軽量ディスパッチャ（Node）と同じ判定 --- */
// Worker（TypeScript）と scripts/dispatch_generate.mjs（Node）の判定がずれると、
// Cloudflare では動くのに GitHub 側では動かない（またはその逆）になる。
const parityProbes = [
  ['欠け', base],
  ['満ちている', { ...base, body: JSON.stringify({ ok: true, action: 'skip_full', nextSlotToBuild: null }) }],
  ['停止中', { ...base, body: JSON.stringify({ ok: true, action: 'skip_paused', nextSlotToBuild: '2026-12-13T12:30' }) }],
  [
    '作り直しの待ち時間中',
    { ...base, body: JSON.stringify({ ok: true, action: 'skip_blocked', nextSlotToBuild: null }) },
  ],
  [
    '生成中',
    {
      ...base,
      body: JSON.stringify({ ok: true, action: 'skip_running', nextSlotToBuild: '2026-12-13T12:30' }),
    },
  ],
  ['認証エラー', { ...base, httpStatus: 401, body: '' }],
  ['壊れた JSON', { ...base, body: '<html>' }],
];
for (const [label, input] of parityProbes) {
  check(`Node 版の在庫判定も同じ（${label}）`, nodeDispatch.evaluateStockProbe(input), evaluateStockProbe(input));
}
const parityRuns = [
  ['実行中', 200, JSON.stringify({ workflow_runs: [{ status: 'in_progress' }] })],
  ['完了のみ', 200, JSON.stringify({ workflow_runs: [{ status: 'completed' }] })],
  ['確認失敗', 500, ''],
];
for (const [label, status, body] of parityRuns) {
  check(`Node 版の実行中判定も同じ（${label}）`, nodeDispatch.evaluateRuns(status, body), evaluateRuns(status, body));
}
check(
  'Node 版は自分自身の run を実行中に数えない',
  nodeDispatch.evaluateRuns(
    200,
    JSON.stringify({ workflow_runs: [{ id: 123, status: 'in_progress' }, { id: 122, status: 'completed' }] }),
    '123'
  ),
  { action: 'dispatch', reason: 'idle', slot: null }
);
check(
  'Node 版は他の実行中 run がいれば起こさない',
  nodeDispatch.evaluateRuns(
    200,
    JSON.stringify({ workflow_runs: [{ id: 123, status: 'in_progress' }, { id: 124, status: 'queued' }] }),
    '123'
  ),
  { action: 'skip', reason: 'run_in_progress', slot: null }
);

/* --- 1c. 生成ジョブの連続生成（--loop-check）の判定 --- */
// 在庫が欠けていれば同じ run で次の 1 本へ進む。6 件に達した・停止中・別の
// 生成中・在庫が読めないときは止まる（次の連鎖／5 分見張りが拾う）。
const loopOf = (patch) => nodeDispatch.evaluateLoopDecision(probe(patch));
check('在庫が欠けている（dispatch）→ 生成を続ける', loopOf({}), {
  action: 'continue',
  reason: 'stock_missing',
  slot: '2026-12-13T12:30',
});
check(
  '在庫が満ちた（skip_full）→ 生成を止める',
  loopOf({ body: JSON.stringify({ ok: true, action: 'skip_full', nextSlotToBuild: null }) }),
  { action: 'stop', reason: 'stock_full', slot: null }
);
check(
  '自動生成の停止中（skip_paused）→ 生成を止める',
  loopOf({ body: JSON.stringify({ ok: true, action: 'skip_paused', nextSlotToBuild: '2026-12-13T12:30' }) }),
  { action: 'stop', reason: 'generation_paused', slot: null }
);
check(
  '別の 1 本を生成中（skip_running）→ 生成を止める',
  loopOf({ body: JSON.stringify({ ok: true, action: 'skip_running', nextSlotToBuild: '2026-12-13T12:30' }) }),
  { action: 'stop', reason: 'generation_in_progress', slot: null }
);
check(
  '旧 5 値版の作り直し待ち（skip_blocked）→ 生成を止める',
  loopOf({ body: JSON.stringify({ ok: true, action: 'skip_blocked', nextSlotToBuild: null }) }),
  { action: 'stop', reason: 'retry_blocked', slot: null }
);
check(
  '在庫の読み取り失敗（500）→ 生成を止める',
  loopOf({ httpStatus: 500, body: '' }),
  { action: 'stop', reason: 'stock_http_500', slot: null }
);
check(
  '在庫に欠けはあるが枠が無い → 生成を止める',
  loopOf({ body: JSON.stringify({ ok: true, action: 'dispatch', nextSlotToBuild: null }) }),
  { action: 'stop', reason: 'no_slot_to_build', slot: null }
);
check(
  '待ち時間中の枠を飛ばした先が欠けている → その枠で続ける',
  loopOf({
    body: JSON.stringify({
      ok: true,
      action: 'dispatch',
      blockedSlots: ['2026-12-13T12:30'],
      nextSlotToBuild: '2026-12-13T14:00',
    }),
  }),
  { action: 'continue', reason: 'stock_missing', slot: '2026-12-13T14:00' }
);


/* --- 2. 実行中かどうかの判定 --- */
const runsBody = (list) => JSON.stringify({ total_count: list.length, workflow_runs: list });

check('実行中（in_progress）がいれば起こさない', evaluateRuns(200, runsBody([{ status: 'in_progress' }])), {
  action: 'skip',
  reason: 'run_in_progress',
  slot: null,
});
check('待機中（queued）がいれば起こさない', evaluateRuns(200, runsBody([{ status: 'queued' }])), {
  action: 'skip',
  reason: 'run_in_progress',
  slot: null,
});
check('直近が完了済みだけなら起こす', evaluateRuns(200, runsBody([{ status: 'completed' }])), {
  action: 'dispatch',
  reason: 'idle',
  slot: null,
});
check('run が 1 本も無ければ起こす', evaluateRuns(200, runsBody([])), {
  action: 'dispatch',
  reason: 'idle',
  slot: null,
});
// 実行中の確認に失敗したときは「在庫が欠けている」方を優先して起こす
// （二重生成は GitHub の concurrency が直列化する）。
check('実行中の確認が 500 → 起こす', evaluateRuns(500, ''), {
  action: 'dispatch',
  reason: 'runs_http_500',
  slot: null,
});
check('実行中の応答が壊れている → 起こす', evaluateRuns(200, 'not json'), {
  action: 'dispatch',
  reason: 'runs_invalid_json',
  slot: null,
});


/* --- 3. エンドポイント（読み取り専用・認証・GET だけ） --- */
const endpoint = fs.readFileSync(path.join(ROOT, 'functions/internal/stock-status.ts'), 'utf8');
sourceCheck('在庫エンドポイントは Bearer 認証を要求する', /isAuthorized\(request, env\)/.test(endpoint));
sourceCheck('在庫エンドポイントは GET だけを受ける', /method !== 'GET'/.test(endpoint));
sourceCheck(
  '在庫エンドポイントは D1 へ書かない（読み取り専用）',
  !/\b(INSERT|UPDATE|DELETE)\b/.test(endpoint)
);
sourceCheck('応答は no-store', /NO_STORE/.test(endpoint));
sourceCheck(
  'action の 4 値を返す（skip_blocked で止めない）',
  /'skip_paused'/.test(endpoint) &&
    /'dispatch'/.test(endpoint) &&
    /'skip_full'/.test(endpoint) &&
    /'skip_running'/.test(endpoint) &&
    !/'skip_blocked'/.test(endpoint)
);
sourceCheck(
  '在庫の読み取り失敗は 503（「全部欠け」と誤って答えない）',
  /stock_unavailable/.test(endpoint)
);
sourceCheck(
  '判定は stock-store の loadQueueSnapshot を使う（判定を 2 か所に書かない）',
  /loadQueueSnapshot\(env/.test(endpoint)
);
sourceCheck(
  'キューは行数で数える（30 分の窓を読まない）',
  !/stockWindow\(|stockScanWindow|summarizeStock/.test(endpoint)
);

/* --- 4. Worker（公開ルートを持たない・トークンを出さない） --- */
const worker = fs.readFileSync(path.join(ROOT, 'workers/cron-dispatch/index.ts'), 'utf8');
const workerToml = fs.readFileSync(path.join(ROOT, 'workers/cron-dispatch/wrangler.toml'), 'utf8');
sourceCheck(
  'Worker は workflow_dispatch を叩く',
  /\/actions\/workflows\//.test(worker) && /dispatches/.test(worker)
);
sourceCheck(
  'Worker は実行中の run を確認してから起こす',
  /evaluateRuns/.test(worker) && /runs\?per_page=5/.test(worker)
);
sourceCheck('cron は 5 分間隔（短いシナリオを連続生成して在庫を積む）', /crons = \["\*\/5 \* \* \* \*"\]/.test(workerToml));
sourceCheck(
  '公開ルートを持たない（route / zone_id / account_id を書かない）',
  !/^\s*(route|routes|zone_id|account_id)\s*=/m.test(workerToml)
);
sourceCheck('秘密は wrangler secret（toml に値を書かない）', !/TOKEN\s*=\s*"/i.test(workerToml));
sourceCheck(
  'ログにトークンを出さない',
  !/log\(\s*\{[\s\S]{0,300}(githubToken|internalToken)\s*[,}:]/.test(worker)
);

/* --- 5. GitHub 側の cron（保険）と、軽量ディスパッチャ --- */
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/hourly-generate.yml'), 'utf8');
sourceCheck(
  'GitHub 側の保険 cron は 10 分ごと（短いシナリオの連続生成向け）',
  /cron: '\*\/10 \* \* \* \*'/.test(workflow)
);

const dispatchWorkflow = fs.readFileSync(
  path.join(ROOT, '.github/workflows/generate-dispatch.yml'),
  'utf8'
);
sourceCheck(
  'ディスパッチャは 5 分ごとに在庫を見る',
  /cron:\s*'\*\/5 \* \* \* \*'/.test(dispatchWorkflow)
);
sourceCheck(
  'ディスパッチャは生成完了後にも連鎖する（workflow_run）',
  /workflow_run:/.test(dispatchWorkflow) && /workflows:\s*\['Hourly generate'\]/.test(dispatchWorkflow)
);
sourceCheck(
  'ディスパッチャは Actions を起こせる（actions: write）',
  /permissions:[\s\S]{0,120}actions:\s*write/.test(dispatchWorkflow)
);
sourceCheck(
  'ディスパッチャは VOICEVOX を起動せず Node だけで判定する',
  /node scripts\/dispatch_generate\.mjs/.test(dispatchWorkflow) &&
    !/voicevox/.test(dispatchWorkflow) &&
    !/python scripts\/generate\.py/.test(dispatchWorkflow)
);
sourceCheck(
  'ディスパッチャは失敗直後の連鎖をしない（同じ失敗を繰り返さない）',
  /workflow_run\.conclusion == 'success'/.test(dispatchWorkflow)
);

// 生成ジョブ自身の最後からも次の1本を起こす（schedule / workflow_run が落ちても連鎖する）。
sourceCheck(
  '生成ジョブは Actions を起こせる（actions: write）',
  /permissions:[\s\S]{0,120}actions:\s*write/.test(workflow)
);
sourceCheck(
  '生成ジョブの最後に在庫を見て次の1本を起こすステップがある',
  /在庫が欠けていれば次の生成を起こす/.test(workflow) &&
    /node scripts\/dispatch_generate\.mjs/.test(workflow)
);
sourceCheck(
  '生成ジョブは自分自身を実行中に数えない（IGNORE_RUN_ID）',
  /IGNORE_RUN_ID:\s*\$\{\{\s*github\.run_id\s*\}\}/.test(workflow)
);
const generateSource = fs.readFileSync(path.join(ROOT, 'scripts/generate.py'), 'utf8');
sourceCheck(
  'quality_blocked の失敗直後も次の枠へ連鎖する（他枠は stock の待ち時間が飛ばす）',
  /failure\(\)\s*&&\s*env\.QUALITY_BLOCKED\s*==\s*'1'/.test(workflow)
);
// 通常実行は 1 回の run の中で在庫 12 件まで連続生成する（時間予算・最大本数で打ち切り）。
sourceCheck(
  '生成ジョブは在庫が満ちるまで同じ run で連続生成する（最大 12 本・残り 6 分で連鎖）',
  /node scripts\/dispatch_generate\.mjs --loop-check/.test(workflow) &&
    /while \[ "\$attempt" -lt "\$loop_max" \]/.test(workflow) &&
    /GENERATE_LOOP_MAX:\s*\$\{\{\s*vars\.GENERATE_LOOP_MAX\s*\|\|\s*'12'\s*\}\}/.test(workflow) &&
    /GENERATE_LOOP_BUDGET_SEC:\s*\$\{\{\s*vars\.GENERATE_LOOP_BUDGET_SEC\s*\|\|\s*'1800'\s*\}\}/.test(workflow) &&
    /GENERATE_LOOP_MIN_REMAINING_SEC:\s*\$\{\{\s*vars\.GENERATE_LOOP_MIN_REMAINING_SEC\s*\|\|\s*'360'\s*\}\}/.test(workflow)
);
sourceCheck(
  '連続生成は quality_blocked の枠を飛ばして続ける（他の失敗では止める）',
  /if appended_flag QUALITY_BLOCKED; then[\s\S]{0,200}else[\s\S]{0,80}exit "\$rc"/.test(workflow)
);
sourceCheck(
  '連続生成は在庫が満ちたら止まる（loop-check の 0 以外で break）',
  /node scripts\/dispatch_generate\.mjs --loop-check[\s\S]{0,160}loop_rc=\$\?[\s\S]{0,200}if \[ "\$loop_rc" -ne 0 \][\s\S]{0,200}break/.test(
    workflow
  )
);
sourceCheck(
  '連続生成は生成ごとに GITHUB_ENV の印（QUALITY_BLOCKED / ALERT_SENT）を戻す',
  /restore_env\(\)[\s\S]{0,300}GITHUB_ENV/.test(workflow) && /restore_env$/m.test(workflow)
);
const dispatchSource = fs.readFileSync(path.join(ROOT, 'scripts/dispatch_generate.mjs'), 'utf8');
const loopCheckBody =
  /export async function checkLoopContinuation[\s\S]*?\n\}/.exec(dispatchSource)?.[0] ?? '';
sourceCheck(
  '連続生成の判定は在庫だけを見る（dispatch_generate.mjs --loop-check）',
  /process\.argv\.includes\('--loop-check'\)/.test(dispatchSource) &&
    /export function evaluateLoopDecision/.test(dispatchSource) &&
    /readStock\(site, internalToken\)/.test(loopCheckBody) &&
    !/readRuns|evaluateRuns/.test(loopCheckBody)
);
sourceCheck(
  'QUALITY_BLOCKED は quality_blocked かつ D1 に failed を書けたときだけ立てる',
  /slot_marked_failed[\s\S]{0,900}err\.code == "quality_blocked"[\s\S]{0,200}set_github_env\("QUALITY_BLOCKED", "1"\)/.test(
    generateSource
  )
);

/* --- 6. 生成の直列化（1 本の音声作成中は次のシナリオの台本を作らない） --- */
// 枠を確保した回は broadcast_logs.status='pending' のまま（completed_at=確保時刻）。
// 進行中の 1 本がある間は次の枠を確保しない（next-slot-config が generationInProgress を返す）。
const CLAIM_OUT = path.join(ROOT, '.tmp', 'generation-claim');
execSync(
  `npx tsc functions/_lib/generation-claim.ts --outDir "${CLAIM_OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(CLAIM_OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));
const claim = require(path.join(CLAIM_OUT, 'generation-claim.js'));
check(
  '進行中の目印の有効時間は 60 分（workflow の timeout 45 分＋余白）',
  claim.GENERATION_ACTIVE_TTL_MIN,
  60
);
const activeAt = Date.UTC(2026, 11, 17, 10, 0, 0);
check(
  '確保から 59 分は進行中',
  claim.isGenerationActive({ slot: '2026-12-17T10:00', startedAtMs: activeAt }, activeAt + 59 * 60000),
  true
);
check(
  '確保から 61 分は進行中でない（落ちた run で止まらない）',
  claim.isGenerationActive({ slot: '2026-12-17T10:00', startedAtMs: activeAt }, activeAt + 61 * 60000),
  false
);
check('目印が無ければ進行中でない', claim.isGenerationActive(null, activeAt), false);
check('確保時刻が無ければ進行中でない', claim.isGenerationActive({ slot: 'a', startedAtMs: 0 }, activeAt), false);
check(
  '時計がずれて未来の時刻でも進行中として扱う（止めすぎより二重生成を避ける）',
  claim.isGenerationActive({ slot: 'a', startedAtMs: activeAt + 60000 }, activeAt),
  true
);

const claimSource = fs.readFileSync(path.join(ROOT, 'functions/_lib/generation-claim.ts'), 'utf8');
const nextSlotSource = fs.readFileSync(
  path.join(ROOT, 'functions/internal/next-slot-config.ts'),
  'utf8'
);
const completeSource = fs.readFileSync(
  path.join(ROOT, 'functions/internal/complete-slot.ts'),
  'utf8'
);
sourceCheck(
  '確保で status=pending・completed_at=確保時刻にする（生成の目印）',
  /status = 'pending'/.test(nextSlotSource) &&
    /completed_at = datetime\('now'\)/.test(nextSlotSource)
);
sourceCheck(
  '進行中の判定は台帳の pending と確保時刻（D1 の時計）で行う',
  /status = 'pending'/.test(claimSource) &&
    /strftime\('%s', completed_at\)/.test(claimSource) &&
    /strftime\('%s', 'now'\)/.test(claimSource)
);
sourceCheck(
  '進行中は新しい枠を確保しない（generationInProgress を返す）',
  /readActiveGeneration\(env\)/.test(nextSlotSource) &&
    /generationInProgress:\s*true/.test(nextSlotSource)
);
sourceCheck(
  '進行中の判定は枠の指定なし・dryRun 以外に効かせる（管理画面の作成は手で押せる）',
  /if \(!askedSlot && !dryRun\) \{[\s\S]{0,200}readActiveGeneration\(env\)/.test(nextSlotSource)
);
sourceCheck(
  '完了・失敗で status が done/failed になる（complete-slot が pending を上書き）',
  /status = excluded\.status/.test(completeSource) &&
    /'done'/.test(completeSource) &&
    /'failed'/.test(completeSource)
);
sourceCheck(
  '在庫エンドポイントは生成中を skip_running で返す',
  /'skip_running'/.test(endpoint)
);
sourceCheck(
  '生成側は generationInProgress を見て何も書かずに終わる',
  /config\.get\("generationInProgress"\)/.test(generateSource) &&
    /generation_in_progress/.test(generateSource)
);
sourceCheck(
  'ディスパッチャは skip_running を generation_in_progress として黙る',
  /'skip_running'/.test(fs.readFileSync(path.join(ROOT, 'workers/cron-dispatch/decide.ts'), 'utf8')) &&
    /'skip_running'/.test(
      fs.readFileSync(path.join(ROOT, 'scripts/dispatch_generate.mjs'), 'utf8')
    )
);

if (failed > 0) {
  console.log(`\ncron dispatch checks failed (${failed})`);
  process.exit(1);
}
console.log('\ncron dispatch checks passed');
