import assert from 'node:assert/strict';
import { badgeCount, normalizeOrder, sortOpenItems, stateTag } from './openItemsFloat.js';

const it = (seq, key, extra = {}) => ({ seq, key, title: key, state: 'unchanged', link: '', stale: false, neverVerified: false, ...extra });

// 徽标计数：attention 只算「变了 / 单已合该清」，all 算全部
const items = [
  it(1, 'a', { state: 'changed' }),
  it(2, 'b', { state: 'changed', link: 'readyToClear' }),
  it(3, 'c', { state: 'unchanged' }),
  it(4, 'd', { state: 'unverifiable' }),
];
assert.equal(badgeCount(items, 'attention'), 2);
assert.equal(badgeCount(items, 'all'), 4);
assert.equal(badgeCount([], 'all'), 0);
assert.equal(badgeCount(null, 'attention'), 0);

// 顺序归一：保留 order 里仍存在的 key（按 order），新条目按 seq 追加，重复 key 去重
assert.deepEqual(normalizeOrder(items, ['c', 'gone', 'a']), ['c', 'a', 'b', 'd']);
assert.deepEqual(normalizeOrder(items, []), ['a', 'b', 'c', 'd']);
assert.deepEqual(normalizeOrder(items, ['c', 'c']), ['c', 'a', 'b', 'd']);

// auto 排序：changed/readyToClear > stale > neverVerified > 其余；同档按 seq
const mixed = [
  it(4, 'plain', { state: 'unchanged' }),
  it(3, 'never', { neverVerified: true }),
  it(2, 'stale', { stale: true, neverVerified: true }),
  it(1, 'changed', { state: 'changed' }),
  it(0, 'ready', { state: 'changed', link: 'readyToClear' }),
];
assert.deepEqual(sortOpenItems(mixed, 'auto').map((x) => x.key), ['ready', 'changed', 'stale', 'never', 'plain']);

// manual 排序：完全按 order；order 里没出现的排在后面（按 seq）
assert.deepEqual(sortOpenItems(mixed, 'manual', ['never', 'plain']).map((x) => x.key), ['never', 'plain', 'ready', 'changed', 'stale']);
assert.deepEqual(sortOpenItems(mixed, 'manual').map((x) => x.key), ['ready', 'changed', 'stale', 'never', 'plain']);

// 状态标签优先级：单已合 > 变了 > 挂久 > 未核 > 核不了 > 没变化
assert.equal(stateTag({ state: 'changed', link: 'readyToClear', stale: true }).label, '单已合 · 该清');
assert.equal(stateTag({ state: 'changed', stale: true }).label, '变了');
assert.equal(stateTag({ stale: true, neverVerified: true }).label, '挂久了');
assert.equal(stateTag({ neverVerified: true }).label, '未核');
assert.equal(stateTag({ state: 'unverifiable' }).label, '核不了');
assert.equal(stateTag({ state: 'unchanged' }).label, '没变化');
assert.equal(stateTag(null).label, '没变化');

console.log('openItemsFloat.test: OK');
