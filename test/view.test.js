import assert from 'node:assert/strict';
import test from 'node:test';

import { filterRowsByType, priceChangeRate, sortProfitRows } from '../src/view.js';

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

test('騰落率は平均取得価格比で、不明ならnull', () => {
  assert.ok(Math.abs(priceChangeRate(1000, 1200) - 0.2) < 1e-12);
  assert.ok(Math.abs(priceChangeRate(1000, 900) + 0.1) < 1e-12);
  assert.equal(priceChangeRate(null, 900), null);
  assert.equal(priceChangeRate(0, 900), null);
});

test('銘柄名ソートでもN/A行と合計行は末尾に固定される', () => {
  const asc = sortProfitRows(rows, 'name', 'asc').map((r) => r.name);
  assert.deepEqual(asc, ['ダミー株A', 'ダミー投信B', 'ダミー株C', '合計']);
  const desc = sortProfitRows(rows, 'name', 'desc').map((r) => r.name);
  assert.deepEqual(desc, ['ダミー投信B', 'ダミー株A', 'ダミー株C', '合計']);
});
