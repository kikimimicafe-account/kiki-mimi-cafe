#!/usr/bin/env node
/* =========================================================
 * ミドルウェア（functions/_middleware.ts）のセルフテスト
 * ---------------------------------------------------------
 * `/admin` は **公開しない**（画面は tools/admin/ にあり、本番・プレビューは
 * ミドルウェアが 404 で返す）。ここでは実際のハンドラを呼んで、
 *   - 本番・プレビューの /admin が 404（fail-closed）で、静的アセットへ届かない
 *   - ローカル（localhost / 127.0.0.1）は素通しし、noindex だけ付く
 *   - プレイヤー（/）のヘッダを壊していない
 *   - L3 防御（レート制限・413）と CORS を足していない
 *   - `_headers` に /admin のブロック（配らないものの守り）を残していない
 * を確かめる。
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

/** `next()`（＝静的アセット配信）に到達した回数。404 で止まっているかを見る */
let nextCalls = 0;

/**
 * 1 往復させる。`next` の応答は Pages の静的アセット相当
 * （`public/_headers` の CSP / no-store が既に付いた状態）にして、
 * ミドルウェアが **上書き**できるかを見る。
 */
async function call(pathname, { host = PROD, ip = '203.0.113.10', method = 'GET', staticAsset = false } = {}) {
  nextCalls = 0;
  const request = new Request(`https://${host}${pathname}`, {
    method,
    headers: { 'cf-connecting-ip': ip },
  });
  const response = await onRequest({
    request,
    env: prodEnv,
    next: async () => {
      nextCalls += 1;
      return new Response(staticAsset ? '<!DOCTYPE html>' : 'ok', {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          // Pages の _headers が付けるもの（/* の frame-ancestors と /admin の no-store）
          'content-security-policy': "frame-ancestors 'none'",
          'cache-control': 'no-store',
        },
      });
    },
  });
  return { response, text: await response.text() };
}

/* --- 1. 本番の /admin は存在しない（404・fail-closed） --- */
for (const pathname of ['/admin', '/admin/', '/admin.html']) {
  const { response, text } = await call(pathname, { staticAsset: true });
  check(`${pathname} は 404（画面を配らない）`, response.status === 404, `status=${response.status}`);
  check(`${pathname} は静的アセットまで届かない`, nextCalls === 0, `next()=${nextCalls} 回`);
  check(
    `${pathname} の 404 は JSON（not_found）`,
    text === '{"ok":false,"error":"not_found"}',
    text.slice(0, 60)
  );
  check(
    `${pathname} の 404 にも noindex（本番ホストでも）`,
    (response.headers.get('x-robots-tag') || '').includes('noindex'),
    response.headers.get('x-robots-tag') || '(無し)'
  );
  check(
    `${pathname} の 404 はキャッシュされない`,
    (response.headers.get('cache-control') || '').includes('no-store'),
    response.headers.get('cache-control') || '(無し)'
  );
  check(
    `${pathname} の 404 にも nosniff / X-Frame-Options / referrer`,
    response.headers.get('x-content-type-options') === 'nosniff' &&
      response.headers.get('x-frame-options') === 'DENY' &&
      response.headers.get('referrer-policy') === 'strict-origin-when-cross-origin',
    `${response.headers.get('x-content-type-options')} / ${response.headers.get('x-frame-options')} / ${response.headers.get('referrer-policy')}`
  );
  check(
    `${pathname} の 404 は JSON なので画面用の CSP を盛らない`,
    !(response.headers.get('content-security-policy') || '').includes("default-src 'none'"),
    response.headers.get('content-security-policy') || '(無し)'
  );
}

/* --- 1b. ローカルは素通し（開発中の確認を妨げない・noindex だけ付く） --- */
for (const host of ['localhost', '127.0.0.1']) {
  const { response, text } = await call('/admin', { host, staticAsset: true });
  check(
    `${host} の /admin は 404 にしない（素通し）`,
    response.status === 200 && nextCalls === 1,
    `status=${response.status} next()=${nextCalls}`
  );
  check(`${host} の /admin の本文は消えない`, text.startsWith('<!DOCTYPE html>'), text.slice(0, 20));
  check(
    `${host} の /admin も noindex`,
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

/* --- 3. プレビュー URL（*.pages.dev）も本番と同じ扱い（404 + noindex） --- */
{
  const { response, text } = await call('/admin', {
    host: 'closed-test.kiki-mimi-cafe.pages.dev',
    staticAsset: true,
  });
  check('プレビュー URL の /admin は 404', response.status === 404, `status=${response.status}`);
  check('プレビュー URL の /admin は静的アセットに届かない', nextCalls === 0, `next()=${nextCalls} 回`);
  check('プレビュー URL でも本文は JSON（画面を漏らさない）', text.includes('not_found'), text.slice(0, 60));
  check(
    'プレビュー URL の /admin は noindex',
    (response.headers.get('x-robots-tag') || '').includes('noindex'),
    response.headers.get('x-robots-tag') || '(無し)'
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

/* --- 7. _headers に「配らないもの」の守りを残さない --- */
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
  check(
    '_headers に /admin のブロックを置かない（配らないファイルのヘッダは意味がない）',
    adminBlocks.length === 0,
    `${adminBlocks.length} 個`
  );
  check(
    'その理由が _headers に書いてある（公開しない・middleware が 404）',
    /運用コンソール（\/admin）は公開しない/.test(headersFile) && /404/.test(headersFile)
  );
  check(
    '_headers に画面用の CSP を書かない（プレイヤーの CSP は 1 本だけ）',
    !/default-src 'none'/.test(headersFile)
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
