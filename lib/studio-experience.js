/**
 * dsh-agent-team-autonomy / studio-experience —— 从报告正文抽取 `- [经验]` 行。
 *
 * 采集三时机（实现者交付 / reviewer 审查 / 主管复盘）的报告格式相同：
 *   `- [经验] 一句话规则（怎么发现的） #tag #tag`
 * 规则不是叙述；行尾 `#tag` 手写覆盖派生，`folders` 末段路径名派生兜底。
 *
 * 接线三处（同一份 harvestAndStore）：lib/studio-dispatch.js 的 settleIssue（实现者交付）、
 * lib/index.js 的 reviewer 结算分支（审校）、lib/tools.js 的 `set report=`（主管复盘）。
 */
import { addKnowledge } from './studio-knowledge.js';

/**
 * 任务书里的硬要求行。知识库的唯一生产者 —— 不写这句，注入永远是空的（闭环的缺口）。
 * 派单（studio-dispatch）与备单任务书（watcher.buildIssuePrompt）共用同一句，避免两处漂移。
 */
export const EXPERIENCE_ASK = '单独一行 `- [经验] …`（一句可复用的经验，供知识库采集；没有就写「无」）';

/**
 * 报告骨架（第一行是标题）。worker 与 reviewer 任务书共用，避免两处漂移 ——
 * 观感问题（先讲问题再讲怎么解决）靠这句约束，不靠模型自觉。
 */
export const REPORT_FORMAT_ASK = [
  '收尾报告按下面的结构写，第一行是标题：',
  '#<id> <标题>[ · tag]',
  '问题：为什么要做（一到两句）',
  '做法：改了哪些文件、各自改了什么（带行号）',
  '验证：跑过什么命令、结果如何（没跑写「未执行」）',
  '遗留：没做完或已知的风险（没有就写「无」）',
].join('\n');

/** 经验行：`- [经验] 正文`。 */
const EXPERIENCE_LINE = /^\s*- \[经验\]\s*(.+)$/gm;
/** 行尾连续的 `#tag`（可多个）。 */
const TRAILING_TAGS = /(?:\s+#[^\s#]+)+\s*$/;
/** folders 的末段路径名：`web/src/pixel` → `pixel`。 */
function lastSegment(folder) {
  return String(folder ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? '';
}

function dedupe(tags) {
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const v = String(t ?? '').trim().replace(/^#/, '');
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * @param {string} text 报告正文
 * @param {{issue?:string, role?:string, repos?:string[], folders?:string[]}} [opts]
 * @returns {{items: Array<{rule:string, tags:string[], repos:string[], issue:string, role:string}>}}
 */
export function harvest(text, { issue, role, repos, folders } = {}) {
  const derived = (Array.isArray(folders) ? folders : []).map(lastSegment).filter(Boolean);
  const repoList = dedupe(Array.isArray(repos) ? repos : []);
  const issueId = String(issue ?? '').trim();
  const roleName = String(role ?? '').trim();
  const items = [];
  for (const m of String(text ?? '').matchAll(EXPERIENCE_LINE)) {
    let body = m[1].trim();
    const written = [];
    const tail = body.match(TRAILING_TAGS);
    if (tail) {
      body = body.slice(0, tail.index).trim();
      for (const t of tail[0].matchAll(/#([^\s#]+)/g)) written.push(t[1]);
    }
    if (!body) continue;
    // 「没有就写「无」」的占位不算经验：存进来会变成一条永远注入的废话。
    if (/^(无|none|n\/a)[。.!]?$/i.test(body)) continue;
    // 入库保留全量（证据不丢）；撑 prompt 的那 200 字上限在 renderInjection 里做。
    items.push({
      rule: body,
      tags: dedupe([...written, ...derived]).slice(0, 5),
      repos: repoList,
      issue: issueId,
      role: roleName,
    });
  }
  return { items };
}

/**
 * 采集 + 入库（三处接线都只调这一个）。
 *
 * harvest 只认报告里的 `- [经验]` 行，没写就不动库（宁缺毋滥）；repos/issue/role 一起带进
 * addKnowledge —— 少了它们去重判据会失真（repos 空 vs 空要按「跳过该判据」处理）。
 *
 * @param {string} root 仓库根（knowledge.json 所在处）
 * @param {{text?:string, issue?:string, role?:string, repos?:string[], folders?:string[]}} opts
 * @returns {Promise<{added:number, merged:number, items:object[]}>}
 */
export async function harvestAndStore(root, { text, issue, role, repos, folders } = {}) {
  const { items } = harvest(text, { issue, role, repos, folders });
  const stored = [];
  let added = 0;
  let merged = 0;
  for (const it of items) {
    const res = await addKnowledge(root, {
      rule: it.rule,
      tags: it.tags,
      repos: it.repos,
      source: { issue: it.issue, role: it.role, at: new Date().toISOString() },
    });
    if (res.merged) merged += 1; else added += 1;
    stored.push(res.item);
  }
  return { added, merged, items: stored };
}

if (process.argv[1]?.endsWith('studio-experience.js')) {
  const assert = (await import('node:assert')).default;

  const report = [
    '# 报告',
    '做了什么：无关行不该被抽。',
    '- [经验] 解冲突先 --abort 再 rebased=true 重试 #git #merge',
    '  - [经验] 副本 reset 会抹未提交改动，先 commit',
    '- [经验] 正文里 # 号不是 tag 的行#tag 也要能抽',
  ].join('\n');

  const got = harvest(report, { issue: '22', role: 'worker', repos: ['lib'], folders: ['lib', 'web/src/pixel'] });

  assert.equal(got.items.length, 3);
  assert.deepEqual(got.items[0], {
    rule: '解冲突先 --abort 再 rebased=true 重试',
    tags: ['git', 'merge', 'lib', 'pixel'],
    repos: ['lib'],
    issue: '22',
    role: 'worker',
  });
  assert.deepEqual(got.items[1].tags, ['lib', 'pixel']);
  assert.deepEqual(got.items[2], {
    rule: '正文里 # 号不是 tag 的行#tag 也要能抽',
    tags: ['lib', 'pixel'],
    repos: ['lib'],
    issue: '22',
    role: 'worker',
  });

  // 上限 5、去重、手写优先。
  const capped = harvest('- [经验] 规则 #a #b #c #d #e #f', { folders: ['lib'] });
  assert.deepEqual(capped.items[0].tags, ['a', 'b', 'c', 'd', 'e']);

  // 超长正文：入库保留全量（证据），撑 prompt 的上限在 renderInjection 里做。
  const long = harvest(`- [经验] ${'长'.repeat(500)} #tail`, { folders: ['lib'] });
  assert.equal(long.items[0].rule.length, 500);
  assert.ok(long.items[0].tags.includes('tail'));

  // 「无」占位不算经验。
  assert.deepEqual(harvest('- [经验] 无', { folders: ['lib'] }), { items: [] });

  // 没有经验行 → 空。
  assert.deepEqual(harvest('只有叙述，没有经验', { folders: ['lib'] }), { items: [] });

  // 采集入库：两条同义经验 → 只 1 条、第二次 merged；无 repos 的两条同义也要合并。
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'cs-exp-'));
  const line = '- [经验] 合并冲突先 abort 再 rebased=true 重试 #merge';
  const first = await harvestAndStore(root, { text: line, issue: '22', role: 'worker', repos: ['lib'], folders: ['lib'] });
  const again = await harvestAndStore(root, { text: line, issue: '23', role: 'reviewer', repos: ['lib'], folders: ['lib'] });
  assert.deepEqual([first.added, first.merged], [1, 0]);
  assert.deepEqual([again.added, again.merged], [0, 1]);
  assert.equal(again.items[0].hits, 1);

  const bare = mkdtempSync(join(tmpdir(), 'cs-exp2-'));
  await harvestAndStore(bare, { text: line, issue: '1', role: 'worker' });
  const bare2 = await harvestAndStore(bare, { text: line, issue: '2', role: 'worker' });
  assert.equal(bare2.merged, 1, 'repos 都为空时也要按 tags+词集合并');

  // 没有 [经验] 行 → 不动库。
  const quiet = await harvestAndStore(root, { text: '只是一段叙述', issue: '24', role: 'worker' });
  assert.deepEqual(quiet, { added: 0, merged: 0, items: [] });

  console.log('studio-experience: demo OK');
}
