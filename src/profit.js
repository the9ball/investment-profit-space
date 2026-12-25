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
/**
 * 上限を浮動小数点誤差の範囲だけ超えた値を上限へ補正する。
 *
 * 按分計算（例: 全額再投資を普通／特別へ比例配分）では、数学的には
 * 上限以内でも端数でわずかに超えることがある。その範囲だけを
 * 補正し、本当に超過する入力はそのまま返して呼び出し側で弾く。
 *
 * @param {number} value 検証対象（0以上であること）
 * @param {number} limit 上限
 * @returns {number} 補正後の値（誤差範囲を超える超過は元の値）
 */
function clampToLimitWithinFloatingError(value, limit) {
  if (value <= limit) {
    return value;
  }
  const tolerance = Math.max(limit, 1) * 1e-12;
  return value - limit <= tolerance ? limit : value;
}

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
 * 売却損益列（priceGain）は total から配当列を引いた残差で、価格変動のほか
 * 実現損益（売却で確定した損益）や元本払戻しの影響も含む。
 * なお全期間累計（computeCumulative）の priceGain は現在評価額−取得総額、
 * すなわち保有中の評価損益のみで、売却済み分の実現損益は含まない。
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
 *   不明な場合は null。yieldDenominator が未指定・null の場合の
 *   取得利回りの分母（フォールバック先）に使う。
 * @param {Array<object>|null} [input.dividendPayments=null] 配当・分配金の
 *   支払いごとの明細（summarizeDividendPayments 参照）。渡した場合は
 *   ordinaryDividends / specialDividends / reinvestedDividends を明細から
 *   集計する。二重計上を防ぐため、明細と合計額の同時指定はエラーとする。
 * @param {number|null} [input.year=null] 明細をこの支払年のものだけに絞る。
 *   省略時は渡された明細すべてをその年のものとして扱う。
 * @param {number|null} [input.averageAcquisitionPrice=null] 平均取得単価
 *   （株式は円/株、投資信託は円/1万口）。明細がある場合、取得利回りの
 *   分母を普通分配金の各支払いの対象数量×平均取得価格の平均で按分するために使う。
 * @param {number} [input.unitBasis=1] 価格の単位数量。株式は1、投資信託は
 *   10000（1万口あたり表示）とする。
 * @param {number|null} [input.yieldDenominator] 解決済みの取得利回りの分母。
 *   resolveAnnualDividends（明細優先・年次入力フォールバック）の戻り値を
 *   そのままスプレッドして渡す想定で、指定時は acquisitionCost より優先する
 *   （按分後の分母が取得総額と違っても按分値で割る）。null で
 *   acquisitionCost がある場合は、取得総額へフォールバックして概算扱いとする。
 *   dividendPayments との同時指定はエラーとする（明細を渡した場合は
 *   computeAnnual の中で集計・按分するため）。
 * @param {boolean} [input.yieldApproximate] 解決済みの概算フラグ。
 *   省略時は年次入力フォールバックとして、普通分配金が正なら true とする。
 *   按分済みの分母を正確な値として扱いたい場合は false を明示すること
 *   （resolveAnnualDividends の戻り値をスプレッドすれば自動で入る）。
 * @param {boolean} [input.yieldDenominatorFallback] 解決済みの
 *   分母フォールバックフラグ。省略時は true（取得総額フォールバック扱い）。
 * @returns {{dividends: number, priceGain: number, total: number,
 *   yieldOnCost: number|null, acquisitionCost: number|null,
 *   yieldDenominator: number|null, yieldApproximate: boolean,
 *   yieldDenominatorFallback: boolean}}
 *   yieldDenominatorFallback は分母が按分ではなく取得総額フォールバック
 *   であること。分母が分かる普通分配金0円の年は個別利回り0%で
 *   概算マーカー不要だが、合計利回りでは分母の根拠として概算伝播に使う。
 *   dividends は配当・分配金列、priceGain は売却損益列（残差）、total は合計、
 *   yieldOnCost は取得利回り（分母が不明・0以下の場合は、普通分配金が
 *   0円の年でも 0% ではなく null とし、表示は N/A とする。0% になるのは
 *   分母が正の値として分かる場合だけである）。
 *   acquisitionCost は取得利回りの分母として使った額を返す（不明なら null）。
 *   明細から按分した場合はその按分後の分母になる。これにより、戻り値を
 *   そのまま aggregateRows の行として渡しても合計取得利回りが計算できる
 *   （付け直し忘れで黙って null にならない）。
 *   yieldDenominator は分母そのもの、yieldApproximate は按分できず
 *   取得総額にフォールバックした（年次入力フォールバックを含む）概算かどうか。
 * @throws {TypeError} 入力がオブジェクトでない、数値が有限でない、
 *   明細と合計額が同時指定された場合、または明細と解決済みの
 *   分母・フラグが同時指定された場合
 * @throws {RangeError} 負数が渡された場合、または再投資額が分配総額を超える場合
 */
export function computeAnnual(input) {
  requireObject(input, 'input');
  const {
    beginValue,
    endValue,
    purchases = 0,
    sales = 0,
    acquisitionCost = null,
    dividendPayments = null,
    year = null,
    averageAcquisitionPrice = null,
    unitBasis = 1,
  } = input;
  let {
    ordinaryDividends = 0,
    specialDividends = 0,
    reinvestedDividends = 0,
  } = input;

  requireNonNegative(beginValue, 'beginValue');
  requireNonNegative(endValue, 'endValue');
  requireNonNegative(purchases, 'purchases');
  requireNonNegative(sales, 'sales');
  if (acquisitionCost !== null) {
    requireNonNegative(acquisitionCost, 'acquisitionCost');
  }
  if (averageAcquisitionPrice !== null) {
    requireNonNegative(averageAcquisitionPrice, 'averageAcquisitionPrice');
  }
  requireFinite(unitBasis, 'unitBasis');
  if (unitBasis <= 0) {
    throw new RangeError('unitBasis must be positive');
  }
  if (year !== null && !Number.isInteger(year)) {
    throw new TypeError('year must be an integer or null');
  }

  // resolveAnnualDividends などで解決済みの分母・フラグ。
  // undefined は未指定として扱う（スプレッドで入る値も含め、明示値だけを見る）
  const hasResolvedDenominator =
    Object.hasOwn(input, 'yieldDenominator') &&
    input.yieldDenominator !== undefined;
  const hasResolvedApproximate =
    Object.hasOwn(input, 'yieldApproximate') &&
    input.yieldApproximate !== undefined;
  const hasResolvedFallback =
    Object.hasOwn(input, 'yieldDenominatorFallback') &&
    input.yieldDenominatorFallback !== undefined;
  if (hasResolvedDenominator && input.yieldDenominator !== null) {
    requireNonNegative(input.yieldDenominator, 'yieldDenominator');
  }
  for (const [name, present] of [
    ['yieldApproximate', hasResolvedApproximate],
    ['yieldDenominatorFallback', hasResolvedFallback],
  ]) {
    if (present && typeof input[name] !== 'boolean') {
      throw new TypeError(`${name} must be a boolean`);
    }
  }
  if (
    dividendPayments !== null &&
    (hasResolvedDenominator || hasResolvedApproximate || hasResolvedFallback)
  ) {
    throw new TypeError(
      'yieldDenominator / yieldApproximate / yieldDenominatorFallback ' +
        'must not be combined with dividendPayments ' +
        '(computeAnnual resolves them from the payments)',
    );
  }

  let yieldDenominator = null;
  let yieldApproximate = false;
  let yieldDenominatorFallback = false;
  if (dividendPayments !== null) {
    for (const name of [
      'ordinaryDividends',
      'specialDividends',
      'reinvestedDividends',
    ]) {
      if (Object.hasOwn(input, name) && input[name] !== undefined) {
        throw new TypeError(
          `${name} must not be combined with dividendPayments (double counting)`,
        );
      }
    }
    const summary = summarizeDividendPayments(dividendPayments, {
      year,
      averageAcquisitionPrice,
      acquisitionCost,
      unitBasis,
    });
    ordinaryDividends = summary.ordinaryDividends;
    specialDividends = summary.specialDividends;
    reinvestedDividends = summary.reinvestedDividends;
    yieldDenominator = summary.yieldDenominator;
    yieldApproximate = summary.yieldApproximate;
    yieldDenominatorFallback = summary.yieldDenominatorFallback;
  }

  requireNonNegative(ordinaryDividends, 'ordinaryDividends');
  requireNonNegative(specialDividends, 'specialDividends');
  requireNonNegative(reinvestedDividends, 'reinvestedDividends');

  if (dividendPayments === null) {
    // 明細なしの年次入力は、resolveAnnualDividends のフォールバックと
    // 同じ扱いにする。解決済みの分母・フラグが渡されていればそれを優先し、
    // なければ取得総額を分母とする概算（普通分配金0円なら概算マーカー不要）
    // とする。これにより、解決結果をスプレッドした場合と年次入力を
    // 直接渡した場合で利回りとフラグが食い違わない。
    yieldDenominator = hasResolvedDenominator
      ? input.yieldDenominator
      : acquisitionCost;
    yieldApproximate = hasResolvedApproximate
      ? input.yieldApproximate
      : ordinaryDividends > 0;
    yieldDenominatorFallback = hasResolvedFallback
      ? input.yieldDenominatorFallback
      : true;
    if (yieldDenominator === null && acquisitionCost !== null) {
      // 解決時点で分母不明（null）でも、取得総額が渡されていれば
      // 黙って null にせず取得総額へフォールバックして概算扱いにする
      yieldDenominator = acquisitionCost;
      yieldApproximate = ordinaryDividends > 0;
      yieldDenominatorFallback = true;
    }
  }
  reinvestedDividends = clampToLimitWithinFloatingError(
    reinvestedDividends,
    ordinaryDividends + specialDividends,
  );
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
    yieldDenominator !== null && yieldDenominator > 0
      ? ordinaryDividends / yieldDenominator
      : null;

  return {
    dividends,
    priceGain,
    total,
    yieldOnCost,
    acquisitionCost: yieldDenominator,
    yieldDenominator,
    yieldApproximate,
    yieldDenominatorFallback,
  };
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
 * 累計集計の戻り値には yieldOnCost / yieldPartial / yieldIncludedCount /
 * yieldApproximate を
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
 * @param {number|null} rows[].priceGain 売却損益（不明なら null）
 * @param {number|null} rows[].total 合計（不明なら null）
 * @param {number|null} [rows[].acquisitionCost=null] 取得利回りの分母
 *   （取得総額、または配当明細から按分した対象取得額。不明なら null）。
 *   computeAnnual の戻り値をそのまま渡す場合は按分後の分母が入るため、
 *   累計計算の取得総額として流用しないこと。
 * @param {boolean} [rows[].yieldApproximate=false] 分母が概算かどうか。
 *   年次集計では、対象行に概算が含まれれば合計にも伝播する。
 * @param {boolean} [rows[].yieldDenominatorFallback=false] 分母が按分ではなく
 *   取得総額フォールバックかどうか。普通分配金0円の行でも、合計利回りの
 *   分母根拠として概算伝播に使う。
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
 *   yieldIncludedCount?: number, yieldApproximate?: boolean,
 * }}
 *   includedCount は合計に含めた行数、excludedCount は N/A として外した行数
 *   （held が false の行はどちらにも数えない）。
 *   yieldOnCost / yieldPartial / yieldIncludedCount / yieldApproximate は
 *   年次集計でのみ存在する。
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
  let yieldApproximate = false;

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
      if (
        row.yieldApproximate === true ||
        row.yieldDenominatorFallback === true
      ) {
        yieldApproximate = true;
      }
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
    result.yieldApproximate = yieldApproximate;
  }
  return result;
}

/**
 * 支払日文字列（YYYY-MM-DD）を検証し、年を返す。
 *
 * @param {unknown} value 検証対象
 * @param {string} name フィールド名（エラーメッセージ用）
 * @returns {number} 支払年
 * @throws {TypeError} 形式が不正、または実在しない日付の場合
 */
function requirePaymentYear(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError(`${name} must be a YYYY-MM-DD date string`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    throw new TypeError(`${name} must be a real calendar date`);
  }
  return y;
}

/**
 * 配当・分配金の明細1件を検証し、正規化した値を返す。
 *
 * 明細の形:
 *   paymentDate        支払日（YYYY-MM-DD）。計上年は支払日の年とする。
 *   kind               'ordinary'（普通分配金・株式配当）または
 *                      'special'（特別分配金）。省略時は 'ordinary'。
 *   eligibleQuantity   配当対象の数量（株数/口数）。不明なら null。
 *                      途中で買い増し・売却すると支払いごとに異なる。
 *   amountPerUnit      1株あたり、または1万口あたりの金額。不明なら null。
 *   amount             受取額（額面）。省略時は eligibleQuantity と
 *                      amountPerUnit から計算する（投資信託は unitBasis で割る）。
 *   reinvestedAmount   うち再投資された額。省略時は0。
 *
 * @param {object} payment 明細
 * @param {number} index 明細の位置（エラーメッセージ用）
 * @param {number} unitBasis 価格の単位数量（株式1、投資信託10000）
 * @returns {{year: number, kind: string, eligibleQuantity: number|null,
 *   amount: number, reinvestedAmount: number}}
 */
function normalizeDividendPayment(payment, index, unitBasis) {
  const name = `dividendPayments[${index}]`;
  requireObject(payment, name);
  const year = requirePaymentYear(payment.paymentDate, `${name}.paymentDate`);
  const kind = payment.kind ?? 'ordinary';
  if (kind !== 'ordinary' && kind !== 'special') {
    throw new TypeError(`${name}.kind must be 'ordinary' or 'special'`);
  }
  const eligibleQuantity = payment.eligibleQuantity ?? null;
  if (eligibleQuantity !== null) {
    requireNonNegative(eligibleQuantity, `${name}.eligibleQuantity`);
  }
  const amountPerUnit = payment.amountPerUnit ?? null;
  if (amountPerUnit !== null) {
    requireNonNegative(amountPerUnit, `${name}.amountPerUnit`);
  }
  let amount = payment.amount ?? null;
  if (amount === null) {
    if (eligibleQuantity === null || amountPerUnit === null) {
      throw new TypeError(
        `${name}.amount is required when eligibleQuantity or amountPerUnit is unknown`,
      );
    }
    amount = (eligibleQuantity * amountPerUnit) / unitBasis;
  }
  requireNonNegative(amount, `${name}.amount`);
  if (eligibleQuantity === 0) {
    // 対象数量0の支払い明細は実在し得ない。金額0円でも分母平均へ
    // 対象取得額0として入り利回りを歪めるため、金額によらず弾く
    throw new RangeError(`${name}.eligibleQuantity must not be 0`);
  }
  const reinvestedAmount = clampToLimitWithinFloatingError(
    requireNonNegative(
      payment.reinvestedAmount ?? 0,
      `${name}.reinvestedAmount`,
    ),
    amount,
  );
  if (reinvestedAmount > amount) {
    throw new RangeError(
      `${name}.reinvestedAmount must not exceed ${name}.amount`,
    );
  }
  return { year, kind, eligibleQuantity, amount, reinvestedAmount };
}

/**
 * 配当・分配金の支払い明細を集計する。
 *
 * 年ごとの配当は、その年に支払われた明細の合計とする。特別分配金は
 * 元本の払い戻しのため配当列（ordinaryDividends）には含めず、
 * 年間利益の恒等式では ordinary + special - reinvested として使う。
 *
 * 取得利回りの分母（yieldDenominator）は、普通分配金の各支払いについて
 * 「対象数量 × 平均取得価格 ÷ unitBasis」を求め、その平均とする。
 * 途中で買い増して対象株数が変わっても、権利確定時点の保有分だけが
 * 分母に入る。対象数量や平均取得価格が不明な支払いがある場合は、
 * 取得総額（acquisitionCost）にフォールバックし yieldApproximate を
 * true とする（表示側は概算である旨を示すこと）。フォールバック先も
 * 不明なら分母は null（利回りは N/A）。
 *
 * @param {Array<object>} payments 明細の配列（形は normalizeDividendPayment 参照）
 * @param {object} [options]
 * @param {number|null} [options.year=null] この支払年の明細だけを集計する
 * @param {number|null} [options.averageAcquisitionPrice=null] 平均取得単価
 *   （株式は円/株、投資信託は円/1万口）
 * @param {number|null} [options.acquisitionCost=null] 取得総額（分母のフォールバック）
 * @param {number} [options.unitBasis=1] 価格の単位数量（株式1、投資信託10000）
 * @returns {{ordinaryDividends: number, specialDividends: number,
 *   reinvestedDividends: number, cashDividends: number, paymentCount: number,
 *   yieldDenominator: number|null, yieldApproximate: boolean,
 *   yieldDenominatorFallback: boolean}}
 *   yieldDenominatorFallback は分母が按分ではなく取得総額フォールバック
 *   であること。分母が分かる普通分配金0円の年は個別利回り0%で
 *   概算マーカー不要だが、合計利回りでは分母の根拠として概算伝播に使う。
 *   分母が不明・0以下の場合は普通分配金0円でも利回りは null（N/A）とする。
 * @throws {TypeError} 明細やオプションが不正な場合
 * @throws {RangeError} 負数、または再投資額が受取額を超える場合
 */
export function summarizeDividendPayments(payments, options = {}) {
  if (!Array.isArray(payments)) {
    throw new TypeError('dividendPayments must be an array');
  }
  requireObject(options, 'options');
  const {
    year = null,
    averageAcquisitionPrice = null,
    acquisitionCost = null,
    unitBasis = 1,
  } = options;
  if (year !== null && !Number.isInteger(year)) {
    throw new TypeError('options.year must be an integer or null');
  }
  if (averageAcquisitionPrice !== null) {
    requireNonNegative(averageAcquisitionPrice, 'averageAcquisitionPrice');
  }
  if (acquisitionCost !== null) {
    requireNonNegative(acquisitionCost, 'acquisitionCost');
  }
  requireFinite(unitBasis, 'unitBasis');
  if (unitBasis <= 0) {
    throw new RangeError('unitBasis must be positive');
  }

  let ordinaryDividends = 0;
  let specialDividends = 0;
  let reinvestedDividends = 0;
  let paymentCount = 0;
  const ordinaryCosts = [];
  let ordinaryCostUnknown = false;

  for (const [index, payment] of payments.entries()) {
    const normalized = normalizeDividendPayment(payment, index, unitBasis);
    if (year !== null && normalized.year !== year) {
      continue;
    }
    paymentCount += 1;
    reinvestedDividends += normalized.reinvestedAmount;
    if (normalized.kind === 'special') {
      specialDividends += normalized.amount;
      continue;
    }
    ordinaryDividends += normalized.amount;
    if (
      normalized.eligibleQuantity !== null &&
      averageAcquisitionPrice !== null
    ) {
      ordinaryCosts.push(
        (normalized.eligibleQuantity * averageAcquisitionPrice) / unitBasis,
      );
    } else {
      ordinaryCostUnknown = true;
    }
  }

  let yieldDenominator = null;
  let yieldApproximate = false;
  let yieldDenominatorFallback = false;
  if (ordinaryCosts.length > 0 && !ordinaryCostUnknown) {
    yieldDenominator =
      ordinaryCosts.reduce((sum, cost) => sum + cost, 0) /
      ordinaryCosts.length;
  } else if (acquisitionCost !== null) {
    // 按分できない場合は取得総額で割る概算にフォールバックする。
    // 普通分配金が0円の年（明細なし・特別分配金のみ含む）は、分母が
    // 分かれば利回り0%で確定するため、分母は取得総額とし概算マーカーは
    // 付けない（分母自体が不明な場合は上の分岐に入らず null のまま）。
    yieldDenominator = acquisitionCost;
    yieldDenominatorFallback = true;
    yieldApproximate = ordinaryDividends > 0;
  } else if (ordinaryDividends > 0) {
    yieldApproximate = true;
    yieldDenominatorFallback = true;
  }

  return {
    ordinaryDividends,
    specialDividends,
    reinvestedDividends,
    cashDividends:
      ordinaryDividends + specialDividends - reinvestedDividends,
    paymentCount,
    yieldDenominator,
    yieldApproximate,
    yieldDenominatorFallback,
  };
}

/**
 * 年ごとの配当合計を、明細優先・年次入力フォールバックで解決する。
 *
 * 実績明細（forecast でない明細）がある年は明細合計だけを使い、年次データへ
 * 直接入力された合計額は使わない（二重計上防止）。明細がない年だけ
 * フォールバック値を使う。予測明細（forecast）だけがある年は、年次入力の
 * 実績を消さず、フォールバック実績に予測明細を加算する
 * （source は 'fallback+forecast'）。前提として、フォールバックは予測分を
 * 含まない実績であり、実績が年次入力へ更新された後は対応する予測明細を
 * 残さないこと（残すと加算で二重計上になる）。フォールバックが全て0なら予測のみ
 * （source は 'payments'）。
 * 表示側は source を見て、どちらの値か分かるようにすること。
 *
 * 戻り値は computeAnnual へそのままスプレッドして渡せる
 * （computeAnnual({ ...年次入力, ...解決結果 })）。その場合、按分後の
 * yieldDenominator と概算フラグが取得総額より優先され、computeAnnual の
 * 戻り値を aggregateRows へ渡すまで分母と概算伝播が保たれる。
 *
 * @param {object} input
 * @param {Array<object>} [input.dividendPayments=[]] 明細の配列
 * @param {number} input.year 対象年
 * @param {number} [input.fallbackOrdinaryDividends=0] 年次入力の普通分配金合計
 * @param {number} [input.fallbackSpecialDividends=0] 年次入力の特別分配金合計
 * @param {number} [input.fallbackReinvestedDividends=0] 年次入力の再投資額
 * @param {number|null} [input.averageAcquisitionPrice=null] 平均取得単価
 * @param {number|null} [input.acquisitionCost=null] 取得総額（分母のフォールバック）
 * @param {number} [input.unitBasis=1] 価格の単位数量（株式1、投資信託10000）
 * @returns {object} summarizeDividendPayments の戻り値に
 *   source（'payments' / 'fallback' / 'fallback+forecast'）を加えたもの
 */
export function resolveAnnualDividends(input) {
  requireObject(input, 'input');
  const {
    dividendPayments = [],
    year,
    fallbackOrdinaryDividends = 0,
    fallbackSpecialDividends = 0,
    fallbackReinvestedDividends = 0,
    averageAcquisitionPrice = null,
    acquisitionCost = null,
    unitBasis = 1,
  } = input;
  if (!Number.isInteger(year)) {
    throw new TypeError('year must be an integer');
  }
  if (!Array.isArray(dividendPayments)) {
    throw new TypeError('dividendPayments must be an array');
  }
  const isForecast = (p) => p?.forecast === true || p?.forecast === 1;
  const actualPayments = dividendPayments.filter((p) => !isForecast(p));
  const forecastPayments = dividendPayments.filter(isForecast);
  const summarize = (payments) =>
    summarizeDividendPayments(payments, {
      year,
      averageAcquisitionPrice,
      acquisitionCost,
      unitBasis,
    });
  const actualSummary = summarize(actualPayments);
  if (actualSummary.paymentCount > 0) {
    // 実績明細がある年は従来どおり明細優先（予測込みなら予測も含める）。
    return { ...summarize(dividendPayments), source: 'payments' };
  }
  requireNonNegative(fallbackOrdinaryDividends, 'fallbackOrdinaryDividends');
  requireNonNegative(fallbackSpecialDividends, 'fallbackSpecialDividends');
  requireNonNegative(
    fallbackReinvestedDividends,
    'fallbackReinvestedDividends',
  );
  if (
    fallbackReinvestedDividends >
    fallbackOrdinaryDividends + fallbackSpecialDividends
  ) {
    throw new RangeError(
      'fallbackReinvestedDividends must not exceed fallback ordinary + special',
    );
  }
  const forecastSummary = summarize(forecastPayments);
  const hasFallback =
    fallbackOrdinaryDividends > 0 ||
    fallbackSpecialDividends > 0 ||
    fallbackReinvestedDividends > 0;
  if (forecastSummary.paymentCount > 0 && !hasFallback) {
    return { ...forecastSummary, source: 'payments' };
  }
  const ordinaryDividends =
    fallbackOrdinaryDividends + forecastSummary.ordinaryDividends;
  return {
    ordinaryDividends,
    specialDividends:
      fallbackSpecialDividends + forecastSummary.specialDividends,
    reinvestedDividends:
      fallbackReinvestedDividends + forecastSummary.reinvestedDividends,
    cashDividends:
      fallbackOrdinaryDividends +
      fallbackSpecialDividends -
      fallbackReinvestedDividends +
      forecastSummary.cashDividends,
    paymentCount: forecastSummary.paymentCount,
    yieldDenominator: acquisitionCost,
    yieldApproximate: ordinaryDividends > 0,
    yieldDenominatorFallback: true,
    source:
      forecastSummary.paymentCount > 0 ? 'fallback+forecast' : 'fallback',
  };
}

/**
 * 累計配当（普通分配金・株式配当）を明細から集計する。
 *
 * 明細が始まる前の過去分は initialOrdinaryDividends（手入力初期値）で
 * 補正する。初期値は明細と重ならない期間の分だけを入れること
 * （二重計上防止のため、対象期間と根拠を保持する運用とする）。
 * 特別分配金は元本の払い戻しのため含めない。
 *
 * @param {Array<object>} payments 明細の配列
 * @param {object} [options]
 * @param {number} [options.initialOrdinaryDividends=0] 明細開始前の累計初期値
 * @param {number} [options.unitBasis=1] 価格の単位数量（株式1、投資信託10000）
 * @returns {number} 累計配当
 */
export function computeCumulativeDividends(payments, options = {}) {
  requireObject(options, 'options');
  const { initialOrdinaryDividends = 0, unitBasis = 1 } = options;
  requireNonNegative(initialOrdinaryDividends, 'initialOrdinaryDividends');
  const summary = summarizeDividendPayments(payments, { unitBasis });
  return initialOrdinaryDividends + summary.ordinaryDividends;
}

/**
 * 保有数量と価格から取得総額・現在評価額を計算する。
 *
 * 株式・ETFは平均取得単価と現在価格（円/株）、投資信託は平均取得価額と
 * 基準価額（どちらも1万口あたりの円）で表す。現在価格は前日終値程度の
 * 精度でよい（リアルタイム性は不要）。価格の日付は表示側で保持すること。
 *
 * @param {object} input
 * @param {number|null} [input.quantity=null] 保有数量（株数/口数）
 * @param {number|null} [input.averageAcquisitionPrice=null] 平均取得単価
 * @param {number|null} [input.currentPrice=null] 現在価格（基準価額）
 * @param {number} [input.unitBasis=1] 価格の単位数量（株式1、投資信託10000）
 * @returns {{acquisitionCost: number|null, currentValue: number|null}}
 *   数量や価格が不明な項目は null（0円と区別する）。
 */
export function computeHoldingValues(input) {
  requireObject(input, 'input');
  const {
    quantity = null,
    averageAcquisitionPrice = null,
    currentPrice = null,
    unitBasis = 1,
  } = input;
  requireFinite(unitBasis, 'unitBasis');
  if (unitBasis <= 0) {
    throw new RangeError('unitBasis must be positive');
  }
  for (const [name, value] of [
    ['quantity', quantity],
    ['averageAcquisitionPrice', averageAcquisitionPrice],
    ['currentPrice', currentPrice],
  ]) {
    if (value !== null) {
      requireNonNegative(value, name);
    }
  }
  return {
    acquisitionCost:
      quantity !== null && averageAcquisitionPrice !== null
        ? (quantity * averageAcquisitionPrice) / unitBasis
        : null,
    currentValue:
      quantity !== null && currentPrice !== null
        ? (quantity * currentPrice) / unitBasis
        : null,
  };
}
