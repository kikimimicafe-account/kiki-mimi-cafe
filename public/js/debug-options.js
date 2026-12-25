/* =========================================================
 * KIKI-MIMI — デバッグモードの URL パラメータ（debug-options.js）
 * ---------------------------------------------------------
 * Copyright (c) 2026 LifeWareLab. All rights reserved.
 * 無断の再配布・商用利用・類似サービスへの流用を禁じます（LICENSE を参照）。
 * ---------------------------------------------------------
 * 運用コンソール（`tools/admin`）の「デバッグ」タブから
 *
 *   /?debug=1&seek=120&voice=80&voiceOn=1&ambience=30&ambienceOn=1
 *     &subtitles=1&space=1&mute=0&log=1
 *     &members=2&dur=15&exit=1&footer=0&clock=1&track=dbg_1a2b3c4d5e6f
 *
 * の形で開かれたときに、その条件を読むだけの小さな部品。app.js は
 * 「デバッグ中は端末の設定（localStorage）を読まない・書かない」ために
 * この結果を見る（お客さんの音量設定を汚さずに確かめられる）。
 *
 *   - `debug` が無い／`0` のときは null を返す（＝いつもの画面）
 *   - 読めない値は既定へ倒す（URL を手で削っても画面は壊れない）
 *   - 値の範囲はここで丸める（seek 0〜10800 秒（3 時間）/ 音量 0〜100 / dur 0〜180 分）
 *
 * 収録（録画）向けの設定:
 *   - `space=1`  … 入店を自動では押さない。**スペースキーを押したとき**に席へ着く
 *                  （旧 `autoseat=1` も同じ意味で受け付ける）
 *   - `members`  … 隣のテーブルに出す人数。`all`（既定）/ `1`〜`4` / `random`
 *                  （ランダムは 2〜4 人。声は台本のまま、席の顔ぶれだけを絞る）
 *   - `dur`      … 目標時間（分）。着席からこの時間で「シナリオ終わり」（`0` は無制限）
 *   - `exit`     … 目標時間に達したら退店する（入店前の画面へ戻る）
 *   - `footer=0` … 再生画面のフッターを簡易表示（LifeWareLab のロゴだけ）にする。
 *                  2026-12 にご案内リンクを既定で非表示にしたので、今は指定しても
 *                  見た目は変わらない（収録用の指定として受け付け続ける）
 *   - `clock=0`  … ヘッダーの時計（`#live-clock` と JST の表記）を隠す。
 *                  収録で現在時刻を映したくないとき用（既定は `1`＝表示）
 *   - `track`    … デバッグの台本（`dbg_…`）。本番の枠ではなく、コンソールで
 *                  作った台本とボイスオーバーを読む（本番とは別系統。取得先は
 *                  `/api/current` ではなく `/api/debug-track?id=…`）
 * ========================================================= */
(function (global) {
  'use strict';

  /** 既定値（`tools/admin/admin.js` の DEBUG_DEFAULTS と揃える） */
  const DEFAULTS = {
    seekSec: 0,
    voice: 80,
    voiceOn: true,
    ambience: 30,
    ambienceOn: true,
    subtitles: true,
    // 入店は「スペースキー」で（録画の合図を自分で出す。"席に着く" ボタンも使える）
    space: true,
    mute: false,
    log: true,
    members: 'all',
    targetSec: 0,
    exitAtEnd: false,
    footer: true,
    // ヘッダーの時計（#live-clock と JST の表記）。false で隠す
    clock: true,
    // デバッグの台本（別系統）。'' なら本番の枠（/api/current）を読む
    track: '',
  };

  /** 隣のテーブルに出せる人数の上限（index.html の 2 行 2 列に合わせる） */
  const MAX_MEMBERS = 4;

  /** `min〜max` の整数に丸める（空・読めない値は fallback） */
  function numberParam(params, name, fallback, min, max) {
    const raw = params.get(name);
    if (raw === null || String(raw).trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.round(value)));
  }

  /** `1/0` `true/false` `on/off` `yes/no` を真偽へ（読めなければ fallback） */
  function flagParam(params, name, fallback) {
    const raw = params.get(name);
    if (raw === null || String(raw).trim() === '') return fallback;
    const value = String(raw).trim().toLowerCase();
    if (value === '1' || value === 'true' || value === 'on' || value === 'yes') return true;
    if (value === '0' || value === 'false' || value === 'off' || value === 'no') return false;
    return fallback;
  }

  /**
   * `members` を `'all' | 'random' | 1〜4` にそろえる。
   * 読めない値（`9` や `abc`）は「全員」へ倒す（人数を勝手に減らさない）。
   */
  function membersParam(params) {
    const raw = params.get('members');
    if (raw === null || String(raw).trim() === '') return DEFAULTS.members;
    const value = String(raw).trim().toLowerCase();
    if (value === 'all' || value === 'everyone') return 'all';
    if (value === 'random' || value === 'rand' || value === 'shuffle') return 'random';
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > MAX_MEMBERS) return DEFAULTS.members;
    return count;
  }

  /**
   * 目標時間（`dur` 分）を秒へ。小数（`0.5` = 30 秒）も受ける。
   * `0` は「無制限」。範囲外は 1〜10800 秒（3 時間）へ丸める。
   */
  function targetSecParam(params) {
    const raw = params.get('dur');
    if (raw === null || String(raw).trim() === '') return DEFAULTS.targetSec;
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULTS.targetSec;
    return Math.min(10800, Math.max(1, Math.round(minutes * 60)));
  }

  /**
   * 席に着かせるメンバーを決める（`members` の指定を反映）。
   *
   * 音声は台本のまま（話者の声は変えられない）なので、ここで絞れるのは
   * **隣のテーブルに出す顔ぶれ**だけ。`random` は 2〜4 人をランダムに、
   * 数値は先頭から N 人を残す（並びは台本＝`/api/current` の `cast` 順）。
   *
   * @param {Array} cast `[{id, name}]`
   * @param {'all'|'random'|number} members
   * @param {() => number} random テストから差し替えられる乱数（既定 Math.random）
   * @returns {Array} 絞った cast（`all`・人数が足りないときはそのまま）
   */
  function pickCast(cast, members, random) {
    const everyone = (Array.isArray(cast) ? cast : []).filter((member) => member && member.id);
    const isRandom = members === 'random';
    const count = isRandom ? 0 : Number(members);
    if (members === undefined || members === null || members === 'all') return everyone;
    if (!isRandom && (!Number.isFinite(count) || count < 1)) return everyone;
    if (everyone.length <= 1) return everyone;

    const rng = typeof random === 'function' ? random : Math.random;
    const ceiling = Math.min(MAX_MEMBERS, everyone.length);
    const take = isRandom
      ? Math.min(everyone.length, 2 + Math.floor(rng() * Math.max(1, ceiling - 1)))
      : Math.min(everyone.length, Math.round(count));
    if (take >= everyone.length) return everyone;
    if (!isRandom) return everyone.slice(0, take);

    // ランダム: 顔ぶれを入れ替えてから先頭 `take` 人（Fisher-Yates）
    const pool = everyone.slice();
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const swap = pool[i];
      pool[i] = pool[j];
      pool[j] = swap;
    }
    return pool.slice(0, take);
  }

  /**
   * デバッグの台本 id（`dbg_` + 英小文字・数字）。
   *
   * 本番の枠（`YYYY-MM-DDTHH:00`）とは別の、収録用に作った台本を指す。
   * 形が違う値は無視する（手で書き換えても本番へは落ちない＝null は本番の枠）。
   */
  function trackParam(params) {
    const raw = params.get('track');
    if (raw === null) return DEFAULTS.track;
    const value = String(raw).trim().toLowerCase();
    return /^dbg_[a-z0-9]{8,32}$/.test(value) ? value : DEFAULTS.track;
  }

  /**
   * `location.search` を条件に変える。
   * @param {string} search 例 `?debug=1&seek=120`
   * @returns {{seekSec:number,voice:number,voiceOn:boolean,ambience:number,
   *   ambienceOn:boolean,subtitles:boolean,space:boolean,mute:boolean,log:boolean,
   *   members:'all'|'random'|number,targetSec:number,exitAtEnd:boolean,footer:boolean,
 *   clock:boolean,track:string}|null}
   *   デバッグモードでなければ null
   */
  function parse(search) {
    let params;
    try {
      params = new URLSearchParams(String(search == null ? '' : search));
    } catch (error) {
      return null; // URLSearchParams が無い／壊れた文字列でも画面は動かす
    }
    if (!flagParam(params, 'debug', false)) return null;
    return {
      seekSec: numberParam(params, 'seek', DEFAULTS.seekSec, 0, 10800),
      voice: numberParam(params, 'voice', DEFAULTS.voice, 0, 100),
      voiceOn: flagParam(params, 'voiceOn', DEFAULTS.voiceOn),
      ambience: numberParam(params, 'ambience', DEFAULTS.ambience, 0, 100),
      ambienceOn: flagParam(params, 'ambienceOn', DEFAULTS.ambienceOn),
      subtitles: flagParam(params, 'subtitles', DEFAULTS.subtitles),
      // 入店は自動で押さない（録画の合図＝スペースキーで着席する）。旧 autoseat も受ける
      space: flagParam(params, 'space', flagParam(params, 'autoseat', DEFAULTS.space)),
      mute: flagParam(params, 'mute', DEFAULTS.mute),
      log: flagParam(params, 'log', DEFAULTS.log),
      members: membersParam(params),
      targetSec: targetSecParam(params),
      exitAtEnd: flagParam(params, 'exit', DEFAULTS.exitAtEnd),
      footer: flagParam(params, 'footer', DEFAULTS.footer),
      clock: flagParam(params, 'clock', DEFAULTS.clock),
      track: trackParam(params),
    };
  }

  global.cafeDebugOptions = {
    DEFAULTS: DEFAULTS,
    MAX_MEMBERS: MAX_MEMBERS,
    parse: parse,
    pickCast: pickCast,
  };
})(typeof window !== 'undefined' ? window : globalThis);
