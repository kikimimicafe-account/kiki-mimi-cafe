#!/usr/bin/env node
/* =========================================================
 * 停止・準備中の告知（次に開く時刻）のセルフテスト
 * ---------------------------------------------------------
 * 「* ただいま店内の準備をしております *」だけだと、いつ戻ればよいか
 * 分からない。プレイヤーは告知に **次に開く時刻** を出す。
 *
 * ここでは次を固定する。
 *   - public/js/notice-time.js の時刻表記・resumePlan が JST 固定で正しい
 *     （端末 TZ に依存しない）
 *   - 告知の優先順位（resumeLabel → maintenanceUntil → 未定 → nextSlot）
 *     ※ 公開を止めている間も生成は続くので、解除予定が無いときは用意済みの枠を
 *       「再開時刻」として出さない（決めていない再開を約束しない）
 *   - 画面（index.html / app.js）が生成待ち（pending）も告知に含める
 *   - 停止中は席に着かせない（締め出し＋アラート。入店前画面は停止中だけ 15 秒ごとに見直す）
 *   - 消音中の帯が字幕の上に重なり、枠（高さ）を動かさない
 *
 *   npm run check:notice
 * ========================================================= */

import fs from 'node:fs';

// notice-time.js は window に生える（ブラウザと同じ形で読み込む）
globalThis.window = globalThis;
await import('../public/js/notice-time.js');
const N = globalThis.cafeNoticeTime;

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

// --- 1. 時刻表記（JST 固定） ---
const slot = '2026-12-07T19:00';
const slotStart = Date.UTC(2026, 11, 7, 10, 0); // 2026-12-07 19:00 JST

eq('slotStartMs は枠の開始時刻（JST）', N.slotStartMs(slot), slotStart);
eq('読めない枠は 0', N.slotStartMs('2026-12-07 19:00'), 0);
eq('jstSlotLabel', N.jstSlotLabel(slot), '2026年12月7日 19時00分');
eq('jstSlotLabel（読めない枠は空）', N.jstSlotLabel('n/a'), '');
eq('jstDateTimeLabel', N.jstDateTimeLabel(Date.UTC(2026, 11, 7, 10, 5)), '2026年12月7日 19時05分');
eq('jstDateTimeLabel（日付跨ぎ）', N.jstDateTimeLabel(Date.UTC(2026, 11, 7, 15, 30)), '2026年12月8日 00時30分');

// --- 2. 残り時間の表記 ---
eq('カウントダウン（分）', N.countdownLabel(12 * 60 * 1000), 'あと 12 分');
eq('カウントダウン（時間）', N.countdownLabel(61 * 60 * 1000), 'あと 1 時間 1 分');
eq('カウントダウン（ちょうど1時間）', N.countdownLabel(60 * 60 * 1000), 'あと 1 時間');
eq('カウントダウン（まもなく）', N.countdownLabel(5 * 1000), 'まもなく開店します');
eq('カウントダウン（過ぎた）', N.countdownLabel(-1000), 'まもなく開店します');


// --- 3. 告知の 2 行目（resumePlan） ---
const nowPending = Date.UTC(2026, 11, 7, 9, 5); // 18:05 JST（19:00 の枠はまだ準備中）

const confirmed = N.resumePlan(
  {
    status: 'maintenance',
    resumeLabel: '2026年12月7日 19時00分より営業を再開いたします',
    resumeAt: slot,
  },
  nowPending
);
eq(
  '用意済みの枠（resumeLabel）をそのまま使う',
  confirmed && confirmed.label,
  '2026年12月7日 19時00分より営業を再開いたします'
);
eq('用意済みの枠は「確定」', confirmed && confirmed.confirmed, true);
eq('カウントダウンの基準は枠の開始', confirmed && confirmed.atMs, slotStart);

const untilPlan = N.resumePlan(
  { status: 'maintenance', maintenanceUntil: '2026-12-07T10:15:00Z' },
  nowPending
);
eq(
  '解除予定（maintenanceUntil）を分単位で出す',
  untilPlan && untilPlan.label,
  '2026年12月7日 19時15分に再開を予定しています'
);
eq('解除予定の基準時刻', untilPlan && untilPlan.atMs, Date.UTC(2026, 11, 7, 10, 15));

const pending = N.resumePlan({ status: 'pending', nextSlot: slot, message: null }, nowPending);
eq(
  '生成待ち（pending）は「その時刻までに開店」と上限で出す',
  pending && pending.label,
  '2026年12月7日 19時00分までに開店します'
);
eq('生成待ちのカウントダウン基準', pending && pending.atMs, slotStart);
// 3 行目（補足）は時刻が確定したとき（resumeLabel）だけ出す。生成待ちは 2 行目の
// 「〜までに開店します」で足りる。以前の「準備ができ次第、自動で開店します」は
// 「自動で入店する」と読めてしまう（席に着くのは本人の操作で、音もタップ起点）。
eq('生成待ちは 3 行目を出さない（「までに」で足りる）', pending && pending.note, '');
eq('解除予定（maintenanceUntil）も 3 行目を出さない', untilPlan && untilPlan.note, '');
eq(
  '確定（resumeLabel）だけ「このままお待ちください」と補足する',
  confirmed && confirmed.note,
  'このままお待ちください（この画面は自動で更新されます）'
);
check(
  '補足は「自動で入店／自動で開店」と読める書き方をしない（入店は本人の操作）',
  [confirmed, untilPlan, pending].every((plan) => !/自動で(入店|開店)/.test((plan && plan.note) || '')),
  [confirmed, untilPlan, pending].map((plan) => (plan && plan.note) || '(なし)').join(' / ')
);
// 生成待ちは準備ができ次第（告知した時刻より早く）開く。文言が「までに」なら、
// 予定より早く開いても告知と食い違わない（2026-12 の継続観察）。
check(
  '生成待ちの文言は「次の配信予定」と約束しない',
  Boolean(pending && !/次の配信予定/.test(pending.label)),
  pending && pending.label
);
// 2026-12-08 07:00 の枠は「次の配信予定: 08時00分（あと 1 時間）」と出て 11 分で
// 開いた。上限の時刻に残り時間を添えると「1 時間待つ」約束に見えるので出さない。
eq('生成待ちは残り時間を出さない（上限なので）', pending && pending.atIsUpperBound, true);

const paused = N.resumePlan({ status: 'paused', nextSlot: slot }, nowPending);
eq('枠休止（paused）も次の枠を出す', paused && paused.label, '次の配信予定: 2026年12月7日 19時00分');
eq('枠休止は「までに」にしない（休止枠は予定どおり明ける）', paused && paused.atMs, slotStart);
eq('枠休止は残り時間を出す', Boolean(paused && !paused.atIsUpperBound), true);
eq('枠休止も 3 行目を出さない', paused && paused.note, '');

// 配信中でも音声がまだ無い枠（生成直後・R2 反映待ち）は、プレイヤーが「準備中」へ
// 戻して 60 秒ごとに取り直す。同じ枠の音声が置かれれば告知より早く開くので「までに」。
const unreadyLive = N.resumePlan({ status: 'live', nextSlot: slot, message: null }, nowPending);
eq(
  '音声がまだ無い（live）も「までに開店」と上限で出す',
  unreadyLive && unreadyLive.label,
  '2026年12月7日 19時00分までに開店します'
);
eq('音声がまだ無い（live）も残り時間を出さない', unreadyLive && unreadyLive.atIsUpperBound, true);

// 公開の停止で解除予定（maintenance_until）が無い＝再開予定は未定。
// 生成は止めていないので「用意済みの枠」はあるが、その時刻を再開時刻として
// 出すと決めていない再開を約束してしまう（API も resumeLabel を返さない）。
const UNDECIDED_LABEL = '再開予定は未定です（決まり次第この画面でお知らせします）';
const manual = N.resumePlan({ status: 'maintenance', nextSlot: slot, message: null }, nowPending);
eq('公開停止（解除予定なし）は「未定」と伝える', manual && manual.label, UNDECIDED_LABEL);
eq('「未定」はカウントダウンを出さない', manual && manual.atMs, 0);
eq('「未定」は自動更新を案内する（リロード不要）', manual && manual.note, 'この画面は自動で更新されます');

const expiredUntil = N.resumePlan(
  { status: 'maintenance', maintenanceUntil: '2026-12-07T09:00:00Z', nextSlot: slot },
  nowPending
);
eq(
  '解除予定が過ぎていても、用意済みの枠を「再開時刻」にしない（未定）',
  expiredUntil && expiredUntil.label,
  UNDECIDED_LABEL
);

const pastSlot = N.resumePlan({ status: 'pending', nextSlot: slot }, slotStart + 60 * 1000);
// 告知した時刻を過ぎても開店していない（枠の変わり目をまたいだ・API の応答が
// 古いまま）。ここで null を返すと店内アナウンス 1 行だけになり、来店者は
// 「いつ入れるのか」が分からずリロードして確かめることになる（2026-12-11 08:00
// の枠が 09:00 まで準備中のままだった）。「まもなく」＋「自動で更新されます」へ。
eq(
  '告知した時刻を過ぎても開店していない（pending）は「まもなく」と伝える',
  pastSlot && pastSlot.label,
  'まもなく開店します'
);
eq('「まもなく」はカウントダウンを出さない', pastSlot && pastSlot.atMs, 0);
eq(
  '「まもなく」はリロードではなく自動更新を案内する',
  pastSlot && pastSlot.note,
  'この画面は自動で更新されます（お入りは「席に着く」から）'
);
check(
  '「まもなく」は「自動で入店／自動で開店」と読める書き方をしない',
  Boolean(pastSlot && !/自動で(入店|開店)/.test(`${pastSlot.label}${pastSlot.note || ''}`)),
  pastSlot && `${pastSlot.label} / ${pastSlot.note}`
);
const pastPaused = N.resumePlan({ status: 'paused', nextSlot: slot }, slotStart + 60 * 1000);
eq('時刻を過ぎた枠休止も「まもなく」', pastPaused && pastPaused.label, 'まもなく開店します');
const pastLive = N.resumePlan({ status: 'live', nextSlot: slot, message: null }, slotStart + 60 * 1000);
eq('時刻を過ぎた音声待ち（live）も「まもなく」', pastLive && pastLive.label, 'まもなく開店します');
eq(
  '公開停止は「まもなく」に丸めない（再開予定が未定なら未定のまま）',
  N.resumePlan({ status: 'maintenance' }, slotStart + 60 * 1000).label,
  UNDECIDED_LABEL
);
eq('payload が無ければ null', N.resumePlan(null, nowPending), null);

// --- 4. 画面（index.html）と app.js の結線 ---
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

check(
  'notice-time.js を app.js より先に読み込む',
  html.indexOf('js/notice-time.js') > 0 && html.indexOf('js/notice-time.js') < html.indexOf('js/app.js')
);

const mainOpen = html.indexOf('<main ');
const mainClose = html.indexOf('</main>', mainOpen);
const bannerAt = html.indexOf('id="mute-banner"');
check(
  '消音中の帯は字幕（main）の中にある',
  bannerAt > mainOpen && bannerAt < mainClose,
  `main=${mainOpen} banner=${bannerAt} close=${mainClose}`
);

const bannerTag = html.match(/<div id="mute-banner"[^>]*>/)?.[0] || '';
check('消音中の帯は既定で隠す', /\bhidden\b/.test(bannerTag), bannerTag);
// 最新のセリフは字幕の一番上に出るので、帯は下端（bottom-0）に置く。
check(
  '消音中の帯は高さを持たない（下端の絶対配置で字幕の枠を動かさない）',
  /\babsolute\b/.test(bannerTag) && /\binset-x-0\b/.test(bannerTag) && /\bbottom-0\b/.test(bannerTag) && !/\btop-0\b/.test(bannerTag),
  bannerTag
);
check(
  '消音中の帯からも音を戻せる',
  /id="mute-banner-btn"/.test(html) && /muteBannerBtn\.addEventListener\('click', \(\) => setMuted\(false\)\)/.test(app)
);

check(
  '生成待ち（pending）も告知に含める',
  /const NOTICE_STATUSES = \['maintenance', 'paused', 'pending'\];/.test(app)
);
check(
  '入店前画面も同じ告知（次に開く時刻）を出す',
  /renderNotice\(entranceNotice, payload, 'entrance'\)/.test(app)
);
check(
  '告知の 2 行目は notice-time の resumePlan で決める',
  /noticeTime\.resumePlan\(payload, nowMs\(\)\)/.test(app)
);
check(
  '告知の 2 行目に印を付ける（data-resume-notice）',
  /data-resume-notice="true"/.test(app) && /data-notice-countdown/.test(app)
);
// 上限（〜までに開店します）には残り時間を添えない。添えると「あと 1 時間」＝
// 1 時間待つ約束に見え、実際に 11 分で開いたときに告知と食い違う。
check(
  '残り時間は上限（atIsUpperBound）のとき出さない',
  /function noticeCountdownAtMs\(plan\) \{\s*\n\s*if \(!plan \|\| plan\.atIsUpperBound\) return 0;/.test(app),
  (app.match(/function noticeCountdownAtMs[\s\S]{0,140}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '告知とカウントダウンは同じ判定（noticeCountdownAtMs）を通す',
  /startNoticeCountdown\(noticeCountdownAtMs\(plan\)\)/.test(app) &&
    /const countdownAtMs = noticeCountdownAtMs\(plan\);/.test(app)
);
check(
  'API の nextSlot / maintenanceUntil / serverNowMs を保持する',
  /nextSlot: typeof payload\.nextSlot === 'string'/.test(app) &&
    /maintenanceUntil:/.test(app) &&
    /serverNowMs: Number\(payload\.serverNowMs\) > 0/.test(app)
);
check(
  '残り時間はサーバ時刻に合わせる',
  /function nowMs\(\) \{\s*\n\s*return Date\.now\(\) \+ state\.serverSkewMs;/.test(app)
);

// --- 5. 停止中は席に着かせない（締め出し＋アラート） ---
// 画面を開いたまま停止 → 再開、のとき「店内に残ったまま無音」だと何が起きたか
// 分からない。停止したら席を立ってもらい、入ろうとしたらアラートで断る。
const alertTag = html.match(/<div id="entrance-alert"[^>]*>/)?.[0] || '';
check('停止中のアラートを用意する（#entrance-alert）', Boolean(alertTag), alertTag);
check(
  'アラートは読み上げられる（role="alert" / aria-live="assertive"）',
  /role="alert"/.test(alertTag) && /aria-live="assertive"/.test(alertTag),
  alertTag
);
check('アラートは既定で隠す', /\bhidden\b/.test(alertTag), alertTag);
check(
  'アラートには見出しと本文の入れ物がある',
  /id="entrance-alert-title"/.test(html) && /id="entrance-alert-body"/.test(html)
);
check(
  '停止中の「席に着く」は通さない（アラートで断る）',
  /if \(currentPayload && NOTICE_STATUSES\.includes\(currentPayload\.status\)\) \{\s*\n\s*showEntranceAlert\(currentPayload, 'closed'\);/.test(app),
  (app.match(/function takeSeat[\s\S]{0,420}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '停止したら席を立たせる（returnToEntrance → 中断のアラート）',
  /function suspendForNotice\(payload\) \{[\s\S]{0,260}if \(state\.seated\) \{\s*\n\s*returnToEntrance\(\);[\s\S]{0,240}showEntranceAlert\(payload, 'interrupted'\);/.test(app)
);
check(
  '停止中も席を保つ（state.suspended = true）経路は残さない',
  !/state\.suspended = true;/.test(app)
);
check(
  '席を立つ処理は共通化する（手動の退席と締め出しで同じ後片付け）',
  /function returnToEntrance\(\)/.test(app) &&
    /function leaveSeat\(\) \{[\s\S]{0,420}returnToEntrance\(\);/.test(app)
);
check(
  '自分で席を立ったら自動入店は解除する（立った直後に入り直さない）',
  /function leaveSeat\(\) \{[\s\S]{0,200}state\.autoSeat = false;/.test(app),
  (app.match(/function leaveSeat\(\)[\s\S]{0,260}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '開店したらアラートを「開店しました」に切り替える',
  /if \(isEntranceAlertVisible\(\)\) showEntranceAlert\(payload, 'opened'\);/.test(app)
);
check(
  '停止中は開店を早く見つける（NOTICE_POLL_MS = 15 秒）',
  /const NOTICE_POLL_MS =[\s\S]{0,260}15 \* 1000;/.test(app),
  (app.match(/const NOTICE_POLL_MS[\s\S]{0,240}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '入店前画面の見直しは停止中だけ短い間隔にする',
  /noticeShowing\(\) \? NOTICE_POLL_MS : RECHECK_INTERVAL_MS/.test(app)
);
check(
  'アラートの本文は告知と同じ組み立て（noticeHtml）を使う',
  /entranceAlertBody\.innerHTML = noticeHtml\(payload, plan, 'entrance'\);/.test(app)
);
check(
  'アラートは出すたびに小さく揺れる（動きを減らす設定では止める）',
  /#entrance-alert\.animate-alert-nudge \{/.test(html) &&
    /prefers-reduced-motion: reduce[\s\S]{0,160}animation: none;/.test(html) &&
    /entranceAlert\.classList\.add\('animate-alert-nudge'\)/.test(app)
);

// --- 6. 告知の時刻を過ぎたら、リロードせずに入れる（自動で見直す） ---
// 2026-12-11 08:00 の枠が 09:00 まで「準備中」のままだった。告知に書いた時刻を
// 過ぎると画面が止まり、来店者はリロードして状態を確かめるしかなかった。
// 見直しは 3 つの入口から「いますぐ」叩けるようにする。
check(
  '告知を「いますぐ」見直す入口を用意する（refreshEntranceNoticeNow）',
  /async function refreshEntranceNoticeNow\(\) \{/.test(app) &&
    /if \(state\.seated \|\| typeof entranceTick !== 'function'\) return;/.test(app),
  (app.match(/async function refreshEntranceNoticeNow[\s\S]{0,220}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '告知に書いた時刻（plan.atMs）に見直すタイマーを張る',
  /function scheduleNoticeRecheck\(plan\) \{/.test(app) &&
    /scheduleNoticeRecheck\(plan\);/.test(app) &&
    /const wait = atMs - nowMs\(\);/.test(app)
);
check(
  '告知とアラートの描き直しで同じタイマーを張る（告知・アラートで挙動を揃える）',
  /el\.innerHTML = noticeHtml\(payload, plan, variant, options\);\s*\n\s*startNoticeCountdown\(noticeCountdownAtMs\(plan\)\);\s*\n\s*scheduleNoticeRecheck\(plan\);/.test(app) &&
    /entranceAlertBody\.innerHTML = noticeHtml\(payload, plan, 'entrance'\);[\s\S]{0,220}scheduleNoticeRecheck\(plan\);/.test(app)
);
check(
  'タブに戻ってきたら告知を見直す（背面タブではタイマーが間引かれる）',
  /document\.addEventListener\('visibilitychange', \(\) => \{[\s\S]{0,320}void refreshEntranceNoticeNow\(\);/.test(app),
  (app.match(/document\.addEventListener\('visibilitychange', \(\) => \{[\s\S]{0,320}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '「席に着く」は押された時点の状態で断る／通す（古い告知のまま断らない）',
  /async function takeSeat\(\) \{[\s\S]{0,900}await refreshEntranceNoticeNow\(\);/.test(app),
  (app.match(/async function takeSeat\(\)[\s\S]{0,900}/) || [''])[0].replace(/\s+/g, ' ')
);
// iOS はタップと同じタスクでないと音源をアンロックできない。取り直し（await）より前に呼ぶ。
const unlockAt = app.indexOf('audio.unlock();\n\n    // 告知中でも「いま」の状態を取り直してから断る');
check(
  '音源のアンロックは取り直し（await）より前（iOS の自動再生制限）',
  unlockAt > 0 && unlockAt < app.indexOf('await refreshEntranceNoticeNow();'),
  `unlock=${unlockAt} await=${app.indexOf('await refreshEntranceNoticeNow();')}`
);
check(
  '告知の描き直し判定に 2 行目（resumePlan）を含める（時刻が過ぎただけで文言が変わる）',
  /function noticeKey\(payload\) \{[\s\S]{0,420}const plan = noticeTime \? noticeTime\.resumePlan\(payload, nowMs\(\)\) : null;/.test(app) &&
    /function entranceNoticeKey\(payload\) \{/.test(app)
);
check(
  '告知の見直しは失敗しても入店の操作を止めない（鎖を張り直す）',
  /catch \(err\) \{[\s\S]{0,260}if \(!state\.seated\) startEntranceWatch\(\);/.test(app)
);

// --- 7. 「再開したら自動で入店する」（2026-12 追加・既定オフ） ---
// 停止の解除を待っている人を、開店と同時に席へ通す。音はタップ起点でないと
// 鳴らせない端末があるので、トグルのタップで audio.unlock() を済ませ、
// 実際に鳴らせたかは audio.playBlocked（NotAllowedError）で確かめる。
const autoRowTag = html.match(/<label id="entrance-autoseat-row"[^>]*>/)?.[0] || '';
check('停止中に「再開したら自動で入店する」の行を用意する', Boolean(autoRowTag), autoRowTag);
check(
  '自動入店の行は既定で隠す（停止中だけ出す）',
  /\bhidden\b/.test(autoRowTag) && !/\bflex\b/.test(autoRowTag),
  autoRowTag
);
const autoToggleTag = html.match(/<button id="entrance-toggle-autoseat"[^>]*>/)?.[0] || '';
check(
  '自動入店のトグルは読み上げられる（role="switch" / aria-checked="false"）',
  /role="switch"/.test(autoToggleTag) &&
    /aria-checked="false"/.test(autoToggleTag) &&
    /aria-label="再開したら自動で入店する"/.test(autoToggleTag),
  autoToggleTag
);
check(
  '自動入店のトグルはタップで音源をアンロックする（開店時の再生はタップ起点でない）',
  /function toggleAutoSeat\(\) \{[\s\S]{0,240}audio\.unlock\(\);/.test(app),
  (app.match(/function toggleAutoSeat\(\)[\s\S]{0,240}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '開店していればそのまま席へ通す（停止中・背面タブでは通さない）',
  /function autoSeatIfOpen\(payload\) \{[\s\S]{0,420}if \(!isPlayable\(payload\)\) return false;[\s\S]{0,260}visibilityState !== 'visible'\) return false;[\s\S]{0,160}void seatNow\(\);/.test(
    app
  ),
  (app.match(/function autoSeatIfOpen\(payload\)[\s\S]{0,700}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '自動入店で音を出せなければ席を立たせる（無音の席に通さない）',
  /function checkAutoSeatAudio\(\) \{[\s\S]{0,320}if \(!audio\.playBlocked\) return;[\s\S]{0,320}leaveSeat\(\);/.test(app),
  (app.match(/function checkAutoSeatAudio\(\)[\s\S]{0,700}/) || [''])[0].replace(/\s+/g, ' ')
);
check(
  '自動入店を待っている間は 3 行目を差し替える（「席に着く」からと矛盾させない）',
  /const options = \{ note: state\.autoSeat \? AUTO_SEAT_NOTE : '' \};/.test(app) &&
    /const AUTO_SEAT_NOTE = '開店したら自動でお席へご案内します';/.test(app)
);
const engineSrc = fs
  .readFileSync(new URL('../public/js/audio-engine.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
check(
  '自動再生の制限（NotAllowedError）を音響エンジンが控える',
  /get playBlocked\(\) \{/.test(engineSrc) && /err\.name === 'NotAllowedError'/.test(engineSrc)
);

if (failed) {
  console.error(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nnotice checks passed');

