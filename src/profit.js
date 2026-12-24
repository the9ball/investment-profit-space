/**
 * 投資利益の計算コア（依存なし）。
 *
 * 税金・手数料は考慮しない概算。金額はすべて同じ通貨単位（円を想定）。
 * 配当・分配金は額面（税引前）で統一する。データ源で税引後の値しか
 * 取れない場合は、その値を入力する前提とする。
 */

/**
 * 有限数であることを検証する。
 *
 * @param {unknown} value 検証対象
 * @param {string} name フィールド名（エラーメッセージ用）
 * @returns {number} 検証済みの数値
 * @throws {TypeError} 数値でない、または有限でない場合
 */
function requireFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

/**
 * 有限かつ0以上であることを検証する。
 *
 * @param {unknown} value 検証対象
 * @param {string} name フィールド名（エラーメッセージ用）
 * @returns {number} 検証済みの数値
 * @throws {TypeError} 数値でない、または有限でない場合
 * @throws {RangeError} 負数の場合
 */
function requireNonNegative(value, name) {
  requireFinite(value, name);
  if (value < 0) {
    throw new RangeError(`${name} must not be negative`);
  }
  return value;
}

/**
 * 入力がオブジェクトであることを検証する。
 *
 * @param {unknown} value 検証対象
 * @param {string} name 引数名（エラーメッセージ用）
 * @returns {object} 検証済みのオブジェクト
 * @throws {TypeError} null、配列、またはオブジェクトでない場合
 */
function requireObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/**
 * 1銘柄×口座の年間利益を計算する。
 *
 * 恒等式:
 *   total = endValue - beginValue - purchases + sales
 *           + (ordinaryDividends + specialDividends - reinvestedDividends)
 *
 * 再投資された分配金は期末評価額に含まれているため、分配として加算せず、
 * 買付としても差し引かない（内部フロー除外）。再投資後に価格変動がなければ
 * 現金受取した場合と利益が一致するが、価格が動けば再投資で増えた口数の
 * 損益分だけ差が出る。purchases には再投資による買付を含めないこと。
 *
 * 特別分配金は元本の払い戻しであり利益ではないため、配当列には含めない。
 * 上昇価値（priceGain）は total から配当列を引いた残差で、価格変動のほか
 * 売却損益や元本払戻しの影響も含む。
 *
 * @param {object} input
 * @param {number} input.beginValue 期首評価額（年内購入の場合は0）
 * @param {number} input.endValue 期末評価額
 * @param {number} [input.purchases=0] 期中の購入額（再投資買付を除く）
 * @param {number} [input.sales=0] 期中の売却額
 * @param {number} [input.ordinaryDividends=0] 普通分配金＋株式配当の総額（再投資分を含む、額面）
 * @param {number} [input.specialDividends=0] 特別分配金の総額（再投資分を含む、額面）
 * @param {number} [input.reinvestedDividends=0] 分配金のうち再投資された額
 * @param {number|null} [input.acquisitionCost=null] 取得総額（平均取得単価×保有数量）。
 *   不明な場合は null。取得利回りの分母に使う。
 * @returns {{dividends: number, priceGain: number, total: number,
 *   yieldOnCost: number|null, acquisitionCost: number|null}}
 *   dividends は配当・分配金列、priceGain は上昇価値、total は合計、
 *   yieldOnCost は取得利回り（取得総額が不明・0以下の場合は null）。
 *   acquisitionCost は入力された取得総額をそのまま返す（不明なら null）。
 *   これにより、戻り値をそのまま aggregateRows の行として渡しても
 *   合計取得利回りが計算できる（付け直し忘れで黙って null にならない）。
 * @throws {TypeError} 入力がオブジェクトでない、または数値が有限でない場合
 * @throws {RangeError} 負数が渡された場合、または再投資額が分配総額を超える場合
 */
export function computeAnnual(input) {
  requireObject(input, 'input');
  const {
    beginValue,
    endValue,
    purchases = 0,
    sales = 0,
    ordinaryDividends = 0,
    specialDividends = 0,
    reinvestedDividends = 0,
    acquisitionCost = null,
  } = input;

  requireNonNegative(beginValue, 'beginValue');
  requireNonNegative(endValue, 'endValue');
  requireNonNegative(purchases, 'purchases');
  requireNonNegative(sales, 'sales');
  requireNonNegative(ordinaryDividends, 'ordinaryDividends');
  requireNonNegative(specialDividends, 'specialDividends');
  requireNonNegative(reinvestedDividends, 'reinvestedDividends');
  if (acquisitionCost !== null) {
    requireNonNegative(acquisitionCost, 'acquisitionCost');
  }
  if (reinvestedDividends > ordinaryDividends + specialDividends) {
    throw new RangeError(
      'reinvestedDividends must not exceed ordinaryDividends + specialDividends',
    );
  }

  const cashDividends =
    ordinaryDividends + specialDividends - reinvestedDividends;
  const total = endValue - beginValue - purchases + sales + cashDividends;
  const dividends = ordinaryDividends;
  const priceGain = total - dividends;
  const yieldOnCost =
    acquisitionCost !== null && acquisitionCost > 0
      ? ordinaryDividends / acquisitionCost
      : null;

  return { dividends, priceGain, total, yieldOnCost, acquisitionCost };
}

/**
 * 現保有分の全期間累計利益を計算する。
 *
 *   total = (currentValue - acquisitionCost) + cumulativeOrdinaryDividends
 *
 * 売却済み銘柄の実現損益は含めない。年間実績の合算とは一致しない別指標。
 * 取得利回りは累計表示では出さないため、戻り値に含めない。
 *
 * @param {object} input
 * @param {number} input.currentValue 現在評価額
 * @param {number} input.acquisitionCost 取得総額（特別分配金による元本調整後の額）
 * @param {number} [input.cumulativeOrdinaryDividends=0] 累計受取配当・普通分配金（額面）
 * @returns {{dividends: number, priceGain: number, total: number}}
 *   dividends は累計配当、priceGain は現在の評価損益、total は合計。
 * @throws {TypeError} 入力がオブジェクトでない、または数値が有限でない場合
 * @throws {RangeError} 負数が渡された場合
 */
export function computeCumulative(input) {
  requireObject(input, 'input');
  const {
    currentValue,
    acquisitionCost,
    cumulativeOrdinaryDividends = 0,
  } = input;

  requireNonNegative(currentValue, 'currentValue');
  requireNonNegative(acquisitionCost, 'acquisitionCost');
  requireNonNegative(
    cumulativeOrdinaryDividends,
    'cumulativeOrdinaryDividends',
  );

  const dividends = cumulativeOrdinaryDividends;
  const priceGain = currentValue - acquisitionCost;
  const total = priceGain + dividends;

  return { dividends, priceGain, total };
}

/**
 * 銘柄行を合計行に集計する。
 *
 * 期間（period）の明示が必須で、取得利回りは年次集計でのみ生成する。
 * 累計集計の戻り値には yieldOnCost / yieldPartial / yieldIncludedCount を
 * 含めない（null で埋めるのではなく、フィールド自体を持たない）。
 *
 * - held が false の行（保有していない期間）は除外し、0円として扱わない。
 * - dividends / priceGain / total のいずれかが null の行は N/A として
 *   合計から外し、partial を true にする。表示側は部分集計であることと
 *   対象数（includedCount / excludedCount）を示すこと。
 * - 合計に含められる行が1件もない場合（全件評価不明、または保有行なし）は
 *   dividends / priceGain / total を null とする。0円とは区別し、
 *   表示側では N/A とすること。
 * - 年次集計の合計取得利回りは、取得総額が分かる行だけを対象に
 *   「対象行の年間配当合計 ÷ 対象行の取得総額合計」で計算する。
 *   合計に含めた行の一部しか対象にできない場合は yieldPartial を true にし、
 *   表示側は利回りが部分集計であることを示すこと。
 *   対象行がない場合は yieldOnCost を null とする（表示は N/A）。
 *
 * @param {Array<object>} rows 銘柄行の配列
 * @param {boolean} rows[].held その期間に保有していたか
 * @param {number|null} rows[].dividends 配当・分配金（不明なら null）
 * @param {number|null} rows[].priceGain 上昇価値（不明なら null）
 * @param {number|null} rows[].total 合計（不明なら null）
 * @param {number|null} [rows[].acquisitionCost=null] 取得総額（不明なら null）
 * @param {number|null} [rows[].annualDividends] その年の配当・分配金。
 *   省略時は dividends を使う。年次集計の取得利回りの分子に使う。
 *   累計集計では使わない。
 * @param {object} options
 * @param {'annual'|'cumulative'} options.period 集計期間。
 *   'annual' は年ごと、'cumulative' は全期間累計。
 * @returns {{
 *   dividends: number|null, priceGain: number|null, total: number|null,
 *   partial: boolean, includedCount: number, excludedCount: number,
 *   yieldOnCost?: number|null, yieldPartial?: boolean,
 *   yieldIncludedCount?: number,
 * }}
 *   includedCount は合計に含めた行数、excludedCount は N/A として外した行数
 *   （held が false の行はどちらにも数えない）。
 *   yieldOnCost / yieldPartial / yieldIncludedCount は年次集計でのみ存在する。
 * @throws {TypeError} rows が配列でない、period が 'annual' / 'cumulative'
 *   のいずれでもない、held が真偽値でない、
 *   または数値フィールドが有限数でも null でもない場合
 * @throws {RangeError} acquisitionCost または annualDividends が負数の場合
 */
export function aggregateRows(rows, options) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array');
  }
  requireObject(options, 'options');
  const { period } = options;
  if (period !== 'annual' && period !== 'cumulative') {
    throw new TypeError("options.period must be 'annual' or 'cumulative'");
  }
  const annual = period === 'annual';

  let dividends = 0;
  let priceGain = 0;
  let total = 0;
  let includedCount = 0;
  let excludedCount = 0;
  let yieldDividends = 0;
  let yieldCost = 0;
  let yieldIncludedCount = 0;

  for (const [index, row] of rows.entries()) {
    requireObject(row, `rows[${index}]`);
    if (typeof row.held !== 'boolean') {
      throw new TypeError(`rows[${index}].held must be a boolean`);
    }
    if (!row.held) {
      continue;
    }

    const {
      dividends: rowDividends,
      priceGain: rowPriceGain,
      total: rowTotal,
      acquisitionCost = null,
      annualDividends = rowDividends,
    } = row;

    for (const [name, value] of [
      ['dividends', rowDividends],
      ['priceGain', rowPriceGain],
      ['total', rowTotal],
    ]) {
      if (value !== null) {
        requireFinite(value, `rows[${index}].${name}`);
      }
    }
    if (acquisitionCost !== null) {
      requireNonNegative(acquisitionCost, `rows[${index}].acquisitionCost`);
    }
    if (annual && annualDividends !== null) {
      requireNonNegative(annualDividends, `rows[${index}].annualDividends`);
    }

    if (rowDividends === null || rowPriceGain === null || rowTotal === null) {
      excludedCount += 1;
      continue;
    }

    dividends += rowDividends;
    priceGain += rowPriceGain;
    total += rowTotal;
    includedCount += 1;

    if (
      annual &&
      acquisitionCost !== null &&
      acquisitionCost > 0 &&
      annualDividends !== null
    ) {
      yieldDividends += annualDividends;
      yieldCost += acquisitionCost;
      yieldIncludedCount += 1;
    }
  }

  const hasIncluded = includedCount > 0;
  const result = {
    dividends: hasIncluded ? dividends : null,
    priceGain: hasIncluded ? priceGain : null,
    total: hasIncluded ? total : null,
    partial: excludedCount > 0,
    includedCount,
    excludedCount,
  };
  if (annual) {
    result.yieldOnCost =
      yieldIncludedCount > 0 ? yieldDividends / yieldCost : null;
    result.yieldPartial = yieldIncludedCount < includedCount;
    result.yieldIncludedCount = yieldIncludedCount;
  }
  return result;
}
