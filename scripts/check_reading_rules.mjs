#!/usr/bin/env node
/* =========================================================
 * 誤読の指摘の意味検証（`/internal/reading-issues`）のセルフテスト
 * ---------------------------------------------------------
 * 2026-12-10 の点検で、外部から送られた 31 件が**すべて辞書に入れては
 * いけないもの**だった（`expected` が無い・`word` が字幕に無い・
 * `heard == word`・カナのみ…）。受け取る側でも機械的に落とすようにした
 * ので、その規則（1〜7）と `rejected[]` の返り方をここで固定する。
 *
 * D1 はスタブ（`prepare` / `batch` だけ）。ネットワークには出ない。
 *
 *   npm run check:readings:rules
 * ========================================================= */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT_DIR = '.tmp/check_reading_rules';
mkdirSync(OUT_DIR, { recursive: true });

/** Function を 1 ファイルにまとめて import する（esbuild は devDependency） */
async function load(entry, name) {
  const outfile = path.join(OUT_DIR, `${name}.mjs`);
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    outfile,
    logLevel: 'error',
  });
  return import(`${pathToFileURL(path.resolve(outfile)).href}?t=${Date.now()}`);
}

const rules = await load('functions/_lib/reading-rules.ts', 'rules');
const fn = await load('functions/internal/reading-issues.ts', 'reading-issues');

let failed = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`[OK] ${label} = ${JSON.stringify(actual)}`);
  } else {
    failed += 1;
    console.log(`[NG] ${label}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
  }
}

/* ---------------------------------------------------------
 * 1. 純粋関数（表記の正規化と漢字・カナの判定）
 * ------------------------------------------------------- */

check('toKatakana ひらがな→カタカナ', rules.toKatakana('ばいせん'), 'バイセン');
check('toKatakana 漢字はそのまま', rules.toKatakana('焙煎'), '焙煎');
check('hasKanji 々 も漢字扱い', rules.hasKanji('人々'), true);
check('hasKanji カナのみ', rules.hasKanji('カバン'), false);
check('isKanaOnly 長音・中黒を含む', rules.isKanaOnly('コー・ヒ'), true);
check('isKanaOnly 漢字を含む', rules.isKanaOnly('焙煎'), false);
check('comparisonKey 句読点を落とす', rules.comparisonKey('バイセン、'), 'バイセン');
check('comparisonKey ひらがなも同じキー', rules.comparisonKey('ばいせん'), 'バイセン');
check('wordInText 部分一致', rules.wordInText('焙煎', '今日は焙煎したての豆'), true);
check('wordInText 部分一致しない', rules.wordInText('塩利', '今日は焙煎したての豆'), false);

/* ---------------------------------------------------------
 * 2. 規則 1〜7（純粋関数）
 * ------------------------------------------------------- */

const line = '今日は焙煎したての豆を淹れますよ。';
const review = (draft, options) => {
  const result = rules.reviewIssue(draft, options);
  return result.ok ? 'ok' : result.reason;
};

check(
  '規則1 字幕に無い語',
  review({ word: '塩利', expected: 'シオリ', heard: 'シオリ', kind: 'misread', lineText: line, confidence: 0.9 }),
  'word_not_in_line'
);
check(
  '規則2 カナのみの語',
  review({
    word: 'カバン',
    expected: 'カバン',
    heard: 'カバン',
    kind: 'misread',
    lineText: 'そのカバン、重い？',
    confidence: 0.9,
  }),
  'word_kana_only'
);
check(
  '規則3 1 文字の語（字幕にある）',
  review({ word: '豆', expected: 'マメ', heard: 'マメ', kind: 'misread', lineText: '豆を挽きます。', confidence: 0.9 }),
  'word_too_short'
);
check(
  '規則4 misread なのに expected が無い',
  review({ word: '焙煎', expected: null, heard: 'ハイセン', kind: 'misread', lineText: line, confidence: 0.9 }),
  'expected_missing'
);
check(
  '規則4 skip は expected 無しでも通る',
  review({ word: '焙煎', expected: null, heard: '', kind: 'skip', lineText: line, confidence: 0.9 }),
  'ok'
);
check(
  '規則5 expected が語と同じ',
  review({ word: '焙煎', expected: '焙煎', heard: 'ハイセン', kind: 'misread', lineText: line, confidence: 0.9 }),
  'expected_equals_word'
);
check(
  '規則6 heard が語と同じ',
  review({ word: '焙煎', expected: 'バイセン', heard: '焙煎', kind: 'misread', lineText: line, confidence: 0.9 }),
  'heard_equals_word'
);
check(
  '規則8 heard が expected と同じ（誤読なし）',
  review({ word: '焙煎', expected: 'バイセン', heard: 'ばいせん', kind: 'misread', lineText: line, confidence: 0.9 }),
  'heard_equals_expected'
);
check(
  '規則7 再現せず confidence も低い',
  review({ word: '焙煎', expected: 'バイセン', heard: 'ハイセン', kind: 'misread', lineText: line, confidence: 0.2 }),
  'low_confidence_unreproduced'
);
check(
  '規則7 再現していれば低くても通る',
  review(
    { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', kind: 'misread', lineText: line, confidence: 0.2 },
    { reproduced: true }
  ),
  'ok'
);
check(
  '規則7 しきい値は変えられる',
  review(
    { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', kind: 'misread', lineText: line, confidence: 0.5 },
    { minConfidence: 0.4 }
  ),
  'ok'
);


/* ---------------------------------------------------------
 * 3. `POST /internal/reading-issues`（D1 はスタブ）
 * ------------------------------------------------------- */

const TOKEN = 'test-token';
const SLOT = '2026-12-10T17:00';
const LINES = [
  '今日は焙煎したての豆を淹れますよ。',
  'そのカバン、重くない？',
  '焙煎の香りがいいね。',
  'ここに鞄を置いてください。',
  '伝票を渡しておきます。',
];

/** `slot_scripts` の 1 枠だけを持つ D1 のスタブ（書き込みは記録するだけ） */
function makeDb() {
  const writes = [];
  return {
    writes,
    prepare(sql) {
      const statement = {
        sql,
        binds: [],
        bind(...args) {
          statement.binds = args;
          return statement;
        },
        async first() {
          if (sql.includes('FROM slot_scripts')) {
            return statement.binds[0] === SLOT
              ? { lines_json: JSON.stringify(LINES.map((text) => ({ text, t: 0 }))) }
              : null;
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
      };
      return statement;
    },
    async batch(statements) {
      writes.push(...statements.map((statement) => statement.binds));
      return [];
    },
  };
}

async function post(body, { db = makeDb(), token = TOKEN } = {}) {
  const request = new Request('https://kikimimi.lifewarelab.com/internal/reading-issues', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const env = { DB: db, INTERNAL_TOKEN: TOKEN };
  const response = await fn.onRequest({ request, env, params: {} });
  return { status: response.status, body: await response.json(), db };
}

// --- 受け入れるものだけ残る ---
const issue = (lineNo, extra) => ({ slot: SLOT, lineKey: `${SLOT}#L${lineNo}`, kind: 'misread', ...extra });

let result = await post({
  op: 'report',
  issues: [
    issue(1, { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', confidence: 0.9 }),
    issue(1, { word: '塩利', expected: 'シオリ', heard: 'シオリ', confidence: 0.9 }),
    issue(2, { word: 'カバン', expected: 'カバン', heard: 'カバン', confidence: 0.9 }),
    issue(4, { word: '鞄', expected: 'カバン', heard: 'カバン', confidence: 0.9 }),
    issue(1, { word: '焙煎', heard: 'ハイセン', confidence: 0.9 }),
    issue(1, { word: '焙煎', expected: 'バイセン', heard: '焙煎', confidence: 0.9 }),
    issue(5, { word: '伝票', expected: 'デンピョウ', heard: 'デンピョー', confidence: 0.2 }),
    issue(99, { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', confidence: 0.9 }),
  ],
});
check('受け付けた件数', result.body.received, 1);
check('全体の件数', result.body.total, 8);
check('却下した理由（順番どおり）', result.body.rejected.map((item) => item.reason), [
  'word_not_in_line',
  'word_kana_only',
  'word_too_short',
  'expected_missing',
  'heard_equals_word',
  'low_confidence_unreproduced',
  'line_out_of_range',
]);
check('却下は index で元の位置が分かる', result.body.rejected.map((item) => item.index), [1, 2, 3, 4, 5, 6, 7]);
check('保存したのは受け付けた 1 件だけ', result.db.writes.length, 1);
check('保存した語', result.db.writes[0]?.[5], '焙煎');

// --- 聞こえた読みが正しい読みと同じなら誤読ではない（規則 8） ---
result = await post({
  op: 'report',
  issues: [
    issue(5, { word: '伝票', expected: 'デンピョウ', heard: 'でんぴょう', confidence: 0.9 }),
  ],
});
check('規則8 は保存しない', result.body.received, 0);
check('規則8 の理由', result.body.rejected.map((item) => item.reason), ['heard_equals_expected']);

// --- dryRun は書き込まない（既にある指摘の点検に使う） ---
const dryDb = makeDb();
result = await post(
  {
    op: 'report',
    dryRun: true,
    issues: [
      issue(1, { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', confidence: 0.9 }),
      issue(1, { word: '塩利', expected: 'シオリ', heard: 'シオリ', confidence: 0.9 }),
    ],
  },
  { db: dryDb }
);
check('dryRun の印', result.body.dryRun, true);
check('dryRun の受け付けた件数', result.body.received, 1);
check('dryRun は書き込まない', dryDb.writes.length, 0);

// --- 同じ語が複数行にあれば規則 7 では落とさない ---
result = await post({
  op: 'report',
  issues: [issue(1, { word: '焙煎', expected: 'バイセン', heard: 'ハイセン', confidence: 0.2 })],
});
check('再現する語は低 confidence でも受け付ける', result.body.received, 1);

// --- 台本を作り直した枠（scriptHash 不一致）は stale ---
result = await post({
  op: 'report',
  issues: [
    issue(1, {
      word: '焙煎',
      expected: 'バイセン',
      heard: 'ハイセン',
      confidence: 0.9,
      scriptHash: `sha256:${'0'.repeat(64)}`,
    }),
  ],
});
check('scriptHash 不一致は stale', result.body.stale, 1);

// --- 入力の検証（従来どおり 400 / 404 / 401） ---
check('issues が空なら 400', (await post({ op: 'report', issues: [] })).body.error, 'invalid_issues');
check(
  'expected がカナでなければ 400',
  (await post({ op: 'report', issues: [issue(1, { word: '焙煎', expected: 'バイセン。' })] })).status,
  400
);
check(
  '台本が無い枠は 404',
  (
    await post({
      op: 'report',
      issues: [
        {
          slot: '2026-12-11T23:00',
          lineKey: '2026-12-11T23:00#L1',
          kind: 'misread',
          word: '焙煎',
          expected: 'バイセン',
        },
      ],
    })
  ).body.error,
  'slot_not_found'
);
check(
  'トークンが違えば 401',
  (await post({ op: 'report', issues: [issue(1, { word: '焙煎' })] }, { token: 'wrong' })).status,
  401
);

if (failed) {
  console.log(`\n${failed} 件の NG`);
  process.exit(1);
}
console.log('\nall reading-issues checks passed');


