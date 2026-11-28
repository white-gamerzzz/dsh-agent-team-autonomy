import assert from 'node:assert/strict';
import { closeHostModal, createHostModalState, lockHost, openHostModal, release } from './hostModal.js';

const state = createHostModalState(null);
const a = {};
const b = {};
assert.equal(openHostModal(state, a).first, true);
assert.equal(openHostModal(state, a).first, false);
assert.equal(openHostModal(state, b).first, false);
assert.equal(state.openCount, 3);
assert.equal(closeHostModal(state, a).last, false);
assert.equal(closeHostModal(state, a, true).last, false);
assert.equal(state.frames.has(a), false);
assert.equal(state.openCount, 1);
assert.equal(closeHostModal(state, a, true).last, false);
assert.equal(closeHostModal(state, b).last, true);
assert.equal(state.openCount, 0);
assert.equal(state.frames.size, 0);
assert.equal(openHostModal(state, a).first, true);
assert.equal(closeHostModal(state, a).last, true);

function inlineStyle(initial = {}) {
  const values = new Map();
  const set = (name, value) => {
    values.set(name, value);
    if (name === 'overflow') {
      values.set('overflow-x', value);
      values.set('overflow-y', value);
    }
  };
  for (const [name, value] of Object.entries(initial)) set(name, value);
  return {
    getPropertyValue: (name) => values.get(name) || '',
    getPropertyPriority: () => '',
    setProperty: set,
    removeProperty(name) {
      values.delete(name);
      if (name === 'overflow') {
        values.delete('overflow-x');
        values.delete('overflow-y');
      }
    },
  };
}

const html = { style: inlineStyle({ 'overflow-y': 'scroll', 'padding-right': '7px' }), clientWidth: 100 };
const body = { style: inlineStyle({ 'overflow-x': 'clip' }), children: [], scrollHeight: 0, clientHeight: 0 };
const host = {
  document: { documentElement: html, body, scrollingElement: html, activeElement: { isConnected: false } },
  innerWidth: 100,
  getComputedStyle: (el) => ({
    overflowY: el.style.getPropertyValue('overflow-y') || 'visible',
    paddingRight: el.style.getPropertyValue('padding-right') || '0px',
  }),
  requestAnimationFrame: (callback) => callback(),
};
const hostState = createHostModalState(host);
openHostModal(hostState, a);
hostState.saved = lockHost(hostState);
assert.equal(html.style.getPropertyValue('overflow'), 'hidden');
assert.equal(html.style.getPropertyValue('overflow-x'), 'hidden');
assert.equal(html.style.getPropertyValue('overflow-y'), 'hidden');
release(hostState, a, true);
assert.equal(html.style.getPropertyValue('overflow'), '');
assert.equal(html.style.getPropertyValue('overflow-x'), '');
assert.equal(html.style.getPropertyValue('overflow-y'), 'scroll');
assert.equal(html.style.getPropertyValue('padding-right'), '7px');
assert.equal(body.style.getPropertyValue('overflow'), '');
assert.equal(body.style.getPropertyValue('overflow-x'), 'clip');
assert.equal(body.style.getPropertyValue('overflow-y'), '');
console.log('hostModal state: stack counts and exact overflow restoration OK');
