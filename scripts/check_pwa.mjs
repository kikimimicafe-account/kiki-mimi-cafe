#!/usr/bin/env node
/* =========================================================
 * PWA（ホーム画面に追加）の契約検証
 * ---------------------------------------------------------
 * 「ホーム画面に追加」でアプリのように開けることだけを目的にしている。
 * **オフライン再生は目的にしない**（会話は毎時変わり、音声は /api/media 経由で
 * R2 から取るため、キャッシュすると古い枠を流す）。
 *
 * そのため、この検査で固定するのは次の 4 点：
 *   1. manifest が必須項目と実在するアイコンを持つ（`id` / `start_url` / `scope` は `/`）
 *   2. 全ページが manifest を参照する
 *   3. `app.js` が load 後に登録し、失敗しても再生を止めない
 *   4. `sw.js` のキャッシュ対象が `/js/` と `/img/` だけ（HTML・`/api/*`・
 *      `/internal/*`・`/sounds/*` は素通し）。`_headers` の `/sw.js` は no-cache
 *
 * 4 は「コードを読む」だけだと取りこぼすので、`vm` で SW を実際に動かし、
 * install / activate / fetch の振る舞いまで確かめる。
 *
 *   npm run check:pwa
 * ========================================================= */
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const PUBLIC = path.join(ROOT, 'public');
const ORIGIN = 'https://kikimimi.lifewarelab.com';
const SW_REL = 'public/sw.js';

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

// =========================================================
// 1. manifest（public/site.webmanifest）
// =========================================================
const MANIFEST_REL = 'public/site.webmanifest';
const manifestText = read(MANIFEST_REL);

/** PNG の実サイズ（IHDR を読む。宣言と実物の食い違いを許さない） */
function pngSize(buf) {
  const isPng =
    buf.length >= 24 &&
    buf.readUInt32BE(0) === 0x89504e47 &&
    buf.readUInt32BE(4) === 0x0d0a1a0a;
  if (!isPng) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

let manifest = null;
try {
  manifest = JSON.parse(manifestText);
} catch (error) {
  check('manifest が JSON として読める', false, error.message);
}

if (manifest) {
  check('manifest が JSON として読める', true);
  check('manifest: name がある', typeof manifest.name === 'string' && manifest.name.trim().length > 0);
  check(
    'manifest: short_name がある',
    typeof manifest.short_name === 'string' && manifest.short_name.trim().length > 0
  );
  check('manifest: id は /', manifest.id === '/', manifest.id);
  check('manifest: start_url は /', manifest.start_url === '/', manifest.start_url);
  check('manifest: scope は /', manifest.scope === '/', manifest.scope);
  check('manifest: display は standalone', manifest.display === 'standalone', manifest.display);
  check(
    'manifest: display_override に standalone がある',
    Array.isArray(manifest.display_override) && manifest.display_override.includes('standalone'),
    JSON.stringify(manifest.display_override)
  );
  check('manifest: lang は ja', manifest.lang === 'ja', manifest.lang);

  // 画面の背景色（index.html の bg-surface）と揃える。揃わないと起動時に白く光る
  for (const key of ['theme_color', 'background_color']) {
    check(`manifest: ${key} は #18120D`, manifest[key] === '#18120D', manifest[key]);
  }
  check(
    'manifest: theme_color と background_color が同じ',
    manifest.theme_color === manifest.background_color
  );

  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  const byPurpose = (purpose) =>
    icons.filter((icon) => String(icon.purpose || 'any').split(/\s+/).includes(purpose));
  check('manifest: icons が 3 件以上', icons.length >= 3, String(icons.length));
  check(
    'manifest: 192 の any アイコンがある',
    byPurpose('any').some((icon) => icon.sizes === '192x192')
  );
  check(
    'manifest: 512 の any アイコンがある',
    byPurpose('any').some((icon) => icon.sizes === '512x512')
  );
  check(
    'manifest: 512 の maskable アイコンがある',
    byPurpose('maskable').some((icon) => icon.sizes === '512x512')
  );

  for (const icon of icons) {
    const rel = String(icon.src || '');
    const abs = path.join(PUBLIC, rel.replace(/^\//, ''));
    const exists = rel.startsWith('/') && existsSync(abs);
    check(`manifest: アイコン ${rel} が実在する`, exists);
    if (!exists) continue;

    check(`manifest: ${rel} の type は image/png`, icon.type === 'image/png', icon.type);

    const size = pngSize(readFileSync(abs));
    const [w, h] = String(icon.sizes || '').split('x').map((n) => Number(n));
    check(
      `manifest: ${rel} の declared sizes と実サイズが一致`,
      !!size && size.width === w && size.height === h,
      size ? `実物=${size.width}x${size.height} / 宣言=${icon.sizes}` : 'PNG として読めない'
    );
  }
}

// =========================================================
// 2. 全ページが manifest を参照する
// =========================================================
const htmlPages = ['public/index.html', 'public/about.html', 'public/terms.html', 'public/privacy.html', 'public/disclaimer.html'];
check('ご案内 4 ページが揃っている', htmlPages.every((rel) => existsSync(path.join(ROOT, rel))));

for (const rel of htmlPages) {
  if (!existsSync(path.join(ROOT, rel))) continue;
  const html = read(rel);
  check(
    `${path.basename(rel)}: <link rel="manifest" href="/site.webmanifest">`,
    /<link rel="manifest" href="\/site\.webmanifest">/.test(html)
  );
}

const indexHtml = read('public/index.html');
check(
  'index.html: <meta name="theme-color" content="#18120D">',
  /<meta name="theme-color" content="#18120D">/.test(indexHtml)
);
check(
  'index.html: apple-touch-icon がある',
  /<link rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png">/.test(indexHtml)
);

// =========================================================
// 3. 登録コード（public/js/app.js）
// =========================================================
const appJs = read('public/js/app.js');
const guardAt = appJs.indexOf("'serviceWorker' in navigator");
check("app.js: 'serviceWorker' in navigator で守っている", guardAt >= 0);

const loadAt = guardAt >= 0 ? appJs.indexOf("addEventListener('load'", guardAt) : -1;
check('app.js: load を待ってから登録する', loadAt > guardAt, `load=${loadAt} / guard=${guardAt}`);

const registerAt = loadAt >= 0 ? appJs.indexOf("navigator.serviceWorker.register('/sw.js'", loadAt) : -1;
check(
  'app.js: load 後に /sw.js を登録する',
  registerAt > loadAt,
  `register=${registerAt} / load=${loadAt}`
);
check(
  "app.js: updateViaCache: 'none'（SW 本体に HTTP キャッシュを使わせない）",
  /register\('\/sw\.js', \{ updateViaCache: 'none' \}\)/.test(appJs)
);
check(
  'app.js: 登録失敗を握りつぶす（再生を止めない）',
  /register\('\/sw\.js', \{ updateViaCache: 'none' \}\)\.catch\(\(\) => \{\}\)/.test(appJs)
);

// 「load の外」で登録していないこと（登録が 1 箇所だけ）
check(
  'app.js: register の呼び出しは 1 箇所',
  (appJs.match(/navigator\.serviceWorker\.register\(/g) || []).length === 1
);

// =========================================================
// 4. Service Worker（public/sw.js）
// =========================================================
const swPath = path.join(ROOT, SW_REL);
const swExists = existsSync(swPath);
check(`${SW_REL} がある`, swExists);

let swSource = '';
if (swExists) {
  swSource = readFileSync(swPath, 'utf8');

  // 著作権ヘッダ（配信物から読める場所に表示する）
  check(
    'sw.js: 著作権ヘッダがある',
    /Copyright \(c\) 20\d\d LifeWareLab\. All rights reserved\./.test(swSource)
  );

  // 構文（ブラウザで動く前に、まず Node のパーサに通す）
  const syntax = spawnSync(process.execPath, ['--check', swPath], { encoding: 'utf8' });
  check('sw.js: 構文が正しい（node --check）', syntax.status === 0, (syntax.stderr || '').trim());

  // 版の名前（activate で旧版を消すためのキー）
  check(
    "sw.js: CACHE が 'kikimimi-static-v1'",
    /const CACHE = 'kikimimi-static-v1';/.test(swSource)
  );

  // 事前キャッシュ（インストール要件の最低限＝manifest とアイコン）
  for (const path_ of ['/site.webmanifest', '/img/icon-192.png', '/img/icon-512.png', '/img/icon-maskable-512.png']) {
    check(`sw.js: PRECACHE に ${path_} がある`, swSource.includes(`'${path_}'`));
  }

  // 3 つのイベントを扱っている
  for (const type of ['install', 'activate', 'fetch']) {
    check(`sw.js: ${type} を扱う`, new RegExp(`addEventListener\\('${type}'`).test(swSource));
  }
  check('sw.js: install で skipWaiting する', /self\.skipWaiting\(\)/.test(swSource));
  check('sw.js: activate で clients.claim する', /self\.clients\.claim\(\)/.test(swSource));

  // キャッシュ対象の限定（ソース上の条件）
  check(
    'sw.js: キャッシュ対象は /js/ と /img/ の 2 つだけ',
    /pathname\.startsWith\('\/js\/'\)\s*\|\|\s*url\.pathname\.startsWith\('\/img\/'\)/.test(swSource)
  );
  /** isCacheable の関数本体（条件に余計な経路を足していないかを見る） */
  const isCacheableAt = swSource.indexOf('function isCacheable');
  const isCacheableEnd = isCacheableAt < 0 ? -1 : swSource.indexOf('\n}', isCacheableAt);
  const isCacheableBody =
    isCacheableAt < 0
      ? ''
      : isCacheableEnd < 0
        ? swSource.slice(isCacheableAt, isCacheableAt + 400)
        : swSource.slice(isCacheableAt, isCacheableEnd);

  check('sw.js: isCacheable がある', isCacheableBody.length > 0);
  for (const forbidden of ['/api/', '/internal/', '/sounds/', '.html', '/apple-touch-icon']) {
    check(
      `sw.js: isCacheable に ${forbidden} を入れていない`,
      isCacheableBody.length > 0 && !isCacheableBody.includes(forbidden),
      isCacheableBody.replace(/\s+/g, ' ').trim()
    );
  }
  check(
    'sw.js: GET 以外は横取りしない',
    /request\.method !== 'GET'/.test(swSource)
  );
  check(
    'sw.js: 別オリジンは横取りしない',
    /url\.origin !== self\.location\.origin/.test(swSource)
  );
}

// =========================================================
// 5. 配信ヘッダ（public/_headers）
// =========================================================
const headersText = read('public/_headers');

/** `_headers` から 1 ブロック（パターン行と、その下のインデント行）を抜き出す */
function headerBlock(text, pattern) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let collecting = false;
  for (const raw of lines) {
    if (!raw.startsWith(' ') && !raw.startsWith('\t')) {
      collecting = raw.trim() === pattern;
      continue;
    }
    if (collecting) out.push(raw.trim());
  }
  return out;
}

const swBlock = headerBlock(headersText, '/sw.js').join('\n').toLowerCase();
check('_headers: /sw.js のブロックがある', swBlock.length > 0);
check(
  '_headers: /sw.js は Cache-Control: no-store',
  /cache-control:\s*no-store/.test(swBlock),
  swBlock
);
check(
  '_headers: /sw.js に max-age を付けない（古い SW が居座る）',
  !/max-age/.test(swBlock),
  swBlock
);

const manifestBlock = headerBlock(headersText, '/site.webmanifest').join('\n').toLowerCase();
check(
  '_headers: /site.webmanifest は application/manifest+json',
  /content-type:\s*application\/manifest\+json/.test(manifestBlock),
  manifestBlock
);
check(
  '_headers: /site.webmanifest に Cache-Control がある',
  /cache-control:/.test(manifestBlock),
  manifestBlock
);

const imgBlock = headerBlock(headersText, '/img/*').join('\n').toLowerCase();
check('_headers: /img/* に Cache-Control がある', /cache-control:.*max-age=/.test(imgBlock), imgBlock);

// =========================================================
// 6. Service Worker を実際に動かす（install / activate / fetch）
// ---------------------------------------------------------
// 「コードに /js/ と /img/ しか書いていない」ことを読むだけでは、条件の
// 組み合わせ（HTML を巻き込む・/api/ を保存する）を取りこぼす。ここでは
// `caches` / `fetch` / `self` を差し替えて、SW の分岐をそのまま走らせる。
// =========================================================
if (swExists) {
  const listeners = new Map();
  const cacheStores = new Map();
  const networkCalls = [];
  const calls = { skipWaiting: 0, claim: 0 };
  let nextStatus = 200;

  /** 相対 URL を本番オリジンで解決する Request（ブラウザの SW と同じ扱い） */
  class TestRequest extends Request {
    constructor(input, init) {
      super(typeof input === 'string' ? new URL(input, `${ORIGIN}/sw.js`).href : input, init);
    }
  }

  const urlOf = (request) => (typeof request === 'string' ? request : request.url);

  function cacheFor(name) {
    if (!cacheStores.has(name)) cacheStores.set(name, new Map());
    const store = cacheStores.get(name);
    return {
      async add(request) {
        networkCalls.push(`add:${urlOf(request)}`);
        store.set(urlOf(request), new Response(`precache:${urlOf(request)}`, { status: 200 }));
      },
      async put(request, response) {
        store.set(urlOf(request), response);
      },
      async match(request) {
        return store.get(urlOf(request));
      },
    };
  }

  const sandbox = {
    URL,
    Request: TestRequest,
    Response,
    Headers,
    console: { log() {}, warn() {}, error() {} },
    self: {
      location: new URL(`${ORIGIN}/sw.js`),
      addEventListener(type, handler) {
        listeners.set(type, handler);
      },
      skipWaiting() {
        calls.skipWaiting += 1;
        return Promise.resolve();
      },
      clients: {
        claim() {
          calls.claim += 1;
          return Promise.resolve();
        },
      },
    },
    caches: {
      open(name) {
        return Promise.resolve(cacheFor(name));
      },
      keys() {
        return Promise.resolve([...cacheStores.keys()]);
      },
      delete(name) {
        return Promise.resolve(cacheStores.delete(name));
      },
    },
    fetch(request) {
      networkCalls.push(`fetch:${urlOf(request)}`);
      return Promise.resolve(new Response('network', { status: nextStatus }));
    },
  };

  const context = vm.createContext(sandbox);
  // 検査用に中の値（CACHE / PRECACHE / isCacheable）を取り出す
  vm.runInContext(`${swSource}\n;globalThis.__pwa = { CACHE, PRECACHE, isCacheable };`, context, {
    filename: 'sw.js',
  });

  const runtime = sandbox.__pwa;
  check(
    'sw.js（実行）: CACHE が読める',
    typeof runtime.CACHE === 'string' && runtime.CACHE.length > 0,
    runtime.CACHE
  );



  // --- isCacheable の判定（/js/ と /img/ だけ true） ---
  for (const [pathname, expected] of [
    ['/js/app.js?v=0123abcd', true],
    ['/js/debug-options.js', true],
    ['/img/icon-192.png', true],
    ['/img/lifewarelab-logo.svg', true],
    ['/', false],
    ['/index.html', false],
    ['/about.html', false],
    ['/api/current', false],
    ['/internal/admin', false],
    ['/sounds/door-open.mp3', false],
    ['/apple-touch-icon.png', false],
    ['/site.webmanifest', false],
  ]) {
    check(
      `sw.js（実行）: isCacheable('${pathname}') === ${expected}`,
      runtime.isCacheable(new URL(pathname, ORIGIN)) === expected
    );
  }

  const makeEvent = (extra = {}) => {
    const event = {
      waits: [],
      response: undefined,
      respondWith(promise) {
        event.response = promise;
      },
      waitUntil(promise) {
        event.waits.push(promise);
      },
      ...extra,
    };
    return event;
  };
  const settle = (event) =>
    Promise.all(event.waits.map((promise) => Promise.resolve(promise).catch(() => {})));

  // --- install: 事前キャッシュ＋skipWaiting ---
  const install = listeners.get('install');
  check('sw.js（実行）: install を登録している', typeof install === 'function');
  const installEvent = makeEvent();
  install(installEvent);
  await settle(installEvent);

  const precached = cacheStores.get(runtime.CACHE) || new Map();
  for (const precachePath of runtime.PRECACHE) {
    check(
      `sw.js（実行）: install が ${precachePath} を事前キャッシュ`,
      precached.has(`${ORIGIN}${precachePath}`)
    );
  }
  check(
    'sw.js（実行）: install の後に skipWaiting する',
    calls.skipWaiting === 1,
    String(calls.skipWaiting)
  );

  // --- activate: 旧版の削除＋clients.claim ---
  cacheStores.set('kikimimi-static-v0', new Map([['stale', new Response('old')]]));
  const activate = listeners.get('activate');
  check('sw.js（実行）: activate を登録している', typeof activate === 'function');
  const activateEvent = makeEvent();
  activate(activateEvent);
  await settle(activateEvent);

  check('sw.js（実行）: activate が旧版キャッシュを消す', !cacheStores.has('kikimimi-static-v0'));
  check('sw.js（実行）: activate が現行キャッシュを残す', cacheStores.has(runtime.CACHE));
  check(
    'sw.js（実行）: activate の後に clients.claim する',
    calls.claim === 1,
    String(calls.claim)
  );


  // --- fetch: /js/ は cache-first＋裏で取り直し ---
  const fetchListener = listeners.get('fetch');
  check('sw.js（実行）: fetch を登録している', typeof fetchListener === 'function');
  const dispatch = (url, init) => {
    const request = new TestRequest(url, init);
    const event = makeEvent({ request });
    fetchListener(event);
    return event;
  };

  const KEY = `${ORIGIN}/js/app.js?v=0123abcd`;
  let event = dispatch(KEY);
  check('sw.js（実行）: /js/ は respondWith する', !!event.response);
  const cold = await event.response;
  await settle(event);
  check('sw.js（実行）: 未キャッシュ時はネットワークの 200 を返す', cold.status === 200, String(cold.status));
  check(
    'sw.js（実行）: 取得した /js/ をキャッシュに入れる',
    (cacheStores.get(runtime.CACHE) || new Map()).has(KEY)
  );

  const callsBefore = networkCalls.length;
  event = dispatch(KEY);
  const warm = await event.response;
  await settle(event);
  check('sw.js（実行）: 2 回目も 200（キャッシュから返す）', warm.status === 200, String(warm.status));
  check(
    'sw.js（実行）: キャッシュヒットでも裏で取り直す',
    networkCalls.length > callsBefore,
    `${callsBefore} → ${networkCalls.length}`
  );

  // --- fetch: 保存しない経路は横取りしない ---
  for (const [label, url, init] of [
    ['HTML', `${ORIGIN}/index.html`, undefined],
    ['トップ（/）', `${ORIGIN}/`, undefined],
    ['/api/*', `${ORIGIN}/api/current`, undefined],
    ['/internal/*', `${ORIGIN}/internal/admin`, undefined],
    ['/sounds/*', `${ORIGIN}/sounds/door-open.mp3?v=0123abcd`, undefined],
    ['apple-touch-icon', `${ORIGIN}/apple-touch-icon.png`, undefined],
    ['別オリジン', 'https://example.com/js/app.js', undefined],
    ['GET 以外（POST）', `${ORIGIN}/js/app.js`, { method: 'POST' }],
  ]) {
    const forwarded = dispatch(url, init);
    check(`sw.js（実行）: ${label} は横取りしない（素通し）`, forwarded.response === undefined);
  }

  // --- fetch: 404 を焼き付けない ---
  nextStatus = 404;
  const missingUrl = `${ORIGIN}/img/missing.png`;
  event = dispatch(missingUrl);
  const notFound = await event.response;
  await settle(event);
  check('sw.js（実行）: 404 はそのまま返す', notFound.status === 404, String(notFound.status));
  check(
    'sw.js（実行）: 404 をキャッシュに焼き付けない',
    !(cacheStores.get(runtime.CACHE) || new Map()).has(missingUrl)
  );
  nextStatus = 200;
}

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);

