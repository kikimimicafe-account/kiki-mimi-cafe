#!/usr/bin/env node
/* =========================================================
 * 公開イベント（場面転換のドア・ベル）のセルフテスト
 * ---------------------------------------------------------
 * 場面転換の効果音（door_bell / exit_sequence）は台本の `se` ではなく
 * システムが持つ（functions/_lib/events.ts）。
 *
 *   - 台本が書いた door_bell / exit_sequence は events に出さない
 *   - 枠の終わりに退店音（exit_sequence）は足さない（古い台本にも補わない）
 *   - 場面転換はプレイヤー（public/js/app.js → audio-engine.js の
 *     playSlotTransition()）が枠の切り替わりで「開く → ベル → 閉まる」を鳴らす
 *   - 入店時点で既に過ぎたイベントは返さない
 *   - デバッグの台本（systemTransitions: false）は台本の se をそのまま返す
 *
 *   npm run check:events
 * ========================================================= */

import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT_DIR = '.tmp/check_events';
const OUTFILE = path.join(OUT_DIR, 'events.mjs');
mkdirSync(OUT_DIR, { recursive: true });
await build({
  entryPoints: ['functions/_lib/events.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: OUTFILE,
  logLevel: 'error',
});
const { buildPublicEvents } = await import(`${pathToFileURL(path.resolve(OUTFILE)).href}?t=${Date.now()}`);

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`[OK] ${label}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

const nameById = new Map([
  ['a', '話者A'],
  ['b', '話者B'],
]);
const attributeById = new Map([
  ['a', '話者A'],
  ['b', '話者B'],
]);

/** 相対 delayMs を fromSec=0 の絶対秒へ直す（判定用） */
function absoluteTimes(events) {
  let ms = 0;
  return events.map((event) => {
    ms += Math.max(0, Number(event.delayMs) || 0);
    return { ...event, absoluteSec: ms / 1000 };
  });
}

const LAST_TEXT = 'そうね、自分のペースで選ぶのが一番気楽でいいわね。';

// 1. 実測（2026-12-18 18:20 枠）: 台本が書いた door_bell / exit_sequence は events に出さない。
//    枠の終わりに退店音（exit_sequence）は足さず、最後のイベントは最終台詞のまま。
{
  const meta = {
    durationSec: 515,
    lines: [
      { t: 2.57, speaker_id: 'a', text: '年末の買い出しって、どうしても一日がかりになりますね。' },
      { t: 496.37, speaker_id: 'a', text: LAST_TEXT },
    ],
    se: [
      { t: 0.5, sound: 'door_bell', label: '場面転換のベル' },
      { t: 330.89, sound: 'cloth_rustle', label: '衣擦れの音' },
      { t: 495.92, sound: 'exit_sequence', label: '店のドアが閉まる音' },
      { t: 497.0, sound: 'exit_sequence', label: '店のドアが閉まる音' },
    ],
  };
  const events = absoluteTimes(buildPublicEvents(meta, nameById, attributeById, 0));
  check('台本の door_bell は events に出さない', !events.some((event) => event.sound === 'door_bell'));
  check(
    '台本の exit_sequence は events に出さない',
    !events.some((event) => event.sound === 'exit_sequence'),
    events.map((event) => event.sound).join(',')
  );
  const last = events[events.length - 1];
  check(
    '末尾に退店音（exit_sequence）を足さない',
    events.length > 0 && last.type === 'dialogue',
    last ? `${last.type}:${last.sound || last.text}` : 'empty'
  );
  check('最後のイベントは最終台詞', events.length > 0 && last.text === LAST_TEXT, last ? last.text : 'empty');
  check(
    '通常の効果音はそのまま残る',
    events.some((event) => event.sound === 'cloth_rustle'),
    events.map((event) => event.sound).join(',')
  );
  check(
    '通常の効果音は時刻どおり（スキップなし）',
    events.some((event) => event.sound === 'cloth_rustle' && Math.abs(event.absoluteSec - 330.89) < 0.001),
    events.filter((event) => event.sound === 'cloth_rustle').map((event) => event.absoluteSec).join(',')
  );
}

// 2. 古い台本（transition なし）にも exit_sequence を足さない
{
  const meta = {
    durationSec: 120,
    lines: [
      { t: 10, speaker_id: 'a', text: '最初の一言。' },
      { t: 100, speaker_id: 'b', text: '最後の一言です。' },
    ],
    se: [{ t: 50, sound: 'cup_put', label: 'カップを置く音' }],
  };
  const events = absoluteTimes(buildPublicEvents(meta, nameById, attributeById, 0));
  check(
    '古い台本にも exit_sequence を足さない',
    !events.some((event) => event.sound === 'exit_sequence'),
    events.map((event) => event.sound || event.type).join(',')
  );
  check(
    '台詞と通常の効果音だけが残る（3 件）',
    events.length === 3 && events.some((event) => event.type === 'sfx' && event.sound === 'cup_put'),
    `count=${events.length}`
  );
}

// 3. 台詞が無い台本（transition だけ）は空のまま（空の枠に音を足さない）
{
  const meta = {
    durationSec: 60,
    lines: [],
    se: [{ t: 10, sound: 'exit_sequence', label: '店のドアが閉まる音' }],
  };
  const events = buildPublicEvents(meta, nameById, attributeById, 0);
  check('台詞が無ければ transition を作らない', events.length === 0, `events=${events.length}`);
}

// 4. 入店時点で既に過ぎたイベントは返さない（途中入店で鳴らし直さない）
{
  const meta = {
    durationSec: 120,
    lines: [
      { t: 10, speaker_id: 'a', text: '最初の一言。' },
      { t: 100, speaker_id: 'b', text: '最後の一言です。' },
    ],
    se: [
      { t: 0.5, sound: 'door_bell', label: '場面転換のベル' },
      { t: 20, sound: 'cup_put', label: 'カップを置く音' },
    ],
  };
  const events = buildPublicEvents(meta, nameById, attributeById, 50);
  check(
    '過ぎた台詞・効果音は返さず、残りだけ返す',
    events.length === 1 && events[0].type === 'dialogue' && events[0].text === '最後の一言です。' && events[0].delayMs === 50000,
    events.map((event) => `${event.type}:${event.text}:${event.delayMs}`).join(' / ')
  );
}

// 6. デバッグの台本（systemTransitions: false）は台本の se をそのまま返す
{
  const meta = {
    durationSec: 120,
    lines: [{ t: 10, speaker_id: 'a', text: '最初の一言。' }],
    se: [
      { t: 0.5, sound: 'door_bell', label: '場面転換のベル' },
      { t: 50, sound: 'cup_put', label: 'カップを置く音' },
    ],
  };
  const events = buildPublicEvents(meta, nameById, attributeById, 0, { systemTransitions: false });
  check(
    'デバッグの台本は台本の se をそのまま返す',
    events.length === 3 &&
      events.some((event) => event.sound === 'door_bell') &&
      !events.some((event) => event.sound === 'exit_sequence'),
    events.map((event) => event.sound || event.type).join(',')
  );
}

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
