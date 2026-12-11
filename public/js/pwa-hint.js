/* =========================================================
 * KIKI-MIMI — ホーム画面への追加のご案内（pwa-hint.js）
 * ---------------------------------------------------------
 * Copyright (c) 2026 LifeWareLab. All rights reserved.
 * 無断の再配布・商用利用・類似サービスへの流用を禁じます（LICENSE を参照）。
 * ---------------------------------------------------------
 * 入店前画面のフッターに出す 1 行（「ホーム画面に追加」）の
 * **出すかどうかの判定と、来店回数の数え方**だけを持つ小さな部品。
 * DOM の出し入れは app.js（11. PWA）が行う。
 *
 * 出す条件（すべて満たすとき）:
 *   - 2 回目以降の来店（`visits >= MIN_VISITS`）。初回は「席に着く」に集中してもらう
 *   - すでにホーム画面から起動していない（`display-mode: standalone` / `minimal-ui`、
 *     iOS の `navigator.standalone`）。インストール済みの人に案内は出さない
 *   - 一度閉じていない（`dismissed`）
 *   - デバッグモード（`?debug=1`）でない（収録の画面に余計な行を出さない）
 *
 * 来店回数は **1 タブ＝1 回**（同じタブの再読み込みでは増やさない）。
 * 端末内の記録は `kikimimi.pwa.v1`（`{ visits, dismissed }`）だけで、音量などの
 * 設定（`kikimimi.prefs.v1`）とは分ける（設定を消しても案内の状態は残る）。
 * 読めない値・壊れた JSON は既定へ倒す（プライベートブラウズでも画面は壊れない）。
 * ========================================================= */
(function (global) {
  'use strict';

  /** 端末内の記録（来店回数・閉じたか）。音量の設定とは別のキー */
  const STORAGE_KEY = 'kikimimi.pwa.v1';

  /** 「このタブではもう数えた」印（同じタブの再読み込みで回数を増やさない） */
  const SESSION_KEY = 'kikimimi.pwa.session';

  /** 案内を出す来店回数（初回は出さない） */
  const MIN_VISITS = 2;

  /** 来店回数の上限（壊れた値で無限に増やさない） */
  const MAX_VISITS = 999;

  /** 0〜MAX_VISITS の整数へ丸める（読めない値は 0） */
  function clampVisits(value) {
    const count = Number(value);
    if (!Number.isFinite(count)) return 0;
    return Math.min(MAX_VISITS, Math.max(0, Math.round(count)));
  }

  /** 記録を読む（無い・壊れている・読めない環境は既定） */
  function read(storage) {
    const empty = { visits: 0, dismissed: false };
    if (!storage) return empty;
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return empty;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return empty;
      return {
        visits: clampVisits(saved.visits),
        // `true` のときだけ「閉じた」とみなす（"yes" や 1 で勝手に消さない）
        dismissed: saved.dismissed === true,
      };
    } catch (error) {
      return empty;
    }
  }

  /** 記録を書く（書けなくても画面は動かす） */
  function write(storage, next) {
    if (!storage) return false;
    try {
      storage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          visits: clampVisits(next && next.visits),
          dismissed: !!(next && next.dismissed === true),
        })
      );
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * 来店回数を 1 回数える（同じタブでは 1 回だけ）。
   * `session` が使えない環境でも、その回の来店としては数える。
   *
   * @param {Storage|null} storage 端末内の記録（localStorage）
   * @param {Storage|null} session タブ内の印（sessionStorage）
   * @returns {{visits:number, dismissed:boolean, counted:boolean}}
   */
  function countVisit(storage, session) {
    const saved = read(storage);
    let alreadyCounted = false;
    try {
      alreadyCounted = !!(session && session.getItem(SESSION_KEY) === '1');
    } catch (error) {
      alreadyCounted = false;
    }
    if (alreadyCounted) return { visits: saved.visits, dismissed: saved.dismissed, counted: false };

    saved.visits = clampVisits(saved.visits + 1);
    const counted = write(storage, saved);
    try {
      if (session) session.setItem(SESSION_KEY, '1');
    } catch (error) {
      /* 印を付けられないと再読み込みのたびに数えるが、案内が早く出るだけ */
    }
    return { visits: saved.visits, dismissed: saved.dismissed, counted: counted };
  }

  /**
   * ホーム画面から起動されたか（＝インストール済み）。
   * Android/PC は `display-mode`、iOS は `navigator.standalone` を見る。
   */
  function isStandalone(win) {
    if (!win) return false;
    try {
      if (win.navigator && win.navigator.standalone === true) return true;
      if (typeof win.matchMedia !== 'function') return false;
      return (
        win.matchMedia('(display-mode: standalone)').matches === true ||
        win.matchMedia('(display-mode: minimal-ui)').matches === true
      );
    } catch (error) {
      return false;
    }
  }

  /**
   * 案内を出すか。条件は上のコメントの 4 つ（すべて満たすときだけ true）。
   *
   * @param {{visits:number, dismissed:boolean, standalone:boolean, debug:boolean}} options
   */
  function decide(options) {
    const current = options || {};
    if (current.debug) return false;
    if (current.standalone) return false;
    if (current.dismissed) return false;
    return clampVisits(current.visits) >= MIN_VISITS;
  }

  /**
   * iOS（Safari）か。iOS には `beforeinstallprompt` が無いため、
   * 押したときは「共有 → ホーム画面に追加」の手順を出す。
   * iPadOS 13+ は Macintosh を名乗るので、タッチ点数で見分ける。
   */
  function isIos(nav) {
    if (!nav) return false;
    const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    return /Macintosh/.test(ua) && Number(nav.maxTouchPoints) > 1;
  }

  /** 押したときの案内文（`beforeinstallprompt` が使えない環境むけ） */
  function helpText(options) {
    if (options && options.ios) {
      return '共有ボタン →「ホーム画面に追加」で、アプリのように開けます';
    }
    return 'ブラウザのメニューの「ホーム画面に追加」から、アプリのように開けます';
  }

  global.cafePwaHint = {
    STORAGE_KEY: STORAGE_KEY,
    SESSION_KEY: SESSION_KEY,
    MIN_VISITS: MIN_VISITS,
    MAX_VISITS: MAX_VISITS,
    read: read,
    write: write,
    countVisit: countVisit,
    isStandalone: isStandalone,
    decide: decide,
    isIos: isIos,
    helpText: helpText,
  };
})(typeof window !== 'undefined' ? window : globalThis);
