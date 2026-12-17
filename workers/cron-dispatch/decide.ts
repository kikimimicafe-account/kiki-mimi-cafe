/* =========================================================
 * 発火の判定（純粋関数・単体テスト対象）
 * ---------------------------------------------------------
 * GitHub Actions の schedule は混雑時に**発火そのものが落ちる**。
 * 本番の実測（2026-12-08〜12-13）では予定 96 回/日に対して
 * 36〜55 回（約 50%）しか実行が作られず、遅延も 0〜14 分あった。
 * さらに 2026-12-13 は 10:03〜11:49 JST の 106 分間 1 本も発火せず、
 * 在庫（2 枠＝60 分）が尽きて 12:00 枠が「準備中」のまま放送された。
 *
 * そこで Cloudflare Cron（`wrangler.toml` の `[triggers] crons`）から
 * 15 分ごとに「在庫が欠けているか」だけを見て、欠けているときだけ
 * GitHub の workflow_dispatch を叩く。ここはその判定だけを持つ。
 *
 * 方針:
 *   - 秘密が無い・在庫が満ちている・停止中・実行中・別の 1 本を生成中 →
 *     **起こさない**（余計な run を作らない＝ランナーも Gemini も消費しない）
 *   - 在庫の読み取りに失敗した → 起こさない（誤爆より沈黙。
 *     GitHub 側の cron が保険として残っている）
 *   - 「実行中か」の確認に失敗した → 起こす（在庫が欠けている方が困る。
 *     GitHub 側で concurrency が直列化するので二重生成にはならない）
 * ========================================================= */

/** 在庫エンドポイント（/internal/stock-status）の応答を見た結果 */
export interface StockProbe {
  hasSiteUrl: boolean;
  hasInternalToken: boolean;
  hasGithubToken: boolean;
  /** HTTP ステータス（取得できなかったら 0） */
  httpStatus: number;
  /** 応答本文（JSON） */
  body: string;
}

export interface Decision {
  /** dispatch=起こす / check_runs=実行中が無いか確認してから起こす / skip=何もしない */
  action: 'dispatch' | 'check_runs' | 'skip';
  reason: string;
  /** 起こす場合に作らせたい枠（ログ用。指定はしない＝向こうが窓から選ぶ） */
  slot: string | null;
}

/** 在庫エンドポイントの応答を判定する */
export function evaluateStockProbe(probe: StockProbe): Decision {
  if (!probe.hasSiteUrl) return skip('missing_site_base_url');
  if (!probe.hasInternalToken) return skip('missing_internal_token');
  if (!probe.hasGithubToken) return skip('missing_github_token');
  if (probe.httpStatus === 401 || probe.httpStatus === 403) return skip('internal_token_rejected');
  if (probe.httpStatus !== 200) return skip(`stock_http_${probe.httpStatus}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(probe.body);
  } catch {
    return skip('stock_invalid_json');
  }
  if (!parsed || typeof parsed !== 'object') return skip('stock_invalid_json');

  const status = parsed as {
    ok?: unknown;
    action?: unknown;
    nextSlotToBuild?: unknown;
    readyCount?: unknown;
  };
  if (status.ok !== true) return skip('stock_not_ok');

  const action = typeof status.action === 'string' ? status.action : '';
  const slot =
    typeof status.nextSlotToBuild === 'string' && status.nextSlotToBuild.trim()
      ? status.nextSlotToBuild.trim()
      : null;

  if (action === 'skip_paused') return skip('generation_paused');
  if (action === 'skip_full') return skip('stock_full');
  // 窓の先まで quality_blocked の待ち時間中・試行回数上限の枠ばかり（作る枠が無い）
  if (action === 'skip_blocked') return skip('retry_blocked');
  // 別の 1 本（台本＋音声）を生成中（1 本の音声作成中は次のシナリオを作らない）
  if (action === 'skip_running') return skip('generation_in_progress');
  if (action !== 'dispatch' || !slot) return skip('no_slot_to_build');
  return { action: 'check_runs', reason: 'stock_missing', slot };
}

/**
 * 「いま実行中（queued / in_progress）の run があるか」の応答を判定する。
 * あるなら起こさない（同じ枠を二重に確保しない）。
 */
export function evaluateRuns(httpStatus: number, body: string): Decision {
  // 判定できないときは起こす（在庫が欠けている方を優先。concurrency で直列化される）
  if (httpStatus !== 200) return { action: 'dispatch', reason: `runs_http_${httpStatus}`, slot: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { action: 'dispatch', reason: 'runs_invalid_json', slot: null };
  }
  const runs = (parsed as { workflow_runs?: unknown })?.workflow_runs;
  if (!Array.isArray(runs)) return { action: 'dispatch', reason: 'runs_missing_list', slot: null };

  let busy = 0;
  for (const run of runs) {
    const status = (run as { status?: unknown })?.status;
    if (status === 'queued' || status === 'in_progress' || status === 'waiting' || status === 'pending') {
      busy += 1;
    }
  }
  if (busy > 0) return skip('run_in_progress');
  return { action: 'dispatch', reason: 'idle', slot: null };
}

function skip(reason: string): Decision {
  return { action: 'skip', reason, slot: null };
}
