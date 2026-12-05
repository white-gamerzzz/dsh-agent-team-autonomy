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
    error.syscall = 'spawnSync git'; // 真实 spawnSync 错误带 syscall；captureRefused 靠它分档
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
    error.syscall = 'spawnSync git';
    throw error;
  };
  const self = scanSelfHits([], fake);
  assert.equal(self.error, undefined, '环境限制不能被当成引擎故障');
  assert.equal(self.skipped, true, `应当是 SKIP，实际 ${JSON.stringify(self)}`);
  assert.match(self.reason, /禁止捕获/, self.reason);
  assert.doesNotMatch(self.reason, /自检自身出错|未安装/, 'SKIP 理由必须是「环境没判定力」，不是故障/未装');
});

// ⑥b #84 审校·高（反向钉）：fs 层 EPERM 不是「环境禁捕获」。syscall 不锚的话，
// mkdir/mkdtemp 的 EPERM 会被降级成 SKIP、脚本打 PASS 且 exit 0 —— 闸假绿。
// 通过既有出口 gitUsable 验证（captureRefused 不单独导出）：fs 形状的 EPERM 必须抛出（走 FAIL），
// 绝不能返回「禁止捕获」的 SKIP 理由。
test('⑥b fs 层 EPERM（syscall=mkdir）→ 抛出走 FAIL，不得判成「禁止捕获」', () => {
  const fake = () => { const error = new Error('spawn mkdir EPERM'); error.code = 'EPERM'; error.syscall = 'mkdir'; throw error; };
  assert.throws(() => gitUsable(fake), /EPERM/, 'fs EPERM 必须当真故障抛出');
  assert.throws(
    () => gitUsable(() => { const e = new Error('copyfile EPERM'); e.code = 'EPERM'; e.syscall = 'copyfile'; throw e; }),
    /EPERM/,
  );
  // syscall 缺失也不认：宁可响 FAIL，不静默放过。
  assert.throws(() => gitUsable(() => { const e = new Error('EPERM no syscall'); e.code = 'EPERM'; throw e; }), /EPERM/);
});

// ⑥c #84 审校·高（端到端钉）：fs 层 EPERM 发生在 scanSelfHits 内部（mkdtemp 写不了临时目录）
// 时，结论必须是 error（FAIL），绝不能是 skipped（SKIP）。用真实 fs 复现：把 TEMP 指到只读目录。
test('⑥c scanSelfHits 里 fs 层 EPERM → error（不得 skipped）', (t) => {
  // Windows 上 chmod 只读位基本无效（mode 被忽略），所以直接用系统级只读目录探针；
  // 非管理员下 `C:\Windows\System32\config` 写入必 EPERM。环境差异导致探针不成立时如实 SKIP。
  const readonlyDir = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'config');
  let epermReproduced = false;
  let probeCode = '';
  try {
    mkdtempSync(join(readonlyDir, 'cs-eperm-'));
  } catch (error) {
    probeCode = String(error.code);
    if (error.code === 'EPERM' || error.code === 'EACCES') epermReproduced = true;
  }
  if (!epermReproduced) {
    return t.skip(`当前环境可写 ${readonlyDir}（管理员/ACL 差异，探针 code=${probeCode}），无法真实复现 fs EPERM`);
  }
  const oldTemp = process.env.TEMP;
  const oldTmp = process.env.TMP;
  process.env.TEMP = readonlyDir;
  process.env.TMP = readonlyDir;
  try {
    const fake = (cmd, args) => (args.includes('--version') ? '' : assert.fail('探测不该走到执行'));
    const self = scanSelfHits([], fake);
    assert.equal(self.skipped, false, `fs 故障绝不能降级成 SKIP：${JSON.stringify(self)}`);
    assert.ok(self.error, '必须是 error（FAIL）');
    assert.match(String(self.error.code), /^EPERM|EACCES$/);
    assert.doesNotMatch(String(self.error.syscall ?? ''), /^spawn/, '确实是 fs 层（mkdtemp），不是 spawn');
  } finally {
    process.env.TEMP = oldTemp;
    process.env.TMP = oldTmp;
  }
});

// ⑦ #84 审校·低（端到端钉）：scanSelfHits 返回 {error} 后，main 必须打「自检自身出错」且 exit≠0。
// 脚本级无法注入 gitUsable 的 exec，所以分两半钉：
//   (a) 进程内：gitUsable 抛未知 errno → scanSelfHits 返回 {error} 而不是 skipped/上抛裸崩；
//   (b) 脚本级：让 checkDiff（try 内同一 catch 通道）抛错 → 断言统一文案 + exit≠0。
test('⑦a 未知 errno 在 scanSelfHits 内 → 返回 {error}，不裸崩、不 SKIP', () => {
  const fake = () => { const error = new Error('engine boom'); error.code = 'EWHATEVER'; throw error; };
  const self = scanSelfHits([], fake);
  assert.equal(self.skipped, false, JSON.stringify(self));
  assert.match(String(self.error?.message), /engine boom/);
});

test('⑦b 判据引擎在 try 内抛错 → 脚本含「自检自身出错」且 exit≠0', () => {
  const root = fixture();
  try {
    writeFileSync(
      join(root, 'lib', 'studio-constraints.js'),
      "export const BUILTIN = [];\nexport function checkDiff() { throw new Error('engine boom (#84 ⑦b 注入)'); }\n",
      'utf8',
    );
    const { code, out } = runScript(root);
    assert.notEqual(code, 0, `应当非 0 退出，实际 ${code}\n${out}`);
    assert.match(out, /自检自身出错/, out);
    assert.doesNotMatch(out, /^\s*PASS/m, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
