// #68：shell-template-injection —— 模板插值进 shell / 正则 sink 必须过白名单或显式声明。
// 钉住三件事：真注入 FAIL；三个出口（表达式消毒 / 同文件赋值消毒 / gate: safe 带理由）放行；
// #67 的真实写法不被误杀（这条闸的价值全在「不误报」上，误报会让人直接关掉它）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, checkDiff } from '../lib/studio-constraints.js';

const ID = 'shell-template-injection';

const HERE = fileURLToPath(new URL('.', import.meta.url));

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 临时仓：空提交当基线，正文当未跟踪文件（collectDiff 会把未跟踪文件算成全新增行）。 */
function withRepo(body) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-injection-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@e.com']);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'app.js'), `${body.join('\n')}\n`, 'utf8');
  return dir;
}

function run(lines) {
  const dir = withRepo(lines);
  try {
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    return { ...res, mine: res.hits.filter((h) => h.id === ID) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('真注入：模板插值直接拼进 shell 命令 → FAIL', () => {
  const res = run([
    'export async function f(runCommand, from) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  assert.equal(res.mine[0].level, 'FAIL');
  assert.match(res.mine[0].evidence, /\$\{from\}/, '命中行要点出违规插值名');
});

test('消毒器直包：${normalizeIssueId(from)} → 不命中', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="${normalizeIssueId(from)}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('变量已消毒：同文件 const id = normalizeIssueId(raw) → 不命中', () => {
  const res = run([
    'export function f(runCommand, raw) {',
    '  const id = normalizeIssueId(raw);',
    '  return runCommand(`git show ${id}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('显式声明：上一行 // gate: safe 带理由 → 不命中', () => {
  const res = run([
    'export function f(prefix) {',
    '  // gate: safe prefix 来自模块常量表，不接用户输入',
    '  return new RegExp(`${prefix}.*`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('声明理由为空：// gate: safe 不算出口 → 仍 FAIL', () => {
  const res = run([
    'export function f(prefix) {',
    '  // gate: safe',
    // gate: safe 测试夹具：下面是被测样例文本（夹具里那句空理由 gate 才是被测对象），不是真的 RegExp 调用
    '  return new RegExp(`${prefix}.*`);',
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, '空理由不是声明');
});

test('无插值：普通字符串实参 → 不命中', () => {
  const res = run([
    'export function f(runCommand) {',
    "  return runCommand('git status');",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#67 真实写法：const from = normalizeIssueId(args.from) 后插值 → PASS（不误杀）', () => {
  const res = run([
    'export async function regress(runCommand, args) {',
    '  const from = normalizeIssueId(args.from);',
    '  return runCommand(`git log --oneline --grep="^merge issue-${from}$" -1`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
  assert.equal(res.verdict, 'PASS', JSON.stringify(res.hits));
});

test('边界：字符串拼接不在范围（宁可漏报）', () => {
  const res = run([
    'export function f(runCommand, from) {',
    "  return runCommand('git log --grep=' + from);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// 下面四条是 #68 审校打回的误报/漏报，钉住「闸不许咬自己的夹具」与「豁免不许跨作用域」。

test('边界：sink 藏在字符串字面量里仍命中（已知误报，靠 gate: safe 声明）', () => {
  const res = run([
    'export const FIXTURE = [',
    "  '  return runCommand(`git log --grep=\"${from}\"`);',",
    '];',
  ]);
  assert.equal(res.mine.length, 1, '不做字符串跟踪，字面量里的样例文本也会命中');

  const declared = run([
    'export const FIXTURE = [',
    '  // gate: safe 这一行是被测样例文本，不是真的 runCommand 调用',
    "  '  return runCommand(`git log --grep=\"${from}\"`);',",
    '];',
  ]);
  assert.equal(declared.mine.length, 0, JSON.stringify(declared.mine));
});

test('豁免跨作用域：另一个函数里的消毒赋值不算数 → 仍 FAIL', () => {
  const res = run([
    'export function sanitize(raw) {',
    '  const from = normalizeIssueId(raw);',
    '  return from;',
    '}',
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('豁免看行序：调用之后的消毒赋值不算数 → 仍 FAIL', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  const cmd = runCommand(`git log --grep="${from}"`);',
    '  const from2 = normalizeIssueId(from);',
    '  return [cmd, from2];',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('shelljs 的 shell.exec / sh.exec 是真 sink → 命中', () => {
  const res = run([
    'export function f(shell, from) {',
    '  return shell.exec(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('re.exec 仍放过（正则匹配不是 shell sink）', () => {
  const res = run([
    'export function f(re, from) {',
    '  return re.exec(`issue-${from}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// #77：模板不在第一个实参（`spawn('sh', ['-c', `…`])` 是最常见的 shell 包装写法）。
test('#77 非首参模板：spawn(\'sh\', [\'-c\', `git log ${id}`]) 未消毒 → FAIL', () => {
  const res = run([
    'export function f(spawn, id) {',
    "  return spawn('sh', ['-c', `git log --grep=${id}`]);",
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  assert.match(res.mine[0].evidence, /\$\{id\}/);
});

test('#77 非首参模板：插值走 normalizeIssueId → 放行', () => {
  const res = run([
    'export function f(spawn, id) {',
    "  return spawn('sh', ['-c', `git log --grep=${normalizeIssueId(id)}`]);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#77 非首参模板：上一行 // gate: safe 带理由 → 放行', () => {
  const res = run([
    'export function f(spawn, id) {',
    '  // gate: safe id 来自模块常量表，不接用户输入',
    "  return spawn('sh', ['-c', `git log --grep=${id}`]);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('条数不漂移：BUILTIN 与文档附录 A 逐条一致', () => {
  const doc = readFileSync(join(HERE, '..', 'docs', 'scheduling-architecture.md'), 'utf8');
  const appendix = doc.slice(doc.indexOf('附录 A：内置默认判据集'));
  const rows = [...appendix.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  const want = BUILTIN.map((d) => d.id);
  const missing = want.filter((id) => !rows.includes(id));
  const extra = rows.filter((id) => !want.includes(id));
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    `附录 A 与 BUILTIN 不一致：表格缺 ${missing.join(',') || '无'}；表格多 ${extra.join(',') || '无'}`,
  );
  assert.ok(
    appendix.includes(`内置默认判据集（v1，${BUILTIN.length} 条）`),
    `附录 A 的条数没跟着 BUILTIN 走（应为 ${BUILTIN.length} 条）`,
  );
});

// #76 审校遗留：lib/tools.js 的工具 description 里也写「内置 N 条」，附录 A 的比对抓不到它。
// 弱校验：扫出 description 里的「内置 N 条」必须等于 BUILTIN.length —— 再漂一次就能被抓到。
test('条数不漂移：tools.js description 里的「内置 N 条」跟 BUILTIN.length 对齐', () => {
  const src = readFileSync(join(HERE, '..', 'lib', 'tools.js'), 'utf8');
  const counts = [...src.matchAll(/内置 (\d+) 条/g)].map((m) => Number(m[1]));
  assert.ok(counts.length > 0, 'tools.js 里应至少有一处「内置 N 条」文案');
  for (const n of counts) {
    assert.equal(n, BUILTIN.length, `tools.js 写「内置 ${n} 条」，实际 BUILTIN.length=${BUILTIN.length} —— 条数漂了`);
  }
});

// ---------------------------------------------------------------------------
// #80：嵌套模板与判不了信号
// ---------------------------------------------------------------------------

test('#80 嵌套模板：三元内层带注入 ${x ? `--author=${x}` : "--all"} → FAIL', () => {
  const res = run([
    'export function f(runCommand, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${x ? `--author=${x}` : "--all"}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  // evidence 要点名内层的 --author=${x}
  assert.match(res.mine[0].evidence, /--author=\$\{x\}/, JSON.stringify(res.mine[0]));
});

test('#80 嵌套模板：三元内层 ${x ? `--grep=${x}` : ""} → 也命中（内层插值是真注入点）', () => {
  const res = run([
    'export function f(runCommand, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${x ? `--grep=${x}` : ""}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('#80 嵌套模板：内层插值过消毒器 → 放行', () => {
  const res = run([
    'export function f(runCommand, x) {',
    '  return runCommand(`git log ${x ? `--author=${normalizeIssueId(x)}` : "--all"}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#80 嵌套模板：内层消毒、外层另一分支裸插值 → 仍 FAIL（外层文本盖不住第二分支）', () => {
  const res = run([
    'export function f(runCommand, x, ok) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${ok ? `--author=${normalizeIssueId(x)}` : `--grep=${x}`}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('#80 gate: safe 只豁免当前 sink：同一行第二个未声明的 sink → FAIL', () => {
  const res = run([
    'export function f(runCommand, id, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  runCommand(`git log --grep="${id}"`); // gate: safe id 已锚定  runCommand(`echo ${x}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{x\}/, JSON.stringify(res.mine[0]));
});

// ---------------------------------------------------------------------------
// #82：正文里的转义反引号不是嵌套模板起点
// ---------------------------------------------------------------------------

test('#82 正文含转义反引号 + 未消毒插值 → FAIL（修前 fail-open 放过）', () => {
  const res = run([
    'export function f(runCommand, from) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log --grep="\\`${from}"`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{from\}/, JSON.stringify(res.mine[0]));
});

test('#82 正文含转义反引号 + 插值已消毒 → 放行', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="\\`${normalizeIssueId(from)}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#82 正文只有转义反引号、无插值 → 不命中', () => {
  const res = run([
    'export function f(runCommand) {',
    '  return runCommand(`git log --grep="\\`"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#80 已知边界（不修）：跨行实参列表维持放过', () => {
  const res = run([
    'export function f(runCommand, id) {',
    '  runCommand(',
    '    `git log --grep="${id}"`,',
    '  );',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});
