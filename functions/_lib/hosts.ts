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

/** 検索エンジンへの公開を許可しているか（既定 OFF・明示したときだけ ON） */
export function indexingAllowed(env: Env | undefined): boolean {
  const value = (env?.ALLOW_INDEXING || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on' || value === 'yes';
}

/**
 * このリクエストを検索エンジンに公開してよいか。
 *
 * 本番ホストであっても `ALLOW_INDEXING` が有効になるまでは noindex を維持する。
 * リリース前の一日試運転でクロール・インデックスが始まらないようにするため。
 */
export function isIndexableRequest(request: Request, env: Env | undefined): boolean {
  return isProductionRequest(request, env) && indexingAllowed(env);
}
