#!/usr/bin/env node
/* =========================================================
 * 検索エンジン公開（SEO / GEO）のセルフテスト
 * ---------------------------------------------------------
 *   - robots.txt は本番ホストかつ ALLOW_INDEXING=1 のときだけ Allow + Sitemap
 *   - それ以外（プレビュー・未設定・0）は Disallow: /
 *   - ミドルウェアの X-Robots-Tag も ALLOW_INDEXING とホストで切り替わる
 *   - sitemap.xml / llms.txt・各ページの canonical / JSON-LD・_headers を検査
 *
 *   npm run check:seo
 * ========================================================= */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp', 'seo');
const PROD = 'kikimimi.lifewarelab.com';
const PREVIEW = 'closed-test.kiki-mimi-cafe.pages.dev';
const SITE = `https://${PROD}`;
// 運営の公式アカウント（Organization.sameAs に入れる 3 本: X / YouTube / note の紹介記事）
const SAME_AS = [
  'https://x.com/it_lifewarelab',
  'https://www.youtube.com/channel/UCiNpjSbr0bdwOJaBM-UXFYg',
  'https://note.com/it_lifewarelab/n/n517b8f6fb64f',
];
// OGP / Twitter カードの画像（1200×630・summary_large_image）。512px のアイコンで代用しない
const OG_IMAGE = `${SITE}/img/og-image.png`;

execSync(
  `npx tsc functions/robots.txt.ts functions/_middleware.ts --outDir "${OUT}" --target es2022 ` +
    '--module commonjs --moduleResolution node10 --skipLibCheck --strict ' +
    '--types @cloudflare/workers-types',
  { cwd: ROOT, stdio: 'inherit' }
);
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const require = createRequire(import.meta.url);
const { onRequestGet } = require(path.join(OUT, 'robots.txt.js'));
const { onRequest } = require(path.join(OUT, '_middleware.js'));

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

async function robots(host, env) {
  const response = await onRequestGet({
    request: new Request(`https://${host}/robots.txt`),
    env,
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function page(host, pathname, env) {
  let nextCalls = 0;
  const response = await onRequest({
    request: new Request(`https://${host}${pathname}`, {
      headers: { 'cf-connecting-ip': '203.0.113.40' },
    }),
    env,
    next: async () => {
      nextCalls += 1;
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
  });
  return { response, text: await response.text(), nextCalls };
}

/* --- 1. robots.txt --- */
{
  const closed = await robots(PROD, { PRODUCTION_HOST: PROD });
  check('本番・ALLOW_INDEXING 未設定の robots.txt は 200', closed.status === 200);
  check('未設定は Disallow: /', closed.text.includes('Disallow: /'));
  check('未設定は Sitemap を案内しない', !closed.text.includes('Sitemap:'));
  check('未設定は Allow: / を出さない', !/^Allow: \/$/m.test(closed.text));
  check('未設定はキャッシュしない', (closed.headers.get('cache-control') || '').includes('no-store'));

  const zero = await robots(PROD, { PRODUCTION_HOST: PROD, ALLOW_INDEXING: '0' });
  check('ALLOW_INDEXING=0 は Disallow: /', zero.text.includes('Disallow: /'));

  const open = await robots(PROD, { PRODUCTION_HOST: PROD, ALLOW_INDEXING: '1' });
  check('本番＋ALLOW_INDEXING=1 は Allow: /', /^Allow: \/$/m.test(open.text));
  check('公開時は Sitemap を案内する', open.text.includes(`Sitemap: ${SITE}/sitemap.xml`));
  check(
    '公開時も /admin・/internal・/api は Disallow',
    ['Disallow: /admin', 'Disallow: /admin.html', 'Disallow: /internal/', 'Disallow: /api/'].every((line) =>
      open.text.includes(line)
    )
  );
  check('公開時はキャッシュしてよい', (open.headers.get('cache-control') || '').includes('public'));

  const preview = await robots(PREVIEW, { PRODUCTION_HOST: PROD, ALLOW_INDEXING: '1' });
  check('プレビューは ALLOW_INDEXING=1 でも Disallow: /', preview.text.includes('Disallow: /'));
  check('プレビューは Sitemap を案内しない', !preview.text.includes('Sitemap:'));

  const noHost = await robots(PROD, { ALLOW_INDEXING: '1' });
  check('PRODUCTION_HOST 未設定は安全側で Disallow', noHost.text.includes('Disallow: /'));
}

/* --- 2. ミドルウェアの X-Robots-Tag --- */
{
  const closed = await page(PROD, '/', { PRODUCTION_HOST: PROD });
  check(
    '本番・未設定の / は X-Robots-Tag: noindex',
    (closed.response.headers.get('x-robots-tag') || '').includes('noindex'),
    closed.response.headers.get('x-robots-tag') || '(無し)'
  );

  const openEnv = { PRODUCTION_HOST: PROD, ALLOW_INDEXING: '1' };
  const open = await page(PROD, '/', openEnv);
  check('本番＋ALLOW_INDEXING=1 の / は noindex を付けない', !open.response.headers.has('x-robots-tag'));

  const about = await page(PROD, '/about.html', openEnv);
  check('公開時の /about.html も noindex を付けない', !about.response.headers.has('x-robots-tag'));

  const preview = await page(PREVIEW, '/', openEnv);
  check(
    'プレビューは ALLOW_INDEXING=1 でも noindex',
    (preview.response.headers.get('x-robots-tag') || '').includes('noindex')
  );

  const admin = await page(PROD, '/admin.html', openEnv);
  check(
    '公開時も /admin.html は 404 + noindex',
    admin.response.status === 404 && /noindex/.test(admin.response.headers.get('x-robots-tag') || '')
  );

  const local = await page('localhost', '/admin.html', openEnv);
  check('ローカルの /admin.html も noindex', (local.response.headers.get('x-robots-tag') || '').includes('noindex'));
}

/* --- 3. sitemap.xml / llms.txt --- */
{
  const sitemapPath = path.join(ROOT, 'public', 'sitemap.xml');
  const llmsPath = path.join(ROOT, 'public', 'llms.txt');
  check('public/sitemap.xml がある', fs.existsSync(sitemapPath));
  check('public/llms.txt がある', fs.existsSync(llmsPath));

  const sitemap = fs.existsSync(sitemapPath) ? fs.readFileSync(sitemapPath, 'utf8') : '';
  check('sitemap は xml + urlset', sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>') && sitemap.includes('urlset'));
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const expected = [
    `${SITE}/`,
    `${SITE}/about`,
    `${SITE}/guide`,
    `${SITE}/terms`,
    `${SITE}/privacy`,
    `${SITE}/disclaimer`,
  ];
  check('sitemap に 6 URL が本番ドメインで載る', expected.every((url) => urls.includes(url)), urls.join(', '));
  check('sitemap に lastmod がある', /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/.test(sitemap));
  check('sitemap の URL は拡張子なし（Pages の 308 と一致）', urls.every((url) => !url.endsWith('.html')));

  const llms = fs.existsSync(llmsPath) ? fs.readFileSync(llmsPath, 'utf8') : '';
  check('llms.txt に公式 URL と sitemap がある', llms.includes(SITE + '/') && llms.includes(`${SITE}/sitemap.xml`));
  check(
    'llms.txt にご案内ページのリンクがある',
    ['/about', '/guide', '/terms', '/privacy', '/disclaimer'].every((p) => llms.includes(`${SITE}${p}`))
  );
  check('llms.txt に引用時の注意がある', llms.includes('引用時の注意'));
  check(
    'llms.txt に公式アカウント（X / YouTube）と紹介記事（note）がある',
    llms.includes('公式アカウント') && SAME_AS.every((u) => llms.includes(u))
  );
  /* GEO: 生成AIが答えを組み立てるのに使う事実（枠・音量・利用シーン）を地の文で持つ */
  check(
    'llms.txt に配信枠・音量・利用シーンの事実がある',
    ['配信枠', '音量', '利用シーン', '作業用BGM'].every((word) => llms.includes(word))
  );
}


/* --- 4. 各ページの head / フッター --- */
{
  const pages = [
    ['index.html', `${SITE}/`],
    ['about.html', `${SITE}/about`],
    ['guide.html', `${SITE}/guide`],
    ['terms.html', `${SITE}/terms`],
    ['privacy.html', `${SITE}/privacy`],
    ['disclaimer.html', `${SITE}/disclaimer`],
  ];
  for (const [name, url] of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', name), 'utf8');
    check(`${name} に canonical`, html.includes(`<link rel="canonical" href="${url}">`));
    /* Cloudflare Pages は `/about.html` を `/about` へ 308 で転送する。canonical が
       転送 URL を指さないこと、内部リンクが 308 を挟まないことを固定する。 */
    check(
      `${name} の canonical は拡張子なし（Pages の 308 と一致）`,
      !/rel="canonical" href="[^"]*\.html"/.test(html)
    );
    check(
      `${name} に .html への内部リンクが無い`,
      !/href="\.\/[^"]*\.html/.test(html)
    );
    check(`${name} に og:url`, html.includes(`<meta property="og:url" content="${url}">`));
    check(`${name} に JSON-LD`, html.includes('application/ld+json'));
    check(
      `${name} に analytics.js（defer）`,
      /<script src="\.\/js\/analytics\.js\?v=[0-9a-f]{8}" defer><\/script>/.test(html)
    );
    if (name !== 'index.html') {
      check(`${name} に BreadcrumbList`, html.includes('"@type":"BreadcrumbList"'));
    }
    /* 運営の公式アカウント（X / YouTube / note）。同じ実体であることを裏付ける（GEO）。 */
    check(
      `${name} の Organization に同じ公式アカウント（X / YouTube / note）`,
      SAME_AS.every((u) => html.includes(`"sameAs":`) && html.includes(`"${u}"`))
    );
    check(`${name} に twitter:site（@it_lifewarelab）`, html.includes(`<meta name="twitter:site" content="@it_lifewarelab">`));
    /* OGP / Twitter カード: 1200×630 の専用画像を summary_large_image で出す */
    check(`${name} の og:image が 1200×630 の専用画像`, html.includes(`<meta property="og:image" content="${OG_IMAGE}">`)
      && html.includes('<meta property="og:image:width" content="1200">')
      && html.includes('<meta property="og:image:height" content="630">'));
    check(`${name} に twitter:card=summary_large_image`, html.includes('<meta name="twitter:card" content="summary_large_image">'));
  }

  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check(
    'トップのフッターにご案内ページへのリンク',
    ['about', 'guide', 'terms', 'privacy', 'disclaimer'].every((p) =>
      index.includes(`href="./${p}"`)
    )
  );
  check(
    'トップの WebSite に運営（Organization）を紐づけ',
    /"@type":"WebSite"[\s\S]*?"publisher":\{"@id":"[^"]+#organization"\}/.test(index)
  );
  check(
    'トップの WebApplication に無料（offers price=0）',
    index.includes('"offers":{"@type":"Offer","price":"0","priceCurrency":"JPY"}')
  );
  check(
    'トップの Organization に同じ公式アカウント（X / YouTube / note）',
    index.includes('"sameAs":[') && SAME_AS.every((u) => index.includes(`"${u}"`))
  );

  const about = fs.readFileSync(path.join(ROOT, 'public', 'about.html'), 'utf8');
  check('about.html に FAQPage の構造化データ', about.includes('"@type":"FAQPage"'));
  check('about.html から guide.html へのリンク', about.includes('href="./guide"'));
  check(
    'about.html に公式アカウント（X / YouTube / note）へのリンク',
    SAME_AS.every((u) => about.includes(`href="${u}"`))
  );

  const guide = fs.readFileSync(path.join(ROOT, 'public', 'guide.html'), 'utf8');
  check('guide.html に Article（headline / datePublished / author）',
    ['"@type":"Article"', '"headline":', '"datePublished":', '"author":{"@id":"' + SITE + '/#organization"}'].every((s) =>
      guide.includes(s)
    ));
  check('guide.html に FAQPage の構造化データ', guide.includes('"@type":"FAQPage"'));
  check('guide.html に FAQPage の @id（#faq）', guide.includes(`"@id":"${SITE}/guide#faq"`));
  check('guide.html にシーンの見出し（作業用BGM / 寝る前の聞き流し）',
    ['作業用BGM', '寝る前の聞き流し'].every((word) => guide.includes(word)));
  check('guide.html にパンくずの親（トップ）', guide.includes(`"item":"${SITE}/"`));

  /* 公式サイトの案内: 文字列の部分一致ではなく、URL をパースしてホスト名を完全一致で見る
     （部分一致だと evil-kikimimi.lifewarelab.com や他人のホストのパスに埋め込まれた
       本番ドメインでも通ってしまうため） */
  const aboutHosts = new Set();
  for (const m of about.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    try {
      aboutHosts.add(new URL(m[0]).hostname);
    } catch {
      /* 切れた URL は無視 */
    }
  }
  check('about.html に公式サイトの案内', aboutHosts.has(PROD), [...aboutHosts].join(', '));
}

/* --- 5. 配信ヘッダ・設定テンプレート --- */
{
  const headers = fs.readFileSync(path.join(ROOT, 'public', '_headers'), 'utf8');
  check(
    '_headers に /sitemap.xml の Content-Type',
    /\/sitemap\.xml[\s\S]*?Content-Type: application\/xml; charset=utf-8/.test(headers)
  );
  check(
    '_headers に /llms.txt の Content-Type',
    /\/llms\.txt[\s\S]*?Content-Type: text\/plain; charset=utf-8/.test(headers)
  );
  check('_headers で sitemap/llms をキャッシュする', (headers.match(/max-age=3600/g) || []).length >= 2);

  const example = fs.readFileSync(path.join(ROOT, 'wrangler.toml.example'), 'utf8');
  check('wrangler.toml.example に PRODUCTION_HOST', /PRODUCTION_HOST = "kikimimi\.lifewarelab\.com"/.test(example));
  check('wrangler.toml.example の ALLOW_INDEXING は 1（公開中）', /ALLOW_INDEXING = "1"/.test(example));
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nseo checks passed');

