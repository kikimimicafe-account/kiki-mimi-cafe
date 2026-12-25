/* =========================================================
 * KIKI-MIMI — アクセス解析（Google Analytics 4 / gtag.js）
 * ---------------------------------------------------------
 * 読み込み先を決めるのは **このファイルの定数だけ**（HTML 側は 1 行読み込むだけ）。
 *
 *   GA_MEASUREMENT_ID … 使う GA4 の測定 ID（'G-PXDTPLG932'）。gtag.js で直接送る（本線）
 *   GTM_ID            … 使わない（'' のまま）。GTM コンテナに戻すときだけ 'GTM-XXXXXXX'
 *
 * - 2026-12-25: GTM コンテナ（GTM-WCH4XPDW）の編集権限が無く、Google タグ（GT-57Z6CD58）の
 *   宛先には別の GA4 も 2 つ入っていたため、**タグを挟まず GA4（G-PXDTPLG932）へ直接送る**
 *   形に一本化した。読み込みは `https://www.googletagmanager.com/gtag/js?id=G-PXDTPLG932`。
 *   `gtag('config', 測定ID)` が page_view を 1 回だけ送り（拡張計測は GA4 側の設定で有効）、
 *   カスタムイベントは `gtag('event', 名前, パラメータ)` で送る。
 *   GTM も Google タグも読み込まないので、二重計測も他の測定 ID への流出も起きない。
 *   GTM-MXKVPZ5V は別サービスなので使わない（統合しない）。
 * - **GTM に戻すときは `GTM_ID` を入れる**: コンテナだけを読み込み、gtag.js の直送は止まる
 *   （二重計測しない）。このとき `track()` は dataLayer に `{ event: … }` を積む形になるので、
 *   GTM 側に「カスタム イベント」トリガーと GA4 イベントタグが要る。
 * - プレースホルダのまま／空なら、計測タグは読み込まない（no-op）。
 * - ローカル開発（localhost / 127.0.0.1）では計測しない。
 * - クローズドテスト（*.pages.dev）も計測したい場合は
 *   GA_ALLOWED_HOSTS を空のままにする。除外したい場合は本番ホストだけを
 *   列挙する（例: ['kikimimi.lifewarelab.com']）。
 *
 * 注意: 会話本文・sceneNote・話者名は送らない。
 * ========================================================= */
(function () {
  'use strict';

  // ▼ 使う GA4 の測定 ID（この 1 つだけを使う）
  const GA_MEASUREMENT_ID = 'G-PXDTPLG932';
  const GA_PLACEHOLDER = 'G-XXXXXXXXXX';

  // ▼ GTM コンテナに戻すときだけ入れる（例: 'GTM-XXXXXXX'）
  //   入れると GTM コンテナだけを読み込み、GA4 への直送は止まる（二重計測しない）。
  const GTM_ID = '';
  const GTM_PLACEHOLDER = 'GTM-XXXXXXX';

  // 計測するホストの許可リスト（空配列 = localhost 以外すべて）
  const GA_ALLOWED_HOSTS = [];

  const GTM_ID_PATTERN = /^GTM-[A-Z0-9]{4,}$/;
  const MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,}$/;
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

  function hostAllowed() {
    const host = window.location.hostname;
    if (LOCAL_HOSTS.indexOf(host) !== -1) return false;
    if (GA_ALLOWED_HOSTS.length > 0 && GA_ALLOWED_HOSTS.indexOf(host) === -1) return false;
    return true;
  }

  function gtmEnabled() {
    if (!GTM_ID || GTM_ID === GTM_PLACEHOLDER) return false;
    if (!GTM_ID_PATTERN.test(GTM_ID)) {
      console.warn('[kiki-mimi] GTM コンテナの ID の形式が想定と違います:', GTM_ID);
      return false;
    }
    return hostAllowed();
  }

  function gaEnabled() {
    if (!GA_MEASUREMENT_ID || GA_MEASUREMENT_ID === GA_PLACEHOLDER) return false;
    if (!MEASUREMENT_ID_PATTERN.test(GA_MEASUREMENT_ID)) {
      console.warn('[kiki-mimi] GA4 の測定IDの形式が想定と違います:', GA_MEASUREMENT_ID);
      return false;
    }
    return hostAllowed();
  }

  // dataLayer と gtag() のキューは、ライブラリ読み込み前に用意しておく
  // （GTM のタグ・将来の gtag 呼び出しの両方がここへ積まれる）
  function initDataLayer() {
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== 'function') {
      window.gtag = function gtag() {
        window.dataLayer.push(arguments);
      };
    }
    window.gtag('js', new Date());
  }

  function inject(src) {
    const script = document.createElement('script');
    script.async = true;
    script.src = src;
    document.head.appendChild(script);
  }

  function loadGtm(id) {
    initDataLayer();
    // GTM コンテナの定型（gtm.start を積んでからコンテナを読む）
    window.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
    inject('https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(id));
  }

  // GA4 へ直接送る（本線。読み込むのは gtag.js だけ）
  function loadGtag(id) {
    initDataLayer();
    window.gtag('config', id);
    inject('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id));
  }

  /**
   * GA4 へ送るカスタムイベントを送る。
   *
   * - GA4 直送（既定）… `gtag('event', 名前, パラメータ)`
   *   （`gtag('config', 測定ID)` で読み込んだ GA4 へ直接届く。タグ側の受け口は不要）
   * - GTM コンテナ（`GTM_ID` を入れたとき）… dataLayer に `{ event: 名前, … }` を積む
   *   （GTM の「カスタム イベント」トリガーが拾う形）
   * - ローカル・計測無効（ID がプレースホルダ）のときは何もしない。
   * - 値は文字列・数値・真偽値だけにする（undefined / NaN / オブジェクトは送らない）。
   * - 会話の本文・sceneNote・話者名などのコンテンツは呼び出し側も送らない。
   *
   * @param {string} name イベント名（例: 'cafe_listen_start'）
   * @param {object} [params] GA4 のイベントパラメータ
   * @returns {boolean} 送ったか
   */
  function track(name, params) {
    if (typeof name !== 'string' || !name.trim()) return false;
    if (!gtmEnabled() && !gaEnabled()) return false;
    try {
      const values = {};
      if (params && typeof params === 'object') {
        Object.keys(params).forEach((key) => {
          const value = params[key];
          if (value === undefined || value === null) return;
          if (typeof value === 'number') {
            if (!Number.isFinite(value)) return;
            values[key] = value;
            return;
          }
          if (typeof value === 'string' || typeof value === 'boolean') {
            values[key] = value;
          }
        });
      }
      const eventName = name.trim();
      if (gtmEnabled()) {
        window.dataLayer = window.dataLayer || [];
        window.dataLayer.push(Object.assign({ event: eventName }, values));
      } else {
        if (typeof window.gtag !== 'function') return false;
        window.gtag('event', eventName, values);
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  // GTM コンテナを使う設定ならそれだけ（二重計測を防ぐ）。既定は GA4 へ直送。
  if (gtmEnabled()) loadGtm(GTM_ID);
  else if (gaEnabled()) loadGtag(GA_MEASUREMENT_ID);

  // app.js などの画面側から使う計測 API（計測できなくても再生を止めない）
  window.cafeAnalytics = {
    track: track,
    enabled: function enabled() {
      return gtmEnabled() || gaEnabled();
    },
    // 'gtag'（GA4 直送）/ 'gtm'（GTM コンテナ）/ 'off'（計測しない）
    mode: function mode() {
      if (gtmEnabled()) return 'gtm';
      return gaEnabled() ? 'gtag' : 'off';
    },
  };
})();
