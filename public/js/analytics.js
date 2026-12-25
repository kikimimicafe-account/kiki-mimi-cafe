/* =========================================================
 * KIKI-MIMI — アクセス解析（Google タグ / GA4）
 * ---------------------------------------------------------
 * 読み込み先を決めるのは **このファイルの定数だけ**（HTML 側は 1 行読み込むだけ）。
 *
 *   TAG_ID            … 使う ID（どちらか一方だけ書く）
 *                         'GT-XXXXXXXX'  … Google タグ
 *                         'GTM-XXXXXXX'  … Google タグマネージャのコンテナ
 *   GA_MEASUREMENT_ID … GA4 の測定ID（G-XXXXXXXXXX）。上の 2 つを使わないときだけ使う
 *
 * - **Google タグ（GT-…）は `gtag('event', 名前, パラメータ)` で送る。**
 *   2026-12-25 に GTM コンテナ（GTM-WCH4XPDW）から Google タグ（GT-57Z6CD58）へ差し替えた。
 *   理由: GTM コンテナ側にカスタム イベントのトリガーと GA4 イベントタグを作らないと
 *   `cafe_*` が 1 件も届かなかった（Live 版に受け口が無かった）。
 *   Google タグは宛先（GA4 の測定 ID）へ直接届くので、タグ側の受け口の設定が要らない。
 *   実測: GT-57Z6CD58 は `dataLayer.push({ event: … })` には反応せず、
 *   `gtag('event', …)` だけが collect（`en=cafe_…`）に出る。
 * - **GTM コンテナ（GTM-…）に戻すと自動で切り替わる**: dataLayer に `{ event: … }` を積む方式
 *   （GTM の「カスタム イベント」トリガーが拾う形）になる。
 * - プレースホルダのまま／空なら、その経路は読み込まない（no-op）。
 * - ローカル開発（localhost / 127.0.0.1）では計測しない。
 * - クローズドテスト（*.pages.dev）も計測したい場合は
 *   GA_ALLOWED_HOSTS を空のままにする。除外したい場合は本番ホストだけを
 *   列挙する（例: ['kikimimi.lifewarelab.com']）。
 *
 * 注意: Google タグ GT-57Z6CD58 の宛先には GA4 が 3 つ入っている
 *   （G-PXDTPLG932 と、もう 2 つ）。宛先は Google タグの管理画面で絞る。
 *   会話本文・sceneNote・話者名は送らない。
 * ========================================================= */
(function () {
  'use strict';

  // ▼ 使う ID（'GT-…' = Google タグ / 'GTM-…' = タグマネージャのコンテナ）
  //   プレースホルダのままなら計測タグは読み込まない。
  const TAG_ID = 'GT-57Z6CD58';
  const TAG_PLACEHOLDER = 'GT-XXXXXXXX';

  // ▼ GA4 の測定IDを直貼りする場合だけ入れる（例: 'G-ABC123XYZ9'）
  //   Google タグ / GTM で GA4 を配信するならプレースホルダのままでよい。
  const GA_MEASUREMENT_ID = 'G-XXXXXXXXXX';
  const GA_PLACEHOLDER = 'G-XXXXXXXXXX';

  // 計測するホストの許可リスト（空配列 = localhost 以外すべて）
  const GA_ALLOWED_HOSTS = [];

  const TAG_PATTERN = /^(GT|GTM)-[A-Z0-9]{4,}$/;
  const GTM_ID_PATTERN = /^GTM-/;
  const MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,}$/;
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

  function hostAllowed() {
    const host = window.location.hostname;
    if (LOCAL_HOSTS.indexOf(host) !== -1) return false;
    if (GA_ALLOWED_HOSTS.length > 0 && GA_ALLOWED_HOSTS.indexOf(host) === -1) return false;
    return true;
  }

  function tagEnabled() {
    if (!TAG_ID || TAG_ID === TAG_PLACEHOLDER || TAG_ID === 'GTM-XXXXXXX') return false;
    if (!TAG_PATTERN.test(TAG_ID)) {
      console.warn('[kiki-mimi] Google タグ / GTM の ID の形式が想定と違います:', TAG_ID);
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

  function loadTag(id) {
    initDataLayer();
    if (GTM_ID_PATTERN.test(id)) {
      // GTM コンテナの定型（gtm.start を積んでからコンテナを読む）
      window.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
    }
    // Google タグ（GT-…）は gtag('js', new Date()) だけでよい（initDataLayer で積んである）
    inject('https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(id));
  }

  function loadGtag(id) {
    initDataLayer();
    window.gtag('config', id);
    inject('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id));
  }

  /**
   * GA4 へ送るカスタムイベントを送る。
   *
   * - Google タグ（GT-…）/ GA4 直貼り … `gtag('event', 名前, パラメータ)`
   *   （Google タグの宛先 = GA4 の測定 ID へ直接届く。コンテナ側の受け口は不要）
   * - GTM コンテナ（GTM-…）… dataLayer に `{ event: 名前, … }` を積む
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
    if (!tagEnabled() && !gaEnabled()) return false;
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
      if (tagEnabled() && GTM_ID_PATTERN.test(TAG_ID)) {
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

  // Google タグ / GTM コンテナがあればそれだけ（二重計測を防ぐ）。無ければ GA4 の直貼り。
  if (tagEnabled()) loadTag(TAG_ID);
  else if (gaEnabled()) loadGtag(GA_MEASUREMENT_ID);

  // app.js などの画面側から使う計測 API（計測できなくても再生を止めない）
  window.cafeAnalytics = {
    track: track,
    enabled: function enabled() {
      return tagEnabled() || gaEnabled();
    },
  };
})();
