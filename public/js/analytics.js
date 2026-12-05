/* =========================================================
 * KIKI-MIMI — アクセス解析（Google Analytics 4 / analytics.js）
 * ---------------------------------------------------------
 * 測定IDを入れるのは **このファイルの GA_MEASUREMENT_ID だけ**。
 *   GA4 管理画面 → 管理 → データストリーム → ウェブ → 「測定ID」（G-XXXXXXXXXX）
 *
 * - プレースホルダのまま／空なら、タグを読み込まない（no-op）。
 * - ローカル開発（localhost / 127.0.0.1）では計測しない。
 * - クローズドテスト（*.pages.dev）も計測したい場合は
 *   GA_ALLOWED_HOSTS を空のままにする。除外したい場合は本番ホストだけを
 *   列挙する（例: ['kikimimi.lifewarelab.com']）。
 * ========================================================= */
(function () {
  'use strict';

  // ▼ ここに GA4 の測定IDを入れる（例: 'G-ABC123XYZ9'）
  const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';

  // 計測するホストの許可リスト（空配列 = localhost 以外すべて）
  const GA_ALLOWED_HOSTS = [];

  const PLACEHOLDER = 'G-XXXXXXXXXX';
  const MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,}$/;
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

  function isEnabled() {
    if (!GA_MEASUREMENT_ID || GA_MEASUREMENT_ID === PLACEHOLDER) return false;
    if (!MEASUREMENT_ID_PATTERN.test(GA_MEASUREMENT_ID)) {
      console.warn('[kiki-mimi] GA4 の測定IDの形式が想定と違います:', GA_MEASUREMENT_ID);
      return false;
    }
    const host = window.location.hostname;
    if (LOCAL_HOSTS.indexOf(host) !== -1) return false;
    if (GA_ALLOWED_HOSTS.length > 0 && GA_ALLOWED_HOSTS.indexOf(host) === -1) return false;
    return true;
  }

  function load() {
    // gtag のキューはライブラリ読み込み前に用意しておく
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() {
      window.dataLayer.push(arguments);
    };
    window.gtag('js', new Date());
    window.gtag('config', GA_MEASUREMENT_ID);

    const script = document.createElement('script');
    script.async = true;
    script.src =
      'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_MEASUREMENT_ID);
    document.head.appendChild(script);
  }

  if (isEnabled()) load();
})();
