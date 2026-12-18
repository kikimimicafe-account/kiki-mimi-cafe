#!/usr/bin/env node
/* =========================================================
 * 効果音マッピングの検証（check_sfx_map.mjs）
 * ---------------------------------------------------------
 * 「字幕は出るのに音が鳴らない」は、キー・ファイル・プロンプトの対応が
 * どこか 1 か所ずれたときに起きる。ここでは 4 つの層を突き合わせる。
 *
 *   1. 音源        public/sounds/*.m4a（AAC。代替の環境音 2 本だけ .mp3）
 *   2. 再生        public/js/audio-engine.js（SFX_FILES / SFX_GAIN / SFX_SEQUENCES / SFX_ALIASES）
 *   3. 生成契約    functions/_lib/sfx.ts の SFX_KEYS（= metaContract.soundKeys）
 *   4. シナリオ    scripts/generate.py / scripts/validate_meta.py の
 *                  INDOOR_SFX / BACKGROUND_SFX / ACTION_SFX、seed/seed.sql のキー一覧
 *
 *   npm run check:sfxmap
 * ========================================================= */

import fs from 'node:fs';

const ROOT = new URL('..', import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, ROOT), 'utf8').replace(/\r\n/g, '\n');
// seed/ は実データ（プロンプト本文）を含むため Git 管理外。CI には存在しない。
const readIfExists = (rel) => {
  try {
    return read(rel);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
};

let failed = 0;
const ok = (label, extra = '') => console.log(`[OK] ${label}${extra ? ' = ' + extra : ''}`);
const ng = (label, detail) => {
  console.error(`[NG] ${label}: ${detail}`);
  failed += 1;
};
const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const sorted = (values) => [...values].sort();

// ---------------------------------------------------------
// 1. 再生層
// ---------------------------------------------------------
const engine = read('public/js/audio-engine.js');

const block = (name) => {
  const match = engine.match(new RegExp(`const ${name}\\s*=\\s*\\{([\\s\\S]*?)\\n  \\};`));
  return match ? match[1] : null;
};

const filesBlock = block('SFX_FILES');
const pairs = filesBlock
  ? [...filesBlock.matchAll(/([A-Za-z0-9_]+)\s*:\s*'([^']+)'/g)].map((m) => ({ key: m[1], file: m[2] }))
  : [];
if (!pairs.length) ng('SFX_FILES を読めない', 'audio-engine.js の const SFX_FILES = { … }; を確認');

const gainBlock = block('SFX_GAIN') || '';
const gainKeys = [...gainBlock.matchAll(/([A-Za-z0-9_]+)\s*:\s*[\d.]+/g)].map((m) => m[1]);

const seqBlock = block('SFX_SEQUENCES') || '';
const seqKeys = [...seqBlock.matchAll(/([A-Za-z0-9_]+)\s*:\s*\[/g)].map((m) => m[1]);
const seqSounds = [...seqBlock.matchAll(/sound:\s*'([^']+)'/g)].map((m) => m[1]);

// 別テイク（同じ動作の素材を 1 つのキーで順番に鳴らす）。キーは増えないので、
// SFX_KEYS との突き合わせには含めず、音源の存在と参照だけを確かめる。
const takesBlock = block('SFX_TAKES') || '';
const takes = [...takesBlock.matchAll(/([A-Za-z0-9_]+)\s*:\s*\[([^\]]*)\]/g)].map((m) => ({
  key: m[1],
  files: [...m[2].matchAll(/'([^']+)'/g)].map((f) => f[1]),
}));

const aliasBlock = block('SFX_ALIASES') || '';
const aliases = [...aliasBlock.matchAll(/([A-Za-z0-9_]+)\s*:\s*'([^']+)'/g)].map((m) => ({ from: m[1], to: m[2] }));

// ---------------------------------------------------------
// 2. 音源ファイル
// ---------------------------------------------------------
const soundDir = new URL('public/sounds/', ROOT);
// 店内SE は AAC（`.m4a`）、代替の環境音 2 本（rain / chatter）は MP3 のまま。
const SOUND_EXTENSIONS = ['.mp3', '.m4a'];
const soundFiles = fs.readdirSync(soundDir).filter((name) => SOUND_EXTENSIONS.some((ext) => name.endsWith(ext)));
const AMBIENCE_FILES = ['cafe-ambience.m4a', 'rain-ambience.mp3', 'chatter-ambience.mp3'];

for (const { key, file } of pairs) {
  if (!soundFiles.includes(file)) {
    ng(`${key} の音源が無い`, `public/sounds/${file}`);
    continue;
  }
  const size = fs.statSync(new URL(file, soundDir)).size;
  if (size < 1024) ng(`${key} の音源が小さすぎる`, `${file} ${size}B（空ファイルの疑い）`);
}
if (pairs.length && pairs.every(({ file }) => soundFiles.includes(file))) {
  ok('SFX_FILES の音源が public/sounds/ に揃っている', `${pairs.length} ファイル`);
}

// 別テイク（SFX_TAKES）は、キーが実在し、音源も配信されていること
const badTakeKeys = takes.map(({ key }) => key).filter((key) => !pairs.some((pair) => pair.key === key));
if (badTakeKeys.length) ng('SFX_TAKES のキーが SFX_FILES に無い', badTakeKeys.join(', '));
const badTakeFiles = takes.flatMap(({ key, files }) => files.filter((file) => !soundFiles.includes(file)).map((file) => `${key}:${file}`));
if (badTakeFiles.length) ng('SFX_TAKES の音源が無い', badTakeFiles.join(', '));
if (takes.length && !badTakeKeys.length && !badTakeFiles.length) {
  ok('SFX_TAKES の別テイクが実在', `${takes.reduce((sum, take) => sum + take.files.length, 0)} ファイル`);
}

// 逆方向: どのキーからも参照されない mp3 は「鳴らない置き土産」
const referenced = new Set([...pairs.map(({ file }) => file), ...takes.flatMap((take) => take.files)]);
const orphans = soundFiles.filter((file) => !referenced.has(file) && !AMBIENCE_FILES.includes(file));
if (orphans.length) ng('参照されていない音源がある', orphans.join(', '));
else ok('未参照の音源なし（環境音を除く）');

// 店内SE は AAC（`.m4a`）に統一する（2026-12: MP3 96kbps → AAC 64kbps で 3 割減）。
// 形式が混ざると `/sounds/*.m4a` の Content-Type 指定から外れた音だけ
// `nosniff` で再生できなくなる（＝無音）ため、拡張子を 1 か所で固定する。
const fileList = [...pairs.map(({ file }) => file), ...takes.flatMap((take) => take.files)];
const notAac = [...new Set(fileList.filter((file) => !file.endsWith('.m4a')))];
if (notAac.length) {
  ng(
    '店内SE が AAC（.m4a）になっていない',
    `${notAac.join(', ')}（scripts/normalize_sfx.py で AAC 64kbps にし、SFX_FILES / SFX_TAKES も .m4a へ）`
  );
} else {
  ok('店内SE はすべて AAC（.m4a）', `${new Set(fileList).size} ファイル`);
}

// ---------------------------------------------------------
// 2b. 環境音の既定（`DEFAULT_AMBIENCE_FILE`）
// ---------------------------------------------------------
// 「既定を差し替えたつもりで、実は存在しないファイル名を指していた」は
// **画面が無音になるだけ**で気づきにくい（コンソールの警告しか出ない）。
// 定数・音源・音量補正・実際の参照（createTrack / setAmbienceSource）を突き合わせる。
const defaultAmbience = (engine.match(/const DEFAULT_AMBIENCE_FILE\s*=\s*'([^']+)'/) || [])[1];
if (!defaultAmbience) {
  ng('DEFAULT_AMBIENCE_FILE を読めない', "audio-engine.js の const DEFAULT_AMBIENCE_FILE = 'cafe-ambience.m4a';");
} else {
  const inList = AMBIENCE_FILES.includes(defaultAmbience);
  const hasFile = soundFiles.includes(defaultAmbience);
  const gainBlock = block('AMBIENCE_GAIN') || '';
  const escaped = defaultAmbience.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasGain = new RegExp(`'${escaped}'\\s*:`).test(gainBlock);
  const usesCreateTrack = /createTrack\(\s*DEFAULT_AMBIENCE_FILE\s*,/.test(engine);
  const usesFallback = /soundUrl\(\s*DEFAULT_AMBIENCE_FILE\s*\)/.test(engine);

  if (!inList) ng('既定の環境音が AMBIENCE_FILES に無い', `${defaultAmbience}（check_sfx_map.mjs の一覧へ）`);
  if (!hasFile) ng('既定の環境音の音源が無い', `public/sounds/${defaultAmbience}`);
  if (!hasGain) ng('既定の環境音に音量補正が無い', `AMBIENCE_GAIN['${defaultAmbience}']`);
  if (!usesCreateTrack) ng('既定の環境音を定数から作っていない', 'constructor の createTrack( … )');
  if (!usesFallback) ng('既定の環境音を定数から戻していない', 'setAmbienceSource の soundUrl( … )');
  if (inList && hasFile && hasGain && usesCreateTrack && usesFallback) {
    ok('既定の環境音は定数 1 か所で切り替えられる', defaultAmbience);
  }
}

// ---------------------------------------------------------
// 2c. 環境音の読み替え（`AMBIENCE_ALIASES`）と音量補正
// ---------------------------------------------------------
// 配信ファイルを mp3 → .m4a のように移すと、`system_configs.ambience_key` に
// 残っている旧名が 404（＝無音）になる。読み替えが今のファイルを指していること、
// 一覧の環境音すべてに音量補正があることを突き合わせる。
const ambienceAliases = [
  ...(block('AMBIENCE_ALIASES') || '').matchAll(/'([^']+)'\s*:\s*'([^']+)'/g),
].map((m) => ({ from: m[1], to: m[2] }));
const ambienceGain = block('AMBIENCE_GAIN') || '';
const missingAmbienceGain = AMBIENCE_FILES.filter(
  (file) => !new RegExp(`'${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'\\s*:`).test(ambienceGain)
);
if (missingAmbienceGain.length) ng('環境音に音量補正（AMBIENCE_GAIN）が無い', missingAmbienceGain.join(', '));
else ok('環境音すべてに音量補正がある', `${AMBIENCE_FILES.length} ファイル`);

const badAliasTarget = ambienceAliases.filter(({ to }) => !soundFiles.includes(to));
if (badAliasTarget.length) {
  ng('AMBIENCE_ALIASES の読み替え先の音源が無い', badAliasTarget.map((a) => `${a.from}→${a.to}`).join(', '));
} else if (ambienceAliases.length) {
  ok('環境音の旧名は今の配信ファイルへ読み替わる', ambienceAliases.map((a) => `${a.from}→${a.to}`).join(', '));
}

// 読み替えを使っていること（表だけ足して実際に通していない、を防ぐ）
if (ambienceAliases.length && !/resolveAmbienceFile\(/.test(engine)) {
  ng('AMBIENCE_ALIASES が解決に使われていない', 'normalizeAmbienceUrl / setAmbienceSource で resolveAmbienceFile() を通す');
}

// 旧キーの置き土産（cup-clink.mp3 は 2026-12 に廃止）
if (soundFiles.includes('cup-clink.mp3')) ng('廃止した cup-clink.mp3 が残っている', 'espresso-machine.mp3 に統合済み');

// ---------------------------------------------------------
// 3. 音量・合成キー・旧キー
// ---------------------------------------------------------
const missingGain = pairs.map(({ key }) => key).filter((key) => !gainKeys.includes(key));
if (missingGain.length) ng('SFX_GAIN が無いキー', missingGain.join(', '));
else ok('全キーに SFX_GAIN がある', `${gainKeys.length} キー`);

const unknownSeq = seqSounds.filter((sound) => !pairs.some(({ key }) => key === sound));
if (unknownSeq.length) ng('SFX_SEQUENCES が未定義キーを参照', unknownSeq.join(', '));
else ok('SFX_SEQUENCES の参照先は実在', seqKeys.join(', '));

const badAlias = aliases.filter(({ to }) => !pairs.some(({ key }) => key === to));
if (badAlias.length) ng('SFX_ALIASES の読み替え先が無い', badAlias.map((a) => `${a.from}→${a.to}`).join(', '));
else ok('SFX_ALIASES の読み替え先は実在', aliases.map((a) => `${a.from}→${a.to}`).join(', '));

const aliasInCatalog = aliases.filter(({ from }) => pairs.some(({ key }) => key === from));
if (aliasInCatalog.length) ng('旧キーが SFX_FILES に残っている', aliasInCatalog.map((a) => a.from).join(', '));
else ok('旧キーは SFX_FILES に残っていない（alias のみ）');

// カウンター席に座っている前提の距離感（2026-12）。ドア・食器・コーヒーは
// 「自分の席の周りで鳴る音」として減らさず、それ以外（椅子・鞄・服・紙・
// キーボード・スマホ・足音）だけを 60〜70% に抑える。
const FOREGROUND_SFX = [
  'door_open',
  'door_bell',
  'door_close',
  'cup_put',
  'cup_put_table',
  'cup_stir',
  'ice_glass',
  'pour_water',
  'coffee_grinder',
  'espresso_machine',
  // 退店の一連の音（椅子 → 足音 → ドア開け → ドア閉め）。椅子・足音の 0.65 倍は
  // 音源に事前ミックス済みで、再生時にさらに抑えると 2 重に小さくなる。
  'exit_sequence',
];

const nearbyGain = Number((engine.match(/const SFX_NEARBY_GAIN\s*=\s*([\d.]+)/) || [])[1]);
const nearbyBlock = (engine.match(/const SFX_NEARBY_KEYS\s*=\s*new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
const nearbyKeys = [...nearbyBlock.matchAll(/'([a-z0-9_]+)'/g)].map((match) => match[1]);

if (!Number.isFinite(nearbyGain)) {
  ng('SFX_NEARBY_GAIN を読めない', 'audio-engine.js の const SFX_NEARBY_GAIN = 0.65;');
} else if (nearbyGain < 0.6 || nearbyGain > 0.7) {
  ng('その他の効果音の掛け率が 60〜70% を外れている', `SFX_NEARBY_GAIN=${nearbyGain}`);
} else {
  ok('その他の効果音は 60〜70% に抑えている', `× ${nearbyGain}`);
}

if (!nearbyKeys.length) {
  ng('SFX_NEARBY_KEYS を読めない', 'audio-engine.js の const SFX_NEARBY_KEYS = new Set([ … ]);');
} else {
  const unknownNearby = nearbyKeys.filter((key) => !pairs.some((pair) => pair.key === key));
  if (unknownNearby.length) ng('SFX_NEARBY_KEYS に未定義のキー', unknownNearby.join(', '));

  // 自分の席の周りで鳴る音（ドア・食器・コーヒー）を下げてしまうと距離感が崩れる
  const loweredForeground = nearbyKeys.filter((key) => FOREGROUND_SFX.includes(key));
  if (loweredForeground.length) ng('ドア・食器・コーヒーの音まで抑えている', loweredForeground.join(', '));

  // キーを増やしたとき、どちら側で鳴らすかを決め忘れないようにする
  const unclassified = pairs.map(({ key }) => key).filter((key) => !nearbyKeys.includes(key) && !FOREGROUND_SFX.includes(key));
  if (unclassified.length) {
    ng('距離感（抑える／抑えない）が未分類のキー', `${unclassified.join(', ')}（audio-engine.js の SFX_NEARBY_KEYS か check_sfx_map.mjs の FOREGROUND_SFX へ）`);
  }

  if (!unknownNearby.length && !loweredForeground.length && !unclassified.length) {
    ok('ドア・食器・コーヒーはそのまま、その他だけを抑えている', `抑える ${nearbyKeys.length} キー / そのまま ${FOREGROUND_SFX.length} キー`);
  }
}

// 表だけ直して再生側に反映し忘れるのを防ぐ
if (/SFX_NEARBY_KEYS\.has\(name\)/.test(engine)) ok('再生時に距離感の掛け率を使っている');
else ng('SFX_NEARBY_KEYS が再生に使われていない', '_playOneShot の音量計算');

// ---------------------------------------------------------
// 4. 生成契約（functions/_lib/sfx.ts の SFX_KEYS）
// ---------------------------------------------------------
const tsKeys = [...read('functions/_lib/sfx.ts').matchAll(/^\s*'([a-z0-9_]+)',/gm)].map((m) => m[1]);
const engineKeys = [...pairs.map(({ key }) => key), ...seqKeys];
if (!tsKeys.length) ng('SFX_KEYS を読めない', 'functions/_lib/sfx.ts');
if (same(sorted(tsKeys), sorted(engineKeys))) {
  ok('SFX_KEYS と audio-engine.js が一致', `${tsKeys.length} キー`);
} else {
  const onlyTs = tsKeys.filter((key) => !engineKeys.includes(key));
  const onlyEngine = engineKeys.filter((key) => !tsKeys.includes(key));
  ng('SFX_KEYS と audio-engine.js がずれている', `ts のみ: ${onlyTs.join(',') || 'なし'} / engine のみ: ${onlyEngine.join(',') || 'なし'}`);
}

// 場面転換専用（door_bell / exit_sequence）と通常の店内効果音を分けている。
const sfxTs = read('functions/_lib/sfx.ts');
if (
  /TRANSITION_SFX_KEYS = \['door_bell', 'exit_sequence'\] as const/.test(sfxTs) &&
  /NORMAL_SFX_KEYS = SFX_KEYS\.filter/.test(sfxTs) &&
  /!\(TRANSITION_SFX_KEYS as readonly string\[\]\)\.includes/.test(sfxTs)
) {
  ok('場面転換専用の効果音を SFX_KEYS から分けている', 'door_bell / exit_sequence');
} else {
  ng(
    '場面転換専用の効果音が通常キーと分かれていない',
    'functions/_lib/sfx.ts の TRANSITION_SFX_KEYS / NORMAL_SFX_KEYS'
  );
}

// ---------------------------------------------------------
// 5. シナリオ側（generate.py / validate_meta.py / seed.sql）
// ---------------------------------------------------------
const pyTuple = (source, name) => {
  const match = source.match(new RegExp(`${name}\\s*=\\s*\\(([\\s\\S]*?)\\)`));
  return match ? [...match[1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]) : null;
};

const generatePy = read('scripts/generate.py');
const validatePy = read('scripts/validate_meta.py');
for (const group of ['INDOOR_SFX', 'BACKGROUND_SFX', 'ACTION_SFX', 'EXIT_SFX']) {
  const inGenerate = pyTuple(generatePy, group);
  const inValidate = pyTuple(validatePy, group);
  if (!inGenerate || !inValidate) {
    ng(`${group} を読めない`, 'generate.py / validate_meta.py の定義を確認');
    continue;
  }
  if (!same(sorted(inGenerate), sorted(inValidate))) {
    ng(
      `${group} が generate.py と validate_meta.py でずれている`,
      `generate=${inGenerate.join(',')} / validate=${inValidate.join(',')}`
    );
  } else {
    ok(`${group} は生成側と検証側で一致`, `${inGenerate.length} キー`);
  }
  const unknown = inGenerate.filter((sound) => !tsKeys.includes(sound));
  if (unknown.length) ng(`${group} に未定義の効果音キー`, unknown.join(', '));
}

// seed/seed.sql の base_prompt に載っているキー一覧（実データは Git 管理外なので、
// ローカルにあるときだけ突き合わせる。CI には置かれていない）
// 2026-12 版のプロンプトは「効果音（`se[].sound`）は次のキーのみ使用し、…:」の
// **次の行**にキーを並べる。旧版は同じ行に並べていたため、両方を行から拾う。
const seedSql = readIfExists('seed/seed.sql');
function seedSfxKeys(sql) {
  const lines = sql.split('\n');
  const start = lines.findIndex((line) => line.includes('se[].sound') && line.includes('次のキー'));
  if (start < 0) return null;
  for (const line of lines.slice(start, start + 3)) {
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const value = match[1];
      if (value.includes(',')) return value.split(',').map((key) => key.trim()).filter(Boolean);
    }
  }
  return null;
}
const seedKeys = seedSql === null ? null : seedSfxKeys(seedSql);
if (seedSql === null) {
  ok('seed/seed.sql は Git 管理外のためスキップ', 'D1 の base_prompt は実行時に /internal/next-slot-config 経由');
} else if (!seedKeys) {
  ng('seed/seed.sql の効果音キー一覧を読めない', '「`se[].sound`）は次のキー」の行と、その次に並ぶキー一覧');
} else {
  if (same(sorted(seedKeys), sorted(tsKeys))) {
    ok('seed/seed.sql のキー一覧が SFX_KEYS と一致', `${seedKeys.length} キー`);
  } else {
    ng(
      'seed/seed.sql のキー一覧が SFX_KEYS とずれている',
      `seed のみ: ${seedKeys.filter((key) => !tsKeys.includes(key)).join(',') || 'なし'} / ` +
        `SFX_KEYS のみ: ${tsKeys.filter((key) => !seedKeys.includes(key)).join(',') || 'なし'}`
    );
  }
}

// 実際に D1 へ流す base_prompt（seed/update_base_prompt.sql）の同じ一覧も突き合わせる。
// 2026-12-12 まで、この版だけ 18 キーのままで「リスト外のキー（put_item cup_stir
// bag_open …）は出力せず」と書かれていた。音源と `SFX_KEYS`・検証・字幕の表は
// 27 キーに増えていたため、プロンプトだけが「使ってはいけない」と言い続けていた。
const basePromptSql = readIfExists('seed/update_base_prompt.sql');
const basePromptKeys = basePromptSql === null ? null : seedSfxKeys(basePromptSql);
if (basePromptSql === null) {
  ok('seed/update_base_prompt.sql は Git 管理外のためスキップ', 'D1 の base_prompt を更新する SQL');
} else if (!basePromptKeys) {
  ng(
    'seed/update_base_prompt.sql の効果音キー一覧を読めない',
    '「`se[].sound`）は次のキー」の行と、その次に並ぶキー一覧'
  );
} else {
  if (same(sorted(basePromptKeys), sorted(tsKeys))) {
    ok('プロンプト（update_base_prompt.sql）のキー一覧が SFX_KEYS と一致', `${basePromptKeys.length} キー`);
  } else {
    ng(
      'プロンプトのキー一覧が SFX_KEYS とずれている',
      `プロンプトのみ: ${basePromptKeys.filter((key) => !tsKeys.includes(key)).join(',') || 'なし'} / ` +
        `SFX_KEYS のみ: ${tsKeys.filter((key) => !basePromptKeys.includes(key)).join(',') || 'なし'}`
    );
  }
  if (/リスト外のキー/.test(basePromptSql)) {
    ng(
      'プロンプトが使用可能なキーを「リスト外」として禁止している',
      '音源のあるキーは `SFX_KEYS` が正（`seed/update_base_prompt.sql` の効果音の行）'
    );
  }
}

// 廃止キーがプロンプト・検証・契約に残っていないこと（コメント中の言及は除く）
const stale = [
  ['scripts/generate.py', generatePy],
  ['scripts/validate_meta.py', validatePy],
  ['functions/_lib/sfx.ts', read('functions/_lib/sfx.ts')],
  ['functions/internal/next-slot-config.ts', read('functions/internal/next-slot-config.ts')],
  ['seed/seed.sql', seedSql || ''],
].filter(([, source]) => /['"]cup_clink['"]/.test(source));
if (stale.length) ng('廃止した cup_clink の参照が残っている', stale.map(([name]) => name).join(', '));
else ok('廃止キー cup_clink の参照なし');

// クレジット漏れ（配信する音源は CREDITS.md に載せる）
const credits = read('public/sounds/CREDITS.md');
const missingCredit = soundFiles.filter((file) => !AMBIENCE_FILES.includes(file) && !credits.includes(file));
if (missingCredit.length) ng('CREDITS.md に無い音源', missingCredit.join(', '));
else ok('CREDITS.md に全音源が載っている', `${soundFiles.length} ファイル`);

console.log(failed === 0 ? '\nALL OK' : `\nFAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
