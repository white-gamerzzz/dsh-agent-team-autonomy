// lib/studio-tool-gate.js — 工具层硬闸：`tools/pre-execute` 上真正拒绝，而不是在提示词里劝。
//
// 为什么需要它：`write_scope`、`一单一副本`、`主目录只读` 这些纪律此前全靠任务书文字。
// 主 Agent 一句「这个改动小」就能直接 edit 主目录，整条流程一次都没跑 —— 2026-12-02 实测发生过。
// 提示词挡不住，机器闸能挡：`buildReviewPrompt` 之外，宿主还给了 `tools/pre-execute`：
//
//   dsh-tools/lib/pipeline.js:386
//   const gate = await this.ctx.waterfall(carrier, "tools/pre-execute", exec, () => ({ kind: "allow" }));
//
// 监听器**不调用 next() 即否决**（cordis `waterfall` 的语义），返回 `{kind:'deny', reason}`
// 会把 reason 交回模型，工具根本没被执行。实测：`pwsh echo gate-probe-deny` → `Error: ...`。
//
// 两条规则，都只认静态可取的目标路径（`write` / `edit` 的 `file_path`）：
//   R1 副本会话：目标必须落在自己的 worktree 里，写主目录一律拒。
//   R2 主 Agent：目标落在「在飞单的 write_scope」里就拒 —— 该走副本，走完合并。
// `pwsh` / `bash` 不做路径判定：命令串里的目标静态取不到（脚本内部落盘更看不到）。
// 那一层要靠沙箱（reviewer 已实测内核级拒写），本模块不假装能覆盖。

import { markOf, normalizePath, sessionIdOf } from './session-roles.js';
import { trunkAllowed } from './studio-triage.js';

/** 会写文件、且目标路径能静态取到的工具 → 参数键。 */
const WRITE_TOOLS = Object.freeze({ write: 'file_path', edit: 'file_path' });

/** 还在占用写域的状态。DONE/FAILED 不算——那时改动已经（或再也）不会落到主干。 */
const IN_FLIGHT = new Set(['RUNNING', 'READY', 'REVIEW', 'APPROVING']);

/** 台账目录：闸自己写 live/state/事件，永远放行。 */
const LEDGER = '.coordinate';

function lower(value) {
  return normalizePath(value).toLowerCase();
}

/** target 是否在 root 之内（大小写不敏感，Windows 路径）。 */
export function underPath(target, root) {
  const t = lower(target);
  const r = lower(root);
  if (!t || !r) return false;
  return t === r || t.startsWith(`${r}/`);
}

/** 一条 scope 编译成正则：`*` 不跨 `/`。 */
function globOf(scope) {
  const body = scope
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}

/**
 * 目标是否被写域覆盖。比 `session-roles.allowedByScope` 多认 `**`：
 * 宿主派生的 scope 是 `<folder>/**`，而 `allowedByScope` 的 `*` 不跨目录层级，
 * 于是 `src/**` 匹配不到 `src/a/b.js` —— 写域会静默变成「只允许 src 下一层」。
 *
 * @param target 目标路径（绝对或相对）
 * @param scopes `write_scope` / 由 folders 派生的 glob 列表
 * @param root 仓库根（相对 scope 的基准）
 */
export function scopeCovers(target, scopes, root) {
  // 不用 session-roles 的 relativeTo：它区分大小写，而台账里的仓库根是小写、
  // 工具参数里的路径来自调用方（大小写随意），一不匹配就把绝对路径当相对路径用，
  // 判定会静默变成「都不在写域内」。这里自己按小写比。
  const abs = (value) => /^[a-z]:\//.test(value) || value.startsWith('/');
  const t = lower(target);
  const r = lower(root);
  let rel = t;
  if (r && (t === r || t.startsWith(`${r}/`))) rel = t.slice(r.length + 1);
  else if (abs(t)) return false;
  if (!rel || rel.startsWith('/')) return false;
  for (const raw of Array.isArray(scopes) ? scopes : []) {
    const scope = lower(raw);
    if (!scope) continue;
    if (scope.endsWith('/**')) {
      const base = scope.slice(0, -3);
      if (rel === base || rel.startsWith(`${base}/`)) return true;
      continue;
    }
    if (scope.includes('*')) {
      if (globOf(scope).test(rel)) return true;
      continue;
    }
    if (rel === scope || rel.startsWith(`${scope}/`)) return true;
  }
  return false;
}

/** 一条 issue 声明的写域：显式 write_scope 优先，否则由 folders 派生 `<folder>/**`。 */
export function scopesOf(issue) {
  const explicit = Array.isArray(issue?.write_scope)
    ? issue.write_scope.map((item) => String(item ?? '').trim()).filter(Boolean)
    : [];
  if (explicit.length) return explicit;
  return Array.isArray(issue?.folders)
    ? issue.folders.map((item) => String(item ?? '').trim()).filter(Boolean).map((folder) => `${normalizePath(folder)}/**`)
    : [];
}

/**
 * 装上闸。返回 `ctx.on` 的 disposer（插件卸载时自动摘除）。
 *
 * @param env.ctx cordis 上下文
 * @param env.listRepos (root) => [{ dir }]  已授权/已登记仓库
 * @param env.loadIssues (repoDir) => Promise<{ issues }>
 * @param env.repoRoots () => string[]  要扫的根目录
 */
export function createToolGate(env) {
  const { ctx, listRepos, loadIssues, repoRoots } = env;
  if (typeof ctx?.on !== 'function') return undefined;

  // 2 秒缓存：一次写会话里连续 edit 十几个文件，别每次都读一遍台账。
  const cache = new Map();
  async function issuesOf(repoDir) {
    const hit = cache.get(repoDir);
    if (hit && Date.now() - hit.at < 2000) return hit.issues;
    const issues = (await loadIssues(repoDir))?.issues ?? [];
    cache.set(repoDir, { at: Date.now(), issues });
    return issues;
  }

  function repos() {
    const out = [];
    const seen = new Set();
    for (const root of repoRoots?.() ?? []) {
      let found = [];
      try { found = listRepos(root) ?? []; } catch { found = []; }
      for (const repo of found) {
        const dir = repo?.dir;
        if (!dir) continue;
        const key = lower(dir);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(dir);
      }
    }
    return out;
  }

  /** 判定一次写入：返回拒绝理由，或 undefined 表示放行。 */
  async function reasonFor(exec) {
    const key = WRITE_TOOLS[exec?.name];
    if (!key) return undefined;
    const raw = exec?.arguments?.[key];
    const target = normalizePath(raw);
    if (!target) return undefined;

    const mark = markOf(sessionIdOf(exec?.agent));

    // R1：副本会话只能改自己的副本。主目录的落地统一由合并闸做。
    if (mark?.worktree) {
      if (underPath(target, mark.worktree)) return undefined;
      return `写入越界：这是副本会话（issue ${mark.label || mark.taskId || '?'}），只能改自己的副本 `
        + `${mark.worktree}；主目录的落地由 \`code_op {op:"merge"}\` 统一做，别在副本外顺手修。`
        ;
    }

    // 主 Agent（或未登记会话）。台账目录永远放行，否则自己都写不了 live。
    for (const dir of repos()) {
      if (!underPath(target, dir)) continue;
      if (underPath(target, `${dir}/${LEDGER}`)) return undefined;
      let issues = [];
      try { issues = await issuesOf(dir); } catch { continue; }
      for (const issue of issues) {
        const status = String(issue?.status ?? '').toUpperCase();
        if (!IN_FLIGHT.has(status)) continue;
        // trunk 档就是为「主干直改」开的，但它不占写域；带 security 标签的 trunk 仍占。
        if (trunkAllowed(issue)) continue;
        const scopes = scopesOf(issue);
        if (!scopes.length) continue;
        if (!scopeCovers(target, scopes, dir)) continue;
        const who = issue.childId ? `副本会话 ${issue.childId}` : '还没有人认领';
        return `这条路径在飞单 #${issue.id}（${issue.title ?? '（无标题）'}，${status}）的写域内：`
          + `${scopes.map((item) => `\`${item}\``).join(' / ')}。${who}。`
          + '主目录不直接改 —— 要么把改动交给那张单的副本，要么等合并后再动。'
          + `确实要直改主干就先确认单已了结，或另开一张小单。`;
      }
    }
    return undefined;
  }

  return ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const reason = await reasonFor(exec);
      if (reason) return { kind: 'deny', reason, info: { gate: 'studio-tool-gate' } };
    } catch { /* 闸判不了就放行：坏掉的闸不该把所有工具挡死 */ }
    return next();
  });
}

// ---- 自检：`node lib/studio-tool-gate.js ----
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-tool-gate.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const repo = 'C:/tmp/gate-demo-repo';
  const issues = [
    { id: '7', status: 'RUNNING', title: '改网关', write_scope: ['src/gate/**'] },
    { id: '8', status: 'DONE', title: '旧的', folders: ['docs'] },
    { id: '9', status: 'READY', title: '小改直改主干', triage: 'trunk', write_scope: ['src/tiny/**'] },
    { id: '10', status: 'READY', title: '小改但碰安全', triage: 'trunk', tags: ['security'], write_scope: ['src/risky/**'] },
  ];
  let handler;
  const gate = createToolGate({
    ctx: { on: (name, fn) => { assert(name === 'tools/pre-execute', '挂在 pre-execute 上'); handler = fn; return () => {}; } },
    listRepos: () => [{ dir: repo }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => ['C:/tmp'],
  });
  assert(typeof gate === 'function', 'createToolGate 返回 disposer');

  // 用未登记的会话调一次（主 Agent），拿返回值当判定
  const run = async (name, args) => {
    let forwarded = false;
    const out = await handler({ name, arguments: args, agent: { session: { header: { id: 'root-1' } } } },
      () => { forwarded = true; return { kind: 'allow' }; });
    return { out, forwarded };
  };

  (async () => {
    let r = await run('edit', { file_path: `${repo}/src/gate/a.js` });
    assert(r.out.kind === 'deny' && /#7/.test(r.out.reason), '在飞单写域内 → 拒');
    r = await run('edit', { file_path: `${repo}/src/other/a.js` });
    assert(r.forwarded, '写域外 → 放行');
    r = await run('edit', { file_path: `${repo}/docs/x.md` });
    assert(r.forwarded, 'DONE 的单不占写域 → 放行');
    r = await run('edit', { file_path: `${repo}/src/tiny/a.js` });
    assert(r.forwarded, 'triage=trunk 的单不占写域 → 放行（主干直改就是这个意思）');
    r = await run('edit', { file_path: `${repo}/src/risky/a.js` });
    assert(r.out.kind === 'deny' && /#10/.test(r.out.reason), 'trunk 但带 security 标签 → 仍占写域');
    r = await run('edit', { file_path: `${repo}/.coordinate/memory/state.md` });
    assert(r.forwarded, '台账目录 → 放行');
    r = await run('pwsh', { command: 'echo hi' });
    assert(r.forwarded, 'pwsh 不在本闸范围 → 放行');
    r = await run('edit', { file_path: 'C:/elsewhere/x.txt' });
    assert(r.forwarded, '仓库外 → 放行');

    // `**` 必须跨层级：src/gate/deep/nested.js 也在 src/gate/** 里
    r = await run('edit', { file_path: `${repo}/src/gate/deep/nested.js` });
    assert(r.out.kind === 'deny', '** 跨目录层级');

    // 大小写：台账里的仓库根可能是小写，工具参数是原样路径 —— 不能因大小写不同就判"不在写域内"
    assert(scopeCovers(`${repo.toUpperCase()}/src/gate/a.js`, ['src/gate/**'], repo.toLowerCase()),
      '大小写不同的仓库根仍判同一条写域');

    // R1：副本会话写主目录 → 拒；写副本 → 放行
    const { markChild, unmarkChild } = await import('./session-roles.js');
    markChild('child-1', { role: 'worker', label: 'issue:7', worktree: `${repo}/.coordinate/worktrees/issue-7` });
    const asChild = async (p) => handler({ name: 'write', arguments: { file_path: p }, agent: { session: { header: { id: 'child-1' } } } },
      () => ({ kind: 'allow' }));
    let c = await asChild(`${repo}/src/gate/a.js`);
    assert(c.kind === 'deny' && /副本/.test(c.reason), '副本会话写主目录 → 拒');
    c = await asChild(`${repo}/.coordinate/worktrees/issue-7/src/gate/a.js`);
    assert(c.kind !== 'deny', '副本会话写自己副本 → 放行');
    unmarkChild('child-1');

    console.log('studio-tool-gate: demo OK');
  })().catch((error) => { console.error(error.message); process.exit(1); });
}
