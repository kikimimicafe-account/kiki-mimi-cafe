/* =========================================================
 * キャスト選出（客の入れ替わり・ダブリ回避）
 * ---------------------------------------------------------
 * 人数の重み: 2人 50% / 3人 25% / 1人 15% / 4人 10%
 * 直前一枠のキャストは原則除外。人数が足りない場合のみ
 * 前回キャストから補充し「友達が入れ替わって合流した」扱いにする。
 * ========================================================= */

import type { CharacterRow } from './types';

const SIZE_WEIGHTS: ReadonlyArray<{ size: number; weight: number }> = [
  { size: 2, weight: 0.5 },
  { size: 3, weight: 0.25 },
  { size: 1, weight: 0.15 },
  { size: 4, weight: 0.1 },
];

export interface CastSelection {
  cast: CharacterRow[];
  /** 前回から継続して登場するキャスト（合流設定の判定用） */
  reusedIds: string[];
}

export function pickCastSize(random: () => number = Math.random): number {
  const roll = random();
  let cumulative = 0;
  for (const entry of SIZE_WEIGHTS) {
    cumulative += entry.weight;
    if (roll < cumulative) return entry.size;
  }
  return SIZE_WEIGHTS[0].size;
}

export function selectCast(
  pool: CharacterRow[],
  size: number,
  previousIds: string[],
  random: () => number = Math.random
): CastSelection {
  const previous = new Set(previousIds);
  const fresh = shuffle(
    pool.filter((character) => !previous.has(character.id)),
    random
  );
  const repeated = shuffle(
    pool.filter((character) => previous.has(character.id)),
    random
  );

  const cast: CharacterRow[] = [];
  while (cast.length < size && fresh.length > 0) cast.push(fresh.pop() as CharacterRow);
  while (cast.length < size && repeated.length > 0) cast.push(repeated.pop() as CharacterRow);

  return {
    cast,
    reusedIds: cast.filter((character) => previous.has(character.id)).map((character) => character.id),
  };
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const a = copy[i];
    copy[i] = copy[j];
    copy[j] = a;
  }
  return copy;
}
