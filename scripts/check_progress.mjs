#!/usr/bin/env node
/* =========================================================
 * この回の進み具合（ヘッダーの下線・ON AIR の外周）のセルフテスト
 * ---------------------------------------------------------
 * 再生画面では、いま流している回（シナリオ）のどこまで来たか・終わりまで
 * あとどれくらいかを、ヘッダーの下線と ON AIR バッジの外周で示す。
 * スクロールも操作も要らず、画面を見ているだけで残り時間の感覚が分かる。
 *
 * ここでは次を固定する。
 *   - 進み具合は /api/current の slotStartMs / slotEndMs をサーバ時刻（nowMs）で測る
 *   - 境界の無い応答は durationSec / elapsedSec から組み立てる
 *   - 描くのは #state-seated の --scenario-progress と progressbar の aria 属性だけ
 *     （要素を作り直さない・setProperty の無い DOM スタブでも落ちない）
 *   - 未着席・告知中・退席（stopSchedule）では 0 に戻す
 *   - 区切り線は増やさず、既存のヘッダーの下線をそのまま使う
 *   - prefers-reduced-motion では伸びるアニメーションを止める
 *
 *   npm run check:progress
 * ========================================================= */

import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

// ---------------------------------------------------------
// 1. 画面（index.html）: 既存の下線と ON AIR バッジに相乗りする
// ---------------------------------------------------------
const headerOpen = html.indexOf('<header ');
const headerClose = html.indexOf('</header>', headerOpen);
const header = headerOpen >= 0 && headerClose > headerOpen ? html.slice(headerOpen, headerClose) : '';
const headerTag = header.match(/^<header [^>]*>/)?.[0] || '';
check('ヘッダーは relative（下線を基準に絶対配置する）', /\brelative\b/.test(headerTag), headerTag);

const barTag = header.match(/<div id="scenario-progress"[^>]*>/)?.[0] || '';
check('ヘッダーの中に進み具合のバー（#scenario-progress）がある', Boolean(barTag) && header.includes('id="scenario-progress-fill"'));
check(
  '読み上げ用の progressbar（0〜100・初期値 0）',
  /role="progressbar"/.test(barTag) &&
    /aria-label="[^"]+"/.test(barTag) &&
    /aria-valuemin="0"/.test(barTag) &&
    /aria-valuemax="100"/.test(barTag) &&
    /aria-valuenow="0"/.test(barTag),
  barTag
);
check(
  '絶対配置・2px・pointer-events-none（高さも操作も変えない）',
  /\babsolute\b/.test(barTag) && /h-\[2px\]/.test(barTag) && /\bpointer-events-none\b/.test(barTag),
  barTag
);
check(
  '区切り線は増やさない（既存のヘッダーの下線をそのまま使う）',
  (html.match(/border-b border-outline-variant\/25/g) || []).length === 1 && !/Subtle Divider/.test(html)
);
check(
  'ON AIR バッジに id="onair-badge"（外周を進み具合で満たす）',
  /id="onair-badge"[^>]*data-component-id="badge-status"/.test(html)
);

const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
const fillRule = styleBlock.match(/#scenario-progress-fill\s*\{([^}]*)\}/)?.[1] || '';
check(
  '下線は --scenario-progress で左から伸びる',
  /scaleX\(\s*var\(--scenario-progress,\s*0\)\s*\)/.test(fillRule) && /transform-origin:\s*left/.test(fillRule),
  fillRule
);
const badgeRule = styleBlock.match(/#onair-badge\s*\{([^}]*)\}/)?.[1] || '';
check(
  'ON AIR の外周も同じ --scenario-progress で満ちる',
  /var\(--scenario-progress,\s*0\)/.test(badgeRule) && /border-box/.test(badgeRule),
  badgeRule
);
check(
  '動きを減らす設定では下線のアニメーションを止める',
  /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?#scenario-progress-fill\s*\{[^}]*transition:\s*none/.test(styleBlock)
);


// ---------------------------------------------------------
// 2. app.js の関数を抜き出して、計算と描画を動かす
// ---------------------------------------------------------
const infoFn = source.match(/function scenarioProgressInfo\(payload\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
const labelFn = source.match(/function scenarioRemainingLabel\(remainingMs\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
const resetFn = source.match(/function resetScenarioProgress\(\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
const paintFn = source.match(/function paintScenarioProgress\(\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
check(
  'app.js に進み具合の計算・残り時間・片付け・描画がある',
  Boolean(infoFn) && Boolean(labelFn) && Boolean(resetFn) && Boolean(paintFn)
);
check(
  '進み具合はサーバ時刻（nowMs）で測る（端末の時計に引きずられない）',
  /nowMs\(\)/.test(infoFn) && !/Date\.now\(/.test(infoFn)
);
check(
  '描画で要素を作り直さない（innerHTML / appendChild を使わない）',
  ![infoFn, labelFn, resetFn, paintFn].some((fn) => /innerHTML|appendChild|createElement|replaceChildren/.test(fn))
);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function makeHarness(nowValue, options) {
  const bare = Boolean(options && options.bare);
  const varWrites = [];
  const elSeated = bare
    ? { style: {} }
    : { style: { setProperty(name, value) { varWrites.push([name, String(value)]); } } };
  const attrs = new Map();
  const scenarioProgress = bare
    ? { style: {}, dataset: {}, setAttribute() {}, removeAttribute() {} }
    : {
        dataset: {},
        setAttribute(name, value) { attrs.set(name, String(value)); },
        getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
        removeAttribute(name) { attrs.delete(name); },
      };
  const state = { seated: true, suspended: false };
  const factory = new Function(
    'clamp',
    'nowMs',
    'state',
    'initialPayload',
    'elSeated',
    'scenarioProgress',
    [
      infoFn,
      labelFn,
      resetFn,
      paintFn,
      'let currentPayload = initialPayload;',
      'return { scenarioProgressInfo, scenarioRemainingLabel, paintScenarioProgress, resetScenarioProgress,',
      '  setPayload(next) { currentPayload = next; } };',
    ].join('\n')
  );
  return {
    api: factory(clamp, () => nowValue, state, null, elSeated, scenarioProgress),
    state,
    scenarioProgress,
    varWrites,
    progress() { return varWrites.length ? varWrites[varWrites.length - 1][1] : ''; },
    lastVarName() { return varWrites.length ? varWrites[varWrites.length - 1][0] : ''; },
  };
}

// 端末の時計（Date.now）とは大きく離れた基準時刻。nowMs を使っていなければ
// 比率が 1 に張り付くので、サーバ時刻基準かどうかがここで分かる。
const T0 = 1_760_000_000_000;
const HALF_HOUR = 30 * 60 * 1000;

{
  const h = makeHarness(T0 + 10 * 60 * 1000);
  const payload = { slotStartMs: T0, slotEndMs: T0 + HALF_HOUR };
  const info = h.api.scenarioProgressInfo(payload);
  check(
    '1/3 経過 → 比率 1/3・残り 20 分',
    Boolean(info) && Math.abs(info.ratio - 1 / 3) < 1e-9 && info.remainingMs === 20 * 60 * 1000,
    JSON.stringify(info)
  );
  h.api.setPayload(payload);
  h.api.paintScenarioProgress();
  check(
    '--scenario-progress を 0〜1 で書く',
    h.lastVarName() === '--scenario-progress' && Math.abs(Number(h.progress()) - 1 / 3) < 0.001,
    h.varWrites.map((v) => v.join('=')).join(',')
  );
  check('aria-valuenow は何 % か', h.scenarioProgress.getAttribute('aria-valuenow') === '33', h.scenarioProgress.getAttribute('aria-valuenow'));
  check('aria-valuetext は残り時間', h.scenarioProgress.getAttribute('aria-valuetext') === '残り約20分', h.scenarioProgress.getAttribute('aria-valuetext'));
  check(
    'title にも進み具合と残り時間を出す',
    /33%/.test(h.scenarioProgress.getAttribute('title') || '') && /残り約20分/.test(h.scenarioProgress.getAttribute('title') || '')
  );
  check('表示中は data-active="true"', h.scenarioProgress.dataset.active === 'true');
}

{
  const h = makeHarness(T0 + 5 * 60 * 1000);
  const info = h.api.scenarioProgressInfo({ durationSec: 600, elapsedSec: 300 });
  check(
    '境界の無い応答は durationSec / elapsedSec から組み立てる',
    Boolean(info) && Math.abs(info.ratio - 0.5) < 1e-9 && info.remainingMs === 5 * 60 * 1000,
    JSON.stringify(info)
  );
  check('手がかりの無い応答は null（モック・古い API）', h.api.scenarioProgressInfo({}) === null && h.api.scenarioProgressInfo(null) === null);
}

{
  const before = makeHarness(T0 - 5000);
  const early = before.api.scenarioProgressInfo({ slotStartMs: T0, slotEndMs: T0 + 10 * 60 * 1000 });
  check('開始前は 0（負にしない）', Boolean(early) && early.ratio === 0 && early.remainingMs === 10 * 60 * 1000 + 5000, JSON.stringify(early));
  const after = makeHarness(T0 + 11 * 60 * 1000);
  const late = after.api.scenarioProgressInfo({ slotStartMs: T0, slotEndMs: T0 + 10 * 60 * 1000 });
  check('終了後は 1 で止める', Boolean(late) && late.ratio === 1 && late.remainingMs === 0, JSON.stringify(late));
}

{
  const h = makeHarness(T0);
  const label = (ms) => h.api.scenarioRemainingLabel(ms);
  check('残り 12 分 → 残り約12分', label(12 * 60 * 1000) === '残り約12分', label(12 * 60 * 1000));
  check('残り 30 秒 → 残り約1分（0 分にしない）', label(30 * 1000) === '残り約1分', label(30 * 1000));
  check('残り 0 秒 → まもなく終わり', label(0) === 'まもなく終わり', label(0));
}

{
  const h = makeHarness(T0 + 10 * 60 * 1000);
  h.api.setPayload({ slotStartMs: T0, slotEndMs: T0 + HALF_HOUR });
  h.api.paintScenarioProgress();
  h.state.seated = false;
  h.api.paintScenarioProgress();
  check(
    '未着席では 0 に戻す（前の回の進み具合を残さない）',
    h.progress() === '0' && h.scenarioProgress.getAttribute('aria-valuenow') === '0' && h.scenarioProgress.dataset.active === 'false'
  );
  check('未着席では title も消す', h.scenarioProgress.getAttribute('title') === null, h.scenarioProgress.getAttribute('title'));
  h.state.seated = true;
  h.state.suspended = true;
  h.api.paintScenarioProgress();
  check('告知中も 0 に戻す', h.progress() === '0');
  h.state.suspended = false;
  h.api.paintScenarioProgress();
  check('席に戻れば描き直す', Math.abs(Number(h.progress()) - 1 / 3) < 0.001, h.progress());
  h.api.resetScenarioProgress();
  check('resetScenarioProgress で 0 に戻す', h.progress() === '0' && h.scenarioProgress.dataset.active === 'false');
}

{
  // 既存のセルフテスト（check_debug / check_autoseat など）の DOM スタブは
  // style が素のオブジェクトで setProperty を持たない。落ちないことを固定する。
  let threw = false;
  try {
    const h = makeHarness(T0 + 60 * 1000, { bare: true });
    h.api.setPayload({ slotStartMs: T0, slotEndMs: T0 + 10 * 60 * 1000 });
    h.api.paintScenarioProgress();
    h.api.resetScenarioProgress();
  } catch (error) {
    threw = true;
    console.log(String(error));
  }
  check('setProperty を持たない DOM スタブでも落ちない', !threw);
}

// ---------------------------------------------------------
// 3. 呼び出しの配線（毎秒・枠の頭・退席・告知）
// ---------------------------------------------------------
check(
  '毎秒のタイマーで描く（PROGRESS_PAINT_INTERVAL_MS = 1000）',
  /const PROGRESS_PAINT_INTERVAL_MS = 1000;/.test(source) &&
    /state\.progressTimerId = setInterval\(paintScenarioProgress, PROGRESS_PAINT_INTERVAL_MS\);/.test(source)
);
const tickFn = source.match(/function tick\(\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
check(
  '字幕の tick とは別のタイマー（会話が尽きた次の枠待ちでも進む）',
  Boolean(tickFn) && !/paintScenarioProgress|startScenarioProgress/.test(tickFn)
);
const startStreamFn = source.match(/function startStream\(payload\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
const scheduleAt = startStreamFn.indexOf('startSchedule(payload.events, holdMs);');
check(
  '枠を始めたら進み具合の描画を始める（startSchedule の直後）',
  scheduleAt > 0 && startStreamFn.indexOf('startScenarioProgress();', scheduleAt) > scheduleAt
);
check(
  '同じ枠を取り直したときも進み具合を合わせ直す',
  (startStreamFn.match(/startScenarioProgress\(\);/g) || []).length >= 2,
  String((startStreamFn.match(/startScenarioProgress\(\);/g) || []).length)
);
const stopScheduleFn = source.match(/function stopSchedule\(\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
check('stopSchedule（席を立つ・告知・準備中）でタイマーを止めて 0 に戻す', /stopScenarioProgress\(\);/.test(stopScheduleFn));
const returnToEntranceFn = source.match(/function returnToEntrance\(\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
check('退席（returnToEntrance）は stopSchedule を通る', /stopSchedule\(\);/.test(returnToEntranceFn));
const suspendFn = source.match(/function suspendForNotice\([^)]*\) \{[\s\S]*?\n {2}\}\n/)?.[0] || '';
check(
  '告知へ切り替わるときは退席（stopSchedule）を通る',
  /returnToEntrance\(/.test(suspendFn) || /stopSchedule\(\)/.test(suspendFn)
);

console.log('');
if (failed) {
  console.log(`${failed} 件のチェックに失敗しました`);
  process.exit(1);
}
console.log('scenario progress checks passed');

