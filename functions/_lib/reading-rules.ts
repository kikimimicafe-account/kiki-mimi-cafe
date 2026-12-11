/* =========================================================
 * 誤読の指摘の「意味検証」（純粋関数）
 * ---------------------------------------------------------
 * `POST /internal/reading-issues` は、外部の比較プロジェクトから
 * 送られてきた指摘をそのまま辞書の候補にする。ところが 2026-12-10 の
 * 点検では、送られた 31 件が**すべて辞書に入れてはいけないもの**だった
 * （`expected` が無い・`word` が字幕に無い・`heard == word`・カナのみ…）。
 *
 * 受け取る側でも**機械的に落とせるものは落とす**（`rejected[]` で返す）。
 * ここは判定だけを持つ純粋関数で、D1 にもネットワークにも触らない
 * （送信側の `vvmdg/issue_rules.py` と同じ語彙・同じ順序）。
 *
 * 規則（docs/READING_FEEDBACK.md §4.1）
 *   1. `word` が行の字幕（`lines[].text`）に無い      → word_not_in_line
 *   2. `word` に漢字が無い（カナ・ひらがなだけ）        → word_kana_only
 *   3. `word` が 1 文字                               → word_too_short
 *   4. `misread` なのに `expected` が無い              → expected_missing
 *   5. `expected` が `word` と同じ（カナ正規化後）      → expected_equals_word
 *   6. `heard` が `word` と同じ                        → heard_equals_word
 *   7. 再現せず `confidence` も低い                    → low_confidence_unreproduced
 *   8. `heard`（聞こえた読み）が `expected` と同じ      → heard_equals_expected
 * ========================================================= */

/** `word` の最小文字数（読み辞書は 1 文字キーを受け付けない） */
export const MIN_WORD_CHARS = 2;

/** 規則 7 のしきい値（再現していない指摘を受け入れる最低スコア） */
export const MIN_CONFIDENCE = 0.6;

export const REASON_WORD_MISSING = 'word_missing';
export const REASON_WORD_NOT_IN_LINE = 'word_not_in_line';
export const REASON_WORD_TOO_SHORT = 'word_too_short';
export const REASON_WORD_KANA_ONLY = 'word_kana_only';
export const REASON_EXPECTED_MISSING = 'expected_missing';
export const REASON_EXPECTED_EQUALS_WORD = 'expected_equals_word';
export const REASON_HEARD_EQUALS_WORD = 'heard_equals_word';
export const REASON_HEARD_EQUALS_EXPECTED = 'heard_equals_expected';
export const REASON_LOW_CONFIDENCE = 'low_confidence_unreproduced';
export const REASON_LINE_OUT_OF_RANGE = 'line_out_of_range';

/** カナ比較のときに無視する文字（句読点・記号・空白） */
const IGNORED_CHARS = '、。,.!?！？「」『』（）()・…‥~〜 　\t\r\n"\'“”‘’：:；;／/＼\\＊*＋+＝=＜＞<>【】〔〕［］[]';

const KANJI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}々〆〇ヶヵ]/u;
const KANA_RE = /^[\u3041-\u3096\u30A1-\u30FAー・゛゜ゝゞヽヾ]+$/u;

export interface IssueDraft {
  /** 字幕の表記そのまま（辞書のキーになる語） */
  word: string;
  /** 正しい読み（カナ）。`misread` では必須 */
  expected: string | null;
  /** 実際に聞こえた文字 */
  heard: string | null;
  kind: string;
  /** その行の字幕（`lines[].text`） */
  lineText: string;
  confidence: number | null;
}

export interface IssueReview {
  ok: boolean;
  reason: string;
  detail: string;
}

/** ひらがなをカタカナへ寄せる（それ以外はそのまま） */
export function toKatakana(text: string): string {
  let out = '';
  for (const char of String(text ?? '')) {
    const code = char.codePointAt(0) ?? 0;
    out += code >= 0x3041 && code <= 0x3096 ? String.fromCodePoint(code + 0x60) : char;
  }
  return out;
}

/** 漢字（々・〇 などの記号を含む）を含むか */
export function hasKanji(text: string): boolean {
  return KANJI_RE.test(String(text ?? ''));
}

/** カナ・ひらがな・長音・中黒だけで構成されているか */
export function isKanaOnly(text: string): boolean {
  const stripped = [...String(text ?? '')].filter((char) => !IGNORED_CHARS.includes(char)).join('');
  if (!stripped) return false;
  return KANA_RE.test(stripped);
}

/** 表記ゆれを無視して比べるためのキー（NFKC・記号除去・カタカナ化） */
export function comparisonKey(text: string): string {
  const normalized = String(text ?? '').normalize('NFKC');
  const kept = [...normalized]
    .filter((char) => !IGNORED_CHARS.includes(char) && !/\s/u.test(char))
    .join('');
  return toKatakana(kept).toUpperCase();
}

/** 語が字幕本文の部分文字列か（表記そのまで判定する） */
export function wordInText(word: string, text: string): boolean {
  if (!word || !text) return false;
  return text.includes(word);
}

/**
 * 1 件の指摘を受け入れてよいかを判定する（規則 1〜7）。
 *
 * `reproduced` は「同じ語が同じ枠の複数行に出ているか」。再現している指摘は
 * ASR ノイズらしくないので `confidence` では落とさない。
 */
export function reviewIssue(
  draft: IssueDraft,
  options: { reproduced?: boolean; minConfidence?: number } = {}
): IssueReview {
  const minConfidence = Number.isFinite(options.minConfidence)
    ? Number(options.minConfidence)
    : MIN_CONFIDENCE;
  const reproduced = Boolean(options.reproduced);

  const word = String(draft.word ?? '').trim();
  const lineText = String(draft.lineText ?? '');
  if (!word) return { ok: false, reason: REASON_WORD_MISSING, detail: '語が空' };

  if (!wordInText(word, lineText)) {
    return {
      ok: false,
      reason: REASON_WORD_NOT_IN_LINE,
      detail: `字幕に無い語（字幕: ${JSON.stringify(lineText.slice(0, 40))}）`,
    };
  }
  if ([...word].length < MIN_WORD_CHARS) {
    return { ok: false, reason: REASON_WORD_TOO_SHORT, detail: '1 文字の語' };
  }
  if (isKanaOnly(word) || !hasKanji(word)) {
    return { ok: false, reason: REASON_WORD_KANA_ONLY, detail: '漢字を含まない語' };
  }

  const expected = String(draft.expected ?? '').trim();
  if (expected && comparisonKey(expected) === comparisonKey(word)) {
    return { ok: false, reason: REASON_EXPECTED_EQUALS_WORD, detail: '読みが語と同じ' };
  }
  const kind = String(draft.kind ?? '').trim().toLowerCase();
  if (kind === 'misread' && !expected) {
    return { ok: false, reason: REASON_EXPECTED_MISSING, detail: '正しい読みが無い' };
  }

  const heard = String(draft.heard ?? '').trim();
  if (heard && comparisonKey(heard) === comparisonKey(word)) {
    return { ok: false, reason: REASON_HEARD_EQUALS_WORD, detail: '聞こえた文字が語と同じ（差分なし）' };
  }
  if (heard && expected && comparisonKey(heard) === comparisonKey(expected)) {
    // ASR が「正しい読み」をそのまま聞き取れている＝実際にそう読めている。
    return {
      ok: false,
      reason: REASON_HEARD_EQUALS_EXPECTED,
      detail: '聞こえた読みが正しい読みと同じ（誤読なし）',
    };
  }

  const confidence = draft.confidence;
  if (
    typeof confidence === 'number' &&
    Number.isFinite(confidence) &&
    !reproduced &&
    confidence < minConfidence
  ) {
    return {
      ok: false,
      reason: REASON_LOW_CONFIDENCE,
      detail: `confidence=${confidence.toFixed(2)} < ${minConfidence.toFixed(2)}`,
    };
  }

  return { ok: true, reason: '', detail: '' };
}
