import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createHoldingTimeline,
  estimateDividendPayments,
} from '../src/dividend-estimate.js';
import { summarizeDividendPayments } from '../src/profit.js';

const snapshot = {
  asOfDate: '2020-12-31',
  positions: [
    {
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      quantity: 100,
      averagePrice: 1000,
    },
    {
      assetType: 'fund',
      code: null,
      name: 'ダミー投信Ｂ',
      quantity: 10000,
      averagePrice: 12000,
    },
  ],
};

const trades = [
  {
    date: '2021-02-01',
    assetType: 'stock',
    code: '8880',
    name: 'ダミー商事',
    side: 'buy',
    quantity: 100,
    unitPrice: 1200,
  },
  {
    date: '2021-08-02',
    assetType: 'stock',
    code: '8880',
    name: 'ダミー商事',
    side: 'sell',
    quantity: 50,
    unitPrice: 1500,
  },
];

test('保有数量と平均取得価格を復元する', () => {
  const timeline = createHoldingTimeline({ snapshot, trades });
  const stock = { assetType: 'stock', code: '8880', name: 'ダミー商事' };
  const before = timeline.stateBefore('2021-02-01', stock);
  assert.equal(before.quantity, 100);
  assert.equal(before.averagePrice, 1000);
  const afterBuy = timeline.stateAt('2021-02-01', stock);
  assert.equal(afterBuy.quantity, 200);
  assert.equal(afterBuy.averagePrice, 1100);
  assert.equal(afterBuy.acquisitionCost, 220000);
  const afterSell = timeline.stateAt('2021-12-31', stock);
  assert.equal(afterSell.quantity, 150);
  assert.equal(afterSell.averagePrice, 1100);
  // スナップショットより前は不明として null。
  assert.equal(timeline.stateAt('2020-12-30', stock), null);
});

test('株式配当は基準日時点の保有株数で推定する', () => {
  const { payments, skipped } = estimateDividendPayments({
    snapshot,
    trades,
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
      {
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        recordDate: '2021-09-30',
        paymentDate: '2021-12-03',
        amountPerUnit: 30,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(skipped.length, 0);
  // 中間は買い増し後の200株、期末は一部売却後の150株が対象。
  assert.equal(payments[0].eligibleQuantity, 200);
  assert.equal(payments[0].amount, 6000);
  assert.equal(payments[1].eligibleQuantity, 150);
  assert.equal(payments[1].amount, 4500);
  assert.equal(payments[0].estimated, true);
  assert.equal(payments[0].source, 'dummy-public');
  // 既存の配当明細集計にそのまま渡せる。
  const summary = summarizeDividendPayments(payments, {
    year: 2021,
    averageAcquisitionPrice: 1100,
    unitBasis: 1,
  });
  assert.equal(summary.ordinaryDividends, 10500);
  assert.equal(summary.yieldDenominator, (200 * 1100 + 150 * 1100) / 2);
});

test('投信分配金は個別元本で普通と特別に分ける', () => {
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        paymentDate: '2021-03-22',
        amountPerUnit: 1000,
        navAfterDistribution: 11500,
        source: 'dummy-public',
      },
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-09-15',
        paymentDate: '2021-09-22',
        amountPerUnit: 500,
        navAfterDistribution: 11800,
        source: 'dummy-public',
      },
    ],
  });
  // 個別元本12,000円、分配落ち後11,500円のため、1,000円のうち
  // 500円が特別分配金、500円が普通分配金。個別元本は11,500円になる。
  assert.equal(payments.length, 3);
  const ordinary = payments.filter((p) => p.kind === 'ordinary');
  const special = payments.filter((p) => p.kind === 'special');
  assert.equal(ordinary[0].amount, 500);
  assert.equal(special[0].amount, 500);
  // 2回目は分配落ち後11,800円が個別元本11,500円を上回るため全額普通。
  assert.equal(ordinary[1].amount, 500);
  assert.equal(ordinary[1].averageAcquisitionPrice, 11500);
});

test('特別分配金後の買い増しは個別元本の加重平均に薄まる', () => {
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [
      {
        date: '2021-04-01',
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        side: 'buy',
        quantity: 10000,
        unitPrice: 11000,
      },
    ],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        amountPerUnit: 1000,
        navAfterDistribution: 11500,
        source: 'dummy-public',
      },
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-09-15',
        amountPerUnit: 300,
        navAfterDistribution: 11400,
        source: 'dummy-public',
      },
    ],
  });
  // 1回目で個別元本は11,500円。10,000口を11,000円で買い増すと
  // 個別元本は11,250円。分配落ち後11,400円を上回るため全額普通。
  const second = payments.filter((p) => p.recordDate === '2021-09-15');
  assert.equal(second.length, 1);
  assert.equal(second[0].kind, 'ordinary');
  assert.equal(second[0].eligibleQuantity, 20000);
  assert.equal(second[0].amount, 600);
  assert.equal(second[0].averageAcquisitionPrice, 11250);
});

test('内訳が分からない投信分配金は全額普通として印を付ける', () => {
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        amountPerUnit: 1000,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(payments.length, 1);
  assert.equal(payments[0].kind, 'ordinary');
  assert.equal(payments[0].splitUnknown, true);
});

test('保有がないイベントとスナップショット前は明細を作らない', () => {
  const { payments, skipped } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'stock',
        code: '7770',
        name: 'ダミー電機',
        recordDate: '2021-03-31',
        amountPerUnit: 10,
        source: 'dummy-public',
      },
      {
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        recordDate: '2020-09-30',
        amountPerUnit: 10,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(payments.length, 0);
  assert.deepEqual(
    skipped.map((entry) => entry.reason),
    ['before snapshot', 'no holding'],
  );
});

test('平均取得価格が不明な保有への買い増しでも不明のままにする', () => {
  const unknownSnapshot = {
    asOfDate: '2020-12-31',
    positions: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        quantity: 10000,
        averagePrice: null,
      },
    ],
  };
  const { payments } = estimateDividendPayments({
    snapshot: unknownSnapshot,
    trades: [
      {
        date: '2021-02-01',
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        side: 'buy',
        quantity: 10000,
        unitPrice: 11000,
      },
    ],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        amountPerUnit: 1000,
        navAfterDistribution: 11500,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(payments[0].splitUnknown, true);
  assert.equal(payments[0].averageAcquisitionPrice, null);
});

test('内訳不明の分配の後は個別元本が不明になり次回も印が付く', () => {
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        amountPerUnit: 1000,
        source: 'dummy-public',
      },
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-09-15',
        amountPerUnit: 500,
        navAfterDistribution: 11400,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(payments.length, 2);
  assert.equal(payments[1].splitUnknown, true);
  assert.equal(payments[1].kind, 'ordinary');
});

test('投信の分配金0円も普通区分の0円明細を作る', () => {
  const { payments, skipped } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'fund',
        code: null,
        name: 'ダミー投信Ｂ',
        settlementDate: '2021-03-15',
        amountPerUnit: 0,
        navAfterDistribution: 12000,
        source: 'dummy-public',
      },
    ],
  });
  assert.equal(skipped.length, 0);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].kind, 'ordinary');
  assert.equal(payments[0].amount, 0);
  assert.equal(payments[0].eligibleQuantity, 10000);
});
