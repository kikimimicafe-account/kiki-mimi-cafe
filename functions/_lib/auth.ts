/* =========================================================
 * Internal API の Bearer 認証
 * ---------------------------------------------------------
 * トークンは wrangler secret / .dev.vars で注入する。
 * 未設定時は「誰も通さない」に倒す（fail-closed）。
 * ========================================================= */

import type { Env } from './types';

export function isAuthorized(request: Request, env: Env): boolean {
  const expected = (env.INTERNAL_TOKEN || '').trim();
  if (!expected) return false;

  const header = request.headers.get('authorization') || '';
  const matched = /^Bearer\s+(.+)$/i.exec(header);
  if (!matched) return false;

  return timingSafeEqual(matched[1].trim(), expected);
}

/** 長さと内容の両方を比較する（早期 return を避ける） */
function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);

  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i % left.length] ?? 0) ^ (right[i % right.length] ?? 0);
  }
  return diff === 0;
}
