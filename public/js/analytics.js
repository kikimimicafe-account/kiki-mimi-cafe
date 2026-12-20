/* =========================================================
 * KIKI-MIMI — アクセス解析（Google タグマネージャ / GA4）
 * ---------------------------------------------------------
 * 読み込み先を決めるのは **このファイルの定数だけ**（HTML 側は 1 行読み込むだけ）。
 *
 *   GTM_CONTAINER_ID  … Google タグマネージャのコンテナID（GTM-XXXXXXXX）
 *   GA_MEASUREMENT_ID … GA4 の測定ID（G-XXXXXXXXXX）。GTM を使わないときだけ使う
 *
 * - **両方に値があるときは GTM を優先**し、gtag.js は読み込まない
 *   （GTM 側の GA4 タグと直貼りの gtag が二重に数えるのを防ぐ）。
 * - プレースホルダのまま／空なら、その経路は読み込まない（no-op）。
 * - ローカル開発（localhost / 127.0.0.1）では計測しない。
 * - クローズドテスト（*.pages.dev）も計測したい場合は
 *   GA_ALLOWED_HOSTS を空のままにする。除外したい場合は本番ホストだけを
 *   列挙する（例: ['kikimimi.lifewarelab.com']）。
 *
 * GTM コンテナ側の設定（GA4 の測定タグ・カスタムイベントのトリガー）は管理画面で行う。
 * このファイルはコンテナを読み込み、画面側（app.js）が `window.cafeAnalytics.track()`
 * で渡したイベントを dataLayer に積む。会話本文・sceneNote・話者名は積まない。
 * ========================================================= */
(function () {
  'use strict';

  // ▼ Google タグマネージャのコンテナID（GTM 管理画面 → 右上の ID）
  //   `GTM-XXXXXXX` のプレースホルダなら GTM は読み込まない。
  const GTM_CONTAINER_ID = 'GTM-WCH4XPDW';
  const GTM_PLACEHOLDER = 'GTM-XXXXXXX';

  // ▼ GA4 の測定IDを直貼りする場合だけ入れる（例: 'G-ABC123XYZ9'）
  //   GTM で GA4 を配信するならプレースホルダのままでよい。
  const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';
  const GA_PLACEHOLDER = 'G-XXXXXXXXXX';

  // 計測するホストの許可リスト（空配列 = localhost 以外すべて）
  const GA_ALLOWED_HOSTS = [];

  const GTM_PATTERN = /^GTM-[A-Z0-9]{4,}$/;
  const MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,}$/;
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

  function hostAllowed() {
    const host = window.location.hostname;
    if (LOCAL_HOSTS.indexOf(host) !== -1) return false;
    if (GA_ALLOWED_HOSTS.length > 0 && GA_ALLOWED_HOSTS.indexOf(host) === -1) return false;
    return true;
  }

  function gtmEnabled() {
    if (!GTM_CONTAINER_ID || GTM_CONTAINER_ID === GTM_PLACEHOLDER) return false;
    if (!GTM_PATTERN.test(GTM_CONTAINER_ID)) {
      console.warn('[kiki-mimi] GTM のコンテナIDの形式が想定と違います:', GTM_CONTAINER_ID);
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
    // GTM の定型（gtm.start を積んでからコンテナを読む）
    window.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
    inject('https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(id));
  }

  function loadGtag(id) {
    initDataLayer();
    window.gtag('config', id);
    inject('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id));
  }

  /**
   * GA4 へ送るカスタムイベントを dataLayer に積む（GTM の「カスタム イベント」トリガーで拾う）。
   *
   * - ローカル・計測無効（ID がプレースホルダ）のときは何もしない。
   * - 値は文字列・数値・真偽値だけにする（undefined / NaN / オブジェクトは送らない）。
   * - 会話の本文・sceneNote・話者名などのコンテンツは呼び出し側も送らない。
   *
   * @param {string} name イベント名（例: 'cafe_listen_start'）
   * @param {object} [params] GA4 のイベントパラメータ
   * @returns {boolean} dataLayer に積んだか
   */
  function track(name, params) {
    if (typeof name !== 'string' || !name.trim()) return false;
    if (!gtmEnabled() && !gaEnabled()) return false;
    try {
      window.dataLayer = window.dataLayer || [];
      const payload = { event: name.trim() };
      if (params && typeof params === 'object') {
        Object.keys(params).forEach((key) => {
          const value = params[key];
          if (value === undefined || value === null) return;
          if (typeof value === 'number') {
            if (!Number.isFinite(value)) return;
            payload[key] = value;
            return;
          }
          if (typeof value === 'string' || typeof value === 'boolean') {
            payload[key] = value;
          }
        });
      }
      window.dataLayer.push(payload);
      return true;
    } catch (error) {
      return false;
    }
  }

  // GTM があれば GTM だけ（二重計測を防ぐ）。無ければ GA4 の直貼り。
  if (gtmEnabled()) loadGtm(GTM_CONTAINER_ID);
  else if (gaEnabled()) loadGtag(GA_MEASUREMENT_ID);

  // app.js などの画面側から使う計測 API（計測できなくても再生を止めない）
  window.cafeAnalytics = {
    track: track,
    enabled: function enabled() {
      return gtmEnabled() || gaEnabled();
    },
  };
})();
