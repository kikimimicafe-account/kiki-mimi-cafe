/* =========================================================
 * GET /api/media/[[path]]
 * ---------------------------------------------------------
 * R2（非公開バケット）から音声・メタ JSON を同一オリジンで配信する。
 * ・Range リクエスト対応（シーク再生用）
 * ・ETag / Cache-Control による再取得抑制
 *   ただし音声（mp3 等）は ETag / Last-Modified を返さない。
 *   メディア要素は Range 付きで取りに来るため、CDN が条件付き要求へ 304 を返すと
 *   `<audio>` が本体を受け取れず ERR_HTTP2_PROTOCOL_ERROR で止まる（詳細は CACHE_CONTROL_MEDIA）。
 * ・許可プレフィックス（audio / meta / logs / sponsors）以外は 404
 *
 * 過剰アクセス対策（L1 防御）:
 *   「全体を返す」リクエスト（Range なし / bytes=0- / 末尾まで）は
 *   Cache API（＝データセンター単位のエッジキャッシュ）へ丸ごと保存し、
 *   2 回目以降は R2 を読まずに返す。部分 Range（シーク）はメモリを
 *   使わないよう、これまで通り R2 の部分読み出しへ流す。
 * ========================================================= */

import { cacheKeyRequest, edgeCache } from '../../_lib/edge-cache';
import { errorResponse, isSafeStorageKey } from '../../_lib/http';
import type { Env } from '../../_lib/types';

const CACHE_CONTROL = 'public, max-age=3600';
/**
 * 音声（`<audio>` が直接読む mp3）用のキャッシュ指定。
 * `immutable` を付けると max-age の間はブラウザが再検証しない。
 *
 * `immutable` と下の「検証子を返さない」が要点:
 * メディア要素は Range 付きで取りに来るが、CDN は Range 付きの条件付き GET にも
 * 304 を返すことがある（範囲要求に 304 は仕様違反で、本来は 206）。
 * 304 を受け取った `<audio>` は本体を得られず
 * `net::ERR_HTTP2_PROTOCOL_ERROR` で再生を止めてしまう。
 * ETag / Last-Modified を返さなければ再検証自体が起きない。
 */
const CACHE_CONTROL_MEDIA = 'public, max-age=3600, immutable';
/** エッジキャッシュに載せる上限（1 時間 64kbps モノラル ≒ 29MB） */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;

/** `<audio>` が直接読む拡張子（検証子を付けない対象） */
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'wav']);

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

interface ServeArgs {
  request: Request;
  env: Env;
  rawPath: string | string[] | undefined;
  headOnly: boolean;
  /** `context.waitUntil`（キャッシュ書き込みをレスポンス後に回す） */
  waitUntil: (promise: Promise<unknown>) => void;
}

export const onRequestGet: PagesFunction<Env, 'path'> = async ({ request, env, params, waitUntil }) => {
  return serve({ request, env, rawPath: params.path, headOnly: false, waitUntil });
};

export const onRequestHead: PagesFunction<Env, 'path'> = async ({ request, env, params, waitUntil }) => {
  return serve({ request, env, rawPath: params.path, headOnly: true, waitUntil });
};

async function serve({ request, env, rawPath, headOnly, waitUntil }: ServeArgs): Promise<Response> {
  if (!env || !env.BUCKET) return errorResponse(503, 'storage_not_configured');

  const key = Array.isArray(rawPath) ? rawPath.filter(Boolean).join('/') : (rawPath || '');
  if (!isSafeStorageKey(key)) return errorResponse(404, 'not_found');

  const meta = await env.BUCKET.head(key);
  if (!meta) return errorResponse(404, 'not_found');

  const isAudio = AUDIO_EXTENSIONS.has(extensionOf(key));
  const headers = baseHeaders(key, meta, isAudio);
  const rangeHeader = request.headers.get('range');

  // 音声は検証子（ETag / Last-Modified）を返さないので原理的に 304 にならない。
  // 加えて、Range 付きの要求に 304 を返すのは仕様違反（本体が要るのに空を返す）なので、
  // 万一クライアントが古い ETag を送ってきても 206 を返す。
  if (!isAudio && !rangeHeader && request.headers.get('if-none-match') === meta.httpEtag) {
    return new Response(null, { status: 304, headers });
  }

  const range = headOnly ? null : parseRange(rangeHeader, meta.size);
  // 全体を返すリクエストだけをキャッシュ対象にする
  const wholeFile = range === null || (range.offset === 0 && range.length >= meta.size);

  const cache = headOnly ? null : edgeCache();
  const cacheKey = cache ? cacheKeyRequest(key) : null;

  if (cache && cacheKey && wholeFile) {
    const cached = await cache.match(cacheKey);
    if (cached) return fromCache(cached, { headOnly, ranged: range !== null, size: meta.size, headers });
  }

  const object = await env.BUCKET.get(
    key,
    range && !wholeFile ? { range: { offset: range.offset, length: range.length } } : undefined
  );
  if (!object) return errorResponse(404, 'not_found');

  // 部分 Range（シーク）: R2 の部分読み出しをそのまま流す
  if (range && !wholeFile) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${meta.size}`);
    headers.set('content-length', String(range.length));
    headers.set('x-edge-cache', cache ? 'bypass' : 'off');
    return new Response(headOnly ? null : object.body, { status: 206, headers });
  }

  headers.set('content-length', String(meta.size));

  // レスポンス後にエッジキャッシュへ入れる（クライアントを待たせない）
  if (cache && cacheKey && !headOnly && object.body && meta.size <= MAX_CACHE_BYTES) {
    const [forClient, forCache] = object.body.tee();
    waitUntil(
      cache
        .put(cacheKey, new Response(forCache, { status: 200, headers: cacheFriendlyHeaders(headers) }))
        .catch(() => undefined)
    );
    headers.set('x-edge-cache', 'miss');
    if (range) headers.set('content-range', `bytes 0-${meta.size - 1}/${meta.size}`);
    return new Response(forClient, { status: range ? 206 : 200, headers });
  }

  headers.set('x-edge-cache', 'off');
  if (range) headers.set('content-range', `bytes 0-${meta.size - 1}/${meta.size}`);
  return new Response(headOnly ? null : object.body, { status: range ? 206 : 200, headers });
}

interface CacheView {
  headOnly: boolean;
  /** クライアントが Range を付けてきたか（全体要求なら 206 で返す） */
  ranged: boolean;
  size: number;
  /** R2 メタデータ由来のヘッダ（content-type / etag / last-modified など） */
  headers: Headers;
}

/** キャッシュ済みの完全なボディから返す（R2 へは行かない） */
function fromCache(cached: Response, { headOnly, ranged, size, headers }: CacheView): Response {
  const total = Number(cached.headers.get('content-length') ?? '') || size;
  const outHeaders = new Headers(headers);
  outHeaders.set('content-length', String(total));
  outHeaders.set('x-edge-cache', 'hit');
  if (ranged) {
    outHeaders.set('content-range', `bytes 0-${total - 1}/${total}`);
    return new Response(headOnly ? null : cached.body, { status: 206, headers: outHeaders });
  }
  return new Response(headOnly ? null : cached.body, { status: 200, headers: outHeaders });
}

/** キャッシュへ入れる用のヘッダ（Range 用の差分ヘッダは落とす） */
function cacheFriendlyHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  headers.delete('content-range');
  headers.delete('x-edge-cache');
  if (!headers.get('cache-control')) headers.set('cache-control', CACHE_CONTROL);
  return headers;
}

/**
 * R2 のメタデータから共通ヘッダを作る。
 * `isAudio` のときは ETag / Last-Modified を付けない（304 を起こさないため）。
 * 代わりに `immutable` を付けて、ブラウザが max-age の間に再検証しないようにする。
 */
function baseHeaders(key: string, meta: R2Object, isAudio: boolean): Headers {
  const headers = new Headers({
    'content-type': meta.httpMetadata?.contentType || CONTENT_TYPES[extensionOf(key)] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': isAudio ? CACHE_CONTROL_MEDIA : CACHE_CONTROL,
  });
  if (!isAudio) {
    headers.set('etag', meta.httpEtag);
    if (meta.uploaded) headers.set('last-modified', meta.uploaded.toUTCString());
  }
  return headers;
}

/** 拡張子（小文字）を取り出す */
function extensionOf(key: string): string {
  return key.slice(key.lastIndexOf('.') + 1).toLowerCase();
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
