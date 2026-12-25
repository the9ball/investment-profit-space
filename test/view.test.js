import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dividendPaymentCategory,
  filterDividendPayments,
  filterRowsByType,
  mergeEstimatedAnnualRecords,
  priceChangeRate,
  selectDividendPayments,
  sortProfitRows,
} from '../src/view.js';

const rows = [
  { name: 'ダミー株A', type: 'stock', dividends: 100, priceGain: 500, total: 600, yieldOnCost: 0.02 },
  { name: 'ダミー投信B', type: 'fund', dividends: 300, priceGain: -100, total: 200, yieldOnCost: 0.03 },
  { name: 'ダミー株C', type: 'stock', dividends: null, priceGain: null, total: null, yieldOnCost: null },
  { name: '合計', type: null, dividends: 400, priceGain: 400, total: 800, yieldOnCost: 0.025, isTotal: true },
];

test('種別フィルタは株式・投信だけに絞る', () => {
  assert.equal(filterRowsByType(rows, 'all').length, 4);
  assert.deepEqual(filterRowsByType(rows, 'stock').map((r) => r.name), ['ダミー株A', 'ダミー株C']);
  assert.deepEqual(filterRowsByType(rows, 'fund').map((r) => r.name), ['ダミー投信B']);
  assert.throws(() => filterRowsByType(rows, 'etf'), TypeError);
});

test('ソートはN/A行と合計行を末尾に固定する', () => {
  const desc = sortProfitRows(rows, 'dividends', 'desc').map((r) => r.name);
  assert.deepEqual(desc, ['ダミー投信B', 'ダミー株A', 'ダミー株C', '合計']);
  const asc = sortProfitRows(rows, 'total', 'asc').map((r) => r.name);
  assert.deepEqual(asc, ['ダミー投信B', 'ダミー株A', 'ダミー株C', '合計']);
  const byName = sortProfitRows(rows, 'name', 'asc').map((r) => r.name);
  assert.equal(byName.at(-1), '合計');
});

test('予測明細は実績のみ表示で除かれる', () => {
  const payments = [
    { name: 'ダミー株A', type: 'stock', paymentDate: '2026-06-30', estimated: true },
    { name: 'ダミー株A', type: 'stock', paymentDate: '2027-06-30', estimated: true, forecast: true },
    { name: 'ダミー投信B', type: 'fund', paymentDate: '2026-03-31' },
  ];
  assert.equal(selectDividendPayments(payments).length, 2);
  assert.equal(selectDividendPayments(payments, { includeForecast: true }).length, 3);
  assert.equal(dividendPaymentCategory(payments[1]), 'forecast');
  assert.equal(dividendPaymentCategory(payments[0]), 'estimated');
  assert.equal(dividendPaymentCategory(payments[2]), 'manual');
});

test('配当明細の絞り込みは種別・区分・年・名前を組み合わせる', () => {
  const payments = [
    { name: 'ダミー株A', type: 'stock', paymentDate: '2026-06-30', estimated: true },
    { name: 'ダミー株A', type: 'stock', paymentDate: '2027-06-30', forecast: true },
    { name: 'ダミー投信B', type: 'fund', paymentDate: '2026-03-31' },
  ];
  assert.equal(filterDividendPayments(payments, { type: 'stock' }).length, 2);
  assert.equal(filterDividendPayments(payments, { category: 'forecast' }).length, 1);
  assert.equal(filterDividendPayments(payments, { year: 2026 }).length, 2);
  assert.equal(filterDividendPayments(payments, { query: '投信' }).length, 1);
  assert.equal(filterDividendPayments(payments, { type: 'stock', year: 2026 }).length, 1);
  assert.equal(filterDividendPayments(payments).length, 3);
});

test('推定年次データは手入力を上書きせず推定だけ更新する', () => {
  const existing = [
    { holdingId: 'a', year: 2025, endValue: 1000 },
    { holdingId: 'a', year: 2026, endValue: 1100, estimated: true, source: '推定' },
  ];
  const incoming = [
    { holdingId: 'a', year: 2025, endValue: 9999, source: '推定' },
    { holdingId: 'a', year: 2026, endValue: 1200, source: '推定' },
    { holdingId: 'b', year: 2026, endValue: 500, source: '推定' },
  ];
  const result = mergeEstimatedAnnualRecords(existing, incoming);
  assert.deepEqual([result.added, result.updated, result.skipped], [1, 1, 1]);
  assert.equal(result.records.find((r) => r.year === 2025).endValue, 1000);
  assert.equal(result.records.find((r) => r.holdingId === 'a' && r.year === 2026).endValue, 1200);
  assert.equal(existing[1].endValue, 1100);
});

test('騰落率は平均取得価格比で、不明ならnull', () => {
  assert.ok(Math.abs(priceChangeRate(1000, 1200) - 0.2) < 1e-12);
  assert.ok(Math.abs(priceChangeRate(1000, 900) + 0.1) < 1e-12);
  assert.equal(priceChangeRate(null, 900), null);
  assert.equal(priceChangeRate(0, 900), null);
});

test('推定年次データの更新は既存idを保持し、検証は異常系を弾く', () => {
  const result = mergeEstimatedAnnualRecords(
    [{ id: 1, holdingId: 'a', year: 2026, endValue: 100, estimated: true, note: 'keep' }],
    [{ id: 999, holdingId: 'a', year: 2026, endValue: 200 }],
  );
  assert.equal(result.records[0].id, 1);
  assert.equal(result.records[0].note, 'keep');
  assert.throws(() => selectDividendPayments([], { includeForecast: 'false' }), TypeError);
  assert.throws(() => filterDividendPayments([], { query: null }), TypeError);
  assert.throws(() => filterDividendPayments([], null), TypeError);
  assert.equal(
    filterDividendPayments([{ name: 'x', paymentDate: 'bad' }], { year: 2026 }).length,
    0,
  );
});

test('銘柄名ソートでもN/A行と合計行は末尾に固定される', () => {
  const asc = sortProfitRows(rows, 'name', 'asc').map((r) => r.name);
  assert.deepEqual(asc, ['ダミー株A', 'ダミー投信B', 'ダミー株C', '合計']);
  const desc = sortProfitRows(rows, 'name', 'desc').map((r) => r.name);
  assert.deepEqual(desc, ['ダミー投信B', 'ダミー株A', 'ダミー株C', '合計']);
});

test('推定明細のassetTypeでも種別絞り込みできる', () => {
  const estimated = [
    { name: 'ダミー株A', assetType: 'stock', paymentDate: '2026-06-30', estimated: true },
    { name: 'ダミー投信B', assetType: 'fund', paymentDate: '2026-03-31', estimated: true },
  ];
  assert.equal(filterDividendPayments(estimated, { type: 'stock' }).length, 1);
  assert.equal(filterDividendPayments(estimated, { type: 'fund' }).length, 1);
});

test('holdingIdやyearが欠けた年次レコードは例外で止まる', () => {
  assert.throws(
    () => mergeEstimatedAnnualRecords([], [{ holding_id: 'a', year: 2026 }]),
    TypeError,
  );
  assert.throws(
    () => mergeEstimatedAnnualRecords([{ year: 2026 }], []),
    TypeError,
  );
  assert.throws(
    () => mergeEstimatedAnnualRecords([], [{ holdingId: 'a' }]),
    TypeError,
  );
  assert.throws(
    () =>
      mergeEstimatedAnnualRecords(
        [
          { holdingId: 'a', year: 2026 },
          { holdingId: 'a', year: 2026 },
        ],
        [],
      ),
    TypeError,
  );
});

test('新規追加でもincomingのidは持ち込まない', () => {
  const result = mergeEstimatedAnnualRecords(
    [{ id: 1, holdingId: 'a', year: 2026, estimated: true }],
    [{ id: 1, holdingId: 'b', year: 2026, endValue: 500 }],
  );
  assert.equal(result.added, 1);
  assert.equal(result.records[1].id, undefined);
});

test('フラグが1（0/1）でも予測・推定として扱う', () => {
  const payments = [
    { name: 'ダミー株A', paymentDate: '2027-06-30', forecast: 1, estimated: 1 },
    { name: 'ダミー株B', paymentDate: '2026-06-30', estimated: 1 },
  ];
  assert.equal(dividendPaymentCategory(payments[0]), 'forecast');
  assert.equal(dividendPaymentCategory(payments[1]), 'estimated');
  assert.equal(selectDividendPayments(payments).length, 1);
  const merged = mergeEstimatedAnnualRecords(
    [{ holdingId: 'a', year: 2026, endValue: 100, estimated: 1 }],
    [{ holdingId: 'a', year: 2026, endValue: 200 }],
  );
  assert.equal(merged.updated, 1);
  assert.equal(merged.records[0].endValue, 200);
});
