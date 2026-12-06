#!/usr/bin/env node
/* =========================================================
 * /api/media の配信ヘッダ検証（音声に 304 を返さない）
 * ---------------------------------------------------------
 * `<audio>` は音声を Range 付きで取りに来る。CDN が「Range 付きの
 * 条件付き GET」に 304 を返すと本体が返らず、Chrome は
 * `net::ERR_HTTP2_PROTOCOL_ERROR` で再生を止める（2026-12 に実測）。
 *
 * そのため Functions 側は
 *   ・音声（mp3 等）には ETag / Last-Modified を付けない（＝再検証させない）
 *   ・Range 付きの要求には 304 を返さない（206 を返す）
 * という契約にしている。ここでは esbuild で Functions を 1 ファイルに
 * まとめ、R2 をスタブして実際の応答を確かめる。
 *
 *   npm run check:media
 * ========================================================= */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ENTRY = 'functions/api/media/[[path]].ts';
const OUT_DIR = '.tmp/check_media';
const OUTFILE = path.join(OUT_DIR, 'media-fn.mjs');

const SIZE = 4096;
const ETAG = '"e55568b015fc65064bf4b7d446b8d29d"';

mkdirSync(OUT_DIR, { recursive: true });
await build({
  entryPoints: [ENTRY],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: OUTFILE,
  logLevel: 'error',
});

const mod = await import(`${pathToFileURL(path.resolve(OUTFILE)).href}?t=${Date.now()}`);
const { onRequestGet, onRequestHead } = mod;

/** R2 のスタブ（head/get だけ） */
const env = {
  BUCKET: {
    async head(key) {
      return {
        key,
        size: SIZE,
        httpEtag: ETAG,
        uploaded: new Date('2026-12-07T07:00:00Z'),
        httpMetadata: { contentType: key.endsWith('.json') ? 'application/json' : 'audio/mpeg' },
      };
    },
    async get(key, options) {
      const length = options?.range ? options.range.length : SIZE;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(length));
          controller.close();
        },
      });
      return { key, size: SIZE, body, range: options?.range };
    },
  },
};

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

async function call(handler, pathParts, headers = {}) {
  const request = new Request(`https://kikimimi.lifewarelab.com/api/media/${pathParts.join('/')}`, {
    headers: { 'user-agent': 'check_media_headers', ...headers },
  });
  return handler({ request, env, params: { path: pathParts }, waitUntil: () => {} });
}

const AUDIO = ['audio', '2026-12-07T07:00.mp3'];
const META = ['meta', '2026-12-07T07:00.json'];

// --- 音声: 再検証させない（ETag を返さない） ---
let res = await call(onRequestGet, AUDIO);
check('音声 GET → 200', res.status === 200, `status=${res.status}`);
check('音声は ETag を返さない', res.headers.get('etag') === null, res.headers.get('etag'));
check('音声は Last-Modified を返さない', res.headers.get('last-modified') === null, res.headers.get('last-modified'));
check(
  '音声は immutable 付き Cache-Control',
  (res.headers.get('cache-control') || '').includes('immutable'),
  res.headers.get('cache-control')
);

// --- 音声: 古い ETag を掴んだブラウザが来ても 304 にしない ---
res = await call(onRequestGet, AUDIO, { 'if-none-match': ETAG });
check('音声 + If-None-Match → 200（304 にしない）', res.status === 200, `status=${res.status}`);
res = await call(onRequestGet, AUDIO, { 'if-none-match': ETAG, range: 'bytes=0-' });
check('音声 + If-None-Match + Range → 206', res.status === 206, `status=${res.status}`);
check('音声 206 に content-length', res.headers.get('content-length') === String(SIZE), res.headers.get('content-length'));
check(
  '音声 206 に content-range',
  res.headers.get('content-range') === `bytes 0-${SIZE - 1}/${SIZE}`,
  res.headers.get('content-range')
);

// --- 音声: 途中からのシーク（部分 Range） ---
res = await call(onRequestGet, AUDIO, { range: 'bytes=1000-1999' });
check('音声 部分 Range → 206', res.status === 206, `status=${res.status}`);
check(
  '音声 部分 Range の content-range',
  res.headers.get('content-range') === `bytes 1000-1999/${SIZE}`,
  res.headers.get('content-range')
);
check('音声 部分 Range の content-length', res.headers.get('content-length') === '1000', res.headers.get('content-length'));

// --- 音声: HEAD（メタ確認）は本文なしの 200 ---
res = await call(onRequestHead, AUDIO);
check('音声 HEAD → 200', res.status === 200, `status=${res.status}`);
check('音声 HEAD は ETag を返さない', res.headers.get('etag') === null, res.headers.get('etag'));

// --- JSON（字幕・台本）は従来どおり検証子あり = 304 で再取得を省く ---
res = await call(onRequestGet, META);
check('json は ETag を返す', res.headers.get('etag') === ETAG, res.headers.get('etag'));
check('json は Last-Modified を返す', !!res.headers.get('last-modified'));
res = await call(onRequestGet, META, { 'if-none-match': ETAG });
check('json + If-None-Match → 304', res.status === 304, `status=${res.status}`);
res = await call(onRequestGet, META, { 'if-none-match': ETAG, range: 'bytes=0-' });
check('json + If-None-Match + Range → 206（304 は返さない）', res.status === 206, `status=${res.status}`);

// --- 許可外プレフィックスは 404（従来どおり） ---
res = await call(onRequestGet, ['other', 'x.mp3']);
check('許可外プレフィックスは 404', res.status === 404, `status=${res.status}`);

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
