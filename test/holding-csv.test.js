import assert from 'node:assert/strict';
import test from 'node:test';

import {
  combineHoldingSnapshots,
  parseHoldingCsv,
  parseRealizedPlCsv,
  summarizeRealizedPl,
} from '../src/holding-csv.js';
import { estimateDividendPayments } from '../src/dividend-estimate.js';

// ダミーサンプルと同形式で、値を変えて再作成したフィクスチャ。
// SBI形式はShift_JISバイト列のためbase64で保持する。
const SBI_HOLDINGS_BASE64 =
  'DQqV25dMj9iMlIjql5cNCg0KipSOroFpk8GS6JdhguiBao2HjHYNCg0KlV2Jv4p6jYeMdiyVXYm/kbmJdo2HjHYNCjMwMDAwMCwwDQoNCoqUjq6BaZPBkuiXYYLogWoNCg0KlsGVv4NSgVuDaCyWwZW/lryPzCyV25dMipSQlCyUhItwko2VtpKGLI7mk76SUIm/LIy7jd2SbCyO5pO+i+CKeiyVXYm/inoslV2Jv5G5iXYNCiI4ODgwIiwig1+DfoFbj6SOliIsMTAwLCwxMDAwLDEyMDAwLDEwMDAwMCwxMjAwMDAsKzIwMDAwIA0KDQqTio6RkE2R9YFpi+CKei+TwZLol2GC6IFqDQoNCoN0g0CDk4NolrwslduXTIz7kJQslISLcJKNlbaShiyO5pO+klCJvyyK7o+Aib+KeiyO5pO+i+CKeiyVXYm/inoslV2Jv5G5iXYslaqUeovgjvOO5pX7lkANCiKDX4N+gVuTipBNgmEiLDIwMDAwjPssLDEwMDAwLDExMDAwLDIwMDAwLDIyMDAwLCsyMDAwLI3Ek4qOkQ0K';

const RAKUTEN_STOCK_HOLDINGS = [
  '■現在の評価額合計［円］,,"460,000"',
  '■特定口座',
  '',
  '銘柄コード,銘柄名,保有数量［株］,執行中［株］,(内訳　通常数量[株]),(内訳　積立数量[株]),平均取得価額［円］,取得総額［円］,現在値［円］,現在値（前日比）［円］,時価評価額［円］,評価損益［円］',
  '"8880","ダミー商事","100","0","100","0","1,000.00","100,000","1,200.0","0.0","120,000","20,000"',
  ',,,,,,特定口座合計,"100,000",,,"120,000","20,000"',
  '',
  '■NISA成長投資枠',
  '',
  '銘柄コード,銘柄名,保有数量［株］,執行中［株］,(内訳　保護預り数量[株]),(内訳　通常数量[株]),(内訳　積立数量[株]),(内訳　共有口座数量[株]),平均取得価額［円］,保護預り平均取得価額［円］,共有口座平均取得価額［円］,取得総額［円］,現在値［円］,現在値（前日比）［円］,時価評価額［円］,評価損益［円］,保護預り評価損益［円］,共有口座評価損益［円］',
  '"8880","ダミー商事","100","0","-","100","0","-","1,400.00","-","-","140,000","1,200.0","0.0","120,000","-20,000","-","-"',
  ',,,,,,,,,,NISA成長投資枠口座合計,"140,000",,,"120,000","-20,000"',
].join('\r\n');

const RAKUTEN_FUND_HOLDINGS = [
  '投資信託種別,口座区分,ファンド,分配金コース,保有数量[口],(内訳　通常数量[口]),(内訳　積立数量[口]),平均取得価額[円],取得総額[円],基準価額[円],基準価額(前日比)[円],基準価額(前月比)[円],時価評価額[円],評価損益[円],評価損益[％],トータルリターン[円],通貨単位,未収分配金,参考為替レート,時価評価額[外貨],合計額[円]',
  '"投資信託","特定","ダミー投信Ｂ","再投資型","20,000","20,000","0","10,000.00","20,000","11,000","50","200","22,000","2,000","10.00","2,000","-","-","-","-","-"',
  '"投資信託","NISAつみたて投資枠","ダミー投信Ｂ","再投資型","10,000","0","10,000","13,000.00","13,000","11,000","50","200","11,000","-2,000","-15.38","-2,000","-","-","-","-","-"',
].join('\r\n');

const RAKUTEN_STOCK_REALIZED = [
  '約定日,受渡日,銘柄コード,銘柄名,口座,信用区分,取引,数量[株],売却/決済単価[円],売却/決済額[円],平均取得価額[円],実現損益[円]',
  '"2024/02/05","2024/02/07","8880","ダミー商事","特定","-","売付","100","1,200.0","120,000","1,000.00","20,000"',
  '"2024/03/04","2024/03/06","8880","ダミー商事","NISA成長投資枠","-","売付","50","900.0","45,000","1,000.00","-5,000"',
].join('\r\n');

const RAKUTEN_FUND_REALIZED = [
  '約定日,受渡日,ファンド名,分配金,口座,取引,数量[口],為替レート［円］,解約単価［円］,解約額［円］,平均取得価額［円］,実現損益［円］',
  '"2024/2/5","2024/2/9","ダミー投信Ｂ","再投資型","特定","解約","20,000","-","12,000","24,000","10,000.00","4,000"',
].join('\r\n');

test('SBI保有形式: セクションを読み、開始スナップショットにする', () => {
  const bytes = Uint8Array.from(
    atob(SBI_HOLDINGS_BASE64),
    (ch) => ch.charCodeAt(0),
  );
  const result = parseHoldingCsv(bytes, { asOfDate: '2020-12-31' });
  assert.equal(result.format, 'sbi-holdings');
  assert.equal(result.encoding, 'shift_jis');
  assert.equal(result.snapshot.positions.length, 2);
  const fund = result.snapshot.positions.find((p) => p.assetType === 'fund');
  assert.equal(fund.quantity, 20000);
  assert.equal(fund.averagePrice, 10000);
  assert.equal(fund.currentPrice, 11000);
});

test('楽天国内株保有形式: 口座セクションをまたいで同じ銘柄を合算する', () => {
  const result = parseHoldingCsv(RAKUTEN_STOCK_HOLDINGS, {
    asOfDate: '2020-12-31',
  });
  assert.equal(result.format, 'rakuten-stock-holdings');
  assert.equal(result.snapshot.positions.length, 1);
  const [position] = result.snapshot.positions;
  assert.equal(position.quantity, 200);
  // 100株×1,000円と100株×1,400円の加重平均。
  assert.equal(position.averagePrice, 1200);
  assert.equal(JSON.stringify(result).includes('NISA'), false);
});

test('楽天投信保有形式: 口座区分違いを合算する', () => {
  const result = parseHoldingCsv(RAKUTEN_FUND_HOLDINGS, {
    asOfDate: '2020-12-31',
  });
  assert.equal(result.format, 'rakuten-fund-holdings');
  const [position] = result.snapshot.positions;
  assert.equal(position.quantity, 30000);
  assert.equal(position.averagePrice, 11000);
});

test('保有スナップショットを配当推定の起点に使える', () => {
  const { snapshot } = parseHoldingCsv(RAKUTEN_STOCK_HOLDINGS, {
    asOfDate: '2020-12-31',
  });
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        recordDate: '2021-03-31',
        paymentDate: '2021-06-25',
        amountPerUnit: 30,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(payments[0].eligibleQuantity, 200);
  assert.equal(payments[0].amount, 6000);
});

test('複数スナップショットの合算は基準日が同じ場合だけ', () => {
  const a = parseHoldingCsv(RAKUTEN_STOCK_HOLDINGS, {
    asOfDate: '2020-12-31',
  }).snapshot;
  const b = parseHoldingCsv(RAKUTEN_FUND_HOLDINGS, {
    asOfDate: '2020-12-31',
  }).snapshot;
  const combined = combineHoldingSnapshots([a, b]);
  assert.equal(combined.positions.length, 2);
  assert.throws(
    () => combineHoldingSnapshots([a, { ...b, asOfDate: '2021-01-31' }]),
    /same asOfDate/,
  );
});

test('実現損益CSVを読み、年ごとに集計できる', () => {
  const stock = parseRealizedPlCsv(RAKUTEN_STOCK_REALIZED);
  assert.equal(stock.format, 'rakuten-stock-realized-pl');
  assert.equal(stock.records.length, 2);
  assert.equal(JSON.stringify(stock).includes('NISA'), false);
  assert.deepEqual(summarizeRealizedPl(stock.records, 2024), {
    realizedPl: 15000,
    recordCount: 2,
    unknownCount: 0,
  });
  const fund = parseRealizedPlCsv(RAKUTEN_FUND_REALIZED);
  assert.equal(fund.format, 'rakuten-fund-realized-pl');
  assert.equal(fund.records[0].realizedPl, 4000);
  assert.equal(fund.records[0].averageAcquisitionPrice, 10000);
});

test('SBI保有形式: 数量が読めない行は警告にし、後続の銘柄を残す', () => {
  const csv = [
    '株式（特定預り）',
    '',
    '銘柄コード,銘柄名称,保有株数,売却注文中,取得単価,現在値,取得金額,評価額,評価損益',
    '"8880","ダミー商事",100,,1000,1200,100000,120000,+20000',
    '"7770","ダミー電機",--,,1000,1200,0,0,0',
    '"6660","ダミー製作所",50,,2000,2100,100000,105000,+5000',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.equal(result.format, 'sbi-holdings');
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.code),
    ['8880', '6660'],
  );
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].line, 5);
});

test('楽天保有形式: 数量が読めない行と負の数量は警告に回す', () => {
  const stockCsv = [
    '銘柄コード,銘柄名,保有数量［株］,平均取得価額［円］,現在値［円］',
    '"8880","ダミー商事","100","1,000.00","1,200.0"',
    '"8880","ダミー商事","-50","1,000.00","1,200.0"',
    '"7770","ダミー電機","-","1,000.00","1,200.0"',
  ].join('\r\n');
  const stock = parseHoldingCsv(stockCsv, { asOfDate: '2020-12-31' });
  // 負の数量が合算で隠れず、100株のままになる。
  assert.equal(stock.snapshot.positions.length, 1);
  assert.equal(stock.snapshot.positions[0].quantity, 100);
  assert.equal(stock.warnings.length, 2);
  assert.match(stock.warnings[0].reason, /negative/);
  const fundCsv = [
    '投資信託種別,口座区分,ファンド,分配金コース,保有数量[口],平均取得価額[円],基準価額[円]',
    '"投資信託","特定","ダミー投信Ｂ","再投資型","-","10,000.00","11,000"',
    '"投資信託","特定","ダミー投信Ｃ","再投資型","10,000","10,000.00","11,000"',
  ].join('\r\n');
  const fund = parseHoldingCsv(fundCsv, { asOfDate: '2020-12-31' });
  assert.equal(fund.snapshot.positions.length, 1);
  assert.equal(fund.warnings.length, 1);
});

test('実現損益CSV: 売却・解約以外の行は警告に回す', () => {
  const csv = [
    '約定日,受渡日,銘柄コード,銘柄名,口座,信用区分,取引,数量[株],売却/決済単価[円],売却/決済額[円],平均取得価額[円],実現損益[円]',
    '"2024/02/05","2024/02/07","8880","ダミー商事","特定","-","売付","100","1,200.0","120,000","1,000.00","20,000"',
    '"2024/02/06","2024/02/08","8880","ダミー商事","特定","-","取消","100","1,200.0","120,000","1,000.00","20,000"',
  ].join('\r\n');
  const result = parseRealizedPlCsv(csv);
  assert.equal(result.records.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(summarizeRealizedPl(result.records, 2024), {
    realizedPl: 20000,
    recordCount: 1,
    unknownCount: 0,
  });
});

test('実現損益CSV: 数量が読めない行と負の行は警告に回す', () => {
  const stockHeader =
    '約定日,受渡日,銘柄コード,銘柄名,口座,信用区分,取引,数量[株],売却/決済単価[円],売却/決済額[円],平均取得価額[円],実現損益[円]';
  for (const quantity of ['-100', '-', '', 'abc', '0', '0.0']) {
    const csv = [
      stockHeader,
      `"2024/02/05","2024/02/07","8880","ダミー商事","特定","-","売付","${quantity}","1,200.0","120,000","1,000.00","20,000"`,
      '"2024/03/04","2024/03/06","8880","ダミー商事","特定","-","売付","50","900.0","45,000","1,000.00","10,000"',
    ].join('\r\n');
    const result = parseRealizedPlCsv(csv);
    assert.equal(result.records.length, 1, `quantity=${quantity}`);
    assert.equal(result.warnings.length, 1, `quantity=${quantity}`);
    assert.equal(result.warnings[0].line, 2);
    assert.deepEqual(summarizeRealizedPl(result.records, 2024), {
      realizedPl: 10000,
      recordCount: 1,
      unknownCount: 0,
    });
  }
  const fundCsv = [
    '約定日,受渡日,ファンド名,分配金,口座,取引,数量[口],為替レート［円］,解約単価［円］,解約額［円］,平均取得価額［円］,実現損益［円］',
    '"2024/2/5","2024/2/9","ダミー投信Ｂ","再投資型","特定","解約","-20,000","-","12,000","24,000","10,000.00","4,000"',
    '"2024/3/5","2024/3/11","ダミー投信Ｂ","再投資型","特定","解約","10,000","-","12,000","12,000","10,000.00","2,000"',
  ].join('\r\n');
  const fund = parseRealizedPlCsv(fundCsv);
  assert.equal(fund.records.length, 1);
  assert.equal(fund.warnings.length, 1);
  assert.match(fund.warnings[0].reason, /negative quantity/);
});

test('保有CSVでも壊れた引用符はエラーにする', () => {
  const csv = [
    '銘柄コード,銘柄名,保有数量［株］,平均取得価額［円］,現在値［円］',
    '"8880","ダミー商事","10"0,"1,000.00","1,200.0"',
  ].join('\r\n');
  assert.throws(
    () => parseHoldingCsv(csv, { asOfDate: '2020-12-31' }),
    /malformed quoted/,
  );
});

test('数量が数値でない行と負の価格は警告に回す', () => {
  const csv = [
    '銘柄コード,銘柄名,保有数量［株］,平均取得価額［円］,現在値［円］',
    '"8880","ダミー商事","abc","1,000.00","1,200.0"',
    '"7770","ダミー電機","100","-1,000.00","1,200.0"',
    '"6660","ダミー製作所","50","2,000.00","2,100.0"',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.code),
    ['6660'],
  );
  assert.equal(result.warnings.length, 2);
});

test('楽天投信保有形式: 外貨建ての行は警告に回し、円建て行を残す', () => {
  const header =
    '投資信託種別,口座区分,ファンド,分配金コース,保有数量[口],(内訳　通常数量[口]),(内訳　積立数量[口]),平均取得価額[円],取得総額[円],基準価額[円],基準価額(前日比)[円],基準価額(前月比)[円],時価評価額[円],評価損益[円],評価損益[％],トータルリターン[円],通貨単位,未収分配金,参考為替レート,時価評価額[外貨],合計額[円]';
  const row = (name, currency, rate, foreignValue) =>
    `"投資信託","特定","${name}","再投資型","10,000","10,000","0","10,000.00","10,000","11,000","50","200","11,000","1,000","10.00","1,000","${currency}","-","${rate}","${foreignValue}","-"`;
  const csv = [
    header,
    row('ダミー投信Ｂ', '-', '-', '-'),
    row('ダミー外貨投信Ａ', 'USドル', '-', '-'),
    row('ダミー外貨投信Ｂ', '-', '150', '-'),
    row('ダミー外貨投信Ｃ', '円', '-', '100'),
    row('ダミー投信Ｃ', '円', '0', '0'),
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.name),
    ['ダミー投信Ｂ', 'ダミー投信Ｃ'],
  );
  assert.deepEqual(
    result.warnings.map((w) => w.line),
    [3, 4, 5],
  );
  assert.match(result.warnings[0].reason, /unsupported currency: USドル/);
  assert.match(result.warnings[1].reason, /foreign-currency/);
  assert.match(result.warnings[2].reason, /foreign-currency/);
});

test('数量0で取得価額が不明な行は同じ銘柄の取得価額を不明にしない', () => {
  const header =
    '投資信託種別,口座区分,ファンド,分配金コース,保有数量[口],平均取得価額[円],基準価額[円]';
  const zeroRow =
    '"投資信託","特定","ダミー投信Ｂ","再投資型","0","-","9,000"';
  const heldRow =
    '"投資信託","NISAつみたて投資枠","ダミー投信Ｂ","再投資型","10,000","10,000.00","9,000"';
  for (const rows of [[zeroRow, heldRow], [heldRow, zeroRow]]) {
    const result = parseHoldingCsv([header, ...rows].join('\r\n'), {
      asOfDate: '2020-12-31',
    });
    assert.equal(result.snapshot.positions.length, 1);
    assert.equal(result.snapshot.positions[0].quantity, 10000);
    assert.equal(result.snapshot.positions[0].averagePrice, 10000);
  }
});

test('SBI保有形式: 合計・見出し行は警告にせず、本物の明細警告は残す', () => {
  const csv = [
    '株式（特定預り）',
    '',
    '銘柄コード,銘柄名称,保有株数,売却注文中,取得単価,現在値,取得金額,評価額,評価損益',
    '"8880","ダミー商事",100,,1000,1200,100000,120000,+20000',
    '"7770","ダミー合計商事",--,,1000,1200,0,0,0',
    '投資信託（金額/特定預り）合計',
    '評価額合計,評価損益合計',
    '123456,7890',
    '投資信託（金額/特定預り）',
    '',
    'ファンド名,保有口数,売却注文中,取得単価,基準価額,取得金額,評価額,評価損益,分配金受取方法',
    '"ダミー投信Ｂ",20000口,,10000,11000,20000,22000,+2000,再投資',
    '"ダミー合計ファンド",--,,10000,11000,0,0,0,再投資',
    '"ダミー投信Ｃ",10000口,,10000,11000,10000,11000,+1000,再投資',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.name),
    ['ダミー商事', 'ダミー投信Ｂ', 'ダミー投信Ｃ'],
  );
  // 銘柄名に「合計」を含む本物の明細行だけが警告になる。
  assert.deepEqual(result.warnings.map((w) => w.line), [5, 13]);
});

test('SBI保有形式: 見出し・合計の後にヘッダー再掲なしで明細が続いても消えない', () => {
  const csv = [
    '株式（特定預り）',
    '',
    '銘柄コード,銘柄名称,保有株数,売却注文中,取得単価,現在値,取得金額,評価額,評価損益',
    '"8880","ダミー商事",100,,1000,1200,100000,120000,+20000',
    '株式（NISA預り）',
    '"7770","ダミー電機",50,,2000,2100,100000,105000,+5000',
    '株式（NISA預り）合計',
    '評価額合計,評価損益合計',
    '225000,25000',
    '"6660","ダミー製作所",10,,3000,3100,30000,31000,+1000',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.code),
    ['8880', '7770', '6660'],
  );
  assert.equal(result.warnings.length, 0);
});

test('SBI保有形式: 投信セクション後の評価額合計金額行を明細にしない', () => {
  const csv = [
    '投資信託（金額/特定預り）',
    '',
    'ファンド名,保有口数,売却注文中,取得単価,基準価額,取得金額,評価額,評価損益,分配金受取方法',
    '"ダミー投信Ｂ",20000口,,10000,11000,20000,22000,+2000,再投資',
    '投資信託（金額/NISA預り）合計',
    '評価額合計,評価損益合計',
    '33000,3000',
    '投資信託（金額/NISA預り）',
    '"ダミー投信Ｃ",10000口,,10000,11000,10000,11000,+1000,再投資',
    ',,区切り表示',
    '"ダミー投信Ｄ",5000口,,10000,11000,5000,5500,+500,再投資',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.deepEqual(
    result.snapshot.positions.map((p) => p.name),
    ['ダミー投信Ｂ', 'ダミー投信Ｃ', 'ダミー投信Ｄ'],
  );
  assert.equal(result.warnings.length, 0);
});

test('SBI保有形式: 評価額合計の金額行の変形も明細にしない', () => {
  const header =
    'ファンド名,保有口数,売却注文中,取得単価,基準価額,取得金額,評価額,評価損益,分配金受取方法';
  const detail =
    '"ダミー投信Ｂ",20000口,,10000,11000,20000,22000,+2000,再投資';
  for (const amountRow of [
    '33000,3000,10.0%',
    '33000',
    '33000,-',
    '33000,3000,,10000,11000',
  ]) {
    const csv = [
      '投資信託（金額/特定預り）',
      '',
      header,
      detail,
      '評価額合計,評価損益合計',
      amountRow,
      '"ダミー投信Ｃ",10000口,,10000,11000,10000,11000,+1000,再投資',
    ].join('\r\n');
    const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
    assert.deepEqual(
      result.snapshot.positions.map((p) => p.name),
      ['ダミー投信Ｂ', 'ダミー投信Ｃ'],
      amountRow,
    );
    assert.equal(result.warnings.length, 0, amountRow);
  }
  // 価格列に値があるのに銘柄・数量が読めない行は警告に回す。
  const csv = [
    '投資信託（金額/特定預り）',
    '',
    header,
    detail,
    ',,--,10000,11000,0,0,0,',
  ].join('\r\n');
  const result = parseHoldingCsv(csv, { asOfDate: '2020-12-31' });
  assert.equal(result.snapshot.positions.length, 1);
  assert.equal(result.warnings.length, 1);
});
