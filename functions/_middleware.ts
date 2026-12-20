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
 * 4) 運用コンソール（/admin）は **ローカル専用**
 *    画面は `tools/admin/` にあり `public/` には置かない＝配信されない。
 *    さらに、本番・プレビューでは `/admin` を **404** にする（fail-closed）。
 *    誰かが誤って `public/` に戻しても外からは開けない。
 *    ローカル（`localhost` / `127.0.0.1`）は素通しするので、
 *    開発中の確認は妨げない。実際の操作は `admin.bat`
 *    （`scripts/admin_local.mjs` が 127.0.0.1 で配り `/internal/*` へ中継）から。
 * ========================================================= */

import { errorResponse } from './_lib/http';
import { isIndexableRequest } from './_lib/hosts';
import { consume, isStaticAssetPath } from './_lib/ratelimit';
import type { Env } from './_lib/types';

const NOINDEX = 'noindex, nofollow';

/** `/internal/*` のボディ上限（Workers 側でも早めに弾く） */
const MAX_INTERNAL_BODY_BYTES = 1024 * 1024;
/**
 * デバッグのボイスオーバー（`POST /internal/debug-track?id=…`）だけは例外。
 * 20 分・64kbps モノラル ≒ 9.6MB になるため、`/internal/debug-track` への
 * `content-type: audio/*` だけ 24MB まで通す（台本の JSON は 1MB のまま）。
 */
const MAX_DEBUG_AUDIO_BYTES = 24 * 1024 * 1024;
const DEBUG_AUDIO_PATH = '/internal/debug-track';

/** 運用コンソールの URL（拡張子あり・なし・末尾スラッシュ） */
const ADMIN_PATHS = new Set(['/admin', '/admin/', '/admin.html']);

/** ループバック（ローカル）のホスト名か */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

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
        })
      );
    }
    if (
      url.pathname.startsWith('/internal/') &&
      hasOversizedBody(context.request, bodyLimitFor(context.request, url.pathname))
    ) {
      return withSecurityHeaders(errorResponse(413, 'payload_too_large'));
    }
  }

  // 2) 運用コンソールはローカル専用（本番・プレビューでは存在しない扱い）
  if (isAdminPath && !isLoopbackHostname(url.hostname)) {
    return withSecurityHeaders(errorResponse(404, 'not_found', { 'x-robots-tag': NOINDEX }));
  }

  const response = await context.next();
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers);

  // 本番ホストでも `ALLOW_INDEXING` が有効になるまでは noindex を維持する
  // （リリース前の試運転でクロール・インデックスが始まらないようにする）。
  if (!isIndexableRequest(context.request, context.env)) headers.set('x-robots-tag', NOINDEX);
  // ローカルで配る確認用の `/admin` も noindex（実体は tools/admin 側）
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
function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * `public/_headers` と同じ内容を Functions 側でも付ける。
 * 既に付いている場合は上書きしない（`_headers` を優先）。
 */
function applySecurityHeaders(headers: Headers): void {
  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('x-frame-options')) headers.set('x-frame-options', 'DENY');
  if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  if (!headers.has('content-security-policy')) {
    headers.set('content-security-policy', "frame-ancestors 'none'");
  }
}

/** 経路ごとのボディ上限（デバッグの音声だけ大きい） */
function bodyLimitFor(request: Request, pathname: string): number {
  const isAudio = (request.headers.get('content-type') || '')
    .toLowerCase()
    .startsWith('audio/');
  if (pathname === DEBUG_AUDIO_PATH && isAudio) return MAX_DEBUG_AUDIO_BYTES;
  return MAX_INTERNAL_BODY_BYTES;
}

/** `/internal/*` への巨大なボディを本文読み取り前に弾く */
function hasOversizedBody(request: Request, limit: number): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  const length = Number(request.headers.get('content-length'));
  return Number.isFinite(length) && length > limit;
}
