import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyStockSplitTransfers } from '../src/stock-split.js';
import { diffTrades, summarizeTrades } from '../src/trade-csv.js';
import {
  createHoldingTimeline,
  estimateDividendPayments,
} from '../src/dividend-estimate.js';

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
          averagePrice: 1000,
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
  assert.equal(payments[0].averageAcquisitionPrice, 3000);
  // 基準日＝効力発生日は分割後株数で数える
  assert.equal(payments[1].eligibleQuantity, 300);
  assert.equal(payments[1].amount, 9000);
  assert.equal(payments[1].averageAcquisitionPrice, 1000);
});

test('同日の確認済み移管は分割判定の前に除外され吸収されない', () => {
  // 保有100株・2分割で分割入庫100株。同日に確認済みの本当の
  // 移管1株が並んでも、合計101株で判定して両方を分割にしない。
  const trades = [
    buy(),
    splitTransfer({ quantity: 100 }),
    splitTransfer({ quantity: 1, unitPrice: 1000, amount: 1000 }),
  ];
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [{ ...event, ratio: 2 }], {
      confirmedTransfers: [
        { code: '1111', date: '2026-03-27', quantity: 1, basis: 'confirmed' },
      ],
    });
  assert.equal(classified[1].kind, 'stock_split');
  assert.equal(classified[2].kind, 'transfer_in');
  assert.deepEqual(warnings, []);
  assert.deepEqual(unclassifiedTransferIns, []);
});

test('期待値より多い入庫は端数許容で分類しない', () => {
  const trades = [buy(), splitTransfer({ quantity: 201 })];
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [event]);
  assert.equal(classified[1].kind, 'transfer_in');
  assert.equal(unclassifiedTransferIns.length, 1);
});

test('開始スナップショットの保有は initialQuantities で明示できる', () => {
  // 明細は分割入庫だけ。開始保有100株を明示すれば分類でき、
  // 明示がなければ数量不一致で未分類に残る（fail-closed）。
  const trades = [splitTransfer({ quantity: 100 })];
  const withInitial = classifyStockSplitTransfers(
    trades,
    [{ ...event, ratio: 2 }],
    { initialQuantities: { 1111: 100 }, asOfDate: '2025-12-31' },
  );
  assert.equal(withInitial.trades[0].kind, 'stock_split');
  const without = classifyStockSplitTransfers(trades, [{ ...event, ratio: 2 }]);
  assert.equal(without.trades[0].kind, 'transfer_in');
  assert.equal(without.unclassifiedTransferIns.length, 1);
});

test('複数行でも期待値より多い合計は分類しない', () => {
  // 保有100株・3分割で期待増加200株。2行合計201株は端数切り捨て
  // では説明できないため、行数未満の差でも分類しない。
  const trades = [
    buy(),
    splitTransfer({ quantity: 100 }),
    splitTransfer({ quantity: 101 }),
  ];
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [event]);
  assert.equal(classified[1].kind, 'transfer_in');
  assert.equal(classified[2].kind, 'transfer_in');
  assert.equal(unclassifiedTransferIns.length, 2);
});

test('同数量の確認済み移管と分割入庫は特定できなければ消費しない', () => {
  // 分割入庫100株（金額なし）と確認済み移管100株（金額あり）が
  // 同日・同数量。行順によらず、特定情報なしでは曖昧として
  // 警告＋未分類に残し、移管原価を消さない。
  for (const rows of [
    [splitTransfer({ quantity: 100, amount: null }),
     splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 })],
    [splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 }),
     splitTransfer({ quantity: 100, amount: null })],
  ]) {
    const { trades: classified, warnings, unclassifiedTransferIns } =
      classifyStockSplitTransfers([buy(), ...rows], [{ ...event, ratio: 2 }], {
        confirmedTransfers: [
          { code: '1111', date: '2026-03-27', quantity: 100, basis: 'confirmed' },
        ],
      });
    assert.equal(warnings.some((w) => w.reason === 'ambiguous confirmed transfer'), true);
    assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
    assert.equal(unclassifiedTransferIns.length, 2);
  }
  // 金額で特定できれば移管だけを除外し、分割行を分類する。
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(
      [buy(),
       splitTransfer({ quantity: 100, amount: null }),
       splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 })],
      [{ ...event, ratio: 2 }],
      { confirmedTransfers: [
        { code: '1111', date: '2026-03-27', quantity: 100, amount: 100000, basis: 'confirmed' },
      ] },
    );
  assert.equal(classified[1].kind, 'stock_split');
  assert.equal(classified[2].kind, 'transfer_in');
  assert.deepEqual(unclassifiedTransferIns, []);
});

test('浮動小数点誤差のある正確な端数分割も分類する', () => {
  for (const [ratio, quantity] of [[1.2, 20], [1.4, 40]]) {
    const { trades: classified } = classifyStockSplitTransfers(
      [buy(), splitTransfer({ quantity })],
      [{ ...event, ratio }],
    );
    assert.equal(classified[1].kind, 'stock_split');
  }
});

test('整数比率では複数行でも完全一致が必要', () => {
  const trades = [
    buy(),
    splitTransfer({ quantity: 100 }),
    splitTransfer({ quantity: 99 }),
  ];
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(trades, [event]);
  assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
  assert.equal(unclassifiedTransferIns.length, 2);
});

test('曖昧な確認済み移管の候補は合計一致でも分割に吸収されない', () => {
  // 保有100株・3分割（期待増加200株）。同日・同数量100株の
  // 入庫2行（金額なし／あり）と識別情報なしの確認済み移管100株。
  // 合計が期待値と一致しても両行とも未分類に残す。
  for (const rows of [
    [splitTransfer({ quantity: 100, amount: null }),
     splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 })],
    [splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 }),
     splitTransfer({ quantity: 100, amount: null })],
  ]) {
    const { trades: classified, warnings, unclassifiedTransferIns } =
      classifyStockSplitTransfers([buy(), ...rows], [event], {
        confirmedTransfers: [
          { code: '1111', date: '2026-03-27', quantity: 100, basis: 'confirmed' },
        ],
      });
    assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
    assert.equal(unclassifiedTransferIns.length, 2);
    assert.equal(warnings.some((w) => w.reason === 'ambiguous confirmed transfer'), true);
  }
});

test('確認済み移管は特定度の高いものから処理され順序に依存しない', () => {
  const rows = [
    splitTransfer({ quantity: 100, amount: null }),
    splitTransfer({ quantity: 100, amount: 100000, unitPrice: 1000 }),
  ];
  const generic = { code: '1111', date: '2026-03-27', quantity: 100, basis: 'confirmed' };
  const specific = { ...generic, amount: 100000 };
  for (const confirmedTransfers of [[generic, specific], [specific, generic]]) {
    const { trades: classified, unclassifiedTransferIns } =
      classifyStockSplitTransfers([buy(), ...rows], [event], { confirmedTransfers });
    assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
    assert.deepEqual(unclassifiedTransferIns, []);
  }
});

test('分類保存後の増分取り込みで本当の移管を再吸収しない', () => {
  // 100株・2分割の入庫100株を分類保存した後、同日に別内容キーの
  // 本当の移管100株（金額あり）が増分取り込みされても、期待増分は
  // 保存済み分割行で満たされているため移管は未分類に残る。
  const first = classifyStockSplitTransfers(
    [buy(), splitTransfer({ quantity: 100, amount: null })],
    [{ ...event, ratio: 2 }],
  );
  assert.equal(first.trades[1].kind, 'stock_split');
  const second = classifyStockSplitTransfers(
    [...first.trades, splitTransfer({ quantity: 100, amount: 150000, unitPrice: 1500 })],
    [{ ...event, ratio: 2 }],
  );
  assert.equal(second.trades[1].kind, 'stock_split');
  assert.equal(second.trades[2].kind, 'transfer_in');
  assert.equal(second.unclassifiedTransferIns.length, 1);
  assert.equal(
    second.warnings.some((w) =>
      w.reason.startsWith('split event already classified'),
    ),
    true,
  );
});

test('分類済み明細への再実行では未一致警告を出さない', () => {
  const first = classifyStockSplitTransfers([buy(), splitTransfer()], [event]);
  const second = classifyStockSplitTransfers(first.trades, [event]);
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(second.unclassifiedTransferIns, []);
  assert.equal(second.trades[1].kind, 'stock_split');
});

test('非整数比率でも成立済みイベントへ追加行を吸収しない', () => {
  // 3口座各101株・1.5分割・各50株入庫（端数0.5ずつ切り捨て）で
  // 150株を分類保存後、同日に実移管1株が増分取り込みされても、
  // 残り期待1.5株の端数許容に収まる形で吸収しない。
  const trades = [
    buy({ quantity: 303 }),
    splitTransfer({ quantity: 50, amount: null }),
    splitTransfer({ quantity: 50, amount: null }),
    splitTransfer({ quantity: 50, amount: null }),
  ];
  const first = classifyStockSplitTransfers(trades, [{ ...event, ratio: 1.5 }]);
  assert.equal(
    first.trades.filter((t) => t.kind === 'stock_split').length,
    3,
  );
  const second = classifyStockSplitTransfers(
    [...first.trades, splitTransfer({ quantity: 1, amount: 2000, unitPrice: 2000 })],
    [{ ...event, ratio: 1.5 }],
  );
  assert.equal(second.trades[4].kind, 'transfer_in');
  assert.equal(second.unclassifiedTransferIns.length, 1);
});

test('保存済み分割行があるイベントへ追加行を自動吸収しない', () => {
  // 約定日がずれた買付が間に入ると分割前数量が再計算され
  // イベントが再成立し得るため、保存済み分割行があるイベントの
  // 追加入庫は明示的な再照合が必要な未分類として保留する。
  const first = classifyStockSplitTransfers(
    [buy(), splitTransfer({ quantity: 100, amount: null })],
    [{ ...event, ratio: 2 }],
  );
  const second = classifyStockSplitTransfers(
    [
      ...first.trades,
      buy({ date: '2026-03-30', settlementDate: '2026-04-01' }),
      splitTransfer({
        date: '2026-04-01',
        quantity: 100,
        amount: 150000,
        unitPrice: 1500,
      }),
    ],
    [{ ...event, ratio: 2 }],
  );
  assert.equal(second.trades[3].kind, 'transfer_in');
  assert.equal(second.unclassifiedTransferIns.length, 1);
  assert.equal(
    second.warnings.some((w) =>
      w.reason.startsWith('split event already classified'),
    ),
    true,
  );
});

test('initialQuantities には起点日 asOfDate が必須', () => {
  assert.throws(
    () =>
      classifyStockSplitTransfers(
        [splitTransfer({ quantity: 100 })],
        [{ ...event, ratio: 2 }],
        { initialQuantities: { 1111: 100 } },
      ),
    TypeError,
  );
  assert.throws(
    () =>
      classifyStockSplitTransfers(
        [splitTransfer({ quantity: 100 })],
        [{ ...event, ratio: 2 }],
        { initialQuantities: { 1111: 100 }, asOfDate: '2025-13-01' },
      ),
    TypeError,
  );
});

test('開始保有と起点以前の明細を併用しても二重に数えない', () => {
  // 買付100株が開始スナップショット（起点日2025-12-31、100株）に
  // 反映済みで、同じ明細も渡される場合。分割直前は200株ではなく
  // 100株であり、2分割の入庫100株だけが分類される。
  const { trades: classified, unclassifiedTransferIns } =
    classifyStockSplitTransfers(
      [buy(), splitTransfer({ quantity: 100, amount: null })],
      [{ ...event, ratio: 2 }],
      { initialQuantities: { 1111: 100 }, asOfDate: '2025-12-31' },
    );
  assert.equal(classified[1].kind, 'stock_split');
  assert.deepEqual(unclassifiedTransferIns, []);
});

test('二重計上で本当の移管まで分割に吸収しない', () => {
  // 分割入庫100株と本当の移管100株が同日に並ぶ場合。開始保有と
  // 起点以前の買付明細を二重に数えると期待増加が200株になり
  // 両方とも分類されて移管原価が消えるが、正しくは期待100株に
  // 対して合計200株のため未分類に残る。
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(
      [
        buy(),
        splitTransfer({ quantity: 100, amount: null }),
        splitTransfer({ quantity: 100, amount: 150000, unitPrice: 1500 }),
      ],
      [{ ...event, ratio: 2 }],
      { initialQuantities: { 1111: 100 }, asOfDate: '2025-12-31' },
    );
  assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
  assert.equal(unclassifiedTransferIns.length, 2);
  assert.equal(warnings[0].reason, 'split quantity mismatch');
  assert.equal(warnings[0].priorQuantity, 100);
});

test('起点日より後の明細は分割直前数量に数える', () => {
  // 開始保有100株（起点日2025-01-01）＋起点後の買付100株で
  // 分割直前200株。3分割の期待増加400株の入庫が分類される。
  const { trades: classified } = classifyStockSplitTransfers(
    [buy(), splitTransfer({ quantity: 400, amount: null })],
    [event],
    { initialQuantities: { 1111: 100 }, asOfDate: '2025-01-01' },
  );
  assert.equal(classified[1].kind, 'stock_split');
});

test('端数許容で分類した場合は警告に残す', () => {
  // 保有101株・1.5分割で期待増加50.5株、入庫50株は端数切り捨て
  // として分類するが、移管の混入と区別できないため警告を出す。
  const { trades: classified, warnings } = classifyStockSplitTransfers(
    [buy({ quantity: 101 }), splitTransfer({ quantity: 50 })],
    [{ ...event, ratio: 1.5 }],
  );
  assert.equal(classified[1].kind, 'stock_split');
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0].reason,
    'split classified with fractional shortage tolerance',
  );
});

test('asOfDate だけでは開始保有未明示の銘柄の明細を切り捨てない', () => {
  // 開始保有を明示していない銘柄では起点日以前の買付も数える。
  // 切り捨てると分割直前数量が小さくなり、本当の移管を吸収し得る。
  for (const options of [
    { asOfDate: '2025-12-31' },
    { initialQuantities: { 2222: 10 }, asOfDate: '2025-12-31' },
  ]) {
    const { trades: classified, unclassifiedTransferIns } =
      classifyStockSplitTransfers(
        [
          buy(),
          buy({ date: '2026-01-10', settlementDate: '2026-01-15' }),
          splitTransfer({ quantity: 100, amount: 150000, unitPrice: 1500 }),
        ],
        [{ ...event, ratio: 2 }],
        options,
      );
    assert.equal(classified[2].kind, 'transfer_in');
    assert.equal(unclassifiedTransferIns.length, 1);
  }
});

test('分割入庫の約定日以降のスナップショットでは分類しない', () => {
  // 起点日が分割入庫の約定日以降だと、開始保有は約定基準で分割
  // 反映後の数量を持つため、分割直前数量として使わない。
  for (const asOfDate of ['2026-03-27', '2026-03-30', '2026-04-02']) {
    const { trades: classified, warnings, unclassifiedTransferIns } =
      classifyStockSplitTransfers(
        [
          splitTransfer({ quantity: 100, amount: null }),
          splitTransfer({ quantity: 100, amount: 150000, unitPrice: 1500 }),
        ],
        [{ ...event, ratio: 2 }],
        { initialQuantities: { 1111: 200 }, asOfDate },
      );
    assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
    assert.equal(unclassifiedTransferIns.length, 2);
    assert.equal(
      warnings.some(
        (w) => w.reason === 'initial snapshot is not before split transfer',
      ),
      true,
    );
  }
});

test('効力発生日以降・入庫約定日前のスナップショットでは分類しない', () => {
  // 効力発生日2026-04-04、CSV入庫行の約定日・受渡日2026-04-06。
  // スナップショット2026-04-05は既に分割後300株（3分割、分割前
  // 100株、分割増加200株）を持つ。分割分200株と未確認移管400株の
  // 合計600株は誤った期待値（300×2）と一致するが、効力発生日
  // 以降の起点では分類せず警告付き未分類に残す。
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(
      [
        splitTransfer({
          date: '2026-04-06',
          settlementDate: '2026-04-06',
          quantity: 200,
          amount: null,
        }),
        splitTransfer({
          date: '2026-04-06',
          settlementDate: '2026-04-06',
          quantity: 400,
          amount: 400000,
        }),
      ],
      [
        {
          code: '1111',
          effectiveDate: '2026-04-04',
          settlementDate: '2026-04-06',
          ratio: 3,
          source: 'dummy-disclosure',
        },
      ],
      { initialQuantities: { 1111: 300 }, asOfDate: '2026-04-05' },
    );
  assert.equal(classified.filter((t) => t.kind === 'stock_split').length, 0);
  assert.equal(unclassifiedTransferIns.length, 2);
  assert.equal(
    warnings.some(
      (w) => w.reason === 'initial snapshot is not before split transfer',
    ),
    true,
  );
});

test('効力発生日以降・約定日前のスナップショットでは分割を再適用しない', () => {
  // 効力発生日2026-04-04、分割行の約定日・受渡日2026-04-06。
  // スナップショット2026-04-05は分割反映後の300株・平均取得
  // 1000円を持つ前提で、分割増加200株を再適用して500株にしない。
  const snapshot = {
    asOfDate: '2026-04-05',
    positions: [
      {
        assetType: 'stock',
        code: '1111',
        name: 'ダミー',
        quantity: 300,
        averagePrice: 1000,
      },
    ],
  };
  const trades = [
    {
      ...splitTransfer({
        date: '2026-04-06',
        settlementDate: '2026-04-06',
        quantity: 200,
        amount: null,
      }),
      kind: 'stock_split',
      splitEffectiveDate: '2026-04-04',
    },
  ];
  const { payments, timeline } = estimateDividendPayments({
    snapshot,
    trades,
    events: [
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
  assert.equal(payments.length, 1);
  assert.equal(payments[0].eligibleQuantity, 300);
  assert.equal(payments[0].amount, 9000);
  assert.equal(payments[0].averageAcquisitionPrice, 1000);
  for (const holdingTimeline of [
    timeline,
    createHoldingTimeline({ snapshot, trades }),
  ]) {
    const state = holdingTimeline.stateAt('2026-12-31', {
      assetType: 'stock',
      code: '1111',
      name: 'ダミー',
    });
    assert.equal(state.quantity, 300);
    assert.equal(state.averagePrice, 1000);
    assert.equal(state.acquisitionCost, 300000);
  }
});

test('開始保有に反映済みの保存済み分割を後続分割の直前数量へ再加算しない', () => {
  // 4/4効力発生の3分割（増加200株）は保存済みで、4/5スナップ
  // ショット300株に反映済み（分割行の約定日は4/6）。後続の
  // 2026-10-01の2分割では分割直前は300株・期待増加300株であり、
  // 保存済み分割を再加算した500株・期待500株で判定して同日の
  // 真の未確認移管200株まで吸収してはならない。
  const savedSplit = {
    ...splitTransfer({
      date: '2026-04-06',
      settlementDate: '2026-04-06',
      quantity: 200,
      amount: null,
    }),
    kind: 'stock_split',
    splitRatio: 3,
    splitEffectiveDate: '2026-04-04',
  };
  const laterSplit = splitTransfer({
    date: '2026-10-01',
    settlementDate: '2026-10-01',
    quantity: 300,
    unitPrice: 500,
    amount: null,
  });
  const laterEvent = {
    code: '1111',
    effectiveDate: '2026-10-01',
    settlementDate: '2026-10-01',
    ratio: 2,
    source: 'dummy-disclosure',
  };
  const options = {
    initialQuantities: { 1111: 300 },
    asOfDate: '2026-04-05',
  };
  const withTransfer = classifyStockSplitTransfers(
    [
      savedSplit,
      laterSplit,
      splitTransfer({
        date: '2026-10-01',
        settlementDate: '2026-10-01',
        quantity: 200,
        unitPrice: 1000,
        amount: 200000,
      }),
    ],
    [laterEvent],
    options,
  );
  assert.equal(withTransfer.trades[1].kind, 'transfer_in');
  assert.equal(withTransfer.trades[2].kind, 'transfer_in');
  assert.equal(withTransfer.unclassifiedTransferIns.length, 2);
  assert.equal(withTransfer.warnings.length, 1);
  assert.equal(withTransfer.warnings[0].reason, 'split quantity mismatch');
  assert.equal(withTransfer.warnings[0].priorQuantity, 300);
  assert.equal(withTransfer.warnings[0].expectedQuantity, 300);
  assert.equal(withTransfer.warnings[0].transferQuantity, 500);

  // 移管がなく後続分割の増加300株だけなら通常どおり分類される。
  const withoutTransfer = classifyStockSplitTransfers(
    [savedSplit, laterSplit],
    [laterEvent],
    options,
  );
  assert.equal(withoutTransfer.trades[1].kind, 'stock_split');
  assert.deepEqual(withoutTransfer.warnings, []);
  assert.deepEqual(withoutTransfer.unclassifiedTransferIns, []);
});

test('開始保有を明示していない銘柄では保存済み分割を直前数量に数える', () => {
  // 明示がない銘柄は明細が完全な履歴である前提のため、起点日
  // 以前の買付100株と保存済み分割200株を数えて分割直前300株と
  // し、後続2分割の増加300株を分類する。反映済みとして切り
  // 捨てると直前数量が小さくなり分類できなくなる。
  const { trades: classified, warnings, unclassifiedTransferIns } =
    classifyStockSplitTransfers(
      [
        buy(),
        {
          ...splitTransfer({
            date: '2026-04-06',
            settlementDate: '2026-04-06',
            quantity: 200,
            amount: null,
          }),
          kind: 'stock_split',
          splitRatio: 3,
          splitEffectiveDate: '2026-04-04',
        },
        splitTransfer({
          date: '2026-10-01',
          settlementDate: '2026-10-01',
          quantity: 300,
          unitPrice: 500,
          amount: null,
        }),
      ],
      [
        {
          code: '1111',
          effectiveDate: '2026-10-01',
          settlementDate: '2026-10-01',
          ratio: 2,
          source: 'dummy-disclosure',
        },
      ],
      { initialQuantities: { 2222: 10 }, asOfDate: '2026-04-05' },
    );
  assert.equal(classified[2].kind, 'stock_split');
  assert.deepEqual(warnings, []);
  assert.deepEqual(unclassifiedTransferIns, []);
});
