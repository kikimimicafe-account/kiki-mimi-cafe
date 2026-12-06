/* =========================================================
 * KIKI-MIMI — UI 時計（JST 固定）のセルフテスト（check_clock.mjs）
 * ---------------------------------------------------------
 * ヘッダーの時計は「日本語版＝日本時間」で固定したい。端末のローカル時刻を
 * 参照すると、海外からのアクセスで配信枠（JST の正時）とズレるため、
 * public/js/app.js の実装を読み出して **端末 TZ に依存しないこと** を検証する。
 *
 *   node scripts/check_clock.mjs      （CI / npm run check:clock）
 * ========================================================= */

import fs from 'node:fs';

const APP_JS = new URL('../public/js/app.js', import.meta.url);
const src = fs.readFileSync(APP_JS, 'utf8').replace(/\r\n/g, '\n');

let failed = 0;
const ok = (label, extra = '') => console.log(`[OK] ${label}${extra ? ' = ' + extra : ''}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};

// 1. 実装（定数＋jstClockLabel）をそのまま取り出して評価する
const block = src.match(/const JST_OFFSET_MS[\s\S]*?\n {2}\}\n/);
if (!block) {
  ng('JST 時計の実装が見つからない', 'app.js に const JST_OFFSET_MS / jstClockLabel が必要');
} else {
  let jstClockLabel = null;
  try {
    jstClockLabel = new Function(`${block[0]}\nreturn jstClockLabel;`)();
  } catch (err) {
    ng('jstClockLabel を評価できない', err.message);
  }

  if (jstClockLabel) {
    const cases = [
      [Date.UTC(2026, 11, 6, 9, 42), '18:42', 'JST 18:42'],
      [Date.UTC(2026, 11, 6, 15, 5), '00:05', '日付跨ぎ＋分のゼロ詰め'],
      [Date.UTC(2026, 11, 6, 23, 59), '08:59', 'UTC 23:59 → JST 翌朝'],
      [Date.UTC(2026, 0, 1, 0, 0), '09:00', '元日の朝（時のゼロ詰め）'],
      [Date.UTC(2026, 6, 20, 3, 7), '12:07', '夏（JST は夏時間なしで +9h 固定）'],
    ];
    for (const [ms, expected, label] of cases) {
      const actual = jstClockLabel(ms);
      if (actual === expected) {
        ok(label, `${new Date(ms).toISOString()} -> ${actual}`);
      } else {
        ng(label, `${new Date(ms).toISOString()} -> ${actual}（期待 ${expected}）`);
      }
    }

    // 端末 TZ が JST でなくても同じ結果になること（実行環境の TZ をそのまま使う）
    const sample = Date.UTC(2026, 11, 6, 9, 42);
    const local = `${String(new Date(sample).getHours()).padStart(2, '0')}:${String(
      new Date(sample).getMinutes()
    ).padStart(2, '0')}`;
    const jst = jstClockLabel(sample);
    if (jst === '18:42') {
      ok('端末 TZ 非依存', `TZ=${process.env.TZ || '(system)'} local=${local} jst=${jst}`);
    } else {
      ng('端末 TZ 非依存', `jst=${jst}（expected 18:42）`);
    }
  }
}

// 2. ローカル時刻ゲッターが時計に戻ってきていないこと（再発防止）
if (/\bnow\.getHours\(\)|toLocaleTimeString\(/.test(src)) {
  ng('ローカル時刻の参照が残っている', 'now.getHours() / toLocaleTimeString() は使わない');
} else {
  ok('ローカル時刻の参照なし');
}

// 3. 時計の更新が JST ラベル経由であること
if (/liveClock\.textContent\s*=\s*jstClockLabel\(/.test(src)) {
  ok('live-clock は jstClockLabel 経由で更新');
} else {
  ng('live-clock の更新経路', 'liveClock.textContent = jstClockLabel(...) が必要');
}

// 4. マークアップ側に JST の明示があること（title / aria-label / JST バッジ）
const indexHtml = fs
  .readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
if (/id="live-clock"/.test(indexHtml) && /日本時間（JST）/.test(indexHtml)) {
  ok('index.html に日本時間（JST）の明示');
} else {
  ng('index.html', '#live-clock に日本時間（JST）の title / ラベルが必要');
}

if (failed > 0) {
  console.error(`\n${failed} 件の失敗`);
  process.exit(1);
}
console.log('\nUI 時計（JST）のセルフテスト: すべて OK');
