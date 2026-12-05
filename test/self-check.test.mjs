// #83：自检脚本的 SKIP/FAIL 两条通道。
// 钉住的是「闸失效必须响」：checkDiff 自身抛错 → exit≠0；git 不可用 → SKIP 且显式声明未判定；
// lib/adapters 里的 sink 也要被扫到。旧实现把两者都吞成 SKIP，①③ 会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gitUsable, scanSelfHits } from '../scripts/self-check-constraints.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

/** 复制 scripts/ + lib/ 到临时根：脚本按自己的位置算 ROOT，于是它以为那就是仓库。 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cs-selfcheck-test-'));
  cpSync(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
  cpSync(join(REPO, 'lib'), join(root, 'lib'), { recursive: true });
  return root;
}

function runScript(root, env = process.env) {
  const res = spawnSync(process.execPath, [join(root, 'scripts', 'self-check-constraints.mjs')], {
    encoding: 'utf8',
    env,
    cwd: root,
  });
  return { code: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

test('① 自检自身出错（白名单 JSON 坏了）→ exit≠0 且点明「自检自身出错」', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'scripts', 'constraint-self-allow.json'), '[{broken', 'utf8');
    const { code, out } = runScript(root);
    assert.notEqual(code, 0, `应当非 0 退出，实际 ${code}\n${out}`);
    assert.match(out, /自检自身出错/, out);
    assert.doesNotMatch(out, /^\s*PASS/m, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('② git 不可用（PATH 里没有 git）→ SKIP、exit 0，且显著标出第 1 项未判定', () => {
  const root = fixture();
  const emptyPath = mkdtempSync(join(tmpdir(), 'cs-nopath-'));
  try {
    const { code, out } = runScript(root, { ...process.env, PATH: emptyPath, Path: emptyPath });
    assert.equal(code, 0, `SKIP 应当 exit 0，实际 ${code}\n${out}`);
    assert.match(out, /第 1 项未判定/, out);
    assert.match(out, /SKIP/, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyPath, { recursive: true, force: true });
  }
});

test('③ lib/adapters/ 下新增带裸插值的 sink → 第 1 项命中它', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, 'lib', 'adapters'), { recursive: true });
    writeFileSync(
      join(root, 'lib', 'adapters', 'tmp-sink.js'),
      'export function f(runCommand, from) {\n  return runCommand(`git log --grep="${from}"`);\n}\n',
      'utf8',
    );
    const { code, out } = runScript(root);
    assert.notEqual(code, 0, `应当非 0 退出，实际 ${code}\n${out}`);
    assert.match(out, /lib\/adapters\/tmp-sink\.js/, out);
    assert.match(out, /自指命中未登记/, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ④ #84：探测必须**镜像执行**。判据引擎要读到 `git diff` 输出，执行就是管道；探测若放宽成
// `stdio:'ignore'`，禁管道环境里探测通过、执行 EPERM，环境限制就被误报成引擎故障。
test('④ 探测与执行同一 stdio（管道）；EPERM 说「禁止捕获」而不是「未安装」', () => {
  const calls = [];
  const fake = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const error = new Error('spawnSync git EPERM');
    error.code = 'EPERM';
    throw error;
  };
  const why = gitUsable(fake);
  assert.deepEqual(
    calls[0].opts.stdio,
    ['ignore', 'pipe', 'pipe'],
    '探测的 stdio 必须与执行一致（执行要读 git diff 输出），否则受限环境必然误报',
  );
  assert.match(why, /禁止捕获/, why);
  assert.doesNotMatch(why, /未安装/, why);
  assert.match(why, /EPERM/, '原因要带上真实 errno，别只说「git 不可用」');
});

test('④b ENOENT → 才说「未安装 git」', () => {
  const fake = () => { const error = new Error('spawnSync git ENOENT'); error.code = 'ENOENT'; throw error; };
  assert.match(gitUsable(fake), /未安装/, 'ENOENT 是唯一能断言「没装」的证据');
});

// ④c 非环境类异常（引擎/签名坏了）不得被当成 SKIP：必须抛出去走 failSelf。
test('④c 未知 errno → 抛出（走「自检自身出错」通道，不混进 SKIP）', () => {
  const fake = () => { const error = new Error('boom'); error.code = 'EWHATEVER'; throw error; };
  assert.throws(() => gitUsable(fake), /boom/);
});

// ⑥ #84 审校的核心洞：探测通过、执行才 EPERM → 结论必须是 SKIP（没有判定力），
// 不得是 error（「自检自身出错」）。main() 见 skipped 就打印「第 1 项未判定」并 exit 0。
test('⑥ 探测通过但执行 EPERM → SKIP（不是「自检自身出错」）', () => {
  const calls = [];
  const fake = (cmd, args) => {
    calls.push(args);
    if (args.includes('--version')) return ''; // 探测这一步放行
    const error = new Error('spawnSync git EPERM');
    error.code = 'EPERM';
    throw error;
  };
  const self = scanSelfHits([], fake);
  assert.equal(self.error, undefined, '环境限制不能被当成引擎故障');
  assert.equal(self.skipped, true, `应当是 SKIP，实际 ${JSON.stringify(self)}`);
  assert.match(self.reason, /禁止捕获/, self.reason);
  assert.doesNotMatch(self.reason, /自检自身出错|未安装/, 'SKIP 理由必须是「环境没判定力」，不是故障/未装');
});

// ⑤ #84：git 不可用 + 白名单坏 → 仍走「自检自身出错」通道，不能静默 SKIP 成 exit 0。
test('⑤ git 不可用 + 白名单坏 → 含「自检自身出错」且 exit≠0', () => {
  const root = fixture();
  const emptyPath = mkdtempSync(join(tmpdir(), 'cs-nopath-'));
  try {
    writeFileSync(join(root, 'scripts', 'constraint-self-allow.json'), '[{broken', 'utf8');
    const { code, out } = runScript(root, { ...process.env, PATH: emptyPath, Path: emptyPath });
    assert.notEqual(code, 0, `应当非 0 退出，实际 ${code}\n${out}`);
    assert.match(out, /自检自身出错/, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyPath, { recursive: true, force: true });
  }
});
