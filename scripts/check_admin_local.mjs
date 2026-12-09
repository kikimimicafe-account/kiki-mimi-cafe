#!/usr/bin/env node
/* =========================================================
 * 運用コンソールのローカル配信（scripts/admin_local.mjs）のセルフテスト
 * ---------------------------------------------------------
 * `/admin` は公開サイトに置かない（本番は 404）。手元の操作は
 * admin.bat → このスクリプトが 127.0.0.1 で配り、`/internal/*` を
 * 本番（または ADMIN_UPSTREAM）へ中継する。ここでは次を固定する。
 *
 *   - 設定の読み方（環境変数 > .dev.vars > .env、中継先の決め方）
 *   - Host / Origin / メソッドの門番（DNS リバインディング・CSRF まがいを止める）
 *   - 画面（tools/admin）と共通 JS（public/js/notice-time.js）を配る
 *   - 中継するのは `/internal/*` だけ（オープンプロキシにしない）
 *   - トークンはサーバー側で付け、画面（HTML）には出さない
 *     （`/local/status` は「読めているか・どこから読んだか」だけを返す＝画面は伏字）
 *   - 上流の CORS ヘッダを素通ししない
 *
 *   npm run check:admin:local
 * ========================================================= */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PORT,
  hostnameOf,
  injectProxyFlag,
  isLoopbackAddress,
  isLoopbackHostname,
  readLocalConfig,
  startAdminServer,
} from './admin_local.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}
const eq = (label, actual, expected) =>
  check(label, actual === expected, `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);

/** 子プロセス（admin_local.mjs 本体）を最後まで走らせる。
 * ここで spawnSync を使うと親のイベントループが止まり、同じプロセスで立てている
 * テスト用サーバーが子の問い合わせに応答できなくなる（＝二重起動の判定が狂う）。 */
function runChild(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 30000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/* --- 1. 判定ヘルパー --- */
eq('Host: 127.0.0.1:8789 → 127.0.0.1', hostnameOf('127.0.0.1:8789'), '127.0.0.1');
eq('Host: LOCALHOST:8789 → localhost', hostnameOf('LOCALHOST:8789'), 'localhost');
eq('Host: 空 → 空', hostnameOf(''), '');
check('ループバックのホスト名だけ通す', isLoopbackHostname('localhost') && isLoopbackHostname('127.0.0.1'));
check(
  '外部のホスト名は通さない',
  !isLoopbackHostname('example.com') && !isLoopbackHostname('kikimimi.lifewarelab.com') && !isLoopbackHostname('')
);
check(
  'IPv4 マップの接続元もループバック扱い',
  isLoopbackAddress('::ffff:127.0.0.1') && isLoopbackAddress('127.0.0.1')
);
check('外部の接続元は通さない', !isLoopbackAddress('203.0.113.5') && !isLoopbackAddress(''));

/* --- 2. 画面への差し込み（ローカル中継の印） --- */
const sampleHtml = '<script src="./js/notice-time.js"></script>\n  <script src="./js/admin.js"></script>';
const injected = injectProxyFlag(sampleHtml);
check(
  'admin.js の直前に local-proxy.js を差し込む',
  injected.includes('<script src="./js/local-proxy.js"></script>\n  <script src="./js/admin.js"></script>')
);
check('差し込みは 1 回だけ（二重に足さない）', injectProxyFlag(injected) === injected);
check('admin.js が無い HTML はそのまま', injectProxyFlag('<html></html>') === '<html></html>');

/* --- 3. 設定の読み方（環境変数 > .dev.vars > .env） --- */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-'));
fs.writeFileSync(path.join(tmpRoot, '.dev.vars'), 'INTERNAL_TOKEN=dev-token\n', 'utf8');
fs.writeFileSync(
  path.join(tmpRoot, '.env'),
  'INTERNAL_TOKEN=env-file-token\nADMIN_UPSTREAM=https://example.test\n',
  'utf8'
);
{
  const config = readLocalConfig({ root: tmpRoot, env: {} });
  eq('.dev.vars のトークンを .env より優先する', config.token, 'dev-token');
  eq('トークンの出どころを返す', config.tokenSource, '.dev.vars');
  eq('.env の ADMIN_UPSTREAM を使う', config.upstream, 'https://example.test');
  check('末尾スラッシュを落とす', !config.upstream.endsWith('/'), config.upstream);
  eq('既定ポート（8788 とは分ける）', config.port, DEFAULT_PORT);
  check('DEFAULT_PORT は 8788 ではない', DEFAULT_PORT !== 8788, String(DEFAULT_PORT));
}
{
  const config = readLocalConfig({ root: tmpRoot, env: { INTERNAL_TOKEN: 'shell-token' } });
  eq('環境変数が最優先', config.token, 'shell-token');
  eq('出どころは「環境変数」', config.tokenSource, '環境変数');
}
{
  const config = readLocalConfig({ root: tmpRoot, env: { ADMIN_LOCAL_PORT: '8790' } });
  eq('ADMIN_LOCAL_PORT で変えられる', config.port, 8790);
}
{
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-empty-'));
  const config = readLocalConfig({ root: emptyRoot, env: {} });
  eq('設定が無ければトークンは空', config.token, '');
  eq('中継先の既定は本番ホスト', config.upstream, 'https://kikimimi.lifewarelab.com');
  fs.rmSync(emptyRoot, { recursive: true, force: true });
}

/* --- 4. サーバーの振る舞い（上流はスタブ） --- */
/** 上流の代役（受け取った Authorization をそのまま記録する） */
const upstreamSeen = [];
const upstreamServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    upstreamSeen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || '',
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      // 上流が CORS を返しても、中継は素通ししない（画面の CSP を崩さない）
      'access-control-allow-origin': '*',
      'retry-after': '7',
      'x-upstream': 'stub',
    });
    res.end(JSON.stringify({ ok: true, slots: [], via: 'stub' }));
  });
});
await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstreamServer.address().port;

const admin = await startAdminServer({
  root: ROOT,
  port: 0,
  token: 'server-token',
  upstream: `http://127.0.0.1:${upstreamPort}`,
  log: () => {},
});

/** Host / Origin を自由に決めて 1 往復させる（fetch では Host を変えられない） */
function request(method, targetPath, { headers = {}, body = null, host = `127.0.0.1:${admin.port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: admin.port, method, path: targetPath, headers: { host, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 応答が返る前に切られる（413 の本文送出前）こともあるので、失敗も値として返す */
function requestSafe(method, targetPath, options) {
  return request(method, targetPath, options).catch((error) => ({
    status: undefined,
    headers: {},
    body: '',
    error: error && error.code ? error.code : String(error),
  }));
}

/* --- 4a. 画面（tools/admin）を配る --- */
{
  const page = await request('GET', '/');
  eq('画面（/）は 200', page.status, 200);
  check('画面のタイトルが運用コンソール', page.body.includes('<title>運用コンソール'), page.body.slice(0, 80));
  check('ローカル中継の印を差し込む', page.body.includes('./js/local-proxy.js'));
  check(
    'CSP は default-src none（ローカルでも緩めない）',
    (page.headers['content-security-policy'] || '').includes("default-src 'none'"),
    page.headers['content-security-policy']
  );
  check(
    'no-store・noindex で配る',
    (page.headers['cache-control'] || '').includes('no-store') &&
      (page.headers['x-robots-tag'] || '').includes('noindex')
  );
  check('referrer を送らない・nosniff', page.headers['referrer-policy'] === 'no-referrer' && page.headers['x-content-type-options'] === 'nosniff');
  check('トークンを画面に出さない', !page.body.includes('server-token'));
  for (const alias of ['/admin', '/admin/', '/admin.html']) {
    const response = await request('GET', alias);
    eq(`${alias} も同じ画面`, response.status, 200);
    check(`${alias} も同じ中身`, response.body.includes('<title>運用コンソール'));
  }
}
{
  const proxyFlag = await request('GET', '/js/local-proxy.js');
  eq('/js/local-proxy.js は 200', proxyFlag.status, 200);
  check('ADMIN_LOCAL_PROXY を true にする', proxyFlag.body.includes('window.ADMIN_LOCAL_PROXY = true'));
  check(
    'JS は no-store + nosniff',
    (proxyFlag.headers['cache-control'] || '').includes('no-store') &&
      proxyFlag.headers['x-content-type-options'] === 'nosniff'
  );

  const adminJs = await request('GET', '/js/admin.js');
  eq('/js/admin.js は 200（tools/admin を配る）', adminJs.status, 200);
  check('admin.js は JavaScript', (adminJs.headers['content-type'] || '').includes('javascript'));
  check('admin.js は画面そのものではない', !adminJs.body.includes('<!DOCTYPE'));

  const noticeTime = await request('GET', '/js/notice-time.js');
  eq('/js/notice-time.js は 200（公開サイトと共通）', noticeTime.status, 200);
  check('notice-time.js は JavaScript', (noticeTime.headers['content-type'] || '').includes('javascript'));

  eq('favicon は公開サイトのもの', (await request('GET', '/favicon.ico')).status, 200);
}
/* --- 4a-2. 伏字表示用の /local/status（値は返さない） --- */
{
  const status = await request('GET', '/local/status');
  eq('/local/status は 200', status.status, 200);
  check('JSON で返す', (status.headers['content-type'] || '').includes('application/json'));
  check('no-store で返す', (status.headers['cache-control'] || '').includes('no-store'));
  const parsed = JSON.parse(status.body);
  eq('トークンを読めているかだけ返す', parsed.tokenConfigured, true);
  check(
    '読み込み元を返す（画面は伏字＋ここだけ出す）',
    typeof parsed.tokenSource === 'string' && parsed.tokenSource.length > 0,
    parsed.tokenSource
  );
  check('トークンの値は返さない', !status.body.includes('server-token'), status.body);
  check('トークンの桁数も分からない（伏字は固定長）', !/eyJ|Bearer/.test(status.body), status.body);
  check(
    '起動先（プレイヤー）の URL も返す（デバッグタブの既定）',
    typeof parsed.playerOrigin === 'string' && /^https?:\/\/[^/]+$/.test(parsed.playerOrigin),
    parsed.playerOrigin
  );
}
{
  // 設定ファイル由来（.dev.vars）と未設定のときの返し方
  const fromDevVars = await startAdminServer({
    root: tmpRoot,
    port: 0,
    config: readLocalConfig({ root: tmpRoot, env: {} }),
    upstream: 'http://127.0.0.1:9',
    log: () => {},
  });
  const devVarsStatus = await fetch(`http://127.0.0.1:${fromDevVars.port}/local/status`).then((res) => res.json());
  eq('.dev.vars から読んだことを返す', devVarsStatus.tokenSource, '.dev.vars');
  eq('起動先は中継先（画面のデバッグタブの既定）', devVarsStatus.playerOrigin, 'http://127.0.0.1:9');
  check('.dev.vars の値も返さない', !JSON.stringify(devVarsStatus).includes('dev-token'));
  await fromDevVars.close();

  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-empty-status-'));
  const noToken = await startAdminServer({
    root: emptyRoot,
    port: 0,
    config: readLocalConfig({ root: emptyRoot, env: {} }),
    upstream: 'http://127.0.0.1:9',
    log: () => {},
  });
  const noTokenStatus = await fetch(`http://127.0.0.1:${noToken.port}/local/status`).then((res) => res.json());
  eq('未設定なら tokenConfigured=false', noTokenStatus.tokenConfigured, false);
  eq('未設定なら読み込み元は空', noTokenStatus.tokenSource, '');
  await noToken.close();
  fs.rmSync(emptyRoot, { recursive: true, force: true });
}
{
  eq('HEAD は本文を返さない', (await request('HEAD', '/')).body, '');
  eq('OPTIONS は 405', (await request('OPTIONS', '/internal/admin')).status, 405);
  eq('PUT は 405', (await request('PUT', '/')).status, 405);
  eq('POST / は 405（画面は読むだけ）', (await request('POST', '/')).status, 405);
}
/* --- 4b. 門番（Host / Origin） --- */
{
  const badHost = await request('GET', '/', { host: 'evil.example' });
  eq('Host が外部なら 421（DNS リバインディング対策）', badHost.status, 421);
  check('421 の理由は host_not_allowed', badHost.body.includes('host_not_allowed'), badHost.body);

  const badOrigin = await request('GET', '/internal/admin', { headers: { origin: 'http://evil.example' } });
  eq('Origin が外部なら 403', badOrigin.status, 403);
  check('403 の理由は forbidden_origin', badOrigin.body.includes('forbidden_origin'), badOrigin.body);

  const sameOrigin = await request('GET', '/internal/admin', {
    headers: { origin: `http://127.0.0.1:${admin.port}` },
  });
  eq('同じオリジンなら通す', sameOrigin.status, 200);
  check(
    'CORS ヘッダは返さない（プリフライトも受けない）',
    !Object.keys(sameOrigin.headers).some((name) => name.startsWith('access-control-')),
    Object.keys(sameOrigin.headers).join(',')
  );
}

/* --- 4c. 中継（/internal/* だけ・トークンはサーバー側で付ける） --- */
{
  upstreamSeen.length = 0;
  const proxied = await request('GET', '/internal/admin');
  eq('中継は 200', proxied.status, 200);
  eq('上流に 1 回だけ届く', upstreamSeen.length, 1);
  eq('上流の Authorization はサーバー側のトークン', upstreamSeen[0].authorization, 'Bearer server-token');
  check('上流の本文をそのまま返す', proxied.body.includes('"via":"stub"'), proxied.body);
  check('上流の CORS ヘッダは落とす', !proxied.headers['access-control-allow-origin']);
  check('上流の独自ヘッダも落とす', !proxied.headers['x-upstream']);
  eq('Retry-After は通す', proxied.headers['retry-after'], '7');
  check('中継の応答も no-store', (proxied.headers['cache-control'] || '').includes('no-store'));

  upstreamSeen.length = 0;
  await request('GET', '/internal/admin', { headers: { authorization: 'Bearer hand-token' } });
  eq('画面がトークンを指定したらそちらを優先', upstreamSeen[0].authorization, 'Bearer hand-token');

  upstreamSeen.length = 0;
  await request('POST', '/internal/admin', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'maintenance', mode: 'off' }),
  });
  eq('POST のメソッドを保つ', upstreamSeen[0].method, 'POST');
  check('POST の本文も中継する', upstreamSeen[0].body.includes('"mode":"off"'), upstreamSeen[0].body);

  upstreamSeen.length = 0;
  await request('GET', '/internal/admin?slots=1');
  eq('クエリも中継する', upstreamSeen[0].url, '/internal/admin?slots=1');
}

/* --- 4d. 中継しないもの（オープンプロキシにしない） --- */
{
  eq('/etc/passwd は 404', (await request('GET', '/etc/passwd')).status, 404);
  eq('公開 API（/api/*）は配らない', (await request('GET', '/api/current')).status, 404);
  eq('/internal 直下（末尾スラッシュ無し）は中継しない', (await request('GET', '/internal')).status, 404);
  upstreamSeen.length = 0;
  const big = await requestSafe('POST', '/internal/admin', {
    headers: { 'content-type': 'application/json' },
    body: 'x'.repeat(1024 * 1024 + 10),
  });
  check(
    '1MB を超える本文は中継しない（413 か切断）',
    big.status === 413 || big.status === undefined,
    `${big.status} ${big.error || ''}`
  );
  eq('上限超過の本文は上流へ流さない', upstreamSeen.length, 0);
}

/* --- 4e. トークン未設定なら中継しない（fail-closed） --- */
{
  const noToken = await startAdminServer({
    root: ROOT,
    port: 0,
    token: '',
    upstream: `http://127.0.0.1:${upstreamPort}`,
    log: () => {},
  });
  const call = (headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: noToken.port, method: 'GET', path: '/internal/admin', headers },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  eq('トークンも画面の指定も無ければ 503', (await call()).status, 503);
  check('理由は local_token_missing', (await call()).body.includes('local_token_missing'));
  eq('画面がトークンを出せば 200', (await call({ authorization: 'Bearer hand-token' })).status, 200);
  eq('トークンの有無を tokenLoaded で返す', noToken.tokenLoaded, false);
  await noToken.close();
}

/* --- 4f. 中継先に届かないとき（原因を切り分けられる 502） --- */
{
  const unreachable = await startAdminServer({
    root: ROOT,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:1',
    log: () => {},
  });
  const response = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: unreachable.port, method: 'GET', path: '/internal/admin' },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end();
  });
  eq('中継先に届かなければ 502', response.status, 502);
  check('理由は upstream_unreachable', response.body.includes('upstream_unreachable'), response.body);
  await unreachable.close();
}

/* --- 4z. デバッグ（収録）のローカル実行は中継しない --- */
{
  upstreamSeen.length = 0;
  const notAllowed = await request('GET', '/local/debug/scenario');
  eq('デバッグの台本は GET を受けない', notAllowed.status, 405);
  check('POST だけを受ける', String(notAllowed.headers.allow || '').includes('POST'), notAllowed.headers.allow);

  const broken = await request('POST', '/local/debug/scenario', {
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  eq('壊れた JSON は 400', broken.status, 400);
  check('理由は invalid_json', broken.body.includes('invalid_json'), broken.body);

  const empty = await request('POST', '/local/debug/voice', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  eq('空の台本は 400', empty.status, 400);
  check('理由は missing_text', empty.body.includes('missing_text'), empty.body);
  eq('デバッグの実行は中継先へ流さない', upstreamSeen.length, 0);
}

/* --- 4h. 二重起動（前のウィンドウを閉じ忘れ）はエラーにしない --- */
{
  let code = '';
  try {
    await startAdminServer({
      root: ROOT,
      port: admin.port,
      token: 'server-token',
      upstream: `http://127.0.0.1:${upstreamPort}`,
      log: () => {},
    });
  } catch (error) {
    code = String((error && error.code) || error);
  }
  eq('使用中のポートは EADDRINUSE で返る', code, 'EADDRINUSE');

  // 実際に起動を試みる（--open は付けない＝ブラウザは開かない）。
  // 「既に起動しています」と言って 0 で終わること（ダブルクリックし直しても失敗に見えない）。
  const busy = await runChild([
    path.join(ROOT, 'scripts', 'admin_local.mjs'),
    '--port',
    String(admin.port),
  ]);
  eq('使用中のポートでも終了コードは 0', busy.status, 0);
  check(
    '既に起動していることを伝える（エラーにしない）',
    /既に起動しています/.test(String(busy.stdout || '')),
    String(busy.stderr || '')
  );
  check(
    'そのまま使える URL を出す',
    String(busy.stdout || '').includes(`http://127.0.0.1:${admin.port}/`),
    String(busy.stdout || '')
  );
}

/* --- 4i. ポートを掴んでいるのが別のアプリなら、URL は開かず終了コード 1 --- */
{
  const other = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  const otherPort = other.address().port;
  const run = await runChild([
    path.join(ROOT, 'scripts', 'admin_local.mjs'),
    '--port',
    String(otherPort),
  ]);
  await new Promise((resolve) => other.close(resolve));
  eq('別のアプリが使っているポートは終了コード 1', run.status, 1);
  check(
    '運用コンソールではないと伝える',
    /別のアプリが使っています/.test(String(run.stdout || '')),
    String(run.stderr || '')
  );
}

/* --- 5. 後片付け --- */
await admin.close();
await new Promise((resolve) => upstreamServer.close(resolve));
fs.rmSync(tmpRoot, { recursive: true, force: true });

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nadmin local checks passed');


