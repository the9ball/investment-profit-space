// ダミーデータによる検算テスト。実データは含まない。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateRows,
  computeAnnual,
  computeCumulative,
} from '../src/profit.js';

test('積立投信: 追加購入分は利益に含まれない', () => {
  const result = computeAnnual({
    beginValue: 200_000,
    endValue: 350_000,
    purchases: 120_000,
  });
  assert.equal(result.dividends, 0);
  assert.equal(result.priceGain, 30_000);
  assert.equal(result.total, 30_000);
});

test('配当＋一部売却（税・手数料なし概算）', () => {
  const result = computeAnnual({
    beginValue: 200_000,
    endValue: 150_000,
    sales: 104_000,
    ordinaryDividends: 5_000,
  });
  assert.equal(result.total, 59_000);
  assert.equal(result.dividends, 5_000);
  assert.equal(result.priceGain, 54_000);
});

test('特別分配金・現金受取: 配当列には普通分配金のみ入る', () => {
  const result = computeAnnual({
    beginValue: 110_000,
    endValue: 104_000,
    ordinaryDividends: 12_000,
    specialDividends: 4_000,
  });
  assert.equal(result.total, 10_000);
  assert.equal(result.dividends, 12_000);
  assert.equal(result.priceGain, -2_000);
});

test('特別分配金・全額再投資: 現金受取と利益が一致する', () => {
  const result = computeAnnual({
    beginValue: 110_000,
    endValue: 120_000,
    ordinaryDividends: 12_000,
    specialDividends: 4_000,
    reinvestedDividends: 16_000,
  });
  assert.equal(result.total, 10_000);
  assert.equal(result.dividends, 12_000);
  assert.equal(result.priceGain, -2_000);
});

test('取得利回り: 配当 ÷ 取得総額、取得総額が0・不明なら null', () => {
  const withCost = computeAnnual({
    beginValue: 200_000,
    endValue: 200_000,
    ordinaryDividends: 5_000,
    acquisitionCost: 200_000,
  });
  assert.equal(withCost.yieldOnCost, 0.025);

  const zeroCost = computeAnnual({
    beginValue: 0,
    endValue: 0,
    ordinaryDividends: 5_000,
    acquisitionCost: 0,
  });
  assert.equal(zeroCost.yieldOnCost, null);

  const unknownCost = computeAnnual({
    beginValue: 200_000,
    endValue: 200_000,
    ordinaryDividends: 5_000,
  });
  assert.equal(unknownCost.yieldOnCost, null);
});

test('累計: 評価損益＋累計配当、取得利回りは返さない', () => {
  const result = computeCumulative({
    currentValue: 150_000,
    acquisitionCost: 120_000,
    cumulativeOrdinaryDividends: 15_000,
  });
  assert.equal(result.dividends, 15_000);
  assert.equal(result.priceGain, 30_000);
  assert.equal(result.total, 45_000);
  assert.equal('yieldOnCost' in result, false);
});

test('aggregateRows: held=false を除外し、null 行で部分集計になる', () => {
  const result = aggregateRows([
    {
      held: true,
      dividends: 5_000,
      priceGain: 30_000,
      total: 35_000,
      acquisitionCost: 200_000,
    },
    {
      held: true,
      dividends: 0,
      priceGain: 30_000,
      total: 30_000,
      acquisitionCost: 300_000,
    },
    // 保有していない期間: 行自体を除外する（0円として数えない）
    {
      held: false,
      dividends: 99_000,
      priceGain: 99_000,
      total: 198_000,
      acquisitionCost: 100_000,
    },
    // 評価不明: N/A として合計から外す
    {
      held: true,
      dividends: null,
      priceGain: null,
      total: null,
      acquisitionCost: null,
    },
  ]);

  assert.equal(result.dividends, 5_000);
  assert.equal(result.priceGain, 60_000);
  assert.equal(result.total, 65_000);
  assert.equal(result.partial, true);
  assert.equal(result.includedCount, 2);
  assert.equal(result.excludedCount, 1);
  // 合計利回り = 合計配当 5,000 ÷ 合計取得総額 500,000
  assert.equal(result.yieldOnCost, 0.01);
  assert.equal(result.yieldPartial, false);
  assert.equal(result.yieldIncludedCount, 2);
});

test('aggregateRows: 取得総額が分かる行だけで利回りを出し、部分集計を示す', () => {
  const result = aggregateRows([
    {
      held: true,
      dividends: 5_000,
      priceGain: 0,
      total: 5_000,
      acquisitionCost: 200_000,
    },
    {
      held: true,
      dividends: 3_000,
      priceGain: 0,
      total: 3_000,
      acquisitionCost: null,
    },
  ]);

  assert.equal(result.total, 8_000);
  assert.equal(result.partial, false);
  assert.equal(result.yieldOnCost, 0.025);
  assert.equal(result.yieldPartial, true);
  assert.equal(result.yieldIncludedCount, 1);
});

test('入力検証: 不正な数値や再投資額の超過はエラーになる', () => {
  assert.throws(
    () => computeAnnual({ beginValue: Number.NaN, endValue: 0 }),
    TypeError,
  );
  assert.throws(
    () => computeAnnual({ beginValue: -1, endValue: 0 }),
    RangeError,
  );
  assert.throws(
    () =>
      computeAnnual({
        beginValue: 0,
        endValue: 0,
        ordinaryDividends: 1_000,
        reinvestedDividends: 2_000,
      }),
    RangeError,
  );
  assert.throws(
    () => computeCumulative({ currentValue: '150000', acquisitionCost: 0 }),
    TypeError,
  );
  assert.throws(() => aggregateRows([{ held: 'yes' }]), TypeError);
  assert.throws(() => aggregateRows('not-an-array'), TypeError);
});
