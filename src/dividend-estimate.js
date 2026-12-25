/**
 * 公開情報の単価から配当・分配金を推定するコア（PoC）。
 *
 * 配当・分配金の実績CSVは前提にせず、公開情報で取れる単価
 * （株式は1株当たり配当、投資信託は1万口当たり分配金）と、取引履歴
 * から復元した基準日・決算日時点の保有数量を掛けて推定明細を作る。
 * 単価イベント自体の自動取得（EDINET抽出、協会CSV取り込みなど）は
 * 次の段階であり、ここでは手入力または将来の取り込みで供給された
 * イベントを受け取るだけである。
 *
 * 口座区分（特定口座、NISA口座など）は扱わず、同じ銘柄は口座と
 * 証券会社をまたいで合算する。税金・手数料は考慮外の概算である。
 * 株式分割は、明示分類された kind=stock_split の取引として反映する
 * （src/stock-split.js）。分割分は数量だけを増やし、取得原価総額は
 * 変えず、平均取得価格は比率に応じて下がる。配当対象になるのは
 * 効力発生日（受渡日）以降の基準日からであり、効力発生日より前の
 * 基準日では分割前の株数×分割前の配当単価で推定する。効力発生日
 * 以降・CSV分割行の約定日前のスナップショットは、分割反映後の
 * 数量・平均取得価格であることを前提とし、その分割行は反映済み
 * として再適用しない。株式併合は
 * 反映できないため、併合があった銘柄はスナップショットを取り直すか
 * 数量と平均取得価格を比率に合わせて手入力で補正する必要がある。
 *
 * 再投資取引（kind=reinvest）は分配イベント自体とは別に数量と個別元本を
 * 更新する。分配イベントは数量を増やさないため二重に増えない。推定明細
 * には、決算日以降・次回決算日より前の同じ銘柄の再投資取引の金額合計を
 * 推定分配総額で頭打ちにして reinvestedAmount として紐付け、普通／特別
 * へ比例配分する。入庫（kind=transfer_in）は単価があれば加重平均に使い、
 * なければ平均取得価格を不明にする。株式分割（kind=stock_split）は
 * 数量だけを増やし、平均取得価格を引き下げる。
 */

import { instrumentKey } from './trade-csv.js';

function requireObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function requireDate(value, name) {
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
  return value;
}

function requireNonNegative(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative number`);
  }
  return value;
}

/**
 * 按分結果を0以上・受取額以下へ補正する。ただし浮動小数点誤差の
 * 範囲（上限に対する相対1e-12）を超えるずれは補正せず、そのまま
 * 返して集計側の超過検証で弾かせる。
 */
function clampAllocatedWithinFloatingError(value, amount, scale) {
  // 端数の大きさは按分の母数（分配総額）の規模で決まるため、
  // 受取額が小さい側でも総額を基準に誤差範囲を取る。
  const tolerance = Math.max(amount, scale, 1) * 1e-12;
  if (value < 0 && value >= -tolerance) {
    return 0;
  }
  if (value > amount && value - amount <= tolerance) {
    return amount;
  }
  return value;
}

function unitBasis(assetType) {
  return assetType === 'fund' ? 10000 : 1;
}

function normalizePosition(position, index) {
  const name = `snapshot.positions[${index}]`;
  requireObject(position, name);
  const quantity = requireNonNegative(position.quantity, `${name}.quantity`);
  const averagePrice = position.averagePrice ?? null;
  if (averagePrice !== null) {
    requireNonNegative(averagePrice, `${name}.averagePrice`);
  }
  return {
    assetType: position.assetType,
    code: position.code ?? null,
    name: position.name ?? '',
    instrumentKey: instrumentKey(position),
    quantity,
    averagePrice,
  };
}

function normalizeTrade(trade, index) {
  const name = `trades[${index}]`;
  requireObject(trade, name);
  if (trade.side !== 'buy' && trade.side !== 'sell') {
    throw new TypeError(`${name}.side must be 'buy' or 'sell'`);
  }
  // kind がない既存明細は通常売買として扱う。再投資と入庫は数量が
  // 増えるため side=buy でなければならない。
  const kind = trade.kind ?? trade.side;
  const kindSide = {
    buy: 'buy',
    sell: 'sell',
    reinvest: 'buy',
    transfer_in: 'buy',
    stock_split: 'buy',
  }[kind];
  if (kindSide === undefined || kindSide !== trade.side) {
    throw new TypeError(`${name}.kind is inconsistent with side`);
  }
  const date = requireDate(trade.date, `${name}.date`);
  const settlementDate = trade.settlementDate
    ? requireDate(trade.settlementDate, `${name}.settlementDate`)
    : null;
  if (settlementDate !== null && settlementDate < date) {
    throw new TypeError(`${name}.settlementDate must not be before date`);
  }
  const splitEffectiveDate = trade.splitEffectiveDate
    ? requireDate(trade.splitEffectiveDate, `${name}.splitEffectiveDate`)
    : null;
  if (kind === 'stock_split' && settlementDate === null && splitEffectiveDate === null) {
    throw new TypeError(
      `${name}.settlementDate or splitEffectiveDate is required for stock_split`,
    );
  }
  return {
    date,
    settlementDate,
    assetType: trade.assetType,
    code: trade.code ?? null,
    name: trade.name ?? '',
    instrumentKey: trade.instrumentKey ?? instrumentKey(trade),
    side: trade.side,
    kind,
    splitEffectiveDate,
    quantity: requireNonNegative(trade.quantity, `${name}.quantity`),
    // 単価が不明でもよいのは入庫と株式分割だけである。
    unitPrice: trade.unitPrice === null || trade.unitPrice === undefined
      ? kind === 'transfer_in' || kind === 'stock_split'
        ? null
        : requireNonNegative(trade.unitPrice, `${name}.unitPrice`)
      : requireNonNegative(trade.unitPrice, `${name}.unitPrice`),
    amount: trade.amount === null || trade.amount === undefined
      ? null
      : requireNonNegative(trade.amount, `${name}.amount`),
  };
}

function applyTrade(state, trade) {
  if (trade.kind === 'stock_split') {
    // 分割分は数量だけを増やす。取得原価総額は変わらないため、
    // 平均取得価格は数量比で下がる。保有がない状態への分割は
    // 明細の欠落か分類誤りなので、黙って数量だけ作らない。
    if (state.quantity <= 0) {
      throw new RangeError(
        `stock split without holding for ${state.instrumentKey} on ${trade.date}`,
      );
    }
    const totalQuantity = state.quantity + trade.quantity;
    if (state.averagePrice !== null) {
      state.averagePrice =
        (state.quantity * state.averagePrice) / totalQuantity;
    }
    state.quantity = totalQuantity;
  } else if (trade.side === 'buy') {
    const totalQuantity = state.quantity + trade.quantity;
    if (trade.quantity > 0 && totalQuantity > 0) {
      // 既存保有の平均取得価格が不明な場合は、買い増し後も不明のまま
      // とする（新規分の価格で確定扱いにしない）。
      state.averagePrice = trade.unitPrice === null
        ? null
        : state.quantity === 0
          ? trade.unitPrice
          : state.averagePrice === null
            ? null
            : (state.quantity * state.averagePrice +
                trade.quantity * trade.unitPrice) / totalQuantity;
    }
    state.quantity = totalQuantity;
  } else {
    if (trade.quantity > state.quantity) {
      throw new RangeError(
        `sell quantity exceeds holding for ${state.instrumentKey} on ${trade.date}`,
      );
    }
    state.quantity -= trade.quantity;
    if (state.quantity === 0) {
      state.averagePrice = null;
    }
  }
}

function cloneState(state) {
  return { ...state };
}

function withAcquisitionCost(state) {
  return {
    ...state,
    acquisitionCost: state.averagePrice === null
      ? null
      : (state.quantity * state.averagePrice) / unitBasis(state.assetType),
  };
}


function sortTradesByDate(trades) {
  // 同じ日の売買は入力順によらず買付を先に処理する（同日に買って
  // 売る場合に、売却が先に来て保有超過で失敗しないため）。
  return trades
    .map((trade, index) => ({ trade, index }))
    .sort((a, b) =>
      a.trade.date.localeCompare(b.trade.date) ||
      (a.trade.side === b.trade.side
        ? a.index - b.index
        : a.trade.side === 'buy'
          ? -1
          : 1))
    .map(({ trade }) => trade);
}

/**
 * 効力発生日（なければ受渡日）以降・約定日前のスナップショットに
 * 既に反映済みの分割行か。証券会社の保有表示は効力発生時点で
 * 分割反映後の数量・平均取得価格になる一方、CSVの分割入庫行は
 * 受渡日（約定日）がその後になることがある。そのまま約定日順に
 * 再生すると分割が二重に適用されるため、反映済みとして除外する。
 * 前提として、効力発生日以降のスナップショットは分割反映後の
 * 数量・平均取得価格でなければならない。
 */
function isSplitAlreadyReflectedInSnapshot(trade, asOfDate) {
  return (
    trade.kind === 'stock_split' &&
    (trade.splitEffectiveDate ?? trade.settlementDate) <= asOfDate &&
    trade.date > asOfDate
  );
}

function initialStates(snapshot) {
  const states = new Map();
  snapshot.positions.forEach((position, index) => {
    const normalized = normalizePosition(position, index);
    const existing = states.get(normalized.instrumentKey);
    if (existing) {
      // 同じ銘柄が複数行あっても合算する（口座区分を扱わないため）。
      const totalQuantity = existing.quantity + normalized.quantity;
      // 数量0の行は加重平均に寄与しないため、その平均取得価格が
      // 不明でも数量がある行の個別元本を不明にしない。
      existing.averagePrice =
        totalQuantity === 0
          ? null
          : existing.quantity === 0
            ? normalized.averagePrice
            : normalized.quantity === 0
              ? existing.averagePrice
              : existing.averagePrice === null ||
                  normalized.averagePrice === null
                ? null
                : (existing.quantity * existing.averagePrice +
                    normalized.quantity * normalized.averagePrice) /
                  totalQuantity;
      existing.quantity = totalQuantity;
    } else {
      states.set(normalized.instrumentKey, normalized);
    }
  });
  return states;
}

function stateForTrade(states, trade) {
  let state = states.get(trade.instrumentKey);
  if (!state) {
    state = {
      assetType: trade.assetType,
      code: trade.code,
      name: trade.name,
      instrumentKey: trade.instrumentKey,
      quantity: 0,
      averagePrice: null,
    };
    states.set(trade.instrumentKey, state);
  }
  return state;
}

/**
 * 起点スナップショットに反映済みの株式取引のうち調整対象のものを、
 * 未受渡取引の約定前の保有状態へ戻すために逆向きに反映する。
 * スナップショットは約定基準（未受渡の取引を含む）のため、買付は
 * 数量から除き平均取得価格を買付前の値へ戻し、売却は数量へ戻す。
 * 逆反映した取引は、配当対象として有効になった時点で通常どおり
 * 再適用する。
 */
function reverseSnapshotTrade(state, trade) {
  if (trade.kind === 'stock_split') {
    if (trade.quantity >= state.quantity) {
      throw new RangeError(
        `snapshot quantity does not reconcile with the stock split for ` +
          `${state.instrumentKey} on ${trade.date}`,
      );
    }
    const remaining = state.quantity - trade.quantity;
    if (state.averagePrice !== null) {
      // 取得原価総額は分割前後で同じため、平均取得価格を戻す。
      state.averagePrice =
        (state.quantity * state.averagePrice) / remaining;
    }
    state.quantity = remaining;
  } else if (trade.side === 'buy') {
    if (trade.quantity > state.quantity) {
      throw new RangeError(
        `snapshot quantity does not reconcile with the buy for ` +
          `${state.instrumentKey} on ${trade.date}; ` +
          'snapshot must be on a trade-date basis and trades ' +
          'offsetting it up to the snapshot date must be included',
      );
    }
    const remaining = state.quantity - trade.quantity;
    if (remaining === 0) {
      state.averagePrice = null;
    } else if (trade.unitPrice === null) {
      // 単価不明の入庫を逆反映すると、残りの平均取得価格は分からない。
      state.averagePrice = null;
    } else if (state.averagePrice !== null) {
      const priorAverage =
        (state.quantity * state.averagePrice -
          trade.quantity * trade.unitPrice) / remaining;
      // 買付前の平均取得価格が負になる場合はスナップショットの
      // 平均取得価格と取引が整合していないため、不明として扱う。
      state.averagePrice = priorAverage < 0 ? null : priorAverage;
    }
    state.quantity = remaining;
  } else {
    // 売却は平均取得価格を変えないため、数量だけを戻す。全売却で
    // 保有が残っていない場合は平均取得価格が分からないままになる
    // （数量0のポジションに平均取得価格があればそれを使う）。
    state.quantity += trade.quantity;
  }
}

/**
 * 投信分配金を個別元本へ反映し、普通／特別の内訳を返す。
 * 保有がない、または株式イベントの場合は何もしない。
 */
function applyDistribution(state, event) {
  const averagePrice = state ? state.averagePrice : null;
  let ordinaryPerUnit = event.amountPerUnit;
  let specialPerUnit = 0;
  let splitUnknown = false;
  if (event.assetType !== 'fund' || !state || state.quantity === 0) {
    return { ordinaryPerUnit, specialPerUnit, splitUnknown, averagePrice };
  }
  if (averagePrice === null || event.navAfterDistribution === null) {
    splitUnknown = true;
    // 内訳が分からない分配があった時点で個別元本は不明になる。
    // 以降の分配でも内訳不明として扱い、無印で誤判定しない。
    // 分配金0円では特別分配は生じ得ないため不明化しない。
    if (event.amountPerUnit > 0) {
      state.averagePrice = null;
    }
  } else if (event.navAfterDistribution < averagePrice) {
    specialPerUnit = Math.min(
      event.amountPerUnit,
      averagePrice - event.navAfterDistribution,
    );
    ordinaryPerUnit = event.amountPerUnit - specialPerUnit;
    state.averagePrice = averagePrice - specialPerUnit;
  }
  return { ordinaryPerUnit, specialPerUnit, splitUnknown, averagePrice };
}

/**
 * 開始スナップショットと取引明細から保有状態を復元する。
 *
 * スナップショットは asOfDate 時点の保有を約定基準で表す。すなわち
 * asOfDate までに約定した取引は、受渡日が asOfDate より後でも
 * （受渡日省略時は約定日の翌日を受渡日とみなす）
 * 数量と平均取得価格に反映済みであり、asOfDate 以前の取引は
 * 再適用しない。保有残高CSVや証券会社の保有表示は通常この形である。
 * 受渡基準（未受渡の取引を含まない）の保有を渡すと、起点をまたぐ
 * 未受渡取引の分だけ保有数量がずれる。株式分割については、効力
 * 発生日以降のスナップショットは分割反映後の数量・平均取得価格
 * であることを前提とし、約定日が起点より後の分割行でも効力
 * 発生日が起点以前なら反映済みとして再適用しない。平均取得価格は
 * 株式が円/株、投資信託が円/1万口で、投信では個別元本として使う。
 * 買付で口数加重平均を更新し、売却では平均を変えない。
 *
 * @param {object} input
 * @param {{asOfDate: string, positions: Array<object>}} input.snapshot
 *   開始スナップショット（手入力想定）。positions は assetType、code
 *   （投信は null）、name、quantity、averagePrice を持つ
 * @param {Array<object>} [input.trades=[]] 共通形式の取引明細
 * @param {Array<object>} [input.events=[]] 単価イベント。投資信託の
 *   特別分配金による個別元本の引き下げを保有状態へ反映するために
 *   渡す。渡さない場合、取得総額は元本調整前の額になる
 * @returns {{stateAt: Function, stateBefore: Function, statesAt: Function}}
 *   stateAt(date, instrument) は date 時点（その日の取引反映後）、
 *   stateBefore(date, instrument) は date の前日終了時点の保有状態。
 *   どちらもスナップショットより前の日付では null を返す。
 *   statesAt(date) は全銘柄の保有状態の配列を返す。
 */
export function createHoldingTimeline(input) {
  requireObject(input, 'input');
  const { snapshot, trades = [], events = [] } = input;
  requireObject(snapshot, 'snapshot');
  const asOfDate = requireDate(snapshot.asOfDate, 'snapshot.asOfDate');
  if (!Array.isArray(snapshot.positions)) {
    throw new TypeError('snapshot.positions must be an array');
  }
  if (!Array.isArray(trades)) {
    throw new TypeError('trades must be an array');
  }
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array');
  }
  const initial = initialStates(snapshot);
  const sortedTrades = sortTradesByDate(
    trades
      .map(normalizeTrade)
      .filter(
        (trade) =>
          trade.date > asOfDate &&
          !isSplitAlreadyReflectedInSnapshot(trade, asOfDate),
      ),
  );
  const sortedEvents = events
    .map(normalizeEvent)
    .filter((event) => event.recordDate > asOfDate)
    .sort((a, b) => a.recordDate.localeCompare(b.recordDate));

  function buildStates(upToDate, inclusive) {
    const states = new Map(
      [...initial].map(([key, state]) => [key, cloneState(state)]),
    );
    // 取引（約定日）と投信分配イベント（決算日）を時系列に再生する。
    // 決算日当日の取引は分配対象に含めないため、同じ日では
    // イベントを先に処理し、特別分配金で個別元本を引き下げてから
    // 当日の売買を反映する。
    const items = [
      ...sortedTrades
        .filter((trade) =>
          inclusive ? trade.date <= upToDate : trade.date < upToDate)
        .map((trade, index) => ({
          date: trade.date, priority: 1, index, trade,
        })),
      ...sortedEvents
        .filter((event) =>
          inclusive
            ? event.recordDate <= upToDate
            : event.recordDate < upToDate)
        .map((event, index) => ({
          date: event.recordDate, priority: 0, index, event,
        })),
    ].sort((a, b) =>
      a.date.localeCompare(b.date) ||
      a.priority - b.priority ||
      a.index - b.index);
    for (const item of items) {
      if (item.event) {
        applyDistribution(states.get(item.event.instrumentKey), item.event);
      } else {
        applyTrade(stateForTrade(states, item.trade), item.trade);
      }
    }
    return states;
  }

  function emptyState(instrument, key) {
    return withAcquisitionCost({
      assetType: instrument.assetType,
      code: instrument.code ?? null,
      name: instrument.name ?? '',
      instrumentKey: key,
      quantity: 0,
      averagePrice: null,
    });
  }

  function stateAt(date, instrument) {
    requireDate(date, 'date');
    if (date < asOfDate) {
      return null;
    }
    const key = instrumentKey(instrument);
    const state = buildStates(date, true).get(key);
    return state ? withAcquisitionCost(cloneState(state)) : emptyState(instrument, key);
  }

  function stateBefore(date, instrument) {
    requireDate(date, 'date');
    if (date <= asOfDate) {
      return null;
    }
    const key = instrumentKey(instrument);
    const state = buildStates(date, false).get(key);
    return state ? withAcquisitionCost(cloneState(state)) : emptyState(instrument, key);
  }

  function statesAt(date) {
    requireDate(date, 'date');
    if (date < asOfDate) {
      return null;
    }
    return [...buildStates(date, true).values()].map((state) =>
      withAcquisitionCost(cloneState(state)));
  }

  return { stateAt, stateBefore, statesAt };
}

function normalizeEvent(event, index) {
  const name = `events[${index}]`;
  requireObject(event, name);
  if (event.assetType !== 'stock' && event.assetType !== 'fund') {
    throw new TypeError(`${name}.assetType must be 'stock' or 'fund'`);
  }
  const recordDate = requireDate(
    event.assetType === 'stock' ? event.recordDate : event.settlementDate,
    event.assetType === 'stock'
      ? `${name}.recordDate`
      : `${name}.settlementDate`,
  );
  const amountPerUnit = requireNonNegative(
    event.amountPerUnit,
    `${name}.amountPerUnit`,
  );
  const navAfterDistribution = event.navAfterDistribution ?? null;
  if (navAfterDistribution !== null) {
    requireNonNegative(navAfterDistribution, `${name}.navAfterDistribution`);
  }
  return {
    assetType: event.assetType,
    code: event.code ?? null,
    name: event.name ?? '',
    instrumentKey: instrumentKey(event),
    recordDate,
    paymentDate: event.paymentDate
      ? requireDate(event.paymentDate, `${name}.paymentDate`)
      : recordDate,
    // 支払日を省略した場合は基準日・決算日で代用し、その旨を印す。
    // 計上年が実際の受取年とずれることがあるため、利用側で区別する。
    paymentDateEstimated: !event.paymentDate,
    amountPerUnit,
    navAfterDistribution,
    source: event.source ?? 'public-estimate',
    sourceDate: event.sourceDate ?? null,
  };
}

/**
 * 公開情報の単価イベントから配当・分配金の推定明細を生成する。
 *
 * 株式イベントは recordDate（基準日）、amountPerUnit（1株当たり配当）、
 * paymentDate（支払日、省略時は基準日）を持つ。投資信託イベントは
 * settlementDate（決算日）、amountPerUnit（1万口当たり分配金）、
 * navAfterDistribution（分配落ち後基準価額）、paymentDate（省略時は
 * 決算日）を持つ。どちらも assetType、code（投信は null）、name、
 * source（出典）を持つ。
 *
 * 対象数量は、株式は受渡日が基準日以前の取引までを反映した保有株数、
 * 投資信託は決算日の前日終了時点の保有口数とする。株式取引の受渡日を
 * 省略した場合は約定日の翌日を受渡日とみなす（約定日が基準日より前の
 * ものだけを反映することと同等であり、受渡日ありの取引と混在しても
 * よい）。スナップショットは約定基準（asOfDate までの約定を未受渡分も
 * 含めて反映済み）であり、起点をまたぐ未受渡の株式取引（約定日が
 * asOfDate 以前で、受渡日が asOfDate より後。受渡日省略時は約定日が
 * asOfDate 当日のもの）は、配当対象として有効になるまで対象株数から
 * 調整して除く（買付）／戻す（売却）。調整の際は、未受渡取引を相殺する
 * 売却などで逆反映が成立しなくなることを避けるため、同じ銘柄で
 * 未受渡取引以降に約定した asOfDate 以前の株式取引もいったん逆反映し、
 * 有効になった時点で約定日順に再適用する。この調整には当該取引が
 * trades に含まれている必要があり、含まれていない未受渡取引や相殺
 * 取引は調整できない。未受渡の買付がスナップショットの数量に含まれて
 * いない入力は契約違反としてエラーにする。株式分割については、
 * 効力発生日以降のスナップショットは分割反映後の数量・平均取得
 * 価格であることを前提とし、約定日が asOfDate より後でも効力
 * 発生日（なければ受渡日）が asOfDate 以前の分割行は反映済みと
 * して再適用しない。各イベントの対象数量と
 * 平均取得価格は、逆反映後の初期状態から、そのイベントまでに有効な
 * 同じ銘柄の取引全体を約定日順に再生して求めるため、無関係な銘柄の
 * イベントを足しても結果は変わらない。ただし受渡日あり／なしの混在で
 * 売却だけが先に有効になり、その基準日の対象株数が負になる入力は
 * 保有超過としてエラーにする。投資信託は
 * 個別元本（平均取得価額）と分配落ち後基準価額を比較し、個別元本を
 * 下回る部分を特別分配金として分け、個別元本をその分だけ引き下げる。
 * 個別元本または分配落ち後基準価額が不明な場合は、内訳を分けず全額を
 * 普通分配金とし、splitUnknown を true にする。
 *
 * 戻り値の明細は既存の配当明細形式（paymentDate、kind、
 * eligibleQuantity、amountPerUnit、amount、reinvestedAmount）に、
 * 推定であることを示す
 * estimated、source、recordDate、instrumentKey を加えたものである。
 * 保有数量が0のイベントは明細を作らず skipped に入れる。支払日を
 * 省略した明細は paymentDateEstimated が true になる。戻り値の
 * timeline は同じ入力で作った保有タイムラインで、特別分配金による
 * 元本調整後の取得総額を取り出すために使える。
 *
 * @param {object} input
 * @param {object} input.snapshot 開始スナップショット
 * @param {Array<object>} [input.trades=[]] 共通形式の取引明細
 * @param {Array<object>} input.events 単価イベント
 * @returns {{payments: Array<object>, skipped: Array<object>, timeline: object}}
 */
export function estimateDividendPayments(input) {
  requireObject(input, 'input');
  const { snapshot, trades = [], events } = input;
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array');
  }
  requireObject(snapshot, 'snapshot');
  const asOfDate = requireDate(snapshot.asOfDate, 'snapshot.asOfDate');
  if (!Array.isArray(snapshot.positions)) {
    throw new TypeError('snapshot.positions must be an array');
  }
  if (!Array.isArray(trades)) {
    throw new TypeError('trades must be an array');
  }
  const states = initialStates(snapshot);
  // 取引が配当対象として有効になる日は、受渡日がある株式取引は
  // 受渡日、受渡日がない株式取引は約定日の翌日（約定日が基準日より
  // 前の場合だけ有効、と同等）、投資信託取引は約定日の翌日とする。
  const isEffective = (trade, recordDate) =>
    trade.kind === 'stock_split'
      ? // 分割株が配当対象になるのは効力発生日以降の基準日から。
        // 効力発生日より前の基準日は分割前の株数で数える。
        (trade.splitEffectiveDate ?? trade.settlementDate) <= recordDate
      : trade.assetType === 'stock' && trade.settlementDate !== null
        ? trade.settlementDate <= recordDate
        : trade.date < recordDate;
  // スナップショットは約定基準のため、起点以前の取引は反映済みで
  // 再適用しない。ただし起点をまたぐ未受渡の株式取引（約定日が
  // asOfDate 以前で、起点時点でまだ有効でないもの）は、受渡基準の
  // 配当対象株数とはずれるため、初期状態から逆反映したうえで有効に
  // なった時点で再適用する。その際、未受渡の買付を相殺する売却の
  // ように、同じ銘柄で未受渡取引以降に約定した起点以前の株式取引が
  // スナップショットに反映済みだと、未受渡取引だけの逆反映が保有
  // 超過で成立しない。そこで、それらの取引も調整対象に含めて
  // いったん逆反映し、有効になった時点で約定日順に再適用する。
  const allTrades = trades.map(normalizeTrade);
  const earliestUnsettledDate = new Map();
  for (const trade of allTrades) {
    if (
      trade.assetType === 'stock' &&
      trade.date <= asOfDate &&
      !isEffective(trade, asOfDate)
    ) {
      const current = earliestUnsettledDate.get(trade.instrumentKey);
      if (current === undefined || trade.date < current) {
        earliestUnsettledDate.set(trade.instrumentKey, trade.date);
      }
    }
  }
  const isAdjustmentTrade = (trade) => {
    const earliest = earliestUnsettledDate.get(trade.instrumentKey);
    return (
      trade.assetType === 'stock' &&
      trade.date <= asOfDate &&
      earliest !== undefined &&
      trade.date >= earliest
    );
  };
  const normalizedTrades = allTrades
    .map((trade, index) => ({ trade, index }))
    .filter(
      ({ trade }) =>
        (trade.date > asOfDate &&
          !isSplitAlreadyReflectedInSnapshot(trade, asOfDate)) ||
        isAdjustmentTrade(trade),
    );
  const normalizedEvents = events
    .map(normalizeEvent)
    .sort((a, b) => a.recordDate.localeCompare(b.recordDate));

  // 逆反映は約定の適用順（約定日順、同じ日は買付先行）の逆順に行う。
  normalizedTrades
    .filter(({ trade }) => isAdjustmentTrade(trade))
    .sort((a, b) =>
      b.trade.date.localeCompare(a.trade.date) ||
      (a.trade.side === b.trade.side
        ? b.index - a.index
        : a.trade.side === 'sell'
          ? -1
          : 1))
    .forEach(({ trade }) => {
      reverseSnapshotTrade(stateForTrade(states, trade), trade);
    });

  // イベントごとに、逆反映後の初期状態から、そのイベントまでに
  // 有効な同じ銘柄の取引全体を約定日順（同じ日は買付先行）に
  // 再生し直す。有効になった取引をイベントごとに状態へ積み上げる
  // 方式では、間に無関係な銘柄のイベントが入ると適用順が有効に
  // なった順に変わり、平均取得価格が変わったり保有超過で例外に
  // なったりするためである。投信の過去の分配イベントは、個別元本の
  // 引き下げを再現するため、取引と時系列に混ぜて再生する
  // （決算日当日の取引は分配対象に含めないため、同じ日では
  // 分配イベントを先に処理する）。
  function stateAtEvent(event, eventIndex) {
    const base = states.get(event.instrumentKey);
    const state = base
      ? cloneState(base)
      : {
          assetType: event.assetType,
          code: event.code,
          name: event.name,
          instrumentKey: event.instrumentKey,
          quantity: 0,
          averagePrice: null,
        };
    const items = [
      ...normalizedTrades
        .filter(({ trade }) =>
          trade.instrumentKey === event.instrumentKey &&
          isEffective(trade, event.recordDate))
        .map(({ trade, index }) => ({
          date: trade.date, priority: 1, index, trade,
        })),
      ...normalizedEvents
        .slice(0, eventIndex)
        .map((prior, index) => ({ prior, index }))
        .filter(({ prior }) =>
          prior.instrumentKey === event.instrumentKey &&
          prior.assetType === 'fund' &&
          prior.recordDate > asOfDate)
        .map(({ prior, index }) => ({
          date: prior.recordDate, priority: 0, index, event: prior,
        })),
    ].sort((a, b) =>
      a.date.localeCompare(b.date) ||
      a.priority - b.priority ||
      (a.trade && b.trade && a.trade.side !== b.trade.side
        ? a.trade.side === 'buy'
          ? -1
          : 1
        : a.index - b.index));
    for (const item of items) {
      if (item.event) {
        applyDistribution(state, item.event);
      } else {
        applyTrade(state, item.trade);
      }
    }
    return state;
  }

  const payments = [];
  const skipped = [];
  // 同一銘柄・同一決算日のイベントが重複入力されても、同じ再投資額を
  // 複数の推定明細へ二重に紐付けない。
  const allocatedReinvest = new Map();
  for (const [eventIndex, event] of normalizedEvents.entries()) {
    if (event.recordDate <= asOfDate) {
      skipped.push({ event, reason: 'before snapshot' });
      continue;
    }
    const state = stateAtEvent(event, eventIndex);
    if (state.quantity === 0) {
      skipped.push({ event, reason: 'no holding' });
      continue;
    }
    const basis = unitBasis(event.assetType);
    const totalAmount = (state.quantity * event.amountPerUnit) / basis;
    const { ordinaryPerUnit, specialPerUnit, splitUnknown, averagePrice } =
      applyDistribution(state, event);
    // 再投資取引の金額を推定明細へ紐付ける。対象は決算日以降・次回
    // 決算日より前の同じ銘柄の再投資で、推定分配総額を超えた分は
    // 切り捨てる（税引後再投資や推定誤差で総額を超え得るため）。
    // 分配イベント自体は数量を増やさず、数量の増加は再投資取引が
    // タイムライン側で担う。
    let reinvestedTotal = 0;
    if (event.assetType === 'fund' && totalAmount > 0) {
      const nextEvent = normalizedEvents
        .slice(eventIndex + 1)
        .find((candidate) =>
          candidate.instrumentKey === event.instrumentKey &&
          candidate.recordDate > event.recordDate);
      const reinvested = normalizedTrades
        .map(({ trade }) => trade)
        .filter((trade) =>
          trade.kind === 'reinvest' &&
          trade.instrumentKey === event.instrumentKey &&
          trade.date >= event.recordDate &&
          (nextEvent === undefined || trade.date < nextEvent.recordDate) &&
          trade.amount !== null)
        .reduce((sum, trade) => sum + trade.amount, 0);
      const allocationKey = `${event.instrumentKey}|${event.recordDate}`;
      const alreadyAllocated = allocatedReinvest.get(allocationKey) ?? 0;
      reinvestedTotal = Math.min(
        Math.max(reinvested - alreadyAllocated, 0),
        totalAmount,
      );
      allocatedReinvest.set(
        allocationKey,
        alreadyAllocated + reinvestedTotal,
      );
    }
    const ordinaryAmount = (state.quantity * ordinaryPerUnit) / basis;
    const specialAmount = (state.quantity * specialPerUnit) / basis;
    // 全額再投資の比例配分では、浮動小数点の端数で片側が受取額を
    // わずかに超えることがある（例: 普通99.6円・特別0.4円で特別分が
    // 0.4000000000000057円）。誤差範囲内だけ境界へ補正する。
    const ordinaryReinvested = clampAllocatedWithinFloatingError(
      totalAmount > 0 ? (reinvestedTotal * ordinaryAmount) / totalAmount : 0,
      ordinaryAmount,
      totalAmount,
    );
    const specialReinvested = clampAllocatedWithinFloatingError(
      reinvestedTotal - ordinaryReinvested,
      specialAmount,
      totalAmount,
    );

    const base = {
      paymentDate: event.paymentDate,
      paymentDateEstimated: event.paymentDateEstimated,
      eligibleQuantity: state.quantity,
      estimated: true,
      source: event.source,
      sourceDate: event.sourceDate,
      recordDate: event.recordDate,
      instrumentKey: event.instrumentKey,
      assetType: event.assetType,
      code: event.code,
      name: event.name,
      averageAcquisitionPrice: averagePrice,
      splitUnknown,
    };
    if (ordinaryPerUnit > 0 || totalAmount === 0) {
      payments.push({
        ...base,
        kind: 'ordinary',
        amountPerUnit: ordinaryPerUnit,
        amount: ordinaryAmount,
        reinvestedAmount: ordinaryReinvested,
      });
    }
    if (specialPerUnit > 0) {
      payments.push({
        ...base,
        kind: 'special',
        amountPerUnit: specialPerUnit,
        amount: specialAmount,
        reinvestedAmount: specialReinvested,
      });
    }
  }
  return {
    payments,
    skipped,
    timeline: createHoldingTimeline({ snapshot, trades, events }),
  };
}
