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

test('株式配当は受渡日が基準日以前の取引だけを対象株数に数える', () => {
  const event = {
    assetType: 'stock',
    code: '8880',
    name: 'ダミー商事',
    recordDate: '2021-03-31',
    paymentDate: '2021-06-25',
    amountPerUnit: 30,
    source: 'dummy-public',
  };
  // 基準日直前の買い増しでも受渡しが基準日を過ぎれば対象外。
  const buy = estimateDividendPayments({
    snapshot,
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'buy',
      quantity: 100,
      unitPrice: 1200,
    }],
    events: [event],
  });
  assert.equal(buy.payments[0].eligibleQuantity, 100);
  assert.equal(buy.payments[0].amount, 3000);
  // 全売却でも受渡しが基準日を過ぎれば配当対象に残る。
  const sell = estimateDividendPayments({
    snapshot,
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'sell',
      quantity: 100,
      unitPrice: 1200,
    }],
    events: [event],
  });
  assert.equal(sell.payments[0].eligibleQuantity, 100);
  assert.equal(sell.payments[0].amount, 3000);
  // 受渡しが基準日当日なら買い増し分も対象になる。
  const settled = estimateDividendPayments({
    snapshot,
    trades: [{
      date: '2021-03-29',
      settlementDate: '2021-03-31',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'buy',
      quantity: 100,
      unitPrice: 1200,
    }],
    events: [event],
  });
  assert.equal(settled.payments[0].eligibleQuantity, 200);
});

test('特別分配金後の取得総額は元本調整後の額になる', () => {
  const events = [{
    assetType: 'fund',
    code: null,
    name: 'ダミー投信Ｂ',
    settlementDate: '2021-03-15',
    paymentDate: '2021-03-22',
    amountPerUnit: 1000,
    navAfterDistribution: 11500,
    source: 'dummy-public',
  }];
  const fund = { assetType: 'fund', code: null, name: 'ダミー投信Ｂ' };
  const timeline = createHoldingTimeline({ snapshot, trades: [], events });
  const after = timeline.stateAt('2021-03-31', fund);
  assert.equal(after.averagePrice, 11500);
  assert.equal(after.acquisitionCost, 11500);
  // 推定の戻り値の timeline でも同じ調整後の額が取れる。
  const estimated = estimateDividendPayments({ snapshot, trades: [], events });
  assert.equal(
    estimated.timeline.stateAt('2021-03-31', fund).acquisitionCost,
    11500,
  );
});

test('同じ日の売買は入力順によらず買付を先に処理する', () => {
  const emptySnapshot = { asOfDate: '2020-12-31', positions: [] };
  const sameDay = [
    {
      date: '2021-02-01',
      settlementDate: '2021-02-03',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'sell',
      quantity: 100,
      unitPrice: 1100,
    },
    {
      date: '2021-02-01',
      settlementDate: '2021-02-03',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'buy',
      quantity: 100,
      unitPrice: 1000,
    },
  ];
  const timeline = createHoldingTimeline({
    snapshot: emptySnapshot,
    trades: sameDay,
  });
  const stock = { assetType: 'stock', code: '8880', name: 'ダミー商事' };
  assert.equal(timeline.stateAt('2021-02-01', stock).quantity, 0);
  const { payments, skipped } = estimateDividendPayments({
    snapshot: emptySnapshot,
    trades: sameDay,
    events: [{
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      recordDate: '2021-03-31',
      amountPerUnit: 30,
      source: 'dummy-public',
    }],
  });
  assert.equal(payments.length, 0);
  assert.equal(skipped[0].reason, 'no holding');
});

test('支払日を省略した明細には代用の印が付く', () => {
  const { payments } = estimateDividendPayments({
    snapshot,
    trades: [],
    events: [
      {
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        recordDate: '2021-12-31',
        amountPerUnit: 30,
        source: 'dummy-public',
      },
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
  const omitted = payments.find((p) => p.recordDate === '2021-12-31');
  assert.equal(omitted.paymentDate, '2021-12-31');
  assert.equal(omitted.paymentDateEstimated, true);
  const given = payments.find((p) => p.recordDate === '2021-03-31');
  assert.equal(given.paymentDateEstimated, false);
});

test('同じ受渡日でも約定日順に処理し、買い戻しで平均化しない', () => {
  const { payments, timeline } = estimateDividendPayments({
    snapshot,
    trades: [
      {
        date: '2021-04-02',
        settlementDate: '2021-04-03',
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        side: 'buy',
        quantity: 100,
        unitPrice: 2000,
      },
      {
        date: '2021-04-01',
        settlementDate: '2021-04-03',
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        side: 'sell',
        quantity: 100,
        unitPrice: 1500,
      },
    ],
    events: [{
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      recordDate: '2021-04-30',
      paymentDate: '2021-07-01',
      amountPerUnit: 30,
      source: 'dummy-public',
    }],
  });
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].averageAcquisitionPrice, 2000);
  const stock = { assetType: 'stock', code: '8880', name: 'ダミー商事' };
  assert.equal(timeline.stateAt('2021-04-30', stock).averagePrice, 2000);
});

test('受渡日が約定日より前の取引はエラーにする', () => {
  assert.throws(
    () => estimateDividendPayments({
      snapshot,
      trades: [{
        date: '2021-04-05',
        settlementDate: '2021-03-31',
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        side: 'buy',
        quantity: 100,
        unitPrice: 1200,
      }],
      events: [],
    }),
    /settlementDate/,
  );
});

test('起点スナップショットをまたぐ未受渡の買付は基準日まで配当対象にしない', () => {
  // スナップショットは約定基準（未受渡の買付を含む保有100株）。
  // 3/30約定・4/1受渡の買付は3/31基準日の配当対象にならず、
  // 受渡後の基準日では対象になる。
  const { payments, skipped } = estimateDividendPayments({
    snapshot: {
      asOfDate: '2021-03-30',
      positions: [{
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        quantity: 100,
        averagePrice: 1200,
      }],
    },
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'buy',
      quantity: 100,
      unitPrice: 1200,
    }],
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
  assert.deepEqual(skipped.map((entry) => entry.reason), ['no holding']);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].recordDate, '2021-09-30');
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].amount, 3000);
});

test('起点をまたぐ未受渡の買付は既存保有の平均取得価格も戻す', () => {
  // 従前100株（平均1,000円）に3/30約定・4/1受渡で100株（1,200円）を
  // 買い増し、スナップショットは200株・平均1,100円。3/31基準日の
  // 対象は従前の100株で、平均取得価格も1,000円に戻る。
  const { payments } = estimateDividendPayments({
    snapshot: {
      asOfDate: '2021-03-30',
      positions: [{
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        quantity: 200,
        averagePrice: 1100,
      }],
    },
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'buy',
      quantity: 100,
      unitPrice: 1200,
    }],
    events: [{
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      recordDate: '2021-03-31',
      paymentDate: '2021-06-25',
      amountPerUnit: 30,
      source: 'dummy-public',
    }],
  });
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].amount, 3000);
  assert.equal(payments[0].averageAcquisitionPrice, 1000);
});

test('起点スナップショットをまたぐ未受渡の売却は基準日まで配当対象に残す', () => {
  // 従前100株を3/30約定・4/1受渡で全売却し、スナップショット
  // （約定基準）には保有がない。3/31基準日では受渡前なので
  // 100株が対象に残り、受渡後の基準日では対象にならない。
  // 全売却後のスナップショットからは平均取得価格が分からないため
  // averageAcquisitionPrice は null になる。
  const { payments, skipped } = estimateDividendPayments({
    snapshot: { asOfDate: '2021-03-30', positions: [] },
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'sell',
      quantity: 100,
      unitPrice: 1200,
    }],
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
  assert.equal(payments.length, 1);
  assert.equal(payments[0].recordDate, '2021-03-31');
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].amount, 3000);
  assert.equal(payments[0].averageAcquisitionPrice, null);
  assert.deepEqual(skipped.map((entry) => entry.reason), ['no holding']);
});

test('起点をまたぐ未受渡の一部売却は平均取得価格を保って対象に残す', () => {
  // 従前200株（平均1,000円）から3/30約定・4/1受渡で100株を売却し、
  // スナップショットは100株・平均1,000円。3/31基準日の対象は
  // 売却前の200株で、平均取得価格は1,000円のまま。
  const { payments } = estimateDividendPayments({
    snapshot: {
      asOfDate: '2021-03-30',
      positions: [{
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        quantity: 100,
        averagePrice: 1000,
      }],
    },
    trades: [{
      date: '2021-03-30',
      settlementDate: '2021-04-01',
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      side: 'sell',
      quantity: 100,
      unitPrice: 1200,
    }],
    events: [{
      assetType: 'stock',
      code: '8880',
      name: 'ダミー商事',
      recordDate: '2021-03-31',
      paymentDate: '2021-06-25',
      amountPerUnit: 30,
      source: 'dummy-public',
    }],
  });
  assert.equal(payments[0].eligibleQuantity, 200);
  assert.equal(payments[0].amount, 6000);
  assert.equal(payments[0].averageAcquisitionPrice, 1000);
});

test('未受渡の買付を含まないスナップショットはエラーにする', () => {
  // スナップショットは約定基準の契約のため、起点以前に約定し
  // 未受渡の買付が保有数量に含まれていない入力は、黙って
  // 誤推定せずエラーにする。
  assert.throws(
    () => estimateDividendPayments({
      snapshot: { asOfDate: '2021-03-30', positions: [] },
      trades: [{
        date: '2021-03-30',
        settlementDate: '2021-04-01',
        assetType: 'stock',
        code: '8880',
        name: 'ダミー商事',
        side: 'buy',
        quantity: 100,
        unitPrice: 1200,
      }],
      events: [],
    }),
    /snapshot/,
  );
});
