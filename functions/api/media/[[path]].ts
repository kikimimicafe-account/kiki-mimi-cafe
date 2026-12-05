/* =========================================================
 * GET /api/media/[[path]]
 * ---------------------------------------------------------
 * R2（非公開バケット）から音声・メタ JSON を同一オリジンで配信する。
 * ・Range リクエスト対応（シーク再生用）
 * ・ETag / Cache-Control による再取得抑制
 * ・許可プレフィックス（audio / meta / logs / sponsors）以外は 404
 * ========================================================= */

import { errorResponse, isSafeStorageKey } from '../../_lib/http';
import type { Env } from '../../_lib/types';

const CACHE_CONTROL = 'public, max-age=3600';

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

export const onRequestGet: PagesFunction<Env, 'path'> = async ({ request, env, params }) => {
  return serve(request, env, params.path as string | string[] | undefined, false);
};

export const onRequestHead: PagesFunction<Env, 'path'> = async ({ request, env, params }) => {
  return serve(request, env, params.path as string | string[] | undefined, true);
};

async function serve(
  request: Request,
  env: Env,
  rawPath: string | string[] | undefined,
  headOnly: boolean
): Promise<Response> {
  if (!env || !env.BUCKET) return errorResponse(503, 'storage_not_configured');

  const key = Array.isArray(rawPath) ? rawPath.filter(Boolean).join('/') : (rawPath || '');
  if (!isSafeStorageKey(key)) return errorResponse(404, 'not_found');

  const meta = await env.BUCKET.head(key);
  if (!meta) return errorResponse(404, 'not_found');

  const headers = baseHeaders(key, meta);
  if (request.headers.get('if-none-match') === meta.httpEtag) {
    return new Response(null, { status: 304, headers });
  }

  const range = headOnly ? null : parseRange(request.headers.get('range'), meta.size);
  const object = await env.BUCKET.get(
    key,
    range ? { range: { offset: range.offset, length: range.length } } : undefined
  );
  if (!object) return errorResponse(404, 'not_found');

  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${meta.size}`);
    headers.set('content-length', String(range.length));
    return new Response(headOnly ? null : object.body, { status: 206, headers });
  }

  headers.set('content-length', String(meta.size));
  return new Response(headOnly ? null : object.body, { status: 200, headers });
}

function baseHeaders(key: string, meta: R2Object): Headers {
  const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  const headers = new Headers({
    'content-type': meta.httpMetadata?.contentType || CONTENT_TYPES[extension] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': CACHE_CONTROL,
    etag: meta.httpEtag,
  });
  if (meta.uploaded) headers.set('last-modified', meta.uploaded.toUTCString());
  return headers;
}

/** `bytes=start-end` / `bytes=start-` / `bytes=-suffix` に対応 */
function parseRange(header: string | null, size: number): { offset: number; length: number } | null {
  if (!header) return null;
  const matched = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!matched) return null;

  const [, rawStart, rawEnd] = matched;
  if (!rawStart && !rawEnd) return null;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    const offset = Math.max(0, size - suffixLength);
    return { offset, length: size - offset };
  }

  const offset = Number(rawStart);
  if (!Number.isFinite(offset) || offset < 0 || offset >= size) return null;

  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  if (!Number.isFinite(end) || end < offset) return null;

  return { offset, length: end - offset + 1 };
}
