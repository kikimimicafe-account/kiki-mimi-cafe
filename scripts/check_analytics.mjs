#!/usr/bin/env node
/* =========================================================
 * GA4 計測（analytics.js / app.js のファネルイベント）のセルフテスト
 * ---------------------------------------------------------
 *   - analytics.js が GA4（G-PXDTPLG932）へ gtag.js で直送し、track() を gtag('event') で送る
 *   - GTM に戻したとき（GTM_ID を入れたとき）は dataLayer に { event: … } を積む
 *   - undefined / NaN / オブジェクトは送らない
 *   - localhost やプレースホルダ ID では無効（何も読み込まない）
 *   - app.js にファネルイベントが実装されている
 *   - GA4 の共通パラメータ（slot_label / play_seconds / cast_count）を渡す
 *
 *   npm run check:analytics
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const analyticsSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'analytics.js'), 'utf8');
const appSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

function runAnalytics(source, hostname) {
  const appended = [];
  const window = { location: { hostname }, dataLayer: [] };
  window.window = window;
  const document = {
    createElement(tag) {
      return { tag, src: '' };
    },
    head: {
      appendChild(node) {
        appended.push(node);
      },
    },
  };
  vm.runInNewContext(source, { window, document, console });
  return { window, appended };
}

/** analytics.js の定数（`const NAME = '…';`）を書き換えたソースを作る（設定を変えた場合の検査用） */
function withConst(source, name, value) {
  return source.replace(new RegExp(`const ${name} = '[^']*';`), `const ${name} = '${value}';`);
}

/** analytics.js の定数の値 */
function constOf(source, name) {
  return (new RegExp(`const ${name} = '([^']*)'`).exec(source) || [])[1] || '';
}

/** 最後に送ったイベントを、送り方（gtag('event') / dataLayer の {event}）に関係なく取り出す */
function lastSent(window) {
  const item = window.dataLayer[window.dataLayer.length - 1];
  if (!item) return { mode: 'none', name: null, params: {} };
  if (item[0] === 'event') return { mode: 'gtag', name: item[1], params: item[2] || {} };
  return { mode: 'datalayer', name: item.event, params: item };
}

const gaId = constOf(analyticsSource, 'GA_MEASUREMENT_ID');
const gtmId = constOf(analyticsSource, 'GTM_ID');

/* --- 1. analytics.js: GA4 へ gtag.js で直送（既定） --- */
{
  const { window, appended } = runAnalytics(analyticsSource, 'kikimimi.lifewarelab.com');
  check('GA_MEASUREMENT_ID が GA4 の測定 ID（G-…）', /^G-[A-Z0-9]{4,}$/.test(gaId), gaId);
  check('GA4 の測定 ID は G-PXDTPLG932（本サイトの 1 つだけ）', gaId === 'G-PXDTPLG932', gaId);
  check('GTM_ID は空（GTM も Google タグも使わない）', gtmId === '', gtmId);
  check(
    `本番ホストでは gtag.js（id=${gaId}）を 1 つだけ読み込む`,
    appended.length === 1 && appended[0].src === `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`,
    appended.map((n) => n.src).join(', ')
  );
  check(
    'gtm.js（GTM コンテナ / Google タグ）は読み込まない',
    !appended.some((node) => /googletagmanager\.com\/gtm\.js/.test(node.src)),
    appended.map((n) => n.src).join(', ')
  );
  check('cafeAnalytics.enabled() が true', Boolean(window.cafeAnalytics && window.cafeAnalytics.enabled()));
  check("cafeAnalytics.mode() が 'gtag'（GA4 直送）", window.cafeAnalytics.mode() === 'gtag', window.cafeAnalytics.mode());
  check(
    "gtag('js') と gtag('config', 測定ID) を 1 回ずつ積む",
    window.dataLayer.filter((item) => item && item[0] === 'js').length === 1 &&
      window.dataLayer.filter((item) => item && item[0] === 'config' && item[1] === gaId).length === 1,
    JSON.stringify(window.dataLayer.map((item) => (item && item[0]) || (item && Object.keys(item)[0])))
  );

  const before = window.dataLayer.length;
  const ok = window.cafeAnalytics.track('cafe_seat_enter', {
    slot_id: '2026-12-19T10:00',
    cast_size: 2,
    is_sponsor: false,
    has_audio: true,
    offset_sec: 12.6,
    ignored_undefined: undefined,
    ignored_null: null,
    ignored_nan: Number.NaN,
    ignored_object: { x: 1 },
  });
  check('track() が true を返し 1 件積む', ok === true && window.dataLayer.length === before + 1);
  const sent = lastSent(window);
  check("track() は gtag('event', 名前, パラメータ) で送る", sent.mode === 'gtag', sent.mode);
  check('イベント名が入る', sent.name === 'cafe_seat_enter', JSON.stringify(sent));
  check(
    'スカラー値だけが入る',
    sent.params.slot_id === '2026-12-19T10:00' &&
      sent.params.cast_size === 2 &&
      sent.params.is_sponsor === false &&
      sent.params.has_audio === true &&
      sent.params.offset_sec === 12.6
  );
  check(
    'undefined / null / NaN / object は入らない',
    !('ignored_undefined' in sent.params) &&
      !('ignored_null' in sent.params) &&
      !('ignored_nan' in sent.params) &&
      !('ignored_object' in sent.params)
  );
  check('空のイベント名は送らない', window.cafeAnalytics.track('   ', { a: 1 }) === false);

  const commonOk = window.cafeAnalytics.track('cafe_listen_progress', {
    slot_label: '2026-12-20T14:16',
    slot_time: '14:16',
    play_seconds: 185,
    cast_count: 2,
  });
  const common = lastSent(window);
  check(
    'GA4 共通パラメータ（slot_label / slot_time / play_seconds / cast_count）が付く',
    commonOk === true &&
      common.name === 'cafe_listen_progress' &&
      common.params.slot_label === '2026-12-20T14:16' &&
      common.params.slot_time === '14:16' &&
      common.params.play_seconds === 185 &&
      common.params.cast_count === 2
  );
}

/* --- 1b. GTM に戻すとき（GTM_ID を入れたとき）は dataLayer に積む --- */
{
  const gtmSource = withConst(analyticsSource, 'GTM_ID', 'GTM-WCH4XPDW');
  check('GTM_ID を GTM コンテナに書き換えられる（テストの前提）', gtmSource.includes("const GTM_ID = 'GTM-WCH4XPDW';"));
  const { window, appended } = runAnalytics(gtmSource, 'kikimimi.lifewarelab.com');
  check(
    'GTM_ID を入れると gtm.js だけを読み込む',
    appended.length === 1 && appended[0].src === 'https://www.googletagmanager.com/gtm.js?id=GTM-WCH4XPDW',
    appended.map((n) => n.src).join(', ')
  );
  check(
    'GTM_ID を入れると gtag.js は読み込まない（二重計測しない）',
    !appended.some((node) => /googletagmanager\.com\/gtag\/js/.test(node.src)),
    appended.map((n) => n.src).join(', ')
  );
  check("cafeAnalytics.mode() が 'gtm'", window.cafeAnalytics.mode() === 'gtm', window.cafeAnalytics.mode());
  check(
    'GTM コンテナは gtm.start と gtm.js を積み、gtag(config) は積まない',
    window.dataLayer.some((item) => item && item['gtm.start'] && item.event === 'gtm.js') &&
      !window.dataLayer.some((item) => item && item[0] === 'config'),
    JSON.stringify(window.dataLayer.map((item) => (item && item[0]) || (item && Object.keys(item)[0])))
  );
  window.cafeAnalytics.track('cafe_background_toggle', { enabled: false, seated: true });
  const payload = window.dataLayer[window.dataLayer.length - 1] || {};
  check('GTM コンテナは dataLayer に { event: … } を積む', payload.event === 'cafe_background_toggle', JSON.stringify(payload));
  check('dataLayer の先頭キーは event（GTM のカスタム イベントが拾う形）', Object.keys(payload)[0] === 'event', Object.keys(payload).join(','));
  check('パラメータも同じ形で積まれる', payload.enabled === false && payload.seated === true, JSON.stringify(payload));
}

/* --- 2. localhost では無効 --- */
{
  const { window, appended } = runAnalytics(analyticsSource, 'localhost');
  check('localhost は何も読み込まない', appended.length === 0);
  check('localhost は enabled() が false', window.cafeAnalytics.enabled() === false);
  check('localhost は track() が false', window.cafeAnalytics.track('cafe_seat_enter', { slot_id: 'x' }) === false);
  check('localhost は dataLayer にイベントを積まない', window.dataLayer.length === 0);
}

/* --- 3. プレースホルダ / 空の ID では無効 --- */
{
  const offSource = withConst(analyticsSource, 'GA_MEASUREMENT_ID', 'G-XXXXXXXXXX');
  check('GA_MEASUREMENT_ID をプレースホルダに書き換えられる（テストの前提）', offSource.includes("const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';"));
  const off = runAnalytics(offSource, 'kikimimi.lifewarelab.com');
  check(
    'GA4 の測定 ID がプレースホルダなら何も読み込まない',
    off.appended.length === 0,
    off.appended.map((n) => n.src).join(', ')
  );
  check('プレースホルダでは enabled() が false', off.window.cafeAnalytics.enabled() === false);
  check("プレースホルダでは mode() が 'off'", off.window.cafeAnalytics.mode() === 'off');
  check('プレースホルダでは track() が false', off.window.cafeAnalytics.track('cafe_seat_enter', { slot_label: 'x' }) === false);

  // GTM_ID もプレースホルダなら GTM は使わない（GA4 直送はそのまま生きる）
  const gtmPlaceholder = runAnalytics(withConst(analyticsSource, 'GTM_ID', 'GTM-XXXXXXX'), 'kikimimi.lifewarelab.com');
  check(
    'GTM_ID がプレースホルダなら GTM は読み込まず GA4 直送のまま',
    gtmPlaceholder.appended.length === 1 && /gtag\/js\?id=G-PXDTPLG932/.test(gtmPlaceholder.appended[0].src),
    gtmPlaceholder.appended.map((n) => n.src).join(', ')
  );
}

/* --- 4. app.js のファネルイベント --- */
{
  const events = [
    'cafe_seat_enter',
    'cafe_seat_blocked',
    'cafe_listen_start',
    'cafe_listen_progress',
    'cafe_listen_complete',
    'cafe_listen_end',
    'cafe_leave_seat',
    'cafe_autoplay_blocked',
    'cafe_audio_unavailable',
    'cafe_notice_view',
    'cafe_mute_toggle',
    'cafe_voice_toggle',
    'cafe_ambience_toggle',
    'cafe_background_toggle',
    'cafe_stream_fallback',
    'cafe_pwa_hint_dismiss',
    'cafe_pwa_install_click',
    'cafe_pwa_installed',
  ];
  for (const event of events) {
    check(`app.js に ${event}`, appSource.includes(`'${event}'`));
  }
  check('進捗マークは 25/50/75%', /\[\s*25\s*,\s*50\s*,\s*75\s*\]/.test(appSource));
  check('進捗は枠ごとに 1 回（analyticsProgressSent）', appSource.includes('analyticsProgressSent') && appSource.includes('highestMark'));
  check(
    '退席理由を returnToEntrance の前に設定',
    /analyticsLeaveReason = 'notice';[\s\S]{0,400}returnToEntrance\(/.test(appSource)
  );
  check('計測はデバッグ中に送らない', /function trackEvent\(name, params\) \{\s*if \(debug\) return;/.test(appSource));
  check('分析用のスロット情報に本文を入れない', !/function analyticsSlotParams\(payload\)[\s\S]{0,700}sceneNote/.test(appSource));
  check('trackEvent は GA4 の共通パラメータを補う', appSource.includes('api.track(name, analyticsEventDefaults(params))'));
  check(
    '分析用のスロット情報に slot_label / cast_count を入れる',
    /function analyticsSlotParams\(payload\)[\s\S]{0,500}slot_label:\s*slot[\s\S]{0,200}cast_count:\s*cast\.length/.test(appSource)
  );
  check(
    '枠の時刻ラベル（slot_time, HH:MM）を作る',
    /function analyticsSlotTime\(slot\)[\s\S]{0,220}T\(\\d\{2\}:\\d\{2\}\)/.test(appSource)
  );
  check(
    '入店中のイベントに play_seconds（listened_sec と同じ秒数）を付ける',
    /function analyticsEventDefaults\(params\)[\s\S]{0,900}next\.play_seconds === undefined && state\.analyticsSeatedAt[\s\S]{0,120}play_seconds = analyticsListenSeconds\(\)/.test(appSource)
  );
}

/* --- 5. HTML / プライバシー表記 --- */
{
  const pages = ['index.html', 'about.html', 'guide.html', 'terms.html', 'privacy.html', 'disclaimer.html'];
  for (const name of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', name), 'utf8');
    check(`${name} が analytics.js を読み込む`, html.includes('./js/analytics.js?v='));
  }
  const privacy = fs.readFileSync(path.join(ROOT, 'public', 'privacy.html'), 'utf8');
  check('privacy.html に操作イベント計測の記載', privacy.includes('再生開始・再生時間・進捗'));
  check('privacy.html に本文を送らない旨の記載', privacy.includes('会話の本文・場面の要約・話者名は送信しません'));
}

/* --- 6. スイッチの押下から dataLayer まで（「画面オフでも続ける」） --- */
{
  /** app.js から関数を 1 つ抜き出す（文字列・コメントの中の括弧は数えない） */
  function extractFunction(source, name) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) return null;
    const open = source.indexOf('{', start);
    if (open < 0) return null;
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === '/' && next === '/') {
        const lineEnd = source.indexOf('\n', i);
        if (lineEnd < 0) return null;
        i = lineEnd;
        continue;
      }
      if (ch === '/' && next === '*') {
        const commentEnd = source.indexOf('*/', i + 2);
        if (commentEnd < 0) return null;
        i = commentEnd + 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        i += 1;
        while (i < source.length && source[i] !== ch) {
          if (source[i] === '\\') i += 1;
          i += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    return null;
  }

  const names = ['analyticsSlotTime', 'analyticsListenSeconds', 'analyticsEventDefaults', 'trackEvent', 'toggleBackgroundPlay'];
  const pieces = names.map((name) => extractFunction(appSource, name));
  check('app.js から送信経路の関数を抜き出せる', pieces.every(Boolean), names.filter((name, index) => !pieces[index]).join(', '));

  if (pieces.every(Boolean)) {
    // 本物の analytics.js と、本物の toggleBackgroundPlay() を繋いで 1 回押す
    // （GA4 直送 = gtag('event') と、GTM に戻した場合 = dataLayer の両方で確かめる）
    const scenarios = [
      { label: 'GA4 直送', source: analyticsSource },
      { label: 'GTM コンテナ', source: withConst(analyticsSource, 'GTM_ID', 'GTM-WCH4XPDW') },
    ];
    for (const scenario of scenarios) {
      const { window } = runAnalytics(scenario.source, 'kikimimi.lifewarelab.com');
      const state = { backgroundPlay: true, bgSlotNextAt: 0, seated: true, analyticsSeatedAt: Date.now() - 42000 };
      const press = new Function(
        'window',
        'state',
        'syncAllControls',
        'savePrefs',
        'debugLog',
        'currentPayloadInit',
        `
      let debug = null;
      let currentPayload = currentPayloadInit;
      ${pieces.join('\n')}
      toggleBackgroundPlay();
      `
      );
      press(window, state, () => {}, () => {}, () => {}, { slot: '2026-12-25T11:00' });
      const sent = lastSent(window);
      const detail = JSON.stringify(sent);
      check(`${scenario.label}: スイッチを押すと cafe_background_toggle が送られる`, sent.name === 'cafe_background_toggle', detail);
      if (sent.mode === 'datalayer') {
        check(`${scenario.label}: dataLayer の先頭キーは event（GTM のカスタム イベントが拾う形）`, Object.keys(sent.params)[0] === 'event', Object.keys(sent.params).join(','));
      } else {
        check(`${scenario.label}: gtag('event', 'cafe_background_toggle', パラメータ) の形`, sent.mode === 'gtag', sent.mode);
      }
      check(`${scenario.label}: 切り替えた後の値（enabled）が入る`, sent.params.enabled === false && state.backgroundPlay === false, detail);
      check(`${scenario.label}: 席に着いているか（seated）が入る`, sent.params.seated === true, detail);
      check(`${scenario.label}: 枠の情報（slot_label / slot_time）が付く`, sent.params.slot_label === '2026-12-25T11:00' && sent.params.slot_time === '11:00', detail);
      check(`${scenario.label}: 再生秒数（play_seconds）が付く`, sent.params.play_seconds === 42, detail);
    }
  }
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nanalytics checks passed');

