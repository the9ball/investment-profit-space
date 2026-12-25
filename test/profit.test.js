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

test('特別分配金・全額再投資: 再投資後に価格変動がなければ現金受取と利益が一致する', () => {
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
  ], { period: 'annual' });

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
  ], { period: 'annual' });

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
  assert.throws(
    () => aggregateRows([{ held: 'yes' }], { period: 'annual' }),
    TypeError,
  );
  assert.throws(
    () => aggregateRows('not-an-array', { period: 'annual' }),
    TypeError,
  );
  // 期間の明示は必須（年次／累計を取り違えて利回りを出さないため）
  assert.throws(() => aggregateRows([], {}), TypeError);
  assert.throws(() => aggregateRows([], { period: 'monthly' }), TypeError);
});

test('再投資額の浮動小数点誤差程度の超過は補正し、本当の超過は弾く', () => {
  // 按分計算の端数で受取額をわずかに超えた明細は境界へ補正される。
  const summary = summarizeDividendPayments([
    {
      paymentDate: '2021-03-22',
      kind: 'special',
      eligibleQuantity: 1000,
      amountPerUnit: 4,
      amount: 0.4,
      reinvestedAmount: 0.4000000000000057,
    },
  ], { year: 2021, unitBasis: 10000 });
  assert.equal(summary.reinvestedDividends, 0.4);
  assert.equal(summary.cashDividends, 0);
  // 誤差範囲を超える超過は従来どおりエラーにする。
  assert.throws(
    () => summarizeDividendPayments([
      {
        paymentDate: '2021-03-22',
        kind: 'special',
        eligibleQuantity: 1000,
        amountPerUnit: 4,
        amount: 0.4,
        reinvestedAmount: 0.41,
      },
    ], { year: 2021, unitBasis: 10000 }),
    RangeError,
  );
});

test('再投資後に価格が動くと、追加口数の損益分だけ現金受取と差が出る', () => {
  // 現金受取: 期首110,000、期末104,000、普通12,000＋特別4,000 → 合計10,000
  const cash = computeAnnual({
    beginValue: 110_000,
    endValue: 104_000,
    ordinaryDividends: 12_000,
    specialDividends: 4_000,
  });
  // 全額再投資（16,000円分）後に追加口数が10%値上がり（+1,600円）した場合:
  // 期末 = 104,000 + 16,000 + 1,600 = 121,600 → 合計11,600
  const reinvested = computeAnnual({
    beginValue: 110_000,
    endValue: 121_600,
    ordinaryDividends: 12_000,
    specialDividends: 4_000,
    reinvestedDividends: 16_000,
  });
  assert.equal(cash.total, 10_000);
  assert.equal(reinvested.total, 11_600);
  assert.equal(reinvested.total - cash.total, 1_600);
  assert.equal(reinvested.dividends, 12_000);
  assert.equal(reinvested.priceGain, -400);
});

test('aggregateRows 累計: 取得利回り関連フィールドを生成しない', () => {
  const result = aggregateRows(
    [
      {
        held: true,
        dividends: 15_000,
        priceGain: 30_000,
        total: 45_000,
        acquisitionCost: 120_000,
      },
      {
        held: true,
        dividends: 5_000,
        priceGain: -10_000,
        total: -5_000,
        acquisitionCost: 100_000,
      },
    ],
    { period: 'cumulative' },
  );

  assert.equal(result.dividends, 20_000);
  assert.equal(result.priceGain, 20_000);
  assert.equal(result.total, 40_000);
  assert.equal(result.partial, false);
  assert.equal(result.includedCount, 2);
  assert.equal('yieldOnCost' in result, false);
  assert.equal('yieldPartial' in result, false);
  assert.equal('yieldIncludedCount' in result, false);
});

test('aggregateRows: 全件評価不明なら合計も null（N/A）で部分集計を示す', () => {
  const annual = aggregateRows(
    [
      {
        held: true,
        dividends: null,
        priceGain: null,
        total: null,
        acquisitionCost: null,
      },
      {
        held: true,
        dividends: null,
        priceGain: null,
        total: null,
        acquisitionCost: 200_000,
      },
    ],
    { period: 'annual' },
  );
  assert.equal(annual.dividends, null);
  assert.equal(annual.priceGain, null);
  assert.equal(annual.total, null);
  assert.equal(annual.partial, true);
  assert.equal(annual.includedCount, 0);
  assert.equal(annual.excludedCount, 2);
  // 利回りの対象行もないため null（表示は N/A）
  assert.equal(annual.yieldOnCost, null);
  assert.equal(annual.yieldIncludedCount, 0);

  // 保有行が1件もない場合も合計は null で、部分集計ではない
  const noneHeld = aggregateRows(
    [{ held: false, dividends: 1_000, priceGain: 1_000, total: 2_000 }],
    { period: 'cumulative' },
  );
  assert.equal(noneHeld.total, null);
  assert.equal(noneHeld.partial, false);
  assert.equal(noneHeld.includedCount, 0);
  assert.equal(noneHeld.excludedCount, 0);
});

test('computeAnnual の結果をそのまま aggregateRows に渡しても合計利回りが出る', () => {
  const a = computeAnnual({
    beginValue: 200_000,
    endValue: 200_000,
    ordinaryDividends: 5_000,
    acquisitionCost: 200_000,
  });
  const b = computeAnnual({
    beginValue: 300_000,
    endValue: 330_000,
    acquisitionCost: 300_000,
  });
  // 戻り値に acquisitionCost が含まれるため、付け直しなしで集計できる
  assert.equal(a.acquisitionCost, 200_000);
  const result = aggregateRows(
    [
      { held: true, ...a },
      { held: true, ...b },
    ],
    { period: 'annual' },
  );
  assert.equal(result.dividends, 5_000);
  assert.equal(result.total, 35_000);
  // 合計利回り = 合計配当 5,000 ÷ 合計取得総額 500,000
  assert.equal(result.yieldOnCost, 0.01);
  assert.equal(result.yieldPartial, false);
  assert.equal(result.yieldIncludedCount, 2);

  // 取得総額が不明な行は null のまま渡り、部分集計として明示される
  const unknown = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    ordinaryDividends: 3_000,
  });
  assert.equal(unknown.acquisitionCost, null);
  const partial = aggregateRows(
    [
      { held: true, ...a },
      { held: true, ...unknown },
    ],
    { period: 'annual' },
  );
  assert.equal(partial.yieldOnCost, 0.025);
  assert.equal(partial.yieldPartial, true);
  assert.equal(partial.yieldIncludedCount, 1);
});

import {
  computeCumulativeDividends,
  computeHoldingValues,
  resolveAnnualDividends,
  summarizeDividendPayments,
} from '../src/profit.js';

test('配当明細: 買い増しで対象株数が変わると利回り分母が按分される', () => {
  // 中間配当100株・期末配当200株、1株あたり25円、平均取得単価2,000円
  const payments = [
    {
      paymentDate: '2026-06-10',
      eligibleQuantity: 100,
      amountPerUnit: 25,
    },
    {
      paymentDate: '2026-12-10',
      eligibleQuantity: 200,
      amountPerUnit: 25,
    },
  ];
  const summary = summarizeDividendPayments(payments, {
    year: 2026,
    averageAcquisitionPrice: 2_000,
    acquisitionCost: 400_000,
  });
  assert.equal(summary.ordinaryDividends, 7_500);
  assert.equal(summary.paymentCount, 2);
  // 分母は対象取得額の平均: (100×2,000 + 200×2,000) ÷ 2 = 300,000
  assert.equal(summary.yieldDenominator, 300_000);
  assert.equal(summary.yieldApproximate, false);

  const annual = computeAnnual({
    beginValue: 200_000,
    endValue: 420_000,
    purchases: 200_000,
    dividendPayments: payments,
    year: 2026,
    averageAcquisitionPrice: 2_000,
    acquisitionCost: 400_000,
  });
  assert.equal(annual.dividends, 7_500);
  assert.equal(annual.total, 27_500);
  // 利回り = 7,500 ÷ 300,000 = 2.5%（現在の取得総額400,000で割る概算より高い）
  assert.equal(annual.yieldOnCost, 0.025);
  assert.equal(annual.yieldApproximate, false);
  // aggregateRows へそのまま渡せるよう分母が acquisitionCost に入る
  assert.equal(annual.acquisitionCost, 300_000);
});

test('配当明細: 対象株数が不明なら取得総額へフォールバックし概算になる', () => {
  const summary = summarizeDividendPayments(
    [{ paymentDate: '2026-12-10', amount: 5_000 }],
    { year: 2026, averageAcquisitionPrice: 2_000, acquisitionCost: 400_000 },
  );
  assert.equal(summary.ordinaryDividends, 5_000);
  assert.equal(summary.yieldDenominator, 400_000);
  assert.equal(summary.yieldApproximate, true);

  // フォールバック先も不明なら分母は null（利回り N/A）
  const unknown = summarizeDividendPayments(
    [{ paymentDate: '2026-12-10', amount: 5_000 }],
    { year: 2026 },
  );
  assert.equal(unknown.yieldDenominator, null);
  assert.equal(unknown.yieldApproximate, true);
});

test('配当明細: 特別分配金は配当列に入らず、再投資は恒等式で除外される', () => {
  const payments = [
    {
      paymentDate: '2026-03-15',
      kind: 'ordinary',
      eligibleQuantity: 1_000_000,
      amountPerUnit: 100,
      reinvestedAmount: 10_000,
    },
    {
      paymentDate: '2026-03-15',
      kind: 'special',
      eligibleQuantity: 1_000_000,
      amountPerUnit: 40,
      reinvestedAmount: 4_000,
    },
  ];
  const summary = summarizeDividendPayments(payments, {
    year: 2026,
    unitBasis: 10_000,
  });
  assert.equal(summary.ordinaryDividends, 10_000);
  assert.equal(summary.specialDividends, 4_000);
  assert.equal(summary.reinvestedDividends, 14_000);
  assert.equal(summary.cashDividends, 0);

  const annual = computeAnnual({
    beginValue: 110_000,
    endValue: 120_000,
    dividendPayments: payments,
    year: 2026,
    unitBasis: 10_000,
  });
  assert.equal(annual.dividends, 10_000);
  assert.equal(annual.total, 10_000);
  assert.equal(annual.priceGain, 0);
});

test('配当明細: 支払年で絞り込み、明細と合計額の同時指定はエラー', () => {
  const payments = [
    { paymentDate: '2025-12-10', amount: 3_000 },
    { paymentDate: '2026-12-10', amount: 5_000 },
  ];
  const summary = summarizeDividendPayments(payments, { year: 2026 });
  assert.equal(summary.ordinaryDividends, 5_000);
  assert.equal(summary.paymentCount, 1);

  assert.throws(
    () =>
      computeAnnual({
        beginValue: 0,
        endValue: 0,
        ordinaryDividends: 5_000,
        dividendPayments: payments,
        year: 2026,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      summarizeDividendPayments([
        { paymentDate: '2026-02-30', amount: 1_000 },
      ]),
    TypeError,
  );
  assert.throws(
    () =>
      summarizeDividendPayments([
        { paymentDate: '2026-12-10', amount: 1_000, reinvestedAmount: 2_000 },
      ]),
    RangeError,
  );
});

test('二重計上防止: 明細がある年は明細を優先し、ない年は年次入力を使う', () => {
  const payments = [{ paymentDate: '2026-12-10', amount: 3_000 }];
  const withPayments = resolveAnnualDividends({
    dividendPayments: payments,
    year: 2026,
    fallbackOrdinaryDividends: 9_999,
    acquisitionCost: 100_000,
  });
  assert.equal(withPayments.source, 'payments');
  assert.equal(withPayments.ordinaryDividends, 3_000);

  const fallback = resolveAnnualDividends({
    dividendPayments: payments,
    year: 2025,
    fallbackOrdinaryDividends: 9_999,
    acquisitionCost: 100_000,
  });
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.ordinaryDividends, 9_999);
  assert.equal(fallback.yieldApproximate, true);
});

test('累計配当: 明細合計＋明細開始前の初期値、特別分配金は含めない', () => {
  const payments = [
    { paymentDate: '2025-12-10', amount: 3_000 },
    { paymentDate: '2026-06-10', amount: 2_000 },
    { paymentDate: '2026-06-10', kind: 'special', amount: 1_000 },
  ];
  assert.equal(
    computeCumulativeDividends(payments, {
      initialOrdinaryDividends: 5_000,
    }),
    10_000,
  );
  assert.equal(computeCumulativeDividends(payments), 5_000);
});

test('保有数量×価格: 株式と投信（1万口あたり）の取得総額・現在評価額', () => {
  const stock = computeHoldingValues({
    quantity: 100,
    averageAcquisitionPrice: 2_500,
    currentPrice: 3_000,
  });
  assert.equal(stock.acquisitionCost, 250_000);
  assert.equal(stock.currentValue, 300_000);

  const fund = computeHoldingValues({
    quantity: 50_000,
    averageAcquisitionPrice: 12_345,
    currentPrice: 15_000,
    unitBasis: 10_000,
  });
  assert.equal(fund.acquisitionCost, 61_725);
  assert.equal(fund.currentValue, 75_000);

  // 不明な価格は null（0円と区別する）
  const unknown = computeHoldingValues({ quantity: 100 });
  assert.equal(unknown.acquisitionCost, null);
  assert.equal(unknown.currentValue, null);
});

test('配当明細: 普通分配金0円でも分母が分かれば利回り0%で N/A にならない', () => {
  // 明細なし
  const none = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    dividendPayments: [],
    year: 2026,
    acquisitionCost: 100_000,
  });
  assert.equal(none.yieldOnCost, 0);
  assert.equal(none.acquisitionCost, 100_000);
  assert.equal(none.yieldApproximate, false);

  // 特別分配金のみ
  const specialOnly = computeAnnual({
    beginValue: 104_000,
    endValue: 100_000,
    dividendPayments: [
      { paymentDate: '2026-03-15', kind: 'special', amount: 4_000 },
    ],
    year: 2026,
    acquisitionCost: 100_000,
  });
  assert.equal(specialOnly.dividends, 0);
  assert.equal(specialOnly.yieldOnCost, 0);
  assert.equal(specialOnly.acquisitionCost, 100_000);

  // 合計利回りの分母からも外れない
  const total = aggregateRows(
    [{ held: true, ...specialOnly }],
    { period: 'annual' },
  );
  assert.equal(total.yieldOnCost, 0);
  assert.equal(total.yieldIncludedCount, 1);
  // 合計分母は取得総額フォールバックのため概算として伝播する
  assert.equal(total.yieldApproximate, true);
});

test('配当明細: 対象数量0で受取額が正の明細はエラー', () => {
  assert.throws(
    () =>
      summarizeDividendPayments([
        { paymentDate: '2026-06-10', eligibleQuantity: 0, amount: 2_500 },
      ]),
    RangeError,
  );
});

test('aggregateRows: 概算分母は合計利回りへ伝播し、累計では生成しない', () => {
  const annual = aggregateRows(
    [
      {
        held: true,
        dividends: 5_000,
        priceGain: 0,
        total: 5_000,
        acquisitionCost: 400_000,
        yieldApproximate: true,
      },
    ],
    { period: 'annual' },
  );
  assert.equal(annual.yieldApproximate, true);

  const cumulative = aggregateRows(
    [
      {
        held: true,
        dividends: 5_000,
        priceGain: 0,
        total: 5_000,
        acquisitionCost: 400_000,
        yieldApproximate: true,
      },
    ],
    { period: 'cumulative' },
  );
  assert.equal('yieldApproximate' in cumulative, false);
});

test('配当明細: 対象数量0・受取額0円の明細もエラー（分母平均を歪めない）', () => {
  assert.throws(
    () =>
      summarizeDividendPayments(
        [
          { paymentDate: '2026-06-10', eligibleQuantity: 0, amount: 0 },
          {
            paymentDate: '2026-12-10',
            eligibleQuantity: 100,
            amountPerUnit: 25,
          },
        ],
        { year: 2026, averageAcquisitionPrice: 2_000 },
      ),
    RangeError,
  );
});

test('配当明細: 特別分配金の支払いは利回り分母に入れない', () => {
  const summary = summarizeDividendPayments(
    [
      { paymentDate: '2026-06-10', eligibleQuantity: 100, amountPerUnit: 25 },
      {
        paymentDate: '2026-09-10',
        kind: 'special',
        eligibleQuantity: 200,
        amountPerUnit: 20,
      },
    ],
    { year: 2026, averageAcquisitionPrice: 2_000 },
  );
  assert.equal(summary.ordinaryDividends, 2_500);
  assert.equal(summary.specialDividends, 4_000);
  // 分母は普通分配金の支払いだけ: 100株×2,000円 = 200,000円（利回り1.25%）
  assert.equal(summary.yieldDenominator, 200_000);
});

test('合計利回り: 普通0円・分母フォールバック行も概算として伝播する', () => {
  const known = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    dividendPayments: [
      { paymentDate: '2026-12-10', eligibleQuantity: 50, amountPerUnit: 100 },
    ],
    year: 2026,
    averageAcquisitionPrice: 2_000,
  });
  assert.equal(known.acquisitionCost, 100_000);
  assert.equal(known.yieldDenominatorFallback, false);

  const zeroFallback = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    dividendPayments: [],
    year: 2026,
    acquisitionCost: 100_000,
  });
  // 個別利回りは0%で概算マーカー不要だが、分母はフォールバック
  assert.equal(zeroFallback.yieldOnCost, 0);
  assert.equal(zeroFallback.yieldApproximate, false);
  assert.equal(zeroFallback.yieldDenominatorFallback, true);

  const total = aggregateRows(
    [
      { held: true, ...known },
      { held: true, ...zeroFallback },
    ],
    { period: 'annual' },
  );
  // 合計利回り = 5,000 ÷ 200,000 = 2.5% で、分母根拠は概算
  assert.equal(total.yieldOnCost, 0.025);
  assert.equal(total.yieldApproximate, true);
});

test('結合: 明細ありの解決結果を computeAnnual へ渡すと按分分母とフラグが保たれる', () => {
  // 中間配当100株・期末配当200株、1株あたり25円、平均取得単価2,000円。
  // 配当7,500円、按分後の分母300,000円、取得総額400,000円。
  const payments = [
    { paymentDate: '2026-06-10', eligibleQuantity: 100, amountPerUnit: 25 },
    { paymentDate: '2026-12-10', eligibleQuantity: 200, amountPerUnit: 25 },
  ];
  const resolved = resolveAnnualDividends({
    dividendPayments: payments,
    year: 2026,
    averageAcquisitionPrice: 2_000,
    acquisitionCost: 400_000,
  });
  assert.equal(resolved.source, 'payments');
  assert.equal(resolved.yieldDenominator, 300_000);

  // 年次入力に取得総額があっても、按分後の分母が優先される
  // （400,000円で割った1.875%にはならない）
  const annual = computeAnnual({
    beginValue: 200_000,
    endValue: 420_000,
    purchases: 200_000,
    acquisitionCost: 400_000,
    ...resolved,
  });
  assert.equal(annual.dividends, 7_500);
  assert.equal(annual.yieldOnCost, 0.025);
  assert.equal(annual.yieldDenominator, 300_000);
  assert.equal(annual.acquisitionCost, 300_000);
  assert.equal(annual.yieldApproximate, false);
  assert.equal(annual.yieldDenominatorFallback, false);

  // 取得総額を渡さなくても分母が保たれ、null にならない
  const withoutCost = computeAnnual({
    beginValue: 200_000,
    endValue: 420_000,
    purchases: 200_000,
    ...resolved,
  });
  assert.equal(withoutCost.yieldOnCost, 0.025);
  assert.equal(withoutCost.acquisitionCost, 300_000);

  // aggregateRows まで分母と非概算が伝播する
  const total = aggregateRows([{ held: true, ...annual }], {
    period: 'annual',
  });
  assert.equal(total.yieldOnCost, 0.025);
  assert.equal(total.yieldPartial, false);
  assert.equal(total.yieldIncludedCount, 1);
  assert.equal(total.yieldApproximate, false);
});

test('結合: 明細なし・年次入力フォールバックの概算フラグが合計行まで伝播する', () => {
  const resolved = resolveAnnualDividends({
    dividendPayments: [],
    year: 2025,
    fallbackOrdinaryDividends: 5_000,
    acquisitionCost: 100_000,
  });
  assert.equal(resolved.source, 'fallback');

  const annual = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    acquisitionCost: 100_000,
    ...resolved,
  });
  assert.equal(annual.yieldOnCost, 0.05);
  assert.equal(annual.yieldDenominator, 100_000);
  assert.equal(annual.yieldApproximate, true);
  assert.equal(annual.yieldDenominatorFallback, true);

  const total = aggregateRows([{ held: true, ...annual }], {
    period: 'annual',
  });
  assert.equal(total.yieldOnCost, 0.05);
  assert.equal(total.yieldApproximate, true);

  // 解決結果を経由せず年次入力を直接渡しても同じ扱いになる
  const direct = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    ordinaryDividends: 5_000,
    acquisitionCost: 100_000,
  });
  assert.equal(direct.yieldOnCost, 0.05);
  assert.equal(direct.yieldApproximate, true);
  assert.equal(direct.yieldDenominatorFallback, true);
  const directTotal = aggregateRows([{ held: true, ...direct }], {
    period: 'annual',
  });
  assert.equal(directTotal.yieldOnCost, 0.05);
  assert.equal(directTotal.yieldApproximate, true);
});

test('解決済み分母が null でも取得総額があればフォールバックして概算になる', () => {
  const resolved = resolveAnnualDividends({
    dividendPayments: [{ paymentDate: '2026-12-10', amount: 5_000 }],
    year: 2026,
    // 解決時点では取得総額不明のため分母は null
  });
  assert.equal(resolved.yieldDenominator, null);

  const annual = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    acquisitionCost: 100_000,
    ...resolved,
  });
  assert.equal(annual.yieldOnCost, 0.05);
  assert.equal(annual.yieldDenominator, 100_000);
  assert.equal(annual.yieldApproximate, true);
  assert.equal(annual.yieldDenominatorFallback, true);
});

test('解決済み分母・フラグと明細の同時指定や不正な値はエラー', () => {
  assert.throws(
    () =>
      computeAnnual({
        beginValue: 0,
        endValue: 0,
        dividendPayments: [],
        yieldDenominator: 100_000,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      computeAnnual({
        beginValue: 0,
        endValue: 0,
        ordinaryDividends: 5_000,
        yieldDenominator: -1,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      computeAnnual({
        beginValue: 0,
        endValue: 0,
        ordinaryDividends: 5_000,
        acquisitionCost: 100_000,
        yieldApproximate: 'yes',
      }),
    TypeError,
  );
});

test('普通分配金0円でも分母が不明・0以下なら利回りは null（N/A）', () => {
  // 年次入力で取得総額不明
  const direct = computeAnnual({ beginValue: 100_000, endValue: 100_000 });
  assert.equal(direct.dividends, 0);
  assert.equal(direct.yieldOnCost, null);

  // 取得総額0円
  const zeroCost = computeAnnual({
    beginValue: 0,
    endValue: 0,
    acquisitionCost: 0,
  });
  assert.equal(zeroCost.yieldOnCost, null);

  // 明細なし・取得総額不明
  const noPayments = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    dividendPayments: [],
    year: 2026,
  });
  assert.equal(noPayments.yieldOnCost, null);

  // 年次入力フォールバック（配当0円・取得総額不明）の解決結果経由
  const resolved = resolveAnnualDividends({
    dividendPayments: [],
    year: 2025,
    fallbackOrdinaryDividends: 0,
  });
  const fallback = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    ...resolved,
  });
  assert.equal(fallback.yieldOnCost, null);

  // 分母が分かる場合だけ0%になる
  const known = computeAnnual({
    beginValue: 100_000,
    endValue: 100_000,
    acquisitionCost: 100_000,
  });
  assert.equal(known.yieldOnCost, 0);
  assert.equal(known.yieldApproximate, false);
  assert.equal(known.yieldDenominatorFallback, true);
});

test('予測明細だけの年は年次入力の実績を消さず加算する', () => {
  const resolved = resolveAnnualDividends({
    dividendPayments: [
      {
        paymentDate: '2027-06-30',
        amount: 500,
        eligibleQuantity: 100,
        forecast: true,
      },
    ],
    year: 2027,
    fallbackOrdinaryDividends: 10_000,
    acquisitionCost: 200_000,
  });
  assert.equal(resolved.ordinaryDividends, 10_500);
  assert.equal(resolved.source, 'fallback+forecast');
  assert.equal(resolved.paymentCount, 1);
});

test('予測明細だけ・年次入力なしの年は予測のみを使う', () => {
  const resolved = resolveAnnualDividends({
    dividendPayments: [
      { paymentDate: '2027-06-30', amount: 500, forecast: 1 },
    ],
    year: 2027,
  });
  assert.equal(resolved.ordinaryDividends, 500);
  assert.equal(resolved.source, 'payments');
});

test('実績明細がある年は年次入力を使わない（従来どおり）', () => {
  const resolved = resolveAnnualDividends({
    dividendPayments: [
      { paymentDate: '2027-06-30', amount: 800 },
      { paymentDate: '2027-12-31', amount: 500, forecast: true },
    ],
    year: 2027,
    fallbackOrdinaryDividends: 10_000,
  });
  assert.equal(resolved.ordinaryDividends, 1_300);
  assert.equal(resolved.source, 'payments');
});
