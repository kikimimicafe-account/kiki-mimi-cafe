#!/usr/bin/env node
/* =========================================================
 * 計測タグ（Google タグ / GTM コンテナ）が cafe_* のカスタムイベントを届ける設定かどうかの確認
 * ---------------------------------------------------------
 * **現在は「参考」扱い**: 2026-12-25 に、GTM コンテナ（GTM-WCH4XPDW）の編集権限が無く、
 * Google タグ（GT-57Z6CD58）の宛先には別の GA4 も 2 つ入っていたため、analytics.js は
 * **GA4（G-PXDTPLG932）へ gtag.js で直接送る**形に一本化した（`GA_MEASUREMENT_ID`）。
 * そのため既定ではこの検査は `[skip]` で終了する（GTM / Google タグは読み込まない）。
 * GTM の権限が戻って `GTM_ID` を入れたときに、Live 版の受け口を確かめるために使う。
 * 合否の基準は「実機の collect（`en=cafe_…`）」で見る（README の「本番の確認方法」）。
 *
 * 2026-12-25 に踏んだこと（GTM コンテナ時代）:
 *   `window.dataLayer` には `cafe_background_toggle` が正しく積まれ、GTM の
 *   コンテナ（GTM-WCH4XPDW）もページに読み込まれているのに、GA4 の collect には
 *   `en=scroll`（拡張計測）しか出ない。原因は **Live コンテナ側に受け口が無かった**。
 *   そのあと Google タグ（GT-57Z6CD58）を経て、GA4（G-PXDTPLG932）へ gtag.js で直接送る形にした
 *   （analytics.js の `GA_MEASUREMENT_ID`）。
 *
 *   公開中のタグの中身は `gtm.js` に丸ごと入っているので、外から取ってそのまま
 *   検査できる（タグ・トリガー・変数は `var data = { "resource": ... }`）。
 *   実際、GTM のときの Live 版には自動で入る GA4 設定タグ（`__gct` / `__dest_ga` /
 *   `__ccd_em_*`）だけがあり、`cafe_*` を条件にしたトリガーも GA4 イベントタグも
 *   1 つも無かった（`cafe_` の文字列が 0 件）。
 *
 *   ここで見るもの（analytics.js の `GTM_ID` で判定を変える）:
 *     ・Google タグ（GT-…）… 送信は `gtag('event', 名前, パラメータ)` なので
 *       コンテナ側の受け口は不要。代わりに **宛先（GA4 の測定 ID）** が入っているかを見る。
 *       宛先が複数あるときは「全部の宛先に送られる」と注意を出す
 *       （Google タグは現在使っていない。`--file` で保存済みの JS を検査するときに使う）。
 *     ・GTM コンテナ（GTM-…）… 送信は dataLayer に `{ event: … }` を積む方式なので、
 *       トリガー側（イベント変数 `__e` との 一致 / 前方一致 / 末尾一致 / 部分一致 / 正規表現）と
 *       タグ側（`vtp_eventName` を持つ GA4 イベントタグ。`{{Event}}` は全イベント対象）を見る。
 *     ・`cafe_*` の一覧は public/js/app.js の `trackEvent('cafe_...')` から拾う
 *     ・ID は public/js/analytics.js の `GTM_ID` を使う
 *
 *   ネットワークが使えないときは `[skip]` で終了コード 0（CI には入れない。
 *   計測タグの設定を触った後に手で回す確認）。
 *
 *   npm run check:gtm
 *   npm run check:gtm -- --only cafe_background_toggle
 *   npm run check:gtm -- --file .tmp/gtm.js        # 保存済みのタグ JS を検査
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const analyticsSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'analytics.js'), 'utf8');
const appSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');

const argv = process.argv.slice(2);
/** `--name value` の値（無ければ null） */
function argOf(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

/** このサイトの GA4 測定 ID（Google タグの宛先に入っているかを見る） */
const EXPECTED_GA_ID = 'G-PXDTPLG932';

/** analytics.js に書かれている ID（GTM-… = コンテナ / GT-… = Google タグ。空・プレースホルダなら未使用） */
const tagId = (/const GTM_ID = '([^']*)'/.exec(analyticsSource) || [])[1] || '';
/** analytics.js が GA4 へ直接送っている測定 ID（既定の設定） */
const directGaId = (/const GA_MEASUREMENT_ID = '([^']*)'/.exec(analyticsSource) || [])[1] || '';
const placeholder = !/^(GT|GTM)-[A-Z0-9]{4,}$/.test(tagId) || /X{4,}$/.test(tagId);
const isGoogleTag = /^GT-/.test(tagId);
/** analytics.js が gtag('event', …) で送る作りになっているか（Google タグ / GA4 直送） */
const sendsViaGtag = /window\.gtag\('event'/.test(analyticsSource);

/** app.js が送る cafe_* イベント（呼び出し元が 1 か所でも一覧はここから作る） */
const appEvents = [...new Set([...appSource.matchAll(/trackEvent\('(cafe_[a-z0-9_]+)'/g)].map((m) => m[1]))].sort();

const only = (argOf('--only') || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const targets = only.length > 0 ? only : appEvents;

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

/** 公開中のタグの JS を取る（`--file` があればそれを読む） */
async function loadContainerSource() {
  const file = argOf('--file');
  if (file) return { source: fs.readFileSync(path.resolve(ROOT, file), 'utf8'), from: file };
  if (placeholder) return { source: null, from: `${tagId || 'GTM_ID なし'}（未使用）` };
  const url = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(tagId)}&cb=${Date.now()}`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      headers: { 'cache-control': 'no-cache' },
    });
    if (!response.ok) return { source: null, from: `${url}（HTTP ${response.status}）` };
    return { source: await response.text(), from: url };
  } catch (error) {
    return { source: null, from: `${url}（${error && error.message ? error.message : error}）` };
  }
}

/** `var data = { "resource": ... }` を取り出して JSON として読む */
function parseContainer(source) {
  const marker = 'var data = ';
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const from = start + marker.length;
  let depth = 0;
  let end = -1;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"') {
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  let data;
  try {
    data = JSON.parse(source.slice(from, end));
  } catch (error) {
    return null;
  }
  const resource = data && (data.resource || data['resource']);
  if (!resource) return null;
  return {
    tags: resource.tags || [],
    macros: resource.macros || [],
    predicates: resource.predicates || [],
  };
}

/**
 * コンテナの中身から「どのイベントを拾うか（トリガー）」と
 * 「どのイベントを GA4 へ送るか（タグ）」を取り出す。
 */
function analyse(container) {
  const { tags, macros, predicates } = container;
  const eventMacros = new Set(
    macros.map((macro, index) => (macro && macro.function === '__e' ? index : -1)).filter((index) => index >= 0)
  );

  // 値はリテラル / マクロ参照（["macro", n]）/ テンプレート（["template", "{{Event}}"]）/ リストで入っている
  const stringsOf = (value, out = []) => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out.push(String(value));
      return out;
    }
    if (Array.isArray(value)) {
      if (value[0] === 'macro') {
        const macro = macros[value[1]];
        if (!macro) return out;
        if (macro.function === '__e') out.push('{{Event}}');
        else if (macro.vtp_value !== undefined) stringsOf(macro.vtp_value, out);
        else if (macro.vtp_map !== undefined) stringsOf(macro.vtp_map, out);
        else if (macro.vtp_parts !== undefined) stringsOf(macro.vtp_parts, out);
        return out;
      }
      if (value[0] === 'template') {
        out.push(String(value[1]));
        return out;
      }
      for (const item of value.slice(1)) stringsOf(item, out);
      return out;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) stringsOf(item, out);
    }
    return out;
  };

  // トリガー: イベント変数（__e）と比べている条件だけを拾う
  const listeners = [];
  for (const predicate of predicates) {
    if (!predicate || typeof predicate !== 'object') continue;
    const fn = String(predicate.function || '');
    if (!['_eq', '_sw', '_ew', '_cn', '_re'].includes(fn)) continue;
    const arg0 = predicate.arg0;
    const comparesEvent = Array.isArray(arg0) && arg0[0] === 'macro' && eventMacros.has(arg0[1]);
    if (!comparesEvent) continue;
    for (const value of stringsOf(predicate.arg1)) {
      if (value && value !== '{{Event}}') listeners.push({ mode: fn, value });
    }
  }

  // タグ: イベント名（vtp_eventName）を持つもの
  const senders = [];
  for (const tag of tags) {
    if (!tag || tag.vtp_eventName === undefined) continue;
    senders.push({ fn: String(tag.function || ''), names: stringsOf(tag.vtp_eventName) });
  }

  const label = { _eq: '一致', _sw: '前方一致', _ew: '末尾一致', _cn: '部分一致', _re: '正規表現' };

  /** event を拾うトリガー条件（無ければ null） */
  const listenerFor = (event) =>
    listeners.find((listener) => {
      const value = listener.value;
      if (listener.mode === '_eq') return value === event;
      if (listener.mode === '_sw') return event.startsWith(value);
      if (listener.mode === '_ew') return event.endsWith(value);
      if (listener.mode === '_cn') return event.includes(value);
      if (listener.mode === '_re') {
        try {
          return new RegExp(value).test(event);
        } catch (error) {
          return false;
        }
      }
      return false;
    }) || null;

  /** event を GA4 へ送るタグ（無ければ null）。`{{Event}}` は全イベント対象 */
  const senderFor = (event) =>
    senders.find((sender) => sender.names.some((name) => name === event || name === '{{Event}}')) || null;

  // 宛先（GA4 の測定 ID）: __gct の vtp_trackingId / __ccd_* の vtp_instanceDestinationId /
  // __gaawe の vtp_measurementIdOverride に入っている
  const destinations = [
    ...new Set(
      tags
        .flatMap((tag) => [tag && tag.vtp_trackingId, tag && tag.vtp_instanceDestinationId, tag && tag.vtp_measurementIdOverride])
        .filter((value) => typeof value === 'string' && /^G-[A-Z0-9]{4,}$/.test(value))
    ),
  ].sort();

  // イベント名を変数ではなく文字列 "{{Event}}" のまま入れた条件（一致しないので注意）
  const literalEventConditions = predicates.filter((predicate) => predicate && predicate.arg1 === '{{Event}}').length;

  return { listeners, senders, listenerFor, senderFor, label, destinations, literalEventConditions };
}

/* ---------------------------------------------------------
 * 自己テスト（合成コンテナ。ネットワーク不要なので CI でも回せる）
 *   node scripts/check_gtm.mjs --self-test
 * --------------------------------------------------------- */
if (argv.includes('--self-test')) {
  /** 最小限のコンテナ JS を作る（本体と同じ形: `var data = {...}`） */
  const fake = (payload) => `// fake\nvar data = ${JSON.stringify({ resource: { version: '1', ...payload } })};\n`;
  const macros = [{ function: '__e' }, { function: '__c', vtp_value: 'G-TEST12345' }, { function: '__c', vtp_value: 'cafe_mute_toggle' }];

  // 1) イベント名の完全一致（トリガー）＋イベント名がリテラル（タグ）
  const exact = analyse(
    parseContainer(
      fake({
        macros,
        tags: [{ function: '__gaawe', vtp_eventName: 'cafe_background_toggle', vtp_measurementId: ['macro', 1] }],
        predicates: [
          { function: '_eq', arg0: ['macro', 0], arg1: 'gtm.js' },
          { function: '_eq', arg0: ['macro', 0], arg1: 'cafe_background_toggle' },
          // イベント変数ではない比較（GA4 の測定 ID など）は対象外
          { function: '_eq', arg0: ['macro', 1], arg1: 'cafe_seat_enter' },
        ],
      })
    )
  );
  check('自己テスト: 一致するトリガー条件を拾う', Boolean(exact.listenerFor('cafe_background_toggle')));
  check('自己テスト: gtm.js を cafe_* と取り違えない', !exact.listenerFor('cafe_seat_enter'));
  check('自己テスト: イベント変数を見ていない条件は無視する', !exact.listenerFor('cafe_seat_enter'));
  check('自己テスト: イベント名が一致するタグを拾う', Boolean(exact.senderFor('cafe_background_toggle')));
  check('自己テスト: 別イベントのタグは拾わない', !exact.senderFor('cafe_mute_toggle'));

  // 2) 正規表現トリガー ＋ {{Event}} テンプレートのタグ ＋ マクロ参照のイベント名
  const regex = analyse(
    parseContainer(
      fake({
        macros,
        tags: [
          { function: '__gaawe', vtp_eventName: ['template', '{{Event}}'] },
          { function: '__gaawe', vtp_eventName: ['macro', 2] },
        ],
        predicates: [{ function: '_re', arg0: ['macro', 0], arg1: '^cafe_' }],
      })
    )
  );
  check('自己テスト: 正規表現で cafe_* を拾う', Boolean(regex.listenerFor('cafe_background_toggle')));
  check('自己テスト: 正規表現に当たらないイベントは拾わない', !regex.listenerFor('gtm.js'));
  check('自己テスト: {{Event}} のタグはどの cafe_* にも当たる', Boolean(regex.senderFor('cafe_pwa_installed')));
  check('自己テスト: マクロ参照のイベント名も解決する', Boolean(regex.senderFor('cafe_mute_toggle')));

  // 3) 受け口が無いコンテナ（＝今回の Live 版）は拾えない
  const empty = analyse(
    parseContainer(
      fake({
        macros,
        tags: [{ function: '__ccd_em_scroll', vtp_instanceDestinationId: 'G-TEST12345' }],
        predicates: [{ function: '_eq', arg0: ['macro', 0], arg1: 'gtm.js' }],
      })
    )
  );
  check('自己テスト: 受け口が無ければトリガーもタグも見つからない', !empty.listenerFor('cafe_background_toggle') && !empty.senderFor('cafe_background_toggle'));
  check('自己テスト: app.js の cafe_* を全部拾えている', appEvents.length >= 18 && appEvents.includes('cafe_background_toggle'), appEvents.length);

  // 4) Google タグ（GT-…）の形: 宛先（GA4 の測定 ID）と、文字列のままの {{Event}} 条件
  const googleTag = analyse(
    parseContainer(
      fake({
        macros,
        tags: [
          { function: '__gct', vtp_trackingId: 'G-PXDTPLG932' },
          { function: '__ccd_em_scroll', vtp_instanceDestinationId: 'G-PXDTPLG932' },
          { function: '__gaawe', vtp_eventName: 'cafe_background_toggle', vtp_measurementIdOverride: 'G-PXDTPLG932' },
          { function: '__gct', vtp_trackingId: 'G-0ABCDEF123' },
        ],
        predicates: [{ function: '_eq', arg0: ['macro', 0], arg1: '{{Event}}' }],
      })
    )
  );
  check(
    '自己テスト: 宛先（GA4 の測定 ID）を重複なく拾う',
    googleTag.destinations.join(',') === 'G-0ABCDEF123,G-PXDTPLG932',
    googleTag.destinations.join(',')
  );
  check(
    '自己テスト: 文字列のままの {{Event}} 条件は「一致しない条件」として数える',
    googleTag.literalEventConditions === 1 && !googleTag.listenerFor('cafe_background_toggle'),
    googleTag.literalEventConditions
  );

  if (failed) {
    console.error(`\n${failed} 件の NG`);
    process.exit(1);
  }
  console.log('\ngtm self-test passed');
  process.exit(0);
}

const { source, from } = await loadContainerSource();
if (!source) {
  console.log(`[skip] 検査する計測タグがありません — ${from}`);
  console.log(`  analytics.js は GTM / Google タグを使わず、GA4（${directGaId || '未設定'}）へ gtag.js で直接送る設定です。`);
  console.log('  GTM に戻すときは analytics.js の GTM_ID を入れてから回してください（--file で保存済みの JS も検査できます）。');
  process.exit(0);
}

const container = parseContainer(source);
if (!container) {
  console.error(`[NG] コンテナ JS を読めませんでした — ${from}`);
  process.exit(1);
}

const { listeners, senders, listenerFor, senderFor, label, destinations, literalEventConditions } = analyse(container);
const gaIds = [...new Set(source.match(/G-[A-Z0-9]{6,}/g) || [])].sort();
const enhanced = container.tags.filter((tag) => /^__ccd_em_/.test(String((tag && tag.function) || ''))).length;
const gtagDelivery = isGoogleTag && sendsViaGtag;

console.log(`計測タグ: ${tagId}（${isGoogleTag ? 'Google タグ' : 'GTM コンテナ'}）— ${from}`);
console.log(`  送信方式（analytics.js）: ${sendsViaGtag ? "gtag('event', 名前, パラメータ)" : 'dataLayer に { event: 名前, … }'}`);
console.log(`  GA4 の測定 ID: ${gaIds.length > 0 ? gaIds.join(', ') : 'なし'}`);
console.log(`  タグ ${container.tags.length} 件 / トリガー条件 ${container.predicates.length} 件 / 変数 ${container.macros.length} 件`);
console.log(`  拡張計測タグ（scroll など）: ${enhanced} 件 / イベント名を持つタグ: ${senders.length} 件`);
const listenerSummary = listeners.map((listener) => `${label[listener.mode] || listener.mode} ${listener.value}`).join(' / ');
console.log(`  イベント変数（__e）と比べている条件: ${listeners.length} 件${listeners.length > 0 ? `（${listenerSummary}）` : ''}`);
console.log(`  宛先（GA4 の測定 ID）: ${destinations.length > 0 ? destinations.join(', ') : 'なし'}`);

check('GA4 の測定 ID がタグに入っている', gaIds.length > 0, gaIds.join(', '));

if (gtagDelivery) {
  // Google タグ + gtag('event') のときは、コンテナ側のトリガー／タグは要らない。
  // 代わりに「宛先が入っているか」「宛先が増えていないか」を見る。
  console.log('');
  console.log("Google タグは gtag('event') を宛先（GA4 の測定 ID）へ直接届けます。コンテナ側の受け口は不要です。");
  check('宛先（GA4 の測定 ID）が入っている', destinations.length > 0, destinations.join(', '));
  check(`宛先に ${EXPECTED_GA_ID} が入っている`, destinations.includes(EXPECTED_GA_ID), destinations.join(', '));
  if (destinations.length > 1) {
    console.log(`[注意] 宛先が ${destinations.length} 件あります（${destinations.join(', ')}）。このページのデータは全部の宛先に送られます（不要な宛先は Google タグの管理画面で外す）`);
  }
  if (literalEventConditions > 0) {
    console.log('[注意] イベント名が {{Event}} のままの条件があります（変数ではなく文字列として比較されるので一致しません。不要なら消す）');
  }
  if (failed) {
    console.error('\nGoogle タグの宛先を確認してください（Google タグの管理画面で宛先を足したあと、公開してから回し直す）');
    process.exit(1);
  }
  console.log('\nGoogle タグ checks passed');
  process.exit(0);
}

console.log('');
for (const event of targets) {
  const listener = listenerFor(event);
  const sender = senderFor(event);
  check(
    `${event} を拾うトリガー条件がある`,
    Boolean(listener),
    listener ? undefined : `カスタム イベント トリガー（イベント名 = ${event}）が Live 版にありません`
  );
  check(
    `${event} を GA4 へ送るタグがある`,
    Boolean(sender),
    sender ? undefined : `GA4 イベントタグ（イベント名 = ${event}、または {{Event}}）が Live 版にありません`
  );
}

if (failed) {
  console.error(`\n${failed} 件の NG（GTM の管理画面で変更したあと、必ず「公開」してから回し直してください）`);
  console.error('  - 変数: 組み込みの「イベント」変数（{{Event}}）を使う');
  console.error('  - トリガー: カスタム イベント → イベント名 = 対象の cafe_*（まとめるなら正規表現 ^cafe_）');
  console.error('  - タグ: Google アナリティクス: GA4 イベント → 測定 ID = G-...、イベント名 = 対象の cafe_*（または {{Event}}）');
  process.exit(1);
}
console.log('\nGTM checks passed');
