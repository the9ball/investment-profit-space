import assert from 'node:assert/strict';
import test from 'node:test';

import {
  diffTrades,
  instrumentKey,
  normalizeInstrumentName,
  parseTradeCsv,
} from '../src/trade-csv.js';

// ダミーサンプルと同形式で、値を変えて再作成したフィクスチャ。
// SBI形式はShift_JISバイト列のためbase64で保持する。
const SBI_CSV_BASE64 =
  'DQqW8ZLol5qX8I/Gie8gDQoNCo+klWmOd5LoLJbxkuiKSo5ulE6MjpP6LJbxkuiPSZe5lE6MjpP6LJa+jdeQlCyWvo3XjneS6IpKjm4slr6N1453kuiPSZe5DQoigreC14LEgsyPpJVpIiwiMjAyMZROMDGMjjAxk/oiLCIyMDIxlE4wMYyOMzGT+iIsIjIiLCIxIiwiMiINCg0KgWmSjYFqlr6N15CUgs2Cso53kuiCs4Lqgr2K+orUgsyNh4x2gsWCt4FCDQoNCpbxkuiT+iyWwZW/LJbBlb+DUoFbg2gsjnOP6iyO5oj4LIr6jMAsl2GC6CyJ25DFLJbxkuiQlJfKLJbxkuiSUIm/LI7okJSXvy+PlIxvlO+TmSyQxYp6LI7zk26T+iyO85Nui+CKei+MiI3PkbmJdg0KIjIwMjEvMDEvMDYiLCKDX4N+gVuTipBNgmEiLCwsk4qQTYvginqUg5V0LCItLSIsIiBOSVNBgsKC3YK9gsQgIiwiLS0iLDEwMDAwLDExMDAwLC0tLC0tLCIyMDIxLzAxLzEyIiwxMTAwMA0KIjIwMjEvMDEvMDgiLCKDX4N+gVuPpI6WIiwiODg4MCIsIpOMj9giLIqUjq6Mu5WolIMsIi0tIiwiIJPBkuggIiwiLS0iLDIwMCwxMDAwLC0tLC0tLCIyMDIxLzAxLzEyIiwyMDAwMDANCg==';

const RAKUTEN_FUND_CSV = [
  '約定日,受渡日,ファンド名,分配金,口座,取引,買付方法,数量［口］,単価,経費,為替レート,受付金額[現地通貨],受渡金額/(ポイント利用)[円],決済通貨',
  '"2021/2/3","2021/2/8","ダミー投信Ｂ","再投資型","NISAつみたて","買付","積立","10,000","11,000","0","-","-","11,000(500)","円"',
  '"2021/2/10","2021/2/15","ダミー投信Ｂ","再投資型","特定","解約","","3,000","11,500","0","-","-","3,450","円"',
].join('\r\n');

const RAKUTEN_STOCK_CSV = [
  '約定日,受渡日,銘柄コード,銘柄名,市場名称,口座区分,取引区分,売買区分,信用区分,弁済期限,数量［株］,単価［円］,手数料［円］,税金等［円］,諸費用［円］,税区分,受渡金額［円］,建約定日,建単価［円］,建手数料［円］,建手数料消費税［円］,金利（支払）〔円〕,金利（受取）〔円〕,逆日歩／特別空売り料（支払）〔円〕,逆日歩（受取）〔円〕,貸株料,事務管理費〔円〕（税抜）,名義書換料〔円〕（税抜）',
  '"2021/2/3","2021/2/5","8880","ダミー商事","東証","NISA成長","現物","買付","-","-","100","1,000.0","0","0","0","-","100,000","-","0.0","0","0","0","0","0","0","0","0","0"',
  '"2021/2/10","2021/2/12","8880","ダミー商事","市場外","特定","現物(単元未満)","積立","-","-","5","1,100.0","0","0","0","-","5,500","-","0.0","0","0","0","0","0","0","0","0","0"',
].join('\r\n');

test('SBI形式: Shift_JISと前置き行を処理し、口座区分を出力しない', () => {
  const bytes = Uint8Array.from(atob(SBI_CSV_BASE64), (ch) => ch.charCodeAt(0));
  const result = parseTradeCsv(bytes);
  assert.equal(result.format, 'sbi-trades');
  assert.equal(result.encoding, 'shift_jis');
  assert.equal(result.trades.length, 2);
  const [fund, stock] = result.trades;
  assert.equal(fund.assetType, 'fund');
  assert.equal(fund.code, null);
  assert.equal(fund.side, 'buy');
  assert.equal(fund.quantity, 10000);
  assert.equal(fund.unitPrice, 11000);
  assert.equal(stock.assetType, 'stock');
  assert.equal(stock.code, '8880');
  assert.equal(stock.amount, 200000);
  for (const trade of result.trades) {
    assert.equal('accountType' in trade, false);
    assert.equal(JSON.stringify(trade).includes('NISA'), false);
    assert.equal(JSON.stringify(trade).includes('特定'), false);
  }
});

test('楽天投信形式: ポイント利用を分離し、解約を売却にする', () => {
  const result = parseTradeCsv(RAKUTEN_FUND_CSV);
  assert.equal(result.format, 'rakuten-fund-trades');
  assert.equal(result.encoding, 'utf-8');
  const [buy, sell] = result.trades;
  assert.equal(buy.amount, 11000);
  assert.equal(buy.pointsUsed, 500);
  assert.equal(buy.date, '2021-02-03');
  assert.equal(sell.side, 'sell');
  assert.equal(sell.quantity, 3000);
});

test('楽天国内株形式: 積立を買付として扱う', () => {
  const result = parseTradeCsv(RAKUTEN_STOCK_CSV);
  assert.equal(result.format, 'rakuten-stock-trades');
  assert.equal(result.trades.length, 2);
  assert.equal(result.trades[1].side, 'buy');
  assert.equal(result.trades[1].quantity, 5);
  assert.equal(result.trades[1].unitPrice, 1100);
});

test('銘柄キーは口座と証券会社をまたいで同じになる', () => {
  const sbi = parseTradeCsv(
    Uint8Array.from(atob(SBI_CSV_BASE64), (ch) => ch.charCodeAt(0)),
  ).trades;
  const rakutenFund = parseTradeCsv(RAKUTEN_FUND_CSV).trades;
  const rakutenStock = parseTradeCsv(RAKUTEN_STOCK_CSV).trades;
  // 同じ投信名・同じ株式コードは、証券会社が違っても同じキー。
  assert.equal(sbi[0].instrumentKey, rakutenFund[0].instrumentKey);
  assert.equal(sbi[1].instrumentKey, rakutenStock[0].instrumentKey);
  assert.equal(normalizeInstrumentName(' ダミー投信Ｂ '), 'ダミー投信B');
  assert.equal(
    instrumentKey({ assetType: 'fund', name: 'ダミー投信Ｂ（ヘッジなし）' }) ===
      instrumentKey({ assetType: 'fund', name: 'ダミー投信Ｂ（ヘッジあり）' }),
    false,
  );
});

test('重複判定は内容キーと件数を維持する', () => {
  const trades = parseTradeCsv(RAKUTEN_FUND_CSV).trades;
  // 既存1件、候補は同じ明細2件（同内容の別約定があり得る）。
  const incoming = [trades[0], trades[0], trades[1]];
  const { toAdd, duplicateCount } = diffTrades([trades[0]], incoming);
  assert.equal(duplicateCount, 1);
  assert.equal(toAdd.length, 2);
  // 全件取り込み済みなら追加なし。
  const again = diffTrades(incoming, incoming);
  assert.equal(again.toAdd.length, 0);
  assert.equal(again.duplicateCount, 3);
});

test('対応していない形式はエラーにする', () => {
  assert.throws(() => parseTradeCsv('a,b,c\n1,2,3'), /unsupported/);
});

test('SBI形式: 取消行は取り込まず警告にし、コード欠落の株式を投信にしない', () => {
  const csv = [
    '約定日,銘柄,銘柄コード,市場,取引,期限,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益',
    '"2021/01/08","ダミー商事","8880","東証",株式現物買取消,"--"," 特定 ","--",100,1000,--,--,"2021/01/12",100000',
    '"2021/01/09","ダミー商事",,"東証",株式現物買,"--"," 特定 ","--",100,1000,--,--,"2021/01/13",100000',
  ].join('\r\n');
  const result = parseTradeCsv(csv);
  assert.equal(result.trades.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.trades[0].assetType, 'stock');
});

test('壊れた引用符はエラーにする', () => {
  const csv = [
    '約定日,受渡日,銘柄コード,銘柄名,市場名称,口座区分,取引区分,売買区分,信用区分,弁済期限,数量［株］,単価［円］,手数料［円］,税金等［円］,諸費用［円］,税区分,受渡金額［円］',
    '"2021/2/3","2021/2/5","8880","ダミー商事","東証","特定","現物","買付","-","-","10"0,"1,000.0","0","0","0","-","100,000"',
  ].join('\r\n');
  assert.throws(() => parseTradeCsv(csv), /malformed quoted/);
});

test('楽天投信形式: 外貨建ての行は警告に回す', () => {
  const csv = [
    '約定日,受渡日,ファンド名,分配金,口座,取引,買付方法,数量［口］,単価,経費,為替レート,受付金額[現地通貨],受渡金額/(ポイント利用)[円],決済通貨',
    '"2021/2/3","2021/2/8","ダミー投信Ｂ","再投資型","特定","買付","","10,000","100","0","110","100","11,000","USドル"',
    // 決済通貨が円でも、為替レートと現地通貨の受付金額がある行は
    // 外貨建てとして対象外にし、現地通貨の単価を円として取り込まない。
    '"2021/2/4","2021/2/9","ダミー投信Ｂ","再投資型","特定","買付","","10,000","100","0","150","100","15,000","円"',
    '"2021/2/5","2021/2/10","ダミー投信Ｂ","再投資型","特定","買付","","10,000","100","0","150","-","15,000","円"',
    '"2021/2/6","2021/2/11","ダミー投信Ｂ","再投資型","特定","買付","","10,000","100","0","-","100","15,000","円"',
  ].join('\r\n');
  const result = parseTradeCsv(csv);
  assert.equal(result.trades.length, 0);
  assert.equal(result.warnings.length, 4);
  assert.match(result.warnings[0].reason, /unsupported currency: USドル/);
  // 決済通貨が円の行は、為替レート／現地通貨の値で除外したことが
  // 分かる理由にする（「unsupported currency: 円」にしない）。
  for (const warning of result.warnings.slice(1)) {
    assert.match(warning.reason, /foreign-currency fund/);
    assert.doesNotMatch(warning.reason, /unsupported currency: 円/);
  }
});

test('楽天投信形式: 為替レートと現地通貨の受付金額が0の円建て行は取り込む', () => {
  const csv = [
    '約定日,受渡日,ファンド名,分配金,口座,取引,買付方法,数量［口］,単価,経費,為替レート,受付金額[現地通貨],受渡金額/(ポイント利用)[円],決済通貨',
    '"2021/2/3","2021/2/8","ダミー投信Ｂ","再投資型","特定","買付","","10,000","10,000","0","0","0","10,000","円"',
  ].join('\r\n');
  const result = parseTradeCsv(csv);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].unitPrice, 10000);
});

test('SBI形式: 債券などの買付を投信にしない', () => {
  const csv = [
    '約定日,銘柄,銘柄コード,市場,取引,期限,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益',
    '"2021/01/08","ダミー債券",,"--",国内債券買付,"--"," 特定 ","--",100,1000,--,--,"2021/01/12",100000',
  ].join('\r\n');
  const result = parseTradeCsv(csv);
  assert.equal(result.trades.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0].reason, /unsupported transaction/);
});
