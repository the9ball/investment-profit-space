/**
 * 銘柄詳細の文字列ファジー検索（依存なし）。
 *
 * 正規化で全角/半角（NFKC）、大文字/小文字、ひらがな/カタカナ
 * （小書きカナ含む）、空白・記号の違いを吸収し、部分一致を上位に、
 * 文字が順番に現れるサブシーケンス一致（飛ばし入力）を次に、
 * スコア順で並べる。空白区切りの複数語は AND 検索とする。
 */

// 小書きカナを通常のカナへ寄せる
const SMALL_KANA = {
  ァ: 'ア',
  ィ: 'イ',
  ゥ: 'ウ',
  ェ: 'エ',
  ォ: 'オ',
  ッ: 'ツ',
  ャ: 'ヤ',
  ュ: 'ユ',
  ョ: 'ヨ',
  ヮ: 'ワ',
  ヵ: 'カ',
  ヶ: 'ケ',
};

/**
 * 検索用に文字列を正規化する。
 *
 * - NFKC で全角英数・半角カナなどを統一する
 * - 大文字/小文字を区別しない
 * - ひらがなをカタカナへ寄せ、小書きカナを通常のカナへ寄せる
 * - 空白・句読点・記号を取り除く
 *
 * @param {unknown} value 正規化対象（文字列以外は空文字として扱う）
 * @returns {string} 正規化後の文字列
 */
export function normalizeForSearch(value) {
  if (typeof value !== 'string') {
    return '';
  }
  let normalized = value.normalize('NFKC').toLowerCase();
  // ひらがな（ぁ-ゖ）をカタカナへ
  normalized = normalized.replace(/[ぁ-ゖ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60),
  );
  normalized = normalized.replace(
    /[ァィゥェォッャュョヮヵヶ]/g,
    (ch) => SMALL_KANA[ch] ?? ch,
  );
  // 空白・句読点・記号を除去する（長音符ー は残す）
  normalized = normalized.replace(/[\s\p{P}\p{S}]/gu, '');
  return normalized;
}

/**
 * 正規化済みクエリ1語と正規化済みテキストの一致スコアを返す。
 *
 * 部分一致は 1000 点台（出現位置が早いほど高い）、サブシーケンス一致は
 * 500 点台（飛ばした文字数が少ないほど高い）。一致しなければ null。
 *
 * @param {string} term 正規化済みの検索語
 * @param {string} text 正規化済みの対象テキスト
 * @returns {number|null} スコア（大きいほど上位）、不一致なら null
 */
function scoreTerm(term, text) {
  if (term === '') {
    return 0;
  }
  const index = text.indexOf(term);
  if (index !== -1) {
    // 出現位置が後ろでもサブシーケンス一致（500点台）より上位に保つ
    return Math.max(600, 1000 - index);
  }
  // サブシーケンス一致: クエリの文字が順番に現れるか
  let pos = 0;
  let firstPos = -1;
  let lastPos = -1;
  for (const ch of term) {
    const found = text.indexOf(ch, pos);
    if (found === -1) {
      return null;
    }
    if (firstPos === -1) {
      firstPos = found;
    }
    lastPos = found;
    pos = found + 1;
  }
  const gaps = lastPos - firstPos + 1 - term.length;
  return 500 - gaps * 10 - firstPos;
}

/**
 * クエリがテキストにファジー一致するか判定し、スコアを返す。
 *
 * 空白区切りの複数語はすべて一致した場合のみ一致とし（AND）、
 * スコアは各語の合計とする。空クエリはスコア0で一致する。
 *
 * @param {string} query 検索クエリ
 * @param {string} text 対象テキスト
 * @returns {number|null} スコア（大きいほど上位）、不一致なら null
 */
export function fuzzyScore(query, text) {
  const terms = String(query ?? '')
    .split(/\s+/)
    .map(normalizeForSearch)
    .filter((term) => term !== '');
  if (terms.length === 0) {
    return 0;
  }
  const normalizedText = normalizeForSearch(text);
  let total = 0;
  for (const term of terms) {
    const score = scoreTerm(term, normalizedText);
    if (score === null) {
      return null;
    }
    total += score;
  }
  return total;
}

/**
 * 項目の配列をファジー検索し、一致した項目をスコア順に返す。
 *
 * 対象テキストは、項目が文字列ならその文字列、オブジェクトなら
 * options.fields で指定したフィールド（省略時は文字列値すべて）を
 * 連結したものとする。銘柄検索では銘柄名・銘柄コード・証券会社・
 * 口座区分・種別などを fields に指定する想定。
 * 空クエリの場合は全項目を元の順序で返す。
 *
 * @template T
 * @param {Array<T>} items 検索対象の配列
 * @param {string} query 検索クエリ
 * @param {object} [options]
 * @param {Array<string>} [options.fields] オブジェクト項目で対象にするフィールド名
 * @returns {Array<{item: T, score: number}>} 一致項目とスコア（降順、同点は元の順序）
 * @throws {TypeError} items が配列でない場合
 */
export function fuzzySearch(items, query, options = {}) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }
  const fields = options?.fields ?? null;
  const results = [];
  for (const [index, item] of items.entries()) {
    let text;
    if (typeof item === 'string') {
      text = item;
    } else if (item !== null && typeof item === 'object') {
      const values =
        fields !== null
          ? fields.map((field) => item[field])
          : Object.values(item);
      text = values
        .filter((value) => typeof value === 'string' || typeof value === 'number')
        .join(' ');
    } else {
      text = '';
    }
    const score = fuzzyScore(query, text);
    if (score !== null) {
      results.push({ item, score, index });
    }
  }
  results.sort((a, b) => b.score - a.score || a.index - b.index);
  return results.map(({ item, score }) => ({ item, score }));
}
