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
  LLM_BLOCK_END,
  LLM_BLOCK_START,
  LLM_OLLAMA_DEFAULT_MODEL,
  LLM_OLLAMA_DEFAULT_URL,
  applyLlmBlock,
  buildDebugArgs,
  buildGithubDispatch,
  hostnameOf,
  injectProxyFlag,
  isLoopbackAddress,
  isLoopbackHostname,
  normalizeDebugCast,
  normalizeLlmBackend,
  ollamaBaseUrl,
  readLlmSettings,
  readLlmStatus,
  readLocalConfig,
  resolveGithubTarget,
  saveLlmSettings,
  slotStartMs,
  startAdminServer,
  validateGenerateSlot,
  validateLlmChoice,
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
  'INTERNAL_TOKEN=env-file-token\nADMIN_UPSTREAM=https://example.test\nGITHUB_DISPATCH_TOKEN=env-gh-token\n',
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
  const config = readLocalConfig({ root: tmpRoot, env: {} });
  eq('GITHUB_DISPATCH_TOKEN を .env から読む（作成ボタン用）', config.githubDispatchToken, 'env-gh-token');
  eq('出どころも返す', config.githubDispatchSource, '.env');
  eq('リポジトリの既定は worker と同じ', config.githubRepo, 'kikimimicafe-account/kiki-mimi-cafe');
  eq('ワークフローの既定', config.githubWorkflow, 'hourly-generate.yml');
  eq('ブランチの既定', config.githubRef, 'main');
}
{
  const config = readLocalConfig({
    root: tmpRoot,
    env: {
      GITHUB_DISPATCH_TOKEN: 'shell-gh-token',
      GITHUB_REPO: 'o/r',
      GITHUB_WORKFLOW: 'w.yml',
      GITHUB_REF: 'dev',
    },
  });
  eq('環境変数の作成用トークンが最優先', config.githubDispatchToken, 'shell-gh-token');
  eq('出どころは「環境変数」', config.githubDispatchSource, '環境変数');
  eq('GITHUB_REPO も環境変数から', config.githubRepo, 'o/r');
  eq('GITHUB_WORKFLOW も環境変数から', config.githubWorkflow, 'w.yml');
  eq('GITHUB_REF も環境変数から', config.githubRef, 'dev');
}
{
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-empty-'));
  const config = readLocalConfig({ root: emptyRoot, env: {} });
  eq('設定が無ければトークンは空', config.token, '');
  eq('中継先の既定は本番ホスト', config.upstream, 'https://kikimimi.lifewarelab.com');
  eq('作成用トークンも空', config.githubDispatchToken, '');
  fs.rmSync(emptyRoot, { recursive: true, force: true });
}

/* --- 3b. 配信キューの「作成」（枠の検証・GitHub への発火） --- */
{
  const nowJst18 = Date.UTC(2026, 11, 14, 9, 0); // 2026-12-14 18:00 JST
  eq('枠（JST 18:00）を epoch ms に', slotStartMs('2026-12-14T18:00'), nowJst18);
  eq('枠（JST 18:30）を epoch ms に', slotStartMs('2026-12-14T18:30'), nowJst18 + 30 * 60 * 1000);
  eq('分単位の枠（18:15）も読める', slotStartMs('2026-12-14T18:15'), nowJst18 + 15 * 60 * 1000);
  eq('60 分は読めない', slotStartMs('2026-12-14T18:60'), null);
  eq('存在しない日付は読めない（2 月 31 日）', slotStartMs('2026-02-31T18:00'), null);
  eq('終わった枠は slot_in_past', validateGenerateSlot('2026-12-14T17:30', nowJst18).error, 'slot_in_past');
  eq(
    '始まったばかりの枠は作れる（終わっていなければよい）',
    validateGenerateSlot('2026-12-14T18:00', nowJst18).ok,
    true
  );
  eq(
    '31 日より先は slot_too_far',
    validateGenerateSlot('2027-01-20T18:00', nowJst18).error,
    'slot_too_far'
  );
  eq('壊れた枠は invalid_slot', validateGenerateSlot('2026-12-14 18:00', nowJst18).error, 'invalid_slot');
}
{
  const built = buildGithubDispatch(
    {
      githubRepo: 'owner/repo',
      githubWorkflow: 'hourly-generate.yml',
      githubRef: 'main',
      githubDispatchToken: 'gh-token',
    },
    '2026-12-14T18:30'
  );
  eq(
    'GitHub の dispatches URL を組み立てる',
    built.url,
    'https://api.github.com/repos/owner/repo/actions/workflows/hourly-generate.yml/dispatches'
  );
  const body = JSON.parse(built.init.body);
  eq('枠を inputs.slot で渡す（hourly-generate.yml が --slot で使う）', body.inputs.slot, '2026-12-14T18:30');
  eq('ブランチを ref で渡す', body.ref, 'main');
  check(
    'トークンは Authorization ヘッダだけ（URL・本文に出さない）',
    built.init.headers.authorization === 'Bearer gh-token' &&
      !built.init.body.includes('gh-token') &&
      !built.url.includes('gh-token')
  );
  eq(
    'トークンが無ければ github_token_missing',
    buildGithubDispatch({ githubRepo: 'owner/repo' }, '2026-12-14T18:30').error,
    'github_token_missing'
  );
  eq(
    '壊れたリポジトリ名は github_config_invalid',
    buildGithubDispatch({ githubRepo: 'owner/repo/extra', githubDispatchToken: 'x' }, '2026-12-14T18:30').error,
    'github_config_invalid'
  );
  eq(
    '壊れたワークフロー名も github_config_invalid',
    buildGithubDispatch({ githubWorkflow: 'hourly-generate.sh', githubDispatchToken: 'x' }, '2026-12-14T18:30').error,
    'github_config_invalid'
  );
  eq(
    '壊れたブランチ名も github_config_invalid',
    buildGithubDispatch({ githubRef: 'main?x=1', githubDispatchToken: 'x' }, '2026-12-14T18:30').error,
    'github_config_invalid'
  );
  eq('値が空なら既定に戻す', resolveGithubTarget({}).repo, 'kikimimicafe-account/kiki-mimi-cafe');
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
/* --- 4a-3. 配信キューの「作成」（POST /local/generate） --- */
/** JST の分（いまから offsetMin 分以上先の分） */
function futureSlot(offsetMin = 120) {
  const step = 60 * 1000;
  const jstMs = Date.now() + 9 * 60 * 60 * 1000 + offsetMin * 60 * 1000;
  const at = new Date(Math.ceil(jstMs / step) * step);
  const pad = (value) => String(value).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}T${pad(at.getUTCHours())}:${pad(
    at.getUTCMinutes()
  )}`;
}

/** `POST /local/generate` を 1 往復（本文はそのまま送る） */
function postGenerate(port, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/local/generate',
        headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

{
  const seen = [];
  const maker = await startAdminServer({
    root: ROOT,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:9',
    config: readLocalConfig({ root: ROOT, env: {} }),
    githubToken: 'gh-token',
    dispatchFetch: async (url, init) => {
      seen.push({ url, init });
      return { status: 204 };
    },
    log: () => {},
  });
  const makerStatus = await fetch(`http://127.0.0.1:${maker.port}/local/status`).then((res) => res.json());
  eq('作成用トークンの有無を返す', makerStatus.githubDispatchConfigured, true);
  check('作成用トークンの値は返さない', !JSON.stringify(makerStatus).includes('gh-token'));
  eq('リポジトリ名は画面の表示に使える', makerStatus.githubRepo, 'kikimimicafe-account/kiki-mimi-cafe');

  const slot = futureSlot();
  const created = await postGenerate(maker.port, { slot });
  eq('作成は 200', created.status, 200);
  const createdBody = JSON.parse(created.body);
  eq('作成した枠を返す', createdBody.slot, slot);
  eq('GitHub を 1 回だけ起こす', seen.length, 1);
  eq('inputs.slot で枠を渡す', JSON.parse(seen[0].init.body).inputs.slot, slot);
  check('Authorization はサーバー側で付ける', /^Bearer /.test(seen[0].init.headers.authorization || ''));
  check('応答にトークンを載せない', !created.body.includes('gh-token'), created.body);

  const again = await postGenerate(maker.port, { slot });
  eq('同じ枠の二度押しは 429', again.status, 429);
  check('429 の理由は dispatch_too_frequent', again.body.includes('dispatch_too_frequent'), again.body);
  check('429 は retry-after を返す', Number(again.headers['retry-after']) > 0, again.headers['retry-after']);
  eq('二度押しでは GitHub を起こさない', seen.length, 1);

  const past = await postGenerate(maker.port, { slot: '2020-01-01T09:00' });
  eq('終わった枠は 400', past.status, 400);
  check('理由は slot_in_past', past.body.includes('slot_in_past'), past.body);

  const broken = await postGenerate(maker.port, { slot: '2026-12-14 18:00' });
  eq('壊れた枠は 400', broken.status, 400);
  check('理由は invalid_slot', broken.body.includes('invalid_slot'), broken.body);

  const tooFar = await postGenerate(maker.port, { slot: futureSlot(40 * 24 * 60) });
  eq('31 日より先は 422', tooFar.status, 422);
  check('理由は slot_too_far', tooFar.body.includes('slot_too_far'), tooFar.body);

  const brokenJson = await postGenerate(maker.port, 'not-json');
  eq('壊れた JSON は 400', brokenJson.status, 400);
  check('理由は invalid_json', brokenJson.body.includes('invalid_json'), brokenJson.body);

  eq('GET は 405（作成は POST だけ）', (await fetch(`http://127.0.0.1:${maker.port}/local/generate`)).status, 405);
  await maker.close();
}
{
  // トークン未設定 → 503。画面は「作成」を押したときに案内を出す（画面自体は動く）
  const noGithub = await startAdminServer({
    root: ROOT,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:9',
    config: readLocalConfig({ root: ROOT, env: {} }),
    githubToken: '',
    dispatchFetch: async () => ({ status: 204 }),
    log: () => {},
  });
  const status = await fetch(`http://127.0.0.1:${noGithub.port}/local/status`).then((res) => res.json());
  eq('未設定なら githubDispatchConfigured=false', status.githubDispatchConfigured, false);
  eq('未設定なら作成は 503', (await postGenerate(noGithub.port, { slot: futureSlot() })).status, 503);
  await noGithub.close();
}
{
  // GitHub が拒否 → 502 に読み替える（本文は流さない）
  const rejected = [];
  const denyServer = await startAdminServer({
    root: ROOT,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:9',
    config: readLocalConfig({ root: ROOT, env: {} }),
    githubToken: 'gh-token',
    dispatchFetch: async () => ({ status: 401 }),
    log: (line) => rejected.push(line),
  });
  const denied = await postGenerate(denyServer.port, { slot: futureSlot() });
  eq('GitHub 401 は 502', denied.status, 502);
  check('理由は github_unauthorized', denied.body.includes('github_unauthorized'), denied.body);
  check('GitHub の本文は流さない', !denied.body.includes('gh-token') && !denied.body.includes('Bad credentials'));
  check('サーバーのログにもトークンを出さない', !rejected.join('\n').includes('gh-token'));
  await denyServer.close();

  const timeoutServer = await startAdminServer({
    root: ROOT,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:9',
    config: readLocalConfig({ root: ROOT, env: {} }),
    githubToken: 'gh-token',
    dispatchFetch: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
    log: () => {},
  });
  const timedOut = await postGenerate(timeoutServer.port, { slot: futureSlot() });
  eq('時間切れは 502', timedOut.status, 502);
  check('理由は github_timeout', timedOut.body.includes('github_timeout'), timedOut.body);
  await timeoutServer.close();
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

/* --- 4j. 生成の宛先（Gemini / Ollama）は .env の目印の間だけを書き換える --- */
{
  eq('宛先は ollama だけ別扱い', normalizeLlmBackend(' Ollama '), 'ollama');
  eq('local も ollama（generate.py と同じ）', normalizeLlmBackend('local'), 'ollama');
  eq('未知の宛先は gemini', normalizeLlmBackend('openai'), 'gemini');
  eq('未設定は gemini', normalizeLlmBackend(''), 'gemini');

  eq('Ollama の既定 URL', ollamaBaseUrl(''), LLM_OLLAMA_DEFAULT_URL);
  eq('末尾のスラッシュを落とす', ollamaBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  eq('/api まで入っていても落とす', ollamaBaseUrl('http://127.0.0.1:11434/api/'), 'http://127.0.0.1:11434');
  eq('別ホストの Ollama も使える', ollamaBaseUrl('http://192.168.1.5:11434'), 'http://192.168.1.5:11434');

  check('宛先の検証（未知は拒否）', !validateLlmChoice({ backend: 'openai' }).ok);
  eq('その理由は unknown_backend', validateLlmChoice({ backend: 'openai' }).error, 'unknown_backend');
  check('モデル名に空白・記号は入れない', !validateLlmChoice({ backend: 'ollama', model: 'qwen 2.5;rm' }).ok);
  eq('その理由は invalid_model', validateLlmChoice({ backend: 'ollama', model: 'a b' }).error, 'invalid_model');
  check('長すぎるモデル名は拒否', !validateLlmChoice({ backend: 'ollama', model: 'a'.repeat(81) }).ok);
  eq('空のモデルは既定で埋める', validateLlmChoice({ backend: 'ollama' }).model, LLM_OLLAMA_DEFAULT_MODEL);
  check(
    'モデル名の記号（: . / -）は通す',
    validateLlmChoice({ backend: 'ollama', model: 'hf.co/user/repo:Q4_K_M' }).ok
  );
}
{
  // .env の読み方（環境変数 > .env > 既定）と、ブロックの書き換え
  const llmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-'));
  const envFile = path.join(llmRoot, '.env');
  fs.writeFileSync(
    envFile,
    ['# 手で書いたメモ（消さない）', 'INTERNAL_TOKEN=t', 'LLM_BACKEND=ollama', 'OLLAMA_MODEL=gemma3:12b', ''].join('\n'),
    'utf8'
  );
  {
    const settings = readLlmSettings({ root: llmRoot, env: {} });
    eq('.env の宛先を読む', settings.backend, 'ollama');
    eq('.env のモデルを読む', settings.ollamaModel, 'gemma3:12b');
    eq('出どころは .env', settings.backendSource, '.env');
    eq('Ollama の URL は既定', settings.url, LLM_OLLAMA_DEFAULT_URL);
    check('環境変数が勝っていなければ locked ではない', settings.backendLocked === false);
  }
  {
    const settings = readLlmSettings({ root: llmRoot, env: { LLM_BACKEND: 'gemini' } });
    eq('環境変数が .env より優先', settings.backend, 'gemini');
    eq('その印を返す（画面が「保存しても効かない」と出せる）', settings.backendLocked, true);
  }
  fs.rmSync(llmRoot, { recursive: true, force: true });
}

{
  // 目印の外は触らない（保存の冪等性・重複の整理）
  const llmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-write-'));
  const envFile = path.join(llmRoot, '.env');
  fs.writeFileSync(
    envFile,
    ['# 手で書いたメモ（消さない）', 'INTERNAL_TOKEN=t', 'LLM_BACKEND=ollama', 'OLLAMA_MODEL=gemma3:12b', ''].join('\n'),
    'utf8'
  );
  const saved = saveLlmSettings({ root: llmRoot, env: {}, backend: 'gemini', model: 'qwen2.5:7b' });
  eq('保存は成功する', saved.ok, true);
  eq('保存したことを返す', saved.saved, true);
  eq('環境変数に負けていなければ注意は空', saved.note, '');
  const text = fs.readFileSync(envFile, 'utf8');
  check('目印のブロックを書く', text.includes(LLM_BLOCK_START) && text.includes(LLM_BLOCK_END), text);
  check('宛先を書く', /^LLM_BACKEND=gemini$/m.test(text), text);
  check('モデルは残す（Ollama に戻したとき用）', /^OLLAMA_MODEL=qwen2\.5:7b$/m.test(text), text);
  check(
    '手で書いた行・コメントは消さない',
    text.includes('INTERNAL_TOKEN=t') && text.includes('# 手で書いたメモ'),
    text
  );
  eq('目印の外の重複した宛先は残さない', (text.match(/^LLM_BACKEND=/gm) || []).length, 1);
  eq('保存した値を読み直せる', readLlmSettings({ root: llmRoot, env: {} }).backend, 'gemini');

  saveLlmSettings({ root: llmRoot, env: {}, backend: 'gemini', model: 'qwen2.5:7b' });
  eq('保存は冪等（ブロックは 1 つ）', (fs.readFileSync(envFile, 'utf8').match(/>>> 運用コンソール/g) || []).length, 1);

  const lockedSave = saveLlmSettings({
    root: llmRoot,
    env: { LLM_BACKEND: 'gemini' },
    backend: 'ollama',
    model: 'qwen2.5:7b',
  });
  eq('環境変数が勝っているときは note で知らせる', lockedSave.note, 'env_backend');
  check('ファイルには書けている', /^LLM_BACKEND=ollama$/m.test(fs.readFileSync(envFile, 'utf8')));

  const bad = saveLlmSettings({ root: llmRoot, env: {}, backend: 'openai' });
  check('知らない宛先は書かない', !bad.ok && bad.error === 'unknown_backend', JSON.stringify(bad));

  const before = ['A=1', LLM_BLOCK_START, 'LLM_BACKEND=gemini', 'OLLAMA_MODEL=a', LLM_BLOCK_END, 'B=2', ''].join('\n');
  const after = applyLlmBlock(before, { backend: 'ollama', model: 'qwen2.5:7b' });
  check(
    '目印の外は 1 文字も変えない',
    after.startsWith(`A=1\n${LLM_BLOCK_START}`) && after.endsWith(`${LLM_BLOCK_END}\nB=2\n`),
    after
  );
  eq('もう一度かけても同じ', applyLlmBlock(after, { backend: 'ollama', model: 'qwen2.5:7b' }), after);
  fs.rmSync(llmRoot, { recursive: true, force: true });
}
{
  // 改行コードは元のファイルに合わせる（Windows の .env を LF に変えない）・無ければ作る
  const crlfRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-crlf-'));
  fs.writeFileSync(path.join(crlfRoot, '.env'), 'INTERNAL_TOKEN=t\r\n', 'utf8');
  saveLlmSettings({ root: crlfRoot, env: {}, backend: 'ollama', model: 'qwen2.5:7b' });
  const text = fs.readFileSync(path.join(crlfRoot, '.env'), 'utf8');
  check('CRLF の .env は CRLF のまま', text.includes('\r\n') && !/[^\r]\n/.test(text), JSON.stringify(text));
  check('既存の行も残る', text.includes('INTERNAL_TOKEN=t'), JSON.stringify(text));
  fs.rmSync(crlfRoot, { recursive: true, force: true });

  const noneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-new-'));
  const created = saveLlmSettings({ root: noneRoot, env: {}, backend: 'ollama', model: 'qwen2.5:7b' });
  eq('.env が無くても保存できる', created.ok, true);
  check('.env を作る', fs.existsSync(path.join(noneRoot, '.env')));
  eq('作った .env を読み直せる', readLlmSettings({ root: noneRoot, env: {} }).backend, 'ollama');
  fs.rmSync(noneRoot, { recursive: true, force: true });
}

{
  // Ollama の疎通（fetch を差し替えて、届く／届かないを固定する）
  const llmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-tags-'));
  const tags = await readLlmStatus({
    root: llmRoot,
    env: {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { name: 'qwen2.5-coder:7b', size: 4000, details: { parameter_size: '7B' } },
          { name: 'qwen2.5:7b', size: 4700, details: { parameter_size: '7B' } },
          { name: '' },
        ],
      }),
    }),
  });
  eq('Ollama に届いたことを返す', tags.ollama.reachable, true);
  eq('モデルは名前順・空は落とす', tags.ollama.models.map((m) => m.name).join(','), 'qwen2.5-coder:7b,qwen2.5:7b');
  eq('取れているかどうかも返す', tags.ollama.modelPresent, true);
  eq('パラメータ数は画面の候補に使う', tags.ollama.models[0].parameterSize, '7B');

  const missing = await readLlmStatus({
    root: llmRoot,
    env: { OLLAMA_MODEL: 'gemma3:12b' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) }),
  });
  eq('未取得のモデルは modelPresent=false', missing.ollama.modelPresent, false);
  eq('環境変数のモデルが優先（locked）', missing.ollamaModelLocked, true);

  const unreachable = await readLlmStatus({
    root: llmRoot,
    env: {},
    fetchImpl: async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' });
    },
  });
  eq('届かなければ reachable=false（500 にしない）', unreachable.ollama.reachable, false);
  eq('理由は unreachable', unreachable.ollama.detail, 'unreachable');

  const http500 = await readLlmStatus({
    root: llmRoot,
    env: {},
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  eq('Ollama が 500 を返したら理由に残す', http500.ollama.detail, 'http_500');
  fs.rmSync(llmRoot, { recursive: true, force: true });
}

{
  // 画面（/local/llm）からの読み書き。.env はテスト用の一時ディレクトリだけ
  const routeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kikimimi-admin-llm-route-'));
  fs.writeFileSync(path.join(routeRoot, '.env'), 'INTERNAL_TOKEN=t\n', 'utf8');
  const llmServer = await startAdminServer({
    root: routeRoot,
    port: 0,
    token: 'server-token',
    upstream: 'http://127.0.0.1:9',
    llmEnv: {},
    llmFetch: async () => ({ ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) }),
    log: () => {},
  });
  const callLlm = (method, body) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: llmServer.port,
          method,
          path: '/local/llm',
          headers: payload === null ? {} : { 'content-type': 'application/json' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });

  const initial = await callLlm('GET');
  eq('GET /local/llm は 200', initial.status, 200);
  {
    const parsed = JSON.parse(initial.body);
    eq('既定は Gemini', parsed.backend, 'gemini');
    eq('既定のモデルを返す', parsed.ollamaModel, LLM_OLLAMA_DEFAULT_MODEL);
    eq('モデル一覧も返す（画面の候補）', parsed.ollama.models[0].name, 'qwen2.5:7b');
    check('保存先を画面に出す', parsed.envFile === '.env', initial.body);
  }

  const saved = await callLlm('POST', { backend: 'ollama', model: 'qwen2.5:7b' });
  eq('POST /local/llm は 200', saved.status, 200);
  {
    const parsed = JSON.parse(saved.body);
    eq('保存した宛先を返す', parsed.backend, 'ollama');
    eq('保存したことを返す', parsed.saved, true);
  }
  const written = fs.readFileSync(path.join(routeRoot, '.env'), 'utf8');
  check('.env に宛先を書く', /^LLM_BACKEND=ollama$/m.test(written), written);
  check('.env の他の行は残す', written.includes('INTERNAL_TOKEN=t'), written);
  eq('読み直しても Ollama', JSON.parse((await callLlm('GET')).body).backend, 'ollama');

  eq('知らない宛先は 400', (await callLlm('POST', { backend: 'openai' })).status, 400);
  check('理由は unknown_backend', (await callLlm('POST', { backend: 'openai' })).body.includes('unknown_backend'));
  eq('モデル名が変なら 400', (await callLlm('POST', { backend: 'ollama', model: 'a b' })).status, 400);
  eq('壊れた JSON は 400', (await callLlm('POST', '{')).status, 400);
  check('壊れた JSON の理由', (await callLlm('POST', '{')).body.includes('invalid_json'));
  eq('PUT は受けない', (await callLlm('PUT')).status, 405);
  check(
    '宛先は書き換わっていない',
    /^LLM_BACKEND=ollama$/m.test(fs.readFileSync(path.join(routeRoot, '.env'), 'utf8'))
  );
  await llmServer.close();
  fs.rmSync(routeRoot, { recursive: true, force: true });
}

/* --- 4j. デバッグのキャスト指定と自作シナリオ（引数の組み立て） --- */
{
  const args = (payload, extra = {}) =>
    buildDebugArgs({
      mode: 'scenario',
      payload,
      promptPath: extra.promptPath || 'C:/tmp/prompt.txt',
      draftPath: extra.draftPath || 'C:/tmp/draft.txt',
      scriptPath: 'scripts/debug_track.py',
    });
  const valueAfter = (list, flag) => {
    const index = list.indexOf(flag);
    return index >= 0 ? list[index + 1] : '';
  };
  const same = (label, actual, expected) =>
    check(
      label,
      JSON.stringify(actual) === JSON.stringify(expected),
      `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
    );

  same('キャストの配列はそのまま', normalizeDebugCast(['plain_woman', 'calm_woman']), [
    'plain_woman',
    'calm_woman',
  ]);
  same('キャストはカンマ区切りでも受ける', normalizeDebugCast('plain_woman, calm_woman'), [
    'plain_woman',
    'calm_woman',
  ]);
  same('キャストの重複は 1 人にまとめる', normalizeDebugCast(['a_a', 'a_a']), ['a_a']);
  same('キャストが空なら空', normalizeDebugCast(''), []);
  same('キャストが未指定なら空', normalizeDebugCast(undefined), []);
  eq('形の違うキャストは null', normalizeDebugCast(['Plain Woman']), null);
  eq('5 人以上のキャストは null', normalizeDebugCast(['a1', 'a2', 'a3', 'a4', 'a5']), null);

  const withCast = args({ minutes: 15, cast: ['plain_woman', 'calm_woman'] });
  eq('キャスト指定は --cast で渡す', valueAfter(withCast.args, '--cast'), 'plain_woman,calm_woman');
  eq(
    'キャスト指定のときも --minutes は渡す',
    valueAfter(withCast.args, '--minutes'),
    '15'
  );
  const noCast = args({ minutes: 15, members: 2 });
  check('キャスト未指定なら --cast は付けない', !noCast.args.includes('--cast'), noCast.args.join(' '));
  eq('人数は従来どおり --members で渡す', valueAfter(noCast.args, '--members'), '2');

  const badCast = args({ cast: ['plain woman'] });
  eq('壊れたキャストは invalid_cast（400 にする）', badCast.ok, false);
  check('壊れたキャストの理由は invalid_cast', badCast.error === 'invalid_cast', badCast.error);

  const withDraft = args({ minutes: 15, customScenario: '  cast: 親しみやすい女性(plain_woman)\nねぇねぇ  ' });
  eq('自作シナリオは --scenario-file で渡す', valueAfter(withDraft.args, '--scenario-file'), 'C:/tmp/draft.txt');
  const draftFile = withDraft.files.find((file) => file.path === 'C:/tmp/draft.txt');
  check('自作シナリオはファイルに書く（先頭の空白は落とす）', Boolean(draftFile) && draftFile.text.startsWith('cast:'), draftFile ? draftFile.text : '');
  const noDraft = args({ minutes: 15, customScenario: '   ' });
  check('空の自作シナリオは渡さない', !noDraft.args.includes('--scenario-file'), noDraft.args.join(' '));
  const noDraftPath = buildDebugArgs({
    mode: 'scenario',
    payload: { customScenario: '台本' },
    scriptPath: 'scripts/debug_track.py',
  });
  check(
    '書き出し先が無い自作シナリオは断る',
    noDraftPath.ok === false && noDraftPath.error === 'draft_path_missing',
    JSON.stringify(noDraftPath)
  );

  // 自作シナリオの使い方（下敷き / そのまま本番用 = 一字一句そのまま）
  const verbatim = args({ minutes: 15, customScenario: '台本', scenarioMode: 'verbatim' });
  eq('そのままモードは --scenario-mode verbatim を渡す', valueAfter(verbatim.args, '--scenario-mode'), 'verbatim');
  eq(
    'そのままモードも台本は --scenario-file で渡す',
    valueAfter(verbatim.args, '--scenario-file'),
    'C:/tmp/draft.txt'
  );
  const draftMode = args({ minutes: 15, customScenario: '台本', scenarioMode: 'draft' });
  check(
    '下敷き（既定）は --scenario-mode を付けない',
    !draftMode.args.includes('--scenario-mode'),
    draftMode.args.join(' ')
  );
  const noMode = args({ minutes: 15, customScenario: '台本' });
  check(
    '指定が無ければ従来どおり（下敷き）',
    noMode.ok === true && !noMode.args.includes('--scenario-mode'),
    noMode.args.join(' ')
  );
  const badMode = args({ customScenario: '台本', scenarioMode: 'rewrite' });
  check(
    '知らない使い方は invalid_scenario_mode（400 にする）',
    badMode.ok === false && badMode.error === 'invalid_scenario_mode',
    JSON.stringify(badMode)
  );
  const verbatimNoDraft = args({ minutes: 15, scenarioMode: 'verbatim' });
  check(
    '台本の無いそのままモードは missing_scenario',
    verbatimNoDraft.ok === false && verbatimNoDraft.error === 'missing_scenario',
    JSON.stringify(verbatimNoDraft)
  );

  // 画面から来た本文はそのまま（プロンプトと自作シナリオは別のファイル）
  const both = args({ prompt: '本文', customScenario: '台本' });
  same(
    '直置きプロンプトと自作シナリオは別々に渡す',
    [valueAfter(both.args, '--prompt-file'), valueAfter(both.args, '--scenario-file')],
    ['C:/tmp/prompt.txt', 'C:/tmp/draft.txt']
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


