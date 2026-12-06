/* =========================================================
 * エッジキャッシュ & アイソレート内メモ
 * ---------------------------------------------------------
 * 無料枠（100k リクエスト/日）を守るための L1 / L2 防御。
 *
 * ・memo()      … 同一 isolate 内でごく短時間だけ結果を使い回す
 *                 （/api/current の D1 読み取りを 1 回に集約）
 * ・edgeCache() … Cache API（データセンター単位）へ丸ごと保存
 *                 （/api/media の R2 読み取りを削減）
 *
 * どちらも失敗したら素通し（fail-open）。追加バインディング・課金なし。
 * ========================================================= */

/** キャッシュキー正規化用のダミーホスト（pages.dev と独自ドメインで 1 エントリに寄せる） */
const CACHE_HOST = 'cache.kiki-mimi-cafe.internal';

interface MemoEntry {
  value: unknown;
  expires: number;
}

const memoStore = new Map<string, MemoEntry>();
/** メモリ保護（1 isolate あたりの最大件数） */
const MAX_MEMO_ENTRIES = 128;

/**
 * ttlMs のあいだ producer の結果を使い回す。
 * producer が throw した場合はキャッシュしない（次回リトライできる）。
 */
export async function memo<T>(key: string, ttlMs: number, producer: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = memoStore.get(key);
  if (hit && hit.expires > now) return hit.value as T;

  const value = await producer();
  if (memoStore.size >= MAX_MEMO_ENTRIES) memoStore.clear();
  memoStore.set(key, { value, expires: now + ttlMs });
  return value;
}

/**
 * R2 キーからキャッシュキーを作る。
 * URL のホスト・クエリを含めないため、`*.pages.dev` と独自ドメインで
 * 同じオブジェクトを共有できる（メディアは Host に依存しない）。
 */
export function cacheKeyRequest(key: string): Request {
  return new Request(`https://${CACHE_HOST}/${key.replace(/^\/+/, '')}`, {
    method: 'GET',
  });
}

/** Cache API（未サポート環境では null = キャッシュなしで動く） */
export function edgeCache(): Cache | null {
  try {
    if (typeof caches === 'undefined') return null;
    return caches.default ?? null;
  } catch {
    return null;
  }
}
