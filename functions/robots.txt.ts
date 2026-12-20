/* =========================================================
 * GET /robots.txt
 * ---------------------------------------------------------
 * クローズドテスト中（`ALLOW_INDEXING` が未設定/0）は全クロール拒否。
 * 本番ホストかつ `ALLOW_INDEXING=1` のときだけ許可し、Sitemap を案内する。
 * 判定は `_lib/hosts.ts` に従う。
 * ========================================================= */

import { isIndexableRequest, productionHost } from './_lib/hosts';
import type { Env } from './_lib/types';

const CLOSED = [
  '# 公開準備中：検索エンジンへの登録は行いません',
  '# 解除は Cloudflare Pages の環境変数 ALLOW_INDEXING=1 で行います',
  'User-agent: *',
  'Disallow: /',
  '',
].join('\n');

const OPEN = [
  'User-agent: *',
  'Allow: /',
  // 運用コンソール（/admin）は配信しない（本番は middleware が 404 で返す）。
  // 念のためクロールも明示的に断る（404 でも URL を拾わせない）。
  'Disallow: /admin',
  'Disallow: /admin.html',
  // 生成バッチ用の内部 API（トークン必須）と公開 API はクロール対象にしない。
  'Disallow: /internal/',
  'Disallow: /api/',
  '',
].join('\n');

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const indexable = isIndexableRequest(request, env);
  const host = productionHost(env);
  const body = indexable && host
    ? `${OPEN}Sitemap: https://${host}/sitemap.xml\n`
    : CLOSED;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': indexable ? 'public, max-age=300' : 'no-store',
    },
  });
};
