/**
 * 証券会社の取引CSVパーサ（PoC）。
 *
 * 対応形式は、ダミー化されたサンプルで確認した次の3種である。
 * 証券会社の対応はユーザー確認済みで、形式の判定はファイル名では
 * なくCSVの中身（ヘッダー行と列構成）で行う。
 *
 * - SBI証券の約定履歴（Shift_JIS、前置き行あり）
 * - 楽天証券の投資信託取引履歴（UTF-8）
 * - 楽天証券の国内株式取引履歴（UTF-8）
 *
 * 口座区分（特定口座、NISA口座など）は当面扱わないため、列があっても
 * 読み捨てる。同じ銘柄は口座をまたいで合算する前提である。口座番号や
 * 氏名などの識別子列があっても出力に含めない。外貨建ての投資信託は
 * 対象外とし、決済通貨が円でも為替レートか現地通貨の受付金額に
 * 0でない値がある行は、現地通貨の単価を円として取り込まず警告に回す。
 * 分配金の再投資（楽天投信の「再投資」、SBIの「分配金再投資」）は
 * kind=reinvest、楽天国内株の現物移管「入庫」は kind=transfer_in
 * として取り込む。どちらも数量が増えるため side=buy とし、通常の
 * 購入額とは分けて集計する。入庫は単価・受渡金額・受渡日が読めない
 * 場合に null として保持する。出庫やコース変更など、数量の増減と
 * 取得価格の扱いを確定できない取引は警告に回す。
 */

const SBI_HEADER = [
  '約定日',
  '銘柄',
  '銘柄コード',
  '市場',
  '取引',
  '期限',
  '預り',
  '課税',
  '約定数量',
  '約定単価',
  '手数料/諸経費等',
  '税額',
  '受渡日',
  '受渡金額/決済損益',
];

const RAKUTEN_FUND_HEADER = [
  '約定日',
  '受渡日',
  'ファンド名',
  '分配金',
  '口座',
  '取引',
  '買付方法',
  '数量［口］',
  '単価',
  '経費',
  '為替レート',
  '受付金額[現地通貨]',
  '受渡金額/(ポイント利用)[円]',
  '決済通貨',
];

const RAKUTEN_STOCK_HEADER = [
  '約定日',
  '受渡日',
  '銘柄コード',
  '銘柄名',
  '市場名称',
  '口座区分',
  '取引区分',
  '売買区分',
  '信用区分',
  '弁済期限',
  '数量［株］',
  '単価［円］',
  '手数料［円］',
  '税金等［円］',
  '諸費用［円］',
  '税区分',
  '受渡金額［円］',
];

/**
 * 銘柄名を名寄せ用に正規化する。
 * 全角/半角をそろえ、空白を取り除く。括弧内の表記（為替ヘッジ有無や
 * 決算頻度など）は別ファンドの区別になるため残す。
 *
 * @param {string} name 銘柄名
 * @returns {string} 正規化した銘柄名
 */
export function normalizeInstrumentName(name) {
  if (typeof name !== 'string') {
    throw new TypeError('name must be a string');
  }
  return name.normalize('NFKC').replace(/\s+/g, '').trim();
}

/**
 * 銘柄の同一性キー。株式は銘柄コード、投資信託は正規化した銘柄名で
 * 識別する。証券会社と口座区分はキーに含めない（合算する）。
 *
 * @param {{assetType: string, code?: string|null, name?: string}} instrument 銘柄
 * @returns {string} キー
 */
export function instrumentKey(instrument) {
  if (instrument === null || typeof instrument !== 'object') {
    throw new TypeError('instrument must be an object');
  }
  const { assetType, code = null, name = '' } = instrument;
  if (assetType !== 'stock' && assetType !== 'fund') {
    throw new TypeError("assetType must be 'stock' or 'fund'");
  }
  if (assetType === 'stock' && code) {
    return `stock:${String(code).normalize('NFKC').trim()}`;
  }
  const normalized = normalizeInstrumentName(name);
  if (!normalized) {
    throw new TypeError('name is required when code is missing');
  }
  return `${assetType}:name:${normalized}`;
}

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
    // UTF-8として読めない場合はShift_JIS系として読む（SBI形式）。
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
  const text = String(value ?? '').trim();
  if (text === '' || text === '-' || text === '--') {
    return null;
  }
  const number = Number(text.replace(/,/g, ''));
  if (!Number.isFinite(number)) {
    throw new TypeError(`${name} must be a number`);
  }
  return number;
}

function requireNumber(value, name) {
  const number = parseNumber(value, name);
  if (number === null) {
    throw new TypeError(`${name} is required`);
  }
  return number;
}

function parseAmountWithPoints(value, name) {
  const text = String(value ?? '').trim();
  const match = text.match(/^([\d,]+(?:\.\d+)?)(?:\(([\d,]+(?:\.\d+)?)\))?$/);
  if (!match) {
    throw new TypeError(`${name} must be an amount`);
  }
  return {
    amount: Number(match[1].replace(/,/g, '')),
    pointsUsed: match[2] ? Number(match[2].replace(/,/g, '')) : 0,
  };
}

function parseDate(value, name) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) {
    throw new TypeError(`${name} must be a YYYY/M/D date`);
  }
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() !== Number(m) - 1 ||
    date.getUTCDate() !== Number(d)
  ) {
    throw new TypeError(`${name} must be a real calendar date`);
  }
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

function headerMatches(row, header) {
  return header.every((name, index) => (row[index] ?? '').trim() === name);
}

function parseOptionalNumber(value, name) {
  try {
    return parseNumber(value, name);
  } catch {
    // 入庫の単価・金額は「-」以外の読めない表示でも不明として保持する。
    return null;
  }
}

function parseOptionalDate(value, name) {
  const text = String(value ?? '').trim();
  if (text === '' || text === '-' || text === '--') {
    return null;
  }
  try {
    return parseDate(text, name);
  } catch {
    // 入庫の受渡日は読めない表示でも不明として保持する。
    return null;
  }
}

function validateTradeValues(trade, line) {
  if (!(trade.quantity > 0)) {
    throw new TypeError(`line ${line} quantity must be positive`);
  }
  // 単価・金額が不明でもよいのは入庫だけ。通常買付・再投資・売却の
  // 必須検証は維持する。
  if (trade.kind !== 'transfer_in' &&
      (trade.unitPrice === null || trade.amount === null)) {
    throw new TypeError(`line ${line} unitPrice and amount are required`);
  }
  if ((trade.unitPrice !== null && trade.unitPrice < 0) ||
      (trade.amount !== null && trade.amount < 0)) {
    throw new TypeError(`line ${line} unitPrice and amount must be non-negative`);
  }
  return trade;
}

function makeTrade(fields) {
  const trade = { ...fields };
  trade.normalizedName = normalizeInstrumentName(trade.name);
  trade.instrumentKey = instrumentKey(trade);
  return trade;
}

function parseSbi(rows) {
  const headerIndex = rows.findIndex((row) => headerMatches(row, SBI_HEADER));
  if (headerIndex < 0) {
    return null;
  }
  const trades = [];
  const warnings = [];
  for (const [offset, row] of rows.slice(headerIndex + 1).entries()) {
    if (row.every((cell) => cell.trim() === '')) {
      continue;
    }
    const line = headerIndex + offset + 2;
    const transaction = (row[4] ?? '').trim();
    // 取消・訂正・信用取引は判別できないため取り込まず警告に回す。
    // 債券など株式・投信以外の買付を投信と誤認しないよう、認識できる
    // 取引名だけを取り込み、それ以外は警告に回す。
    let side = null;
    let kind = null;
    let assetType = null;
    if (/取消|訂正|信用/.test(transaction)) {
      side = null;
    } else if (transaction === '分配金再投資') {
      // SBI約定履歴で確認できる再投資の取引名はこれだけである。
      // 入庫に相当する取引名は確認できないため警告のままにする。
      side = 'buy';
      kind = 'reinvest';
      assetType = 'fund';
    } else if (/^株式現物買/.test(transaction)) {
      side = 'buy';
      kind = 'buy';
      assetType = 'stock';
    } else if (/^株式現物売/.test(transaction)) {
      side = 'sell';
      kind = 'sell';
      assetType = 'stock';
    } else if (/^投信.*買付$/.test(transaction)) {
      side = 'buy';
      kind = 'buy';
      assetType = 'fund';
    } else if (/^投信.*解約$/.test(transaction)) {
      side = 'sell';
      kind = 'sell';
      assetType = 'fund';
    }
    if (side === null) {
      warnings.push({ line, reason: `unsupported transaction: ${transaction}` });
      continue;
    }
    const code = (row[2] ?? '').trim() || null;
    trades.push(validateTradeValues(makeTrade({
      date: parseDate(row[0], `line ${line} date`),
      settlementDate: parseDate(row[12], `line ${line} settlementDate`),
      broker: 'sbi',
      assetType,
      code,
      name: (row[1] ?? '').trim(),
      side,
      kind,
      quantity: requireNumber(row[8], `line ${line} quantity`),
      unitPrice: requireNumber(row[9], `line ${line} unitPrice`),
      amount: requireNumber(row[13], `line ${line} amount`),
      pointsUsed: 0,
    }), line));
  }
  return { format: 'sbi-trades', trades, warnings };
}

function parseRakutenFund(rows) {
  const headerIndex = rows.findIndex((row) =>
    headerMatches(row, RAKUTEN_FUND_HEADER));
  if (headerIndex < 0) {
    return null;
  }
  const trades = [];
  const warnings = [];
  for (const [offset, row] of rows.slice(headerIndex + 1).entries()) {
    if (row.every((cell) => cell.trim() === '')) {
      continue;
    }
    const line = headerIndex + offset + 2;
    const transaction = (row[5] ?? '').trim();
    let side = null;
    let kind = null;
    if (transaction === '買付') {
      side = 'buy';
      kind = 'buy';
    } else if (transaction === '再投資') {
      side = 'buy';
      kind = 'reinvest';
    } else if (transaction === '解約') {
      side = 'sell';
      kind = 'sell';
    }
    if (side === null) {
      warnings.push({ line, reason: `unsupported transaction: ${transaction}` });
      continue;
    }
    const currency = (row[13] ?? '').trim();
    const exchangeRate = parseNumber(row[10], `line ${line} exchangeRate`);
    const localAmount = parseNumber(row[11], `line ${line} localAmount`);
    const foreignCurrency =
      currency !== '' && currency !== '-' && currency !== '円';
    // 0は「値なし」として扱う。通常の円建て行が0で出力されても
    // 外貨建てと誤認しないためである。
    const hasForeignAmount =
      (exchangeRate !== null && exchangeRate !== 0) ||
      (localAmount !== null && localAmount !== 0);
    if (foreignCurrency || hasForeignAmount) {
      // 外貨建ては対象外とする。決済通貨が円でも、為替レートか
      // 現地通貨の受付金額に0でない値があれば単価は現地通貨建てと
      // みなし、円として取り込まず警告に回す。理由は除外の根拠が
      // 分かる文言にする。
      warnings.push({
        line,
        reason: foreignCurrency
          ? `unsupported currency: ${currency}`
          : 'foreign-currency fund: exchange rate or ' +
            'local-currency amount present',
      });
      continue;
    }
    const { amount, pointsUsed } = parseAmountWithPoints(
      row[12],
      `line ${line} amount`,
    );
    trades.push(validateTradeValues(makeTrade({
      date: parseDate(row[0], `line ${line} date`),
      settlementDate: parseDate(row[1], `line ${line} settlementDate`),
      broker: 'rakuten',
      assetType: 'fund',
      code: null,
      name: (row[2] ?? '').trim(),
      side,
      kind,
      quantity: requireNumber(row[7], `line ${line} quantity`),
      unitPrice: requireNumber(row[8], `line ${line} unitPrice`),
      amount,
      pointsUsed,
    }), line));
  }
  return { format: 'rakuten-fund-trades', trades, warnings };
}

function parseRakutenStock(rows) {
  const headerIndex = rows.findIndex((row) =>
    headerMatches(row, RAKUTEN_STOCK_HEADER));
  if (headerIndex < 0) {
    return null;
  }
  const trades = [];
  const warnings = [];
  for (const [offset, row] of rows.slice(headerIndex + 1).entries()) {
    if (row.every((cell) => cell.trim() === '')) {
      continue;
    }
    const line = headerIndex + offset + 2;
    const credit = (row[8] ?? '').trim();
    if (credit !== '' && credit !== '-') {
      warnings.push({ line, reason: 'credit trade is out of scope' });
      continue;
    }
    const transaction = (row[7] ?? '').trim();
    let side = null;
    let kind = null;
    if (transaction === '買付' || transaction === '積立') {
      side = 'buy';
      kind = 'buy';
    } else if (transaction === '入庫') {
      // 現物移管の入庫。単価・受渡金額・受渡日が表示されない場合が
      // あるため、不明は例外にせず null として保持する。
      side = 'buy';
      kind = 'transfer_in';
    } else if (transaction === '売付') {
      side = 'sell';
      kind = 'sell';
    }
    if (side === null) {
      warnings.push({ line, reason: `unsupported transaction: ${transaction}` });
      continue;
    }
    const transferIn = kind === 'transfer_in';
    trades.push(validateTradeValues(makeTrade({
      date: parseDate(row[0], `line ${line} date`),
      settlementDate: transferIn
        ? parseOptionalDate(row[1], `line ${line} settlementDate`)
        : parseDate(row[1], `line ${line} settlementDate`),
      broker: 'rakuten',
      assetType: 'stock',
      code: (row[2] ?? '').trim() || null,
      name: (row[3] ?? '').trim(),
      side,
      kind,
      quantity: requireNumber(row[10], `line ${line} quantity`),
      unitPrice: transferIn
        ? parseOptionalNumber(row[11], `line ${line} unitPrice`)
        : requireNumber(row[11], `line ${line} unitPrice`),
      amount: transferIn
        ? parseOptionalNumber(row[16], `line ${line} amount`)
        : requireNumber(row[16], `line ${line} amount`),
      pointsUsed: 0,
    }), line));
  }
  return { format: 'rakuten-stock-trades', trades, warnings };
}

/**
 * 取引CSVを共通の取引明細形式へ変換する。
 *
 * 出力の取引明細は date（約定日）、settlementDate（受渡日）、broker、
 * assetType（stock/fund）、code（投信は null）、name、normalizedName、
 * instrumentKey、side（数量の増減方向。buy/sell）、kind（buy/sell/
 * reinvest/transfer_in/stock_split）、quantity、unitPrice（株式は円/株、投信は
 * 円/1万口。入庫で不明なら null）、amount（受渡金額。入庫で不明なら
 * null）、pointsUsed（うちポイント利用）を持つ。再投資と入庫は
 * side=buy だが通常の購入額には含めない。口座区分と識別子は含めない。
 *
 * @param {string|ArrayBuffer|Uint8Array} input CSVの文字列またはバイト列
 * @returns {{format: string, encoding: string, trades: Array<object>,
 *   warnings: Array<{line: number, reason: string}>}}
 * @throws {TypeError} 対応形式でない、または値が不正な場合
 */
export function parseTradeCsv(input) {
  const { text, encoding } = decodeCsv(input);
  const rows = parseCsvRows(text);
  const parsed =
    parseSbi(rows) ?? parseRakutenFund(rows) ?? parseRakutenStock(rows);
  if (parsed === null) {
    throw new TypeError('unsupported trade CSV format');
  }
  return { ...parsed, encoding };
}

/**
 * 取引明細の内容キー。安定明細IDがないため、重複判定はこのキーと
 * 件数で判定する。口座区分は含めない。
 *
 * @param {object} trade 取引明細
 * @returns {string} 内容キー
 */
export function tradeContentKey(trade) {
  return [
    trade.broker,
    trade.date,
    trade.settlementDate,
    trade.instrumentKey ?? instrumentKey(trade),
    trade.side,
    // kind がない既存明細は side と同じ通常売買として扱い、既存の
    // 内容キーと一致させる。再投資・入庫は通常買付と同一視しない。
    // 株式分割（stock_split）は入庫行の分類結果であり、同じCSVを
    // 再取り込みした生の入庫行と同一明細なので transfer_in に
    // 正規化する（分類済み明細を保存しても再取り込みで二重計上
    // しないため）。
    trade.kind === 'stock_split' ? 'transfer_in' : (trade.kind ?? trade.side),
    trade.quantity,
    trade.unitPrice,
    trade.amount,
    trade.pointsUsed ?? 0,
  ].join('|');
}

/**
 * 取引明細を年ごとに集計する。
 *
 * purchases は通常買付（積立を含む）だけ、sales は売却だけを数える。
 * 再投資は reinvested、入庫は transferInAmount に分けて集計し、
 * どちらも purchases に含めない。株式分割（kind=stock_split。
 * src/stock-split.js の明示分類で付く）は数量だけが増え購入額・
 * 取得原価に加えないため、件数と数量だけを数える。入庫は外部からの資産流入であり、
 * 年間利益の恒等式では購入と同様に差し引く対象になるため、金額が
 * 分かる分は transferInAmount を購入額へ加えて使う。金額不明の入庫は
 * transferInUnknownCount に数え、その年の年間利益は概算か N/A とする。
 *
 * @param {Array<object>} trades 共通形式の取引明細
 * @param {number} [year] 対象年（約定日の年）。省略時は全期間
 * @returns {{purchases: number, sales: number, reinvested: number,
 *   transferInAmount: number, transferInUnknownCount: number,
 *   purchaseCount: number, saleCount: number, reinvestCount: number,
 *   transferInCount: number, stockSplitCount: number,
 *   stockSplitQuantity: number}}
 */
export function summarizeTrades(trades, year = null) {
  if (!Array.isArray(trades)) {
    throw new TypeError('trades must be an array');
  }
  if (year !== null && !Number.isInteger(year)) {
    throw new TypeError('year must be an integer or null');
  }
  const summary = {
    purchases: 0,
    sales: 0,
    reinvested: 0,
    transferInAmount: 0,
    transferInUnknownCount: 0,
    purchaseCount: 0,
    saleCount: 0,
    reinvestCount: 0,
    transferInCount: 0,
    stockSplitCount: 0,
    stockSplitQuantity: 0,
  };
  for (const [index, trade] of trades.entries()) {
    if (year !== null && Number(String(trade.date).slice(0, 4)) !== year) {
      continue;
    }
    const kind = trade.kind ?? trade.side;
    const kindSide = {
      buy: 'buy',
      sell: 'sell',
      reinvest: 'buy',
      transfer_in: 'buy',
      stock_split: 'buy',
    }[kind];
    if (kindSide === undefined || kindSide !== trade.side) {
      throw new TypeError(`trades[${index}].kind is inconsistent with side`);
    }
    const amount = trade.amount ?? null;
    if (kind !== 'transfer_in' && kind !== 'stock_split' &&
        (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
      throw new TypeError(`trades[${index}].amount must be a non-negative number`);
    }
    if (amount !== null &&
        (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
      throw new TypeError(`trades[${index}].amount must be a non-negative number or null`);
    }
    switch (kind) {
      case 'buy':
        summary.purchases += amount;
        summary.purchaseCount += 1;
        break;
      case 'sell':
        summary.sales += amount;
        summary.saleCount += 1;
        break;
      case 'reinvest':
        summary.reinvested += amount;
        summary.reinvestCount += 1;
        break;
      case 'stock_split':
        summary.stockSplitCount += 1;
        summary.stockSplitQuantity += trade.quantity;
        break;
      case 'transfer_in':
        summary.transferInCount += 1;
        if (amount === null) {
          summary.transferInUnknownCount += 1;
        } else {
          summary.transferInAmount += amount;
        }
        break;
      default:
        throw new TypeError(`trades[${index}].kind is unsupported: ${kind}`);
    }
  }
  return summary;
}

/**
 * 既存明細と取り込み候補を内容キー＋件数で照合し、追加すべき分だけを
 * 返す。同日・同銘柄・同数量・同金額の別約定があり得るため、同じ
 * 内容キーが複数ある場合は件数を維持し、既存件数を超えた分だけを
 * 追加候補にする。
 *
 * @param {Array<object>} existing 既存の取引明細
 * @param {Array<object>} incoming 取り込み候補の取引明細
 * @returns {{toAdd: Array<object>, duplicateCount: number}}
 */
export function diffTrades(existing, incoming) {
  if (!Array.isArray(existing) || !Array.isArray(incoming)) {
    throw new TypeError('existing and incoming must be arrays');
  }
  const counts = new Map();
  for (const trade of existing) {
    const key = tradeContentKey(trade);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const toAdd = [];
  let duplicateCount = 0;
  for (const trade of incoming) {
    const key = tradeContentKey(trade);
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) {
      counts.set(key, remaining - 1);
      duplicateCount += 1;
    } else {
      toAdd.push(trade);
    }
  }
  return { toAdd, duplicateCount };
}
