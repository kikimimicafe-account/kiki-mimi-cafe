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
 *   npm run report:ai-usage                # 直近 48 枠＝24 時間（remote）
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

/** 60 分枠で確保したい行数の目安（`generate.py` の `density_target()` と同じ式。
 *  3600 / LINE_INTERVAL_MAX_SEC(5.81) = 620 行 〜 3600 / LINE_INTERVAL_MIN_SEC(5.29) = 680 行） */
const LINES_60MIN_FLOOR = Math.max(4, Math.ceil(3600 / 5.81));
const LINES_60MIN_CEILING = Math.max(LINES_60MIN_FLOOR + 10, Math.floor(3600 / 5.29));

const HELP = `使い方: node scripts/ai_usage_report.mjs [--limit N] [--local] [--json]

  --limit N   集計する枠数（既定 48 = 1 日ぶん。30 分枠）
  --local     ローカル D1 を見る（既定は --remote）
  --json      集計結果を JSON で出す
  --help      この文面`;

function parseArgs(argv) {
  const options = { limit: 48, local: false, json: false, help: false };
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
  const slots = Math.max(1, Math.min(720, Number(limit) || 48));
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
    // 行数 = 出力トークンの量。目安（60 分枠で 620〜680 行）から外れた枠を数える。
    // 1 時間の枠だけを対象にする（デバッグの短い枠・復元で混ざらないように）。
    `SELECT 'density' AS part, COUNT(*) AS slots,` +
      ` CAST(ROUND(AVG(s.line_count)) AS INTEGER) AS avg_lines,` +
      ` MIN(s.line_count) AS min_lines, MAX(s.line_count) AS max_lines,` +
      ` SUM(CASE WHEN s.line_count > ${LINES_60MIN_CEILING} THEN 1 ELSE 0 END) AS too_dense,` +
      ` SUM(CASE WHEN s.line_count < ${LINES_60MIN_FLOOR} THEN 1 ELSE 0 END) AS too_thin` +
      ` FROM broadcast_logs b JOIN slot_scripts s ON s.slot = b.slot` +
      ` WHERE s.line_count IS NOT NULL AND s.line_count > 0`,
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

  // 行数 = 出力トークンの量（Gemini の費用の 8 割）。目安から外れた枠を先に見る。
  const density = (groups.get('density') ?? [])[0] ?? {};
  if (Number(density.slots ?? 0) > 0) {
    console.log(
      `\n■ 行数（＝出力トークンの量。60 分枠の目安 ${LINES_60MIN_FLOOR}〜${LINES_60MIN_CEILING} 行）`
    );
    console.log(
      `  平均 ${num(density.avg_lines)} 行（最小 ${num(density.min_lines)} / 最大 ${num(density.max_lines)}）`
    );
    console.log(
      `  詰まりすぎ（${LINES_60MIN_CEILING} 行超） ${num(density.too_dense)} 枠 / ` +
        `薄い（${LINES_60MIN_FLOOR} 行未満） ${num(density.too_thin)} 枠`
    );
    if (Number(density.too_dense ?? 0) > 0) {
      console.log(
        '  → 詰まりすぎは出力トークンの浪費（目標の 1.25 倍以上）。base_prompt の「3〜8 秒間隔」と\n' +
          '    `[WARN] stage=density` / `[WARN] gemini chunk=... lines=... 超過` を確認'
      );
    }
  }

  // 過剰利用の目安（判断は人。ここは「見るべき枠」を絞るだけ）
  const heavy = recent.filter((row) => Number(row.attempts ?? 0) >= 3);
  const slow = recent.filter((row) => Number(row.minutes ?? 0) >= 40);
  const thin = recent.filter(
    (row) => row.lines !== null && row.lines !== undefined && Number(row.lines) < LINES_60MIN_FLOOR
  );
  const dense = recent.filter(
    (row) =>
      row.lines !== null && row.lines !== undefined && Number(row.lines) > LINES_60MIN_CEILING
  );
  console.log('\n■ 目安（気になる枠）');
  const note = (label, rows, format) =>
    console.log(`  ${label}: ${rows.length ? rows.map(format).join(', ') : 'なし'}`);
  note('attempts>=3', heavy, (row) => `${row.slot}(${row.attempts})`);
  note('所要 40 分以上', slow, (row) => `${row.slot}(${row.minutes}分)`);
  note(
    `行数 < ${LINES_60MIN_FLOOR}（60 分枠の下限）`,
    thin,
    (row) => `${row.slot}(${row.lines}行)`
  );
  note(
    `行数 > ${LINES_60MIN_CEILING}（詰まりすぎ・出力トークン増）`,
    dense,
    (row) => `${row.slot}(${row.lines}行)`
  );
}


function printGuide() {
  console.log(`
■ Gemini の呼び出し回数・リテイク回数（D1 には無い）
  実行ログ（GitHub Actions の「Run generation」ステップ）にだけ出ます。
    [INFO] gemini usage stage=script gemini-3.5-flash-lite:calls=8/375,tokens=...,failed=1
      → その実行でモデルごとに何回・何トークン使ったか（cap は RPD×GEMINI_QUOTA_RATIO）
      末尾の（calls=8/10）は 1 枠の上限（GEMINI_SLOT_MAX_CALLS）に対する使用量
    [INFO] gemini episodes=7（本編 5 + ショート 2 / 60 分）
      → 分割生成の本数（そのまま呼び出し回数の下限）
    [WARN] 会話量が不足しています lines=110/120（1/2 回目）
      → 行数・会話量の不足で作り直した（--llm-attempts 2 の 2 回目）
    [WARN] slot=... stage=retake reason=coverage
      → 音声検査から作り直した（--retake-on-audio。本番の workflow では未使用）
    [INFO] stage=proofread autofix fixed=4 dup_punct=2,wording=1,trailing_comma=1
      → AI を使わない機械修正（既定の PROOFREAD_MODE=rules・Gemini 0 回）
    [WARN] stage=proofread remaining=3（規則では直せない疑い）
      → 残った疑いの件数。AI 校正は行わない（validate の警告と読みの指摘で扱う）
    [WARN] stage=density lines=900 は目安 620〜680 行を超過
      → 詰まりすぎ（出力トークンの浪費・速舌）。base_prompt の間隔指定を確認
    [WARN] base_prompt が旧テンプレートです
      → D1 に seed/update_base_prompt.sql が未適用（行数・話題・属性が旧仕様のまま）
    [WARN] gemini model=A → B に切り替えました
      → 503 / 429 などでモデルを切り替えた（失敗の痕跡）
  ローカルで LLM_BACKEND=ollama にしたときは、宛先が変わるだけでログの形は同じです
  （モデル名が ollama:qwen2.5:7b:calls=... になり、行頭は [INFO] ollama usage になる。
  無料枠の cap は付かない）。
  保持期間は GitHub のログ保存設定（既定 90 日）まで。恒久的に残すなら
  「枠ごとの呼び出し数を D1 に書く」変更が要ります（docs/OVERVIEW.md の
  §「Gemini の呼び出し回数（クォータ設計）」）。

■ 呼び出し回数（＝無料枠の RPD）を減らす設定
  GENERATION_SEGMENT_MINUTES=30  … 本編 4 回 → 2 回（60 分枠。入力トークンも半減）
  GENERATION_SHORTS=1            … ショート 2 本 → 1 本（-1 回）。0 で無し
  PROOFREAD_MODE=rules           … 既定。AI を使わず機械で直す（0 回）。off で機械修正もしない
  GEMINI_SLOT_MAX_CALLS=8        … 1 枠の上限。超えたら小話の穴埋めを飛ばす（既定 16）
  GEMINI_SHORT_FILL_MAX=0        … 2 分以上の隙間の埋め直しを止める（-0〜3 回）
  既定は「生成だけに Gemini を使う」（本編 + ショート + 小話）。
  GitHub の Variables で上書きできる。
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
