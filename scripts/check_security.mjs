#!/usr/bin/env node
/* =========================================================
 * ミドルウェア（functions/_middleware.ts）のセルフテスト
 * ---------------------------------------------------------
 * `/admin` は「画面は公開・データはトークン必須」なので、画面側の
 * 守り（CSP / referrer / no-store / 権限 API）が本当に付いているかを
 * 実際のハンドラを呼んで確かめる。あわせて L3 防御（レート制限）と
 * `_headers` との二重指定（カンマ連結で CSP が壊れる）も見る。
 *
 *   npm run check:security
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'security');

execSync(
  `npx tsc functions/_middleware.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequest } = require(path.join(OUT, '_middleware.js'));

/* ---------------------------------------------------------
 * テスト用の env とリクエスト
 * ------------------------------------------------------- */
const PROD = 'kikimimi.lifewarelab.com';
const prodEnv = { PRODUCTION_HOST: PROD };
let failed = 0;

function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

/**
 * 1 往復させる。`next` の応答は Pages の静的アセット相当
 * （`public/_headers` の CSP / no-store が既に付いた状態）にして、
 * ミドルウェアが **上書き**できるかを見る。
 */
async function call(pathname, { host = PROD, ip = '203.0.113.10', method = 'GET', staticAsset = false } = {}) {
  const request = new Request(`https://${host}${pathname}`, {
    method,
    headers: { 'cf-connecting-ip': ip },
  });
  const response = await onRequest({
    request,
    env: prodEnv,
    next: async () =>
      new Response(staticAsset ? '<!DOCTYPE html>' : 'ok', {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          // Pages の _headers が付けるもの（/* の frame-ancestors と /admin の no-store）
          'content-security-policy': "frame-ancestors 'none'",
          'cache-control': 'no-store',
        },
      }),
  });
  return { response, text: await response.text() };
}

/* --- 1. /admin は厳しめの CSP で配る --- */
for (const pathname of ['/admin', '/admin/', '/admin.html']) {
  const { response, text } = await call(pathname, { staticAsset: true });
  const csp = response.headers.get('content-security-policy') || '';
  check(`${pathname} が 200 のまま`, response.status === 200, `status=${response.status}`);
  check(`${pathname} の本文が消えない`, text.startsWith('<!DOCTYPE html>'), text.slice(0, 20));
  check(
    `${pathname} の CSP は default-src none / script-src self`,
    csp.includes("default-src 'none'") && csp.includes("script-src 'self'"),
    csp || '(無し)'
  );
  check(
    `${pathname} の CSP に外部オリジンを許さない`,
    !/https?:\/\//.test(csp),
    csp
  );
  check(
    `${pathname} の CSP は 1 本（カンマ連結していない）`,
    !csp.includes(', ') && csp.split(';').length >= 8,
    csp
  );
  check(
    `${pathname} は referrer を送らない`,
    response.headers.get('referrer-policy') === 'no-referrer',
    response.headers.get('referrer-policy') || '(無し)'
  );
  check(
    `${pathname} はキャッシュされない`,
    (response.headers.get('cache-control') || '').includes('no-store'),
    response.headers.get('cache-control') || '(無し)'
  );
  check(
    `${pathname} は権限 API を閉じる`,
    (response.headers.get('permissions-policy') || '').includes('camera=()'),
    response.headers.get('permissions-policy') || '(無し)'
  );
  check(
    `${pathname} に nosniff / X-Frame-Options`,
    response.headers.get('x-content-type-options') === 'nosniff' &&
      response.headers.get('x-frame-options') === 'DENY'
  );
  check(
    `${pathname}（本番ホストでも）noindex を付ける`,
    (response.headers.get('x-robots-tag') || '').includes('noindex'),
    response.headers.get('x-robots-tag') || '(無し)'
  );
}

/* --- 2. プレイヤー側のヘッダは今までどおり（外部 CDN・フォントを壊さない） --- */
{
  const { response, text } = await call('/', { staticAsset: true });
  check('プレイヤー（/）が 200 のまま', response.status === 200 && text.startsWith('<!DOCTYPE'));
  check(
    'プレイヤー（/）の CSP は frame-ancestors だけ（Tailwind CDN を塞がない）',
    response.headers.get('content-security-policy') === "frame-ancestors 'none'",
    response.headers.get('content-security-policy') || '(無し)'
  );
  check(
    'プレイヤー（/）の Referrer-Policy は既定のまま',
    response.headers.get('referrer-policy') === 'strict-origin-when-cross-origin',
    response.headers.get('referrer-policy') || '(無し)'
  );
}

/* --- 3. 本番以外のホストは noindex（クローズドテストの安全策） --- */
{
  const { response } = await call('/admin', {
    host: 'closed-test.kiki-mimi-cafe.pages.dev',
    staticAsset: true,
  });
  check(
    'プレビュー URL の /admin は noindex',
    (response.headers.get('x-robots-tag') || '').includes('noindex'),
    response.headers.get('x-robots-tag') || '(無し)'
  );
  const csp = response.headers.get('content-security-policy') || '';
  check(
    'プレビュー URL でも /admin の CSP は同じ',
    csp.includes("default-src 'none'"),
    csp || '(無し)'
  );
}

/* --- 4. 204 は本文を持たない（Pages の 304 などを壊さない） --- */
{
  const request = new Request(`https://${PROD}/favicon.ico`, {
    headers: { 'cf-connecting-ip': '203.0.113.11' },
  });
  const response = await onRequest({
    request,
    env: prodEnv,
    next: async () => new Response(null, { status: 204 }),
  });
  check('204 は本文なしで返す', response.status === 204 && response.body === null);
}

/* --- 5. /internal/* の連打はアプリ側の 429（IP ごと） --- */
{
  let last = null;
  // `/internal/admin` の上限は 60 回/分（_lib/ratelimit.ts）。61 回目で 429。
  for (let i = 0; i < 65; i += 1) {
    last = await call('/internal/admin', { ip: '198.51.100.7' });
  }
  check(
    '61 回目以降の /internal/* は 429',
    last.response.status === 429,
    `status=${last.response.status}`
  );
  check(
    '429 は JSON + Retry-After（WAF の HTML ではない）',
    last.text.includes('rate_limited') && Boolean(last.response.headers.get('retry-after')),
    `${last.text.slice(0, 40)} / retry-after=${last.response.headers.get('retry-after') || '(無し)'}`
  );
  const { response } = await call('/internal/admin', { ip: '198.51.100.8' });
  check('別 IP は巻き添えにならない', response.status !== 429, `status=${response.status}`);
}

/* --- 6. 巨大ボディは本文を読む前に 413 --- */
{
  const request = {
    url: `https://${PROD}/internal/save-script`,
    method: 'POST',
    headers: new Headers({ 'cf-connecting-ip': '198.51.100.9', 'content-length': '2000000' }),
  };
  const response = await onRequest({ request, env: prodEnv, next: async () => new Response('ok') });
  check('/internal/* の 2MB は 413', response.status === 413, `status=${response.status}`);
}

/* --- 7. _headers と二重に CSP を書かない（Pages はカンマで連結する） --- */
{
  const headersFile = fs
    .readFileSync(path.join(ROOT, 'public', '_headers'), 'utf8')
    .replace(/\r\n/g, '\n');
  const blocks = headersFile.split(/\n\n+/);
  // ブロックはコメント行から始まることがあるので、行単位で URL を探す
  const adminBlocks = blocks.filter((block) => {
    const lines = block.split('\n').map((line) => line.trim());
    return lines.includes('/admin') || lines.includes('/admin.html');
  });
  check('_headers に /admin のブロックがある', adminBlocks.length === 2, `${adminBlocks.length} 個`);
  check(
    '_headers の /admin には CSP を書かない（ミドルウェアが上書きする）',
    adminBlocks.every((block) => !/content-security-policy/i.test(block))
  );
  const siteWide = blocks.find((block) => block.split('\n')[0].trim() === '/*') || '';
  check(
    'サイト全体の CSP は frame-ancestors だけ（プレイヤーを壊さない）',
    /Content-Security-Policy: frame-ancestors 'none'/.test(siteWide),
    siteWide.replace(/\n/g, ' / ')
  );
}

/* --- 8. 別オリジンの画面（ローカルの HTML・Electron）からは叩けない ---
 * CORS ヘッダを返さないので、`file://` や `http://127.0.0.1:xxxx` のページから
 * `/internal/*` を fetch しても読めない（JSON の POST はプリフライトで止まる）。
 * ここが崩れると「URL を知った人がトークンを総当たりできる」状態になるため、
 * 応答ヘッダとソースの両方で固定しておく。 */
{
  const { response } = await call('/internal/admin', { ip: '203.0.113.30' });
  const corsHeaders = [...response.headers.keys()].filter((name) =>
    name.toLowerCase().startsWith('access-control-')
  );
  check(
    'ミドルウェアは CORS ヘッダを付け足さない',
    corsHeaders.length === 0,
    corsHeaders.join(', ') || '(無し)'
  );

  const sourceFiles = fs
    .readdirSync(path.join(ROOT, 'functions'), { recursive: true })
    .map((file) => String(file).replace(/\\/g, '/'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => path.join(ROOT, 'functions', file));
  const read = (file) => fs.readFileSync(file, 'utf8');
  const withCors = sourceFiles.filter((file) => /access-control/i.test(read(file)));
  check(
    'functions に Access-Control-* を書かない（別オリジンから読めなくする）',
    withCors.length === 0,
    withCors.map((file) => path.relative(ROOT, file)).join(', ') || '(無し)'
  );
  const withPreflight = sourceFiles.filter((file) => /onRequestOptions/.test(read(file)));
  check(
    'functions に OPTIONS（プリフライト）応答を置かない',
    withPreflight.length === 0,
    withPreflight.map((file) => path.relative(ROOT, file)).join(', ') || '(無し)'
  );
  const headersFile = read(path.join(ROOT, 'public', '_headers'));
  check(
    'public/_headers に Access-Control-* を書かない',
    !/access-control/i.test(headersFile)
  );
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nsecurity checks passed');
