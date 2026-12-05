/* =========================================================
 * ホスト判定（クローズドテスト用の安全策）
 * ---------------------------------------------------------
 * 本番ホスト以外（`*.pages.dev` のプレビュー／エイリアス、localhost）では
 * 検索エンジンに拾わせない。本番ホストは `PRODUCTION_HOST`
 * （wrangler.toml の [vars] / ダッシュボードの変数）と一致するものだけ。
 *
 * 未設定なら「本番ではない」＝安全側（noindex）に倒す。
 * ========================================================= */

import type { Env } from './types';

/** 本番として扱うホスト名（小文字・空なら未設定） */
export function productionHost(env: Env | undefined): string {
  return (env?.PRODUCTION_HOST || '').trim().toLowerCase();
}

/** このリクエストが本番ホスト宛か */
export function isProductionRequest(request: Request, env: Env | undefined): boolean {
  const expected = productionHost(env);
  if (!expected) return false;
  try {
    return new URL(request.url).hostname.toLowerCase() === expected;
  } catch {
    return false;
  }
}
