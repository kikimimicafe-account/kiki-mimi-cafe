#!/usr/bin/env node
/* =========================================================
 * 運用コンソールのローカル配信（admin_local.mjs）
 * ---------------------------------------------------------
 * `/admin` は **ローカル専用**。公開サイト（public/）には置かない。
 * このスクリプトが 127.0.0.1 だけで配り、`/internal/*` は
 * 本番（または ADMIN_UPSTREAM）へ中継する。
 *
 *   ・画面     : tools/admin/admin.html（＋ tools/admin/admin.js）
 *   ・共通 JS  : public/js/notice-time.js
 *   ・本番 API : https://<PRODUCTION_HOST>/internal/*（Bearer はサーバー側で付ける）
 *
 * 守り（ローカルでも緩めない）:
 *   1) 127.0.0.1 にだけ bind（LAN から届かない）
 *   2) Host ヘッダがループバック以外なら 421（DNS リバインディング対策）
 *   3) Origin が別オリジンなら 403（他サイトのページから叩かせない）
 *   4) OPTIONS（プリフライト）は 405・Access-Control-* は一切返さない
 *   5) 中継するのは `/internal/*` だけ（オープンプロキシにしない）
 *   6) トークンは .dev.vars / .env から読み、画面（HTML/JS）には出さない
 *      ※ 画面が Authorization を付けた場合はそちらを優先（手元の別トークンで試せる）
 *   7) `/local/status` は「読めているか・どこから読んだか」だけを返す
 *      （画面は伏字＝•••••••• と読み込み元を出す。値・桁数は渡さない）
 *
 *   npm run admin:local          # admin.bat からも起動できる
 *   node scripts/admin_local.mjs --port 8790
 * ========================================================= */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 既定ポート（`wrangler pages dev` の 8788 とは分ける） */
export const DEFAULT_PORT = 8789;
const BIND_HOST = '127.0.0.1';
const MAX_PROXY_BYTES = 1024 * 1024;
const PROXY_TIMEOUT_MS = 20_000;

/** 画面の URL（末尾スラッシュ・拡張子あり・なし） */
const ADMIN_PATHS = new Set(['/', '/admin', '/admin/', '/admin.html']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** ローカルでも画面の CSP は公開時と同じ厳しさで配る（外部オリジン禁止） */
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

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': ADMIN_CSP,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-robots-tag': 'noindex, nofollow',
};

const JS_HEADERS = {
  'content-type': 'text/javascript; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/* ---------------------------------------------------------
 * 設定（.dev.vars / .env / wrangler.toml）
 * ------------------------------------------------------- */

/** `KEY=VALUE` のファイルを読む（無ければ空） */
function parseEnvFile(file) {
  const values = new Map();
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const matched = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!matched) continue;
    values.set(matched[1], matched[2].trim().replace(/^["']|["']$/g, ''));
  }
  return values;
}

/**
 * 中継先とトークンを決める。
 * 優先順: 環境変数 > .dev.vars > .env。トークンの値を画面へ渡すことはない。
 */
export function readLocalConfig({ root = ROOT, env = process.env } = {}) {
  const devVars = parseEnvFile(path.join(root, '.dev.vars'));
  const dotEnv = parseEnvFile(path.join(root, '.env'));
  const pick = (key) => {
    const fromEnv = String(env[key] ?? '').trim();
    if (fromEnv) return { value: fromEnv, source: '環境変数' };
    const fromDevVars = (devVars.get(key) || '').trim();
    if (fromDevVars) return { value: fromDevVars, source: '.dev.vars' };
    const fromDotEnv = (dotEnv.get(key) || '').trim();
    if (fromDotEnv) return { value: fromDotEnv, source: '.env' };
    return { value: '', source: '' };
  };

  const token = pick('INTERNAL_TOKEN');
  const explicitUpstream = pick('ADMIN_UPSTREAM');

  let productionHost = pick('PRODUCTION_HOST').value;
  if (!productionHost) {
    try {
      const toml = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
      const matched = /^\s*PRODUCTION_HOST\s*=\s*"([^"]+)"/m.exec(toml);
      if (matched) productionHost = matched[1].trim();
    } catch {
      /* wrangler.toml は生成物なので無くてもよい */
    }
  }
  if (!productionHost) productionHost = 'kikimimi.lifewarelab.com';

  const port = Number(env.ADMIN_LOCAL_PORT || 0) || DEFAULT_PORT;
  return {
    token: token.value,
    tokenSource: token.source,
    upstream: (explicitUpstream.value || `https://${productionHost}`).replace(/\/+$/, ''),
    upstreamSource: explicitUpstream.value ? explicitUpstream.source : 'PRODUCTION_HOST',
    productionHost,
    port,
  };
}

/* ---------------------------------------------------------
 * 判定ヘルパー（テスト対象）
 * ------------------------------------------------------- */

/** `Host: 127.0.0.1:8790` のようなヘッダから hostname を取り出す */
export function hostnameOf(hostHeader) {
  const value = String(hostHeader || '').trim();
  if (!value) return '';
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** ループバックのホスト名か（Host ヘッダの検証に使う） */
export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(String(hostname || '').toLowerCase());
}

/** ループバックの接続元か（bind 済みだが念のため二重に確認） */
export function isLoopbackAddress(address) {
  const value = String(address || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

/**
 * 画面に「ローカル中継モード」の印を差し込む。
 * admin.js は `global.ADMIN_LOCAL_PROXY` を見て、トークン欄を空のまま接続する。
 */
export function injectProxyFlag(html) {
  const source = String(html || '');
  if (source.includes('/js/local-proxy.js')) return source;
  const adminScript = /<script src="\.\/js\/admin\.js[^"]*"><\/script>/;
  if (!adminScript.test(source)) return source;
  const flag = '<script src="./js/local-proxy.js"></script>';
  return source.replace(adminScript, (tag) => `${flag}\n  ${tag}`);
}

/* ---------------------------------------------------------
 * HTTP の小物
 * ------------------------------------------------------- */

function send(req, res, status, headers, body) {
  const payload =
    body === undefined || body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), 'utf8');
  res.writeHead(status, { 'content-length': payload.length, ...headers });
  if (req.method === 'HEAD') res.end();
  else res.end(payload);
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('payload_too_large'), { code: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

function allowedOrigins(port) {
  return new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
}

function openBrowser(url) {
  const command =
    process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 開けなくても URL は表示しているので手で開ける */
  }
}

/* ---------------------------------------------------------
 * サーバー
 * ------------------------------------------------------- */

/**
 * ローカル専用サーバーを起動する。
 * テストからも使えるよう、`port: 0` で空きポートを取れる。
 */
export async function startAdminServer(options = {}) {
  const root = options.root || ROOT;
  const config = options.config || readLocalConfig({ root });
  const upstream = String(options.upstream ?? config.upstream ?? '').replace(/\/+$/, '');
  const hasOptionToken = typeof options.token === 'string';
  const optionToken = hasOptionToken ? options.token.trim() : '';
  const token = hasOptionToken ? optionToken : String(config.token ?? '');
  /** 画面に出す「読み込み元」（値そのものは出さない。`/local/status` 専用） */
  const tokenSource = token ? (hasOptionToken ? '起動オプション' : String(config.tokenSource || 'サーバー側')) : '';
  const log = typeof options.log === 'function' ? options.log : () => {};
  const requestedPort = Number.isInteger(options.port)
    ? options.port
    : Number(config.port || DEFAULT_PORT);

  let boundPort = 0;
  let origins = new Set();

  async function handle(req, res) {
    // 1) 接続元はループバックだけ
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      return sendJson(res, 403, { ok: false, error: 'local_only' });
    }
    // 2) Host ヘッダ（DNS リバインディングで別ドメインから叩かれるのを防ぐ）
    if (!isLoopbackHostname(hostnameOf(req.headers.host))) {
      return sendJson(res, 421, { ok: false, error: 'host_not_allowed' });
    }
    // 3) Origin（他サイトのページからの読み書きを拒む）
    const origin = String(req.headers.origin || '');
    if (origin && !origins.has(origin)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
    }
    // 4) プリフライトは受けない（CORS を返さない前提を崩さない）
    if (req.method === 'OPTIONS') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD, POST' });
    }
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD, POST' });
    }

    const url = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort}`);

    // 5) 中継は /internal/* だけ（任意の URL を代理しない）
    if (url.pathname.startsWith('/internal/')) {
      return proxy(req, res, url);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
    }
    // 5b) 画面の「伏字の 1 行」用: 読めているか・どこから読んだかだけ返す
    //     （トークンの値も桁数も返さない。無くても画面は動く）
    if (url.pathname === '/local/status') {
      return sendJson(res, 200, {
        ok: true,
        tokenConfigured: Boolean(token),
        tokenSource,
      });
    }
    if (ADMIN_PATHS.has(url.pathname)) {
      let html;
      try {
        html = fs.readFileSync(path.join(root, 'tools', 'admin', 'admin.html'), 'utf8');
      } catch {
        return sendJson(res, 500, { ok: false, error: 'admin_html_missing' });
      }
      return send(req, res, 200, HTML_HEADERS, injectProxyFlag(html));
    }
    if (url.pathname === '/js/admin.js') {
      return serveFile(req, res, path.join(root, 'tools', 'admin', 'admin.js'), JS_HEADERS['content-type']);
    }
    if (url.pathname === '/js/notice-time.js') {
      return serveFile(req, res, path.join(root, 'public', 'js', 'notice-time.js'), JS_HEADERS['content-type']);
    }
    if (url.pathname === '/js/local-proxy.js') {
      return send(req, res, 200, JS_HEADERS, 'window.ADMIN_LOCAL_PROXY = true;\n');
    }
    if (url.pathname === '/favicon.ico') {
      return serveFile(req, res, path.join(root, 'public', 'favicon.ico'), 'image/x-icon');
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  }

  function serveFile(req, res, file, contentType) {
    let body;
    try {
      body = fs.readFileSync(file);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }
    return send(req, res, 200, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }, body);
  }

  async function proxy(req, res, url) {
    const clientAuth = String(req.headers.authorization || '');
    if (!clientAuth && !token) {
      return sendJson(res, 503, {
        ok: false,
        error: 'local_token_missing',
        hint: '.dev.vars / .env の INTERNAL_TOKEN を設定してください',
      });
    }
    if (!upstream) {
      return sendJson(res, 503, { ok: false, error: 'upstream_unset' });
    }

    let body = null;
    try {
      body = await readBody(req, MAX_PROXY_BYTES);
    } catch (error) {
      if (error && error.code === 'too_large') {
        return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
      }
      return sendJson(res, 400, { ok: false, error: 'invalid_body' });
    }

    const headers = {
      'user-agent': 'kikimimi-admin-local',
      authorization: clientAuth || `Bearer ${token}`,
    };
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    if (req.headers.accept) headers.accept = String(req.headers.accept);

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(`${upstream}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = Boolean(error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      log(`[admin-local] 中継に失敗: ${error && error.message ? error.message : error}`);
      return sendJson(res, timedOut ? 504 : 502, {
        ok: false,
        error: timedOut ? 'upstream_timeout' : 'upstream_unreachable',
      });
    }

    const outHeaders = {
      'content-type': upstreamResponse.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
    };
    for (const name of ['retry-after', 'www-authenticate', 'allow']) {
      const value = upstreamResponse.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
    return send(req, res, upstreamResponse.status, outHeaders, buffer);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`[admin-local] 想定外の失敗: ${error && error.message ? error.message : error}`);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { ok: false, error: 'local_server_error' });
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(requestedPort, BIND_HOST, () => {
      server.off('error', onError);
      resolve();
    });
  });

  boundPort = server.address().port;
  origins = allowedOrigins(boundPort);

  if (options.openBrowser) openBrowser(`http://${BIND_HOST}:${boundPort}/`);

  return {
    server,
    port: boundPort,
    origin: `http://${BIND_HOST}:${boundPort}`,
    tokenLoaded: Boolean(token),
    upstream,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/* ---------------------------------------------------------
 * 起動（直接実行されたときだけ）
 * ------------------------------------------------------- */

function argValue(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return '';
  return argv[index + 1] || '';
}

async function main() {
  const argv = process.argv.slice(2);
  const config = readLocalConfig();
  const portArg = argValue(argv, '--port');
  const port = portArg ? Number(portArg) : config.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`--port の値が不正です: ${portArg}`);
    process.exit(1);
  }

  const result = await startAdminServer({
    port,
    config,
    openBrowser: argv.includes('--open'),
    log: (line) => console.log(line),
  });

  console.log('');
  console.log('  運用コンソール（ローカル専用 / 127.0.0.1 のみ）');
  console.log(`  URL      : ${result.origin}/`);
  console.log(`  本番 API : ${result.upstream}/internal/*（中継）`);
  console.log(
    result.tokenLoaded
      ? `  トークン : ${config.tokenSource || '環境変数'} から読み込み（画面には出しません）`
      : '  トークン : 未設定（.env / .dev.vars の INTERNAL_TOKEN を入れてください）'
  );
  console.log('  終了     : Ctrl+C');
  console.log('');

  const shutdown = () => {
    result.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await new Promise(() => {});
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() : '';
if (entry && entry === import.meta.url.toLowerCase()) {
  main().catch((error) => {
    console.error(`起動できませんでした: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}
