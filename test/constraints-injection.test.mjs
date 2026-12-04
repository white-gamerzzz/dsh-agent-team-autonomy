// #68：shell-template-injection —— 模板插值进 shell / 正则 sink 必须过白名单或显式声明。
// 钉住三件事：真注入 FAIL；三个出口（表达式消毒 / 同文件赋值消毒 / gate: safe 带理由）放行；
// #67 的真实写法不被误杀（这条闸的价值全在「不误报」上，误报会让人直接关掉它）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BUILTIN, checkDiff } from '../lib/studio-constraints.js';

const ID = 'shell-template-injection';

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
