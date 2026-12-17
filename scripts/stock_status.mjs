#!/usr/bin/env node
/* =========================================================
 * 在庫（先読み）の状態を見る
 * ---------------------------------------------------------
 * GET /internal/stock-status（読み取り専用・D1 へ書かない）を叩いて、
 * 「いま何枠そろっていて、次に何を作るべきか」を出す。生成は始めない
 * ので、何度実行しても枠を消費しない。
 *
 *   npm run stock:status
 *   npm run stock:status -- --json
 *   npm run stock:status -- --slot 2026-12-13T15:00   … 任意の枠を「いま」とみなす
 *
 * 終了コード: 取得できなければ 1。在庫が欠けていても 0（監視用に
 * 「状態を見る」だけの道具なので、欠けは action=dispatch の行で示す）。
 * ========================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const matched = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!matched) continue;
    out[matched[1]] = matched[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const slotIndex = args.indexOf('--slot');
const slot = slotIndex >= 0 ? (args[slotIndex + 1] || '').trim() : '';

const env = { ...readEnv(), ...process.env };
const base = (env.SITE_BASE_URL || 'https://kikimimi.lifewarelab.com').replace(/\/+$/, '');
const token = (env.INTERNAL_TOKEN || '').trim();
if (!token) {
  console.error('INTERNAL_TOKEN がありません（.env か環境変数で渡してください）');
  process.exit(1);
}

const url = `${base}/internal/stock-status${slot ? `?slot=${encodeURIComponent(slot)}` : ''}`;
let res;
try {
  res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, 'user-agent': 'kiki-stock-status' },
    signal: AbortSignal.timeout(15_000),
  });
} catch (error) {
  console.error(`取得に失敗しました: ${error instanceof Error ? error.name : 'unknown'}`);
  process.exit(1);
}

const text = await res.text();
if (!res.ok) {
  console.error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  process.exit(1);
}

let data;
try {
  data = JSON.parse(text);
} catch {
  console.error(`JSON ではありません: ${text.slice(0, 300)}`);
  process.exit(1);
}

if (asJson) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

const mark = (row) =>
  row.ready
    ? 'そろっている'
    : row.retryBlocked
      ? '待ち/上限（作り直し）'
      : row.status === 'pending'
        ? '準備中'
        : 'なし';
console.log(`いまの枠 : ${data.currentSlot}（${data.now}）`);
console.log(`在庫の深さ: ${data.stockDepth} 枠 / そろっている: ${data.readyCount} 枠`);
console.log(`次に作る枠: ${data.nextSlotToBuild ?? '（不要）'} / action=${data.action}`);
// quality_blocked の自動リトライ待ち（残り時間に応じて 15〜60 分）または
// 試行回数上限の枠（欠けには数えるが自動では作り直さない）
if (Array.isArray(data.blockedSlots) && data.blockedSlots.length) {
  console.log(`作り直し待ち/上限（quality_blocked）: ${data.blockedSlots.join(', ')}`);
}
if (data.generationPaused) {
  console.log(`自動生成は停止中（解除予定: ${data.generationHoldUntil ?? '手動停止'}）`);
}
if (data.generationInProgress) {
  console.log(
    `生成中: ${data.activeSlot ?? '（不明）'}（1 本の音声作成中は次のシナリオを作らない）`
  );
}
console.log('');
console.log('枠                    台帳       枠プラン   用意');
for (const row of data.window ?? []) {
  console.log(
    `${String(row.slot).padEnd(22)}${String(row.status ?? '-').padEnd(11)}${String(
      row.planKind ?? '-'
    ).padEnd(11)}${mark(row)}`
  );
}
process.exit(0);
