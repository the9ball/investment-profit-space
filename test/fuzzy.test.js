// ファジー検索のテスト。実データは含まない。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fuzzyScore, fuzzySearch, normalizeForSearch } from '../src/fuzzy.js';

const holdings = [
  { name: 'ダミー高配当株A', code: '1234', broker: '楽天証券', account: '特定', type: '株式' },
  { name: 'ダミー世界株式ファンド', code: '', broker: 'SBI証券', account: 'NISAつみたて', type: '投資信託' },
  { name: 'タカハシ食品', code: '9876', broker: '楽天証券', account: 'NISA成長', type: '株式' },
  { name: 'ダミーREIT', code: '8951', broker: 'SBI証券', account: '特定', type: '投資信託' },
];
const fields = ['name', 'code', 'broker', 'account', 'type'];
const names = (results) => results.map((r) => r.item.name);

test('正規化: 全角・かな・記号・大小を吸収する', () => {
  assert.equal(normalizeForSearch('ＳＢＩ証券'), 'sbi証券');
  assert.equal(normalizeForSearch('たかはし'), 'タカハシ');
  assert.equal(normalizeForSearch('ﾀｶﾊｼ'), 'タカハシ');
  assert.equal(normalizeForSearch('ダミー・ファンド'), 'ダミーフアンド');
  assert.equal(normalizeForSearch('だみーふぁんど'), 'ダミーフアンド');
});

test('部分一致: ひらがな入力でカタカナ銘柄に当たる', () => {
  assert.deepEqual(names(fuzzySearch(holdings, 'たかは', { fields })), [
    'タカハシ食品',
  ]);
  assert.deepEqual(names(fuzzySearch(holdings, '8951', { fields })), [
    'ダミーREIT',
  ]);
  assert.deepEqual(
    names(fuzzySearch(holdings, 'ＳＢＩ', { fields })).sort(),
    ['ダミーREIT', 'ダミー世界株式ファンド'].sort(),
  );
});

test('飛ばし入力: サブシーケンス一致で当たる', () => {
  assert.deepEqual(names(fuzzySearch(holdings, 'だみふぁ', { fields })), [
    'ダミー世界株式ファンド',
  ]);
  assert.deepEqual(names(fuzzySearch(holdings, 'たかし', { fields })), [
    'タカハシ食品',
  ]);
});

test('部分一致がサブシーケンス一致より上位に並ぶ', () => {
  const items = ['タカハシ食品', 'タカ食品ハシ'];
  const results = fuzzySearch(items, 'たかはし');
  assert.equal(results[0].item, 'タカハシ食品');
  assert.ok(results[0].score > results[1].score);
});

test('複数語AND: 証券会社と口座区分で絞れる', () => {
  assert.deepEqual(names(fuzzySearch(holdings, '楽天 nisa', { fields })), [
    'タカハシ食品',
  ]);
  assert.deepEqual(
    names(fuzzySearch(holdings, '投資信託', { fields })).sort(),
    ['ダミーREIT', 'ダミー世界株式ファンド'].sort(),
  );
});

test('空クエリは全件を元の順序で返し、0件は空配列', () => {
  assert.deepEqual(names(fuzzySearch(holdings, '', { fields })), [
    'ダミー高配当株A',
    'ダミー世界株式ファンド',
    'タカハシ食品',
    'ダミーREIT',
  ]);
  assert.deepEqual(fuzzySearch(holdings, '存在しない銘柄xyz', { fields }), []);
  assert.equal(fuzzyScore('', '何でも'), 0);
  assert.equal(fuzzyScore('xyz', 'タカハシ食品'), null);
});

test('記号だけの検索語は全件ヒットせず0件になる', () => {
  assert.deepEqual(fuzzySearch(holdings, '・', { fields }), []);
  assert.deepEqual(fuzzySearch(holdings, '-', { fields }), []);
  assert.deepEqual(fuzzySearch(holdings, ' ・ - ', { fields }), []);
  assert.equal(fuzzyScore('・', 'ダミー高配当株A'), null);
  assert.equal(fuzzyScore('-', 'ダミー高配当株A'), null);
  // 空・空白だけは従来どおり全件一致
  assert.equal(fuzzySearch(holdings, '   ', { fields }).length, holdings.length);
  assert.equal(fuzzyScore('   ', '何でも'), 0);
  // 記号と検索語が混ざる場合は検索語で当たる
  assert.deepEqual(names(fuzzySearch(holdings, '楽天 ・', { fields })).sort(), [
    'タカハシ食品',
    'ダミー高配当株A',
  ].sort());
});

test('項目境界をまたいだ一致はしないが、複数語ANDは項目をまたげる', () => {
  // 銘柄名末尾の A とコード先頭の 1 をつないだ A1 は当たらない
  assert.deepEqual(fuzzySearch(holdings, 'A1', { fields }), []);
  assert.deepEqual(fuzzySearch(holdings, 'A1234', { fields }), []);
  // 項目内の一致は従来どおり当たる
  assert.deepEqual(names(fuzzySearch(holdings, '株A', { fields })), [
    'ダミー高配当株A',
  ]);
  assert.deepEqual(names(fuzzySearch(holdings, '1234', { fields })), [
    'ダミー高配当株A',
  ]);
  // 複数語は語ごとに別項目（証券会社・口座区分）へ一致できる
  assert.deepEqual(names(fuzzySearch(holdings, '楽天 nisa', { fields })), [
    'タカハシ食品',
  ]);
  assert.deepEqual(names(fuzzySearch(holdings, '高配当 1234', { fields })), [
    'ダミー高配当株A',
  ]);
});
