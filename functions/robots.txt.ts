/* =========================================================
 * GET /robots.txt
 * ---------------------------------------------------------
 * クローズドテスト中は全クロール拒否、本番ホストのみ許可する。
 * 判定は `_lib/hosts.ts`（PRODUCTION_HOST と一致するか）に従う。
 * ========================================================= */

import { isProductionRequest } from './_lib/hosts';
import type { Env } from './_lib/types';

const CLOSED = [
  '# クローズドテスト中：検索エンジンへの登録は行いません',
  'User-agent: *',
  'Disallow: /',
  '',
].join('\n');

const OPEN = ['User-agent: *', 'Allow: /', ''].join('\n');

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const body = isProductionRequest(request, env) ? OPEN : CLOSED;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  });
};
