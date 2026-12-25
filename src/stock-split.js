/**
 * 株式分割による入庫の明示分類。
 *
 * 証券会社CSVでは、株式分割で増えた株数が現物移管と同じ「入庫」
 * （kind=transfer_in）として現れることがある。入庫を一律に外部からの
 * 資産流入として購入額・取得原価へ加えると、分割分が二重計上され
 * 年間利益が大きくずれる。逆に、入庫を一律に分割扱いすると本当の
 * 現物移管の流入を利益に混ぜてしまう。
 *
 * そのため分割は推測で決めず、公開情報で確認した分割イベント
 * （銘柄コード、効力発生日、分割比率、出典）を明示的に渡し、
 * 次の条件をすべて満たす入庫だけを kind=stock_split へ分類する。
 *
 * - 銘柄コードが一致する
 * - 入庫の受渡日が分割イベントの受渡日（CSV上の反映日）と一致する
 * - 同じ銘柄・同じ受渡日の入庫数量の合計が、分割直前の保有数量
 *   ×（分割比率−1）と一致する（端数処理で説明できる範囲内: 差の絶対値が入庫行数未満）
 *
 * 条件を満たさない入庫は transfer_in のまま残し、warnings と
 * unclassifiedTransferIns に返す。呼び出し側は、未分類の入庫を
 * そのまま集計に流さず、分割か本当の移管かを確認してから進める
 * こと（fail-closed）。本当の移管であることを確認済みの入庫は、
 * confirmedTransfers として明示することで未分類から外せる。
 *
 * 分類された stock_split は数量だけを増やし、購入額・取得原価総額
 * には加えない。平均取得価格は分割比率に応じて下がる。
 * 株式併合（比率1未満で数量が減る）は扱わない。
 */

function requireObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string (source is required)`);
  }
  return value;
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

function normalizeSplitEvent(event, index) {
  const name = `splitEvents[${index}]`;
  requireObject(event, name);
  if (typeof event.code !== 'string' || event.code === '') {
    throw new TypeError(`${name}.code must be a non-empty string`);
  }
  const effectiveDate = requireDate(event.effectiveDate, `${name}.effectiveDate`);
  // CSV上の反映日（入庫の受渡日）。効力発生日が休日だと翌営業日に
  // ずれるため、省略時は効力発生日とみなす。
  const settlementDate = event.settlementDate
    ? requireDate(event.settlementDate, `${name}.settlementDate`)
    : effectiveDate;
  if (typeof event.ratio !== 'number' || !Number.isFinite(event.ratio) || event.ratio <= 1) {
    throw new TypeError(`${name}.ratio must be a number greater than 1`);
  }
  return {
    code: event.code,
    effectiveDate,
    settlementDate,
    ratio: event.ratio,
    source: requireText(event.source, 'split event source'),
  };
}

function normalizeConfirmedTransfer(transfer, index) {
  const name = `confirmedTransfers[${index}]`;
  requireObject(transfer, name);
  if (typeof transfer.code !== 'string' || transfer.code === '') {
    throw new TypeError(`${name}.code must be a non-empty string`);
  }
  return {
    code: transfer.code,
    date: requireDate(transfer.date, `${name}.date`),
    quantity: transfer.quantity,
    basis: transfer.basis ?? null,
  };
}

/**
 * 入庫明細のうち、明示された株式分割イベントに一致するものを
 * kind=stock_split へ分類する。入力の trades は変更しない。
 *
 * @param {Array<object>} trades 共通形式の取引明細
 * @param {Array<object>} [splitEvents=[]] 分割イベント
 *   （code、effectiveDate、settlementDate（省略可）、ratio、source）
 * @param {object} [options]
 * @param {Array<object>} [options.confirmedTransfers=[]]
 *   本当の現物移管であることを確認済みの入庫（code、date、quantity）。
 *   一致した入庫は未分類として数えない
 * @returns {{trades: Array<object>, warnings: Array<object>,
 *   unclassifiedTransferIns: Array<object>}}
 */
export function classifyStockSplitTransfers(trades, splitEvents = [], options = {}) {
  if (!Array.isArray(trades)) {
    throw new TypeError('trades must be an array');
  }
  if (!Array.isArray(splitEvents)) {
    throw new TypeError('splitEvents must be an array');
  }
  const events = splitEvents.map(normalizeSplitEvent);
  const confirmed = (options.confirmedTransfers ?? []).map(normalizeConfirmedTransfer);
  const result = trades.map((trade) => ({ ...trade }));
  const warnings = [];

  // 同じ銘柄・同じ受渡日の入庫は、口座ごとに分かれて現れることが
  // あるため合計で判定する。
  const groups = new Map();
  result.forEach((trade, index) => {
    if (trade.kind !== 'transfer_in' || trade.assetType !== 'stock' || !trade.code) {
      return;
    }
    const settlementDate = trade.settlementDate ?? trade.date;
    const key = `${trade.code}|${settlementDate}`;
    if (!groups.has(key)) {
      groups.set(key, { code: trade.code, settlementDate, indexes: [], quantity: 0 });
    }
    const group = groups.get(key);
    group.indexes.push(index);
    group.quantity += trade.quantity;
  });

  const quantityBefore = (code, date) => {
    let quantity = 0;
    const sorted = result
      .filter((trade) => trade.assetType === 'stock' && trade.code === code)
      .sort((a, b) => a.date.localeCompare(b.date));
    for (const trade of sorted) {
      if (trade.date >= date) break;
      quantity += trade.side === 'buy' ? trade.quantity : -trade.quantity;
    }
    return quantity;
  };

  for (const group of groups.values()) {
    const event = events.find(
      (candidate) =>
        candidate.code === group.code &&
        candidate.settlementDate === group.settlementDate,
    );
    if (!event) continue;
    const firstDate = group.indexes
      .map((index) => result[index].date)
      .sort()[0];
    const prior = quantityBefore(group.code, firstDate);
    const expected = prior * (event.ratio - 1);
    // 許容誤差は端数株の現金精算で説明できる範囲だけに限る。
    // 口座（入庫行）ごとに1株未満の端数が切り捨てられる想定で、
    // 合計と期待値の差の絶対値が入庫行数未満の場合だけ一致と
    // みなす（1行なら整数数量は完全一致が必要）。これより広げると
    // 同日の本当の移管を吸収して黙って誤分類する。
    if (
      prior <= 0 ||
      Math.abs(group.quantity - expected) >= group.indexes.length
    ) {
      warnings.push({
        code: group.code,
        settlementDate: group.settlementDate,
        reason: 'split quantity mismatch',
        priorQuantity: prior,
        transferQuantity: group.quantity,
        expectedQuantity: expected,
        ratio: event.ratio,
      });
      continue;
    }
    for (const index of group.indexes) {
      result[index] = {
        ...result[index],
        kind: 'stock_split',
        splitRatio: event.ratio,
        splitEffectiveDate: event.effectiveDate,
        classificationBasis: 'explicit-split-event',
        classificationSource: event.source,
      };
    }
  }

  // 対応する入庫行がない分割イベントは、受渡日の入力ミスや
  // 入庫行が現れない証券会社の可能性があるため警告に残す。
  for (const event of events) {
    const matched = [...groups.values()].some(
      (group) =>
        group.code === event.code &&
        group.settlementDate === event.settlementDate,
    );
    if (!matched) {
      warnings.push({
        code: event.code,
        settlementDate: event.settlementDate,
        reason: 'split event without transfer_in',
        ratio: event.ratio,
      });
    }
  }

  // 確認済み移管は1件につき1行だけ消費する。同条件の入庫が
  // 複数あれば件数ぶんの確認が要る（内容キー＋件数維持と同じ契約）。
  const confirmedRemaining = confirmed.map((entry) => ({ ...entry }));
  const isConfirmed = (trade) => {
    const index = confirmedRemaining.findIndex(
      (candidate) =>
        candidate.code === trade.code &&
        candidate.date === trade.date &&
        candidate.quantity === trade.quantity,
    );
    if (index === -1) return false;
    confirmedRemaining.splice(index, 1);
    return true;
  };
  const unclassifiedTransferIns = result.filter(
    (trade) => trade.kind === 'transfer_in' && !isConfirmed(trade),
  );
  return { trades: result, warnings, unclassifiedTransferIns };
}
