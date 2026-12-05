/**
 * #88：干净副本 ≠ 可拆。成果在分支上时，拆目录 + `branch -D` 会把它变成孤儿提交；
 * 分支被删后 `ensureWorktree` 又从当前 HEAD 静默开一份空副本 —— 审校就审到空 diff。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanupWorkspace, ensureWorktree, unmergedCount } from '../lib/studio-dispatch.js';
import { upsertIssue } from '../lib/studio-store.js';

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (args, cwd) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], cwd);

/** 仓库 + 一条 issue-<id> 分支的副本，分支上有一个未合并提交（副本本身干净）。 */
function makeRepo(prefix, id) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(['init', '-q'], dir);
  // 主干固定叫 main：unmergedCount 先探 main，测试不依赖跑测机器的 init.defaultBranch。
  const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
  if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  git(['add', '-A'], dir);
  commit(['commit', '-q', '-m', 'base'], dir);
  const wt = join(dir, '..', `${dir.split(/[\\/]/).pop()}-wt`);
  git(['worktree', 'add', '-q', '-b', `issue-${id}`, wt], dir);
  writeFileSync(join(wt, 'work.txt'), 'THE WORK\n');
  git(['add', '-A'], wt);
  commit(['commit', '-q', '-m', 'the work'], wt);
  return { dir, wt };
}

test('① 干净副本 + 分支上有未合并提交 → WORKTREE_UNMERGED，目录与分支都不动', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-', '90');
  try {
    await upsertIssue(dir, { id: '90', title: 'x', worktree: wt });
    const res = await cleanupWorkspace({ issue: { id: '90', worktree: wt }, dir, runCommand: rc });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_UNMERGED');
    assert.match(res.reason, /1 个提交/);
    assert.ok(existsSync(wt), '副本目录不动');
    assert.match(git(['branch', '--list', 'issue-90'], dir), /issue-90/, '分支不动');
    assert.equal(await unmergedCount(dir, '90', rc), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('② force:true 是人工确认丢弃：副本与分支都拆掉', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-force-', '91');
  try {
    await upsertIssue(dir, { id: '91', title: 'x', worktree: wt });
    const res = await cleanupWorkspace({ issue: { id: '91', worktree: wt }, dir, runCommand: rc, force: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(!existsSync(wt), '副本拆掉');
    assert.equal(git(['branch', '--list', 'issue-91'], dir).trim(), '', '分支删掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('③ removeWorktree 单独调用时保留未合并分支并回报 branchKept', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-rw-', '92');
  try {
    const { removeWorktree } = await import('../lib/studio-dispatch.js');
    const res = await removeWorktree({ worktree: wt, branch: 'issue-92', repoRoot: dir, runCommand: rc });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchKept, 'issue-92');
    assert.ok(!existsSync(wt), '目录拆掉');
    assert.match(git(['branch', '--list', 'issue-92'], dir), /issue-92/, '分支保留（成果还在这）');
    assert.equal(git(['rev-list', '--count', 'main..issue-92'], dir).trim(), '1', '提交仍在分支上可达');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('④ 分支曾经存在（台账有痕迹）→ ensureWorktree 拒，不静默开空副本', async () => {
  const { dir, wt } = makeRepo('cs-branch-gone-', '93');
  try {
    await upsertIssue(dir, { id: '93', title: 'x', worktree: wt, progress: ['commit abc：改完了'] });
    // 模拟 #86：副本被当"干净"拆掉，分支也删了
    await cleanupWorkspace({ issue: { id: '93', worktree: wt }, dir, runCommand: rc, force: true });
    assert.equal(git(['branch', '--list', 'issue-93'], dir).trim(), '', '前置：分支确实没了');
    const res = await ensureWorktree(dir, '93', rc, { reuseIfExists: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_BRANCH_GONE');
    assert.match(res.reason, /孤儿/);
    assert.match(res.reason, /reflog/);
    assert.ok(!existsSync(join(dir, '.coordinate', 'worktrees', 'issue-93')), '没有新建空副本');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑤ 全新单（无痕迹）照旧 add -b；unmergedCount 判不了时保持原行为', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-fresh-'));
  try {
    git(['init', '-q'], dir);
    const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
    if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
    writeFileSync(join(dir, 'f.txt'), 'BASE\n');
    git(['add', '-A'], dir);
    commit(['commit', '-q', '-m', 'base'], dir);

    const fresh = await ensureWorktree(dir, '94', rc, { reuseIfExists: true });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.match(git(['branch', '--list', 'issue-94'], dir), /issue-94/, '新单正常建分支');

    // 判不了：分支在，但 main/master 都探不到 → null，不是 0，也不是抛出
    const fake = async (cmd) => {
      if (/rev-parse --verify --quiet "refs\/heads\/issue-95"/.test(cmd)) return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: 'nope' };
    };
    assert.equal(await unmergedCount('/repo-nowhere', '95', fake), null, '判不了返 null');
    const legacy = await cleanupWorkspace({ issue: { id: '95', worktree: join(tmpdir(), 'cs-nope-95') }, dir: '/repo-nowhere', runCommand: fake });
    assert.equal(legacy.ok, true, '判不了时不动现有清理路径：' + JSON.stringify(legacy));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


/** 真的执行器（lib/runner.js）：命令走 shell，引号语义与生产一致。 */
import { runCommand as rc } from '../lib/runner.js';