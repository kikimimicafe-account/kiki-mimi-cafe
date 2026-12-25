# -*- coding: utf-8 -*-
"""Generate KIKI-MIMI static info pages (about / terms / privacy / disclaimer).

共通の head（Tailwind 設定・フォント）と、ヘッダー・ページ内ナビ・
フッター（ご案内リンク + LifeWareLab ロゴ）を 1 か所で管理するための
ビルド用スクリプト。出力は public/ 配下の静的 HTML。

音声・効果音のクレジット（VOICEVOX / Pixabay）は利用規約の第3条に集約する
（フッターには置かない。`public/index.html` からは `terms.html#credits` へリンク）。

使い方: `python scripts/gen_pages.py`（`npm run pages:build`）
本文を直すときはこのファイルを編集して再生成する（HTML を直接編集しない）。
"""
import json
from html import escape as html_escape
from pathlib import Path
from textwrap import indent
from xml.sax.saxutils import escape as xml_escape

from asset_versions import stamp_dir

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public"

UPDATED = "2026-12-25"
UPDATED_LABEL = "2026.12.25 改定"

# ページ内ナビの並び。`guide.html`（シーン別ガイド）は about の次＝入口に近い位置に置く。
NAV_ITEMS = [
    ("about.html", "KIKI-MIMIについて"),
    ("guide.html", "楽しみ方ガイド"),
    ("terms.html", "利用規約"),
    ("privacy.html", "プライバシーポリシー"),
    ("disclaimer.html", "免責事項"),
]

# 音域の低い順（おおよその F0 中央値）に並べる。追加時は characters の
# voicevox_credit_name と同じ表記で足すこと。
SPEAKERS = [
    "青山龍星",
    "雀松朱司",
    "玄野武宏",
    "白上虎太郎",
    "九州そら",
    "もち子さん",
    "春日部つむぎ",
    "雨晴はう",
]
# 話者名の途中で折り返さないよう、名前ごとに nowrap で囲む
CREDIT_VOICEVOX = "VOICEVOX:" + " / ".join(
    f'<span class="whitespace-nowrap">{name}</span>' for name in SPEAKERS
)

CONFIG = """  <script id="tailwind-config">/** @type {import('tailwindcss').Config} */
globalThis.tailwind = globalThis.tailwind || {};
globalThis.tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        'primary': '#FFB778',
        'on-primary': '#4C2700',
        'primary-container': '#C9823E',
        'on-primary-container': '#2E1500',
        'secondary': '#E9BE9B',
        'on-secondary': '#452A11',
        'secondary-container': '#452A11',
        'on-secondary-container': '#FFDCC1',
        'background': '#18120D',
        'on-background': '#EEE0D7',
        'surface': '#18120D',
        'surface-container-low': '#211A15',
        'surface-container': '#251E19',
        'surface-container-high': '#302923',
        'surface-container-highest': '#3B332D',
        'on-surface': '#EEE0D7',
        'on-surface-variant': '#D7C3B4',
        'outline': '#A08D80',
        'outline-variant': '#524439',
        'error': '#FFB4AB',
        'on-error': '#690005',
      },
      borderRadius: {
        'sm': '6px',
        'DEFAULT': '12px',
        'md': '14px',
        'lg': '18px',
        'xl': '24px',
        'full': '9999px',
      },
      spacing: {
        'gutter-xs': '4px',
        'gutter-sm': '8px',
        'gutter-md': '16px',
        'gutter-lg': '24px',
        'gutter-xl': '32px',
        'section': '40px',
        'page-margin': '24px',
      },
      fontFamily: {
        'display': ['"Shippori Mincho"', 'sans-serif'],
        'headline': ['"Shippori Mincho"', 'sans-serif'],
        'title': ['"Noto Sans JP"', 'sans-serif'],
        'body': ['"Noto Sans JP"', 'sans-serif'],
        'label': ['"Noto Sans JP"', 'sans-serif'],
        'mono': ['"JetBrains Mono"', 'monospace'],
      },
      fontSize: {
        'display-lg': ['36px', { lineHeight: '44px', letterSpacing: '2.5px', fontWeight: '500' }],
        'display-lg-mobile': ['30px', { lineHeight: '38px', letterSpacing: '2px', fontWeight: '500' }],
        'headline-lg': ['22px', { lineHeight: '34px', letterSpacing: '0.5px', fontWeight: '500' }],
        'headline-md': ['18px', { lineHeight: '30px', letterSpacing: '0.4px', fontWeight: '500' }],
        'title-md': ['15px', { lineHeight: '22px', letterSpacing: '0.2px', fontWeight: '500' }],
        'body-lg': ['17px', { lineHeight: '30px', letterSpacing: '0.3px', fontWeight: '400' }],
        'body-md': ['14px', { lineHeight: '22px', letterSpacing: '0.1px', fontWeight: '400' }],
        'body-sm': ['12px', { lineHeight: '18px', letterSpacing: '0.2px', fontWeight: '400' }],
        'label-lg': ['14px', { lineHeight: '20px', letterSpacing: '0.5px', fontWeight: '500' }],
        'label-md': ['12px', { lineHeight: '16px', letterSpacing: '0.4px', fontWeight: '500' }],
        'label-sm': ['11px', { lineHeight: '16px', letterSpacing: '0.5px', fontWeight: '400' }],
        'mono-sm': ['12px', { lineHeight: '16px', letterSpacing: '0.5px', fontWeight: '400' }],
      },
      transitionDuration: {
        'state-change': '180ms',
        'surface-enter': '350ms',
        'dialogue-fade': '450ms',
      },
      transitionDelay: {
        'state-change': '0ms',
        'surface-enter': '0ms',
        'dialogue-fade': '0ms',
      },
      transitionTimingFunction: {
        'state-change': 'ease-out',
        'surface-enter': 'cubic-bezier(0.2, 0, 0, 1)',
        'dialogue-fade': 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
    },
  },
};
if (typeof module !== 'undefined') module.exports = globalThis.tailwind.config;
</script>
"""

LINK = ('underline decoration-outline-variant/60 underline-offset-2 '
        'hover:text-on-surface-variant transition-colors duration-state-change')
INLINE_LINK = ('underline decoration-outline/40 underline-offset-2 '
               'hover:text-on-surface-variant transition-colors duration-state-change')
LOGO_SRC = "./img/lifewarelab-logo.svg"
SITE_URL = "https://kikimimi.lifewarelab.com"
LAB_URL = "https://lifewarelab.com/"
# 運営の公式アカウント（X / YouTube / note）。Organization.sameAs に入れて、
# 「このサイト」と「この運営」が同じ実体であることを検索・AI に裏付ける（GEO）。
X_URL = "https://x.com/it_lifewarelab"
X_HANDLE = "@it_lifewarelab"
YOUTUBE_URL = "https://www.youtube.com/channel/UCiNpjSbr0bdwOJaBM-UXFYg"
# note の記事（プロジェクトの紹介）。プロフィールではなく記事 URL を sameAs に置く
# （運営のアカウントではなく「この取り組みについて書いた記事」を指すため）。
NOTE_URL = "https://note.com/it_lifewarelab/n/n517b8f6fb64f"
SAME_AS = [X_URL, YOUTUBE_URL, NOTE_URL]
SITE_NAME = "KIKI-MIMI｜聞き耳カフェ メアリー"
# OGP / Twitter カードの画像。1200×630（X の summary_large_image と各 SNS の共通サイズ）。
# 画像は public/img/og-image.png（看板の意匠・ロゴ）。512px のアイコンを代用しない。
OG_IMAGE = SITE_URL + "/img/og-image.png"
OG_IMAGE_WIDTH = 1200
OG_IMAGE_HEIGHT = 630
OG_IMAGE_ALT = "KIKI-MIMI（聞き耳カフェ メアリー）の看板"
# 利用規約に載せる連絡先（+ 付きアドレスでフィルタリングできるようにする）
CONTACT_EMAIL = "info+kikimimi@lifewarelab.com"
# Cloudflare の Email Address Obfuscation（Scrape Shield）は素のアドレスを
# `[email protected]` に置き換えるため、`+` と `@` を実体参照で書く。
# ブラウザは表示・mailto とも実アドレスに戻して扱う（難読化の対象から外れる）。
CONTACT_EMAIL_HTML = CONTACT_EMAIL.replace("+", "&#43;").replace("@", "&#64;")


def a(href, text, external=False, cls=INLINE_LINK):
    attrs = f' href="{href}" class="{cls}"'
    if external:
        attrs += ' target="_blank" rel="noopener noreferrer"'
    return f"<a{attrs}>{text}</a>"


def h2(text):
    return ('<h2 class="font-headline text-headline-md text-on-surface" '
            f'data-design-text-token="headline-md">{text}</h2>')


def h3(text):
    return ('<h3 class="font-title text-title-md text-on-surface" '
            f'data-design-text-token="title-md">{text}</h3>')


def p(text):
    return ('<p class="font-body text-body-md text-on-surface-variant text-pretty max-w-prose" '
            f'data-design-text-token="body-md">{text}</p>')


def p_sm(text):
    return ('<p class="font-body text-body-sm text-on-surface-variant text-pretty max-w-prose" '
            f'data-design-text-token="body-sm">{text}</p>')


def note(text):
    return ('<p class="font-body text-label-sm text-outline text-pretty" '
            f'data-design-text-token="label-sm">{text}</p>')


def ul(items):
    lis = "\n".join(
        '  <li class="font-body text-body-md text-pretty" data-design-text-token="body-md">'
        f'{item}</li>' for item in items
    )
    return ('<ul class="flex flex-col gap-gutter-xs pl-gutter-md list-disc text-on-surface-variant">\n'
            f'{lis}\n</ul>')


def callout(title, *blocks):
    inner = "\n".join(blocks)
    return ('<div class="rounded bg-surface-container-low border border-outline-variant/40 '
            'p-gutter-md flex flex-col gap-gutter-xs">\n'
            f'  {h3(title)}\n' + indent(inner, '  ') + '\n</div>')


def section(title, *blocks, anchor=None):
    body = "\n".join(blocks)
    id_attr = f' id="{anchor}"' if anchor else ""
    return (f'<section{id_attr} class="flex flex-col gap-gutter-sm">\n'
            f'  {h2(title)}\n'
            + indent(body, '  ') + '\n'
            '</section>')


def faq_blocks(items):
    """Q&A の並び（見出し h3 ＋ 回答 p）。FAQPage の JSON-LD と同じ文面を使う。"""
    return [
        '<div class="flex flex-col gap-gutter-xs">\n'
        f'  {h3(question)}\n'
        f'  {p(answer)}\n'
        '</div>'
        for question, answer in items
    ]


def faq_schema(items, page_path, anchor="faq"):
    """FAQPage の JSON-LD（本文の Q&A と一致させる）。"""
    return {
        "@type": "FAQPage",
        "@id": page_url(page_path) + f"#{anchor}",
        "mainEntity": [
            {
                "@type": "Question",
                "name": question,
                "acceptedAnswer": {"@type": "Answer", "text": answer},
            }
            for question, answer in items
        ],
    }


CHIP_BASE = ('px-gutter-sm py-gutter-xs rounded-sm border font-label text-label-sm '
             'transition-colors duration-state-change focus-visible:outline '
             'focus-visible:outline-2 focus-visible:outline-offset-2 '
             'focus-visible:outline-primary')


def doc_nav(active):
    chips = []
    for href, label in NAV_ITEMS:
        if href == active:
            chips.append(f'  <a href="{href_for(href)}" class="{CHIP_BASE} border-primary/70 '
                         f'bg-primary/10 text-primary" aria-current="page">{label}</a>')
        else:
            chips.append(f'  <a href="{href_for(href)}" class="{CHIP_BASE} border-outline-variant/50 '
                         f'bg-surface-container-high text-on-surface-variant '
                         f'hover:border-primary/50 hover:text-primary">{label}</a>')
    return ('<nav aria-label="ご案内ページ" class="flex flex-wrap gap-gutter-xs">\n'
            + "\n".join(chips) + '\n</nav>')


def footer_nav():
    links = "\n".join(
        f'  <a href="{href_for(href)}" class="{LINK}">{label}</a>' for href, label in NAV_ITEMS
    )
    return ('<nav aria-label="ご案内" class="flex flex-wrap items-center justify-center '
            'gap-x-gutter-sm gap-y-1 font-body text-label-sm text-outline">\n'
            f'{links}\n</nav>')


def page_url(path):
    """サイト内パスを正規 URL（canonical）にする。"""
    clean = str(path or "/").strip()
    if not clean.startswith("/"):
        clean = "/" + clean
    return SITE_URL + clean


def page_slug(filename):
    """ファイル名 → URL のパス（拡張子なし）。

    Cloudflare Pages は `/about.html` を `/about` へ **308 で転送**する
    （HTML の拡張子を落とす既定の挙動）。canonical / sitemap / 内部リンクが
    `.html` のままだと「canonical が転送 URL を指す」状態になるため、
    最初から 200 で返る拡張子なしの URL を使う。
    """
    name = filename[:-5] if filename.endswith(".html") else filename
    return "/" + name


def href_for(filename):
    """ページ内リンクの href（`./about` など。拡張子なし）。"""
    return "." + page_slug(filename)


def json_ld(data):
    """JSON-LD を 1 行の script にする（`</` を壊さない）。"""
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    return f'<script type="application/ld+json">{raw}</script>'


def page_schema(title, description, path, page_type="WebPage", schema_extra=None):
    """ページ共通の構造化データ（WebSite / Organization / WebPage + 追加分）。

    - WebSite には運営（Organization）を紐づける（サイトと運営者の関係を明示）。
    - `page_type="Article"` のときは、記事として引用されやすいよう
      `headline` / `datePublished` / `author` / `mainEntityOfPage` を足す（GEO）。
    - トップ以外のページには `BreadcrumbList` を自動で付ける
      （表示しているのはヘッダーの「お店に戻る」＝ホームへのリンク）。
    """
    url = page_url(path)
    graph = [
        {
            "@type": "WebSite",
            "@id": SITE_URL + "/#website",
            "url": SITE_URL + "/",
            "name": SITE_NAME,
            "alternateName": ["KIKI-MIMI", "聞き耳カフェ メアリー", "Cafe Mary"],
            "inLanguage": "ja",
            "publisher": {"@id": SITE_URL + "/#organization"},
        },
        {
            "@type": "Organization",
            "@id": SITE_URL + "/#organization",
            "name": "LifeWareLab",
            "url": LAB_URL,
            "logo": SITE_URL + "/img/lifewarelab-logo.svg",
            "sameAs": SAME_AS,
        },
        {
            "@type": page_type,
            "@id": url + "#page",
            "url": url,
            "name": title,
            "description": description,
            "inLanguage": "ja",
            "isPartOf": {"@id": SITE_URL + "/#website"},
            "publisher": {"@id": SITE_URL + "/#organization"},
            "dateModified": UPDATED,
        },
    ]
    if page_type == "Article":
        graph[2].update({
            "headline": title.split("｜")[0],
            "datePublished": UPDATED,
            "author": {"@id": SITE_URL + "/#organization"},
            "mainEntityOfPage": {"@id": url},
        })
    if url != SITE_URL + "/":
        # パンくず名は title の接尾辞（｜KIKI-MIMI…）を落としたもの。
        # 例: "楽しみ方ガイド：…｜KIKI-MIMI（聞き耳カフェ メアリー）" → "楽しみ方ガイド：…"
        crumb = title.split("｜")[0]
        graph.append({
            "@type": "BreadcrumbList",
            "@id": url + "#breadcrumb",
            "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": SITE_NAME, "item": SITE_URL + "/"},
                {"@type": "ListItem", "position": 2, "name": crumb, "item": url},
            ],
        })
    if schema_extra:
        graph.extend(schema_extra)
    return {"@context": "https://schema.org", "@graph": graph}


def page_head(
    title,
    eyebrow,
    heading,
    lead,
    active,
    description=None,
    path=None,
    page_type="WebPage",
    schema_extra=None,
):
    canonical = page_url(path or page_slug(active))
    desc = description or f"{eyebrow}｜KIKI-MIMI（聞き耳カフェ メアリー）のご案内ページ。"
    title_html = html_escape(title, quote=True)
    desc_html = html_escape(desc, quote=True)
    url_html = html_escape(canonical, quote=True)
    schema_html = json_ld(page_schema(title, desc, path or page_slug(active), page_type, schema_extra))
    return f"""<!DOCTYPE html><html lang="ja"><head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{title}</title>
  <meta name="description" content="{desc_html}">
  <link rel="canonical" href="{url_html}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="{SITE_NAME}">
  <meta property="og:title" content="{title_html}">
  <meta property="og:description" content="{desc_html}">
  <meta property="og:url" content="{url_html}">
  <meta property="og:image" content="{OG_IMAGE}">
  <meta property="og:image:width" content="{OG_IMAGE_WIDTH}">
  <meta property="og:image:height" content="{OG_IMAGE_HEIGHT}">
  <meta property="og:image:alt" content="{OG_IMAGE_ALT}">
  <meta property="og:locale" content="ja_JP">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="{X_HANDLE}">
  <meta name="twitter:title" content="{title_html}">
  <meta name="twitter:description" content="{desc_html}">
  <meta name="twitter:image" content="{OG_IMAGE}">
  <meta name="twitter:image:alt" content="{OG_IMAGE_ALT}">
  {schema_html}
  <!-- アイコン / ファビコン（生成: npm run icons:build） -->
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/img/icon-32.png">
  <link rel="icon" type="image/png" sizes="192x192" href="/img/icon-192.png">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta name="theme-color" content="#18120D">
  <script src="https://cdn.tailwindcss.com?plugins=forms,container-queries"></script>
{CONFIG}  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&amp;family=Noto+Sans+JP:wght@400;500&amp;family=Shippori+Mincho:wght@400;500;600&amp;display=swap" rel="stylesheet">
  <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=block" rel="stylesheet">
  <style>
    .material-symbols-outlined {{
      display: inline-block;
      width: 1em;
      height: 1em;
      line-height: 1 !important;
      box-sizing: content-box;
      overflow: hidden;
      white-space: nowrap;
      direction: ltr;
      vertical-align: middle;
    }}
  </style>
  <!-- アクセス解析（Google タグマネージャ / GA4。設定は public/js/analytics.js） -->
  <script src="./js/analytics.js" defer></script>
</head>
<body class="bg-surface text-on-surface font-body antialiased selection:bg-primary/20 selection:text-primary">

  <!-- Root Wrapper: Mobile-first full-bleed, centered slim card on desktop -->
  <div class="min-h-[884px] w-full bg-surface flex flex-col items-center justify-center sm:p-gutter-lg" data-stitch-vh="min-h-[884px]===min-h-screen">
    <div class="w-full max-w-md min-h-[884px] sm:min-h-[820px] sm:rounded-xl sm:border sm:border-outline-variant/30 bg-surface sm:bg-surface-container-low/40 flex flex-col justify-between relative overflow-hidden" data-stitch-vh="min-h-[884px]===min-h-screen">

      <!-- Contextual Header -->
      <header class="flex items-center justify-between px-gutter-lg pt-gutter-lg pb-gutter-md border-b border-outline-variant/25 bg-surface sticky top-0 z-10">
        <a href="./" class="inline-flex items-center gap-gutter-xs text-on-surface-variant hover:text-primary transition-colors duration-state-change focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary rounded-sm py-gutter-xs pr-gutter-sm">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>
          <span class="font-label text-label-md" data-design-text-token="label-md">お店に戻る</span>
        </a>

        <div class="flex items-center gap-gutter-sm">
          <span class="font-display text-headline-md text-on-surface tracking-widest" data-design-text-token="headline-md">KIKI-MIMI</span>
        </div>
      </header>

      <!-- Document Body -->
      <main class="flex-1 px-gutter-lg py-gutter-xl flex flex-col gap-gutter-xl">

        <!-- Page Title & Metadata -->
        <div class="flex flex-col gap-gutter-sm pb-gutter-md border-b border-outline-variant/25">
          <span class="font-label text-label-md text-primary tracking-wider" data-design-text-token="label-md">
            {eyebrow}
          </span>
          <h1 class="font-display text-display-lg-mobile sm:text-display-lg text-on-surface text-balance tracking-wide" data-design-text-token="display-lg-mobile">
            {heading}
          </h1>
          <div class="flex items-center justify-between gap-gutter-md pt-gutter-xs">
            <span class="font-body text-body-sm text-outline" data-design-text-token="body-sm">
              聞き耳カフェ メアリー（Cafe Mary）
            </span>
            <time datetime="{UPDATED}" class="font-mono text-mono-sm text-outline tabular-nums" data-design-text-token="mono-sm">
              {UPDATED_LABEL}
            </time>
          </div>
        </div>

        <!-- Page Nav -->
__DOC_NAV__

        <!-- Lead Summary -->
        <p class="font-body text-body-md text-on-surface-variant text-pretty max-w-prose leading-relaxed" data-design-text-token="body-md">
          {lead}
        </p>

"""


def page_foot():
    return f"""
      </main>

      <!-- Footer: 運営ロゴ / ご案内リンク（クレジットは利用規約の第3条） -->
      <footer class="px-gutter-lg pt-gutter-md pb-gutter-lg border-t border-outline-variant/25 bg-surface-container flex flex-col gap-gutter-sm">

        <!-- 運営: LifeWareLab（ロゴのみ。URL テキストは置かない） -->
        <div class="flex flex-col items-center gap-gutter-xs pb-gutter-sm border-b border-outline-variant/20">
          <a href="{LAB_URL}" target="_blank" rel="noopener noreferrer" aria-label="運営: LifeWareLab（新しいタブで開きます）" class="inline-flex items-center rounded-sm opacity-75 hover:opacity-100 transition-opacity duration-state-change focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
            <img src="{LOGO_SRC}" alt="LifeWareLab" width="1440" height="405" class="h-8 w-auto" loading="lazy" decoding="async">
          </a>
        </div>

__FOOTER_NAV__

        <p class="font-body text-body-sm text-outline text-center" data-design-text-token="body-sm">
          AIによる24時間自動生成プロジェクト — KIKI-MIMI
        </p>
        <p class="font-body text-label-sm text-outline text-balance text-center" data-design-text-token="label-sm">
          音声・効果音のクレジットは {a(href_for("terms.html") + "#credits", "利用規約（第3条）", cls=LINK)} に記載しています。
        </p>
      </footer>

    </div>
  </div>

</body></html>
"""


def page(
    filename,
    title,
    eyebrow,
    heading,
    lead,
    sections,
    active,
    description=None,
    page_type="WebPage",
    schema_extra=None,
):
    # canonical / JSON-LD は拡張子なしの URL（Cloudflare Pages が 200 で返す形）。
    path = page_slug(filename)
    html = page_head(
        title,
        eyebrow,
        heading,
        lead,
        active,
        description=description,
        path=path,
        page_type=page_type,
        schema_extra=schema_extra,
    )
    html = html.replace("__DOC_NAV__", indent(doc_nav(active), "        "))
    html += indent("\n\n".join(sections), "        ")
    html += "\n" + page_foot().replace("__FOOTER_NAV__", indent(footer_nav(), "        "))
    out_path = OUT / filename
    out_path.write_text(html, encoding="utf-8")
    print(f"wrote {out_path.relative_to(ROOT)} ({len(html)} bytes)")


# ============================================================
# about.html — KIKI-MIMIについて
# ============================================================
# GEO（生成AI検索）でも答えとして引用されやすいよう、事実だけの Q&A を用意する。
ABOUT_FAQ = [
    (
        "KIKI-MIMIはどんなサービスですか？",
        "AIが24時間生成する架空の喫茶店の会話劇を、字幕と音声で聞けるWebプレイヤーです。ページを開いて「席に着く」を押すと、いま流れている会話と店内の環境音が再生されます。",
    ),
    (
        "利用に料金や会員登録は必要ですか？",
        "無料で、会員登録・ログインは不要です。氏名やメールアドレスなどの入力を求めることはありません。",
    ),
    (
        "会話の内容は誰が作っていますか？",
        "会話はすべてAI（大規模言語モデル）が自動生成し、VOICEVOXで音声合成しています。登場する人物・店名・出来事はすべてフィクションです。",
    ),
    (
        "いつ聞けますか？",
        "24時間いつでも利用できます。ただしメンテナンスや生成待ちの時間帯は、店内の準備中としてお休みする場合があります。",
    ),
    (
        "音声や音量は調整できますか？",
        "会話音声と店内の環境音・効果音は、それぞれON/OFFと音量を個別に調整できます。設定はお使いのブラウザ内に保存されます。",
    ),
    (
        "作業用BGMやながら聴きにも使えますか？",
        "はい。会話音声と店内の環境音・効果音は別々に調整できるので、会話を小さくして環境音を主役にすれば、喫茶店の空気だけを流せます。シーン別の使い方は「楽しみ方ガイド」にまとめています。",
    ),
    (
        "1回の配信はどれくらいの長さですか？",
        "配信は日本時間の毎時00分に切り替わり、1枠は1時間ほどです。ページは枠の途中からでも、いま流れている位置に合わせて再生します。過去の枠を聴き直す機能はありません。",
    ),
]

about_sections = [
    section(
        "KIKI-MIMIとは",
        p("「KIKI-MIMI（聞き耳カフェ メアリー）」は、AIが24時間つくり続ける架空の喫茶店で、隣の席の会話にそっと耳を澄ませるWeb体験です。"),
        p("開店も閉店もありません。ページを開いて「席に着く」を押すと、そのとき店内に流れている会話と環境音が、字幕つきで再生されます。"),
    ),
    section(
        "名前の由来",
        p("「聞き耳（kiki-mimi）」は、隣のテーブルの話に、聞くつもりはなかったのに耳が向いてしまう——あの感覚から。店名の「カフェ メアリー」は、その声が聞こえてくる喫茶店の名前です。"),
    ),
    section(
        "楽しみ方",
        ul([
            "「席に着く」を押すと、隣のテーブルの会話と店内の環境音が流れます。",
            "会話音声と環境音・効果音は、それぞれON/OFFと音量を個別に調整できます。",
            "「隣のテーブル」欄には、いま同じ店にいるメンバーが表示され、話している人のチップが点灯します。",
            "字幕は最新の会話の下に、直前の会話が薄くなりながら画面の高さいっぱいまで残ります（段数は画面に合わせて増えます）。行が増えても画面の高さは変わらず、会話の流れを追いかけ直せます。",
            "途中で「ミュート」にすると音だけが消えます（店内の会話は進んだままなので、解除すると今の会話に戻れます）。「席を立つ」で入店前に戻ります。",
        ]),
        p_sm("作業用BGM・寝る前の聞き流しなど、シーン別の使い方は "
             + a(href_for("guide.html"), "楽しみ方ガイド", cls=LINK) + " にまとめています。"),
    ),
    section(
        "仕組み",
        p("会話は台本ではなく、すべてAI（LLM）が生成しています。キャラクター同士の会話が定期的に生成され、データベースに蓄積されたうえで、ページは最新の数件を取得して字幕と音声で再生します。"),
        p("音声合成には VOICEVOX を使用しています。会話音声と環境音・効果音は別レイヤーで再生され、ブラウザの Web Audio API で音量を個別に調整します。"),
        p_sm("音量・ON/OFFなどの設定はお使いの端末内（ブラウザ）にのみ保存され、サーバーへ送信されることはありません。"),
    ),
    section(
        "クレジット",
        callout(
            "音声・素材",
            p_sm(CREDIT_VOICEVOX),
            p_sm("効果音: " + a("https://pixabay.com/", "Pixabay", external=True) + "（Pixabay Content License）"),
            note("VOICEVOX の各音声ライブラリは、それぞれの利用規約に基づいて使用しています。"),
        ),
    ),
    section(
        "運営",
        p("KIKI-MIMI は " + a(LAB_URL, "LifeWareLab", external=True) + " が運営する実験的なプロジェクトです。"),
        callout(
            "LifeWareLab",
            '<a href="' + LAB_URL + '" target="_blank" rel="noopener noreferrer" class="self-start inline-flex items-center rounded-sm opacity-80 hover:opacity-100 transition-opacity duration-state-change focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">'
            '<img src="' + LOGO_SRC + '" alt="LifeWareLab" width="1440" height="405" class="h-9 w-auto" loading="lazy" decoding="async">'
            '</a>',
            p_sm(a(LAB_URL, "https://lifewarelab.com/", external=True)),
        ),
        p_sm(
            "公式アカウント: "
            + a(X_URL, "X（" + X_HANDLE + "）", external=True)
            + " / "
            + a(YOUTUBE_URL, "YouTube", external=True)
            + " / "
            + a(NOTE_URL, "note（紹介記事）", external=True)
            + "（お知らせ・更新情報）"
        ),
    ),
    section(
        "よくある質問",
        *faq_blocks(ABOUT_FAQ),
        anchor="faq",
    ),
    section(
        "ご案内",
        ul([
            a(href_for("guide.html"), "楽しみ方ガイド（シーン別）", cls=LINK),
            a(href_for("terms.html"), "利用規約", cls=LINK),
            a(href_for("privacy.html"), "プライバシーポリシー", cls=LINK),
            a(href_for("disclaimer.html"), "免責事項", cls=LINK),
        ]),
    ),
]


# ============================================================
# terms.html — 利用規約
# ============================================================
terms_sections = [
    section(
        "第1条（適用）",
        p("本規約は、LifeWareLab（以下「運営」）が提供するWebサービス「KIKI-MIMI（聞き耳カフェ メアリー）」（以下「本サービス」）の利用条件を定めるものです。"),
        p("利用者は、本サービスで「席に着く」操作を行った時点で、本規約に同意したものとみなします。"),
    ),
    section(
        "第2条（本サービスの性質）",
        p("本サービスは、AIによって自動生成された架空の会話劇と店内環境音を24時間連続で配信する、Webラジオ形式の体験コンテンツです。"),
        ul([
            "会話は台本ではなく、AIが生成したテキストを音声合成して配信しています。内容は予告なく変化します。",
            "登場する人物・店名・出来事はすべて架空であり、実在の人物・団体・店舗とは関係ありません。",
            "本サービスは常時接続・常時配信を保証するものではありません。",
        ]),
    ),
    section(
        "第3条（AI生成コンテンツとクレジット）",
        p("配信される会話の内容および登場人物の発言は、すべてAIによる創作です。実在の人物・団体・出来事との類似があっても、それらとは一切関係ありません。"),
        p("また、本サービスの音声合成および効果音には、以下のソフトウェア・素材を使用しています。"),
        callout(
            "使用音声ライブラリ・素材",
            p_sm(CREDIT_VOICEVOX),
            p_sm("効果音: " + a("https://pixabay.com/", "Pixabay", external=True) + "（Pixabay Content License）"),
            note("VOICEVOX の各音声ライブラリは、それぞれの利用規約に基づいて使用しています。"),
        ),
        anchor="credits",
    ),
    section(
        "第4条（禁止事項）",
        p("利用者は、本サービスの利用にあたり、以下の行為を行ってはなりません。"),
        ul([
            "配信される音声・字幕・画像その他のコンテンツを、運営の許可なく転載・再配布・販売する行為",
            "VOICEVOX 各話者の利用規約に反する形で音声を利用する行為",
            "サーバーへ過度な負荷をかける行為、自動化された手段による大量のアクセスやデータ取得",
            "本サービスの運営を妨害する行為、または第三者になりすます行為",
            "公序良俗に反する目的、または法令に違反する目的での利用",
        ]),
    ),
    section(
        "第5条（配信の変更・停止）",
        p("運営は、利用者へ事前に通知することなく、本サービスの内容の変更、配信の一時停止または終了を行うことがあります。"),
        p("システムメンテナンス、外部サービスの障害、通信環境その他運営が必要と判断した場合には、配信を停止することがあります。"),
    ),
    section(
        "第6条（知的財産権）",
        p("本サービスのデザイン、プログラム、ロゴ、文章その他のコンテンツに関する権利は、運営または正当な権利者に帰属します。"),
        p("音声合成に使用している VOICEVOX および各音声ライブラリの権利は、それぞれの提供者に帰属し、各利用規約が適用されます。"),
    ),
    section(
        "第7条（免責）",
        p("本サービスの利用により生じた損害、および配信内容の正確性・完全性・有用性については、運営は責任を負いません。詳細は " + a(href_for("disclaimer.html"), "免責事項", cls=LINK) + " をご確認ください。"),
    ),
    section(
        "第8条（本規約の変更）",
        p("運営は、必要と判断した場合には、本規約を変更することがあります。変更後の規約は、本ページに掲載した時点から効力を生じるものとします。"),
    ),
    section(
        "第9条（準拠法・お問い合わせ）",
        p("本規約は日本法に準拠し、本サービスに関して紛争が生じた場合には、運営の所在地を管轄する裁判所を第一審の専属的合意管轄裁判所とします。"),
        callout(
            "お問い合わせ・運営情報",
            p_sm("運営: " + a(LAB_URL, "LifeWareLab", external=True)),
            p_sm("お問い合わせ: " + a(f"mailto:{CONTACT_EMAIL_HTML}", CONTACT_EMAIL_HTML) + " までご連絡ください。"),
            note("内容によっては回答までお時間をいただく場合があります。"),
        ),
    ),
]


# ============================================================
# privacy.html — プライバシーポリシー
# ============================================================
privacy_sections = [
    section(
        "1. 基本方針",
        p("KIKI-MIMI（聞き耳カフェ メアリー）は、利用者のプライバシーを尊重し、取得する情報を必要最小限にとどめます。本ポリシーは、本サービスにおける情報の取り扱いを説明するものです。"),
    ),
    section(
        "2. 取得しない情報",
        p("本サービスには会員登録・ログインがありません。氏名、メールアドレス、電話番号、住所、クレジットカード情報などの入力を求めることはありません。"),
        p("また、マイクやカメラなどの端末機能へアクセスすることもありません。"),
    ),
    section(
        "3. 端末内に保存される情報",
        p("音量や音声のON/OFFといった設定のみを、お使いのブラウザの localStorage に保存します（キー: kikimimi.prefs.v1）。"),
        ul([
            "保存される内容は、会話音声のON/OFF・音量、環境音のON/OFF・音量です。",
            "これらの情報がサーバーへ送信されることはありません。",
            "ブラウザの設定（サイトデータの削除）から、いつでも消去できます。",
        ]),
    ),
    section(
        "4. サーバー側で記録される技術情報",
        p("本サービスは Cloudflare 上で配信されています。ページや配信データへのアクセスに伴い、IPアドレス、ブラウザの種類（ユーザーエージェント）、リクエスト日時などの技術情報が、配信基盤のログとして記録される場合があります。"),
        p("これらの情報は、サービスの提供・障害対応・不正アクセスの防止を目的として扱い、個人を特定したり行動を追跡したりする目的では利用しません。"),
    ),
    section(
        "5. 外部サービスの利用",
        p("本サービスでは、表示および利用状況の把握のために以下の外部サービスを利用しています。これらの利用に伴い、各事業者へIPアドレス等の技術情報が送信される場合があります（電気通信事業法第27条の12に基づく公表）。取り扱いは各事業者のプライバシーポリシーに従います。"),
        ul([
            "Cloudflare（ホスティング・配信基盤）",
            "Google Fonts（フォント配信）",
            "Tailwind CSS CDN（スタイル配信）",
            "Google タグマネージャ（タグの配信。Google Analytics 4 はこれ経由で読み込みます）",
            "Google Analytics 4（アクセス解析。Cookie を用いた計測。詳細は次項）",
        ]),
    ),
    section(
        "6. Cookie・アクセス解析・広告について",
        p("本サービスでは、利用状況の把握のために Google タグマネージャ（GTM）経由で Google Analytics 4（GA4）を利用しています。GA4 は Cookie（_ga など）を用いて、閲覧されたページ、参照元、端末・ブラウザの種類、おおよその地域などの統計情報を収集します。個人を特定する情報は含まれず、IPアドレスは Google により匿名化されます。"),
        p("品質改善のため、再生開始・再生時間・進捗・ミュートや音量の操作・再生エラー・利用中の枠の識別子（日時）などの操作イベントを計測します。会話の本文・場面の要約・話者名は送信しません。"),
        p("収集された情報は Google のプライバシーポリシーに従って処理され、当サービスでは利用状況の把握（統計分析）と品質改善のみに使用します。行動ターゲティング広告の配信や、情報の第三者への販売は行いません。"),
        p("計測を望まない場合は、ブラウザの設定で Cookie を拒否するか、" + a("https://tools.google.com/dlpage/gaoptout?hl=ja", "Google Analytics オプトアウト アドオン", external=True) + " を利用して無効化できます（計測を停止しても本サービスの利用に支障はありません）。"),
        p("店内のスポンサー提供枠（PR表記）は、会話劇の設定として表示されるものであり、利用者の情報を収集するものではありません。"),
    ),
    section(
        "7. 開示・訂正・削除などのご請求",
        p("本サービスは個人情報の入力を受け付けていないため、通常、開示・訂正・削除の対象となる個人情報は保有していません。配信ログ等についてご不明な点がある場合は、" + a(LAB_URL, "LifeWareLab の公式サイト", external=True) + " よりお問い合わせください。"),
    ),
    section(
        "8. 本ポリシーの改定",
        p("本ポリシーは、サービスの変更や法令の改正などに応じて改定することがあります。改定後の内容は、本ページに掲載した時点から適用されます。"),
    ),
]


# ============================================================
# disclaimer.html — 免責事項
# ============================================================
disclaimer_sections = [
    section(
        "1. 免責事項（総則）",
        p("本ページは、KIKI-MIMI（聞き耳カフェ メアリー）（以下「本サービス」）の利用に際しての免責事項を定めるものです。本サービスの利用により生じた損害について、運営は以下の範囲で責任を負いません。"),
    ),
    section(
        "2. AI生成コンテンツについて",
        p("本サービスで配信される会話・字幕・登場人物・店名・出来事は、すべてAIによって生成されたフィクションです。実在の人物・団体・店舗・事件・商品とは一切関係がありません。"),
        ul([
            "会話内容の正確性・完全性・最新性・有用性を保証するものではありません。",
            "医療・法律・会計・投資その他の専門的助言を提供するものではありません。",
            "生成内容には、意図しない表現や不正確な情報が含まれる場合があります。",
        ]),
    ),
    section(
        "3. 音声・効果音・素材の権利",
        p("音声合成には VOICEVOX を使用しています。各音声ライブラリの利用条件は、それぞれの提供者が定める規約に従います。"),
        p("効果音は " + a("https://pixabay.com/", "Pixabay", external=True) + " の素材（Pixabay Content License）を使用しています。"),
        p("配信音声の無断転載・再配布・販売はご遠慮ください。"),
    ),
    section(
        "4. 外部リンク",
        p("本サービスからリンクする外部サイト（" + a(LAB_URL, "LifeWareLab", external=True) + " など）の内容・サービス・プライバシー慣行について、運営は責任を負いません。外部サイトの利用は、各サイトの条件に従ってください。"),
    ),
    section(
        "5. サービスの可用性",
        p("本サービスは24時間の連続配信を目標としていますが、次の場合に配信が停止・遅延することがあります。"),
        ul([
            "システムメンテナンスやアップデートを行う場合",
            "クラウド基盤・通信回線等の障害が発生した場合",
            "AIによる会話生成や音声合成が一時的に遅延・失敗した場合",
        ]),
        p("音声の再生に伴う通信量は利用者の負担となります。"),
    ),
    section(
        "6. 責任の範囲",
        p("運営は、故意または重大な過失がある場合を除き、本サービスの利用または利用不能により生じた損害（機器の不具合、データの消失、逸失利益などを含みます）について責任を負いません。"),
    ),
    section(
        "7. 著作権・商標",
        p("本サービスのデザイン・プログラム・文章・ロゴの権利は、運営または正当な権利者に帰属します。VOICEVOX および各音声ライブラリに関する権利は、それぞれの提供者に帰属します。"),
    ),
    section(
        "8. 記載内容の変更",
        p("本ページの内容は、必要に応じて予告なく変更することがあります。変更後の内容は、本ページに掲載した時点から適用されます。"),
    ),
]


# ============================================================
# build
# ============================================================
page(
    "about.html",
    title="KIKI-MIMIについて｜聞き耳カフェ メアリー",
    eyebrow="コンセプト・仕組み・クレジット",
    heading="KIKI-MIMIについて",
    lead="このページでは、KIKI-MIMI（聞き耳カフェ メアリー）がどんな場所で、どうやって生まれ、何を使っているのかをまとめています。はじめて席に着く前に、ひととおり目を通してみてください。",
    sections=about_sections,
    active="about.html",
    description="KIKI-MIMI（聞き耳カフェ メアリー）のコンセプト・楽しみ方・仕組み・クレジット・よくある質問。AIが24時間つくる架空の喫茶店の会話劇を、字幕と音声で楽しめる無料のWebプレイヤーです。",
    page_type="AboutPage",
    schema_extra=[faq_schema(ABOUT_FAQ, page_slug("about.html"))],
)

# ============================================================
# guide.html — 楽しみ方ガイド（シーン別）
# ============================================================
# 「作業用BGM」「寝る前の聞き流し」といった利用シーンの言葉で検索・AI回答に
# 届くようにするための解説ページ（SEO / GEO）。書くのは実装で確認できる事実だけ
# （枠は毎時00分・音量の初期値・字幕の残り方・PWA の案内）。
GUIDE_FAQ = [
    (
        "作業用BGMやながら聴きに使えますか？",
        "はい。会話音声と店内の環境音・効果音は別々に ON/OFF と音量を調整できるので、会話を小さくして環境音を主役にすれば、喫茶店の空気だけを流せます。無料・会員登録不要です。",
    ),
    (
        "途中から開いても大丈夫ですか？",
        "はい。配信は日本時間の毎時00分に切り替わり、ページを開いて「席に着く」を押すと、いま流れている位置に合わせて再生します。過去の枠を聴き直す機能はありません。",
    ),
    (
        "音量の初期値はどれくらいですか？",
        "会話音声が 80%、店内の環境音・効果音が 30% です（イヤホンで聞く前提の値）。調整した内容はお使いのブラウザに保存されます。",
    ),
    (
        "字幕は消せますか？",
        "字幕は常に表示され、オフにする設定はありません。最新のセリフが一番上に出て、その下に直前の会話が薄くなりながら残ります。",
    ),
    (
        "スマホでも使えますか？",
        "はい。スマホのブラウザで開けます。ホーム画面に追加すると、アプリのように開けます（2回目以降の来店時にフッターで案内が出ます）。",
    ),
]

guide_sections = [
    section(
        "こんなときに",
        ul([
            "作業や勉強のおとも：会話を小さめ、店内の環境音を主役に。",
            "寝る前の聞き流し：音量を落として、字幕は読まずに耳だけ。",
            "一人の時間のラジオ：毎時切り替わる会話劇を、最初から最後まで。",
            "AIの会話劇として：誰が話しているかを「隣のテーブル」欄で追いながら。",
        ]),
    ),
    section(
        "作業用BGM・ながら聴きに",
        p("店内の環境音と会話は、別のレイヤーで鳴っています。再生画面の音量パネルで「環境音・効果音」を主役にして「会話音声」を小さめにすると、喫茶店の空気を保ったまま手元の作業に集中できます。"),
        p("会話を消したいときは「会話音声」のスイッチをオフにします。反対に「環境音・効果音」をオフにすれば、会話だけをラジオのように聞けます。"),
        p_sm("音は「席に着く」の操作をきっかけに鳴り始めます（ブラウザの自動再生の制限のため）。イヤホンで聞く場合は、端末の音量を確かめてから席に着いてください。"),
    ),
    section(
        "寝る前の聞き流しに",
        p("音量を落として、画面を見ずに耳だけで聞くのもおすすめです。会話は毎時切り替わりますが、配信は止まらないので、途中で意識を手放しても構いません。"),
        p("再生画面の音量パネルにある「画面オフでも続ける」は既定でオンです。画面を消したりロックしたりしても、鳴っている音源の側から枠の切り替わりを拾って次の枠へ進むので、シーンの変わり目で止まりにくくなります。"),
        p("オフにすると、画面が消えている間は次の枠へ進まず、画面を戻したときにいまの枠へ追いつきます（ロック中に枠が変わったところで静かになる、もとの動きです）。"),
        p("端末やブラウザによっては、画面を消したり別のアプリに切り替えたりすると再生そのものが止まることがあります。その場合は、もう一度ページを開いて「席に着く」を押してください。"),
        p_sm("過去の枠を聴き直す機能はありません。いま流れている枠だけが対象です。"),
    ),
    section(
        "AIの会話劇として味わう",
        p("会話は台本ではなく、すべてAI（大規模言語モデル）が生成しています。配信は日本時間の毎時00分に切り替わり、1枠は1時間ほど。ページを開いて「席に着く」を押すと、枠の途中からでも、いま流れている位置に合わせて字幕と音声が始まります。"),
        p("その回に居合わせる客は1人から4人まで。画面の「隣のテーブル」欄には、いま同じ店にいるメンバーと、話している人のチップが表示されます。"),
        p("字幕は最新のセリフが一番上、その下に直前の会話が薄くなりながら残ります。聞き逃したところは、字幕をさかのぼって追いかけられます。"),
    ),
    section(
        "店内の音",
        p("環境音は店内のざわめきが基本で、そこにドアのベル、椅子を引く音、コーヒーを挽く音、足音、紙をめくる音といった効果音が、会話の流れに合わせて重なります。"),
        p("効果音は会話とは別のレイヤーなので、ON/OFF と音量を個別に決められます。静かに聞きたいときは、環境音・効果音をオフにして会話だけにすることもできます。"),
    ),
    section(
        "スマホ・ホーム画面に追加",
        p("KIKI-MIMI は PWA（ホーム画面に追加できる Web アプリ）として作っています。2回目以降の来店時にフッターへ「ホーム画面に追加」の案内が出るので、押すと追加の手順が始まります（iPhone / iPad は共有メニューからの手順を表示します）。"),
    ),
    section(
        "うまく鳴らないときは",
        ul([
            "音が出ない：ミュートになっていないか、端末の音量・消音スイッチを確認してください。",
            "「店内は準備中」と出る：メンテナンスや次の枠の生成待ちです。少し待ってから、もう一度「席に着く」を押してください。",
            "途中で音が止まった：ページを読み込み直すか、一度「席を立つ」を押して入り直してください。",
            "枠の変わり目（毎時00分ごろ）で止まる：音量パネルの「画面オフでも続ける」がオンか確認してください。オフのときは、画面を消している間は次の枠へ進みません。",
        ]),
        p("詳しい仕組みは " + a(href_for("about.html"), "KIKI-MIMIについて", cls=LINK)
          + "、音声・効果音の権利は " + a(href_for("terms.html") + "#credits", "利用規約（第3条）", cls=LINK)
          + " をご確認ください。"),
    ),
    section(
        "よくある質問",
        *faq_blocks(GUIDE_FAQ),
        anchor="faq",
    ),
    section(
        "ご案内",
        ul([
            a(href_for("about.html"), "KIKI-MIMIについて", cls=LINK),
            a(href_for("terms.html"), "利用規約", cls=LINK),
            a(href_for("privacy.html"), "プライバシーポリシー", cls=LINK),
            a(href_for("disclaimer.html"), "免責事項", cls=LINK),
        ]),
    ),
]

page(
    "guide.html",
    title="楽しみ方ガイド：作業用BGM・寝る前の聞き流しに｜KIKI-MIMI（聞き耳カフェ メアリー）",
    eyebrow="シーン別ガイド",
    heading="KIKI-MIMIの楽しみ方",
    lead="KIKI-MIMI（聞き耳カフェ メアリー）は、開いて「席に着く」だけで24時間の会話劇が流れるWebラジオです。ここでは、作業のおとも・寝る前の聞き流し・AIの会話劇として味わう——といったシーン別の使い方をまとめます。",
    sections=guide_sections,
    active="guide.html",
    description="24時間配信のAIラジオ「KIKI-MIMI（聞き耳カフェ メアリー）」を、作業用BGM・寝る前の聞き流し・AIの会話劇として楽しむためのシーン別ガイド。音量と環境音の分け方、字幕の見方、スマホでの使い方、うまく鳴らないときの確認をまとめています。",
    page_type="Article",
    schema_extra=[faq_schema(GUIDE_FAQ, page_slug("guide.html"))],
)

page(
    "terms.html",
    title="利用規約｜KIKI-MIMI（聞き耳カフェ メアリー）",
    eyebrow="ご案内・規約",
    heading="利用規約",
    lead="本ページは、KIKI-MIMI（聞き耳カフェ メアリー）を安心して楽しむためのルールをまとめた利用規約です。「席に着く」前に、一度ご確認ください。",
    sections=terms_sections,
    active="terms.html",
    description="KIKI-MIMI（聞き耳カフェ メアリー）の利用規約。サービスの性質、AI生成コンテンツとクレジット、禁止事項、配信の変更・停止、免責について定めています。",
)

page(
    "privacy.html",
    title="プライバシーポリシー｜KIKI-MIMI（聞き耳カフェ メアリー）",
    eyebrow="ご案内・プライバシー",
    heading="プライバシーポリシー",
    lead="本ページは、KIKI-MIMI（聞き耳カフェ メアリー）における情報の取り扱いについて説明します。会員登録や個人情報の入力は不要です。",
    sections=privacy_sections,
    active="privacy.html",
    description="KIKI-MIMI（聞き耳カフェ メアリー）のプライバシーポリシー。取得しない情報、端末内に保存される設定、GA4 によるアクセス解析とオプトアウトについて説明します。",
)

page(
    "disclaimer.html",
    title="免責事項｜KIKI-MIMI（聞き耳カフェ メアリー）",
    eyebrow="ご案内・免責",
    heading="免責事項",
    lead="本ページは、KIKI-MIMI（聞き耳カフェ メアリー）のご利用にあたっての免責事項と、AI生成コンテンツ・音声素材の取り扱いについてまとめたものです。",
    sections=disclaimer_sections,
    active="disclaimer.html",
    description="KIKI-MIMI（聞き耳カフェ メアリー）の免責事項。AI生成コンテンツの性質、音声・効果音の権利、外部リンク、サービスの可用性について記載しています。",
)


# ============================================================
# sitemap.xml / llms.txt（SEO / GEO）
# ============================================================
def write_crawler_files():
    entries = [
        ("/", "daily", "1.0"),
        ("/about", "monthly", "0.8"),
        ("/guide", "monthly", "0.7"),
        ("/terms", "monthly", "0.4"),
        ("/privacy", "monthly", "0.4"),
        ("/disclaimer", "monthly", "0.4"),
    ]
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ]
    for path, changefreq, priority in entries:
        lines.extend([
            "  <url>",
            f"    <loc>{xml_escape(page_url(path))}</loc>",
            f"    <lastmod>{UPDATED}</lastmod>",
            f"    <changefreq>{changefreq}</changefreq>",
            f"    <priority>{priority}</priority>",
            "  </url>",
        ])
    lines.append("</urlset>")
    sitemap_path = OUT / "sitemap.xml"
    sitemap_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {sitemap_path.relative_to(ROOT)}")

    llms = f"""# KIKI-MIMI（聞き耳カフェ メアリー）

> 隣の席の会話が聞こえる、24時間営業のAIカフェ。AIが生成する会話劇と店内の環境音を、字幕つきのWebプレイヤーで楽しめる無料の体験コンテンツです。

## 基本情報

- 名称: KIKI-MIMI（聞き耳カフェ メアリー） / Cafe Mary
- 運営: LifeWareLab（{LAB_URL}）
- 公式アカウント: X（{X_URL}） / YouTube（{YOUTUBE_URL}）
- 紹介記事: note（{NOTE_URL}）
- 公式URL: {SITE_URL}/
- 言語: 日本語
- 料金: 無料（会員登録・ログイン不要）
- 提供時間: 24時間（メンテナンス・生成待ちの時間帯を除く）
- 内容: AI（LLM）が自動生成した架空の会話劇を、VOICEVOX の音声合成と字幕で配信
- 配信枠: 日本時間の毎時00分に切り替わり、1枠は1時間ほど（過去の枠の聴き直しは不可）
- 音量: 会話音声と店内の環境音・効果音を個別に ON/OFF・調整（初期値は会話 80% / 環境音 30%）
- 登場人物・店名・出来事はすべてフィクション

## 利用シーン

- 作業用BGM・ながら聴き（会話を小さく、店内の環境音を主役に）
- 寝る前の聞き流し（音量を落として耳だけ。「画面オフでも続ける」でロック中も枠の変わり目を越えて再生）
- AIが生成する会話劇・24時間ラジオとして

## 主なページ

- [トップ（プレイヤー）]({SITE_URL}/): 「席に着く」で会話と環境音を再生
- [KIKI-MIMIについて]({SITE_URL}/about): コンセプト・楽しみ方・仕組み・よくある質問
- [楽しみ方ガイド]({SITE_URL}/guide): シーン別の使い方・音量と字幕・よくある質問
- [利用規約]({SITE_URL}/terms): 利用条件・クレジット
- [プライバシーポリシー]({SITE_URL}/privacy): 情報の取り扱い・GA4 計測
- [免責事項]({SITE_URL}/disclaimer): AI生成コンテンツと可用性について
- [Sitemap]({SITE_URL}/sitemap.xml)

## 引用時の注意

- 会話内容はAIによる創作であり、実在の人物・団体・出来事とは関係ありません。
- 医療・法律・会計・投資などの専門的助言ではありません。
- 音声には VOICEVOX および各話者の規約、効果音には Pixabay Content License が適用されます。詳細は利用規約の第3条を参照してください。
"""
    llms_path = OUT / "llms.txt"
    llms_path.write_text(llms, encoding="utf-8")
    print(f"wrote {llms_path.relative_to(ROOT)}")


write_crawler_files()

# 生成した HTML が参照する JS にも内容ハッシュ（?v=）を付ける。
# テンプレートは素の `./js/analytics.js` を書くので、書き出したあとに揃える。
for changed in stamp_dir(OUT):
    print(f"stamped {changed.relative_to(ROOT)}")








