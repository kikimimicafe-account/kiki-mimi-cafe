/* =========================================================
 * 効果音キー（public/js/audio-engine.js の SFX_FILES と一致）
 * ---------------------------------------------------------
 * 生成契約（metaContract.soundKeys）と保存時検証で同じ定義を使う。
 * キーを増やすときは audio-engine.js → ここ の順に更新する
 * （scripts/validate_meta.py は audio-engine.js から自動で読む）。
 *
 * `coffee_brew` は合成キー（ミル → エスプレッソ）。音源は coffee_grinder と
 * espresso_machine の 2 つで、scenario 側は「背景でマスターがコーヒーを
 * 淹れている」を 1 つの sound 名で置ける。
 * `cup_clink`（素材: Empty Cup.mp3）は試聴で「金属音が不快」との指摘があり、
 * 2026-12 に `espresso_machine` へ差し替えた（scripts/normalize_sfx.py）。
 * ========================================================= */

export const SFX_KEYS = [
  'door_open',
  'door_bell',
  'door_close',
  'chair_pull',
  'cup_put',
  'cup_put_table',
  'pour_water',
  'page_turn',
  'typing',
  'phone_tap',
  'phone_vibrate',
  'ice_glass',
  'cloth_rustle',
  'cloth_fall',
  'footsteps',
  'coffee_grinder',
  'espresso_machine',
  'coffee_brew',
] as const;

export type SfxKey = (typeof SFX_KEYS)[number];

const SFX_KEY_SET: ReadonlySet<string> = new Set<string>(SFX_KEYS);

export function isSfxKey(value: unknown): value is SfxKey {
  return typeof value === 'string' && SFX_KEY_SET.has(value);
}
