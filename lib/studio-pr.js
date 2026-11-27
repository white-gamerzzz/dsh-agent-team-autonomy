/**
 * Studio PR —— 用本机 gh CLI 把某个 issue 的改动提成 Pull Request（「B」这条路）。
 *
 * 设计取舍（ponytail）：插件**不存任何 GitHub 凭据**。登录由用户在本机
 * `gh auth login` 完成，凭据留在 gh 自己的 hosts.yml 里，插件只调用 gh。
 * 所有 git/gh 命令走 runner.runCommand；不可信参数使用 argv，不经过 shell。
 *
 * 不做的事（有意留白，别在这里加）：
 *   - 不自动解冲突、不自动推 main（冲突就让 git push 自己失败，人来看）
 *   - 不写 diff/合并引擎；分支与提交交给 git
 *   - PR 列表用于幂等预查；创建后的身份按 number 用 gh JSON 回读
 */

import { runCommand } from './runner.js';
import { fetchPrByNumber } from './studio-github.js';
import { upsertIssue } from './studio-store.js';

export const DEFAULT_BASE = 'main';
export const PR_BRANCH_PREFIX = 'issue/';

/** 收尾一行，避免把整段 git 输出糊到报告里。 */
function tail(text, limit = 800) {
  return String(text ?? '').trim().slice(-limit);
}

/**
 * 决定 PR 该在哪个目录跑：issue 的 worktree → 仓库根。
 * 子 Agent 的改动落在 worktree 里；在仓库根跑会推空分支或带上主工作树的脏改动。
 * @param {{dir:string, issue?:object}} opts
 */
export function resolvePrDir(opts = {}) {
  const issue = opts.issue ?? {};
  return String(issue.worktree || opts.dir || '');
}

/** 解析 `git status --porcelain` 输出为改动文件路径数组。 */
export function parsePorcelain(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/^..\s+/, '').trim())
    .filter(Boolean);
}

/** 默认命令通道：字符串兼容旧调用，argv 用于不可信参数。 */
function shell(dir) {
  return (command, opts) => runCommand(command, { cwd: dir, timeoutMs: 180000, ...(opts ?? {}) });
}

export async function persistPrIdentity(dir, issue, result, store = upsertIssue) {
  return store(dir, {
    id: String(issue.id), status: 'REVIEW', executionStatus: 'REVIEW',
    prUrl: result.url, prBranch: result.branch, prNumber: result.prNumber, prId: result.prId,
    prAttempt: Number(issue.attempt) || 1, headSha: result.headSha, baseBranch: result.baseBranch,
  });
}

/** 只有清理成功（含目录已不存在）才清掉副本指针，失败留作人工现场。 */
export async function clearCleanedWorkspace(dir, issue, cleaned, store = upsertIssue) {
  if (!cleaned?.ok) return null;
  return store(dir, { id: String(issue.id), worktree: '' });
}

/** gh 是否已登录。返回 { ok, text }。 */
export async function ghAuthStatus(run) {
  const r = await run(['gh', 'auth', 'status']);
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { ok: r.code === 0, text };
}

const PR_JSON_FIELDS = 'id,number,state,url,headRefName,headRefOid,headRepository,headRepositoryOwner,baseRefName,isDraft,mergedAt,mergeCommit';

function prIdentity(pr) {
  const prNumber = String(pr?.number ?? '').trim();
  const prId = String(pr?.id ?? '').trim();
  const url = String(pr?.url ?? '').trim();
  const headSha = String(pr?.headRefOid ?? '').trim();
  const baseBranch = String(pr?.baseRefName ?? '').trim();
  const branch = String(pr?.headRefName ?? '').trim();
  if (!prNumber || !prId || !url || !headSha || !baseBranch || !branch) return null;
  return {
    ok: true, branch, prNumber, prId, url, headSha, baseBranch,
    state: String(pr.state ?? ''), mergedAt: pr.mergedAt ?? null,
    mergeCommit: pr.mergeCommit?.oid ?? pr.mergeCommit ?? null,
    baseRepo: String(pr.baseRepo ?? pr.baseRepository?.nameWithOwner ?? ''),
    headRepository: pr.headRepository?.name ?? '', headRepositoryOwner: pr.headRepositoryOwner?.login ?? '',
  };
}

function matchingPr(pr, { base, branch, headOwner }) {
  if (String(pr?.baseRefName ?? '') !== base || String(pr?.headRefName ?? '') !== branch) return false;
  return !headOwner || String(pr?.headRepositoryOwner?.login ?? '').toLowerCase() === headOwner.toLowerCase();
}

async function listHeadPrs(run, { prRepo, base, branch, headOwner }) {
  const command = ['gh', 'pr', 'list', '--state', 'all', '--head', branch];
  if (prRepo) command.push('--repo', prRepo);
  command.push('--json', PR_JSON_FIELDS);
  let result;
  try { result = await run(command); }
  catch (error) { return { ok: false, reason: String(error?.message ?? error) }; }
  if (result.code !== 0) return { ok: false, reason: tail(result.stderr ?? result.stdout) };
  try {
    const rows = JSON.parse(String(result.stdout ?? ''));
    if (!Array.isArray(rows)) throw new Error('not an array');
    return { ok: true, prs: rows.filter((pr) => matchingPr(pr, { base, branch, headOwner })) };
  } catch (error) { return { ok: false, reason: `gh pr list 返回无效 JSON：${error.message}` }; }
}

function isOldAttempt(issue, pr, attempt) {
  const previousAttempt = Number(issue?.prAttempt);
  return issue?.prNumber != null && String(issue.prNumber) === String(pr?.number)
    && Number.isSafeInteger(previousAttempt) && previousAttempt > 0 && previousAttempt !== attempt;
}

function parsePrUrl(value) {
  const match = String(value ?? '').match(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s]*)?/i);
  return match ? { repo: `${match[1]}/${match[2]}`, prNumber: match[3] } : null;
}

async function readCreatedPr(run, dir, parsed, { base, branch, headOwner, headSha }) {
  const fetched = await fetchPrByNumber(parsed.repo, parsed.prNumber, run, { cwd: dir });
  const identity = fetched.ok ? prIdentity(fetched.pr) : null;
  const state = String(fetched.pr?.state ?? '').toUpperCase();
  const owner = String(fetched.pr?.headRepositoryOwner?.login ?? '');
  if (!identity || !owner || identity.headSha !== headSha || identity.baseBranch !== base
    || identity.branch !== branch || (headOwner && owner.toLowerCase() !== headOwner.toLowerCase())
    || !['OPEN', 'MERGED'].includes(state)) {
    return { ok: false, reason: `PR #${parsed.prNumber} 的身份不完整或 repo/owner/base/head/SHA 不匹配：${fetched.reason ?? ''}` };
  }
  return identity;
}

/** 中和正文原有的远程关闭指令；fenced code block 原样保留。 */
function neutralizeCloses(body) {
  let fence = null;
  const eol = String(body ?? '').includes('\r\n') ? '\r\n' : '\n';
  const result = String(body ?? '').split('\n').map((line) => {
    const opening = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)\r?$/);
    const marker = opening?.[1];
    const validMarker = marker && !(marker[0] === '`' && opening[2].includes('`')) ? marker : null;
    if (fence) {
      if (validMarker && validMarker[0] === fence[0] && validMarker.length >= fence.length && !opening[2].trim()) fence = null;
      return line;
    }
    if (validMarker) { fence = validMarker; return line; }
    return line.replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*[:：]?\s*(?=(?:https?:\/\/github\.com\/[^\s]+\/issues\/\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|#\d+|GH-\d+))/gi, 'Related to ');
  }).join('\n');
  return fence ? `${result}${result.endsWith('\n') ? '' : eol}${fence}` : result;
}

export function withGithubCloses(body, githubNumber) {
  const number = String(githubNumber ?? '').trim();
  const text = neutralizeCloses(body);
  return /^\d+$/.test(number) ? `${text.trimEnd()}\n\nCloses #${number}` : text;
}

/**
 * 把 issue 的改动提成 PR；重复调用会认领同 head/base 的 OPEN/MERGED PR。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, branch?:string, url?:string,
 *   prNumber?:string, prId?:string, headSha?:string, baseBranch?:string}>}
 */
export async function createPr(opts) {
  const dir = opts?.dir;
  const issue = opts?.issue ?? {};
  const id = String(issue.id ?? '').trim();
  const run = opts?.run ?? shell(dir);
  const base = String(opts?.base ?? DEFAULT_BASE).trim() || DEFAULT_BASE;
  const branch = `${PR_BRANCH_PREFIX}${id}`;
  const attempt = Number(issue.attempt) || 1;
  const prRepo = String(opts?.prRepo ?? '').trim();
  const prHeadOwner = String(opts?.prHeadOwner ?? '').trim();

  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'createPr 需要 issue.id。' };
  if (!dir) return { ok: false, code: 'NO_DIR', reason: 'createPr 需要仓库目录。' };

  const inside = await run(['git', 'rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) return { ok: false, code: 'NOT_A_REPO', reason: `不是 git 仓库：${tail(inside.stderr ?? inside.stdout)}` };
  const auth = await ghAuthStatus(run);
  if (!auth.ok) {
    return { ok: false, code: 'GH_NOT_AUTHED', reason: 'gh 未登录。请先在本机运行 `gh auth login`（选 github.com，勾选 git 凭据）。', text: auth.text };
  }

  // 推送前先查，旧 attempt 的 OPEN PR 不能被新提交覆盖。
  const lookup = { prRepo, base, branch, headOwner: prHeadOwner };
  const existing = await listHeadPrs(run, lookup);
  if (!existing.ok) return { ok: false, code: 'PR_LOOKUP_FAILED', reason: existing.reason };
  for (const candidate of existing.prs) {
    const state = String(candidate.state ?? '').toUpperCase();
    if (state === 'OPEN' || state === 'MERGED') {
      const identity = prIdentity(candidate);
      if (!identity) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `现有 PR #${candidate.number} 身份不完整，拒绝继续 checkout/push/create。` };
      if (isOldAttempt(issue, candidate, attempt)) {
        if (state === 'OPEN') return { ok: false, code: 'PR_ATTEMPT_CONFLICT', reason: `旧 attempt 的 PR #${candidate.number} 仍 OPEN，请先关闭或人工处理。` };
        continue;
      }
      return identity;
    }
  }

  const cur = (await run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout?.trim() ?? '';
  if (cur !== branch) {
    const co = cur === base || cur === ''
      ? await run(['git', 'checkout', '-b', branch])
      : await run(['git', 'checkout', '-B', branch]);
    if (co.code !== 0) return { ok: false, code: 'CHECKOUT_FAILED', reason: tail(co.stderr ?? co.stdout) };
  }

  const st = await run(['git', 'status', '--porcelain']);
  if (String(st.stdout ?? '').trim()) {
    await run(['git', 'add', '-A']);
    const msg = String(opts?.title ?? issue.title ?? `issue #${id}`);
    const cm = await run(['git', 'commit', '-m', msg]);
    if (cm.code !== 0) return { ok: false, code: 'COMMIT_FAILED', reason: tail(cm.stderr ?? cm.stdout) };
  }

  const push = await run(['git', 'push', '-u', 'origin', branch]);
  if (push.code !== 0) return { ok: false, code: 'PUSH_FAILED', reason: tail(push.stderr ?? push.stdout) };
  const headResult = await run(['git', 'rev-parse', 'HEAD']);
  const headSha = String(headResult.stdout ?? '').trim();
  if (headResult.code !== 0 || !headSha) return { ok: false, code: 'HEAD_SHA_FAILED', reason: tail(headResult.stderr ?? headResult.stdout) || '无法读取 head SHA。' };

  const prTitle = String(opts?.title ?? issue.title ?? `issue #${id}`);
  const rawBody = String(opts?.body ?? issue.body ?? `自动为 issue #${id} 生成的 PR。`);
  const prBody = withGithubCloses(rawBody, issue.githubNumber);
  const headArg = prHeadOwner ? `${prHeadOwner}:${branch}` : branch;
  const command = ['gh', 'pr', 'create', '--base', base, '--head', headArg];
  if (prRepo) command.push('--repo', prRepo);
  command.push('--title', prTitle, '--body', prBody);
  let pr;
  try { pr = await run(command); }
  catch (error) { pr = { code: 1, stderr: String(error?.message ?? error) }; }

  const output = `${pr.stdout ?? ''}\n${pr.stderr ?? ''}`;
  const parsed = parsePrUrl(output);
  if (pr.code !== 0) {
    if (!parsed) return { ok: false, code: 'PR_FAILED', reason: `${tail(output)}\ncreate 失败且输出中没有可回读的 PR URL。`.trim() };
    if (prRepo && parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
      return { ok: false, code: 'PR_FAILED', reason: `create 输出指向其他仓库 ${parsed.repo}，拒绝认领。` };
    }
    const identity = await readCreatedPr(run, dir, parsed, { base, branch, headOwner: prHeadOwner, headSha });
    if (!identity.ok || isOldAttempt(issue, { number: identity.prNumber }, attempt)) {
      return { ok: false, code: 'PR_FAILED', reason: identity.reason ?? `PR #${parsed.prNumber} 属于旧 attempt，拒绝认领。` };
    }
    return identity;
  }

  if (!parsed) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `gh pr create 未返回可识别的 PR URL：${tail(output)}` };
  if (prRepo && parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
    return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `create 输出指向其他仓库 ${parsed.repo}。` };
  }
  const identity = await readCreatedPr(run, dir, parsed, { base, branch, headOwner: prHeadOwner, headSha });
  if (!identity.ok) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: identity.reason };
  return identity;
}

// ---------------------------------------------------------------------------
// 自检：注入假 run，覆盖各种失败与 happy path，不触碰真 git/gh。
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-pr.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-pr demo FAIL: ${msg}`); };

  const commandText = (input) => Array.isArray(input) ? input.join(' ') : input;
  const makeRun = (map) => async (input) => {
    assert(Array.isArray(input), 'studio-pr commands must use argv');
    const command = commandText(input);
    for (const [needle, res] of map) if (command.includes(needle)) return { code: 0, stdout: '', stderr: '', ...res };
    if (command.startsWith('gh pr list')) return { code: 0, stdout: '[]', stderr: '' };
    if (command === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };

  const prJson = (number, branch = 'issue/12', extra = {}) => JSON.stringify({
    id: `PR_${number}`, number, state: 'OPEN', url: `https://github.com/o/n/pull/${number}`,
    headRefName: branch, headRefOid: 'abc123', baseRefName: 'main',
    headRepository: { name: 'n' }, headRepositoryOwner: { login: 'o' }, isDraft: false,
    mergedAt: null, mergeCommit: null, ...extra,
  });

  // 缺 id
  {
    const r = await createPr({ dir: '/x', issue: {}, run: makeRun([]) });
    assert(r.code === 'NO_ISSUE_ID', '缺 id 应返回 NO_ISSUE_ID');
  }
  // 不是 git 仓库
  {
    const r = await createPr({ dir: '/x', issue: { id: 7 }, run: makeRun([['rev-parse --is-inside-work-tree', { code: 128, stderr: 'not a git repo' }]]) });
    assert(r.code === 'NOT_A_REPO', '非仓库应 NOT_A_REPO');
  }
  // gh 未登录
  {
    const r = await createPr({ dir: '/x', issue: { id: 7 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 1, stderr: 'not logged in' }],
    ]) });
    assert(r.code === 'GH_NOT_AUTHED', 'gh 未登录应 GH_NOT_AUTHED');
  }
  // happy path：在 main 上、有改动、推送成功、PR 返回链接
  {
    const r = await createPr({ dir: '/x', issue: { id: 12, title: '修登录' }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0, stdout: 'Logged in' }],
      ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
      ['checkout -b', { code: 0 }],
      ['status --porcelain', { code: 0, stdout: ' M src/auth/login.ts\n' }],
      ['commit -m', { code: 0 }],
      ['push -u origin', { code: 0 }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/42\n' }],
      ['gh pr view 42', { code: 0, stdout: prJson(42) }],
    ]) });
    assert(r.ok === true, 'happy path 应 ok');
    assert(r.branch === 'issue/12', '分支名应为 issue/12');
    assert(r.url === 'https://github.com/o/n/pull/42', '应抓到 PR 链接');
    assert(r.prNumber === '42', 'PR number persisted for later reads');
    assert(r.prId === 'PR_42' && r.headSha === 'abc123' && r.baseBranch === 'main', 'complete PR identity');
  }
  // 推送失败
  {
    const r = await createPr({ dir: '/x', issue: { id: 9 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
      ['checkout -b', { code: 0 }],
      ['status --porcelain', { code: 0, stdout: '' }],
      ['push -u origin', { code: 1, stderr: 'rejected' }],
    ]) });
    assert(r.code === 'PUSH_FAILED', '推送失败应 PUSH_FAILED');
  }

  // resolvePrDir：issue.worktree 优先 → 仓库根
  {
    assert(resolvePrDir({ dir: '/repo', issue: { worktree: '/wt/12' } }) === '/wt/12', 'issue.worktree 优先');
    assert(resolvePrDir({ dir: '/repo', issue: {} }) === '/repo', '无 worktree 退回仓库根');
  }
  // parsePorcelain：解析改动文件（含 M/A/?? 前缀）
  {
    assert(JSON.stringify(parsePorcelain(' M src/a.ts\n?? src/b.ts\nA  src/c.ts\n')) === JSON.stringify(['src/a.ts', 'src/b.ts', 'src/c.ts']), 'parsePorcelain 三条');
    assert(parsePorcelain('').length === 0, 'parsePorcelain 空');
  }

  // C3：fork 场景 —— prRepo 与 prHeadOwner 要拼进 gh pr create 命令
  {
    let cmd = '';
    let createArgv = [];
    const recRun = async (input) => {
      assert(Array.isArray(input), 'fork commands use argv');
      const command = commandText(input);
      if (command.includes('gh pr create')) { cmd = command; createArgv = input; }
      for (const [needle, res] of [
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
        ['gh auth status', { code: 0, stdout: 'Logged in' }],
        ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
        ['checkout -b', { code: 0 }],
        ['status --porcelain', { code: 0, stdout: '' }],
        ['push -u origin', { code: 0 }],
        ['gh pr create', { code: 0, stdout: 'https://github.com/up/next/pull/7\n' }],
      ]) if (command.includes(needle)) return { code: 0, stdout: '', stderr: '', ...res };
      if (command.startsWith('gh pr list')) return { code: 0, stdout: '[]', stderr: '' };
      if (command === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123\n', stderr: '' };
      if (command.startsWith('gh pr view')) {
        const number = command.match(/^gh pr view (\d+)/)?.[1];
        const branch = cmd.match(/--head (?:[^ ]+:)?([^ ]+)/)?.[1];
        const owner = createArgv[createArgv.indexOf('--head') + 1]?.split(':')[0] || 'o';
        return { code: 0, stdout: prJson(number, branch, { url: `https://github.com/up/next/pull/${number}`, headRepositoryOwner: { login: owner } }), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await createPr({ dir: '/x', issue: { id: 5, title: 't' }, prRepo: 'up/next', prHeadOwner: 'white-gamerzzz', run: recRun });
    assert(cmd.includes('--repo up/next'), 'fork: --repo 指向目标仓库，got ' + cmd);
    assert(cmd.includes('--head white-gamerzzz:issue/5'), 'fork: --head 带 owner 前缀，got ' + cmd);
    // 不给 prRepo/prHeadOwner 时不该出现这些参数
    cmd = '';
    await createPr({ dir: '/x', issue: { id: 6, title: 't' }, run: recRun });
    assert(!cmd.includes('--repo') && cmd.includes('--head issue/6'), 'plain: 无 --repo，--head 只 branches');
  }

  // 幂等：同 head/base 的 OPEN/MERGED 直接认领，不再 create/push。
  for (const state of ['OPEN', 'MERGED']) {
    let creates = 0;
    let pushes = 0;
    const baseRun = makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(51, 'issue/8', { state, mergedAt: state === 'MERGED' ? '2026-01-01T00:00:00Z' : null })}]` }],
    ]);
    const r = await createPr({ dir: '/x', issue: { id: 8 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('gh pr create')) creates += 1;
      if (command.startsWith('git push')) pushes += 1;
      return baseRun(input);
    } });
    assert(r.ok && r.prId === 'PR_51' && creates === 0 && pushes === 0, `${state} PR adopted without create/push`);
  }

  // 旧 attempt 的 OPEN PR 必须挡住，且不能推分支覆盖。
  {
    let pushed = false;
    const baseRun = makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(52)}]` }],
    ]);
    const r = await createPr({ dir: '/x', issue: { id: 12, attempt: 2, prNumber: '52', prAttempt: 1 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('git push')) pushed = true;
      return baseRun(input);
    } });
    assert(r.code === 'PR_ATTEMPT_CONFLICT' && !pushed, 'old OPEN attempt blocks before push');
  }

  // owner 客户端过滤，gh --head 永远只收 branch。
  {
    let listArgv;
    const rows = `[${prJson(56, 'issue/8', { headRepositoryOwner: { login: 'fork' } })},${prJson(57, 'issue/8')}]`;
    const r = await createPr({ dir: '/x', issue: { id: 8 }, prHeadOwner: 'o', run: async (input) => {
      if (input[0] === 'gh' && input[1] === 'pr' && input[2] === 'list') { listArgv = input; return { code: 0, stdout: rows, stderr: '' }; }
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
      ])(input);
    } });
    assert(r.ok && r.prNumber === '57', 'owner mismatch is filtered client-side');
    assert(listArgv[listArgv.indexOf('--head') + 1] === 'issue/8' && !listArgv.includes('o:issue/8'), 'gh list head excludes owner');
  }

  // 匹配 PR 身份不完整立即失败，且不能 checkout/push/create。
  {
    const incomplete = JSON.parse(prJson(58)); delete incomplete.id;
    let continued = false;
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: async (input) => {
      if (['checkout', 'push'].includes(input[1]) || input[2] === 'create') continued = true;
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
        ['gh pr list', { code: 0, stdout: JSON.stringify([incomplete]) }],
      ])(input);
    } });
    assert(r.code === 'PR_IDENTITY_FAILED' && !continued, 'incomplete matched PR blocks all mutations');
  }

  // create 成功回读必须校验 owner 与 SHA。
  for (const extra of [{ headRepositoryOwner: { login: 'attacker' } }, { headRefOid: 'other-sha' }]) {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, prHeadOwner: 'o', run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/59' }],
      ['gh pr view 59', { code: 0, stdout: prJson(59, 'issue/12', extra) }],
    ]) });
    assert(r.code === 'PR_IDENTITY_FAILED', 'successful create rejects owner/SHA mismatch');
  }

  // 不可信参数保持单一 argv 元素，不经 shell 拼接。
  {
    const title = 'title";$(touch SHOULD_NOT_EXIST)&';
    const body = 'body\n";$(touch SHOULD_NOT_EXIST)&';
    const base = 'main;$(touch SHOULD_NOT_EXIST)';
    const id = '12";$(touch SHOULD_NOT_EXIST)&';
    const prRepo = 'o/n;$(touch SHOULD_NOT_EXIST)';
    const prHeadOwner = 'owner;$(touch SHOULD_NOT_EXIST)';
    let createArgv;
    const r = await createPr({ dir: '/x', issue: { id, title, body }, base, prRepo, prHeadOwner, run: async (input) => {
      if (input[2] === 'create') createArgv = input;
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
        ['status --porcelain', { code: 0, stdout: ' M x' }],
        ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/60' }],
      ])(input);
    } });
    assert(!r.ok && createArgv, 'injection-shaped create is contained');
    assert(createArgv[createArgv.indexOf('--title') + 1] === title, 'title remains one argv');
    assert(createArgv[createArgv.indexOf('--body') + 1].startsWith(body), 'body remains one argv');
    assert(createArgv[createArgv.indexOf('--base') + 1] === base, 'base remains one argv');
    assert(createArgv[createArgv.indexOf('--repo') + 1] === prRepo, 'repo remains one argv');
    assert(createArgv[createArgv.indexOf('--head') + 1] === `${prHeadOwner}:issue/${id}`, 'owner/branch remain one argv');
  }

  // create 抛错但输出带 PR URL：只按该 number 回读并完整校验。
  {
    let views = 0;
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('gh pr create')) throw new Error('socket reset; created https://github.com/o/n/pull/53');
      if (command.startsWith('gh pr view 53')) { views += 1; return { code: 0, stdout: prJson(53), stderr: '' }; }
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
        ['gh auth status', { code: 0 }],
      ])(input);
    } });
    assert(r.ok && r.prNumber === '53' && views === 1, 'post-error numbered read adopts verified PR');
  }

  // create 失败且重查不到匹配 PR：明确失败，不伪造身份。
  {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr create', { code: 1, stderr: 'network down' }],
    ]) });
    assert(!r.ok && r.code === 'PR_FAILED' && r.reason.includes('没有可回读的 PR URL'), 'unconfirmed create stays failed');
  }

  // CLOSED 未合并不认领，可以继续创建新 PR。
  {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(54, 'issue/12', { state: 'CLOSED' })}]` }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/55\n' }],
      ['gh pr view 55', { code: 0, stdout: prJson(55) }],
    ]) });
    assert(r.ok && r.prNumber === '55', 'closed unmerged PR does not block replacement');
  }

  assert(withGithubCloses('实现', '99') === '实现\n\nCloses #99', 'GitHub number gets standalone Closes');
  const safeBody = withGithubCloses('cLoSeS #12\nFixed: o/n#13\nResolve https://github.com/o/n/issues/14\n```md\nCloses #15\n```', '99');
  assert(safeBody === 'Related to #12\nRelated to o/n#13\nRelated to https://github.com/o/n/issues/14\n```md\nCloses #15\n```\n\nCloses #99', 'existing directives neutralized outside fences only');
  assert(safeBody.match(/^Closes #99$/gm).length === 1, 'exactly one active closing directive');
  assert(withGithubCloses('Closes #3\r\n~~~\r\nCloses #4\r\n~~~\r\nresolves #5', '') === 'Related to #3\r\n~~~\r\nCloses #4\r\n~~~\r\nRelated to #5', 'local-only body neutralizes directives and handles CRLF fences');
  assert(withGithubCloses('```inline```\ncloses GH-6', '') === '```inline```\nRelated to GH-6', 'inline backticks do not hide closing directives');
  assert(withGithubCloses('````js\nexample', '99') === '````js\nexample\n````\n\nCloses #99', 'unclosed backtick fence is closed before Closes');
  assert(withGithubCloses('~~~js\r\nexample', '99') === '~~~js\r\nexample\r\n~~~\n\nCloses #99', 'unclosed tilde fence preserves CRLF before Closes');

  const cleanupWrites = [];
  const cleanupStore = async (dir, patch) => { cleanupWrites.push(patch); return patch; };
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: true }, cleanupStore);
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: true, reason: 'already gone' }, cleanupStore);
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: false }, cleanupStore);
  assert(cleanupWrites.length === 2 && cleanupWrites.every((patch) => patch.worktree === ''), 'successful/already-gone cleanup clears pointer; failure preserves it');

  console.log('studio-pr: demo OK');
}
