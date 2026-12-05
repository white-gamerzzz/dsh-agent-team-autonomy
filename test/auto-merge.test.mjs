// #86：审校 PASS 后自动走合并闸（人只在闸失败时介入）。
// 钉住：PASS → 真合并转 DONE 并拆副本；APPROVAL_REQUIRED 不自动放行；失败落 reviewNote 不静默；
// autoMerge:false 不合并；落地序列只有 landMerge 一份实现（tools.js 里不再直接拆副本）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { autoMergeAfterPass } from '../lib/index.js';
import { recordReview } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { runCommand as rc } from '../lib/runner.js';

/** 真 git 仓库 + 副本（照 merge-test-gate 的做法，git 走真 runner）；副本在 repo 外，免得被漂移闸当未跟踪文件。 */
async function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-automerge-${label}-`));
  const g = async (cmd, cwd = repo) => {
    const r = await rc(`git -C "${cwd}" ${cmd}`, { cwd, timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-86 "${wt}"`);
  // 副本里真改一个文件并提交（合并只认 commit）。
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g('add -A', wt);
  await g('-c user.name=t -c user.email=t@t commit -q -m change', wt);
  await upsertIssue(repo, { id: '86', title: '自动合并', status: 'REVIEW', worktree: wt, write_scope: ['**'] });
  return { repo, wt, g };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

const headOf = async (g) => String((await g('rev-parse HEAD')).stdout ?? '').trim();

test('① PASS → 真合并：主干出现该提交、转 DONE、副本目录没了', async () => {
  const { repo, wt, g } = await makeRepo('pass');
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'VERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
    assert.equal(res.ok, true, `应自动合并：${JSON.stringify(res)}`);
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '改动已落地主干');
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'DONE', `应转 DONE：${row.status}`);
    assert.equal(existsSync(wt), false, '副本目录已拆');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /审校 PASS，已自动合并/, '进度里留了自动合并一行');
  } finally {
    cleanup(repo);
  }
});

test('② APPROVAL_REQUIRED 不重试：停在 APPROVING、reviewNote 指向人工放行、主干无新提交', async () => {
  const { repo, g } = await makeRepo('approve');
  try {
    const before = await headOf(g);
    await recordReview(repo, '86', {
      verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer',
      report: '| 级别 | 文件 | 说明 |\n| 高 | src.txt | 泄漏 |\nVERDICT: PASS',
    });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
    assert.equal(res.code, 'APPROVAL_REQUIRED', `应停在人工放行：${JSON.stringify(res)}`);
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'APPROVING', `应停在 APPROVING：${row.status}`);
    assert.match(String(row.reviewNote ?? ''), /人工放行/, `reviewNote 应指向人工放行：${row.reviewNote}`);
    assert.equal(await headOf(g), before, '自动路径不许自己 approve 落地');
  } finally {
    cleanup(repo);
  }
});

test('③ 失败不静默：主目录有未提交改动 → USER_DRIFT 写进 reviewNote、状态仍 REVIEW', async () => {
  const { repo } = await makeRepo('drift');
  try {
    writeFileSync(join(repo, 'dirty.txt'), '手改\n');
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'VERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
    assert.equal(res.code, 'USER_DRIFT', `应被漂移闸拦住：${JSON.stringify(res)}`);
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', `状态仍是 REVIEW：${row.status}`);
    assert.match(String(row.reviewNote ?? ''), /自动合并未执行（USER_DRIFT）/, `reviewNote 应说明原因：${row.reviewNote}`);
  } finally {
    cleanup(repo);
  }
});

test('④ autoMerge:false 不合并：主干没有新提交、reviewNote 不提自动合并', async () => {
  const { repo, g } = await makeRepo('off');
  try {
    const before = await headOf(g);
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'VERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc, enabled: false });
    assert.equal(res.skipped, true, '开关关掉直接跳过');
    assert.equal(await headOf(g), before, '主干没有新提交');
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', '状态没被自动改成 DONE');
    assert.doesNotMatch(String(row.reviewNote ?? ''), /自动合并/, 'reviewNote 不提自动合并');
  } finally {
    cleanup(repo);
  }
});

test('⑤ landMerge 单一实现：tools.js 不再自己拆副本', () => {
  const src = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /cleanupWorkspace\(/, '合并善后不许在 tools.js 里再抄一份');
  assert.match(src, /landMerge\(/, 'tools.js 的合并成功分支应走 landMerge');
});
