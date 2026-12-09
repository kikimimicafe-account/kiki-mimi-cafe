/* =========================================================
 * HTTP ヘルパー
 * ---------------------------------------------------------
 * Internal API のレスポンスは必ず no-store。
 * エラーボディに秘匿情報（プロンプト等）を含めない。
 * ========================================================= */

export const NO_STORE = 'no-store, max-age=0';

export function jsonResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

export function errorResponse(
  status: number,
  code: string,
  headers: Record<string, string> = {}
): Response {
  return jsonResponse({ ok: false, error: code }, status, {
    'cache-control': NO_STORE,
    ...headers,
  });
}

export function unauthorizedResponse(): Response {
  return errorResponse(401, 'unauthorized', { 'www-authenticate': 'Bearer' });
}

export function methodNotAllowed(allow: string): Response {
  return errorResponse(405, 'method_not_allowed', { allow });
}

export async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    const body = (await request.json()) as unknown;
    if (!body || typeof body !== 'object') return null;
    return body as T;
  } catch {
    return null;
  }
}

/** R2 キーの安全性チェック（パストラバーサル・想定外プレフィックスを拒否） */
export function isSafeStorageKey(key: string): boolean {
  if (!key || key.length > 256) return false;
  if (key.includes('..') || key.startsWith('/') || key.includes('//')) return false;
  // debug/ はデバッグ（収録）用の台本とボイスオーバー（本番の枠とは別系統）
  return /^(audio|meta|logs|sponsors|debug)\/[A-Za-z0-9._\/:-]+$/.test(key);
}
