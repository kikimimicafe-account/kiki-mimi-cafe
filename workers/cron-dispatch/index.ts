/* =========================================================
 * Cloudflare Cron → GitHub Actions（生成）の発火
 * ---------------------------------------------------------
 * GitHub の schedule は「毎時 :10/:25/:40/:55」を指定しても、混雑時に
 * 発火そのものが落ちる（本番実測: 予定 96 回/日に対し実行 36〜55 回）。
 * 30 分枠は 1 時間に 2 枠ぶん消費するので、発火率が 50% を切ると在庫
 * （2 枠＝60 分）はすぐ尽きる。2026-12-13 は 106 分間 1 本も発火せず、
 * 12:00 枠が「準備中」のまま放送された。
 *
 * そこで Cloudflare の Cron（`wrangler.toml` の 15 分間隔）から、
 * 「在庫が欠けているときだけ」GitHub の workflow_dispatch を叩く。
 *   - 在庫は Pages の /internal/stock-status（読み取り専用）で見る
 *   - 実行中の run があれば起こさない（二重確保を避ける）
 *   - 在庫が満ちている／停止中／秘密が無い → 何もしない
 *
 * 必要な秘密（`wrangler secret put`。リポジトリには置かない）:
 *   INTERNAL_TOKEN          … Pages の INTERNAL_TOKEN と同じ値
 *   GITHUB_DISPATCH_TOKEN   … Fine-grained PAT / Actions: Read and write
 * 変数（wrangler.toml）:
 *   SITE_BASE_URL / GITHUB_REPO / GITHUB_WORKFLOW / GITHUB_REF
 *
 * ログには枠・理由・HTTP ステータスだけを出し、トークンは出さない。
 * ========================================================= */

import { evaluateRuns, evaluateStockProbe } from './decide';

interface Env {
  SITE_BASE_URL: string;
  GITHUB_REPO: string;
  GITHUB_WORKFLOW: string;
  GITHUB_REF?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  INTERNAL_TOKEN?: string;
}

const STOCK_TIMEOUT_MS = 10_000;
const GITHUB_TIMEOUT_MS = 15_000;
const USER_AGENT = 'kiki-mimi-cafe-cron';
const GITHUB_API = 'https://api.github.com';

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(tick(env, controller.scheduledTime));
  },

  /**
   * 公開ルートは持たない（cron 専用）。`wrangler.toml` に route を書かない限り
   * 外からは届かないが、念のため 404 を返す。
   */
  async fetch(): Promise<Response> {
    return new Response('cron-only', { status: 404 });
  },
};

async function tick(env: Env, scheduledTime: number): Promise<void> {
  const site = (env.SITE_BASE_URL || '').trim().replace(/\/+$/, '');
  const internalToken = (env.INTERNAL_TOKEN || '').trim();
  const githubToken = (env.GITHUB_DISPATCH_TOKEN || '').trim();

  let httpStatus = 0;
  let body = '';
  if (site && internalToken) {
    try {
      const res = await fetch(`${site}/internal/stock-status`, {
        headers: { authorization: `Bearer ${internalToken}`, 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(STOCK_TIMEOUT_MS),
      });
      httpStatus = res.status;
      body = await res.text();
    } catch (error) {
      log({ step: 'stock_status', error: errorName(error) });
    }
  }

  const probe = evaluateStockProbe({
    hasSiteUrl: Boolean(site),
    hasInternalToken: Boolean(internalToken),
    hasGithubToken: Boolean(githubToken),
    httpStatus,
    body,
  });
  if (probe.action !== 'check_runs') {
    log({ scheduledAt: iso(scheduledTime), step: 'stock', ...probe, httpStatus });
    return;
  }

  const runs = await readRuns(env, githubToken);
  const gate = evaluateRuns(runs.httpStatus, runs.body);
  if (gate.action !== 'dispatch') {
    log({
      scheduledAt: iso(scheduledTime),
      step: 'runs',
      ...gate,
      slot: probe.slot,
      httpStatus: runs.httpStatus,
    });
    return;
  }

  const dispatched = await dispatchWorkflow(env, githubToken);
  log({
    scheduledAt: iso(scheduledTime),
    step: 'dispatch',
    slot: probe.slot,
    reason: `${probe.reason}/${gate.reason}`,
    httpStatus: dispatched,
  });
}

/** 直近の run（queued / in_progress を見るため） */
async function readRuns(env: Env, token: string): Promise<{ httpStatus: number; body: string }> {
  const target = apiTarget(env);
  if (!target) return { httpStatus: 0, body: '' };
  try {
    const res = await fetch(
      `${GITHUB_API}/repos/${target.repo}/actions/workflows/${target.workflow}/runs?per_page=5`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': USER_AGENT,
        },
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      }
    );
    return { httpStatus: res.status, body: await res.text() };
  } catch {
    return { httpStatus: 0, body: '' };
  }
}

/** 生成バッチを起こす（204 が成功） */
async function dispatchWorkflow(env: Env, token: string): Promise<number> {
  const target = apiTarget(env);
  if (!target) return 0;
  try {
    const res = await fetch(
      `${GITHUB_API}/repos/${target.repo}/actions/workflows/${target.workflow}/dispatches`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
          'user-agent': USER_AGENT,
        },
        // 入力は渡さない（枠は /internal/next-slot-config が窓から選ぶ）
        body: JSON.stringify({ ref: target.ref }),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      }
    );
    return res.status;
  } catch {
    return 0;
  }
}

/**
 * API のパスに埋める値の検証。壊れた値（空白・スラッシュの混入）で
 * 別のリポジトリを叩かないよう、形を確かめてから使う。
 */
function apiTarget(env: Env): { repo: string; workflow: string; ref: string } | null {
  const repo = (env.GITHUB_REPO || '').trim();
  const workflow = (env.GITHUB_WORKFLOW || '').trim();
  const ref = (env.GITHUB_REF || 'main').trim() || 'main';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow)) return null;
  if (!/^[A-Za-z0-9_./-]+$/.test(ref)) return null;
  return { repo, workflow, ref };
}

function iso(ms: number): string {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** 構造化ログ（トークン・本文は出さない） */
function log(payload: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: 'cron_dispatch', ...payload }));
}
