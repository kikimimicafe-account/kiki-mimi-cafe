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
 *
 * 2026-12 追加の 6 キー（put_item / bag_open / bag_put / zipper / cup_stir /
 * paper_rustle）は「音源の無かった店内の動作」のためのもの。同じ動作の素材が
 * 複数ある場合は、キーを増やさず audio-engine.js の SFX_TAKES（別テイク）で
 * 鳴らし分けるため、ここには 1 キーだけを載せる。
 * そのあと追加した 3 キー（pen_write / pen_click / register_open）も同じ考え方で、
 * ペンの筆記は pen_write の別テイク（pen-write-2.m4a）を SFX_TAKES で交互に鳴らす。
 * 環境音（cafe/rain/chatter-ambience）は system_configs.ambience_key で切り替える
 * ので、効果音キーには含めない（既定は cafe-ambience ＝ 店内のざわめき。AAC の .m4a）。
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
  'put_item',
  'bag_open',
  'bag_put',
  'zipper',
  'cup_stir',
  'paper_rustle',
  'pen_write',
  'pen_click',
  'register_open',
  // 2026-12 追加。退店の一連の音（椅子 → 足音 → ドア開け → ドア閉め）。
  // 生成側（scripts/generate.py の repair_exit_sequence）が枠の末尾へ自動で置く
  // 専用キー。モデルには出力させない（プロンプトにも「置かない」と書く）。
  'exit_sequence',
] as const;

export type SfxKey = (typeof SFX_KEYS)[number];

/**
 * シナリオ転換（配信ブロックの境界）専用の効果音。通常の店内効果音とは別扱いで、
 * 生成モデルへ渡す `soundKeys` には含めない。
 *   - door_bell      … ブロックの始まり（前のブロックからの場面転換）
 *   - exit_sequence  … ブロックの終わり（退店シーケンス）
 * 保存・再生の検証では SFX_KEYS の一部として受け付ける（機械側が境界に置くため）。
 */
export const TRANSITION_SFX_KEYS = ['door_bell', 'exit_sequence'] as const;
export const NORMAL_SFX_KEYS = SFX_KEYS.filter(
  (key) => !(TRANSITION_SFX_KEYS as readonly string[]).includes(key)
);

const SFX_KEY_SET: ReadonlySet<string> = new Set<string>(SFX_KEYS);

export function isSfxKey(value: unknown): value is SfxKey {
  return typeof value === 'string' && SFX_KEY_SET.has(value);
}

/**
 * 字幕に出す効果音の説明（`se[].label` が空・制作側の言葉のときの既定文）。
 * 字幕は `* カップを置く音 *` のようにそのまま表示されるので、
 * 「背景音」「環境音」のような制作側の言葉は使わない
 * （scripts/scenario_quality.py の SFX_FIT_LABELS と同じ表）。
 */
export const SFX_LABEL_TEXT: Record<SfxKey, string> = {
  door_open: 'ドアが開く音',
  door_bell: '場面転換のベル',
  door_close: 'ドアが閉まる音',
  chair_pull: '椅子を引く音',
  cup_put: 'カップを置く音',
  cup_put_table: 'カップをテーブルに置く音',
  pour_water: 'お湯を注ぐ音',
  page_turn: 'ページをめくる音',
  typing: 'キーボードを叩く音',
  phone_tap: 'スマートフォンを操作する音',
  phone_vibrate: 'スマートフォンの振動音',
  ice_glass: '氷がグラスに入る音',
  cloth_rustle: '衣擦れの音',
  cloth_fall: '布が落ちる音',
  footsteps: '足音',
  coffee_grinder: '豆を挽く音',
  espresso_machine: 'エスプレッソの抽出音',
  coffee_brew: 'コーヒーを淹れる音',
  put_item: '物を置く音',
  bag_open: '鞄を開ける音',
  bag_put: '鞄を置く音',
  zipper: 'ファスナーの音',
  cup_stir: 'スプーンで混ぜる音',
  paper_rustle: '紙を広げる音',
  pen_write: 'ペンで書く音',
  pen_click: 'ペンを置く音',
  register_open: 'レジを開ける音',
  exit_sequence: '店のドアが閉まる音',
};

/** 字幕として浮く「制作側の言葉」（背景音・環境音など） */
const META_LABEL_TERMS = ['背景', '環境', 'BGM', '店内音', '店内の音'];

/**
 * `se[].label` を字幕用の説明へ整える。
 * 自然な説明はそのまま返し、制作側の言葉ならキーの既定文へ置き換える（空なら空）。
 */
export function sfxCaption(sound: string, label: string): string {
  const text = label.trim();
  if (!text) return '';
  if (!META_LABEL_TERMS.some((term) => text.includes(term))) return text;
  return SFX_LABEL_TEXT[sound as SfxKey] ?? '';
}

