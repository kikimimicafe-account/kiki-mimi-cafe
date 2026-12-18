#!/usr/bin/env node
/* =========================================================
 * 生成バッチの発火（GitHub Actions 内の軽量ディスパッチャ）
 * ---------------------------------------------------------
 * GitHub の schedule は混雑時に発火そのものが落ちる。本番実測
 * （2026-12-08〜12-13）では予定 96 回/日に対して実行が 36〜55 回
 * （約 50%）しか作られず、2026-12-14 も 30 分枠あたり 1 回
 * （＝在庫が増えない）状態だった。
 *
 * そこでこのスクリプトは、VOICEVOX を起動せずに
 *   1. GET /internal/stock-status（読み取り専用）で在庫を見る
 *   2. 欠けているときだけ、生成が実行中でないことを確認する
 *   3. hourly-generate.yml を workflow_dispatch で 1 本起こす
 * だけを行う。在庫が満ちている回は数秒で終わる。
 * 連続生成の「続ける／止める」だけを見る `--loop-check` も持つ（下記）。
 *
 * 発火元（.github/workflows/generate-dispatch.yml）:
 *   - schedule: 5 分ごと … 取りこぼしの見張り
 *   - workflow_run: Hourly generate の完了 … 在庫が欠けていれば次の 1 本を連鎖
 *   - workflow_dispatch: 手動（dryRun=1 で見るだけ）
 *
 * 生成ジョブ自身（hourly-generate.yml）は通常実行のとき、1 回の run の中で
 * 在庫が stockDepth（既定 12 件）に達するまで続けて作る。その「続ける／止める」の
 * 判定が `--loop-check`（在庫だけを見る。GitHub の run は見ない）。
 *
 * 秘密は GitHub の secrets（INTERNAL_TOKEN）と github.token だけ。
 * ログには枠・理由・HTTP ステータスだけを出し、トークンと応答本文は出さない。
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'kiki-mimi-cafe-dispatch';
const STOCK_TIMEOUT_MS = 10_000;
const GITHUB_TIMEOUT_MS = 15_000;
const WORKFLOW = 'hourly-generate.yml';

function readEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const matched = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!matched) continue;
    out[matched[1]] = matched[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

/** 在庫エンドポイントの応答を見た結果 */
export function evaluateStockProbe(probe) {
  if (!probe.hasSiteUrl) return skip('missing_site_base_url');
  if (!probe.hasInternalToken) return skip('missing_internal_token');
  if (!probe.hasGithubToken) return skip('missing_github_token');
  if (probe.httpStatus === 401 || probe.httpStatus === 403) return skip('internal_token_rejected');
  if (probe.httpStatus !== 200) return skip(`stock_http_${probe.httpStatus}`);

  let parsed;
  try {
    parsed = JSON.parse(probe.body);
  } catch {
    return skip('stock_invalid_json');
  }
  if (!parsed || typeof parsed !== 'object') return skip('stock_invalid_json');
  if (parsed.ok !== true) return skip('stock_not_ok');

  const action = typeof parsed.action === 'string' ? parsed.action : '';
  const slot =
    typeof parsed.nextSlotToBuild === 'string' && parsed.nextSlotToBuild.trim()
      ? parsed.nextSlotToBuild.trim()
      : null;

  if (action === 'skip_paused') return skip('generation_paused');
  if (action === 'skip_full') return skip('stock_full');
  // 旧 5 値版のサーバーだけが返す（現行は待ち時間中の枠を飛ばして dispatch する）
  if (action === 'skip_blocked') return skip('retry_blocked');
  // 別の 1 本（台本＋音声）を生成中（1 本の音声作成中は次のシナリオを作らない）
  if (action === 'skip_running') return skip('generation_in_progress');
  if (action !== 'dispatch' || !slot) return skip('no_slot_to_build');
  return { action: 'check_runs', reason: 'stock_missing', slot };
}

/**
 * 生成ジョブの連続生成（同じ run の中で続けて作るか）の判定。
 * 在庫の判定が「作る枠がある（check_runs）」ときだけ続ける。
 * 満ちた・停止中・別の生成中はもちろん、在庫が読めないときも止める
 * （読めないまま回すと `alreadyGenerated` で空回りする）。
 */
export function evaluateLoopDecision(stockDecision) {
  if (stockDecision && stockDecision.action === 'check_runs') {
    return { action: 'continue', reason: stockDecision.reason, slot: stockDecision.slot };
  }
  return {
    action: 'stop',
    reason: (stockDecision && stockDecision.reason) || 'no_slot_to_build',
    slot: null,
  };
}

/**
 * 「いま実行中（queued / in_progress）の run があるか」の応答を判定する。
 * 実行中の確認に失敗したときは起こす（在庫優先。二重生成は concurrency が直列化）。
 */
export function evaluateRuns(httpStatus, body, ignoreRunId = '') {
  if (httpStatus !== 200) return { action: 'dispatch', reason: `runs_http_${httpStatus}`, slot: null };

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { action: 'dispatch', reason: 'runs_invalid_json', slot: null };
  }
  const runs = parsed?.workflow_runs;
  if (!Array.isArray(runs)) return { action: 'dispatch', reason: 'runs_missing_list', slot: null };

  const ignored = String(ignoreRunId || '').trim();
  let busy = 0;
  for (const run of runs) {
    // 生成ジョブの最後から呼ぶときは、自分自身（in_progress）を「実行中」に数えない。
    if (ignored && String(run?.id ?? '') === ignored) continue;
    const status = run?.status;
    if (status === 'queued' || status === 'in_progress' || status === 'waiting' || status === 'pending') {
      busy += 1;
    }
  }
  if (busy > 0) return skip('run_in_progress');
  return { action: 'dispatch', reason: 'idle', slot: null };
}

function skip(reason) {
  return { action: 'skip', reason, slot: null };
}

function normalizeBase(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function isValidRepo(value) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(value || '').trim());
}

function isValidRef(value) {
  return /^[A-Za-z0-9_./-]+$/.test(String(value || '').trim());
}

async function readStock(site, token) {
  try {
    const res = await fetch(`${site}/internal/stock-status`, {
      headers: { authorization: `Bearer ${token}`, 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(STOCK_TIMEOUT_MS),
    });
    return { httpStatus: res.status, body: await res.text() };
  } catch {
    return { httpStatus: 0, body: '' };
  }
}

async function readRuns(repo, token) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=10`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    return { httpStatus: res.status, body: await res.text() };
  } catch {
    return { httpStatus: 0, body: '' };
  }
}

async function dispatchWorkflow(repo, ref, token) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({ ref }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    return res.status;
  } catch {
    return 0;
  }
}

/** 1 回ぶんの判定と発火。終了コード（0=正常・1=設定不備／発火失敗）を返す */
export async function run(env = {}, options = {}) {
  const site = normalizeBase(env.SITE_BASE_URL);
  const internalToken = String(env.INTERNAL_TOKEN || '').trim();
  const githubToken = String(env.GITHUB_TOKEN || '').trim();
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  const ref = String(env.GITHUB_REF_NAME || 'main').trim() || 'main';
  const ignoreRunId = String(env.IGNORE_RUN_ID || '').trim();
  const dryRun = options.dryRun === true || String(env.DRY_RUN || '') === '1';

  if (!site) {
    log({ step: 'config', reason: 'missing_site_base_url' });
    return 1;
  }
  if (!internalToken) {
    log({ step: 'config', reason: 'missing_internal_token' });
    return 1;
  }
  if (!githubToken || !isValidRepo(repo)) {
    if (!dryRun) {
      log({ step: 'config', reason: !githubToken ? 'missing_github_token' : 'invalid_github_repository' });
      return 1;
    }
  }
  if (!isValidRef(ref)) {
    log({ step: 'config', reason: 'invalid_github_ref' });
    return 1;
  }

  const stock = await readStock(site, internalToken);
  const probe = evaluateStockProbe({
    hasSiteUrl: Boolean(site),
    hasInternalToken: Boolean(internalToken),
    hasGithubToken: dryRun || (Boolean(githubToken) && isValidRepo(repo)),
    httpStatus: stock.httpStatus,
    body: stock.body,
  });
  if (probe.action !== 'check_runs') {
    log({ step: 'stock', ...probe, httpStatus: stock.httpStatus });
    return 0;
  }

  if (dryRun && (!githubToken || !isValidRepo(repo))) {
    log({ step: 'dispatch', action: 'would_dispatch', reason: 'dry_run', slot: probe.slot });
    return 0;
  }

  const runs = await readRuns(repo, githubToken);
  const gate = evaluateRuns(runs.httpStatus, runs.body, ignoreRunId);
  if (gate.action !== 'dispatch') {
    log({ step: 'runs', ...gate, slot: probe.slot, httpStatus: runs.httpStatus });
    return 0;
  }

  if (dryRun) {
    log({
      step: 'dispatch',
      action: 'would_dispatch',
      reason: `${probe.reason}/${gate.reason}`,
      slot: probe.slot,
      ref,
    });
    return 0;
  }

  const httpStatus = await dispatchWorkflow(repo, ref, githubToken);
  log({
    step: 'dispatch',
    action: httpStatus === 204 ? 'dispatched' : 'dispatch_failed',
    reason: `${probe.reason}/${gate.reason}`,
    slot: probe.slot,
    ref,
    httpStatus,
  });
  return httpStatus === 204 ? 0 : 1;
}

/**
 * 連続生成の続き判定（`--loop-check`）。在庫だけを見る（GitHub の run は見ない）。
 * 終了コード: 0=続けて作る・10=止める・1=設定不備（止める扱い）。
 */
export async function checkLoopContinuation(env = {}) {
  const site = normalizeBase(env.SITE_BASE_URL);
  const internalToken = String(env.INTERNAL_TOKEN || '').trim();
  if (!site) {
    log({ step: 'loop', action: 'stop', reason: 'missing_site_base_url' });
    return 1;
  }
  if (!internalToken) {
    log({ step: 'loop', action: 'stop', reason: 'missing_internal_token' });
    return 1;
  }

  const stock = await readStock(site, internalToken);
  const probe = evaluateStockProbe({
    hasSiteUrl: true,
    hasInternalToken: true,
    hasGithubToken: true,
    httpStatus: stock.httpStatus,
    body: stock.body,
  });
  const decision = evaluateLoopDecision(probe);
  log({ step: 'loop', ...decision, httpStatus: stock.httpStatus });
  return decision.action === 'continue' ? 0 : 10;
}

/** 構造化ログ（トークン・本文は出さない） */
function log(payload) {
  console.log(JSON.stringify({ event: 'dispatch_generate', ...payload }));
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  if (process.argv.includes('--loop-check')) {
    checkLoopContinuation({ ...readEnv(), ...process.env })
      .then((code) => process.exit(code))
      .catch(() => process.exit(1));
  } else {
    const dryRun = process.argv.includes('--dry-run');
    run({ ...readEnv(), ...process.env }, { dryRun })
      .then((code) => process.exit(code))
      .catch(() => process.exit(1));
  }
}
