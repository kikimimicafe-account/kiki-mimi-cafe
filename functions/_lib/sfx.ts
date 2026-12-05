/* =========================================================
 * 効果音キー（public/js/audio-engine.js の SFX_FILES と一致）
 * ---------------------------------------------------------
 * 生成契約（metaContract.soundKeys）と保存時検証で同じ定義を使う。
 * キーを増やすときは audio-engine.js → ここ の順に更新する
 * （scripts/validate_meta.py は audio-engine.js から自動で読む）。
 * ========================================================= */

export const SFX_KEYS = [
  'door_open',
  'door_bell',
  'door_close',
  'chair_pull',
  'cup_put',
  'cup_put_table',
  'cup_clink',
  'pour_water',
  'page_turn',
  'typing',
  'phone_vibrate',
  'ice_glass',
  'footsteps',
  'coffee_grinder',
] as const;

export type SfxKey = (typeof SFX_KEYS)[number];

const SFX_KEY_SET: ReadonlySet<string> = new Set<string>(SFX_KEYS);

export function isSfxKey(value: unknown): value is SfxKey {
  return typeof value === 'string' && SFX_KEY_SET.has(value);
}
