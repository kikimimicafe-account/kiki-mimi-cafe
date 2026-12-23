#!/usr/bin/env node
/* =========================================================
 * 字幕・効果音の進行（取りこぼしの飛ばし方）のセルフテスト
 * ---------------------------------------------------------
 * 字幕は setTimeout の連鎖ではなく「予定時刻との比較」で進む（app.js の tick）。
 * 背面タブでは setInterval が 1 秒（5 分経過後は 1 分）に間引かれるため、
 * 1 回の tick で再生位置が大きく飛ぶ。
 *
 * 効果音は「次のセリフの 0.45 秒前」に置かれる（generate.py の retime_timeline）。
 * 以前は飛んだ分をまとめて捨てていたので、**セリフだけ進んで効果音が消えて**いた。
 * ただし鳴らしてよいのは tick が間引かれたときだけで、音声へ寄せ直して位置が
 * 飛んだ直後（入店・休止明け・再入店）は鳴らさない（突然鳴り出すのを防ぐ）。
 * app.js の実装（nextIndexAfterGap）をそのまま読み出して、その挙動を固定する。
 *
 *   npm run check:schedule
 * ========================================================= */

import fs from 'node:fs';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

let failed = 0;
const ok = (label, extra = '') => console.log(`[OK] ${label}${extra ? ' = ' + extra : ''}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};

// 定数（CATCHUP_GRACE_MS / SFX_LATE_SKIP_MS）と nextIndexAfterGap をそのまま評価する
const graceMatch = source.match(/const CATCHUP_GRACE_MS = (\d+);/);
const lateMatch = source.match(/const SFX_LATE_SKIP_MS = (\d+);/);
const fnMatch = source.match(/function nextIndexAfterGap\([\s\S]*?\n {2}\}\n/);

if (!graceMatch || !lateMatch || !fnMatch) {
  ng('実装が見つからない', 'app.js に CATCHUP_GRACE_MS / SFX_LATE_SKIP_MS / nextIndexAfterGap が必要');
  process.exit(1);
}

const nextIndexAfterGap = new Function(
  [
    `const CATCHUP_GRACE_MS = ${graceMatch[1]};`,
    `const SFX_LATE_SKIP_MS = ${lateMatch[1]};`,
    fnMatch[0],
    'return nextIndexAfterGap;',
  ].join('\n')
)();

const S = { type: 'sfx' };
const D = { type: 'dialogue' };

// 1. セリフの 0.45 秒前に置いた効果音は、1 秒遅れても鳴らす（背面タブ相当）
{
  const events = [S, D];
  const baseMs = [1000, 1450];
  const index = nextIndexAfterGap(events, baseMs, 0, 2000); // 効果音の 1.0 秒後
  if (index === 0) ok('効果音は 1 秒遅れても飛ばさない');
  else ng('効果音が飛ばされた', `index=${index}（0 のまま鳴らす）`);
}

// 2. 3 秒以上遅れた効果音は捨てる（復帰時にまとめて鳴らさない）
{
  const events = [S, D, { type: 'dialogue' }];
  const baseMs = [1000, 1450, 14000];
  const index = nextIndexAfterGap(events, baseMs, 0, 6000);
  if (index === 1) ok('3 秒以上遅れた効果音は捨てる', `index=${index}`);
  else ng('古い効果音の扱い', `index=${index}（期待 1）`);
}

// 3. 会話の行は従来どおり飛ばす（遅れた字幕を積み上げない）
//    一度に飛ばすのは「次も既に 600ms 以上過ぎている」分だけ（1 tick で 1 行は必ず出す）
{
  const events = [D, D, D];
  const baseMs = [1000, 2000, 3000];
  const index = nextIndexAfterGap(events, baseMs, 0, 3000);
  if (index === 1) ok('遅れたセリフを 1 つずつ追いつかせる', `index=${index}`);
  else ng('セリフの飛ばし方', `index=${index}（期待 1）`);
}

// 4. 同時刻の行・効果音は落とさない（0.45 秒差の並び）
{
  const events = [D, S, D];
  const baseMs = [5000, 5450, 5900];
  const index = nextIndexAfterGap(events, baseMs, 0, 5500);
  if (index === 0) ok('直前のイベントは飛ばさない（同時刻の連なり）', `index=${index}`);
  else ng('同時刻イベントの扱い', `index=${index}（期待 0）`);
}

// 5. 遅れが小さい（600ms 未満）ときは何も飛ばさない
{
  const events = [S, D];
  const baseMs = [1000, 1450];
  const index = nextIndexAfterGap(events, baseMs, 0, 1500);
  if (index === 0) ok('通常の tick では飛ばさない', `index=${index}`);
  else ng('通常 tick の扱い', `index=${index}（期待 0）`);
}

// 6. 遅れた効果音を鳴らしてよいのは「tick が間引かれた」ときだけ。
//    音声とのズレを合わせ直して再生位置が飛んだ直後（間引きなし）は、
//    関係ない効果音が突然鳴らないよう捨てる。
{
  const events = [S, D];
  const baseMs = [1000, 1200];
  const allowed = nextIndexAfterGap(events, baseMs, 0, 2000, true); // 背面タブ相当（1 秒間隔）
  const resynced = nextIndexAfterGap(events, baseMs, 0, 2000, false); // 音声へ寄せ直した直後
  if (allowed === 0) ok('間引かれた tick では遅れた効果音を鳴らす', `index=${allowed}`);
  else ng('間引き時の効果音', `index=${allowed}（期待 0）`);
  if (resynced === 1) ok('合わせ直し直後は遅れた効果音を捨てる', `index=${resynced}`);
  else ng('合わせ直し直後の効果音', `index=${resynced}（期待 1）`);
}

// 7. app.js の tick が「間引き判定」を nextIndexAfterGap へ渡している（実装の取り違え防止）
{
  const passesFlag =
    /const allowLateSfx = tickGapMs > SFX_THROTTLE_GAP_MS;/.test(source) &&
    /nextIndexAfterGap\(state\.events, state\.baseMs, state\.currentIndex, posMs, allowLateSfx\)/.test(source);
  if (passesFlag) ok('tick は間引き判定を効果音の飛ばし方へ渡す');
  else ng('tick の間引き判定', 'allowLateSfx を nextIndexAfterGap へ渡していない');
}

// 8. 同じ枠をもう一度受け取っても、字幕を作り直さない（枠の終わり際のループ防止）
//    枠の境目では `/api/current` の取得が前後し、同じ slot の payload が
//    古い `startOffsetSec` 付きで再び届くことがある。そのまま startSchedule を
//    呼ぶと字幕が先頭へ戻り、会話が終わり際でループして聞こえる。
{
  const startAt = source.indexOf('function startStream(payload) {');
  const resetAt = startAt < 0 ? -1 : source.indexOf('state.currentIndex = 0;', startAt);
  const guardAt = startAt < 0 ? -1 : source.indexOf('state.scheduleSlot && payload.slot === state.scheduleSlot', startAt);
  const guard = source.match(
    /if \(state\.scheduleSlot && payload\.slot === state\.scheduleSlot && state\.events\.length\) \{([\s\S]*?)\n {4}\}/
  );
  if (startAt < 0 || guardAt < 0 || !guard) {
    ng('同じ枠の再受信ガード', 'startStream に scheduleSlot の再受信ガードがない');
  } else {
    const body = guard[1];
    if (guardAt < resetAt) ok('同じ枠の再受信ガードは字幕のリセットより前にある');
    else ng('再受信ガードの位置', 'currentIndex を 0 に戻したあとでガードしている');
    if (body.includes('setDialogueSource') && body.includes('return')) {
      ok('同じ枠の再受信では音声だけ合わせ直す');
    } else {
      ng('再受信時の音声合わせ直し', 'setDialogueSource を呼ばずに return している');
    }
    if (!body.includes('startSchedule') && !body.includes('currentIndex = 0')) {
      ok('同じ枠の再受信では字幕を作り直さない');
    } else {
      ng('再受信時の字幕', 'ガードの中で字幕を作り直している（ループの原因）');
    }
  }
  // 枠が変わったらガードを解除する（次の枠を弾かない）
  if (/function stopSchedule\(\) \{[\s\S]*?state\.scheduleSlot = null;/.test(source)) {
    ok('枠が変わるとガードを解除する');
  } else {
    ng('ガードの解除', 'stopSchedule で scheduleSlot を null にしていない');
  }
}

// 9. 場面転換の音（ドアの開閉・ベル）は台本（meta.se）に依存させず、システムが枠の切り替わりで鳴らす。
//    自然な切り替えは前の枠の終わり +1.5 秒後に取得するため、台本の 0.5 秒のベルは
//    「過ぎたイベント」として API に落とされる（＝ベルが抜ける）。
//    末尾にドアを閉める音を置くと「閉まる → 環境音だけ → ベル単体」と分断されるので、
//    新しい枠の頭で「開く → ベル → 閉まる」をひと続きで鳴らす（audio-engine.js の playSlotTransition）。
//    入店直後（scheduleSlot が null）は playEntrance() が同じ並びを鳴らすので重ねない。
{
  const fnMatch = source.match(/function isSlotSwitch\(previousSlot, nextSlot\) \{[\s\S]*?\n {2}\}/);
  if (!fnMatch) {
    ng('枠切替の判定', 'app.js に isSlotSwitch(previousSlot, nextSlot) がない');
  } else {
    const isSlotSwitch = new Function(`${fnMatch[0]}\nreturn isSlotSwitch;`)();
    const same = isSlotSwitch('2026-12-18T18:20', '2026-12-18T18:20');
    const changed = isSlotSwitch('2026-12-18T18:20', '2026-12-18T18:35');
    const first = isSlotSwitch(null, '2026-12-18T18:20');
    if (!same && changed && !first) {
      ok('枠切替の判定（同じ枠・入店直後は切替ではない）');
    } else {
      ng('枠切替の判定', `same=${same} changed=${changed} first=${first}`);
    }
  }

  const startAt = source.indexOf('function startStream(payload) {');
  const switchedAt = source.indexOf('const switchedSlot = isSlotSwitch(state.scheduleSlot, payload.slot);', startAt);
  const slotAssignAt = source.indexOf('state.scheduleSlot = payload.slot || null;', startAt);
  const transitionAt = source.indexOf('audio.playSlotTransition()', slotAssignAt);
  const startScheduleAt = source.indexOf('startSchedule(payload.events, holdMs);', slotAssignAt);
  if (startAt >= 0 && switchedAt > startAt && slotAssignAt > switchedAt && transitionAt > slotAssignAt && transitionAt < startScheduleAt) {
    ok('枠切替でシステムが場面転換の 3 音（開く→ベル→閉まる）を鳴らす（startSchedule の前）');
  } else {
    ng(
      '枠切替の場面転換',
      `start=${startAt} switched=${switchedAt} assign=${slotAssignAt} transition=${transitionAt} schedule=${startScheduleAt}`
    );
  }
  if (/if \(switchedSlot\) \{\s*audio\.playSlotTransition\(\);/.test(source)) {
    ok('場面転換は switchedSlot のときだけ鳴らす');
  } else {
    ng('場面転換の条件', 'if (switchedSlot) { audio.playSlotTransition(); … } がない');
  }
}

// 9. 音声が止まったまま字幕だけ進む状態の立て直し（2026-12-23 の試聴）
//    `<audio>` は error を出さずに止まることがあり、その間も字幕は壁時計で進む。
//    dialogueStallMs() が 10 秒を超えたら期待位置（音声の基準 + 字幕の位置）へ
//    立て直し、10 秒おきに最大 3 回。効かなければ告知へ戻す。
{
  const consts = source.match(/const AUDIO_STALL_RECOVER_MS = \d+;\n {2}const AUDIO_STALL_MAX_TRIES = \d+;/);
  const fnMatch = source.match(/function recoverStalledDialogue\(now, posMs\) \{[\s\S]*?\n {2}\}/);
  const wiresTick =
    /const audioPosMs = now < state\.holdUntil \? null : audioSchedulePosMs\(\);/.test(source) &&
    /if \(now >= state\.holdUntil\) recoverStalledDialogue\(now, posMs\);/.test(source);
  if (!consts || !fnMatch) {
    ng('音声停止の立て直し', 'app.js に AUDIO_STALL_RECOVER_MS / recoverStalledDialogue が必要');
  } else {
    const calls = [];
    let stall = 0;
    const state = { audioStallTries: 0, audioStallRecoverAt: 0, audioBaseSec: 100 };
    const audio = {
      dialogueStallMs: () => stall,
      recoverDialogue: (at) => calls.push(['recover', Math.round(at)]),
      onDialogueUnavailable: () => calls.push(['unavailable']),
    };
    const recover = new Function(
      'state',
      'audio',
      'debugLog',
      `${consts[0]}\n${fnMatch[0]}\nreturn recoverStalledDialogue;`
    )(state, audio, () => {});

    recover(100000, 4000); // 進んでいる間は何もしない
    if (calls.length === 0 && state.audioStallTries === 0) ok('音声が進んでいる間は立て直さない');
    else ng('通常時の立て直し', JSON.stringify(calls));

    stall = 11000; // 10 秒を超えて止まった
    recover(100000, 4000);
    if (calls.length === 1 && calls[0][0] === 'recover' && calls[0][1] === 104 && state.audioStallTries === 1) {
      ok('止まって 10 秒を超えたら期待位置（基準 + 字幕位置）へ立て直す');
    } else {
      ng('1 回目の立て直し', JSON.stringify(calls));
    }

    recover(105000, 9000); // 立て直しの直後は猶予をもう一度待つ
    if (calls.length === 1 && state.audioStallTries === 1) ok('立て直しの直後はすぐには再試行しない');
    else ng('再試行の猶予', JSON.stringify(calls));

    recover(110000, 14000);
    recover(120000, 24000);
    if (
      calls.length === 4 &&
      calls[1][0] === 'recover' &&
      calls[2][0] === 'recover' &&
      calls[3][0] === 'unavailable'
    ) {
      ok('立て直しが 3 回続けて効かなければ告知へ戻す');
    } else {
      ng('立て直しの上限', JSON.stringify(calls));
    }

    stall = 0; // 進行が戻れば回数を戻す
    recover(130000, 24000);
    if (state.audioStallTries === 0 && state.audioStallRecoverAt === 0) ok('音声が進めば立て直しの回数を戻す');
    else ng('回数の復帰', `${state.audioStallTries}/${state.audioStallRecoverAt}`);

    if (wiresTick) ok('tick は音声の停止を recoverStalledDialogue へ渡す');
    else ng('tick の停止検知', 'recoverStalledDialogue(now, posMs) の呼び出しがない');
  }
}

// 10. 取得失敗のフォールバック（モック）で、いま流している本番の枠を上書きしない
//    （一瞬の通信断で字幕・効果音がモックへ切り替わり、音声と食い違う）。
{
  const guard = source.match(
    /if \(payload && payload\.status === 'mock' && currentPayload && currentPayload\.status !== 'mock'\) \{\s*return;\s*\}/
  );
  const startAt = source.indexOf('function startStream(payload) {');
  const guardAt = startAt < 0 ? -1 : source.indexOf("payload.status === 'mock'", startAt);
  const switchedAt = startAt < 0 ? -1 : source.indexOf('const switchedSlot = isSlotSwitch', startAt);
  if (guard && guardAt > startAt && guardAt < switchedAt) {
    ok('startStream はモックで本番の枠を上書きしない');
  } else {
    ng('モック上書きの防止', 'startStream の先頭にモックのガードがない');
  }
}

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
