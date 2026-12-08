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
 *      フォールバック）。`/admin` が 200 でも「配信済み」ではない
 *   3) `/js/*` は `public/_headers` で 1 日キャッシュ。`?v=` を付けずに
 *      取り直すと**古い中身**が返り、差分があるように見える
 *
 * ここでは GET だけで確かめ、`?v=` 付きで取った中身のハッシュまで
 * 突き合わせる（＝キャッシュに騙されない）。HTML に書かれた `?v=` は
 * 全部拾うので、`app.js` だけでなく `admin.js` / `audio-engine.js` も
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

/* --- 2. /admin が運用コンソール（未デプロイの見分け） --- */
const admin = await get('/admin');
check('/admin が 200', admin.status === 200, `status=${admin.status}`);
const adminTitle = titleOf(admin.body);
check(
  '/admin が運用コンソールを返す',
  adminTitle.includes('運用コンソール'),
  adminTitle === titleOf(top?.body ?? '')
    ? 'トップページが返っている（未デプロイ: npm run pages:deploy:prod）'
    : adminTitle
);

/* --- 3. /admin のヘッダ（public/_headers + functions/_middleware.ts） --- */
const robots = admin.headers.get('x-robots-tag') || '';
check('/admin に X-Robots-Tag: noindex', robots.includes('noindex'), robots || '(無し)');
const cache = (admin.headers.get('cache-control') || '').toLowerCase();
check('/admin がキャッシュされない（no-store）', cache.includes('no-store'), cache || '(無し)');
// CSP はミドルウェアが上書きで入れる（_headers に書くとカンマ連結で壊れる）
const adminCsp = admin.headers.get('content-security-policy') || '';
check(
  '/admin の CSP が default-src none（外部スクリプトを読まない）',
  adminCsp.includes("default-src 'none'") && adminCsp.includes("script-src 'self'"),
  adminCsp || '(無し: 未デプロイか middleware 未反映)'
);
check(
  '/admin は referrer を送らない',
  (admin.headers.get('referrer-policy') || '').toLowerCase() === 'no-referrer',
  admin.headers.get('referrer-policy') || '(無し)'
);

/* --- 4. 画面の JS も配信されている（200 + index.html ではない） --- */
const adminJs = await get('/js/admin.js');
check('/js/admin.js が 200', adminJs.status === 200, `status=${adminJs.status}`);
check(
  '/js/admin.js が JS（HTML ではない）',
  (adminJs.headers.get('content-type') || '').includes('javascript') && !adminJs.body.startsWith('<!DOCTYPE'),
  `${adminJs.headers.get('content-type')} / ${adminJs.body.slice(0, 15)}`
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
await verifyStampedScripts('/admin', admin.body);

/* --- 8. トークンがあれば API まで通しで見る（読み取りのみ） --- */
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
    '停止状態と 24 枠が返る',
    json?.ok === true && Array.isArray(json?.slots) && json.slots.length === 24,
    `slots=${json?.slots?.length}`
  );
  check(
    'GET /internal/admin も no-store',
    (state.headers.get('cache-control') || '').includes('no-store'),
    state.headers.get('cache-control') || ''
  );
} else {
  warn('INTERNAL_TOKEN 未設定のため API の通し確認はスキップ（--token で指定可）');
}

/* --- 9. 次にデプロイできるか（トークン権限の事前確認） --- */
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
