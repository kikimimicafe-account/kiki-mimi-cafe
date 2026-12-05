/* =========================================================
 * Pages Functions 共通ミドルウェア
 * ---------------------------------------------------------
 * クローズドテスト用の安全策：本番ホスト以外のレスポンスへ
 * `X-Robots-Tag: noindex, nofollow` を付ける。
 * これにより `closed-test.kiki-mimi-cafe.pages.dev` のような
 * プレビュー URL が検索結果に出ない（本番ホストでは何もしない）。
 * ========================================================= */

import { isProductionRequest } from './_lib/hosts';
import type { Env } from './_lib/types';

const NOINDEX = 'noindex, nofollow';

export const onRequest: PagesFunction<Env> = async (context) => {
  const response = await context.next();
  if (isProductionRequest(context.request, context.env)) return response;

  const headers = new Headers(response.headers);
  headers.set('x-robots-tag', NOINDEX);

  const init: ResponseInit = {
    status: response.status,
    statusText: response.statusText,
    headers,
  };

  // 204 / 304 / HEAD は本文を持てないため null で返す
  if (response.body === null || response.status === 204 || response.status === 304) {
    return new Response(null, init);
  }
  return new Response(response.body, init);
};
