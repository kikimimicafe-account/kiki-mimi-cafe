/* =========================================================
 * Pages Functions 共通ミドルウェア
 * ---------------------------------------------------------
 * 1) 過剰アクセス対策（レート制限）
 *    Cloudflare 無料枠の WAF レート制限（1 ルール）を補完し、
 *    経路ごとの上限を IP 単位でかける（`_lib/ratelimit.ts`）。
 *    静的アセット（.js / .css / 画像 / フォント / map）は数えない
 *    ＝ WAF ルールの除外条件と揃えてある。
 * 2) セキュリティヘッダの補完（Functions のレスポンスにも付ける）
 *    `public/_headers` は静的アセットにしか効かないため。
 * 3) クローズドテスト用の安全策
 *    本番ホスト以外のレスポンスへ `X-Robots-Tag: noindex, nofollow`。
 *    `closed-test.kiki-mimi-cafe.pages.dev` のようなプレビュー URL が
 *    検索結果に出ない（本番ホストでは付けない）。
 * 4) 運用コンソール（/admin）だけ CSP を厳しくする
 *    画面は誰でも開けるが、中のデータは `INTERNAL_TOKEN` が無いと
 *    1 件も返らない。万一スクリプトが紛れ込んでも sessionStorage の
 *    トークンを外へ出せないよう、`/admin` は `default-src 'none'` で
 *    同一オリジン以外を 1 本も許さない（下の `ADMIN_CSP`）。
 *    **`public/_headers` 側に CSP を追記しないこと**：Pages は同じ
 *    ヘッダを 2 か所に書くとカンマで連結するため、1 本の壊れた
 *    ポリシーになる（`/admin` の CSP はここだけで管理する）。
 * ========================================================= */

import { errorResponse } from './_lib/http';
import { isProductionRequest } from './_lib/hosts';
import { consume, isStaticAssetPath } from './_lib/ratelimit';
import type { Env } from './_lib/types';

const NOINDEX = 'noindex, nofollow';

/** `/internal/*` のボディ上限（Workers 側でも早めに弾く） */
const MAX_INTERNAL_BODY_BYTES = 1024 * 1024;

/** 運用コンソールの URL（拡張子あり・なし・末尾スラッシュ） */
const ADMIN_PATHS = new Set(['/admin', '/admin/', '/admin.html']);

/**
 * `/admin` 専用の CSP。
 * 画面は素の HTML + 同一オリジンの JS 2 本（`notice-time.js` / `admin.js`）
 * だけで出来ているので、外部オリジンを 1 つも許さずに済む。
 * `style-src` だけ `'unsafe-inline'` を許すのは、`<style>` を 1 枚
 * 直書きしているため（外部 CSS を読まない＝オフラインでも開ける）。
 */
const ADMIN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const onRequest: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url);
  const isAdminPath = ADMIN_PATHS.has(url.pathname);

  // 1) レート制限（静的アセットは対象外）
  if (!isStaticAssetPath(url.pathname)) {
    const verdict = consume(context.request, url.pathname);
    if (!verdict.ok) {
      return withSecurityHeaders(
        errorResponse(429, 'rate_limited', {
          'retry-after': String(verdict.retryAfterSec),
          'x-ratelimit-limit': String(verdict.limit),
        }),
        isAdminPath
      );
    }
    if (url.pathname.startsWith('/internal/') && hasOversizedBody(context.request)) {
      return withSecurityHeaders(errorResponse(413, 'payload_too_large'), isAdminPath);
    }
  }

  const response = await context.next();
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, isAdminPath);

  if (!isProductionRequest(context.request, context.env)) headers.set('x-robots-tag', NOINDEX);
  // `/admin` は本番ホストでも noindex。`public/_headers` の指定はここで消えてしまう
  // （このミドルウェアが本番ホストで `x-robots-tag` を削るため）ので、画面側で必ず付け直す。
  else if (isAdminPath) headers.set('x-robots-tag', NOINDEX);
  else headers.delete('x-robots-tag');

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

/** ヘッダだけのレスポンスにもセキュリティヘッダを揃える */
function withSecurityHeaders(response: Response, isAdminPath: boolean): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, isAdminPath);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * `public/_headers` と同じ内容を Functions 側でも付ける。
 * 既に付いている場合は上書きしない（`_headers` を優先）。
 * `/admin` だけは例外で、CSP・Referrer-Policy・Cache-Control を
 * こちらで確定させる（`_headers` に CSP を二重に書かないため）。
 */
function applySecurityHeaders(headers: Headers, isAdminPath: boolean): void {
  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('x-frame-options')) headers.set('x-frame-options', 'DENY');

  if (isAdminPath) {
    headers.set('content-security-policy', ADMIN_CSP);
    headers.set('referrer-policy', 'no-referrer');
    headers.set('cache-control', 'no-store');
    headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    return;
  }

  if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  if (!headers.has('content-security-policy')) headers.set('content-security-policy', "frame-ancestors 'none'");
}

/** `/internal/*` への巨大なボディを本文読み取り前に弾く */
function hasOversizedBody(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  const length = Number(request.headers.get('content-length'));
  return Number.isFinite(length) && length > MAX_INTERNAL_BODY_BYTES;
}
