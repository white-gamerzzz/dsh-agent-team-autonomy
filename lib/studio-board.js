/**
 * 项目板：把「分活」从点对点投递改成「谁醒着谁认领」。
 *
 * 信使是瓶颈 —— 每一单都要有人记得投给谁。板子上写着「哪些单没人接」，
 * 主管每次开工前从锚点里看见（live.json 的 open 行），自己 claim。
 *
 * 认领只改 owner，不推进状态：真正开工仍然是 dispatch。这样认领是可逆的、
 * 不产生会话、也不会把单锁死。
 */
import { loadIssues, saveIssues, appendProgress } from './studio-store.js';

const str = (v) => String(v ?? '').trim();

/**
 * 认领一单。CAS 语义：传了 expect（issue.updatedAt）就必须对得上，
 * 避免两个主管同时看见同一行都认领成功。
 * @returns {{ok:true, issue:object}|{ok:false, code:string, message:string, issue?:object}}
 */
export async function claimIssue(repoRoot, { id, by, expect } = {}, now = new Date()) {
  const issueId = str(id);
  const owner = str(by);
  if (!issueId) return { ok: false, code: 'MISSING_ID', message: '要认领哪一单（id）。' };
  if (!owner) return { ok: false, code: 'MISSING_BY', message: '谁认领（by）。' };

  const data = await loadIssues(repoRoot);
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const issue = issues.find((i) => str(i.id) === issueId);
  if (!issue) return { ok: false, code: 'NOT_FOUND', message: `没有 #${issueId} 这一单。` };

  const status = str(issue.status).toUpperCase();
  if (status !== 'READY') {
    return { ok: false, code: 'NOT_READY', message: `#${issueId} 现在是 ${status || '未知'}，只有 READY 能认领。`, issue };
  }
  const current = str(issue.owner);
  if (current && current !== owner) {
    return { ok: false, code: 'ALREADY_CLAIMED', message: `#${issueId} 已被 ${current} 认领。`, issue };
  }
  if (expect && str(issue.updatedAt) !== str(expect)) {
    return { ok: false, code: 'STALE', message: `#${issueId} 在你看见之后变过（updatedAt=${issue.updatedAt}），重新看一眼再认领。`, issue };
  }

  issue.owner = owner;
  issue.claimedAt = now.toISOString();
  issue.updatedAt = now.toISOString();
  await saveIssues(repoRoot, data);
  await appendProgress(repoRoot, issueId, `认领：${owner}`);
  return { ok: true, issue };
}

/** 放手（认领错了/不干了）。不清 owner 之外的一切。 */
export async function releaseIssue(repoRoot, { id, by } = {}, now = new Date()) {
  const issueId = str(id);
  const owner = str(by);
  const data = await loadIssues(repoRoot);
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const issue = issues.find((i) => str(i.id) === issueId);
  if (!issue) return { ok: false, code: 'NOT_FOUND', message: `没有 #${issueId} 这一单。` };
  if (owner && str(issue.owner) && str(issue.owner) !== owner) {
    return { ok: false, code: 'NOT_OWNER', message: `#${issueId} 是 ${issue.owner} 认领的，${owner} 放不了手。` };
  }
  delete issue.owner;
  delete issue.claimedAt;
  issue.updatedAt = now.toISOString();
  await saveIssues(repoRoot, data);
  await appendProgress(repoRoot, issueId, `放手：${owner || '（无主）'}`);
  return { ok: true, issue };
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-board.js
if (process.argv[1] && process.argv[1].endsWith('studio-board.js')) {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const assert = (await import('node:assert/strict')).default;
  const root = mkdtempSync(join(tmpdir(), 'cs-board-'));
  const seed = { issues: [{ id: '7', status: 'READY', updatedAt: '2026-01-01T00:00:00.000Z' }, { id: '8', status: 'DONE' }] };
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(join(root, '.code-studio'), { recursive: true });
  await writeFile(join(root, '.code-studio', 'issues.json'), JSON.stringify(seed), 'utf8');

  assert.equal((await claimIssue(root, {})).code, 'MISSING_ID');
  assert.equal((await claimIssue(root, { id: '7' })).code, 'MISSING_BY');
  assert.equal((await claimIssue(root, { id: '9', by: 'a' })).code, 'NOT_FOUND');
  assert.equal((await claimIssue(root, { id: '8', by: 'a' })).code, 'NOT_READY');
  assert.equal((await claimIssue(root, { id: '7', by: 'a', expect: 'stale' })).code, 'STALE');

  const got = await claimIssue(root, { id: '7', by: 'a' });
  assert.equal(got.ok, true);
  assert.equal(got.issue.owner, 'a');
  // 同一人再认领一次是幂等的；别人认领被拒
  assert.equal((await claimIssue(root, { id: '7', by: 'a' })).ok, true);
  assert.equal((await claimIssue(root, { id: '7', by: 'b' })).code, 'ALREADY_CLAIMED');
  assert.equal((await releaseIssue(root, { id: '7', by: 'b' })).code, 'NOT_OWNER');
  assert.equal((await releaseIssue(root, { id: '7', by: 'a' })).ok, true);

  const after = await loadIssues(root);
  assert.equal(after.issues.find((i) => i.id === '7').owner, undefined);
  assert.ok(after.issues.find((i) => i.id === '7').progress.some((p) => String(p.text).includes('放手')));
  console.log('studio-board: demo OK');
}
