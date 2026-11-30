/**
 * dsh-agent-team-autonomy / studio-experience —— 从报告正文抽取 `- [经验]` 行。
 *
 * 采集三时机（实现者交付 / reviewer 审查 / 主管复盘）的报告格式相同：
 *   `- [经验] 一句话规则（怎么发现的） #tag #tag`
 * 规则不是叙述；行尾 `#tag` 手写覆盖派生，`folders` 末段路径名派生兜底。
 *
 * 本单只提供函数 + 自测，接线（结算钩子写 knowledge）留给 #23。
 */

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
 * @returns {{items: Array<{rule:string, tags:string[]}>}}
 */
export function harvest(text, { issue, role, repos, folders } = {}) { // eslint-disable-line no-unused-vars
  const derived = (Array.isArray(folders) ? folders : []).map(lastSegment).filter(Boolean);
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
    // 手写优先（排前面），派生兜底，合并去重，上限 5。
    items.push({ rule: body, tags: dedupe([...written, ...derived]).slice(0, 5) });
  }
  return { items };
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

  const got = harvest(report, { issue: '22', role: 'worker', folders: ['lib', 'web/src/pixel'] });

  assert.equal(got.items.length, 3);
  assert.deepEqual(got.items[0], {
    rule: '解冲突先 --abort 再 rebased=true 重试',
    tags: ['git', 'merge', 'lib', 'pixel'],
  });
  assert.deepEqual(got.items[1].tags, ['lib', 'pixel']);
  assert.deepEqual(got.items[2], {
    rule: '正文里 # 号不是 tag 的行#tag 也要能抽',
    tags: ['lib', 'pixel'],
  });

  // 上限 5、去重、手写优先。
  const capped = harvest('- [经验] 规则 #a #b #c #d #e #f', { folders: ['lib'] });
  assert.deepEqual(capped.items[0].tags, ['a', 'b', 'c', 'd', 'e']);

  // 没有经验行 → 空。
  assert.deepEqual(harvest('只有叙述，没有经验', { folders: ['lib'] }), { items: [] });

  console.log('studio-experience: demo OK');
}
