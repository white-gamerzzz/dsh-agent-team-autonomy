import assert from 'node:assert/strict';
import { badgeCount, floatState, initialCollapsed, normalizeOrder, shouldStartDrag, sortOpenItems, stateTag } from './openItemsFloat.js';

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

// 收起/展开显隐口径：回归「点收起后图标被自己藏掉、只能刷新才回来」
assert.deepEqual(floatState(true, true), { collapsed: true, win: 'none', icon: 'grid' });
assert.deepEqual(floatState(false, true), { collapsed: false, win: 'block', icon: 'none' });
assert.deepEqual(floatState(true, false), { collapsed: true, win: 'none', icon: 'none' });
// 一步收起：从展开态进收起态，图标必须可见（旧实现先算显隐再改状态 → icon none）
assert.equal(floatState(true, true).icon, 'grid');
// 展开回去窗口可见、图标让位
assert.equal(floatState(false, true).win, 'block');

// 初始收起态以 autostart 为准：设置开=展开，关/缺省=只留图标（不看上次存的 collapsed）
assert.equal(initialCollapsed({ todoFloat: { autostart: true } }), false);
assert.equal(initialCollapsed({ todoFloat: { autostart: false } }), true);
assert.equal(initialCollapsed({}), true);
assert.equal(initialCollapsed(null), true);

// 拖动阈值：4px 内算单击（不克隆 ghost），超过才进拖动
assert.equal(shouldStartDrag(0, 0), false);
assert.equal(shouldStartDrag(3, 1), false);
assert.equal(shouldStartDrag(2, 2), false);
assert.equal(shouldStartDrag(4, 1), true);
assert.equal(shouldStartDrag(-5, 0), true);

console.log('openItemsFloat.test: OK');
