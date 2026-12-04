// #67：regress op —— 从老单一键开回归单。
// 钉住：写域/标签照抄老单、title 前缀【回归】#<老单号>、body 四段、git 拿不到 merge commit 不抛、
// 老单不存在 → NO_ISSUE 且不写台账。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTools } from '../lib/tools.js';
import { upsertIssue, getIssue, loadIssues, saveIssues } from '../lib/studio-store.js';

// 假 git：regress 取 merge commit 的那条 log。
// 命令串必须锚定 —— --grep 是正则子串匹配，不锚 `#6` 会撞 `#60-#69`，所以这里断言入参。
const seenCommands = [];
function makeContext(dir) {
  seenCommands.length = 0;
  const tools = createTools({
    workDir: () => dir,
    runCommand: async (command) => {
      seenCommands.push(command);
      return {
        command,
        code: 0,
        signal: null,
        timedOut: false,
        stdout: '16d36a4 merge issue-64\n',
        stderr: '',
      };
    },
    config: {},
  });
  return { opRegistry: tools.opRegistry, exec: { agent: { agentName: 'test-agent' } } };
}

test('regress：从老单继承写域/标签，body 四段，落 READY 新单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'regress-op-'));
  try {
    await upsertIssue(dir, {
      id: '64',
      title: 'BH 绑定能力接线',
      status: 'DONE',
      report: '返工完成，已落 REVIEW。'.repeat(60),
      write_scope: ['lib/**'],
      folders: ['lib'],
      tags: ['studio'],
    });
    const { opRegistry, exec } = makeContext(dir);
    // 分配器走 seq：老台账 seq 已推进到 64。
    await saveIssues(dir, { ...(await loadIssues(dir)), seq: 64 });
    const res = await opRegistry.run(
      'regress',
      { work: dir, from: '64', title: '绑定后标题前缀又丢了', note: '合并后再派同类单，标题不再带项目前缀' },
      { dir, exec },
    );
    assert.equal(res.ok, true, `regress 应成功：${res.text ?? ''}`);
    const created = await getIssue(dir, '65');
    assert.ok(created, '新单 #65 应存在');
    assert.equal(created.status, 'READY');
    assert.ok(created.title.startsWith('【回归】#64'), `title 应以【回归】#64 开头：${created.title}`);
    assert.ok(created.title.includes('BH 绑定能力接线'), `title 应保留老单标题：${created.title}`);
    assert.ok(created.title.includes('：绑定后标题前缀又丢了'), `title 应拼上本次症状：${created.title}`);
    assert.ok(
      seenCommands.some((cmd) => cmd.includes('--grep="^merge issue-64$"')),
      `grep 必须按整行锚定，实际命令：${seenCommands.join(' | ')}`,
    );
    assert.deepEqual(created.write_scope, ['lib/**']);
    assert.deepEqual(created.folders, ['lib']);
    assert.deepEqual(new Set(created.tags), new Set(['回归', 'studio']));
    assert.ok(created.body.includes('来源：#64 BH 绑定能力接线'), created.body);
    assert.ok(created.body.includes('merge commit：16d36a4 merge issue-64'), created.body);
    assert.ok(created.body.includes('原单报告：'), created.body);
    assert.ok(created.body.includes('复现：合并后再派同类单'), created.body);
    // report 里给出下一步 submit 指令
    assert.ok(res.text.includes('#65'), res.text);
    assert.ok(res.text.includes('op:"submit"'), res.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regress：新单号跳过 tombstone 并推进 seq（不复活已删号）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'regress-op-tombstone-'));
  try {
    await saveIssues(dir, {
      seq: 64,
      tombstones: ['65'],
      issues: [{ id: '64', title: '老单', status: 'DONE' }],
    });
    const { opRegistry, exec } = makeContext(dir);
    const res = await opRegistry.run('regress', { work: dir, from: '64' }, { dir, exec });
    assert.equal(res.ok, true, `regress 应成功：${res.text ?? ''}`);
    const created = await getIssue(dir, '66');
    assert.ok(created, '新单号应为 66（65 在 tombstone 里），实际台账无效');
    assert.equal(await getIssue(dir, '65'), undefined, '不得复活已删号 65');
    assert.equal((await loadIssues(dir)).seq, 66, 'seq 应随分配落盘');
    assert.ok(created.title.startsWith('【回归】#64 老单'), created.title);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regress：老单不存在 → NO_ISSUE，不写台账', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'regress-op-missing-'));
  try {
    const { opRegistry, exec } = makeContext(dir);
    const res = await opRegistry.run('regress', { work: dir, from: '999' }, { dir, exec });
    assert.equal(res.ok, false);
    assert.equal(res.data?.code, 'NO_ISSUE');
    assert.ok(res.text.includes('999'), res.text);
    const { issues } = await loadIssues(dir);
    assert.equal(issues.length, 0, '不应写出任何新单');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
