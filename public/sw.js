/* =========================================================
 * KIKI-MIMI — Service Worker（sw.js）
 * ---------------------------------------------------------
 * Copyright (c) 2026 LifeWareLab. All rights reserved.
 * 無断の再配布・商用利用・類似サービスへの流用を禁じます（LICENSE を参照）。
 * ---------------------------------------------------------
 * 目的は「ホーム画面に追加」のインストール要件を満たすことだけ。
 * **オフライン再生は目的にしない**（会話は毎時変わり、音声は /api/media 経由で
 * R2 から取るため、キャッシュすると古い枠を流してしまう）。
 *
 * キャッシュするのは `/js/` と `/img/` だけ（isCacheable）：
 *   - 画面の JS は参照 URL に内容ハッシュ（?v=…）が付くので、古いものが残っても
 *     次のデプロイでは URL が変わって取り直される（scripts/asset_versions.py）
 *   - 画像は内容が変わらない前提（差し替えるときはファイル名か URL を変える）
 * HTML・/api/*・/internal/*・/sounds/*・音声は **fetch を横取りしない**。
 * この線引きを広げると「古い台本・古い告知・古い効果音」が出る（npm run check:pwa）。
 *
 * 版を上げるときは CACHE の数字を上げる（activate で旧版を消す）。
 * ========================================================= */
'use strict';

const CACHE = 'kikimimi-static-v1';

/* インストール時に最低限だけ入れておく（manifest とアイコン）。
 * 失敗してもインストールは止めない（アイコン差し替え中・オフラインなど）。 */
const PRECACHE = [
  '/site.webmanifest',
  '/img/icon-192.png',
  '/img/icon-512.png',
  '/img/icon-maskable-512.png',
];

/* キャッシュしてよい URL か。**ここを広げないこと。** */
function isCacheable(url) {
  return url.pathname.startsWith('/js/') || url.pathname.startsWith('/img/');
}

/* キャッシュのキーは request.url で揃う（Request でも文字列でも同じ URL になる） */

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.all(
          PRECACHE.map((path) =>
            // cache.add は fetch して put する。`cache: 'reload'` で
            // ブラウザの HTTP キャッシュではなくネットワークから取り直す
            cache.add(new Request(path, { cache: 'reload' })).catch(() => {})
          )
        )
      )
      // 新旧が混ざらないよう、待たずに新しい SW を有効にする
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))
        )
      )
      // 開いている画面を新しい SW の管理下に置く（リロードを待たない）
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  // GET 以外（POST の /api/*・/internal/*）は横取りしない
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // 別オリジン（R2・フォント等）は素通し
  if (url.origin !== self.location.origin) return;
  // /js/ と /img/ 以外（HTML・/api/*・/internal/*・/sounds/*・音声）は素通し
  if (!isCacheable(url)) return;

  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(request).then((cached) => {
        const network = fetch(request)
          .then((response) => {
            // 200 系だけ保存する（404・429 を焼き付けない）
            if (response && response.ok) {
              cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          })
          // オフライン・失敗時はキャッシュがあればそれを使う
          .catch(() => cached);

        // cache-first（?v= で URL が変わる前提）＋裏で取り直す。
        // 裏の取得は waitUntil で延命しないと、SW が止められて更新が落ちる。
        event.waitUntil(network.catch(() => {}));

        return cached || network;
      })
    )
  );
});
