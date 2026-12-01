import assert from 'node:assert/strict';
import { parseInline, parseReport } from './report.js';

const kinds = (r) => r.sections.map((s) => [s.heading, s.blocks.map((b) => b.kind)]);

// 1) 标题 + 表格（含分隔行，首行当表头）
{
  const r = parseReport('#31 报告 · review\n\n## 发现\n\n| 严重度 | 文件:行 | 发现 |\n| --- | --- | --- |\n| 高 | `lib/a.js:3` | 漏 import |\n| 低 | `web/b.jsx:9` | 文案 |\n');
  assert.equal(r.title, '#31 报告 · review');
  assert.deepEqual(kinds(r), [['发现', ['table']]]);
  const t = r.sections[0].blocks[0];
  assert.deepEqual(t.head, ['严重度', '文件:行', '发现']);
  assert.equal(t.rows.length, 2);
  // 单元格保留原文（含反引号），由渲染端 parseInline 拆成 <code>
  assert.deepEqual(t.rows[0], ['高', '`lib/a.js:3`', '漏 import']);
  assert.deepEqual(parseInline(t.rows[0][1]), [{ text: 'lib/a.js:3', code: true }]);
}

// 2) 列表
{
  const r = parseReport('## 改动\n- 加了 `a.js`\n* 改了 b\n+ 删了 c\n1. 第一步\n');
  const b = r.sections[0].blocks[0];
  assert.equal(b.kind, 'list');
  assert.equal(b.items.length, 4);
  assert.deepEqual(b.items[0], [{ text: '加了 ' }, { text: 'a.js', code: true }]);
  assert.equal(b.items[3][0].text, '第一步');
}

// 3) 代码块（围栏内的 `#` 不当标题）
{
  const r = parseReport('## 命令\n```\n# 注释不是标题\nnode --test\n```\n尾巴\n');
  assert.deepEqual(kinds(r), [['命令', ['code', 'p']]]);
  assert.equal(r.sections[0].blocks[0].text, '# 注释不是标题\nnode --test');
  assert.equal(r.sections[0].blocks[1].parts[0].text, '尾巴');
}

// 4) 行内 code：段落里混排
{
  const r = parseReport('修了 `lib/mcp.js` 的 `tools/call`，没别的。\n');
  const p = r.sections[0].blocks[0];
  assert.equal(p.kind, 'p');
  assert.deepEqual(p.parts.map((x) => [x.text, !!x.code]), [
    ['修了 ', false], ['lib/mcp.js', true], [' 的 ', false], ['tools/call', true], ['，没别的。', false],
  ]);
}

// 5) 老报告：只有关键词行，没有 `## `
{
  const r = parseReport('问题\n导出列顺序错了。\n做法\n按表头顺序输出。\n验证\n`npm test` ✓\n遗留\n无\n');
  assert.deepEqual(kinds(r), [['问题', ['p']], ['做法', ['p']], ['验证', ['p']], ['遗留', ['p']]]);
  assert.equal(r.title, '');
}

// 6) 纯文本无结构 → 整篇一段，不丢字
{
  const text = '就是一段话。\n第二行还是话。';
  const r = parseReport(text);
  assert.deepEqual(kinds(r), [['', ['p']]]);
  assert.equal(r.sections[0].blocks[0].parts[0].text, text);
}

// 7) 空报告
assert.deepEqual(parseReport(''), { title: '', sections: [] });
assert.deepEqual(parseReport(null), { title: '', sections: [] });
assert.deepEqual(parseReport('   \n\n'), { title: '', sections: [] });

// 8) 整行加粗当段标题
{
  const r = parseReport('**验证**\n全部通过。\n');
  assert.deepEqual(kinds(r), [['验证', ['p']]]);
}

// 9) 真实 #31 报告（回归）
{
  const text = [
    'S7c 已完成，issue #31 已置 REVIEW。',
    '',
    '**交付**（提交 `f729354`，在副本 `issue-31`）',
    '- `lib/mcp.js`：零依赖 MCP stdio server。',
    '',
    '**验证**：`node --check` ✓、`npm run smoke` ✓。',
    '',
    '**注意**：同一副本里另有会话未提交的改动。',
  ].join('\n');
  const r = parseReport(text);
  assert.deepEqual(kinds(r), [['', ['p', 'p', 'list', 'p', 'p']]]);
  assert.match(r.sections[0].blocks[0].parts[0].text, /^S7c 已完成/);
}

// 10) 行内 code 里的 `|` 不拆列；行宽于表头时补列而不是丢格子
{
  const r = parseReport('## 发现\n\n| 严重度 | 发现 |\n| --- | --- |\n| 中 | 键是 `${ts}|${issue}|${text}`，旧口径 |\n| 低 | `action=list\\|check` |\n');
  const t = r.sections[0].blocks[0];
  assert.equal(t.head.length, 2);
  // 每个数据行仍然只有 2 格：竖线在行内 code / 转义里，不算分隔符
  for (const row of t.rows) assert.equal(row.length, 2, `row should stay 2 cells, got ${JSON.stringify(row)}`);
  assert.match(t.rows[0][1], /\$\{ts\}\|\$\{issue\}\|\$\{text\}/);
  assert.match(t.rows[1][1], /action=list\|check/);
}

// 11) 行真的比表头宽 → 解析保留所有格，渲染按 max 列数补齐（App.jsx Block 的算式）
{
  const r = parseReport('## 表\n| a | b |\n| --- | --- |\n| 1 | 2 | 3 |\n');
  const t = r.sections[0].blocks[0];
  assert.deepEqual(t.rows[0], ['1', '2', '3']);
  const cols = Math.max(t.head.length, ...t.rows.map((x) => x.length));
  assert.equal(cols, 3, 'render must widen to the widest row, not truncate to head');
  const cells = Array.from({ length: cols }, (_, c) => t.rows[0][c] ?? '');
  assert.deepEqual(cells, ['1', '2', '3']);
}

console.log('report.test: OK');
