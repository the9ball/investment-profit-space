// 表示側の純粋ロジック（種別フィルタ・ソート・明細絞り込み・予測切り替え・
// 推定年次データの一括投入判定）。UIコード自体はリポジトリに含めず、
// ここではダミーデータで検証できる判定だけを切り出す。

// DB由来のフラグは 0/1 で来ることがある。true と 1 を真として扱い、
// 予測が実績扱いになる取り違えを防ぐ。
function isTrueFlag(value) {
  return value === true || value === 1;
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  return value;
}

/** 種別フィルタ。filter は 'all' | 'stock' | 'fund'。 */
export function filterRowsByType(rows, filter = 'all') {
  requireArray(rows, 'rows');
  if (!['all', 'stock', 'fund'].includes(filter)) {
    throw new TypeError("filter must be 'all', 'stock' or 'fund'");
  }
  if (filter === 'all') return [...rows];
  return rows.filter((row) => row.type === filter);
}

const SORT_KEYS = ['name', 'dividends', 'priceGain', 'total', 'yieldOnCost'];

/**
 * 利益表のカラムソート。N/A（対象列が null）の行と合計行（isTotal）は
 * 昇順・降順によらず常に末尾に固定する。同値は銘柄名順。
 */
export function sortProfitRows(rows, key, direction = 'desc') {
  requireArray(rows, 'rows');
  if (!SORT_KEYS.includes(key)) throw new TypeError(`unknown sort key: ${key}`);
  if (!['asc', 'desc'].includes(direction)) {
    throw new TypeError("direction must be 'asc' or 'desc'");
  }
  const sign = direction === 'asc' ? 1 : -1;
  const isNaRow = (row) =>
    !Number.isFinite(row.dividends) ||
    !Number.isFinite(row.priceGain) ||
    !Number.isFinite(row.total);
  const pinned = (row) =>
    row.isTotal === true || isNaRow(row) || (key !== 'name' && !Number.isFinite(row[key]));
  return [...rows].sort((a, b) => {
    if (pinned(a) !== pinned(b)) return pinned(a) ? 1 : -1;
    if (pinned(a) && pinned(b)) {
      if ((a.isTotal === true) !== (b.isTotal === true)) return a.isTotal ? 1 : -1;
      return String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ja');
    }
    let cmp;
    if (key === 'name') {
      cmp = String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ja');
    } else {
      cmp = a[key] - b[key];
    }
    if (cmp !== 0) return cmp * sign;
    return String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ja');
  });
}

/** 配当明細の区分判定: 'forecast' | 'estimated' | 'manual'。 */
export function dividendPaymentCategory(payment) {
  if (isTrueFlag(payment.forecast)) return 'forecast';
  if (isTrueFlag(payment.estimated)) return 'estimated';
  return 'manual';
}

/**
 * 実績のみ／予想込みの切り替え。includeForecast=false では予測明細を除く。
 * 既定は実績のみ。実績投入時の同銘柄・同基準月予測の置換は投入側（UI/DB）の
 * 責務で、本関数は置換済みの明細列を前提とする（未置換の実績と予測を渡すと
 * 両方が返り二重計上になる）。区分は forecast / estimated / manual の3つで、
 * 「実績」は forecast でない estimated と manual の総称である。
 */
export function selectDividendPayments(payments, options = {}) {
  requireArray(payments, 'payments');
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const { includeForecast = false } = options;
  if (typeof includeForecast !== 'boolean') {
    throw new TypeError('options.includeForecast must be a boolean');
  }
  if (includeForecast) return [...payments];
  return payments.filter((p) => !isTrueFlag(p.forecast));
}

/**
 * 配当・分配金明細リストの絞り込み。種別・区分・年・銘柄名部分一致の
 * 組み合わせ（未指定は全件）。年は支払日の年で判定する。種別は明細の
 * type、なければ推定明細（estimateDividendPayments）の assetType で判定する。
 */
export function filterDividendPayments(payments, criteria = {}) {
  requireArray(payments, 'payments');
  if (criteria === null || typeof criteria !== 'object') {
    throw new TypeError('criteria must be an object');
  }
  const { type = null, category = null, year = null, query = '' } = criteria;
  if (typeof query !== 'string') {
    throw new TypeError('criteria.query must be a string');
  }
  if (type !== null && !['stock', 'fund'].includes(type)) {
    throw new TypeError("criteria.type must be 'stock', 'fund' or null");
  }
  if (category !== null && !['forecast', 'estimated', 'manual'].includes(category)) {
    throw new TypeError("criteria.category must be 'forecast', 'estimated', 'manual' or null");
  }
  if (year !== null && !Number.isInteger(year)) {
    throw new TypeError('criteria.year must be an integer or null');
  }
  const q = String(query).trim().toLowerCase();
  return payments.filter((p) => {
    if (type !== null && (p.type ?? p.assetType) !== type) return false;
    if (category !== null && dividendPaymentCategory(p) !== category) return false;
    if (year !== null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.paymentDate))) return false;
      if (Number(String(p.paymentDate).slice(0, 4)) !== year) return false;
    }
    if (q && !String(p.name ?? '').toLowerCase().includes(q)) return false;
    return true;
  });
}

/**
 * 推定年次データの一括投入判定（importEstimatedAnnualRecords 相当）。
 * 手入力レコード（estimated でない既存）は上書きせず skipped に数える。
 * 既存の推定レコードは更新し、新規は追加する。同一銘柄×年で判定する。
 * 入力配列は変更しない。更新は既存レコードへの部分更新で、既存の id と
 * incoming に無いフィールドは保持し、incoming の id は無視する。incoming 内の
 * 同一銘柄×年は最後の1件だけを数える。既存側は銘柄×年で一意である前提。
 */
export function mergeEstimatedAnnualRecords(existing, incoming) {
  requireArray(existing, 'existing');
  requireArray(incoming, 'incoming');
  // holdingId / year が欠けたレコード（DB列名 holding_id のまま等）を
  // キー化すると、別銘柄同士が同じキーになって無言で上書きし合う。
  // 投入前に全件検証し、不正なら例外で止める。
  const validate = (records, name) => {
    records.forEach((r, i) => {
      if (r === null || typeof r !== 'object') {
        throw new TypeError(`${name}[${i}] must be an object`);
      }
      const id = r.holdingId;
      if (!((typeof id === 'string' && id !== '') || Number.isFinite(id))) {
        throw new TypeError(`${name}[${i}].holdingId is required`);
      }
      if (!Number.isInteger(r.year)) {
        throw new TypeError(`${name}[${i}].year must be an integer`);
      }
    });
  };
  validate(existing, 'existing');
  validate(incoming, 'incoming');
  const keyOf = (r) => `${r.holdingId}\u0000${r.year}`;
  const records = existing.map((r) => ({ ...r }));
  const index = new Map();
  records.forEach((r, i) => {
    if (index.has(keyOf(r))) {
      throw new TypeError(`existing has duplicate holdingId/year: ${r.holdingId}/${r.year}`);
    }
    index.set(keyOf(r), i);
  });
  let added = 0;
  let updated = 0;
  let skipped = 0;
  const deduped = [...new Map(incoming.map((r) => [keyOf(r), r])).values()];
  for (const record of deduped) {
    const at = index.get(keyOf(record));
    if (at === undefined) {
      index.set(keyOf(record), records.length);
      // 新規追加でも incoming の id は持ち込まない（既存idとの重複防止）。
      const { id: _newId, ...rest } = record;
      records.push({ ...rest, estimated: true });
      added += 1;
    } else if (isTrueFlag(records[at].estimated)) {
      const { id: _ignored, ...rest } = record;
      records[at] = { ...records[at], ...rest, estimated: true };
      updated += 1;
    } else {
      skipped += 1;
    }
  }
  return { records, added, updated, skipped };
}

/** 平均取得価格に対する現在価格の騰落率（価格行表示用）。不明なら null。 */
export function priceChangeRate(averagePrice, currentPrice) {
  if (
    typeof averagePrice !== 'number' || typeof currentPrice !== 'number' ||
    !Number.isFinite(averagePrice) || !Number.isFinite(currentPrice) ||
    averagePrice <= 0
  ) {
    return null;
  }
  return currentPrice / averagePrice - 1;
}
