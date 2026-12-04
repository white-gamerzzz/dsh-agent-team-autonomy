// 未登记会话（Bot 那种 botharness-<uuid>）的判定矩阵：它们既不是副本会话，也不是「主 Agent」，
// 但走的是同一条 R2 路径。这里钉住行为，免得将来加登记逻辑时把 Bot 从闸里漏掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolGate } from '../lib/studio-tool-gate.js';

const BOT = { session: { header: { id: 'botharness-82d03e76-2cb5-453d-8b03-a436eaa9ed13' } } };

function makeGate(issues) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-bot-'));
  mkdirSync(join(dir, '.coordinate'));
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => [tmpdir()],
  });
  const run = (name, args) => handler({ name, arguments: args, agent: BOT }, () => ({ kind: 'allow' }));
  return { dir, run };
}

test('仓库内代码且没有在飞单 → deny', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('edit', { file_path: join(dir, 'lib/a.js') });
  assert.equal(out.kind, 'deny');
  assert.match(out.reason, /不直接改|没有在飞单认领/);
});

test('仓库内在飞单写域内 → deny，理由点名单号', async () => {
  const { dir, run } = makeGate([{ id: '42', title: '改闸', status: 'RUNNING', write_scope: ['lib/**'] }]);
  const out = await run('write', { file_path: join(dir, 'lib/deep/a.js'), content: '' });
  assert.equal(out.kind, 'deny');
  assert.match(out.reason, /#42/);
});

test('文档 → allow', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('edit', { file_path: join(dir, 'docs/x.md') });
  assert.notEqual(out.kind, 'deny');
});

test('台账目录 → allow', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('write', { file_path: join(dir, '.coordinate/live.json'), content: '{}' });
  assert.notEqual(out.kind, 'deny');
});

test('仓库外路径 → allow', async () => {
  const { run } = makeGate([]);
  const out = await run('edit', { file_path: 'C:/elsewhere/x.txt' });
  assert.notEqual(out.kind, 'deny');
});
