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
  return {
    date: requireDate(trade.date, `${name}.date`),
    assetType: trade.assetType,
    code: trade.code ?? null,
    name: trade.name ?? '',
    instrumentKey: trade.instrumentKey ?? instrumentKey(trade),
    side: trade.side,
    quantity: requireNonNegative(trade.quantity, `${name}.quantity`),
    unitPrice: requireNonNegative(trade.unitPrice, `${name}.unitPrice`),
  };
}

function applyTrade(state, trade) {
  if (trade.side === 'buy') {
    const totalQuantity = state.quantity + trade.quantity;
    if (trade.quantity > 0 && totalQuantity > 0) {
      // 既存保有の平均取得価格が不明な場合は、買い増し後も不明のまま
      // とする（新規分の価格で確定扱いにしない）。
      state.averagePrice = state.quantity === 0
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

/**
 * 開始スナップショットと取引明細から保有状態を復元する。
 *
 * スナップショットは asOfDate 時点（その日の取引反映後）の保有を表し、
 * asOfDate 以前の取引は反映済みとして再適用しない。平均取得価格は
 * 株式が円/株、投資信託が円/1万口で、投信では個別元本として使う。
 * 買付で口数加重平均を更新し、売却では平均を変えない。
 *
 * @param {object} input
 * @param {{asOfDate: string, positions: Array<object>}} input.snapshot
 *   開始スナップショット（手入力想定）。positions は assetType、code
 *   （投信は null）、name、quantity、averagePrice を持つ
 * @param {Array<object>} [input.trades=[]] 共通形式の取引明細
 * @returns {{stateAt: Function, stateBefore: Function, statesAt: Function}}
 *   stateAt(date, instrument) は date 時点（その日の取引反映後）、
 *   stateBefore(date, instrument) は date の前日終了時点の保有状態。
 *   どちらもスナップショットより前の日付では null を返す。
 *   statesAt(date) は全銘柄の保有状態の配列を返す。
 */
export function createHoldingTimeline(input) {
  requireObject(input, 'input');
  const { snapshot, trades = [] } = input;
  requireObject(snapshot, 'snapshot');
  const asOfDate = requireDate(snapshot.asOfDate, 'snapshot.asOfDate');
  if (!Array.isArray(snapshot.positions)) {
    throw new TypeError('snapshot.positions must be an array');
  }
  if (!Array.isArray(trades)) {
    throw new TypeError('trades must be an array');
  }
  const initial = new Map();
  snapshot.positions.forEach((position, index) => {
    const normalized = normalizePosition(position, index);
    const existing = initial.get(normalized.instrumentKey);
    if (existing) {
      // 同じ銘柄が複数行あっても合算する（口座区分を扱わないため）。
      const totalQuantity = existing.quantity + normalized.quantity;
      existing.averagePrice =
        existing.averagePrice === null || normalized.averagePrice === null
          ? null
          : totalQuantity === 0
            ? null
            : (existing.quantity * existing.averagePrice +
                normalized.quantity * normalized.averagePrice) / totalQuantity;
      existing.quantity = totalQuantity;
    } else {
      initial.set(normalized.instrumentKey, normalized);
    }
  });
  const sortedTrades = trades
    .map(normalizeTrade)
    .filter((trade) => trade.date > asOfDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  function buildStates(upToDate, inclusive) {
    const states = new Map(
      [...initial].map(([key, state]) => [key, cloneState(state)]),
    );
    for (const trade of sortedTrades) {
      if (inclusive ? trade.date > upToDate : trade.date >= upToDate) {
        break;
      }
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
      applyTrade(state, trade);
    }
    return states;
  }

  function stateAt(date, instrument) {
    requireDate(date, 'date');
    if (date < asOfDate) {
      return null;
    }
    const key = instrumentKey(instrument);
    const state = buildStates(date, true).get(key);
    if (!state) {
      return withAcquisitionCost({
        assetType: instrument.assetType,
        code: instrument.code ?? null,
        name: instrument.name ?? '',
        instrumentKey: key,
        quantity: 0,
        averagePrice: null,
      });
    }
    return withAcquisitionCost(cloneState(state));
  }

  function stateBefore(date, instrument) {
    requireDate(date, 'date');
    if (date <= asOfDate) {
      return null;
    }
    const key = instrumentKey(instrument);
    const state = buildStates(date, false).get(key);
    if (!state) {
      return withAcquisitionCost({
        assetType: instrument.assetType,
        code: instrument.code ?? null,
        name: instrument.name ?? '',
        instrumentKey: key,
        quantity: 0,
        averagePrice: null,
      });
    }
    return withAcquisitionCost(cloneState(state));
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
 * 対象数量は基準日・決算日の前日終了時点の保有数量とする。投資信託は
 * 個別元本（平均取得価額）と分配落ち後基準価額を比較し、個別元本を
 * 下回る部分を特別分配金として分け、個別元本をその分だけ引き下げる。
 * 個別元本または分配落ち後基準価額が不明な場合は、内訳を分けず全額を
 * 普通分配金とし、splitUnknown を true にする。
 *
 * 戻り値の明細は既存の配当明細形式（paymentDate、kind、
 * eligibleQuantity、amountPerUnit、amount）に、推定であることを示す
 * estimated、source、recordDate、instrumentKey を加えたものである。
 * 保有数量が0のイベントは明細を作らず skipped に入れる。
 *
 * @param {object} input
 * @param {object} input.snapshot 開始スナップショット
 * @param {Array<object>} [input.trades=[]] 共通形式の取引明細
 * @param {Array<object>} input.events 単価イベント
 * @returns {{payments: Array<object>, skipped: Array<object>}}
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
  const states = new Map();
  snapshot.positions.forEach((position, index) => {
    const normalized = normalizePosition(position, index);
    const existing = states.get(normalized.instrumentKey);
    if (existing) {
      const totalQuantity = existing.quantity + normalized.quantity;
      existing.averagePrice =
        existing.averagePrice === null || normalized.averagePrice === null
          ? null
          : totalQuantity === 0
            ? null
            : (existing.quantity * existing.averagePrice +
                normalized.quantity * normalized.averagePrice) / totalQuantity;
      existing.quantity = totalQuantity;
    } else {
      states.set(normalized.instrumentKey, normalized);
    }
  });
  const sortedTrades = trades
    .map(normalizeTrade)
    .filter((trade) => trade.date > asOfDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  const normalizedEvents = events
    .map(normalizeEvent)
    .sort((a, b) => a.recordDate.localeCompare(b.recordDate));

  // 個別元本は特別分配金で引き下がり、その後の買い増しでは加重平均に
  // 薄まる。取引とイベントを時系列に処理して状態を持ち回ることで、
  // この相互作用を正しく扱う。
  const payments = [];
  const skipped = [];
  let tradeIndex = 0;

  for (const event of normalizedEvents) {
    if (event.recordDate <= asOfDate) {
      skipped.push({ event, reason: 'before snapshot' });
      continue;
    }
    while (
      tradeIndex < sortedTrades.length &&
      sortedTrades[tradeIndex].date < event.recordDate
    ) {
      const trade = sortedTrades[tradeIndex];
      tradeIndex += 1;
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
      applyTrade(state, trade);
    }
    const state = states.get(event.instrumentKey);
    if (!state || state.quantity === 0) {
      skipped.push({ event, reason: 'no holding' });
      continue;
    }
    const basis = unitBasis(event.assetType);
    const totalAmount = (state.quantity * event.amountPerUnit) / basis;
    const averagePrice = state.averagePrice;

    let ordinaryPerUnit = event.amountPerUnit;
    let specialPerUnit = 0;
    let splitUnknown = false;
    if (event.assetType === 'fund') {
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
    }

    const base = {
      paymentDate: event.paymentDate,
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
        amount: (state.quantity * ordinaryPerUnit) / basis,
      });
    }
    if (specialPerUnit > 0) {
      payments.push({
        ...base,
        kind: 'special',
        amountPerUnit: specialPerUnit,
        amount: (state.quantity * specialPerUnit) / basis,
      });
    }
  }
  return { payments, skipped };
}
