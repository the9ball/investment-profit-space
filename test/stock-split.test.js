import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyStockSplitTransfers } from '../src/stock-split.js';
import { diffTrades, summarizeTrades } from '../src/trade-csv.js';
import { estimateDividendPayments } from '../src/dividend-estimate.js';

const buy = (overrides = {}) => ({
  broker: 'rakuten',
  date: '2025-01-10',
  settlementDate: '2025-01-15',
  assetType: 'stock',
  code: '1111',
  name: 'ダミー',
  side: 'buy',
  kind: 'buy',
  quantity: 100,
  unitPrice: 3000,
  amount: 300000,
  ...overrides,
});

const splitTransfer = (overrides = {}) => ({
  broker: 'rakuten',
  date: '2026-03-27',
  settlementDate: '2026-04-01',
  assetType: 'stock',
  code: '1111',
  name: 'ダミー',
  side: 'buy',
  kind: 'transfer_in',
  quantity: 200,
  unitPrice: 1000,
  amount: null,
  ...overrides,
});

const event = {
  code: '1111',
  effectiveDate: '2026-04-01',
  ratio: 3,
  source: 'dummy-disclosure',
};

test('明示した分割イベントに一致する入庫だけを stock_split に分類する', () => {
  const trades = [buy(), splitTransfer()];
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [event]);
  assert.equal(classified[1].kind, 'stock_split');
  assert.equal(classified[1].splitRatio, 3);
  assert.equal(classified[1].splitEffectiveDate, '2026-04-01');
  assert.equal(classified[1].classificationBasis, 'explicit-split-event');
  assert.deepEqual(warnings, []);
  assert.deepEqual(unclassifiedTransferIns, []);
  // 入力は変更しない
  assert.equal(trades[1].kind, 'transfer_in');
});

test('口座ごとに分かれた入庫は合計で判定する', () => {
  const trades = [
    buy({ quantity: 10, unitPrice: 1000, amount: 10000 }),
    splitTransfer({ quantity: 14, unitPrice: 250 }),
    splitTransfer({ quantity: 6, unitPrice: 250 }),
  ];
  const { trades: classified } = classifyStockSplitTransfers(trades, [
    { ...event, ratio: 3 },
  ]);
  assert.equal(classified[1].kind, 'stock_split');
  assert.equal(classified[2].kind, 'stock_split');
});

test('数量が分割比率と合わない入庫は分類せず警告と未分類に残す', () => {
  const trades = [buy(), splitTransfer({ quantity: 50 })];
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [event]);
  assert.equal(classified[1].kind, 'transfer_in');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].reason, 'split quantity mismatch');
  assert.equal(unclassifiedTransferIns.length, 1);
});

test('分割イベントがない入庫は未分類として残り、確認済み移管だけ外せる', () => {
  const genuine = splitTransfer({ date: '2026-05-01', settlementDate: '2026-05-07', quantity: 30 });
  const trades = [buy(), genuine];
  const first = classifyStockSplitTransfers(trades, [event]);
  assert.equal(first.unclassifiedTransferIns.length, 1);
  const second = classifyStockSplitTransfers(trades, [event], {
    confirmedTransfers: [
      { code: '1111', date: '2026-05-01', quantity: 30, basis: 'confirmed' },
    ],
  });
  assert.deepEqual(second.unclassifiedTransferIns, []);
  assert.equal(second.trades[1].kind, 'transfer_in');
});

test('summarizeTrades は分割を購入額にも入庫額にも入れない', () => {
  const { trades: classified } = classifyStockSplitTransfers(
    [buy(), splitTransfer()],
    [event],
  );
  const summary = summarizeTrades(classified, 2026);
  assert.equal(summary.purchases, 0);
  assert.equal(summary.transferInAmount, 0);
  assert.equal(summary.transferInCount, 0);
  assert.equal(summary.stockSplitCount, 1);
  assert.equal(summary.stockSplitQuantity, 200);
});

test('配当推定は効力発生日より前の基準日では分割前の株数で数える', () => {
  const { trades: classified } = classifyStockSplitTransfers(
    [buy(), splitTransfer()],
    [event],
  );
  const { payments, timeline } = estimateDividendPayments({
    snapshot: { asOfDate: '2025-01-01', positions: [] },
    trades: classified,
    events: [
      {
        assetType: 'stock',
        code: '1111',
        name: 'ダミー',
        recordDate: '2026-03-31',
        paymentDate: '2026-06-30',
        amountPerUnit: 90,
        source: 'dummy',
      },
      {
        assetType: 'stock',
        code: '1111',
        name: 'ダミー',
        recordDate: '2026-09-30',
        paymentDate: '2026-12-10',
        amountPerUnit: 30,
        source: 'dummy',
      },
    ],
  });
  assert.equal(payments.length, 2);
  // 効力発生日（4/1）より前の基準日（3/31）は分割前100株×90円
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].amount, 9000);
  assert.equal(payments[0].averageAcquisitionPrice, 3000);
  // 効力発生日以降は分割後300株×30円、平均取得価格は1/3
  assert.equal(payments[1].eligibleQuantity, 300);
  assert.equal(payments[1].amount, 9000);
  assert.equal(payments[1].averageAcquisitionPrice, 1000);
  const state = timeline.stateAt('2026-12-31', {
    assetType: 'stock',
    code: '1111',
    name: 'ダミー',
  });
  assert.equal(state.quantity, 300);
  assert.equal(state.acquisitionCost, 300000);
});

test('保有がない状態への分割はエラーにする', () => {
  assert.throws(
    () =>
      estimateDividendPayments({
        snapshot: { asOfDate: '2025-01-01', positions: [] },
        trades: [
          {
            ...splitTransfer(),
            kind: 'stock_split',
            splitEffectiveDate: '2026-04-01',
          },
        ],
        events: [
          {
            assetType: 'stock',
            code: '1111',
            name: 'ダミー',
            recordDate: '2026-09-30',
            amountPerUnit: 30,
            source: 'dummy',
          },
        ],
      }),
    RangeError,
  );
});

test('許容誤差は端数処理の範囲だけに限られ、同日の本当の移管を吸収しない', () => {
  // 保有10,000株・2分割で期待増加10,000株。同日入庫に本当の移管
  // 90株が混ざった10,090株は、旧来の1%許容では分類されていたが、
  // 端数処理では説明できないため未分類に残す。
  const trades = [
    buy({ quantity: 10000, unitPrice: 1000, amount: 10000000 }),
    splitTransfer({ quantity: 10090 }),
  ];
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [{ ...event, ratio: 2 }]);
  assert.equal(classified[1].kind, 'transfer_in');
  assert.equal(warnings[0].reason, 'split quantity mismatch');
  assert.equal(unclassifiedTransferIns.length, 1);
});

test('端数株の切り捨て範囲内なら分類する', () => {
  // 保有101株・1.5分割で期待増加50.5株。端数切り捨ての50株は許容。
  const trades = [
    buy({ quantity: 101 }),
    splitTransfer({ quantity: 50 }),
  ];
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [{ ...event, ratio: 1.5 }]);
  assert.equal(classified[1].kind, 'stock_split');
  assert.deepEqual(unclassifiedTransferIns, []);
});

test('確認済み移管は1件につき1行だけ消費する', () => {
  const genuine = () =>
    splitTransfer({ date: '2026-05-01', settlementDate: '2026-05-07', quantity: 30 });
  const trades = [buy(), genuine(), genuine()];
  const { unclassifiedTransferIns } = classifyStockSplitTransfers(trades, [], {
    confirmedTransfers: [
      { code: '1111', date: '2026-05-01', quantity: 30, basis: 'confirmed' },
    ],
  });
  assert.equal(unclassifiedTransferIns.length, 1);
});

test('分類済み明細を保存しても同じCSVの再取り込みで二重計上しない', () => {
  const { trades: classified } = classifyStockSplitTransfers(
    [buy(), splitTransfer()],
    [event],
  );
  const { toAdd } = diffTrades(classified, [buy(), splitTransfer()]);
  assert.deepEqual(toAdd, []);
});

test('分割イベントに出典がなければエラーにする', () => {
  assert.throws(
    () => classifyStockSplitTransfers([buy()], [{ ...event, source: undefined }]),
    TypeError,
  );
});

test('対応する入庫行がない分割イベントは警告に残す', () => {
  const { warnings } = classifyStockSplitTransfers([buy()], [event]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].reason, 'split event without transfer_in');
});

test('スナップショットが分割後の数量なら逆反映で分割前基準日を数える', () => {
  // スナップショットは分割の約定日以降・効力発生日より前で、
  // 分割反映後の数量（300株・平均取得1000円）を持つ前提。
  // 逆反映により、効力発生日より前の基準日は分割前100株×90円で数える。
  const { trades: classified } = classifyStockSplitTransfers(
    [buy(), splitTransfer()],
    [event],
  );
  const { payments } = estimateDividendPayments({
    snapshot: {
      asOfDate: '2026-03-30',
      positions: [
        {
          assetType: 'stock',
          code: '1111',
          name: 'ダミー',
          quantity: 300,
          averageAcquisitionPrice: 1000,
        },
      ],
    },
    trades: classified,
    events: [
      {
        assetType: 'stock',
        code: '1111',
        name: 'ダミー',
        recordDate: '2026-03-31',
        paymentDate: '2026-06-30',
        amountPerUnit: 90,
        source: 'dummy',
      },
      {
        assetType: 'stock',
        code: '1111',
        name: 'ダミー',
        recordDate: '2026-04-01',
        paymentDate: '2026-06-30',
        amountPerUnit: 30,
        source: 'dummy',
      },
    ],
  });
  assert.equal(payments[0].eligibleQuantity, 100);
  assert.equal(payments[0].amount, 9000);
  // 基準日＝効力発生日は分割後株数で数える
  assert.equal(payments[1].eligibleQuantity, 300);
  assert.equal(payments[1].amount, 9000);
});
