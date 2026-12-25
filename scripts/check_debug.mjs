#!/usr/bin/env node
/* =========================================================
 * デバッグモード（起動画面を決めた条件で別ウィンドウに開く）のセルフテスト
 * ---------------------------------------------------------
 * 運用コンソールの「デバッグ」タブで条件を決め、「起動」でプレイヤーを
 * 別ウィンドウに開く。条件は URL（`?debug=1&seek=…`）で渡し、プレイヤー
 * （public/js/app.js）がその URL のときだけ読む。
 *
 * ここでは次を固定する。
 *   - URL の読み取り（public/js/debug-options.js）
 *       * `debug` が無い／0 なら null（＝いつもの画面）
 *       * 読めない値・範囲外は既定へ倒す（画面を壊さない）
 *   - URL の組み立て（tools/admin/admin.js の buildDebugUrl）
 *       * 起動先は http/https だけ（`javascript:` を弾く）
 *       * 組み立てた URL をそのまま読み直すと元の条件に戻る（キーの食い違い防止）
 *       * 既定値がプレイヤー側と揃っている
 *   - プレイヤーはデバッグ中に端末の設定（音量・トグル）を読み書きしない
 *   - `track=dbg_…` は「デバッグの台本（本番と別系統）」を読み、本番へ落とさない
 *   - 画面・配信・CI・README に組み込まれている
 *
 *   npm run check:debug
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

// どちらも window に生える（ブラウザと同じ形で読み込む）
globalThis.window = globalThis;
await import('../public/js/debug-options.js');
await import('../tools/admin/admin.js');
const P = globalThis.cafeDebugOptions; // プレイヤー側（読む）
const A = globalThis.cafeAdmin; // コンソール側（組み立てる）

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}
const eq = (label, actual, expected) =>
  check(label, actual === expected, `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
const same = (label, actual, expected) =>
  check(label, JSON.stringify(actual) === JSON.stringify(expected), `actual=${JSON.stringify(actual)}`);

/* --- 1. URL の読み取り（プレイヤー側） --- */
eq('debug が無ければ null（いつもの画面）', P.parse(''), null);
eq('debug=0 は null', P.parse('?debug=0'), null);
eq('debug=false は null', P.parse('?debug=false'), null);
eq('debug 以外のパラメータだけなら null', P.parse('?seek=120&voice=10'), null);
eq('null・undefined でも落ちない', `${P.parse(null)}|${P.parse(undefined)}`, 'null|null');
check(
  '壊れた文字列でも落ちない',
  (() => {
    try {
      P.parse('?debug=1&seek=%%&voice=%%%');
      return true;
    } catch (error) {
      return false;
    }
  })()
);

const base = P.parse('?debug=1');
same('debug=1 は既定値で有効', base, P.DEFAULTS);
eq('debug=on も有効', P.parse('?debug=on').seekSec, 0);
eq('debug=yes も有効', P.parse('?debug=yes').voice, P.DEFAULTS.voice);

eq('seek はそのまま（秒）', P.parse('?debug=1&seek=120').seekSec, 120);
eq('seek の端数は四捨五入', P.parse('?debug=1&seek=12.6').seekSec, 13);
eq('seek の負値は 0', P.parse('?debug=1&seek=-5').seekSec, 0);
eq('seek の上限は 10800（3 時間）', P.parse('?debug=1&seek=99999').seekSec, 10800);
eq('seek が読めなければ既定', P.parse('?debug=1&seek=abc').seekSec, P.DEFAULTS.seekSec);
eq('seek が空なら既定', P.parse('?debug=1&seek=').seekSec, P.DEFAULTS.seekSec);

eq('voice は 0 を受け付ける', P.parse('?debug=1&voice=0').voice, 0);
eq('voice の上限は 100', P.parse('?debug=1&voice=150').voice, 100);
eq('voice が読めなければ既定', P.parse('?debug=1&voice=loud').voice, P.DEFAULTS.voice);
eq('ambience も同じ扱い', P.parse('?debug=1&ambience=45').ambience, 45);
eq('ambience の上限も 100', P.parse('?debug=1&ambience=460').ambience, 100);

eq('voiceOn=0 で会話を消す', P.parse('?debug=1&voiceOn=0').voiceOn, false);
eq('voiceOn=off も同じ', P.parse('?debug=1&voiceOn=off').voiceOn, false);
eq('voiceOn の既定は true', P.parse('?debug=1&voiceOn=??').voiceOn, true);
eq('ambienceOn=0 で環境音を消す', P.parse('?debug=1&ambienceOn=0').ambienceOn, false);
eq('subtitles=0 で字幕を消す', P.parse('?debug=1&subtitles=0').subtitles, false);
eq('subtitles の既定は true', P.parse('?debug=1').subtitles, true);
eq('入店はスペースキーが既定（録画の合図）', P.parse('?debug=1').space, true);
eq('space=0 ならスペースキー待ちにしない', P.parse('?debug=1&space=0').space, false);
eq('旧 autoseat=1 もスペースキー扱い', P.parse('?debug=1&autoseat=1').space, true);
eq('旧 autoseat=0 も同じ', P.parse('?debug=1&autoseat=0').space, false);
eq('members の既定は全員', P.parse('?debug=1').members, 'all');
eq('members=2 で 2 人', P.parse('?debug=1&members=2').members, 2);
eq('members=random はそのまま', P.parse('?debug=1&members=random').members, 'random');
eq('members の範囲外は全員', P.parse('?debug=1&members=9').members, 'all');
eq('members が読めなければ全員', P.parse('?debug=1&members=many').members, 'all');
eq('dur は分で受けて秒にする', P.parse('?debug=1&dur=15').targetSec, 900);
eq('dur は小数も受ける', P.parse('?debug=1&dur=0.5').targetSec, 30);
eq('dur の既定は無制限（0）', P.parse('?debug=1').targetSec, 0);
eq('dur の上限は 180 分', P.parse('?debug=1&dur=999').targetSec, 10800);
eq('dur が読めなければ無制限', P.parse('?debug=1&dur=soon').targetSec, 0);
eq('exit=1 で退店する', P.parse('?debug=1&exit=1').exitAtEnd, true);
eq('退店の既定は false', P.parse('?debug=1').exitAtEnd, false);
eq('footer=0 で簡易表示', P.parse('?debug=1&footer=0').footer, false);
eq('フッターの既定は標準', P.parse('?debug=1').footer, true);
eq('clock=0 でヘッダーの時計を隠す', P.parse('?debug=1&clock=0').clock, false);
eq('時計の既定は表示', P.parse('?debug=1').clock, true);
eq('mute=1 で消音のまま', P.parse('?debug=1&mute=1').mute, true);
eq('log=0 でログを消す', P.parse('?debug=1&log=0').log, false);
eq('log の既定は true', P.parse('?debug=1').log, true);

/* --- 1.5 メンバーの絞り込み（人数・ランダム） --- */
const cast4 = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
eq('全員はそのまま', P.pickCast(cast4, 'all').length, 4);
eq('数値は先頭から N 人', P.pickCast(cast4, 2).map((member) => member.id).join(''), 'ab');
eq('人数が足りていればそのまま', P.pickCast(cast4, 4).length, 4);
eq('1 人しかいなければその人', P.pickCast([{ id: 'a' }], 2).length, 1);
eq(
  'ランダムは 2〜4 人',
  [0, 0.5, 0.99].map((r) => P.pickCast(cast4, 'random', () => r).length).join(','),
  '2,3,4'
);
check(
  'ランダムでも元の顔ぶれだけ（知らない人は増えない）',
  P.pickCast(cast4, 'random', () => 0.7).every((member) => cast4.some((row) => row.id === member.id))
);
eq('id の無い要素は落とす', P.pickCast([{ id: 'a' }, {}, null, { id: 'b' }], 'all').length, 2);

/* --- 2. 起動先の URL（コンソール側） --- */
eq('末尾スラッシュを落とす', A.normalizeDebugOrigin('https://example.com/'), 'https://example.com');
eq('クエリ・ハッシュを落とす', A.normalizeDebugOrigin('http://127.0.0.1:8788/?a=1#b'), 'http://127.0.0.1:8788');
eq('パスは残す', A.normalizeDebugOrigin('https://example.com/cafe/'), 'https://example.com/cafe');
eq('前後の空白は無視', A.normalizeDebugOrigin('  https://example.com  '), 'https://example.com');
eq('javascript: は起動先にしない', A.normalizeDebugOrigin('javascript:alert(1)'), '');
eq('data: も起動先にしない', A.normalizeDebugOrigin('data:text/html,<p>x</p>'), '');
eq('スキームが無ければ空', A.normalizeDebugOrigin('example.com'), '');
eq('空・null は空', `${A.normalizeDebugOrigin('')}|${A.normalizeDebugOrigin(null)}`, '|');

/* --- 3. 設定の丸め（コンソール側） --- */
const rounded = A.normalizeDebugSettings({
  origin: 'https://example.com',
  seekSec: 99999,
  voice: -40,
  voiceOn: 'off',
  ambience: '45',
  ambienceOn: 'on',
  subtitles: 0,
  space: 'yes',
  mute: 1,
  log: null,
  members: '9',
  targetSec: 99999,
  exitAtEnd: 'yes',
  footer: null,
  clock: null,
});
eq('開始位置は 0〜10800 に丸める', rounded.seekSec, 10800);
eq('会話の音量は 0 未満を 0 に', rounded.voice, 0);
eq('環境音の音量は文字列でも読む', rounded.ambience, 45);
eq('真偽は boolean だけ受け付ける（"off" は既定へ）', rounded.voiceOn, true);
eq('真偽は boolean だけ受け付ける（"on" も既定へ）', rounded.ambienceOn, true);
eq('数値の 0 は真偽にしない（字幕は既定のまま）', rounded.subtitles, true);
eq('数値の 1 も真偽にしない（スペースキーは既定のまま）', rounded.space, true);
eq('メンバーの読めない値は「全員」', rounded.members, 'all');
eq('目標時間は 0〜10800 秒（6 秒単位）', rounded.targetSec, 10800);
eq('退店も boolean だけ（"yes" は既定へ）', rounded.exitAtEnd, false);
eq('フッターも boolean だけ（null は既定へ）', rounded.footer, true);
eq('時計も boolean だけ（null は既定へ）', rounded.clock, true);
eq('消音も既定のまま', rounded.mute, false);
eq('ログも既定のまま', rounded.log, true);
same('空の入力は既定', A.normalizeDebugSettings(), { ...A.DEBUG_DEFAULTS });
eq(
  '目標時間は 6 秒単位に丸める（URL の「分」と往復で一致）',
  A.normalizeDebugSettings({ targetSec: 100 }).targetSec,
  102
);
eq('画面の「分」→ 秒', A.debugMinutesToSec(2.5), 150);
eq('秒 → 画面の「分」', A.debugSecToMinutes(900), '15');
eq('0 は無制限のまま', `${A.debugMinutesToSec(0)}|${A.debugSecToMinutes(0)}`, '0|0');

/* --- 4. URL の組み立てと読み直し（キーの食い違いを防ぐ） --- */
const settings = {
  origin: 'https://example.com',
  seekSec: 130,
  voice: 55,
  voiceOn: false,
  ambience: 0,
  ambienceOn: false,
  subtitles: false,
  space: true,
  mute: true,
  log: false,
  members: 'random',
  targetSec: 900,
  exitAtEnd: true,
  footer: false,
  clock: false,
};
const url = A.buildDebugUrl(settings.origin, settings);
check('URL は ?debug=1 で始まる', url.indexOf('https://example.com/?debug=1&') === 0, url);
same('組み立てた URL を読み直すと元の条件に戻る', P.parse(new URL(url).search), {
  seekSec: 130,
  voice: 55,
  voiceOn: false,
  ambience: 0,
  ambienceOn: false,
  subtitles: false,
  space: true,
  mute: true,
  log: false,
  members: 'random',
  targetSec: 900,
  exitAtEnd: true,
  footer: false,
  clock: false,
  track: '',
});
eq('起動先が空なら URL を作らない', A.buildDebugUrl('', settings), '');
eq('起動先が javascript: なら URL を作らない', A.buildDebugUrl('javascript:alert(1)', settings), '');
const defaultUrl = A.buildDebugUrl('https://example.com', A.DEBUG_DEFAULTS);
same('既定値の往復（コンソール ⇄ プレイヤー）', P.parse(new URL(defaultUrl).search), P.DEFAULTS);
const defaultsWithoutOrigin = { ...A.DEBUG_DEFAULTS };
delete defaultsWithoutOrigin.origin;
same('既定値がプレイヤー側と揃っている', defaultsWithoutOrigin, P.DEFAULTS);

/* --- 5. 画面・プレイヤーの結線 --- */
const html = read('public/index.html');
const app = read('public/js/app.js');
const debugOptions = read('public/js/debug-options.js');
const adminHtml = read('tools/admin/admin.html');
const adminJs = read('tools/admin/admin.js');
const local = read('scripts/admin_local.mjs');
const pkg = JSON.parse(read('package.json'));
const ci = read('.github/workflows/ci.yml');
const readme = read('README.md');

check(
  'debug-options.js を app.js より先に読む',
  html.indexOf('js/debug-options.js') > 0 && html.indexOf('js/debug-options.js') < html.indexOf('js/app.js')
);
check(
  'プレイヤーは URL の条件を debug-options.js から読む',
  /cafeDebugOptions/.test(app) && /api\.parse\(search\)/.test(app)
);
check(
  'デバッグ中は端末の設定を読まない（URL の条件を state へ入れる）',
  /if \(debug\) \{\s*\n\s*applyDebugOptions\(\);\s*\n\s*return;/.test(app) && /function applyDebugOptions\(\)/.test(app)
);
check('デバッグ中は端末に書き戻さない', /function savePrefs\(\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(debug\) return;/.test(app));
check(
  '開始位置は音声と字幕の両方に同じ値を使う',
  /function dialogueOffsetSec\(payload\)/.test(app) &&
    (app.match(/dialogueOffsetSec\(/g) || []).length >= 5 &&
    !/audio\.setDialogueSource\([^)]*startOffsetSec/.test(app)
);
check('字幕を消せる（音だけ確かめる）', /function hideSubtitles\(\)/.test(app) && /debug\.subtitles === false/.test(app));
check(
  '入店はスペースキー（自動では入らない）',
  /function onDebugSeatKey\(event\)/.test(app) &&
    /document\.addEventListener\('keydown', onDebugSeatKey\)/.test(app) &&
    !/debug\.autoseat/.test(app)
);
check(
  '案内（スペースキーで入店）は一定時間で消す',
  /const DEBUG_SEAT_HINT_MS = (\d+);/.test(app) &&
    /function showDebugSeatHint\(show\)/.test(app) &&
    /function stopDebugSeatHintTimer\(\)/.test(app) &&
    /debugSeatHintTimer = setTimeout\(/.test(app) &&
    /}, DEBUG_SEAT_HINT_MS\);/.test(app) &&
    /debugSeatHintHidden = true;/.test(app) &&
    /function resetDebugSeatHint\(\)/.test(app) &&
    /resetDebugSeatHint\(\);/.test(app)
);
check(
  'スペースキー入店も停止中・準備中は断る（takeSeat に任せる）',
  /void seatNow\(\); \/\/ 停止中・準備中は takeSeat がアラートで断る/.test(app) &&
    /NOTICE_STATUSES\.includes\(status\)/.test(app)
);
check(
  'メンバーは cast を絞って描く（ランダムは 1 回だけ選ぶ）',
  /function rosterCast\(cast\)/.test(app) &&
    /pickCast\(cast, debug\.members\)/.test(app) &&
    (app.match(/rosterCast\(/g) || []).length >= 4
);
check(
  '目標時間で退店できる（dur / exit）',
  /function startDebugEndTimer\(\)/.test(app) &&
    /debug\.targetSec \* 1000/.test(app) &&
    /debug\.exitAtEnd/.test(app) &&
    /stopDebugEndTimer\(\);/.test(app)
);
check(
  'フッターは簡易表示（LifeWareLab のロゴだけ）に切り替えられる',
  /id="seated-footer-nav"/.test(html) &&
    /seated-footer-nav/.test(app) &&
    /debug\.footer === false/.test(app)
);
check(
  'ヘッダーの時計は表示・非表示を切り替えられる（clock）',
  /id="live-clock"/.test(html) &&
    /function hideClock\(\)/.test(app) &&
    /getElementById\('live-clock'\)/.test(app) &&
    /debug\.clock === false/.test(app)
);
check(
  'デバッグのログは画面に出すだけ（送らない・保存しない）',
  /function debugLog\(label, detail\) \{\s*\n\s*if \(!debug \|\| !debug\.log\) return;/.test(app) &&
    /line\.textContent = `\$\{label\}: /.test(app)
);
check('デバッグの URL はプレイヤーからは開かない（コンソールが開く）', !/window\.open/.test(app));
check(
  'debug-options.js は端末に読み書きしない（URL を読むだけ）',
  !/(localStorage|sessionStorage)\s*\.\s*(get|set)Item/.test(debugOptions)
);

check('コンソールに「デバッグ」タブがある', /id="tab-debug"/.test(adminHtml) && /id="panel-debug"/.test(adminHtml));
check('デバッグのタブは 4 枚目（TABS に debug を足す）', /const TABS = \['live', 'ops', 'archive', 'debug'\]/.test(adminJs));
check(
  '条件の入力（開始位置・音量・トグル）が画面にある',
  [
    'debug-seek',
    'debug-voice',
    'debug-ambience',
    'debug-voice-on',
    'debug-ambience-on',
    'debug-subtitles',
    'debug-clock',
    'debug-space',
    'debug-exit',
    'debug-members',
    'debug-duration',
    'debug-footer',
    'debug-mute',
    'debug-log',
  ].every((id) => adminHtml.includes(`id="${id}"`))
);
check('起動ボタンと URL の表示がある', /id="debug-launch"/.test(adminHtml) && /id="debug-url"/.test(adminHtml));
check('起動先の既定は /local/status の playerOrigin', /playerOrigin: upstream/.test(local) && /playerOrigin/.test(adminJs));
check(
  'デバッグの設定も端末に残さない（sessionStorage だけ）',
  /sessionStorage\.setItem\(DEBUG_KEY/.test(adminJs)
);

check('package.json に check:debug がある', pkg.scripts['check:debug'] === 'node scripts/check_debug.mjs');
check('CI で check_debug を回す', /node scripts\/check_debug\.mjs/.test(ci));
check('README にデバッグモードの説明がある', /デバッグモード/.test(readme) && /\?debug=1/.test(readme));

/* --- 6. 起動スモーク（?debug=1 で app.js を実際に動かす） ---
 * ここだけは文字列一致ではなく、**アプリを起動して**確かめる。
 * DOM は「何でも受け取れる空の箱」を最小限だけ用意する（見た目は検証しない）。
 */
function makeEl(tag, initialClass) {
  const classes = new Set(String(initialClass || '').split(/\s+/).filter(Boolean));
  const store = {
    dataset: {},
    style: {},
    childNodes: [],
    textContent: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
  };
  return {
    store: store,
    tagName: String(tag || '').toUpperCase(),
    classList: {
      add(...names) {
        names.forEach((name) => classes.add(name));
      },
      remove(...names) {
        names.forEach((name) => classes.delete(name));
      },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    appendChild(child) {
      store.childNodes.push(child);
      return child;
    },
    replaceChildren() {},
    removeChild() {},
    remove() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    closest() {
      return null;
    },
    focus() {},
    getBoundingClientRect() {
      return { width: 100, height: 100, top: 0, left: 0 };
    },
    get offsetWidth() {
      return 100;
    },
    get style() {
      return store.style;
    },
    set style(value) {
      store.style = value;
    },
    get dataset() {
      return store.dataset;
    },
    get childNodes() {
      return store.childNodes;
    },
    get textContent() {
      return store.textContent;
    },
    set textContent(value) {
      store.textContent = value;
    },
    get innerHTML() {
      return store.innerHTML;
    },
    set innerHTML(value) {
      store.innerHTML = value;
    },
  };
}

/* HTML 側で hidden から始まる要素（classList の追加・削除を見るため） */
const PRESET_CLASS = {
  'state-seated': 'hidden',
  'pr-banner': 'hidden',
  'mute-banner': 'hidden',
  'volume-panel': 'hidden',
  'table-roster-section': 'hidden',
  'entrance-notice': 'hidden',
  'entrance-alert': 'hidden',
  // ホーム画面への追加のご案内（デバッグ中は出さない）
  'entrance-pwa-hint': 'hidden',
};

const nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, makeEl(id, PRESET_CLASS[id]));
  return nodes.get(id);
};
const body = makeEl('body');
const storageWrites = [];

/* document のイベントを実際に配れるようにする（スペースキーで入店するため） */
const listeners = new Map();
function emit(type, event) {
  for (const handler of (listeners.get(type) || []).slice()) {
    try {
      handler(event);
    } catch (error) {
      /* 1 本のハンドラが落ちても他は動かす */
    }
  }
}

globalThis.document = {
  getElementById: (id) => node(id),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => makeEl(tag),
  body: body,
  documentElement: makeEl('html'),
  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(handler);
  },
  removeEventListener(type, handler) {
    const list = listeners.get(type) || [];
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  },
  hidden: false,
  visibilityState: 'visible',
};
globalThis.location = {
  search: '?debug=1&seek=120&subtitles=0&log=1&voice=0&space=1&members=2&dur=2&exit=1&footer=0&clock=0',
};
globalThis.localStorage = {
  getItem() {
    return null;
  },
  setItem(key, value) {
    storageWrites.push([key, value]);
  },
};

/* window のイベントを配れるようにする（app.js の `beforeinstallprompt` /
 * `appinstalled` / `load` の購読が例外にならないようにするため）。
 * ブラウザでは `window.addEventListener` が必ずあるが、この箱には無い。 */
const windowEvents = [];
globalThis.window.addEventListener = (type, handler) => {
  if (typeof handler !== 'function') return;
  windowEvents.push(type);
};
globalThis.window.removeEventListener = () => {};

class FakeAudio {
  constructor(src) {
    this._src = src || '';
    this.paused = true;
    this.currentTime = 0;
    this.volume = 1;
    this.loop = false;
    this.preload = 'auto';
    this.readyState = 2;
  }
  get src() {
    return this._src;
  }
  set src(value) {
    this._src = value;
  }
  getAttribute(name) {
    return name === 'src' ? this._src : null;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  addEventListener() {}
  removeEventListener() {}
}

const realSetTimeout = globalThis.setTimeout;
const timers = [];
globalThis.Audio = FakeAudio;
globalThis.setTimeout = (fn, ms) => {
  timers.push({ fn, ms: Number(ms) || 0 });
  return timers.length;
};
globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.requestAnimationFrame = () => {};
globalThis.window.setTimeout = globalThis.setTimeout;
globalThis.window.clearTimeout = globalThis.clearTimeout;
globalThis.window.setInterval = globalThis.setInterval;
globalThis.window.clearInterval = globalThis.clearInterval;
globalThis.window.requestAnimationFrame = globalThis.requestAnimationFrame;
console.warn = () => {};

let fetched = 0;
globalThis.fetch = async () => {
  fetched += 1;
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      status: 'live',
      slot: '2026-12-08T10:00',
      serverNowMs: Date.now(),
      audioUrl: '/api/media/audio/2026-12-08T10:00.mp3',
      startOffsetSec: 300,
      sceneNote: '',
      cast: [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
        { id: 'c', name: 'C' },
        { id: 'd', name: 'D' },
      ],
      events: [{ type: 'dialogue', speakerId: 'a', speaker: 'A', text: 'こんばんは', delayMs: 1000 }],
      retryAfterSec: 60,
    }),
  };
};

let started = true;
try {
  await import('../public/js/audio-engine.js');
  await import('../public/js/app.js');
  await new Promise((resolve) => realSetTimeout(resolve, 50));
} catch (error) {
  started = false;
  check('デバッグの条件で起動できる（例外が出ない）', false, error && error.message);
}
if (started) {
  const engine = globalThis.window.cafeAudio;
  const logBox = (body.store.childNodes || []).find((el) => el && el.id === 'debug-log') || null;
  check('デバッグの条件で起動できる（例外が出ない）', true);
  check('字幕は消す（subtitles=0）', node('subtitle-stage').style.display === 'none');
  check(
    '開始位置は音声と字幕の基準の両方へ足す（300 + 120 秒）',
    engine && engine._dialogueOffset === 420 && engine.dialogue.currentTime === 420,
    engine ? `offset=${engine._dialogueOffset} currentTime=${engine.dialogue.currentTime}` : 'no engine'
  );
  check('ログの行が出る（log=1）', Boolean(logBox && logBox.childNodes.length > 0));
  check('端末の設定には書き込まない', storageWrites.length === 0, JSON.stringify(storageWrites));
  // ホーム画面への追加のご案内: デバッグ中は出さない（収録の画面を汚さない）
  check(
    'デバッグ中はホーム画面への追加の案内を出さない',
    node('entrance-pwa-hint').classList.contains('hidden')
  );
  check(
    'ホーム画面への追加の案内は window のイベントで受ける',
    windowEvents.includes('beforeinstallprompt') && windowEvents.includes('appinstalled'),
    JSON.stringify(windowEvents)
  );
  check('/api/current を取りに行く', fetched >= 1);

  const logText = () =>
    logBox ? (logBox.childNodes || []).map((line) => line.textContent).join('\n') : '';
  const hintEl = (body.store.childNodes || []).find((el) => el && el.id === 'debug-seat-hint') || null;

  // メンバー（`members=2`）: 4 人の cast から 2 人だけを描く
  const rosterHtml = String(node('table-roster').innerHTML || '');
  eq(
    'メンバーは指定した人数だけ描く（4 人 → 2 人）',
    (rosterHtml.match(/data-member-id=/g) || []).length,
    2
  );
  check('絞ったことをログに出す', /メンバー: 2 →/.test(logText()), logText().slice(0, 160));

  // フッター（`footer=0`）: ご案内リンクだけ消す（ロゴは残す）
  eq('簡易フッターは案内リンクを消す', node('seated-footer-nav').style.display, 'none');

  // 時計（`clock=0`）: ヘッダーの時計を隠す（既定は表示のまま）
  eq('clock=0 でヘッダーの時計を隠す（インラインで消す）', node('live-clock').style.display, 'none');

  // 入店はスペースキー（押すまでは入店前の画面のまま）
  check('押すまでは入店しない（入店前の画面のまま）', !node('state-entrance').classList.contains('hidden'));
  check('入店前はスペースキーの案内を出す', Boolean(hintEl) && hintEl.style.display === 'block');
  // 案内は出しっぱなしにしない（一定時間で消す。消えてもスペースキーは効く）
  const hintTimer = timers.find((timer) => timer.ms === 10000) || null;
  check('案内は 10 秒で消すタイマーを張る', Boolean(hintTimer));
  if (hintTimer) {
    try {
      hintTimer.fn();
    } catch (error) {
      check('案内を消すタイマーが落ちない', false, error && error.message);
    }
    check('一定時間で案内は消える', Boolean(hintEl) && hintEl.style.display === 'none');
    check('消えたことをログに出す', /案内は 10 秒で消しました/.test(logText()), logText().slice(-160));
  }
  emit('keydown', { key: ' ', code: 'Space', target: null, preventDefault() {} });
  check(
    'スペースキーで入店する（入店前 → 着席中）',
    node('state-entrance').classList.contains('hidden') &&
      !node('state-seated').classList.contains('hidden')
  );
  check('入店したことをログに出す', /スペースキーで「席に着く」/.test(logText()));
  check('着席したら案内は消す', Boolean(hintEl) && hintEl.style.display === 'none');

  // 目標時間（`dur=2` = 120 秒）: 到達したら退店する（`exit=1`）
  const endTimer = timers.find((timer) => timer.ms === 120000) || null;
  check('目標時間ぶんのタイマーを張る（2 分 = 120000ms）', Boolean(endTimer));
  if (endTimer) {
    const beforeLeave = timers.length;
    try {
      endTimer.fn();
    } catch (error) {
      check('目標時間のタイマーが落ちない', false, error && error.message);
    }
    check(
      '目標時間で退店する（着席中 → 入店前）',
      !node('state-entrance').classList.contains('hidden') &&
        node('state-seated').classList.contains('hidden')
    );
    check('退店したことをログに出す', /目標時間: 到達 → 退店します/.test(logText()), logText().slice(-160));
    // 入店前の画面へ戻ったら、案内をもう一度出す（また一定時間で消える）
    check('退店したら案内を出し直す', Boolean(hintEl) && hintEl.style.display === 'block');
    const againHintTimer = timers.slice(beforeLeave).find((timer) => timer.ms === 10000) || null;
    check('退店後も案内は 10 秒で消すタイマーを張り直す', Boolean(againHintTimer));
    if (againHintTimer) {
      againHintTimer.fn();
      check('出し直した案内も一定時間で消える', Boolean(hintEl) && hintEl.style.display === 'none');
    }
  }
}

/* --- 6. デバッグの台本（本番と別系統） --- */

eq('track の既定は本番の枠（空）', P.parse('?debug=1').track, '');
eq('track=dbg_… を読む', P.parse('?debug=1&track=dbg_1a2b3c4d5e6f').track, 'dbg_1a2b3c4d5e6f');
eq('track は小文字へそろえる', P.parse('?debug=1&track=DBG_1A2B3C4D5E6F').track, 'dbg_1a2b3c4d5e6f');
eq('形の違う track は無視する', P.parse('?debug=1&track=../../etc/passwd').track, '');
eq('track が空なら本番の枠', P.parse('?debug=1&track=').track, '');
eq('track が長すぎれば無視する', P.parse(`?debug=1&track=dbg_${'a'.repeat(64)}`).track, '');
eq(
  'コンソール側も同じ形だけを受ける',
  `${A.normalizeDebugTrack('DBG_')}|${A.normalizeDebugTrack('dbg_abcdefgh1234')}`,
  '|dbg_abcdefgh1234'
);

const trackUrl = A.buildDebugUrl('https://example.com', {
  ...settings,
  track: 'dbg_1a2b3c4d5e6f',
});
check('URL に track を載せる', trackUrl.indexOf('track=dbg_1a2b3c4d5e6f') > 0, trackUrl);
eq(
  'track 付きの URL を読み直すと戻る',
  P.parse(new URL(trackUrl).search).track,
  'dbg_1a2b3c4d5e6f'
);
check('track が無ければ URL に載せない', defaultUrl.indexOf('track=') < 0, defaultUrl);

check(
  'プレイヤーは track のとき /api/debug-track を読む',
  /\/api\/debug-track\?id=/.test(app) && /function apiEndpoint\(/.test(app),
  'apiEndpoint が無い'
);
check(
  'プレイヤーは track のとき本番の枠へ落とさない',
  /debugTrackFailurePayload/.test(app) && /debug\.track/.test(app),
  '本番のフォールバックが残っている'
);
check(
  'コンソールに台本の欄とボイスオーバーのボタンがある',
  [
    'debug-scenario',
    'debug-scenario-minutes',
    'debug-scenario-members',
    'debug-scenario-generate',
    'debug-voiceover',
    'debug-scenario-copy',
    'debug-scenario-save',
    'debug-scenario-load',
    'debug-scenario-file',
    'debug-scenario-status',
  ].every((id) => adminHtml.includes(`id="${id}"`)),
  'HTML に入力欄・ボタンが揃っていない'
);
check(
  'コンソールはローカル中継の /local/debug を叩く',
  /\/local\/debug\/scenario/.test(adminJs) && /\/local\/debug\/voice/.test(adminJs),
  'admin.js に実行の配線が無い'
);
check(
  'ローカル中継だけが Python を起こす（中継先へは流さない）',
  /'\/local\/debug\/scenario'/.test(local) &&
    /'\/local\/debug\/voice'/.test(local) &&
    /debug_track\.py/.test(local),
  'admin_local.mjs にルートが無い'
);
check(
  '台本と声は本番と別のキー（debug/）に置く',
  ['functions/internal/debug-track.ts', 'functions/api/debug-track.ts', 'scripts/debug_track.py'].every(
    (rel) => fs.existsSync(path.join(ROOT, rel))
  ) && /debug\/\$\{id\}\/track\.json/.test(read('functions/internal/debug-track.ts')),
  'デバッグの台本の API が無い'
);
check(
  'デバッグの公開 API は D1 を読まない（本番の台帳を汚さない）',
  !/env\.DB/.test(read('functions/internal/debug-track.ts')) &&
    !/env\.DB/.test(read('functions/api/debug-track.ts')),
  'D1 を参照している'
);
check(
  'デバッグの設定読み出しは dryRun（attempts を書かない）',
  /dryRun/.test(read('functions/internal/next-slot-config.ts')) &&
    /dryRun/.test(read('scripts/debug_track.py')),
  'dryRun が通っていない'
);
check(
  '/api/media が debug/ を配信できる',
  /\(audio\|meta\|logs\|sponsors\|debug\)/.test(read('functions/_lib/http.ts')),
  'isSafeStorageKey が debug/ を弾く'
);
check('README にデバッグの台本（別系統）の説明がある', /デバッグの台本/.test(readme));

/* --- 7. 直置きのプロンプトと「本番環境の流用」の切り替え --- */

check(
  'コンソールに直置きプロンプトの欄と操作がある',
  [
    'debug-prompt',
    'debug-prompt-count',
    'debug-prompt-timeline',
    'debug-prompt-load',
    'debug-prompt-clear',
    'debug-prompt-file',
  ].every((id) => adminHtml.includes(`id="${id}"`)),
  'HTML に直置きプロンプトの欄が揃っていない'
);
check(
  'コンソールに完全キュー型の切り替えがある（時間指定なし・1 ブロックを書く・既定 100 行）',
  /id="debug-queue-mode"/.test(adminHtml) &&
    /id="debug-queue-lines"[^>]*min="40"[^>]*max="500"[^>]*value="100"/.test(adminHtml) &&
    /queue: queueMode,/.test(adminJs) &&
    /queueLines: queueMode \? queueLines : 0,/.test(adminJs) &&
    /debugQueueLines \? ui\.debugQueueLines\.value : 100/.test(adminJs),
  'HTML / admin.js に完全キュー型の切り替えが揃っていない'
);
check(
  '再生するシナリオの切り替えがある（本番の流用 / デバッグの台本）',
  /id="debug-source"/.test(adminHtml) &&
    /本番環境の流用/.test(adminHtml) &&
    /デバッグの台本とボイスオーバー/.test(adminHtml),
  'HTML に切り替えが無い'
);
check(
  '直置きのプロンプトを /local/debug へ渡す（本文とタイムコードの指定）',
  /prompt: prompt,/.test(adminJs) && /withTimeline: withTimeline,/.test(adminJs),
  'admin.js が prompt を送っていない'
);
check(
  '切り替えは状態（track）から決める（URL と食い違わない）',
  /function syncDebugSource\(\)/.test(adminJs) && /ui\.debugSource\.value = track \? 'debug' : 'production'/.test(adminJs),
  'syncDebugSource が無い'
);
check(
  '台本を作ると切り替えが自動で「デバッグの台本」になる',
  /setDebugTrack\(data\.id\);/.test(adminJs) && /syncDebugSource\(\);/.test(adminJs)
);
check(
  '直置きのプロンプトはローカル中継がファイルで渡す',
  /buildDebugArgs/.test(local) && /'--prompt-file'/.test(local) && /MAX_DEBUG_PROMPT_CHARS/.test(local),
  'admin_local.mjs が --prompt-file を渡していない'
);
check(
  '台本の生成は .env の開発用キーで走る',
  /GEMINI_API_KEY_DEV/.test(read('scripts/debug_track.py')) &&
    /GEMINI_API_KEY_DEV/.test(local) &&
    /debugGeminiKey/.test(local),
  '開発用キーの扱いが無い'
);
check('README に直置きのプロンプトの説明がある', /直置き/.test(readme) && /GEMINI_API_KEY_DEV/.test(readme));
check(
  '接続先を差し替えられる（DEBUG_SITE_BASE_URL。本番の配信が古いときの逃げ道）',
  /DEBUG_SITE_BASE_URL/.test(read('scripts/debug_track.py')) &&
    /DEBUG_SITE_BASE_URL/.test(read('.env.example')) &&
    /DEBUG_SITE_BASE_URL/.test(readme),
  '接続先の差し替えが無い'
);
check(
  '古い配信（dryRun 未対応）は配信とローカル dev の両方を案内する',
  /dry_run_unsupported/.test(adminJs) &&
    /pages:deploy:prod/.test(adminJs) &&
    /DEBUG_SITE_BASE_URL/.test(adminJs),
  '直し方の案内が無い'
);
check(
  '設定の読み出し先（どのサーバーか）を画面に出す',
  /id="debug-config-site"/.test(adminHtml) &&
    /function renderDebugConfigSite\(\)/.test(adminJs) &&
    /debugSiteBaseUrl/.test(adminJs) &&
    /debugSiteBaseUrl/.test(local),
  '接続先の表示が無い'
);


/* --- 8. キャストの指定と自作シナリオ（デバッグの台本づくり） --- */

check(
  'コンソールにキャストの指定がある（D1 から読む・人数より優先）',
  [
    'debug-cast-list',
    'debug-cast-load',
    'debug-cast-clear',
    'debug-cast-count',
    'debug-cast-status',
  ].every((id) => adminHtml.includes(`id="${id}"`)) &&
    /function loadDebugCast\(\)/.test(adminJs) &&
    /'\/internal\/next-slot-config'/.test(adminJs) &&
    /cast: castIds,/.test(adminJs),
  'HTML / admin.js にキャストの指定が揃っていない'
);
check(
  'キャストを選んだときは人数を送らない（人数より優先）',
  /members: castIds\.length \? 0 :/.test(adminJs) &&
    /debugCast\(pool, body\.members, body\.cast\)/.test(
      read('functions/internal/next-slot-config.ts')
    ) &&
    /invalid_cast/.test(read('functions/internal/next-slot-config.ts')),
  '人数とキャストの優先順が配線されていない'
);
check(
  'invalid_cast は dryRun のときだけ（本番の生成を止めない）',
  /if \(dryRun && dryRunCast === null\) return errorResponse\(400, 'invalid_cast'\)/.test(
    read('functions/internal/next-slot-config.ts')
  ) && !/if \(dryRunCast === null\)/.test(read('functions/internal/next-slot-config.ts')),
  'dryRunCast の判定が本番（dryRun なし）にも効いている'
);
check(
  'コンソールに自作シナリオを許容する切り替えがある',
  /id="debug-custom-scenario"/.test(adminHtml) &&
    /自作シナリオを許容/.test(adminHtml) &&
    /ui\.debugCustomScenario/.test(adminJs) &&
    /customScenario: customScenario,/.test(adminJs),
  '自作シナリオの切り替えが無い'
);
check(
  '台本欄が空のまま自作シナリオを許容にしていれば断る',
  /customMode && !customScenario\.trim\(\)/.test(adminJs),
  '空の台本で生成してしまう'
);
check(
  'コンソールに自作シナリオの使い方（下敷き / そのまま本番用）がある',
  /id="debug-scenario-mode"/.test(adminHtml) &&
    /value="draft" selected/.test(adminHtml) &&
    /value="verbatim"/.test(adminHtml) &&
    /そのまま本番用/.test(adminHtml) &&
    /ui\.debugScenarioMode/.test(adminJs) &&
    /scenarioMode: scenarioMode,/.test(adminJs),
  'そのままモードの切り替えが無い'
);
check(
  'そのままモードは AI を使わないことを画面に出す',
  /data\.verbatim === true \|\| data\.scenarioMode === 'verbatim'/.test(adminJs) &&
    /AI なし（本文は変えていません）/.test(adminJs) &&
    /自作シナリオを一字一句そのまま/.test(adminJs),
  'そのままモードの表示が無い'
);
check(
  'ローカル中継は --scenario-mode verbatim を渡す',
  /'--scenario-mode'/.test(local) && /'verbatim'/.test(local),
  'admin_local.mjs が --scenario-mode を渡していない'
);
check(
  'そのままモードの失敗は台本側を直すように案内する（エラーコードを文言に足す）',
  /unknown_speaker/.test(adminJs) &&
    /unknown_sound/.test(adminJs) &&
    /scenario_cast_mismatch/.test(adminJs) &&
    /missing_scenario/.test(adminJs) &&
    /invalid_scenario_mode/.test(adminJs),
  'そのままモードの失敗の案内が無い'
);
check(
  'ローカル中継はキャストと自作シナリオを Python へ渡す',
  /normalizeDebugCast/.test(local) &&
    /'--cast'/.test(local) &&
    /'--scenario-file'/.test(local) &&
    /draftPath/.test(local),
  'admin_local.mjs が --cast / --scenario-file を渡していない'
);
check(
  '台本の cast に書かれた話者 ID をキャストに使う（指定が無いとき）',
  /draft_cast_ids/.test(read('scripts/debug_track.py')) &&
    /if draft_text and not cast_ids:/.test(read('scripts/debug_track.py')),
  'debug_track.py が台本の cast を拾っていない'
);
check(
  '自作シナリオはプロンプトの【下敷きの台本】になる',
  /def draft_script_section/.test(read('scripts/generate.py')) &&
    /\{draft_block\}/.test(read('scripts/prompt_raw.txt')),
  'generate.py / prompt_raw.txt に下敷きの節が無い'
);
check(
  'README にキャストの指定と自作シナリオ（下敷き / そのまま本番用）の説明がある',
  /自作シナリオ/.test(readme) && /--cast/.test(readme) && /--scenario-mode verbatim/.test(readme),
  'README にそのままモードの説明が無い'
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\ndebug mode checks passed');
