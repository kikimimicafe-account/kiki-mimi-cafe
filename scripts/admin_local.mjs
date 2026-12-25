#!/usr/bin/env node
/* =========================================================
 * 運用コンソールのローカル配信（admin_local.mjs）
 * ---------------------------------------------------------
 * `/admin` は **ローカル専用**。公開サイト（public/）には置かない。
 * このスクリプトが 127.0.0.1 だけで配り、`/internal/*` は
 * 本番（または ADMIN_UPSTREAM）へ中継する。
 *
 *   ・画面     : tools/admin/admin.html（＋ tools/admin/admin.js）
 *   ・共通 JS  : public/js/notice-time.js
 *   ・本番 API : https://<PRODUCTION_HOST>/internal/*（Bearer はサーバー側で付ける）
 *
 * 守り（ローカルでも緩めない）:
 *   1) 127.0.0.1 にだけ bind（LAN から届かない）
 *   2) Host ヘッダがループバック以外なら 421（DNS リバインディング対策）
 *   3) Origin が別オリジンなら 403（他サイトのページから叩かせない）
 *   4) OPTIONS（プリフライト）は 405・Access-Control-* は一切返さない
 *   5) 中継するのは `/internal/*` だけ（オープンプロキシにしない）
 *   6) トークンは .dev.vars / .env から読み、画面（HTML/JS）には出さない
 *      ※ 画面が Authorization を付けた場合はそちらを優先（手元の別トークンで試せる）
 *   7) デバッグ（収録）の台本生成とボイスオーバーだけは手元の Python を起こす
 *      （`POST /local/debug/scenario` / `POST /local/debug/voice`）。
 *      VOICEVOX と Gemini の鍵はこの端末にしか無いため、中継はしない。
 *      台本の生成は `.env` の**開発用キー**（`GEMINI_API_KEY_DEV` → `GEMINI_API_KEY`）で走る。
 *      `prompt` を渡すと D1 の base_prompt を使わず、その本文（直置き）で作る。
 *      作った台本と音声は本番と別系統（R2 の debug/）へ置かれ、D1 は触らない。
 *   8) `/local/status` は「読めているか・どこから読んだか」だけを返す
 *      （画面は伏字＝•••••••• と読み込み元を出す。値・桁数は渡さない）
 *      ＋ 画面の「デバッグ」タブが別ウィンドウで開く**起動先**（中継先のオリジン）
 *      ＋ デバッグの台本生成に使う**開発用キーの名前**（値は渡さない）
 *   9) 台本を書かせる AI の切り替え（`GET /local/llm` / `POST /local/llm`）。
 *      `.env` の**目印の間の 2 行だけ**を書き換える（鍵・URL・コメントには触らない）。
 *      書けるのは `gemini` / `ollama` とモデル名だけで、任意の環境変数は書かせない。
 *      `scripts/generate.py` と `scripts/debug_track.py` が同じ `.env` を読むので、
 *      画面で切り替えると**手元の作り溜め（generate.py）にもそのまま効く**。
 *  10) 配信キューの「作成」（`POST /local/generate`）だけは GitHub Actions を起こす。
 *      `hourly-generate.yml` に `slot` を渡して 1 本だけ生成させる（在庫の判定はしない）。
 *      使うのは `.env` / `.dev.vars` の `GITHUB_DISPATCH_TOKEN`
 *      （Fine-grained PAT / 対象リポジトリ / Actions: Read and write）。
 *      値は画面へ返さない（`/local/status` は「設定済みか」とリポジトリ名だけ）。
 *      自動生成の停止中はワークフロー側（`should_skip_generation.py`）がスキップする。
 *
 *   npm run admin:local          # admin.bat からも起動できる
 *   node scripts/admin_local.mjs --port 8790
 * ========================================================= */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 既定ポート（`wrangler pages dev` の 8788 とは分ける） */
export const DEFAULT_PORT = 8789;
const BIND_HOST = '127.0.0.1';
const MAX_PROXY_BYTES = 1024 * 1024;
/** 台本テキスト（POST の本文）の上限。台本 1 本は数百 KB で足りる */
const MAX_DEBUG_BODY_BYTES = 2 * 1024 * 1024;
/** 直置きプロンプトの上限（文字）。D1 の base_prompt（約 3,000 字）の 10 倍以上あれば足りる */
const MAX_DEBUG_PROMPT_CHARS = 40_000;
/** 自作シナリオ（下敷きの台本）の上限（文字）。直置きプロンプトと同じ */
const MAX_DEBUG_DRAFT_CHARS = 40_000;
/** キャストの指定（話者 id）の形。`characters.id` と同じ規則 */
const CAST_ID_PATTERN = /^[a-z0-9_]{1,40}$/;
/** キャストの上限（プレイヤーの 2 行 2 列に合わせる） */
const MAX_DEBUG_CAST = 4;
/** 台本生成・ボイスオーバーの待ち時間（Gemini + VOICEVOX で数分かかる） */
const DEBUG_RUN_TIMEOUT_MS = 15 * 60 * 1000;
/** 画面に返すログの末尾（失敗したときの手がかり） */
const DEBUG_LOG_TAIL = 4000;
const PROXY_TIMEOUT_MS = 20_000;
/** 「作成」の本文（`{slot}` だけ）の上限 */
const MAX_GENERATE_BODY_BYTES = 8 * 1024;
/** 同じ回の二度押し（連打）を止める時間 */
const DISPATCH_DEDUPE_MS = 30 * 1000;
/** 「作成」で起こす GitHub Actions（`hourly-generate.yml` の workflow_dispatch） */
const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const GITHUB_USER_AGENT = 'kiki-mimi-cafe-admin-local';
/** 既定のリポジトリ・ワークフロー・ブランチ（worker の wrangler.toml と同じ） */
const DEFAULT_GITHUB_REPO = 'kikimimicafe-account/kiki-mimi-cafe';
const DEFAULT_GITHUB_WORKFLOW = 'hourly-generate.yml';
const DEFAULT_GITHUB_REF = 'main';
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_WORKFLOW_PATTERN = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const GITHUB_REF_PATTERN = /^[A-Za-z0-9_./-]+$/;
/** JST の回キー（`YYYY-MM-DDTHH:MM`・分単位） */
const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;
/** 予約・生成を受け付ける上限（API の 31 日と揃える） */
const SLOT_MAX_AHEAD_MS = 31 * 24 * 60 * 60 * 1000;

/** 画面の URL（末尾スラッシュ・拡張子あり・なし） */
const ADMIN_PATHS = new Set(['/', '/admin', '/admin/', '/admin.html']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** ローカルでも画面の CSP は公開時と同じ厳しさで配る（外部オリジン禁止） */
const ADMIN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': ADMIN_CSP,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-robots-tag': 'noindex, nofollow',
};

const JS_HEADERS = {
  'content-type': 'text/javascript; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/* ---------------------------------------------------------
 * 設定（.dev.vars / .env / wrangler.toml）
 * ------------------------------------------------------- */

/** `KEY=VALUE` のファイルを読む（無ければ空） */
function parseEnvFile(file) {
  const values = new Map();
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const matched = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!matched) continue;
    values.set(matched[1], matched[2].trim().replace(/^["']|["']$/g, ''));
  }
  return values;
}

/**
 * 中継先とトークンを決める。
 * 優先順: 環境変数 > .dev.vars > .env。トークンの値を画面へ渡すことはない。
 */
export function readLocalConfig({ root = ROOT, env = process.env } = {}) {
  const devVars = parseEnvFile(path.join(root, '.dev.vars'));
  const dotEnv = parseEnvFile(path.join(root, '.env'));
  const pick = (key) => {
    const fromEnv = String(env[key] ?? '').trim();
    if (fromEnv) return { value: fromEnv, source: '環境変数' };
    const fromDevVars = (devVars.get(key) || '').trim();
    if (fromDevVars) return { value: fromDevVars, source: '.dev.vars' };
    const fromDotEnv = (dotEnv.get(key) || '').trim();
    if (fromDotEnv) return { value: fromDotEnv, source: '.env' };
    return { value: '', source: '' };
  };

  const token = pick('INTERNAL_TOKEN');
  const explicitUpstream = pick('ADMIN_UPSTREAM');
  // デバッグの台本生成に使う**開発用**キーの名前（値は返さない）。
  // `scripts/debug_track.py` と同じ出どころ（環境変数 > .env）だけを見る
  // （`.dev.vars` は Pages 用なので、Python 側は読まない）。
  const pickGemini = (key) => {
    if (String(env[key] ?? '').trim()) return true;
    return Boolean((dotEnv.get(key) || '').trim());
  };
  const debugGeminiKey = pickGemini('GEMINI_API_KEY_DEV')
    ? 'GEMINI_API_KEY_DEV'
    : pickGemini('GEMINI_API_KEY')
      ? 'GEMINI_API_KEY'
      : '';

  // デバッグの台本生成が**設定を読みに行く先**（`scripts/debug_track.py` の `open_api` と同じ順）:
  // `DEBUG_SITE_BASE_URL`（手元の dev）→ `SITE_BASE_URL`（本番）。`.dev.vars` は見ない
  // （Python 側も `.env` しか読まない）。URL は秘密ではないので画面に出してよい。
  const envOrDot = (key) => String(env[key] ?? '').trim() || (dotEnv.get(key) || '').trim();
  const debugSiteBaseUrl = (envOrDot('DEBUG_SITE_BASE_URL') || envOrDot('SITE_BASE_URL')).replace(/\/+$/, '');
  const debugSiteLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(debugSiteBaseUrl);

  let productionHost = pick('PRODUCTION_HOST').value;
  if (!productionHost) {
    try {
      const toml = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
      const matched = /^\s*PRODUCTION_HOST\s*=\s*"([^"]+)"/m.exec(toml);
      if (matched) productionHost = matched[1].trim();
    } catch {
      /* wrangler.toml は生成物なので無くてもよい */
    }
  }
  if (!productionHost) productionHost = 'kikimimi.lifewarelab.com';

  // 配信キューの「作成」が起こす GitHub Actions の設定（値は画面へ返さない）。
  // トークンは Fine-grained PAT（対象リポジトリ / Actions: Read and write）。
  const githubToken = pick('GITHUB_DISPATCH_TOKEN');
  const githubRepo = pick('GITHUB_REPO').value || DEFAULT_GITHUB_REPO;
  const githubWorkflow = pick('GITHUB_WORKFLOW').value || DEFAULT_GITHUB_WORKFLOW;
  const githubRef = pick('GITHUB_REF').value || DEFAULT_GITHUB_REF;

  const port = Number(env.ADMIN_LOCAL_PORT || 0) || DEFAULT_PORT;
  return {
    token: token.value,
    tokenSource: token.source,
    upstream: (explicitUpstream.value || `https://${productionHost}`).replace(/\/+$/, ''),
    upstreamSource: explicitUpstream.value ? explicitUpstream.source : 'PRODUCTION_HOST',
    productionHost,
    port,
    // 画面に出すのは「どのキーで走るか」の名前だけ（値・桁数は渡さない）
    debugGeminiKey,
    // デバッグの台本生成が設定を読みに行く先（URL だけ。トークンは返さない）
    debugSiteBaseUrl,
    debugSiteLocal,
    // 配信キューの「作成」（`POST /local/generate`）用。トークンの値は返さない
    githubDispatchToken: githubToken.value,
    githubDispatchSource: githubToken.source,
    githubRepo,
    githubWorkflow,
    githubRef,
  };
}

/* ---------------------------------------------------------
 * 判定ヘルパー（テスト対象）
 * ------------------------------------------------------- */

/** `Host: 127.0.0.1:8790` のようなヘッダから hostname を取り出す */
export function hostnameOf(hostHeader) {
  const value = String(hostHeader || '').trim();
  if (!value) return '';
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** ループバックのホスト名か（Host ヘッダの検証に使う） */
export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(String(hostname || '').toLowerCase());
}

/** ループバックの接続元か（bind 済みだが念のため二重に確認） */
export function isLoopbackAddress(address) {
  const value = String(address || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

/**
 * 画面に「ローカル中継モード」の印を差し込む。
 * admin.js は `global.ADMIN_LOCAL_PROXY` を見て、トークン欄を空のまま接続する。
 */
export function injectProxyFlag(html) {
  const source = String(html || '');
  if (source.includes('/js/local-proxy.js')) return source;
  const adminScript = /<script src="\.\/js\/admin\.js[^"]*"><\/script>/;
  if (!adminScript.test(source)) return source;
  const flag = '<script src="./js/local-proxy.js"></script>';
  return source.replace(adminScript, (tag) => `${flag}\n  ${tag}`);
}

/**
 * JST の回キー `YYYY-MM-DDTHH:MM` → epoch ms。読めなければ null。
 * 端末のタイムゾーンは使わない（`18:00` は常に JST の 18:00）。
 */
export function slotStartMs(value) {
  const matched = SLOT_PATTERN.exec(String(value ?? '').trim());
  if (!matched) return null;
  const [, year, month, day, hour, minute] = matched.map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute) - 9 * 60 * 60 * 1000;
  // 2 月 31 日のような繰り上がりを弾く（JST の壁時計に戻して一致を見る）
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  if (jst.getUTCFullYear() !== year || jst.getUTCMonth() !== month - 1 || jst.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

/**
 * 配信キューの「作成」から受けた回キーを検証する。
 * 過去の分（いまの分より前）は作り直せない・31 日より先も受け付けない。
 * 配信は 30 分の枠で区切らないので、いまの分は受け付ける。
 */
export function validateGenerateSlot(slot, nowMs = Date.now()) {
  const value = String(slot ?? '').trim();
  const startMs = slotStartMs(value);
  if (startMs === null) return { ok: false, error: 'invalid_slot' };
  const minuteMs = Math.floor(nowMs / 60000) * 60000;
  if (startMs < minuteMs) return { ok: false, error: 'slot_in_past' };
  if (startMs - nowMs > SLOT_MAX_AHEAD_MS) return { ok: false, error: 'slot_too_far' };
  return { ok: true, slot: value, startMs };
}

/**
 * GitHub API のパスに埋める値（リポジトリ・ワークフロー・ブランチ）を検証する。
 * 壊れた値（空白・スラッシュの混入）で別のリポジトリを叩かないよう、形を確かめる。
 */
export function resolveGithubTarget(config = {}) {
  const repo = String(config.githubRepo ?? '').trim() || DEFAULT_GITHUB_REPO;
  const workflow = String(config.githubWorkflow ?? '').trim() || DEFAULT_GITHUB_WORKFLOW;
  const ref = String(config.githubRef ?? '').trim() || DEFAULT_GITHUB_REF;
  if (!GITHUB_REPO_PATTERN.test(repo)) return null;
  if (!GITHUB_WORKFLOW_PATTERN.test(workflow)) return null;
  if (!GITHUB_REF_PATTERN.test(ref)) return null;
  return { repo, workflow, ref };
}

/**
 * `POST /local/generate` が GitHub へ送るリクエスト（`hourly-generate.yml` の
 * workflow_dispatch・`slot` 付き）。トークンはヘッダにだけ入れる
 * （URL・本文・ログには出さない）。
 */
export function buildGithubDispatch(config = {}, slot) {
  const target = resolveGithubTarget(config);
  if (!target) return { ok: false, error: 'github_config_invalid' };
  const token = String(config.githubDispatchToken ?? '').trim();
  if (!token) return { ok: false, error: 'github_token_missing' };
  return {
    ok: true,
    slot,
    url: `${GITHUB_API}/repos/${target.repo}/actions/workflows/${target.workflow}/dispatches`,
    init: {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': GITHUB_USER_AGENT,
      },
      body: JSON.stringify({ ref: target.ref, inputs: { slot } }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    },
  };
}

/* ---------------------------------------------------------
 * HTTP の小物
 * ------------------------------------------------------- */

function send(req, res, status, headers, body) {
  const payload =
    body === undefined || body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), 'utf8');
  res.writeHead(status, { 'content-length': payload.length, ...headers });
  if (req.method === 'HEAD') res.end();
  else res.end(payload);
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('payload_too_large'), { code: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

function allowedOrigins(port) {
  return new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
}

function openBrowser(url) {
  const command =
    process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 開けなくても URL は表示しているので手で開ける */
  }
}

/**
 * 手元の Python を 1 回だけ走らせる（デバッグの台本生成・ボイスオーバー用）。
 *
 * 標準出力・標準エラーをまとめて返す（画面に出すのは末尾だけ）。
 * 15 分で終わらなければ止める（VOICEVOX が落ちていると待ち続けるため）。
 */
export function runPython(root, args, timeoutMs) {
  return new Promise((resolve) => {
    const binary = String(process.env.PYTHON || '').trim() || (process.platform === 'win32' ? 'python' : 'python3');
    let output = '';
    let timedOut = false;
    let settled = false;
    let child;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    };
    let timer;
    try {
      child = spawn(binary, args, {
        cwd: root,
        windowsHide: true,
        // Windows の既定（cp932）のままだと、画面（UTF-8）に混ざって日本語が化ける
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
      });
    } catch (error) {
      return resolve({
        code: -1,
        output: `Python を起動できませんでした（${binary}）: ${error && error.message ? error.message : error}`,
        timedOut: false,
      });
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* 既に終わっていれば何もしない */
      }
    }, Math.max(1000, Number(timeoutMs) || 0));
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.on('data', (chunk) => {
        // ログは末尾だけ使うので、伸び続けないよう切り詰める
        output += chunk.toString('utf8');
        if (output.length > 200_000) output = output.slice(-100_000);
      });
    }
    child.on('error', (error) => {
      output += `\nPython を起動できませんでした（${binary}）: ${error && error.message ? error.message : error}`;
      finish(-1);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));
  });
}

/** 画面に返すログの末尾（長すぎるログで画面を埋めない） */
export function tailText(text, limit) {
  const value = String(text || '');
  return value.length <= limit ? value : `…${value.slice(-limit)}`;
}

/**
 * 画面から来たキャストの指定（`cast`）を話者 id の並びにする。
 *
 * 配列（チェックボックス）でもカンマ区切り（手入力）でも受ける。空なら `[]`、
 * 形が違う id・4 人を超えるときは `null`（呼び出し側が 400 `invalid_cast` にする）。
 */
export function normalizeDebugCast(value) {
  const raw = Array.isArray(value)
    ? value.map((item) => String(item ?? '').trim())
    : typeof value === 'string'
      ? value.split(/[,、\s]+/).map((item) => item.trim())
      : [];
  const ids = [];
  for (const id of raw) {
    if (!id) continue;
    if (!CAST_ID_PATTERN.test(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_DEBUG_CAST) return null;
  return ids;
}

/**
 * デバッグの実行（`scripts/debug_track.py`）の引数を組み立てる。
 *
 * 画面からは `{minutes, members, cast, theme, prompt, withTimeline, queue, queueLines, customScenario, scenarioMode}`（台本の生成）か
 * `{text}`（ボイスオーバー）を受け取る。`scenarioMode` が `verbatim` のときは
 * 自作シナリオを一字一句そのまま本番用の台本にする（`--scenario-mode verbatim`）。
 * **直置きのプロンプト・台本テキスト・自作シナリオはファイルで渡す**
 * （コマンドライン長の上限を踏まない）。書き出しは呼び出し側が行う。
 *
 * 戻り値: `{ ok, mode, args, files }`（`files` は `{ path, text }` の並び）。
 * 入力が足りないときは `{ ok: false, error }`（HTTP の 400 に対応）を返す。
 */
export function buildDebugArgs(options = {}) {
  const mode = options.mode === 'voice' ? 'voice' : 'scenario';
  const payload =
    options.payload && typeof options.payload === 'object' && !Array.isArray(options.payload)
      ? options.payload
      : {};
  const scriptPath = String(options.scriptPath || path.join(ROOT, 'scripts', 'debug_track.py'));
  const jsonOut = String(options.jsonOut || '');
  const args = [scriptPath, mode];
  if (jsonOut) args.push('--json-out', jsonOut);
  const files = [];

  if (mode === 'voice') {
    const text = typeof payload.text === 'string' ? payload.text : '';
    const textPath = String(options.textPath || '');
    if (!text.trim() || !textPath) {
      return { ok: false, error: 'missing_text', mode, args: [], files: [] };
    }
    files.push({ path: textPath, text });
    args.push('--text-file', textPath);
    return { ok: true, mode, args, files };
  }

  const minutes = Number(payload.minutes);
  if (Number.isFinite(minutes) && minutes > 0) {
    args.push('--minutes', String(Math.round(minutes)));
  }
  const members = Number(payload.members);
  if (Number.isInteger(members) && members >= 2 && members <= 4) {
    args.push('--members', String(members));
  }
  // キャストの指定（画面のチェックボックス）。人数より優先する（API 側も同じ）。
  const cast = normalizeDebugCast(payload.cast);
  if (cast === null) return { ok: false, error: 'invalid_cast', mode, args: [], files: [] };
  if (cast.length) args.push('--cast', cast.join(','));
  if (typeof payload.theme === 'string' && payload.theme.trim()) {
    args.push('--theme', payload.theme.trim().slice(0, 120));
  }
  // 完全キュー型（時間指定なし）: 画面でチェックしたときだけ渡す（既定 OFF = 本番と同じ）。
  if (payload.queue === true) {
    args.push('--queue');
    const queueLines = Number(payload.queueLines);
    if (Number.isInteger(queueLines) && queueLines >= 40 && queueLines <= 500) {
      args.push('--queue-lines', String(queueLines));
    }
  }

  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const promptPath = String(options.promptPath || '');
  if (prompt.trim()) {
    if (!promptPath) return { ok: false, error: 'prompt_path_missing', mode, args: [], files: [] };
    files.push({ path: promptPath, text: prompt.slice(0, MAX_DEBUG_PROMPT_CHARS) });
    args.push('--prompt-file', promptPath);
    // 本番と同じ補足（行数・タイムコード）は**既定で足す**（`--prompt-timeline` が既定）。
    // 画面でチェックを外したときだけ `--no-prompt-timeline` を渡す。
    if (payload.withTimeline !== true) args.push('--no-prompt-timeline');
  }

  // 自作シナリオの使い方。`draft`（既定）は下敷きにして書き直す。
  // `verbatim` は一字一句そのまま本番用の台本にする（AI を使わない）。
  const rawScenarioMode =
    typeof payload.scenarioMode === 'string' ? payload.scenarioMode.trim().toLowerCase() : '';
  if (rawScenarioMode && !['draft', 'verbatim'].includes(rawScenarioMode)) {
    return { ok: false, error: 'invalid_scenario_mode', mode, args: [], files: [] };
  }
  const scenarioMode = rawScenarioMode === 'verbatim' ? 'verbatim' : 'draft';

  // 自作シナリオ（台本欄の内容を下敷きにして書き直す）。プロンプトと同じくファイルで渡す。
  const customScenario =
    typeof payload.customScenario === 'string' ? payload.customScenario.trim() : '';
  if (scenarioMode === 'verbatim' && !customScenario) {
    // そのままモードは台本そのものが要る（下敷きが無ければ作れない）
    return { ok: false, error: 'missing_scenario', mode, args: [], files: [] };
  }
  if (customScenario) {
    const draftPath = String(options.draftPath || '');
    if (!draftPath) return { ok: false, error: 'draft_path_missing', mode, args: [], files: [] };
    files.push({ path: draftPath, text: customScenario.slice(0, MAX_DEBUG_DRAFT_CHARS) });
    args.push('--scenario-file', draftPath);
    if (scenarioMode === 'verbatim') args.push('--scenario-mode', 'verbatim');
  }
  return { ok: true, mode, args, files };
}

/* ---------------------------------------------------------
 * 生成の宛先（Gemini / ローカルの Ollama）
 * -------------------------------------------------------
 * 台本を書かせる AI の切り替えは `.env` に置く。`scripts/generate.py` も
 * `scripts/debug_track.py` も同じ `.env` を読むので、画面で切り替えると
 * **手元の作り溜めにも同じように効く**（宛先が増えるだけで後工程は変わらない）。
 *
 *   LLM_BACKEND=gemini|ollama
 *   OLLAMA_MODEL=qwen2.5:7b
 *
 * 画面からは `GET /local/llm`（いまの設定＋Ollama のモデル一覧）と
 * `POST /local/llm`（保存）だけを使う。書くのは目印の間の 2 行だけで、
 * 鍵・URL・コメントには触らない。
 * ------------------------------------------------------- */

/** 既定（`scripts/generate.py` の `OLLAMA_DEFAULT_URL` / `OLLAMA_DEFAULT_MODEL` と同じ） */
export const LLM_OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';
export const LLM_OLLAMA_DEFAULT_MODEL = 'qwen2.5:7b';
/** 書き換えてよい範囲の目印（この 2 行の間だけを画面が上書きする） */
export const LLM_BLOCK_START = '# >>> 運用コンソール: 生成の宛先（この行と下の END の間は画面が書き換えます）';
export const LLM_BLOCK_END = '# <<< 運用コンソール: 生成の宛先';
/** `LLM_BACKEND` に書ける値（エイリアスも受ける。`scripts/generate.py` と同じ） */
const LLM_BACKENDS = new Set(['gemini', 'google', 'cloud', 'ollama', 'local', 'localhost']);
/** モデル名に使える文字（`qwen2.5:7b` / `hf.co/user/repo:Q4_K_M` など） */
const LLM_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,79}$/;

/** `LLM_BACKEND` の値を `gemini` / `ollama` に寄せる（未知は gemini） */
export function normalizeLlmBackend(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'ollama' || text === 'local' || text === 'localhost' ? 'ollama' : 'gemini';
}

/** Ollama の URL を `<base>/api/tags` を組み立てられる形へ（末尾の `/` と `/api` を落とす） */
export function ollamaBaseUrl(value) {
  const raw = String(value ?? '').trim() || LLM_OLLAMA_DEFAULT_URL;
  const trimmed = raw.replace(/\/+$/, '');
  const base = trimmed.endsWith('/api') ? trimmed.slice(0, -'/api'.length) : trimmed;
  return base || LLM_OLLAMA_DEFAULT_URL;
}

/**
 * いまの宛先を読む（環境変数 > .env > 既定。`scripts/generate.py` と同じ順）。
 *
 * 戻り値の `*Locked` は「環境変数が勝っているので画面の保存が効かない」の印
 * （プロセス環境変数は `.env` より強いため、書いても反映されないことを画面に出す）。
 */
export function readLlmSettings({ root = ROOT, env = process.env } = {}) {
  const dotEnv = parseEnvFile(path.join(root, '.env'));
  const pick = (key, fallback = '') => {
    const fromEnv = String(env[key] ?? '').trim();
    if (fromEnv) return { value: fromEnv, source: '環境変数' };
    const fromDotEnv = (dotEnv.get(key) || '').trim();
    if (fromDotEnv) return { value: fromDotEnv, source: '.env' };
    return { value: fallback, source: '既定' };
  };
  const backend = pick('LLM_BACKEND', 'gemini');
  const ollamaModel = pick('OLLAMA_MODEL', LLM_OLLAMA_DEFAULT_MODEL);
  const geminiModel = pick('GEMINI_MODEL');
  return {
    backend: normalizeLlmBackend(backend.value),
    backendSource: backend.source,
    backendLocked: backend.source === '環境変数',
    ollamaModel: ollamaModel.value,
    ollamaModelSource: ollamaModel.source,
    ollamaModelLocked: ollamaModel.source === '環境変数',
    geminiModel: geminiModel.value,
    url: ollamaBaseUrl(pick('OLLAMA_URL').value),
  };
}

/** `POST /local/llm` の本文を検証する（書く前に必ず通す） */
export function validateLlmChoice(input = {}) {
  const rawBackend = String((input && input.backend) ?? '').trim().toLowerCase();
  if (rawBackend && !LLM_BACKENDS.has(rawBackend)) {
    return { ok: false, error: 'unknown_backend' };
  }
  const model = String((input && input.model) ?? '').trim() || LLM_OLLAMA_DEFAULT_MODEL;
  if (!LLM_MODEL_PATTERN.test(model)) {
    return { ok: false, error: 'invalid_model' };
  }
  return { ok: true, backend: normalizeLlmBackend(rawBackend), model };
}

/**
 * `.env` の本文に「宛先ブロック」を書き込んだ文字列を返す（書き込みはしない）。
 *
 * ・目印（START/END）の間だけを差し替える（無ければ末尾に足す）
 * ・目印の外にある `LLM_BACKEND=` / `OLLAMA_MODEL=` の**活きた行**は取り除く
 *   （同じキーが 2 つあると、どちらが効くか分からなくなる）
 * ・改行コードは元のファイルに合わせる（空なら LF）
 */
export function applyLlmBlock(text, choice = {}) {
  const source = String(text ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const kept = [];
  // 元のブロックの位置（kept 上の位置）。無ければ null＝末尾に足す。
  let insertAt = null;
  let inside = false;
  for (const line of source.length ? source.split(/\r?\n/) : []) {
    const trimmed = line.trim();
    if (trimmed === LLM_BLOCK_START) {
      if (insertAt === null) insertAt = kept.length;
      inside = true;
      continue;
    }
    if (trimmed === LLM_BLOCK_END) {
      inside = false;
      continue;
    }
    if (inside) continue;
    if (/^(export\s+)?(LLM_BACKEND|OLLAMA_MODEL)\s*=/.test(trimmed)) continue;
    kept.push(line);
  }
  // 末尾の空行は落としてから足す（何度保存しても同じ形）
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  const block = [
    LLM_BLOCK_START,
    `LLM_BACKEND=${normalizeLlmBackend(choice.backend)}`,
    `OLLAMA_MODEL=${String(choice.model || LLM_OLLAMA_DEFAULT_MODEL).trim()}`,
    LLM_BLOCK_END,
  ];
  // ブロックがあった位置で置き換える（目印の外の行は 1 文字も動かさない）
  if (insertAt !== null) {
    const at = Math.min(insertAt, kept.length);
    return kept.slice(0, at).concat(block, kept.slice(at)).join(eol) + eol;
  }
  // ブロックが無かったときだけ末尾へ（空 1 行を挟む）
  return kept.concat(kept.length ? [''] : [], block).join(eol) + eol;
}

/**
 * いまの宛先＋Ollama のモデル一覧（`GET /local/llm`）。
 * Ollama に繋がらなくても 200 で返す（画面は「起動してください」と案内する）。
 */
export async function readLlmStatus({
  root = ROOT,
  env = process.env,
  fetchImpl,
  timeoutMs = 1500,
} = {}) {
  const settings = readLlmSettings({ root, env });
  const status = {
    ok: true,
    envFile: '.env',
    backend: settings.backend,
    backendSource: settings.backendSource,
    backendLocked: settings.backendLocked,
    ollamaUrl: settings.url,
    ollamaModel: settings.ollamaModel,
    ollamaModelSource: settings.ollamaModelSource,
    ollamaModelLocked: settings.ollamaModelLocked,
    geminiModel: settings.geminiModel,
    // 画面の選択肢（インストール済みのモデル）。届かなければ空のまま
    ollama: { reachable: false, models: [], modelPresent: false, detail: '' },
  };
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    status.ollama.detail = 'fetch_unavailable';
    return status;
  }
  try {
    const response = await doFetch(`${settings.url}/api/tags`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(200, Number(timeoutMs) || 1500)),
    });
    if (!response || !response.ok) {
      status.ollama.detail = `http_${response ? response.status : 0}`;
      return status;
    }
    const data = await response.json().catch(() => null);
    const models = Array.isArray(data && data.models) ? data.models : [];
    status.ollama.reachable = true;
    status.ollama.models = models
      .map((item) => ({
        name: String((item && item.name) || '').trim(),
        size: Number((item && item.size) || 0),
        parameterSize: String((item && item.details && item.details.parameter_size) || '').trim(),
      }))
      .filter((item) => item.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    status.ollama.modelPresent = status.ollama.models.some((item) => item.name === settings.ollamaModel);
  } catch (error) {
    status.ollama.detail = error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable';
  }
  return status;
}

/**
 * `.env` の宛先ブロックを書き換える（`POST /local/llm`）。
 * 失敗しても投げずに `{ ok: false, error }` を返す（画面が理由を出せるように）。
 */
export function saveLlmSettings({ root = ROOT, env = process.env, backend, model } = {}) {
  const choice = validateLlmChoice({ backend, model });
  if (!choice.ok) return { ok: false, error: choice.error };
  const file = path.join(root, '.env');
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = ''; // まだ無ければ作る（.env.example をコピーしていない環境でも切り替えられる）
  }
  try {
    fs.writeFileSync(file, applyLlmBlock(current, choice), 'utf8');
  } catch (error) {
    return { ok: false, error: 'write_failed', detail: String((error && error.message) || error) };
  }
  const settings = readLlmSettings({ root, env });
  return {
    ok: true,
    saved: true,
    // 環境変数が勝っていると、保存しても効かない（画面で気づけるようにする）
    note: settings.backendLocked ? 'env_backend' : settings.ollamaModelLocked ? 'env_model' : '',
  };
}

/* ---------------------------------------------------------
 * サーバー
 * ------------------------------------------------------- */

/**
 * ローカル専用サーバーを起動する。
 * テストからも使えるよう、`port: 0` で空きポートを取れる。
 */
export async function startAdminServer(options = {}) {
  const root = options.root || ROOT;
  const config = options.config || readLocalConfig({ root });
  const upstream = String(options.upstream ?? config.upstream ?? '').replace(/\/+$/, '');
  const hasOptionToken = typeof options.token === 'string';
  const optionToken = hasOptionToken ? options.token.trim() : '';
  const token = hasOptionToken ? optionToken : String(config.token ?? '');
  /** 画面に出す「読み込み元」（値そのものは出さない。`/local/status` 専用） */
  const tokenSource = token ? (hasOptionToken ? '起動オプション' : String(config.tokenSource || 'サーバー側')) : '';
  const log = typeof options.log === 'function' ? options.log : () => {};
  /** `/local/llm` が読む環境変数と Ollama の疎通（テストから差し替えられる） */
  const llmEnv = options.llmEnv && typeof options.llmEnv === 'object' ? options.llmEnv : process.env;
  const llmFetch = typeof options.llmFetch === 'function' ? options.llmFetch : undefined;
  /**
   * 配信キューの「作成」: GitHub Actions を起こすトークンと fetch。
   * テストから差し替えられる（実ネットワークに出ない）。
   */
  const hasOptionGithubToken = typeof options.githubToken === 'string';
  const githubToken = hasOptionGithubToken
    ? options.githubToken.trim()
    : String(config.githubDispatchToken ?? '').trim();
  const dispatchFetch = typeof options.dispatchFetch === 'function' ? options.dispatchFetch : fetch;
  const githubTarget = resolveGithubTarget(config);
  /** 同じ枠の二度押し（30 秒以内）を 429 にする。成功したときだけ記録する */
  const recentDispatches = new Map();
  const requestedPort = Number.isInteger(options.port)
    ? options.port
    : Number(config.port || DEFAULT_PORT);

  let boundPort = 0;
  let origins = new Set();

  async function handle(req, res) {
    // 1) 接続元はループバックだけ
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      return sendJson(res, 403, { ok: false, error: 'local_only' });
    }
    // 2) Host ヘッダ（DNS リバインディングで別ドメインから叩かれるのを防ぐ）
    if (!isLoopbackHostname(hostnameOf(req.headers.host))) {
      return sendJson(res, 421, { ok: false, error: 'host_not_allowed' });
    }
    // 3) Origin（他サイトのページからの読み書きを拒む）
    const origin = String(req.headers.origin || '');
    if (origin && !origins.has(origin)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
    }
    // 4) プリフライトは受けない（CORS を返さない前提を崩さない）
    if (req.method === 'OPTIONS') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD, POST' });
    }
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD, POST' });
    }

    const url = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort}`);

    // 5) 中継は /internal/* だけ（任意の URL を代理しない）
    if (url.pathname.startsWith('/internal/')) {
      return proxy(req, res, url);
    }

    // 5a) デバッグ（収録）用のローカル実行
    //     VOICEVOX / Gemini の鍵は手元にしかないので、この 2 つだけ Python を起こす。
    if (url.pathname === '/local/debug/scenario' || url.pathname === '/local/debug/voice') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' });
      }
      return runDebugScript(req, res, url);
    }

    // 5a-2) 生成の宛先（Gemini / ローカルの Ollama）。`.env` の目印の間だけを書き換える
    if (url.pathname === '/local/llm') {
      if (req.method === 'POST') return saveLlmChoice(req, res);
      return sendJson(res, 200, await readLlmStatus({ root, env: llmEnv, fetchImpl: llmFetch }));
    }

    // 5a-3) 配信キューの「作成」: GitHub Actions（hourly-generate.yml）を 1 本だけ起こす
    if (url.pathname === '/local/generate') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' });
      }
      return runGenerate(req, res);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
    }
    // 5b) 画面の「伏字の 1 行」用: 読めているか・どこから読んだかだけ返す
    //     （トークンの値も桁数も返さない。無くても画面は動く）
    if (url.pathname === '/local/status') {
      return sendJson(res, 200, {
        ok: true,
        tokenConfigured: Boolean(token),
        tokenSource,
        // 「デバッグ」タブが起動画面（プレイヤー）を別ウィンドウで開くときの既定。
        // 本番ホストか ADMIN_UPSTREAM（ローカルの wrangler 等）。トークンは返さない。
        playerOrigin: upstream,
        // デバッグの台本生成に使う**開発用キーの名前**（GEMINI_API_KEY_DEV /
        // GEMINI_API_KEY / 空）。値も桁数も返さない（画面は「どのキーか」だけ出す）。
        debugGeminiKey: String(config.debugGeminiKey || ''),
        // デバッグの台本生成が設定を読みに行く先（DEBUG_SITE_BASE_URL → SITE_BASE_URL）。
        // 「古い配信を見ている」ことに画面で気づけるようにする（URL だけ。トークンは返さない）。
        debugSiteBaseUrl: String(config.debugSiteBaseUrl || ''),
        debugSiteLocal: config.debugSiteLocal === true,
        // 配信キューの「作成」が使えるか（GITHUB_DISPATCH_TOKEN の有無だけ。値・桁数は返さない）。
        // リポジトリ名・ワークフロー名・ブランチは秘密ではないので、押した後の表示に使う。
        githubDispatchConfigured: Boolean(githubToken),
        githubRepo: githubTarget ? githubTarget.repo : '',
        githubWorkflow: githubTarget ? githubTarget.workflow : '',
        githubRef: githubTarget ? githubTarget.ref : '',
      });
    }
    if (ADMIN_PATHS.has(url.pathname)) {
      let html;
      try {
        html = fs.readFileSync(path.join(root, 'tools', 'admin', 'admin.html'), 'utf8');
      } catch {
        return sendJson(res, 500, { ok: false, error: 'admin_html_missing' });
      }
      return send(req, res, 200, HTML_HEADERS, injectProxyFlag(html));
    }
    if (url.pathname === '/js/admin.js') {
      return serveFile(req, res, path.join(root, 'tools', 'admin', 'admin.js'), JS_HEADERS['content-type']);
    }
    if (url.pathname === '/js/notice-time.js') {
      return serveFile(req, res, path.join(root, 'public', 'js', 'notice-time.js'), JS_HEADERS['content-type']);
    }
    if (url.pathname === '/js/local-proxy.js') {
      return send(req, res, 200, JS_HEADERS, 'window.ADMIN_LOCAL_PROXY = true;\n');
    }
    if (url.pathname === '/favicon.ico') {
      return serveFile(req, res, path.join(root, 'public', 'favicon.ico'), 'image/x-icon');
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  }

  /**
   * デバッグの台本生成（scenario）とボイスオーバー（voice）を手元の Python で走らせる。
   *
   * 画面からは `{minutes, members, theme}` か `{text}` を受け取り、
   * `scripts/debug_track.py` を 1 回だけ起こして、結果の JSON をそのまま返す。
   * 失敗しても 200 で `{ok:false, error, detail, log}` を返す（画面が理由を出せるように）。
   */
  async function runDebugScript(req, res, url) {
    const mode = url.pathname === '/local/debug/voice' ? 'voice' : 'scenario';
    let body;
    try {
      body = await readBody(req, MAX_DEBUG_BODY_BYTES);
    } catch {
      return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
    }

    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(root, '.tmp', 'debug');
    try {
      fs.mkdirSync(outDir, { recursive: true });
    } catch {
      return sendJson(res, 500, { ok: false, error: 'work_dir_failed' });
    }
    const jsonOut = path.join(outDir, `${stamp}-${mode}.json`);
    const built = buildDebugArgs({
      mode,
      payload,
      jsonOut,
      scriptPath: path.join(root, 'scripts', 'debug_track.py'),
      textPath: path.join(outDir, `${stamp}-scenario.txt`),
      promptPath: path.join(outDir, `${stamp}-prompt.txt`),
      draftPath: path.join(outDir, `${stamp}-draft.txt`),
    });
    if (!built.ok) {
      return sendJson(res, 400, { ok: false, error: built.error });
    }
    for (const file of built.files) {
      try {
        fs.writeFileSync(file.path, file.text, 'utf8');
      } catch {
        return sendJson(res, 500, { ok: false, error: 'write_failed' });
      }
    }

    const promptChars = built.files
      .filter((file) => file.path.endsWith('-prompt.txt'))
      .reduce((total, file) => total + file.text.length, 0);
    const draftChars = built.files
      .filter((file) => file.path.endsWith('-draft.txt'))
      .reduce((total, file) => total + file.text.length, 0);
    log(
      `[admin-local] 実行: debug_track.py ${mode}` +
        (promptChars ? `（直置きのプロンプト ${promptChars} 文字）` : '') +
        (draftChars ? `（自作シナリオ ${draftChars} 文字）` : '')
    );
    const run = await runPython(root, built.args, DEBUG_RUN_TIMEOUT_MS);
    const logTail = tailText(run.output, DEBUG_LOG_TAIL);
    if (logTail) log(logTail);

    let result = null;
    try {
      result = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    } catch {
      result = null;
    }
    if (!result || typeof result !== 'object') {
      return sendJson(res, 200, {
        ok: false,
        error: run.timedOut ? 'timeout' : 'script_failed',
        detail: run.timedOut
          ? `デバッグの実行が ${Math.round(DEBUG_RUN_TIMEOUT_MS / 60000)} 分で終わりませんでした`
          : 'デバッグの実行結果を読めませんでした（Python の導入と .env を確認してください）',
        log: logTail,
      });
    }
    return sendJson(res, 200, { ...result, log: logTail });
  }

  /**
   * 配信キューの「作成」（`POST /local/generate`）。
   *
   * 画面からは `{slot}`（JST の `YYYY-MM-DDTHH:00` / `:30`）だけを受け取り、
   * `hourly-generate.yml` を `slot` 付きで 1 本起こす。在庫の判定はしない
   * （押した人の意図を優先。自動生成の停止中はワークフロー側がスキップする）。
   * 成功は 204（本文なし）なので、画面には枠とリポジトリ名だけを返す。
   */
  async function runGenerate(req, res) {
    let body;
    try {
      body = await readBody(req, MAX_GENERATE_BODY_BYTES);
    } catch {
      return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
    }
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    const checked = validateGenerateSlot(payload.slot);
    if (!checked.ok) {
      return sendJson(res, checked.error === 'slot_too_far' ? 422 : 400, {
        ok: false,
        error: checked.error,
      });
    }
    if (!githubToken) {
      return sendJson(res, 503, {
        ok: false,
        error: 'github_token_missing',
        hint:
          '.env / .dev.vars の GITHUB_DISPATCH_TOKEN を設定してください' +
          '（Fine-grained PAT / 対象リポジトリ / Actions: Read and write）',
      });
    }
    const request = buildGithubDispatch(
      { ...config, githubDispatchToken: githubToken },
      checked.slot
    );
    if (!request.ok) {
      return sendJson(res, 500, { ok: false, error: request.error });
    }

    const now = Date.now();
    const last = recentDispatches.get(checked.slot) || 0;
    if (now - last < DISPATCH_DEDUPE_MS) {
      const waitSec = Math.ceil((DISPATCH_DEDUPE_MS - (now - last)) / 1000);
      return sendJson(
        res,
        429,
        { ok: false, error: 'dispatch_too_frequent', retryAfter: waitSec },
        { 'retry-after': String(waitSec) }
      );
    }

    let upstream;
    try {
      upstream = await dispatchFetch(request.url, request.init);
    } catch (error) {
      const timedOut = Boolean(error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      log(`[admin-local] 生成の発火に失敗: ${error && error.name ? error.name : 'error'}`);
      return sendJson(res, 502, { ok: false, error: timedOut ? 'github_timeout' : 'github_unreachable' });
    }
    const httpStatus = Number(upstream.status) || 0;
    if (httpStatus < 200 || httpStatus >= 300) {
      // 本文は読まない（トークンや内部情報を画面へ流さない）
      log(`[admin-local] 生成の発火に失敗: slot=${checked.slot} http=${httpStatus}`);
      const error =
        httpStatus === 401 || httpStatus === 403
          ? 'github_unauthorized'
          : httpStatus === 404
            ? 'github_not_found'
            : httpStatus === 422
              ? 'github_unprocessable'
              : 'github_dispatch_failed';
      return sendJson(res, 502, { ok: false, error, httpStatus });
    }

    recentDispatches.set(checked.slot, now);
    // 古い記録は捨てる（Map が伸び続けない）
    for (const [slot, at] of recentDispatches) {
      if (now - at >= DISPATCH_DEDUPE_MS) recentDispatches.delete(slot);
    }
    log(
      `[admin-local] 生成を発火: slot=${checked.slot} repo=${githubTarget ? githubTarget.repo : '-'}` +
        ` workflow=${githubTarget ? githubTarget.workflow : '-'}`
    );
    return sendJson(res, 200, {
      ok: true,
      dispatched: true,
      slot: checked.slot,
      repo: githubTarget ? githubTarget.repo : '',
      workflow: githubTarget ? githubTarget.workflow : '',
      ref: githubTarget ? githubTarget.ref : '',
      // 画面が「あと何分でできるか」を出せるように（実測 6〜12 分）
      note: '生成は 6〜12 分かかります。60 秒ごとの自動更新で状態が変わります',
    });
  }

  /**
   * 生成の宛先を `.env` に保存する（`POST /local/llm`）。
   *
   * 書くのは `LLM_BACKEND` / `OLLAMA_MODEL` の 2 行だけ（目印の間）。
   * 保存後は、読んだ値と Ollama の状態をそのまま返す（画面が結果を出せるように）。
   */
  async function saveLlmChoice(req, res) {
    let body;
    try {
      body = await readBody(req, MAX_PROXY_BYTES);
    } catch {
      return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
    }
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    const saved = saveLlmSettings({ root, env: llmEnv, backend: payload.backend, model: payload.model });
    if (!saved.ok) {
      const badInput = saved.error === 'unknown_backend' || saved.error === 'invalid_model';
      return sendJson(res, badInput ? 400 : 500, {
        ok: false,
        error: saved.error,
        detail: saved.detail || '',
      });
    }
    const status = await readLlmStatus({ root, env: llmEnv, fetchImpl: llmFetch });
    log(`[admin-local] 生成の宛先を .env に保存: ${status.backend} / ${status.ollamaModel}`);
    return sendJson(res, 200, { ...status, saved: true, note: saved.note });
  }

  function serveFile(req, res, file, contentType) {
    let body;
    try {
      body = fs.readFileSync(file);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }
    return send(req, res, 200, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }, body);
  }

  async function proxy(req, res, url) {
    const clientAuth = String(req.headers.authorization || '');
    if (!clientAuth && !token) {
      return sendJson(res, 503, {
        ok: false,
        error: 'local_token_missing',
        hint: '.dev.vars / .env の INTERNAL_TOKEN を設定してください',
      });
    }
    if (!upstream) {
      return sendJson(res, 503, { ok: false, error: 'upstream_unset' });
    }

    let body = null;
    try {
      body = await readBody(req, MAX_PROXY_BYTES);
    } catch (error) {
      if (error && error.code === 'too_large') {
        return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
      }
      return sendJson(res, 400, { ok: false, error: 'invalid_body' });
    }

    const headers = {
      'user-agent': 'kikimimi-admin-local',
      authorization: clientAuth || `Bearer ${token}`,
    };
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    if (req.headers.accept) headers.accept = String(req.headers.accept);

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(`${upstream}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = Boolean(error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      log(`[admin-local] 中継に失敗: ${error && error.message ? error.message : error}`);
      return sendJson(res, timedOut ? 504 : 502, {
        ok: false,
        error: timedOut ? 'upstream_timeout' : 'upstream_unreachable',
      });
    }

    const outHeaders = {
      'content-type': upstreamResponse.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
    };
    for (const name of ['retry-after', 'www-authenticate', 'allow']) {
      const value = upstreamResponse.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
    return send(req, res, upstreamResponse.status, outHeaders, buffer);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`[admin-local] 想定外の失敗: ${error && error.message ? error.message : error}`);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { ok: false, error: 'local_server_error' });
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(requestedPort, BIND_HOST, () => {
      server.off('error', onError);
      resolve();
    });
  });

  boundPort = server.address().port;
  origins = allowedOrigins(boundPort);

  if (options.openBrowser) openBrowser(`http://${BIND_HOST}:${boundPort}/`);

  return {
    server,
    port: boundPort,
    origin: `http://${BIND_HOST}:${boundPort}`,
    tokenLoaded: Boolean(token),
    upstream,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/* ---------------------------------------------------------
 * 起動（直接実行されたときだけ）
 * ------------------------------------------------------- */

function argValue(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return '';
  return argv[index + 1] || '';
}

/* 使用中のポートが「うちのコンソール」かどうか。
 * 別のアプリが 8789 を掴んでいることもあるので、URL を開く前に確認する。 */
async function isRunningConsole(port) {
  try {
    const response = await fetch(`http://${BIND_HOST}:${port}/local/status`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const body = await response.json();
    return Boolean(body && body.ok === true && 'tokenConfigured' in body);
  } catch (error) {
    return false;
  }
}

/* 二重起動（前のウィンドウを閉じ忘れている）はエラーにしない。
 * `admin.bat` をダブルクリックし直しただけで「起動できませんでした」と出ると、
 * 動いている画面に気づけないため、使用中の URL をそのまま開いて正常終了する。
 * ただしポートを掴んでいるのが別のアプリなら、開かずに終了コード 1 で知らせる。 */
async function announceAlreadyRunning(port, shouldOpen) {
  const url = `http://${BIND_HOST}:${port}/`;
  const ours = await isRunningConsole(port);
  console.log('');
  if (!ours) {
    console.log(`  ${BIND_HOST}:${port} は別のアプリが使っています（運用コンソールではありません）。`);
    console.log(`  空いているポートで起動してください: node scripts\\admin_local.mjs --port ${port + 1}`);
    console.log('');
    process.exitCode = 1;
    return;
  }
  console.log(`  既に起動しています（${BIND_HOST}:${port} は使用中）。`);
  console.log(`  そのまま使えます: ${url}`);
  console.log('  閉じるときは、起動中のウィンドウで Ctrl+C を押してください。');
  console.log(`  別のポートで開くには: node scripts\\admin_local.mjs --port ${port + 1}`);
  console.log('');
  if (shouldOpen) openBrowser(url);
}

async function main() {
  const argv = process.argv.slice(2);
  const config = readLocalConfig();
  const portArg = argValue(argv, '--port');
  const port = portArg ? Number(portArg) : config.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`--port の値が不正です: ${portArg}`);
    process.exit(1);
  }

  console.log('');
  console.log('  運用コンソールをローカル専用で起動します（127.0.0.1 のみ）。');
  console.log('  終了するときは、このウィンドウで Ctrl+C を押してください。');

  let result;
  try {
    result = await startAdminServer({
      port,
      config,
      openBrowser: argv.includes('--open'),
      log: (line) => console.log(line),
    });
  } catch (error) {
    if (error && error.code === 'EADDRINUSE') {
      // 起動中の画面を使う（終了コードは 0。二重起動を失敗にしない）。
      await announceAlreadyRunning(port, argv.includes('--open'));
      return;
    }
    throw error;
  }

  console.log('');
  console.log('  運用コンソール（ローカル専用 / 127.0.0.1 のみ）');
  console.log(`  URL      : ${result.origin}/`);
  console.log(`  本番 API : ${result.upstream}/internal/*（中継）`);
  console.log(
    result.tokenLoaded
      ? `  トークン : ${config.tokenSource || '環境変数'} から読み込み（画面には出しません）`
      : '  トークン : 未設定（.env / .dev.vars の INTERNAL_TOKEN を入れてください）'
  );
  console.log(
    config.githubDispatchToken
      ? `  作成ボタン: 使えます（${config.githubRepo} / ${config.githubWorkflow} を 1 本起こします）`
      : '  作成ボタン: GITHUB_DISPATCH_TOKEN が未設定（配信キューの「作成」は使えません）'
  );
  console.log(
    config.debugGeminiKey
      ? `  開発用キー: ${config.debugGeminiKey}（デバッグの台本生成はこれで走ります）`
      : '  開発用キー: 未設定（デバッグの台本生成には .env の GEMINI_API_KEY_DEV か GEMINI_API_KEY が要ります）'
  );
  console.log(
    config.debugSiteBaseUrl
      ? `  デバッグの接続先: ${config.debugSiteBaseUrl}${config.debugSiteLocal ? '（手元の dev）' : '（本番。dryRun 対応の配信が要ります）'}`
      : '  デバッグの接続先: 未設定（.env の SITE_BASE_URL / DEBUG_SITE_BASE_URL）'
  );
  {
    // 台本を書かせる AI（`.env` の LLM_BACKEND）。画面の「デバッグ」タブで切り替えられる
    const llm = readLlmSettings();
    console.log(
      llm.backend === 'ollama'
        ? `  生成の宛先: Ollama（${llm.url} / ${llm.ollamaModel}）※ 画面で切り替え`
        : '  生成の宛先: Gemini（画面の「デバッグ」タブで Ollama に切り替えられます）'
    );
  }
  console.log('  終了     : Ctrl+C');
  console.log('');

  const shutdown = () => {
    result.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await new Promise(() => {});
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() : '';
if (entry && entry === import.meta.url.toLowerCase()) {
  main().catch((error) => {
    console.error(`起動できませんでした: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}
