#!/usr/bin/env node
/* =========================================================
 * 「再開したら自動で入店する」のセルフテスト
 * ---------------------------------------------------------
 * 停止中の入店前画面のトグルをオンにすると、開店と同時に席へ通る
 * （入店演出のドアベルが開店の合図になる）。ここでは public/js/app.js を
 * 実際に起動して（scripts/check_notice.mjs と同じ方式のスタブ）、次を確かめる。
 *
 *   allow   … トグルで audio.unlock() を呼び、開店したらタップ無しで席へ通る
 *             ・待っている間は告知の 3 行目を「自動でお席へご案内します」にする
 *   blocked … 自動再生が拒まれた（NotAllowedError）ときは席を立たせて
 *             「席に着く」から入り直してもらう（無音の席に通さない）
 *
 *   npm run check:autoseat
 * ========================================================= */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scenario = process.argv[2] || '';
const SELF = fileURLToPath(import.meta.url);

// 引数なしで起動されたら、2 つのシナリオを子プロセスで順に回す
// （app.js は 1 プロセスに 1 回しか読み込めず、状態が持ち越されるため）。
if (!scenario) {
  let failed = 0;
  for (const name of ['allow', 'blocked']) {
    const result = spawnSync(process.execPath, [SELF, name], { stdio: 'inherit' });
    if (result.status !== 0) failed += 1;
  }
  if (failed) {
    console.error('autoseat checks failed: ' + failed + ' scenario(s)');
    process.exit(1);
  }
  console.log('autoseat checks passed');
  process.exit(0);
}

let failed = 0;
function check(label, ok, detail) {
  if (ok) console.log('[OK] ' + label);
  else {
    failed += 1;
    console.log('[NG] ' + label + (detail === undefined ? '' : ' — ' + detail));
  }
}
const PRESET_CLASS = {
  'state-seated': 'hidden',
  'pr-banner': 'hidden',
  'mute-banner': 'hidden',
  'volume-panel': 'hidden',
  'table-roster-section': 'hidden',
  'entrance-notice': 'hidden',
  'entrance-alert': 'hidden',
  'entrance-autoseat-row': 'hidden',
};

const nodes = new Map();
const node = (id) => {
  if (!nodes.has(id)) nodes.set(id, makeEl(id, PRESET_CLASS[id]));
  return nodes.get(id);
};
const listeners = new Map();
function emit(type, event) {
  for (const handler of (listeners.get(type) || []).slice()) {
    try { handler(event); } catch (error) { /* ハンドラ 1 本の失敗で止めない */ }
  }
}

globalThis.window = globalThis;
// app.js は window.addEventListener（load / beforeinstallprompt）も使う
globalThis.addEventListener = (type, handler) => {
  if (typeof handler !== 'function') return;
  if (!listeners.has(type)) listeners.set(type, []);
  listeners.get(type).push(handler);
};
globalThis.removeEventListener = () => {};
globalThis.document = {
  getElementById: (id) => node(id),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => makeEl(tag),
  body: makeEl('body'),
  documentElement: makeEl('html'),
  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(handler);
  },
  removeEventListener() {},
  hidden: false,
  visibilityState: 'visible',
};
globalThis.location = { search: '' };
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'node', mediaSession: undefined },
  configurable: true,
  writable: true,
});

// 見直しのポーリングでは入店しないこと（開店をタップ無しで拾う）を確かめたいので、
// 間隔は長く取る。復帰は「告知の時刻」と「visibilitychange」だけで起こす。
window.__KIKI_NOTICE_POLL_MS__ = 60 * 1000;

/* --- 音響エンジンのスタブ（blocked では自動再生の制限を再現する） --- */
const BLOCKED = scenario === 'blocked';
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
  get src() { return this._src; }
  set src(value) { this._src = value; }
  getAttribute(name) { return name === 'src' ? this._src : null; }
  play() {
    if (BLOCKED) {
      const error = new Error('play() failed because the user did not interact');
      error.name = 'NotAllowedError';
      return Promise.reject(error);
    }
    this.paused = false;
    return Promise.resolve();
  }
  pause() { this.paused = true; }
  load() {}
  addEventListener() {}
  removeEventListener() {}
}
globalThis.Audio = FakeAudio;
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 16);
globalThis.cancelAnimationFrame = () => {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* --- 枠（JST 固定） --- */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');
function slotLabel(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
    'T' + pad2(d.getUTCHours()) + ':00';
}
function nextHourStartMs(ms) {
  return Math.floor((ms + JST_OFFSET_MS) / 3600000) * 3600000 + 3600000 - JST_OFFSET_MS;
}

const bootAt = Date.now();
const currentSlot = slotLabel(bootAt);
const nextSlotStart = nextHourStartMs(bootAt);
const nextSlot = slotLabel(nextSlotStart);
// 告知に書いた時刻を 5 秒過ぎた扱いにする（「まもなく開店します」＋
// 「お入りは「席に着く」から」の 3 行目が出る状態＝いちばん差し替えが効く場面）。
const SERVER_NOW = nextSlotStart + 5000;

function pendingPayload() {
  return {
    status: 'pending',
    channel: 'cafe-mary',
    slot: currentSlot,
    nextSlot: nextSlot,
    serverNowMs: SERVER_NOW,
    maintenanceUntil: null,
    audioUrl: null,
    ambienceUrl: null,
    startOffsetSec: 0,
    isSponsor: false,
    prLabel: null,
    message: null,
    resumeAt: null,
    resumeLabel: null,
    retryAfterSec: 60,
    sceneNote: null,
    cast: [],
    credits: [],
    events: [],
  };
}

function livePayload() {
  return {
    status: 'live',
    channel: 'cafe-mary',
    slot: currentSlot,
    nextSlot: nextSlot,
    serverNowMs: SERVER_NOW,
    maintenanceUntil: null,
    audioUrl: '/api/media/audio/' + currentSlot + '.mp3',
    ambienceUrl: null,
    startOffsetSec: 0,
    isSponsor: false,
    prLabel: null,
    message: null,
    resumeAt: null,
    resumeLabel: null,
    retryAfterSec: 60,
    sceneNote: null,
    cast: [{ id: 'kiki', name: 'KIKI' }],
    credits: [],
    events: [{ type: 'dialogue', speakerId: 'kiki', speaker: 'KIKI', text: 'いらっしゃいませ', delayMs: 500 }],
  };
}

let mode = 'pending';
let fetchCount = 0;
globalThis.fetch = async () => {
  fetchCount += 1;
  const body = mode === 'live' ? livePayload() : pendingPayload();
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => JSON.parse(JSON.stringify(body)),
  };
};

/* --- 起動（app.js は window.cafeAudio を使う） --- */
await import('../public/js/notice-time.js');
await import('../public/js/audio-engine.js');

// audio.unlock() が「トグルのタップ」で呼ばれたかを見る（iOS の自動再生制限は
// タップと同じタスクで解く必要がある）。
let unlockCalls = 0;
const originalUnlock = globalThis.CafeAudioEngine.prototype.unlock;
globalThis.CafeAudioEngine.prototype.unlock = function unlocked() {
  unlockCalls += 1;
  return originalUnlock.apply(this, arguments);
};

await import('../public/js/app.js');
await sleep(150);

const entrance = node('state-entrance');
const seated = node('state-seated');
const notice = node('entrance-notice');
const alert = node('entrance-alert');
const alertTitle = node('entrance-alert-title');
const alertBody = node('entrance-alert-body');
const autoRow = node('entrance-autoseat-row');
const autoToggle = node('entrance-toggle-autoseat');

const noticeHtml = () => String(notice.innerHTML || '');
const alertHtml = () => String(alertBody.innerHTML || '');
const alertShown = () => !alert.classList.contains('hidden');
const rowShown = () => !autoRow.classList.contains('hidden');
const isSeated = () => !seated.classList.contains('hidden');
const autoSeatOn = () => autoToggle.getAttribute('aria-checked') === 'true';

/* --- 共通の前提: 停止中はトグルを出しておく --- */
check('停止中は「再開したら自動で入店する」の行を出す', rowShown(), 'hidden=' + autoRow.classList.contains('hidden'));
check('トグルは既定でオフ', !autoSeatOn(), String(autoToggle.getAttribute('aria-checked')));
check(
  '告知の 3 行目は「お入りは「席に着く」から」（まだ自動入店ではない）',
  noticeHtml().includes('席に着く'),
  noticeHtml()
);
check('席には着いていない', !isSeated());

/* --- トグルをオンにする（このタップで音源をアンロックする） --- */
const unlockBefore = unlockCalls;
autoToggle.click();
await sleep(50);

check('トグルはオンになる', autoSeatOn());
check('オンにしたタップで音源をアンロックする（自動再生の制限対策）', unlockCalls > unlockBefore, 'unlock=' + unlockCalls);
check(
  '待っている間は 3 行目を「自動でお席へご案内します」に差し替える',
  noticeHtml().includes('自動でお席へご案内します') && !noticeHtml().includes('お入りは「席に着く」から'),
  noticeHtml()
);
check(
  '「席に着く」を押さなくてもまだ席には着かない（停止中のまま）',
  !isSeated(),
  'seated=' + isSeated()
);

/* --- 開店した（タップはしない） --- */
mode = 'live';
emit('visibilitychange', { type: 'visibilitychange' });
// 背面タブから戻ったときの経路（refreshEntranceNoticeNow → 告知の描き直し → 自動入店）。
await sleep(300);

if (scenario === 'allow') {
  check('開店したらタップ無しで席に着く（自動入店）', isSeated());
  check('入店前画面は隠す', entrance.classList.contains('hidden'));
  check('アラートは出さない（そのまま席へ通す）', !alertShown(), alertTitle.textContent + ' / ' + alertHtml());
  check('入店したら自動入店の行は隠す', !rowShown());
  check('入店は「席に着く」のタップではなく、開店を見て自動で行う', fetchCount > 0, 'fetch=' + fetchCount);

  // 開店済みのまま「席を立つ」を押しても、自動で入り直さない（待っている間だけの約束）。
  node('btn-leave-seat').click();
  await sleep(250);
  check('「席を立つ」で退席できる（自動で入り直さない）', !isSeated(), 'seated=' + isSeated());
  check('退席したらトグルはオフに戻る', !autoSeatOn(), String(autoToggle.getAttribute('aria-checked')));
}

if (scenario === 'blocked') {
  // 自動入店のあと 1.2 秒で「音が出たか」を確かめる（ドアの音は 0.0 秒）。
  await sleep(1600);
  check('音を出せないときは席に残さない（入店前画面へ戻す）', !isSeated(), 'seated=' + isSeated());
  check('入店前画面に戻る', !entrance.classList.contains('hidden'));
  check(
    '「この端末では自動で音を出せませんでした」と伝える',
    alertShown() && String(alertBody.textContent || '').includes('自動で音を出せませんでした'),
    String(alertBody.textContent || '')
  );
  check(
    '「席に着く」から入り直せることを案内する',
    String(alertBody.textContent || '').includes('席に着く'),
    String(alertBody.textContent || '')
  );
  check('アラートの見出しは「開店しました」', String(alertTitle.textContent || '').includes('開店しました'), alertTitle.textContent);
  check('トグルは自動でオフに戻す（次はタップ起点で鳴らす）', !autoSeatOn(), String(autoToggle.getAttribute('aria-checked')));
}

if (failed) {
  console.error('\n' + failed + ' 件の NG（' + scenario + '）');
  process.exit(1);
}
console.log('\nautoseat checks passed (' + scenario + ')');
process.exit(0);

/* --- DOM スタブ（見た目は見ない。class と属性だけ見る） --- */
function makeEl(tag, initialClass) {
  const classes = new Set(String(initialClass || '').split(' ').filter(Boolean));
  const attrs = new Map();
  const store = { dataset: {}, style: {}, childNodes: [], textContent: '', innerHTML: '' };
  const handlers = new Map();
  const el = {
    store: store,
    tagName: String(tag || '').toUpperCase(),
    classList: {
      add() { for (const name of arguments) classes.add(name); },
      remove() { for (const name of arguments) classes.delete(name); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(fn);
    },
    removeEventListener() {},
    click() {
      for (const fn of (handlers.get('click') || []).slice()) fn({ type: 'click' });
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    appendChild(child) { store.childNodes.push(child); return child; },
    replaceChildren() {},
    removeChild() {},
    remove() {},
    querySelector(selector) { return selector === 'span' ? makeEl('span', '') : null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    getBoundingClientRect() { return { width: 100, height: 100, top: 0, left: 0 }; },
    get offsetWidth() { return 100; },
    get style() { return store.style; },
    set style(value) { store.style = value; },
    get dataset() { return store.dataset; },
    get childNodes() { return store.childNodes; },
    get firstChild() { return store.childNodes[0] || null; },
    get textContent() { return store.textContent; },
    set textContent(value) { store.textContent = value; },
    get innerHTML() { return store.innerHTML; },
    set innerHTML(value) { store.innerHTML = value; },
  };
  return el;
}
