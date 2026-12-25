// 表示側の純粋ロジック（種別フィルタ・ソート・価格行の騰落率）。UIコード自体はリポジトリに含めず、
// ここではダミーデータで検証できる判定だけを切り出す。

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
