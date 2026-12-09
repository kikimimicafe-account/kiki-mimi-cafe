#!/usr/bin/env node
/* =========================================================
 * 生成（AI）の使いすぎを調べる読み取り専用レポート
 * ---------------------------------------------------------
 * 「この枠は何回作り直したか」「生成に何分かかったか」「失敗した理由は」
 * を D1 から集計して 1 枚に出す。**書き込みは一切しない**（SELECT のみ）。
 *
 * 見ている値（D1）:
 *   broadcast_logs.attempts   … その枠を生成のために確保した回数
 *                               （`next-slot-config` が呼ばれるたびに +1。
 *                                毎時 10 分の失敗 → :25 の再試行、手動の再生成も含む）
 *   broadcast_logs.status / error_code … 結果と失敗理由
 *   broadcast_logs.created_at → completed_at … 生成にかかった実時間
 *   slot_scripts.line_count / updated_at … 台本の行数と「保存し直されたか」
 *                               （`updated_at > created_at` は作り直しでも `t` の
 *                                引き直しでも起きるので**目安**）
 *
 * **Gemini の呼び出し回数・リテイク回数そのものは D1 に残していない**。
 * 正確な値は GitHub Actions の実行ログ（`[INFO] gemini usage stage=script …`
 * と `[WARN] 会話量が不足しています …（1/2 回目）`）にしか出ないため、
 * このスクリプトは最後にその見方を案内する。
 *
 * 使い方:
 *   npm run report:ai-usage                # 直近 24 枠（remote）
 *   npm run report:ai-usage -- --limit 72  # 直近 72 枠
 *   npm run report:ai-usage -- --local     # ローカル D1
 *   npm run report:ai-usage -- --json      # 集計結果を JSON で出す
 *
 * 終了コード: 0 = OK / 1 = 取得の失敗（wrangler 未ログイン等）
 * ========================================================= */
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 60 分枠で確保したい行数の下限（`generate.py` の `density_target()` と同じ式） */
const THIN_LINES_60MIN = Math.max(4, Math.ceil(3600 / 30));

const HELP = `使い方: node scripts/ai_usage_report.mjs [--limit N] [--local] [--json]

  --limit N   集計する枠数（既定 24 = 1 日ぶん）
  --local     ローカル D1 を見る（既定は --remote）
  --json      集計結果を JSON で出す
  --help      この文面`;

function parseArgs(argv) {
  const options = { limit: 24, local: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--local') options.local = true;
    else if (arg === '--json') options.json = true;
    else if (arg.startsWith('--limit')) {
      const raw = arg.includes('=') ? arg.split('=')[1] : argv[(index += 1)];
      const value = Number.parseInt(String(raw ?? ''), 10);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--limit は 1 以上の整数');
      options.limit = Math.min(720, value);
    } else throw new Error(`不明な引数: ${arg}`);
  }
  return options;
}

/** 1 回の wrangler 呼び出しで済むよう、集計を 1 つの SQL（`;` 区切り）にまとめる
 *  （`--file` は結果を返さず集計だけになるため、`--command` に渡す 1 行にする） */
function buildSql(limit) {
  const slots = Math.max(1, Math.min(720, Number(limit) || 24));
  return [
    `SELECT 'totals' AS part, COUNT(*) AS slots,` +
      ` SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,` +
      ` SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,` +
      ` SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,` +
      ` SUM(attempts) AS claims,` +
      ` SUM(CASE WHEN attempts > 1 THEN 1 ELSE 0 END) AS retried` +
      ` FROM broadcast_logs`,
    `SELECT 'by_attempts' AS part, attempts AS attempts, COUNT(*) AS slots,` +
      ` SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed` +
      ` FROM broadcast_logs GROUP BY attempts ORDER BY attempts`,
    `SELECT 'retried' AS part, b.slot AS slot, b.status AS status, b.attempts AS attempts,` +
      ` b.error_code AS error_code,` +
      ` CAST(ROUND((julianday(b.completed_at) - julianday(b.created_at)) * 1440) AS INTEGER) AS minutes` +
      ` FROM broadcast_logs b WHERE b.attempts > 1 OR b.status = 'failed' ORDER BY b.slot DESC`,
    `SELECT 'recent' AS part, b.slot AS slot, b.status AS status, b.attempts AS attempts,` +
      ` b.error_code AS error_code,` +
      ` CAST(ROUND((julianday(b.completed_at) - julianday(b.created_at)) * 1440) AS INTEGER) AS minutes,` +
      ` s.line_count AS lines,` +
      ` CASE WHEN s.slot IS NULL THEN 0 WHEN s.updated_at > s.created_at THEN 1 ELSE 0 END AS resaved` +
      ` FROM broadcast_logs b LEFT JOIN slot_scripts s ON s.slot = b.slot` +
      ` ORDER BY b.slot DESC LIMIT ${slots}`,
    `SELECT 'errors' AS part, error_code AS error_code, COUNT(*) AS slots` +
      ` FROM broadcast_logs WHERE error_code IS NOT NULL AND error_code <> ''` +
      ` GROUP BY error_code ORDER BY slots DESC`,
  ].join('; ');
}

/** wrangler の `--json` 出力から JSON 部分だけを取り出す */
function extractJson(stdout) {
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error('wrangler の出力から JSON を見つけられませんでした');
  return JSON.parse(stdout.slice(start));
}

function runQuery(options) {
  const target = options.local ? '--local' : '--remote';
  const stdout = execSync(
    `npx wrangler d1 execute kiki-mimi ${target} --json --command "${buildSql(options.limit)}"`,
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }
  );
  return extractJson(stdout);
}

/** `[{ results: [...] }, ...]` を part 名で引けるオブジェクトにする */
function groupResults(payload) {
  const groups = new Map();
  for (const entry of Array.isArray(payload) ? payload : [payload]) {
    for (const row of entry.results ?? []) {
      const part = row.part ?? 'unknown';
      if (!groups.has(part)) groups.set(part, []);
      groups.get(part).push(row);
    }
  }
  return groups;
}

const num = (value) => (value === null || value === undefined ? '—' : String(value));
const pad = (value, width) => String(num(value)).padEnd(width);
const padStart = (value, width) => String(num(value)).padStart(width);

function printReport(groups, options) {
  const scope = options.local ? 'ローカル D1' : '本番 D1（--remote）';
  console.log(`\n生成（AI）の使いすぎ調査 — ${scope}\n`);

  const totals = (groups.get('totals') ?? [])[0] ?? {};
  const slots = Number(totals.slots ?? 0);
  const claims = Number(totals.claims ?? 0);
  const retried = Number(totals.retried ?? 0);
  console.log('■ 全体（全期間）');
  console.log(
    `  枠 ${slots} / done ${num(totals.done)} / failed ${num(totals.failed)} / pending ${num(totals.pending)}`
  );
  console.log(
    `  生成の確保（attempts の合計） ${claims} 回 / 作り直しのあった枠 ${retried} 枠` +
      (slots ? `（${((retried / slots) * 100).toFixed(0)}%）` : '')
  );
  if (slots) console.log(`  1 枠あたり平均 ${(claims / slots).toFixed(2)} 回`);

  const byAttempts = groups.get('by_attempts') ?? [];
  if (byAttempts.length) {
    console.log('\n■ attempts（生成を確保した回数）の分布');
    for (const row of byAttempts) {
      console.log(
        `  attempts=${pad(row.attempts, 3)} ${padStart(row.slots, 3)} 枠   failed ${num(row.failed)}`
      );
    }
  }

  const retriedRows = groups.get('retried') ?? [];
  console.log('\n■ 作り直し・失敗のあった枠');
  if (!retriedRows.length) {
    console.log('  （なし）');
  } else {
    console.log('  slot              attempts status   分  code');
    for (const row of retriedRows) {
      console.log(
        `  ${pad(row.slot, 17)} ${padStart(row.attempts, 3)}     ${pad(row.status, 8)} ` +
          `${padStart(row.minutes, 3)}  ${num(row.error_code)}`
      );
    }
  }

  const recent = groups.get('recent') ?? [];
  if (recent.length) {
    console.log(`\n■ 直近 ${recent.length} 枠の所要時間と行数`);
    console.log('  slot              attempts status    分  lines 再保存');
    for (const row of recent) {
      console.log(
        `  ${pad(row.slot, 17)} ${padStart(row.attempts, 3)}     ${pad(row.status, 8)} ` +
          `${padStart(row.minutes, 3)}  ${padStart(row.lines, 4)}  ${row.resaved ? 'あり' : '—'}`
      );
    }
  }

  const errors = groups.get('errors') ?? [];
  if (errors.length) {
    console.log('\n■ 失敗の理由（error_code）');
    for (const row of errors) console.log(`  ${pad(row.error_code, 24)} ${padStart(row.slots, 3)} 枠`);
  }

  // 過剰利用の目安（判断は人。ここは「見るべき枠」を絞るだけ）
  const heavy = recent.filter((row) => Number(row.attempts ?? 0) >= 3);
  const slow = recent.filter((row) => Number(row.minutes ?? 0) >= 40);
  const thin = recent.filter(
    (row) => row.lines !== null && row.lines !== undefined && Number(row.lines) < THIN_LINES_60MIN
  );
  console.log('\n■ 目安（気になる枠）');
  const note = (label, rows, format) =>
    console.log(`  ${label}: ${rows.length ? rows.map(format).join(', ') : 'なし'}`);
  note('attempts>=3', heavy, (row) => `${row.slot}(${row.attempts})`);
  note('所要 40 分以上', slow, (row) => `${row.slot}(${row.minutes}分)`);
  note(`行数 < ${THIN_LINES_60MIN}（60 分枠の下限）`, thin, (row) => `${row.slot}(${row.lines}行)`);
}


function printGuide() {
  console.log(`
■ Gemini の呼び出し回数・リテイク回数（D1 には無い）
  実行ログ（GitHub Actions の「Run generation」ステップ）にだけ出ます。
    [INFO] gemini usage stage=script gemini-3.5-flash-lite:calls=8/375,tokens=...,failed=1
      → その実行でモデルごとに何回・何トークン使ったか（cap は RPD×GEMINI_QUOTA_RATIO）
    [INFO] gemini episodes=7（本編 5 + ショート 2 / 60 分）
      → 分割生成の本数（そのまま呼び出し回数の下限）
    [WARN] 会話量が不足しています lines=110/120（1/2 回目）
      → 行数・会話量の不足で作り直した（--llm-attempts 2 の 2 回目）
    [WARN] slot=... stage=retake reason=coverage
      → 音声検査から作り直した（--retake-on-audio。本番の workflow では未使用）
    [INFO] stage=proofread fixed=12 remaining=3
      → 誤字脱字の校正パス（Gemini を +1〜2 回）
    [WARN] gemini model=A → B に切り替えました
      → 503 / 429 などでモデルを切り替えた（失敗の痕跡）
  保持期間は GitHub のログ保存設定（既定 90 日）まで。恒久的に残すなら
  「枠ごとの呼び出し数を D1 に書く」変更が要ります（docs/OVERVIEW.md の
  §「Gemini の呼び出し回数（クォータ設計）」）。
`);
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    process.exit(0);
  }
  const groups = groupResults(runQuery(options));
  if (options.json) {
    console.log(JSON.stringify(Object.fromEntries(groups), null, 2));
  } else {
    printReport(groups, options);
    printGuide();
  }
} catch (err) {
  const message = String(err?.message ?? err);
  console.error(`[NG] ${message}`);
  if (/couldn't find a d1 db|not authenticated|wrangler login/i.test(message)) {
    console.error(
      '  → `npx wrangler login`（または CLOUDFLARE_API_TOKEN）と `npm run config:sync` を確認してください'
    );
  }
  process.exit(1);
}
