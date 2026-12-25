/**
 * 保有残高CSVと実現損益CSVのパーサ（PoC）。
 *
 * 対応形式は、ダミー化されたサンプルで確認した次の形式である。
 * 証券会社の対応はユーザー確認済みで、形式の判定はファイル名では
 * なくCSVの中身（ヘッダー行と列構成）で行う。
 *
 * - SBI証券の保有証券一覧（Shift_JIS、セクション形式）
 * - 楽天証券の保有残高（国内株式）
 *   （UTF-8、口座ごとのセクションで列構成が変わる）
 * - 楽天証券の保有残高（投資信託）（UTF-8）
 * - 楽天証券の実現損益（国内株式・投資信託）（UTF-8）
 *
 * 保有残高は開始スナップショットとして使う。ファイル内に基準日が
 * ないため、取り込み側が asOfDate を指定する。スナップショットは
 * 約定基準（asOfDate までの約定を未受渡分も含めて反映した保有。
 * 受渡日省略時は約定日の翌日を受渡日とみなす）として扱う。
 * 口座区分（特定口座、NISA口座など）は読み捨て、同じ銘柄は
 * 合算する。識別子は出力しない。外貨建ての投資信託は対象外とし、
 * 通貨が円以外、または為替レートか外貨の金額に0でない値がある
 * 保有行は、円建てとして取り込まず警告に回す。SBI形式のセクション
 * 見出し・合計行・評価額合計の表示行は明細ではないため警告にせず
 * 読み飛ばす。判定は行の形を組み合わせて狭くし、銘柄名に「合計」を
 * 含むだけの明細行は従来どおり警告に回す。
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
  let afterQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += ch;
      }
    } else if (afterQuote && ch !== ',' && ch !== '\n' && ch !== '\r') {
      // 閉じ引用符の直後に文字が続く壊れた引用（"10"0 など）は
      // 黙って連結せずエラーにする。
      throw new TypeError('malformed quoted field in CSV');
    } else if (ch === '"') {
      if (field !== '') {
        throw new TypeError('malformed quoted field in CSV');
      }
      quoted = true;
    } else if (ch === ',') {
      afterQuote = false;
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      afterQuote = false;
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

function parseQuantity(value) {
  try {
    return parseNumber(value, 'quantity');
  } catch {
    // 数値でない数量は全体を止めず、警告に回すため null とする。
    return null;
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
    // 合算で負の数量が隠れないよう、合算前に行ごとに検証する。
    if (!(position.quantity >= 0)) {
      throw new TypeError('position quantity must be non-negative');
    }
    const key = position.instrumentKey;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...position });
      continue;
    }
    const totalQuantity = existing.quantity + position.quantity;
    // 数量0の行は加重平均に寄与しないため、その取得価額が不明でも
    // 数量がある行の取得価額を不明にしない。
    existing.averagePrice =
      totalQuantity === 0
        ? null
        : existing.quantity === 0
          ? position.averagePrice
          : position.quantity === 0
            ? existing.averagePrice
            : existing.averagePrice === null || position.averagePrice === null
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

function foreignColumns(cells) {
  return {
    currency: columnIndex(cells, ['通貨単位', '通貨', '決済通貨']),
    exchangeRate: columnIndex(cells, [
      '参考為替レート',
      '為替レート',
      '為替レート［円］',
      '為替レート[円]',
    ]),
    foreignValue: columnIndex(cells, [
      '時価評価額[外貨]',
      '時価評価額［外貨］',
      '評価額[外貨]',
      '評価額［外貨］',
    ]),
  };
}

function foreignHoldingReason(cells, columns) {
  if (!columns) {
    return null;
  }
  const currency = columns.currency >= 0
    ? (cells[columns.currency] ?? '').trim()
    : '';
  const foreignCurrency =
    currency !== '' && currency !== '-' && currency !== '--' &&
    currency !== '円';
  const exchangeRate = columns.exchangeRate >= 0
    ? parseNumber(cells[columns.exchangeRate], 'exchangeRate')
    : null;
  const foreignValue = columns.foreignValue >= 0
    ? parseNumber(cells[columns.foreignValue], 'foreignValue')
    : null;
  // 0は「値なし」として扱う。通常の円建て行が0で出力されても
  // 外貨建てと誤認しないためである。
  const hasForeignAmount =
    (exchangeRate !== null && exchangeRate !== 0) ||
    (foreignValue !== null && foreignValue !== 0);
  if (!foreignCurrency && !hasForeignAmount) {
    return null;
  }
  return foreignCurrency
    ? `unsupported currency: ${currency}`
    : 'foreign-currency fund: exchange rate or ' +
      'foreign-currency amount present';
}

function isNumericCell(cell) {
  if (!cell) {
    return false;
  }
  try {
    return parseNumber(cell, 'cell') !== null;
  } catch {
    return false;
  }
}

/**
 * SBI保有形式の明細ではない行（セクション見出し、合計行、評価額合計の
 * ラベル行）かどうかを判定する。銘柄名に「合計」を含むだけでは明細を
 * 消さないよう、行頭の形・コード有無・数量列・残りの列を組み合わせて
 * 狭く判定する。評価額合計の金額行は、ラベル行の直後という文脈で
 * 呼び出し側が読み飛ばす（行の形だけでは投信形式で数量として読めて
 * しまうため）。
 */
function isSbiNonDetailRow(cells, columns, name, code, quantity) {
  const first = cells[0] ?? '';
  const rest = cells.slice(1);
  const section =
    '(?:株式|投資信託|債券|外国株式|外国債券|外国投資信託|MMF|MRF)';
  // セクション見出し: 「投資信託（金額/特定預り）」など、残りの列が空。
  if (new RegExp(`^${section}(?:（[^）]*）)?$`).test(first) &&
      rest.every((cell) => cell === '')) {
    return true;
  }
  // 合計行: 「投資信託（金額/特定預り）合計」など。株式形式では
  // 銘柄名称列が空か合計ラベルの場合だけとし、コードと銘柄名がある
  // 明細行は対象にしない。
  if (new RegExp(`^${section}(?:（[^）]*）)?合計$`).test(first) &&
      (columns.code < 0 || !name || name.endsWith('合計'))) {
    return true;
  }
  // 評価額合計のラベル行。直後の金額行は呼び出し側で読み飛ばす。
  if (first === '評価額合計' && (cells[1] ?? '') === '評価損益合計') {
    return true;
  }
  return false;
}

function isSbiSummaryLabelRow(cells) {
  return (cells[0] ?? '') === '評価額合計' &&
    (cells[1] ?? '') === '評価損益合計';
}

/**
 * 評価額合計ラベルの直後の金額行かどうか。数値・%付き数値・-・空欄
 * だけで構成され、数値が1つ以上ある行を金額行とする。銘柄名らしい
 * 文字列がある行は明細として扱う。
 */
function isSbiSummaryAmountRow(cells) {
  const nonEmpty = cells.filter((cell) => cell !== '');
  if (nonEmpty.length === 0) {
    return false;
  }
  let hasNumber = false;
  for (const cell of nonEmpty) {
    if (cell === '-' || cell === '--') {
      continue;
    }
    if (/^[+-]?[\d,]+(?:\.\d+)?%?$/.test(cell)) {
      hasNumber = true;
      continue;
    }
    return false;
  }
  return hasNumber;
}

function parseSbiHoldings(rows) {
  const positions = [];
  const warnings = [];
  let mode = null;
  let columns = null;
  let expectSummaryAmount = false;
  for (const [rowIndex, row] of rows.entries()) {
    const line = rowIndex + 1;
    const cells = row.map((cell) => cell.trim());
    if (cells[0] === '銘柄コード' && cells.includes('保有株数')) {
      mode = 'stock';
      columns = {
        code: columnIndex(cells, ['銘柄コード']),
        name: columnIndex(cells, ['銘柄名称']),
        quantity: columnIndex(cells, ['保有株数']),
        averagePrice: columnIndex(cells, ['取得単価']),
        currentPrice: columnIndex(cells, ['現在値']),
        foreign: foreignColumns(cells),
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
        foreign: foreignColumns(cells),
      };
      continue;
    }
    if (cells.every((cell) => cell === '')) {
      continue;
    }
    if (expectSummaryAmount) {
      expectSummaryAmount = false;
      if (isSbiSummaryAmountRow(cells)) {
        continue;
      }
    }
    if (mode === null) {
      if (isSbiSummaryLabelRow(cells)) {
        expectSummaryAmount = true;
      }
      continue;
    }
    const name = cells[columns.name] ?? '';
    const code = columns.code >= 0 ? cells[columns.code] || null : null;
    const quantity = parseQuantity(cells[columns.quantity]);
    if (isSbiNonDetailRow(cells, columns, name, code, quantity)) {
      // 見出し・合計行はその行だけ読み飛ばす。セクションの列構成は
      // 維持し、ヘッダーが再掲されれば置き換わる。ヘッダー再掲なしで
      // 明細が続く形式でも、後続明細を無言で消さないためである。
      if (isSbiSummaryLabelRow(cells)) {
        expectSummaryAmount = true;
      }
      continue;
    }
    if (!name && !code && quantity === null) {
      const priceCells = [columns.averagePrice, columns.currentPrice]
        .filter((index) => index >= 0)
        .map((index) => cells[index] ?? '');
      if (priceCells.every((cell) => cell === '')) {
        // 未認識の区切り行はその行だけ読み飛ばし、列構成は維持する。
        // ヘッダー再掲なしで明細が続いても無言で消さないためである。
        continue;
      }
      // 価格列に値があるのに銘柄・数量が読めない行は、区切りとして
      // 無言で消さず警告に回す。
      warnings.push({ line, reason: 'unreadable quantity' });
      continue;
    }
    if (!name || quantity === null || quantity < 0) {
      // 明細らしい行の数量が読めない・負の場合は、後続の銘柄を
      // 巻き込まず、この行だけを行番号付き警告にして飛ばす。
      warnings.push({
        line,
        reason: quantity !== null && quantity < 0
          ? 'negative quantity'
          : 'unreadable quantity',
      });
      continue;
    }
    const foreignReason = foreignHoldingReason(cells, columns.foreign);
    if (foreignReason !== null) {
      warnings.push({ line, reason: foreignReason });
      continue;
    }
    const averagePrice = parseNumber(cells[columns.averagePrice], 'averagePrice');
    const currentPrice = parseNumber(cells[columns.currentPrice], 'currentPrice');
    if ((averagePrice !== null && averagePrice < 0) ||
        (currentPrice !== null && currentPrice < 0)) {
      warnings.push({ line, reason: 'negative price' });
      continue;
    }
    positions.push(makePosition({
      assetType: mode,
      code,
      name,
      quantity,
      averagePrice,
      currentPrice,
    }));
  }
  return positions.length > 0 || warnings.length > 0
    ? { format: 'sbi-holdings', positions, warnings }
    : null;
}

function parseRakutenStockHoldings(rows) {
  const positions = [];
  const warnings = [];
  let columns = null;
  for (const [rowIndex, row] of rows.entries()) {
    const line = rowIndex + 1;
    const cells = row.map((cell) => cell.trim());
    if (cells[0] === '銘柄コード' && cells.includes('保有数量［株］')) {
      columns = {
        code: columnIndex(cells, ['銘柄コード']),
        name: columnIndex(cells, ['銘柄名']),
        quantity: columnIndex(cells, ['保有数量［株］']),
        averagePrice: columnIndex(cells, ['平均取得価額［円］']),
        currentPrice: columnIndex(cells, ['現在値［円］']),
        foreign: foreignColumns(cells),
      };
      continue;
    }
    if (columns === null) {
      continue;
    }
    const code = cells[columns.code] ?? '';
    const quantity = parseQuantity(cells[columns.quantity]);
    if (!code) {
      // 合計行やセクション見出しで明細が終わる。
      if (cells.some((cell) => cell.includes('合計'))) {
        columns = null;
      }
      continue;
    }
    if (quantity === null || quantity < 0) {
      warnings.push({
        line,
        reason: quantity !== null && quantity < 0
          ? 'negative quantity'
          : 'unreadable quantity',
      });
      continue;
    }
    const foreignReason = foreignHoldingReason(cells, columns.foreign);
    if (foreignReason !== null) {
      warnings.push({ line, reason: foreignReason });
      continue;
    }
    const averagePrice = parseNumber(cells[columns.averagePrice], 'averagePrice');
    const currentPrice = parseNumber(cells[columns.currentPrice], 'currentPrice');
    if ((averagePrice !== null && averagePrice < 0) ||
        (currentPrice !== null && currentPrice < 0)) {
      warnings.push({ line, reason: 'negative price' });
      continue;
    }
    positions.push(makePosition({
      assetType: 'stock',
      code,
      name: cells[columns.name] ?? '',
      quantity,
      averagePrice,
      currentPrice,
    }));
  }
  return positions.length > 0 || warnings.length > 0
    ? { format: 'rakuten-stock-holdings', positions, warnings }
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
    foreign: foreignColumns(header),
  };
  const positions = [];
  const warnings = [];
  for (const [offset, row] of rows.slice(headerIndex + 1).entries()) {
    const line = headerIndex + offset + 2;
    const cells = row.map((cell) => cell.trim());
    const name = cells[columns.name] ?? '';
    if (!name || name === 'ファンド' || name === '合計' || name.endsWith('合計')) {
      continue;
    }
    const quantity = parseQuantity(cells[columns.quantity]);
    if (quantity === null || quantity < 0) {
      warnings.push({
        line,
        reason: quantity !== null && quantity < 0
          ? 'negative quantity'
          : 'unreadable quantity',
      });
      continue;
    }
    const foreignReason = foreignHoldingReason(cells, columns.foreign);
    if (foreignReason !== null) {
      warnings.push({ line, reason: foreignReason });
      continue;
    }
    const averagePrice = parseNumber(cells[columns.averagePrice], 'averagePrice');
    const currentPrice = parseNumber(cells[columns.currentPrice], 'currentPrice');
    if ((averagePrice !== null && averagePrice < 0) ||
        (currentPrice !== null && currentPrice < 0)) {
      warnings.push({ line, reason: 'negative price' });
      continue;
    }
    positions.push(makePosition({
      assetType: 'fund',
      code: null,
      name,
      quantity,
      averagePrice,
      currentPrice,
    }));
  }
  return { format: 'rakuten-fund-holdings', positions, warnings };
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
 *   snapshot: {asOfDate: string, positions: Array<object>},
 *   warnings: Array<{line: number, reason: string}>}}
 *   数量が読めない・負の明細行は取り込まず warnings に入れる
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
    warnings: parsed.warnings,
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
 * 売却損益側に既に含まれている。そのため実現損益を年間合計へ別途
 * 加算すると二重計上になる。ここでの明細は、売却損益の内訳表示や
 * 検算に使うためのものである。口座区分は読み捨てる。数量が
 * 読めない・0以下の行と、売却・解約以外の行は取り込まず、
 * 行番号付きの警告に回す。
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
    const transaction = (row[isFund ? 5 : 6] ?? '').trim();
    if (transaction !== (isFund ? '解約' : '売付')) {
      // 取消など売却・解約以外の行を実現損益として集計しない。
      warnings.push({
        line,
        reason: `unsupported transaction: ${transaction}`,
      });
      continue;
    }
    const quantity = parseQuantity(row[isFund ? 6 : 7]);
    if (quantity === null || quantity <= 0) {
      // 数量が読めない・0以下の明細は集計に入れず、後続の正常な行を
      // 巻き込まないよう行番号付き警告にして飛ばす。売却・解約の
      // 明細で数量0は通常あり得ないため、保有残高（数量0を許す）
      // とは分けて扱う。
      warnings.push({
        line,
        reason: quantity === null
          ? 'unreadable quantity'
          : quantity < 0
            ? 'negative quantity'
            : 'zero quantity',
      });
      continue;
    }
    const record = {
      date: parseDate(row[0], `line ${line} date`),
      settlementDate: parseDate(row[1], `line ${line} settlementDate`),
      assetType: isFund ? 'fund' : 'stock',
      code: isFund ? null : (row[2] ?? '').trim() || null,
      name: (row[isFund ? 2 : 3] ?? '').trim(),
      quantity,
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
 * 実現損益を年ごとに集計する。売却損益の内訳・検算用であり、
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
