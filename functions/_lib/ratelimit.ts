/* =========================================================
 * 過剰アクセス対策（アプリ側レート制限）
 * ---------------------------------------------------------
 * Cloudflare 無料枠の WAF レート制限は「1 ルール」で、**期間は 10 秒固定**
 * （リクエスト数だけ変更できる）。そこで Functions 側で経路ごとの上限を
 * 二重にかけ、**どの経路でもアプリ側の 429 が先に返る**ように値を決める（L3 防御）。
 *
 * ・KV / Durable Objects を使わないため追加課金なし
 *   カウントは isolate 内メモリ（固定ウィンドウ）。isolate 再起動でリセット。
 * ・静的アセット（.js / .css / 画像 / フォント / map）は数えない
 *   → WAF ルールの除外条件（パス前方一致）と揃える
 * ・上限に当たったら 429 + `Retry-After` を返す（キャッシュ禁止）
 *
 * 依存関係（重要）:
 *   すべての limit は **WAF のしきい値（既定 60 req / 10 秒）より小さい**こと。
 *   アプリのカウンタは分単位の固定ウィンドウなので、1 分の上限 L に達した
 *   クライアントは「分の頭から L+1 回目」で 429 になる。L+1 <= WAF しきい値
 *   なら、10 秒以内に連打してもアプリ側の JSON 429（Retry-After 付き）が
 *   必ず先に返り、プレイヤーは配信を止めずに待てる。
 * ========================================================= */

export interface RatePolicy {
  /** ウィンドウ内で許すリクエスト数 */
  limit: number;
  /** ウィンドウ長（ms） */
  windowMs: number;
}

export interface RateVerdict {
  ok: boolean;
  limit: number;
  /** 429 のときに返す待ち時間（秒）。ok=true なら 0 */
  retryAfterSec: number;
}

/**
 * 経路ごとの上限（scope はカウンタの名前空間）。
 *
 * Cloudflare 無料枠の WAF レート制限（1 ルール）を「外側の網」として、
 * ここの値は **必ず WAF のしきい値より小さく**しておく。
 * そうすると過剰アクセスは WAF の HTML 429 ではなく、アプリ側の
 * `429 rate_limited`（JSON + Retry-After）で先に返り、プレイヤーは
 * 配信を止めずに待てる（docs/OVERVIEW.md §7.3.1）。
 */
const ROUTE_POLICIES: Array<{ scope: string; pattern: RegExp; policy: RatePolicy }> = [
  // 運用コンソール（/admin）専用。画面を開いたまま 60 秒ごとに状態を読み直すので、
  // 生成バッチ用の /internal/（30 回/5 分）とは別枠にする。それでも WAF の
  // しきい値（60 req / 10 秒）より十分小さいので、過剰アクセスはアプリ側の 429 が先に返る。
  // 台本の書き出しは `?scripts=` で 24 本ずつまとめて取る（1 日分 ≈ 120 本でも 5 往復。
  // 1 本ずつ `?script=` で取ると 1 日分でこの上限に当たる）。
  { scope: 'admin', pattern: /^\/internal\/admin$/, policy: { limit: 60, windowMs: 60_000 } },
  // 生成バッチ専用。正規の呼び出しは 1 枠あたり数回なので、総当たりは即座に止める
  { scope: 'internal', pattern: /^\/internal\//, policy: { limit: 30, windowMs: 5 * 60_000 } },
  // 音声・メタ配信。通常は 1 枠 1 回（Range シークで数回）なので 40 回/分で十分。
  // WAF しきい値（60/10 秒）より小さくして、必ずアプリ側の 429 を先に返す。
  { scope: 'media', pattern: /^\/api\/media\//, policy: { limit: 40, windowMs: 60_000 } },
  // 公開 API。プレイヤーは 60 秒ごとに 1 回だけ呼ぶ
  { scope: 'api', pattern: /^\/api\//, policy: { limit: 40, windowMs: 60_000 } },
];

/** 上記以外（HTML・robots.txt などのオンデマンド配信） */
const PAGE_SCOPE = 'page';
const PAGE_POLICY: RatePolicy = { limit: 45, windowMs: 60_000 };

/** 静的アセット判定（Pages のアセット配信で完結するものは数えない） */
const STATIC_PATTERN = /\.(?:js|mjs|css|png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|map|webmanifest)$/i;

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
/** メモリ保護（1 isolate あたりの最大カウンタ数） */
const MAX_BUCKETS = 4000;

/** 静的アセット（レート制限の対象外）か */
export function isStaticAssetPath(pathname: string): boolean {
  if (pathname.startsWith('/api/') || pathname.startsWith('/internal/')) return false;
  return STATIC_PATTERN.test(pathname);
}

/** リクエスト元の識別子（Cloudflare が付ける実 IP を優先） */
export function clientKey(request: Request): string {
  const direct = (request.headers.get('cf-connecting-ip') || '').trim();
  if (direct) return direct;
  const forwarded = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  return forwarded || 'unknown';
}

/** 経路に対応する上限（既定は画面用） */
export function policyForPath(pathname: string): { scope: string; policy: RatePolicy } {
  for (const entry of ROUTE_POLICIES) {
    if (entry.pattern.test(pathname)) return { scope: entry.scope, policy: entry.policy };
  }
  return { scope: PAGE_SCOPE, policy: PAGE_POLICY };
}

/** 1 リクエスト分カウントし、上限を超えていれば ok=false を返す */
export function consume(request: Request, pathname: string, nowMs: number = Date.now()): RateVerdict {
  const { scope, policy } = policyForPath(pathname);
  const id = `${scope}|${clientKey(request)}`;

  let bucket = buckets.get(id);
  if (!bucket || bucket.resetAt <= nowMs) {
    if (buckets.size >= MAX_BUCKETS) prune(nowMs);
    bucket = { count: 0, resetAt: nowMs + policy.windowMs };
    buckets.set(id, bucket);
  }

  bucket.count += 1;
  if (bucket.count <= policy.limit) return { ok: true, limit: policy.limit, retryAfterSec: 0 };

  return {
    ok: false,
    limit: policy.limit,
    retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)),
  };
}

/** 期限切れのカウンタを捨てる（それでも溢れるなら作り直す） */
function prune(nowMs: number): void {
  for (const [id, bucket] of buckets) {
    if (bucket.resetAt <= nowMs) buckets.delete(id);
  }
  if (buckets.size >= MAX_BUCKETS) buckets.clear();
}
