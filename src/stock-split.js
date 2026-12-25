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
 *   ×（分割比率−1）と一致する（端数処理で説明できる範囲内: 期待値より少ない方向に差が入庫行数未満。期待値より多い場合は分類しない）
 *
 * 条件を満たさない入庫は transfer_in のまま残し、warnings と
 * unclassifiedTransferIns に返す。呼び出し側は、未分類の入庫を
 * そのまま集計に流さず、分割か本当の移管かを確認してから進める
 * こと（fail-closed）。本当の移管であることを確認済みの入庫は、
 * confirmedTransfers として明示することで未分類から外せる。
 *
 * 開始スナップショットの保有を initialQuantities で渡す場合は、
 * その起点日 asOfDate が必須である。initialQuantities は起点日
 * までの約定を反映した保有数量とし、起点日以前に約定した明細は
 * 分割直前数量へ二重に数えない。切り捨ては initialQuantities に
 * 存在する銘柄だけに適用し、載っていない銘柄は明細が完全な履歴
 * である前提で全明細を数える。スナップショットは分割反映前の
 * 数量でなければならない。効力発生日以降の起点では、CSV入庫行の
 * 約定日がまだ来ていなくても分割反映後の数量を持つ。また分割
 * 入庫の約定日以降の起点では、効力発生日前でも約定基準で分割
 * 反映後の数量を持つ。どちらも分類せず警告に残す。つまり起点日
 * は効力発生日と入庫約定日のうち早い方より前でなければならない。
 * ただし保存済み分割（kind=stock_split）については、効力発生日
 * （なければ受渡日）以降・約定日前の起点では開始保有に反映済みの
 * ため、後続分割の分割直前数量へ再加算しない。開始保有を明示して
 * いない銘柄では明細が完全な履歴である前提で保存済み分割も数える。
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
    // 同日・同数量の入庫が複数ある場合に行を特定するための任意項目。
    broker: transfer.broker ?? null,
    settlementDate: transfer.settlementDate
      ? requireDate(transfer.settlementDate, `${name}.settlementDate`)
      : null,
    amount: transfer.amount ?? null,
    unitPrice: transfer.unitPrice ?? null,
    basis: transfer.basis ?? null,
  };
}

/**
 * 効力発生日（なければ受渡日）以降・約定日前のスナップショットに
 * 既に反映済みの保存済み分割行か。証券会社の保有表示は効力発生
 * 時点で分割反映後の数量・平均取得価格になる一方、CSVの分割入庫
 * 行は受渡日（約定日）がその後になることがある。そのまま約定日順
 * に再生すると分割が二重に適用されるため、反映済みとして除外する。
 * 前提として、効力発生日以降のスナップショットは分割反映後の
 * 数量・平均取得価格でなければならない。配当推定
 * （src/dividend-estimate.js）と後続分割の数量再生で共通に使う。
 */
export function isSplitAlreadyReflectedInSnapshot(trade, asOfDate) {
  const reflectedFrom = trade.splitEffectiveDate ?? trade.settlementDate;
  return (
    trade.kind === 'stock_split' &&
    reflectedFrom != null &&
    asOfDate != null &&
    reflectedFrom <= asOfDate &&
    trade.date > asOfDate
  );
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
 *   本当の現物移管であることを確認済みの入庫（code、date、quantity。
 *   同日・同数量の入庫が複数ある場合は broker、settlementDate、
 *   amount、unitPrice の識別情報で特定する）。分割判定の前に
 *   除外し、未分類としても数えない（1件につき1行）。候補を
 *   特定できない場合は消費せず、候補行を未分類・警告に残す
 * @param {object} [options.initialQuantities={}]
 *   開始スナップショット時点の保有数量（銘柄コード→数量）。
 *   明細に現れない開始保有を分割直前数量へ含めるために明示する。
 *   明示がなく明細も不足する場合は数量不一致で未分類に残る。
 *   渡す場合は options.asOfDate が必須で、数量は分割反映前の
 *   ものとする。asOfDate が効力発生日以降、または分割入庫の
 *   約定日以降の場合は分割反映後とみなし、分類せず警告に残す
 * @param {string} [options.asOfDate]
 *   initialQuantities の起点日（YYYY-MM-DD）。起点日までの約定は
 *   initialQuantities に反映済みとして扱い、起点日以前に約定した
 *   明細は分割直前数量へ数えない（二重計上防止）。効力発生日
 *   （なければ受渡日）が起点日以前で約定日が起点日より後の
 *   保存済み分割行も、開始保有を明示した銘柄では反映済みとして
 *   数えない（後続分割の数量再生での二重計上防止）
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
  const initialQuantities = options.initialQuantities ?? {};
  if (
    initialQuantities === null ||
    typeof initialQuantities !== 'object' ||
    Array.isArray(initialQuantities)
  ) {
    throw new TypeError('options.initialQuantities must be an object');
  }
  for (const [code, quantity] of Object.entries(initialQuantities)) {
    if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity < 0) {
      throw new TypeError(
        `options.initialQuantities.${code} must be a non-negative number`,
      );
    }
  }
  // 起点日なしでは、開始保有と起点以前の明細が二重に数えられるか
  // 判別できないため、initialQuantities と一緒に必須とする。
  const hasInitialQuantities = Object.keys(initialQuantities).length > 0;
  const asOfDate =
    options.asOfDate === undefined
      ? null
      : requireDate(options.asOfDate, 'options.asOfDate');
  if (hasInitialQuantities && asOfDate === null) {
    throw new TypeError(
      'options.asOfDate is required when options.initialQuantities is given',
    );
  }
  const result = trades.map((trade) => ({ ...trade }));
  const warnings = [];

  // 確認済み現物移管は分割判定の前に除外する。同日に分割入庫と
  // 本当の移管が並ぶ場合、合計で判定すると移管分まで分割に
  // 吸収されて原価・流入額が消えるため。確認は1件につき1行だけ
  // 消費する（内容キー＋件数維持と同じ契約）。
  const confirmedIndexes = new Set();
  const matchesConfirmed = (entry, trade) =>
    entry.code === trade.code &&
    entry.date === trade.date &&
    entry.quantity === trade.quantity &&
    (entry.broker === null || entry.broker === trade.broker) &&
    (entry.settlementDate === null ||
      entry.settlementDate === (trade.settlementDate ?? trade.date)) &&
    (entry.amount === null || entry.amount === (trade.amount ?? null)) &&
    (entry.unitPrice === null ||
      entry.unitPrice === (trade.unitPrice ?? null));
  // 行を区別する経済的な項目。候補が複数あってこれらが異なる場合、
  // どちらが確認済み移管か特定できないため推測で消費しない。
  const rowIdentity = (trade) =>
    [
      trade.broker ?? null,
      trade.settlementDate ?? trade.date,
      trade.amount ?? null,
      trade.unitPrice ?? null,
    ].join('|');
  // 識別情報の多い確認を先に処理する。特定度の低い確認を先に
  // 処理すると曖昧警告のまま再試行されず、順序依存になるため。
  const specificity = (entry) =>
    [entry.broker, entry.settlementDate, entry.amount, entry.unitPrice].filter(
      (value) => value !== null,
    ).length;
  const orderedConfirmed = [...confirmed].sort(
    (a, b) => specificity(b) - specificity(a),
  );
  const ambiguousIndexes = new Set();
  for (const entry of orderedConfirmed) {
    const candidates = result
      .map((trade, index) => ({ trade, index }))
      .filter(
        ({ trade, index }) =>
          trade.kind === 'transfer_in' &&
          !confirmedIndexes.has(index) &&
          matchesConfirmed(entry, trade),
      );
    if (candidates.length === 0) continue;
    const identities = new Set(candidates.map(({ trade }) => rowIdentity(trade)));
    if (identities.size > 1) {
      // 候補行は分割判定からも外し、未分類として残す。合計が
      // 期待値と一致しても本当の移管を分割へ吸収しないため。
      for (const { index } of candidates) ambiguousIndexes.add(index);
      warnings.push({
        code: entry.code,
        date: entry.date,
        quantity: entry.quantity,
        reason: 'ambiguous confirmed transfer',
        candidateCount: candidates.length,
      });
      continue;
    }
    confirmedIndexes.add(candidates[0].index);
  }

  // 同じ銘柄・同じ受渡日の入庫は、口座ごとに分かれて現れることが
  // あるため合計で判定する。
  const groups = new Map();
  result.forEach((trade, index) => {
    if (
      trade.kind !== 'transfer_in' ||
      trade.assetType !== 'stock' ||
      !trade.code ||
      confirmedIndexes.has(index) ||
      ambiguousIndexes.has(index)
    ) {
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
    // 開始スナップショット起点の保有は明細に現れないため、
    // initialQuantities で明示された分を分割直前数量に含める。
    // 明示がなく明細も不足している場合は数量不一致で未分類に
    // 残り、集計に流れない（fail-closed）。
    let quantity = initialQuantities[code] ?? 0;
    const sorted = result
      .filter((trade) => trade.assetType === 'stock' && trade.code === code)
      .sort((a, b) => a.date.localeCompare(b.date));
    for (const trade of sorted) {
      if (trade.date >= date) break;
      // 起点日までの約定は initialQuantities に反映済みのため
      // 数えない。同じスナップショットと起点以前の明細を併用しても
      // 保有が二重にならないようにする。効力発生日（なければ
      // 受渡日）が起点日以前で約定日が起点日より後の保存済み分割
      // 行も、開始保有に反映済みのため数えない（後続分割の直前
      // 数量を膨らませて本当の移管を吸収しないため）。切り捨ては
      // 開始保有を明示した銘柄だけに限り、載っていない銘柄の明細は
      // 切り捨てない（明細が完全な履歴である前提を壊さず、渡し
      // 忘れで分割直前数量が小さくなり移管を吸収しないため）。
      if (
        asOfDate !== null &&
        Object.hasOwn(initialQuantities, code) &&
        (trade.date <= asOfDate ||
          isSplitAlreadyReflectedInSnapshot(trade, asOfDate))
      ) {
        continue;
      }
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
    // 保存済みの stock_split 行があるイベントは分類済みとして扱う。
    const alreadyClassified = result.filter(
      (trade) =>
        trade.kind === 'stock_split' &&
        trade.assetType === 'stock' &&
        trade.code === event.code &&
        (trade.splitEffectiveDate === event.effectiveDate ||
          (trade.settlementDate ?? trade.date) === event.settlementDate),
    );
    if (alreadyClassified.length > 0) {
      // 保存済み分割行があるイベントへは、追加の入庫行を自動では
      // 吸収しない。約定日がずれると分割前数量の再計算でイベントが
      // 再成立し、実移管まで分類され得るため、明示的な再照合が
      // 必要な未分類として保留する（部分取り込みの滞留は許容）。
      warnings.push({
        code: group.code,
        settlementDate: group.settlementDate,
        reason: 'split event already classified; additional transfer_in requires explicit recheck',
        transferQuantity: group.quantity,
        ratio: event.ratio,
      });
      continue;
    }
    const snapshotCutoff =
      event.effectiveDate < firstDate ? event.effectiveDate : firstDate;
    if (
      asOfDate !== null &&
      Object.hasOwn(initialQuantities, group.code) &&
      asOfDate >= snapshotCutoff
    ) {
      // 効力発生日以降のスナップショットは、CSV入庫行の約定日が
      // まだ来ていなくても分割反映後の数量を持つ。分割入庫の
      // 約定日以降のスナップショットも、効力発生日前でも約定基準で
      // 分割反映後の数量を持つ。どちらも分割直前数量として使うと
      // 分割が再適用され、本当の移管まで吸収し得るため、分類せず
      // 警告に残す（fail-closed）。
      warnings.push({
        code: group.code,
        settlementDate: group.settlementDate,
        reason: 'initial snapshot is not before split transfer',
        transferQuantity: group.quantity,
        ratio: event.ratio,
      });
      continue;
    }
    const prior = quantityBefore(group.code, firstDate);
    const expected = prior * (event.ratio - 1);
    // 許容誤差は端数株の現金精算で説明できる範囲だけに限る。
    // 口座（入庫行）ごとに1株未満の端数が切り捨てられる想定で、
    // 期待値より少ない方向に、差が入庫行数未満の場合だけ一致と
    // みなす。期待値より多い場合は同日の本当の移管の混入を疑い
    // 分類しない（整数分割では原則完全一致になる）。
    // 浮動小数点誤差（例: 100株×0.2=19.999...）だけは許容する。
    const epsilon = Math.max(1e-9, Math.abs(expected) * 1e-12);
    // 整数比率では口座ごとの端数切り捨ては起きないため完全一致。
    // 非整数比率だけ、不足方向に行数未満の切り捨てを許容する。
    const shortage = expected - group.quantity;
    const mismatch =
      prior <= 0 ||
      shortage < -epsilon ||
      (Number.isInteger(event.ratio)
        ? Math.abs(shortage) > epsilon
        : shortage >= group.indexes.length - epsilon);
    if (mismatch) {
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
    if (shortage > epsilon) {
      // 端数切り捨ての許容で分類した場合、不足分に本当の移管が
      // 混ざっていても数量だけでは区別できないため警告に残す。
      warnings.push({
        code: group.code,
        settlementDate: group.settlementDate,
        reason: 'split classified with fractional shortage tolerance',
        priorQuantity: prior,
        transferQuantity: group.quantity,
        expectedQuantity: expected,
        ratio: event.ratio,
      });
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
    const matched =
      [...groups.values()].some(
        (group) =>
          group.code === event.code &&
          group.settlementDate === event.settlementDate,
      ) ||
      result.some(
        (trade) =>
          trade.kind === 'stock_split' &&
          trade.code === event.code &&
          (trade.splitEffectiveDate === event.effectiveDate ||
            (trade.settlementDate ?? trade.date) === event.settlementDate),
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

  const unclassifiedTransferIns = result.filter(
    (trade, index) =>
      trade.kind === 'transfer_in' && !confirmedIndexes.has(index),
  );
  return { trades: result, warnings, unclassifiedTransferIns };
}
