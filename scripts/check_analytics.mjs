#!/usr/bin/env node
/* =========================================================
 * GA4 計測（analytics.js / app.js のファネルイベント）のセルフテスト
 * ---------------------------------------------------------
 *   - analytics.js が GTM を読み込み、track() を dataLayer に積む
 *   - undefined / NaN / オブジェクトは積まない
 *   - localhost やプレースホルダ ID では無効（何も読み込まない）
 *   - app.js にファネルイベントが実装されている
 *   - GTM のデータ層変数（slot_label / play_seconds / cast_count）を渡す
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

/* --- 1. analytics.js: GTM 有効・イベントを積む --- */
{
  const { window, appended } = runAnalytics(analyticsSource, 'kikimimi.lifewarelab.com');
  check('本番ホストでは GTM を読み込む', appended.length === 1 && /gtm\.js\?id=GTM-/.test(appended[0].src), appended.map((n) => n.src).join(', '));
  check('cafeAnalytics.enabled() が true', Boolean(window.cafeAnalytics && window.cafeAnalytics.enabled()));
  check('dataLayer に gtm.start が積まれる', window.dataLayer.some((item) => item && item['gtm.start']));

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
  check('track() が true を返し dataLayer に 1 件積む', ok === true && window.dataLayer.length === before + 1);
  const payload = window.dataLayer[window.dataLayer.length - 1];
  check('イベント名が入る', payload.event === 'cafe_seat_enter');
  check(
    'スカラー値だけが入る',
    payload.slot_id === '2026-12-19T10:00' &&
      payload.cast_size === 2 &&
      payload.is_sponsor === false &&
      payload.has_audio === true &&
      payload.offset_sec === 12.6
  );
  check(
    'undefined / null / NaN / object は入らない',
    !('ignored_undefined' in payload) &&
      !('ignored_null' in payload) &&
      !('ignored_nan' in payload) &&
      !('ignored_object' in payload)
  );
  check('空のイベント名は積まない', window.cafeAnalytics.track('   ', { a: 1 }) === false);

  const commonOk = window.cafeAnalytics.track('cafe_listen_progress', {
    slot_label: '2026-12-20T14:16',
    slot_time: '14:16',
    play_seconds: 185,
    cast_count: 2,
  });
  const commonPayload = window.dataLayer[window.dataLayer.length - 1];
  check(
    'GA4 共通パラメータ（slot_label / slot_time / play_seconds / cast_count）が積まれる',
    commonOk === true &&
      commonPayload.event === 'cafe_listen_progress' &&
      commonPayload.slot_label === '2026-12-20T14:16' &&
      commonPayload.slot_time === '14:16' &&
      commonPayload.play_seconds === 185 &&
      commonPayload.cast_count === 2
  );
}

/* --- 2. localhost では無効 --- */
{
  const { window, appended } = runAnalytics(analyticsSource, 'localhost');
  check('localhost は何も読み込まない', appended.length === 0);
  check('localhost は enabled() が false', window.cafeAnalytics.enabled() === false);
  check('localhost は track() が false', window.cafeAnalytics.track('cafe_seat_enter', { slot_id: 'x' }) === false);
  check('localhost は dataLayer にイベントを積まない', window.dataLayer.length === 0);
}

/* --- 3. プレースホルダ ID では無効 / GA4 直貼りは使える --- */
{
  const disabledSource = analyticsSource.replace(
    "const GTM_CONTAINER_ID = 'GTM-WCH4XPDW';",
    "const GTM_CONTAINER_ID = 'GTM-XXXXXXX';"
  );
  const disabled = runAnalytics(disabledSource, 'kikimimi.lifewarelab.com');
  check('GTM/GA ともプレースホルダなら読み込まない', disabled.appended.length === 0);
  check('プレースホルダでは enabled() が false', disabled.window.cafeAnalytics.enabled() === false);

  const gaSource = disabledSource.replace(
    "const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';",
    "const GA_MEASUREMENT_ID = 'G-ABC123XYZ9';"
  );
  const ga = runAnalytics(gaSource, 'kikimimi.lifewarelab.com');
  check(
    'GA4 直貼りは gtag.js を読み込む',
    ga.appended.length === 1 && /gtag\/js\?id=G-ABC123XYZ9/.test(ga.appended[0].src),
    ga.appended.map((n) => n.src).join(', ')
  );
  check(
    'GA4 直貼りは config を呼ぶ',
    ga.window.dataLayer.some((item) => item && item[0] === 'config' && item[1] === 'G-ABC123XYZ9')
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
  check('trackEvent は GTM 共通パラメータを補う', appSource.includes('api.track(name, analyticsEventDefaults(params))'));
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
    const { window } = runAnalytics(analyticsSource, 'kikimimi.lifewarelab.com');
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
    const payload = window.dataLayer[window.dataLayer.length - 1] || {};
    check('スイッチを押すと dataLayer に cafe_background_toggle が積まれる', payload.event === 'cafe_background_toggle', JSON.stringify(payload));
    check('dataLayer の先頭キーは event（GTM のカスタム イベントが拾う形）', Object.keys(payload)[0] === 'event', Object.keys(payload).join(','));
    check('切り替えた後の値（enabled）が入る', payload.enabled === false && state.backgroundPlay === false, JSON.stringify(payload));
    check('席に着いているか（seated）が入る', payload.seated === true, JSON.stringify(payload));
    check('枠の情報（slot_label / slot_time）が付く', payload.slot_label === '2026-12-25T11:00' && payload.slot_time === '11:00', JSON.stringify(payload));
    check('再生秒数（play_seconds）が付く', payload.play_seconds === 42, JSON.stringify(payload));
  }
}

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nanalytics checks passed');

