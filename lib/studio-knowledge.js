/**
 * dsh-agent-team-autonomy / studio-knowledge —— 把已有结论物化进副本，任务书只给路径。
 *
 * 抄的是 grape 的做法（`agents/materializer/knowledge.py`）：经验不塞进提示词，
 * 而是每次派单写进工作目录的固定位置，提示词里只留一个绝对路径指针 ——
 * 子会话自己用读文件工具按需看，不必把整份记忆顶在上下文里（顶了也多半用不上）。
 *
 * 落位 `<副本>/.code-studio/knowledge/`：副本里 `.code-studio/.gitignore` 是 `*`，
 * 所以这些文件不会进实现者的 diff、也不会被合并回主干。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memorySectionText, readLayer, workspaceMemoryFilePath, MAX_LINES } from './studio-memory.js';
import { rulesSectionText } from './studio-rules.js';

/** 副本内的知识目录（相对副本根）。 */
export const KNOWLEDGE_DIR = join('.code-studio', 'knowledge');

/**
 * 把「工作区记忆 + 本仓规则」写成文件放进副本，返回可直接拼进任务书的指针段。
 *
 * 任何一步失败都不该挡住派单 —— 记忆是加速器，不是前置条件。
 *
 * @param {object} opts
 * @param {string} opts.worktree  副本根（子会话 cwd）
 * @param {string} opts.repoRoot  主仓根（记忆与规则的来源）
 * @param {string} [opts.role]    子会话角色，决定哪些规则适用
 * @param {number} [opts.maxLines]
 * @returns {{ok:boolean, dir:string, files:string[], pointer:string}}
 */
export function materializeKnowledge({ worktree, repoRoot, role = 'worker', maxLines = MAX_LINES } = {}) {
  const empty = { ok: false, dir: '', files: [], pointer: '' };
  if (!worktree || !repoRoot) return empty;

  const dir = join(worktree, KNOWLEDGE_DIR);
  const files = [];

  const ws = readLayer(workspaceMemoryFilePath(repoRoot), maxLines).text;
  const legacy = memorySectionText(repoRoot, { maxLines });
  const memory = [ws ? `### 工作区记忆\n${ws}` : '', legacy].filter(Boolean).join('\n\n');
  const rules = rulesSectionText(repoRoot, { role });

  if (!memory && !rules) return empty;
  // 落盘失败不该让派单挂掉：知识包是增强项，失败就当没写。
  try {
    mkdirSync(dir, { recursive: true });
    if (memory) {
      writeFileSync(join(dir, 'memory.md'), `${memory}\n`, 'utf8');
      files.push(join(dir, 'memory.md'));
    }
    if (rules) {
      writeFileSync(join(dir, 'rules.md'), `${rules}\n`, 'utf8');
      files.push(join(dir, 'rules.md'));
    }
  } catch (error) {
    console.error('[code-studio] knowledge 落盘失败（跳过）：', error instanceof Error ? error.message : error);
    return empty;
  }

  const pointer = [
    '## 本项目已有结论（已写进副本，按需读，别凭猜）',
    ...files.map((f) => `- ${f}`),
    '上面是本仓此前的结论与规则；动工前先看相关那份，与当前代码冲突时以代码为准。',
  ].join('\n');
  return { ok: true, dir, files, pointer };
}

if (process.argv[1]?.endsWith('studio-knowledge.js')) {
  const { mkdtempSync, mkdirSync: mkd, writeFileSync: wf, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const assert = (await import('node:assert')).default;

  const root = mkdtempSync(join(tmpdir(), 'cs-kn-'));
  const wt = join(root, 'wt');
  mkd(wt, { recursive: true });

  // 什么都没有 → 不建目录、不给指针（别让任务书里挂个空指针）。
  const none = materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(none.ok, false);
  assert.equal(none.pointer, '');
  assert.equal(existsSync(none.dir), false);

  // 有记忆 + 有规则 → 两个文件都落盘，指针里给绝对路径。
  mkd(join(root, '.code-studio', 'memory'), { recursive: true });
  wf(join(root, '.code-studio', 'memory', 'workspace.md'), '构建：pnpm build\n', 'utf8');
  wf(join(root, '.code-studio', 'memory', 'rules.json'), JSON.stringify({
    version: 1,
    rules: [{ id: 'r1', text: '禁止 as any', scope: { kind: 'all' }, at: new Date().toISOString() }],
  }), 'utf8');

  const got = materializeKnowledge({ worktree: wt, repoRoot: root, role: 'worker' });
  assert.equal(got.ok, true);
  assert.equal(got.files.length, 2);
  assert.ok(got.pointer.includes('pnpm build') === false, '指针只给路径，不把正文顶进提示词');
  assert.ok(got.pointer.includes(join(wt, '.code-studio', 'knowledge', 'memory.md')));
  assert.ok(got.pointer.includes(join(wt, '.code-studio', 'knowledge', 'rules.md')));
  assert.equal(existsSync(join(wt, '.code-studio', 'knowledge', 'rules.md')), true);

  // 规则文件坏掉不该挡住派单：记忆那份照写。
  wf(join(root, '.code-studio', 'memory', 'rules.json'), '{ 坏 json', 'utf8');
  const partial = materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(partial.ok, true);
  assert.equal(partial.files.length, 1);

  console.log('studio-knowledge: demo OK');
}
