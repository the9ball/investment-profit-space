/**
 * 保有残高CSVと実現損益CSVのパーサ（PoC）。
 *
 * 対応形式は、ダミー化されたサンプルで確認した次の形式である。
 * 証券会社の対応はファイル名と列構成からの推定であり、未確認である。
 *
 * - SBI証券の保有証券一覧と推定される形式（Shift_JIS、セクション形式）
 * - 楽天証券の保有残高（国内株式）と推定される形式
 *   （UTF-8、口座ごとのセクションで列構成が変わる）
 * - 楽天証券の保有残高（投資信託）と推定される形式（UTF-8）
 * - 楽天証券の実現損益（国内株式・投資信託）と推定される形式（UTF-8）
 *
 * 保有残高は開始スナップショットとして使う。ファイル内に基準日が
 * ないため、取り込み側が asOfDate を指定する。口座区分（特定口座、
 * NISA口座など）は読み捨て、同じ銘柄は合算する。識別子は出力しない。
 */

import { instrumentKey, normalizeInstrumentName } from './trade-csv.js';

function decodeCsv(input) {
  if (typeof input === 'string') {
    return { text: input.replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  }
  let bytes;
  if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new TypeError('input must be a string, ArrayBuffer, or Uint8Array');
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: text.replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  } catch {
    const text = new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
    return { text, encoding: 'shift_jis' };
  }
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (quoted) {
    throw new TypeError('unterminated quoted field in CSV');
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseNumber(value, name) {
  const text = String(value ?? '')
    .trim()
    .replace(/口$/, '')
    .replace(/^\+/, '');
  if (text === '' || text === '-' || text === '--') {
    return null;
  }
  const number = Number(text.replace(/,/g, ''));
  if (!Number.isFinite(number)) {
    throw new TypeError(`${name} must be a number`);
  }
  return number;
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

function parseDate(value, name) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) {
    throw new TypeError(`${name} must be a YYYY/M/D date`);
  }
  const [, y, m, d] = match;
  return requireDate(
    `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
    name,
  );
}

function mergePositions(positions) {
  const merged = new Map();
  for (const position of positions) {
    const key = position.instrumentKey;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...position });
      continue;
    }
    const totalQuantity = existing.quantity + position.quantity;
    existing.averagePrice =
      existing.averagePrice === null || position.averagePrice === null
        ? null
        : totalQuantity === 0
          ? null
          : (existing.quantity * existing.averagePrice +
              position.quantity * position.averagePrice) / totalQuantity;
    existing.quantity = totalQuantity;
    if (existing.currentPrice === null) {
      existing.currentPrice = position.currentPrice;
    }
  }
  return [...merged.values()];
}

function makePosition(fields) {
  const position = { ...fields };
  position.normalizedName = normalizeInstrumentName(position.name);
  position.instrumentKey = instrumentKey(position);
  return position;
}

function columnIndex(row, names) {
  return row.findIndex((cell) => names.includes(cell.trim()));
}

function parseSbiHoldings(rows) {
  const positions = [];
  let mode = null;
  let columns = null;
  for (const row of rows) {
    const cells = row.map((cell) => cell.trim());
    if (cells[0] === '銘柄コード' && cells.includes('保有株数')) {
      mode = 'stock';
      columns = {
        code: columnIndex(cells, ['銘柄コード']),
        name: columnIndex(cells, ['銘柄名称']),
        quantity: columnIndex(cells, ['保有株数']),
        averagePrice: columnIndex(cells, ['取得単価']),
        currentPrice: columnIndex(cells, ['現在値']),
      };
      continue;
    }
    if (cells[0] === 'ファンド名' && cells.includes('保有口数')) {
      mode = 'fund';
      columns = {
        code: -1,
        name: columnIndex(cells, ['ファンド名']),
        quantity: columnIndex(cells, ['保有口数']),
        averagePrice: columnIndex(cells, ['取得単価']),
        currentPrice: columnIndex(cells, ['基準価額']),
      };
      continue;
    }
    if (mode === null || cells.every((cell) => cell === '')) {
      continue;
    }
    const name = cells[columns.name] ?? '';
    const quantity = parseNumber(cells[columns.quantity], 'quantity');
    if (!name || quantity === null) {
      mode = null;
      columns = null;
      continue;
    }
    positions.push(makePosition({
      assetType: mode,
      code: columns.code >= 0 ? cells[columns.code] || null : null,
      name,
      quantity,
      averagePrice: parseNumber(cells[columns.averagePrice], 'averagePrice'),
      currentPrice: parseNumber(cells[columns.currentPrice], 'currentPrice'),
    }));
  }
  return positions.length > 0
    ? { format: 'sbi-holdings', positions }
    : null;
}

function parseRakutenStockHoldings(rows) {
  const positions = [];
  let columns = null;
  for (const row of rows) {
    const cells = row.map((cell) => cell.trim());
    if (cells[0] === '銘柄コード' && cells.includes('保有数量［株］')) {
      columns = {
        code: columnIndex(cells, ['銘柄コード']),
        name: columnIndex(cells, ['銘柄名']),
        quantity: columnIndex(cells, ['保有数量［株］']),
        averagePrice: columnIndex(cells, ['平均取得価額［円］']),
        currentPrice: columnIndex(cells, ['現在値［円］']),
      };
      continue;
    }
    if (columns === null) {
      continue;
    }
    const code = cells[columns.code] ?? '';
    const quantity = parseNumber(cells[columns.quantity], 'quantity');
    if (!code || quantity === null) {
      // 合計行やセクション見出しで明細が終わる。
      if (cells.some((cell) => cell.includes('合計'))) {
        columns = null;
      }
      continue;
    }
    positions.push(makePosition({
      assetType: 'stock',
      code,
      name: cells[columns.name] ?? '',
      quantity,
      averagePrice: parseNumber(cells[columns.averagePrice], 'averagePrice'),
      currentPrice: parseNumber(cells[columns.currentPrice], 'currentPrice'),
    }));
  }
  return positions.length > 0
    ? { format: 'rakuten-stock-holdings', positions }
    : null;
}

function parseRakutenFundHoldings(rows) {
  const headerIndex = rows.findIndex((row) => {
    const cells = row.map((cell) => cell.trim());
    return cells.includes('ファンド') && cells.includes('保有数量[口]');
  });
  if (headerIndex < 0) {
    return null;
  }
  const header = rows[headerIndex].map((cell) => cell.trim());
  const columns = {
    name: columnIndex(header, ['ファンド']),
    quantity: columnIndex(header, ['保有数量[口]']),
    averagePrice: columnIndex(header, ['平均取得価額[円]']),
    currentPrice: columnIndex(header, ['基準価額[円]']),
  };
  const positions = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const cells = row.map((cell) => cell.trim());
    const name = cells[columns.name] ?? '';
    if (!name || name === 'ファンド' || name === '合計' || name.endsWith('合計')) {
      continue;
    }
    const quantity = parseNumber(cells[columns.quantity], 'quantity');
    if (quantity === null) {
      continue;
    }
    positions.push(makePosition({
      assetType: 'fund',
      code: null,
      name,
      quantity,
      averagePrice: parseNumber(cells[columns.averagePrice], 'averagePrice'),
      currentPrice: parseNumber(cells[columns.currentPrice], 'currentPrice'),
    }));
  }
  return positions.length > 0
    ? { format: 'rakuten-fund-holdings', positions }
    : null;
}

/**
 * 保有残高CSVを開始スナップショット形式へ変換する。
 *
 * ファイル内に基準日がないため asOfDate を指定する。同じ銘柄が口座
 * 区分違いで複数行あっても、数量を合計し平均取得価格を加重平均して
 * 1件に合算する。currentPrice は現在値・基準価額である。
 *
 * @param {string|ArrayBuffer|Uint8Array} input CSVの文字列またはバイト列
 * @param {{asOfDate: string}} options 基準日（YYYY-MM-DD）
 * @returns {{format: string, encoding: string,
 *   snapshot: {asOfDate: string, positions: Array<object>}}}
 */
export function parseHoldingCsv(input, options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const asOfDate = requireDate(options.asOfDate, 'options.asOfDate');
  const { text, encoding } = decodeCsv(input);
  const rows = parseCsvRows(text);
  const parsed =
    parseSbiHoldings(rows) ??
    parseRakutenStockHoldings(rows) ??
    parseRakutenFundHoldings(rows);
  if (parsed === null) {
    throw new TypeError('unsupported holding CSV format');
  }
  return {
    format: parsed.format,
    encoding,
    snapshot: { asOfDate, positions: mergePositions(parsed.positions) },
  };
}

/**
 * 複数の保有スナップショット（証券会社ごと等）を1つに合算する。
 * 基準日が異なるものは合算できない。
 *
 * @param {Array<{asOfDate: string, positions: Array<object>}>} snapshots
 * @returns {{asOfDate: string, positions: Array<object>}}
 */
export function combineHoldingSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new TypeError('snapshots must be a non-empty array');
  }
  const asOfDate = requireDate(snapshots[0].asOfDate, 'snapshots[0].asOfDate');
  const positions = [];
  for (const [index, snapshot] of snapshots.entries()) {
    if (requireDate(snapshot.asOfDate, `snapshots[${index}].asOfDate`) !== asOfDate) {
      throw new RangeError('snapshots must share the same asOfDate');
    }
    for (const position of snapshot.positions) {
      positions.push(makePosition(position));
    }
  }
  return { asOfDate, positions: mergePositions(positions) };
}

const REALIZED_FUND_HEADER = [
  '約定日',
  '受渡日',
  'ファンド名',
  '分配金',
  '口座',
  '取引',
  '数量[口]',
  '為替レート［円］',
  '解約単価［円］',
  '解約額［円］',
  '平均取得価額［円］',
  '実現損益［円］',
];

const REALIZED_STOCK_HEADER = [
  '約定日',
  '受渡日',
  '銘柄コード',
  '銘柄名',
  '口座',
  '信用区分',
  '取引',
  '数量[株]',
  '売却/決済単価[円]',
  '売却/決済額[円]',
  '平均取得価額[円]',
  '実現損益[円]',
];

function headerMatches(row, header) {
  return header.every((name, index) => (row[index] ?? '').trim() === name);
}

/**
 * 実現損益CSVを共通形式へ変換する。
 *
 * 実現損益は、年間利益の恒等式では売却額と期首・期末評価額を通じて
 * 上昇価値側に既に含まれている。そのため実現損益を年間合計へ別途
 * 加算すると二重計上になる。ここでの明細は、上昇価値の内訳表示や
 * 検算に使うためのものである。口座区分は読み捨てる。
 *
 * @param {string|ArrayBuffer|Uint8Array} input CSVの文字列またはバイト列
 * @returns {{format: string, encoding: string, records: Array<object>,
 *   warnings: Array<{line: number, reason: string}>}}
 */
export function parseRealizedPlCsv(input) {
  const { text, encoding } = decodeCsv(input);
  const rows = parseCsvRows(text);
  const fundIndex = rows.findIndex((row) =>
    headerMatches(row, REALIZED_FUND_HEADER));
  const stockIndex = rows.findIndex((row) =>
    headerMatches(row, REALIZED_STOCK_HEADER));
  if (fundIndex < 0 && stockIndex < 0) {
    throw new TypeError('unsupported realized P/L CSV format');
  }
  const isFund = fundIndex >= 0;
  const headerIndex = isFund ? fundIndex : stockIndex;
  const records = [];
  const warnings = [];
  for (const [offset, row] of rows.slice(headerIndex + 1).entries()) {
    if (row.every((cell) => cell.trim() === '')) {
      continue;
    }
    const line = headerIndex + offset + 2;
    if (!isFund) {
      const credit = (row[5] ?? '').trim();
      if (credit !== '' && credit !== '-') {
        warnings.push({ line, reason: 'credit trade is out of scope' });
        continue;
      }
    }
    const record = {
      date: parseDate(row[0], `line ${line} date`),
      settlementDate: parseDate(row[1], `line ${line} settlementDate`),
      assetType: isFund ? 'fund' : 'stock',
      code: isFund ? null : (row[2] ?? '').trim() || null,
      name: (row[isFund ? 2 : 3] ?? '').trim(),
      quantity: parseNumber(row[isFund ? 6 : 7], `line ${line} quantity`),
      salePrice: parseNumber(row[isFund ? 8 : 8], `line ${line} salePrice`),
      saleAmount: parseNumber(row[isFund ? 9 : 9], `line ${line} saleAmount`),
      averageAcquisitionPrice: parseNumber(
        row[10],
        `line ${line} averageAcquisitionPrice`,
      ),
      realizedPl: parseNumber(row[11], `line ${line} realizedPl`),
    };
    record.normalizedName = normalizeInstrumentName(record.name);
    record.instrumentKey = instrumentKey(record);
    records.push(record);
  }
  return {
    format: isFund ? 'rakuten-fund-realized-pl' : 'rakuten-stock-realized-pl',
    encoding,
    records,
    warnings,
  };
}

/**
 * 実現損益を年ごとに集計する。上昇価値の内訳・検算用であり、
 * 年間合計へ別途加算してはならない（二重計上防止）。
 *
 * @param {Array<object>} records parseRealizedPlCsv の records
 * @param {number} [year] 対象年。省略時は全期間
 * @returns {{realizedPl: number, recordCount: number, unknownCount: number}}
 *   集計年は約定日の年とする。realizedPl が不明な明細は金額に含めず
 *   unknownCount に数える。
 */
export function summarizeRealizedPl(records, year = null) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  let realizedPl = 0;
  let recordCount = 0;
  let unknownCount = 0;
  for (const record of records) {
    if (year !== null && Number(record.date.slice(0, 4)) !== year) {
      continue;
    }
    recordCount += 1;
    if (record.realizedPl === null || record.realizedPl === undefined) {
      // 不明を0円と混同しない。
      unknownCount += 1;
    } else {
      realizedPl += record.realizedPl;
    }
  }
  return { realizedPl, recordCount, unknownCount };
}
