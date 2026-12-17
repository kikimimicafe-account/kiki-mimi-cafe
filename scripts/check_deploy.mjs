#!/usr/bin/env node
/* =========================================================
 * 配信後の疎通確認（本番 / プレビュー）
 * ---------------------------------------------------------
 * 「配信したつもり」を潰すための確認。2026-12-08 の実測で、
 * 手で叩いていた 3 つのコマンドはどれも当てにならないことが分かった。
 *
 *   1) `curl -sI` は HEAD。Pages の Functions には届かず、静的配信の
 *      index.html が 200 で返る（`/api/current` でも HTML が返った）
 *   2) 存在しないパスは **200 + index.html**（プロジェクト側の SPA
 *      フォールバック）。200 だけでは「配信済み」を判断できない
 *      （`/admin` だけは middleware が 404 にする＝画面は public/ に無い）
 *   3) `/js/*` は `public/_headers` で 1 日キャッシュ。`?v=` を付けずに
 *      取り直すと**古い中身**が返り、差分があるように見える
 *
 * ここでは GET だけで確かめ、`?v=` 付きで取った中身のハッシュまで
 * 突き合わせる（＝キャッシュに騙されない）。HTML に書かれた `?v=` は
 * 全部拾うので、`app.js` だけでなく `audio-engine.js` なども
 * 手元と一致しているかを見る。SPA フォールバックを検出したら警告する
 * （200 を「配信済み」と読み違えないため）。
 *
 *   npm run check:deploy                                  # 本番
 *   npm run check:deploy -- --base http://localhost:8788   # ローカル
 *   npm run check:deploy -- --token xxxx                   # API まで通しで見る
 *
 * `.env` があれば自動で読む（既存の環境変数が優先）。`INTERNAL_TOKEN` が
 * 入っていれば API 通し確認、`CLOUDFLARE_API_TOKEN` が入っていれば
 * 「次にデプロイできるか（Pages 権限）」まで判定する。
 * ========================================================= */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

const argv = process.argv.slice(2);
/** `--name value` の値（無ければ null） */
function argOf(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

/** `.env` を読む（既存の環境変数を優先。`scripts/*.py` の `load_dotenv` と同じ扱い） */
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const matched = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!matched || process.env[matched[1]] !== undefined) continue;
    process.env[matched[1]] = matched[2].replace(/\r$/, '').trim().replace(/^["']|["']$/g, '');
  }
}

loadEnvFile(path.join(ROOT, '.env'));

const BASE = (argOf('--base') || process.env.SITE_BASE_URL || 'https://kikimimi.lifewarelab.com')
  .trim()
  .replace(/\/+$/, '');
const TOKEN = argOf('--token') || process.env.INTERNAL_TOKEN || '';

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

const warnings = [];
function warn(label) {
  warnings.push(label);
  console.log(`[warn] ${label}`);
}

/** GET（HEAD は Functions に届かないので使わない） */
async function get(pathname, headers = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    headers: { 'user-agent': 'check_deploy', 'cache-control': 'no-cache', ...headers },
  });
  const body = await response.text();
  return { status: response.status, headers: response.headers, body };
}

/** 改行コードを揃えた内容の sha256 先頭 8 桁（`scripts/asset_versions.py` と同じ） */
function contentHash(bytes) {
  const lf = bytes.toString('utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(lf, 'utf8').digest('hex').slice(0, 8);
}

function titleOf(html) {
  const matched = /<title>([^<]*)<\/title>/.exec(html);
  return matched ? matched[1].trim() : '';
}

console.log(`=== 配信後の確認: ${BASE}`);


/* --- 1. トップ（配信の基準点） --- */
let top = null;
try {
  top = await get('/');
} catch (error) {
  check('トップ（/）が取れる', false, String(error));
}
if (top) {
  check('トップ（/）が 200', top.status === 200, `status=${top.status}`);
  check('トップのタイトルがプレイヤー', titleOf(top.body).includes('聞き耳カフェ'), titleOf(top.body));
}

/* --- 2. /admin は本番に存在しない（404・fail-closed。画面は tools/admin） --- */
const admin = await get('/admin');
check(
  '/admin は 404（画面を配らない）',
  admin.status === 404,
  `status=${admin.status}${
    admin.status === 200
      ? '（未デプロイ: 古い public/admin.html がまだ配信されています。npm run pages:deploy:prod）'
      : ''
  }`
);
check(
  '/admin の本文は JSON（index.html へフォールバックしない）',
  /"error"\s*:\s*"not_found"/.test(admin.body),
  admin.body.slice(0, 60)
);

/* --- 3. /admin の 404 にも守りを付ける（noindex・no-store） --- */
const robots = admin.headers.get('x-robots-tag') || '';
check('/admin の 404 にも X-Robots-Tag: noindex', robots.includes('noindex'), robots || '(無し)');
const cache = (admin.headers.get('cache-control') || '').toLowerCase();
check('/admin の 404 はキャッシュされない（no-store）', cache.includes('no-store'), cache || '(無し)');
for (const alias of ['/admin/', '/admin.html']) {
  const response = await get(alias);
  check(`${alias} も 404`, response.status === 404, `status=${response.status}`);
}

/* --- 4. 画面の JS も配らない（tools/admin はローカル配信だけで読む） --- */
const adminJs = await get('/js/admin.js');
check(
  '/js/admin.js は JavaScript として配信されない',
  adminJs.status === 404 || !(adminJs.headers.get('content-type') || '').includes('javascript'),
  `status=${adminJs.status} / ${adminJs.headers.get('content-type') || '(無し)'}`
);

/* --- 5. 未認証の /internal/admin は 401（Function が居る証拠） --- */
const api = await get('/internal/admin');
check('/internal/admin は認証なしで 401', api.status === 401, `status=${api.status}`);
check(
  '/internal/admin の 401 が JSON',
  (api.headers.get('content-type') || '').includes('application/json'),
  api.headers.get('content-type') || ''
);

/* --- 6. 不明なパスは 404（SPA フォールバックの検出） --- */
const probe = await get('/__deploy_probe__');
if (probe.status === 200 && titleOf(probe.body) === titleOf(top?.body ?? '')) {
  warn('不明なパスが 200 + index.html（SPA フォールバック）— 200 だけでは「配信済み」を判断できません');
} else {
  check('不明なパスは 404', probe.status === 404, `status=${probe.status}`);
}

/* --- 7. 配信されている中身が手元と同じ（?v= と照合） --- */
/**
 * HTML 中の `./js/xxx.js?v=hhhhhhhh` を全部拾い、手元と配信物の両方を照合する。
 * `?v=` を付けて取り直すのが要点（`public/_headers` で `/js/*` は 1 日キャッシュされ、
 * 付けずに取ると**古い中身**を見せられる）。
 */
async function verifyStampedScripts(label, body) {
  const refs = [...body.matchAll(/(?:\.\/|\/)js\/([\w.-]+\.js)\?v=([0-9a-f]{8})/g)].map((m) => ({
    file: m[1],
    stamp: m[2],
  }));
  if (!refs.length) {
    warn(`${label}: js/*.js?v= の参照が見つかりません（内容の照合をスキップ）`);
    return;
  }
  for (const { file, stamp } of refs) {
    const localPath = path.join(PUBLIC, 'js', file);
    const local = fs.existsSync(localPath) ? contentHash(fs.readFileSync(localPath)) : null;
    check(`${label}: 手元の js/${file} が ?v= と一致`, local === stamp, `手元=${local} / HTML=${stamp}`);
    const served = await get(`/js/${file}?v=${stamp}`);
    // 「配信中の中身」を **手元のファイル** と比べる（`?v=` の自己一致だけ見ると、
    // 古い JS が配信されたままでも通ってしまう）。
    check(
      `${label}: 配信中の js/${file} が手元と同じ`,
      served.status === 200 && local !== null && contentHash(served.body) === local,
      `配信=${contentHash(served.body)} / 手元=${local} / HTML=${stamp}`
    );
  }
}

await verifyStampedScripts('/', top?.body ?? '');
// 画面（tools/admin）は配信しないので、照合するのはプレイヤーの HTML だけ

/* --- 8. PWA（ホーム画面に追加）の配信契約 --- */
// `/sw.js` は `Cache-Control: no-cache` でないと、更新した SW が最大 4 時間
// ブラウザに残って `CACHE` の版上げが効かない（public/_headers）。
const swRes = await get('/sw.js');
const swLocal = contentHash(fs.readFileSync(path.join(PUBLIC, 'sw.js')));
check('/sw.js が配信されている', swRes.status === 200, `status=${swRes.status}`);
check(
  '/sw.js の中身が手元と同じ',
  swRes.status === 200 && contentHash(swRes.body) === swLocal,
  `配信=${contentHash(swRes.body)} / 手元=${swLocal}`
);
const swCache = (swRes.headers.get('cache-control') || '').toLowerCase();
// `public/_headers` は `/sw.js` を no-store にしているが、Cloudflare ゾーンの
// Browser Cache TTL（4 時間）がカスタムドメインでは `max-age=14400` に書き換える
// （`*.pages.dev` では no-store のまま。2026-12 実測）。ゾーン設定はこの
// リポジトリからは変えられないので、上書きされている場合は注意として出す。
// SW 本体は `app.js` の `updateViaCache: 'none'` で毎回取りに行くため実害はない。
const swMaxAge = Number((/max-age=(\d+)/.exec(swCache) || [])[1] || 0);
if (swCache.includes('no-store') || swCache.includes('no-cache')) {
  check('/sw.js はキャッシュされない（no-store / no-cache）', true, swCache);
} else if (swMaxAge > 0 && swMaxAge <= 14400) {
  warn(`/sw.js が max-age=${swMaxAge}（ゾーンの Browser Cache TTL による上書き）`);
} else {
  check('/sw.js が 1 日キャッシュされていない', false, swCache || '(ヘッダなし)');
}

const manifestRes = await get('/site.webmanifest');
check('/site.webmanifest が配信されている', manifestRes.status === 200, `status=${manifestRes.status}`);
check(
  '/site.webmanifest の Content-Type は application/manifest+json',
  (manifestRes.headers.get('content-type') || '').includes('application/manifest+json'),
  manifestRes.headers.get('content-type') || ''
);
let liveManifest = null;
try {
  liveManifest = JSON.parse(manifestRes.body);
} catch {
  liveManifest = null;
}
check('配信中の manifest が JSON として読める', !!liveManifest);
check('配信中の manifest の id は /', liveManifest?.id === '/', String(liveManifest?.id));
check(
  '配信中の manifest が standalone',
  liveManifest?.display === 'standalone',
  String(liveManifest?.display)
);

/* --- 9. トークンがあれば API まで通しで見る（読み取りのみ） --- */
if (TOKEN) {
  const state = await get('/internal/admin', { authorization: `Bearer ${TOKEN}` });
  let json = null;
  try {
    json = JSON.parse(state.body);
  } catch {
    json = null;
  }
  check(
    'GET /internal/admin が 200 かつ JSON',
    state.status === 200 && json?.ok === true,
    `status=${state.status} / ${state.body.slice(0, 40)}`
  );
  check(
    '状態と配信キューの候補（slots・queue）が返る（固定の 48 枠ではない）',
    json?.ok === true &&
      Array.isArray(json?.slots) &&
      json.slots.length > 0 &&
      Array.isArray(json?.queue) &&
      json.slotMinutes === undefined,
    `slots=${json?.slots?.length} queue=${json?.queue?.length} slotMinutes=${json?.slotMinutes}`
  );
  check(
    'GET /internal/admin も no-store',
    (state.headers.get('cache-control') || '').includes('no-store'),
    state.headers.get('cache-control') || ''
  );
} else {
  warn('INTERNAL_TOKEN 未設定のため API の通し確認はスキップ（--token で指定可）');
}

/* --- 10. 次にデプロイできるか（トークン権限の事前確認） --- */
const cfToken = process.env.CLOUDFLARE_API_TOKEN || '';
const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID || '';
if (cfToken && cfAccount) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/pages/projects?per_page=1`,
    { headers: { authorization: `Bearer ${cfToken}` } }
  );
  const payload = await res.json().catch(() => null);
  if (res.ok && payload?.success) {
    check('CLOUDFLARE_API_TOKEN で Pages を参照できる（pages:deploy:* が通る）', true);
  } else {
    warn(
      `CLOUDFLARE_API_TOKEN に Cloudflare Pages の権限が無い（pages:deploy:* は Authentication error [code: 10000] で失敗します）— ${
        payload?.errors?.[0]?.message ?? `HTTP ${res.status}`
      }`
    );
  }
}

if (failed) {
  console.error(`\n${failed} 件の NG。配信手順は docs/ADMIN.md §1 を参照（npm run pages:deploy:prod）`);
  process.exit(1);
}
console.log(`\nALL OK${warnings.length ? `（warn ${warnings.length} 件）` : ''}`);
