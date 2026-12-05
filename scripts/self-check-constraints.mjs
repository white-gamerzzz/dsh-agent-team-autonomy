#!/usr/bin/env node
// #81 判据自检（观测层，不是判据层）：钉住判据自己的三处边界。
//
//   1. 自指命中：判据源码里不许出现会被自己命中的 sink 模板（#77 踩过：注释里写了真实样例，
//      判据扫自己就 FAIL，靠人工发现）。做法：把 lib/**/*.js 全量当「新增行」跑一遍
//      shell-template-injection，命中集合必须等于 scripts/constraint-self-allow.json。
//      新增命中 → 失败；白名单条目不再命中 → 也失败（白名单会腐烂，得有人删）。
//   2. 条数漂移：全仓 .md 与 lib/tools.js 里的「内置 N 条」必须等于 BUILTIN.length。
//   3. gate: safe 台账：把生产代码里的 `// gate: safe` 出口全量列出并计数，只统计不判定。
//
// 白名单用「路径 + 该行原文」做身份，不用行号：行号会在任何人往上面插一行时全部失效，
// 那是噪音不是信号；原文变了才是真该重看一遍。line 字段只留给人看，不参与匹配。
//
// 退出码：1/2 任一失败 → 1；3 只打印。git 不可用（`git --version` 跑不起来）或 checkDiff
// 返回 UNKNOWN → 第 1 项 SKIP（显著标出 + 汇总行说明覆盖缺口），按 exit 0 处理，因为此时它
// 没有判定力。**其余任何异常一律 FAIL**（打印堆栈 + exit 1）：判据引擎崩了、白名单 JSON 坏了、
// checkDiff 改了签名，这些和「本机没有 git」完全是两回事，混进 SKIP 通道就是无声失效（#83）。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, checkDiff } from '../lib/studio-constraints.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ALLOW_PATH = join(HERE, 'constraint-self-allow.json');

const INJECTION_ID = 'shell-template-injection';
const COUNT_TEXT = /内置\s*(\d+)\s*条/g;
// 与 lib/studio-constraints.js 的 GATE_SAFE 同形，但**锚在注释开头**：真豁免是一条只有
// `// gate: safe <理由>` 的注释；而「文档里提到这个语法」的句子（判据自己的 check/action
// 描述、本文件的说明）不算出口。判据那边不锚是因为它要认整行任意位置，这里统计的是「谁在用」。
const GATE_SAFE = /^\/\/\s*gate:\s*safe\s+(\S.*)$/;

const SKIP_DIRS = new Set(['node_modules', '.git', '.coordinate', 'dist', 'coverage', '.vite']);
// 台账只扫生产代码：test/ 里的 gate 是被测样例，不是真的豁免。
const LEDGER_DIRS = ['lib', 'scripts'];

/** 仓库内文件（相对路径，正斜杠），跳过依赖/构建/工作区目录。 */
function walk(dir = ROOT, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).replace(/\\/g, '/'));
  }
  return out;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function keyOf(path, snippet) {
  return `${path}\u0000${snippet}`;
}

function loadAllow() {
  if (!existsSync(ALLOW_PATH)) return [];
  const raw = JSON.parse(readFileSync(ALLOW_PATH, 'utf8').replace(/^\uFEFF/, ''));
  return Array.isArray(raw) ? raw : (raw.entries ?? []);
}

/** lib/ 下所有 .js（含 adapters/ 等子目录）：只收集路径，不改白名单机制。 */
function libFiles() {
  const out = [];
  for (const path of walk(join(ROOT, 'lib'))) {
    // lib/web-dist/ 是打包产物（源码在 web/），扫它只会把 bundle 里的第三方正则算成自指命中。
    if (path.endsWith('.js') && !path.startsWith('lib/web-dist/')) out.push(path);
  }
  return out;
}

/**
 * git 到底能不能跑。返回 null = 能用；否则返回**如实的**原因（#84）。
 * `stdio: 'ignore'`：这个探测不需要输出，用管道会让「禁管道 stdio」的沙箱（如审校只读沙箱）
 * 以 EPERM 失败，把「git 装着、只是不许捕获子进程输出」谎报成「git 不可用」。
 * exec 可注入，供用例模拟 EPERM / ENOENT。
 */
export function gitUsable(exec = execFileSync) {
  try {
    exec('git', ['--version'], { stdio: 'ignore' });
    return null;
  } catch (error) {
    if (error?.code === 'ENOENT') return '未安装 git（PATH 里找不到 git 可执行文件）';
    return `本环境禁止捕获子进程输出（${error?.code ?? error?.message ?? '未知错误'}；git 本身可能可用）`;
  }
}

/**
 * 1. 自指命中：把 lib/**\/*.js 复制进一个临时 git 仓（未跟踪 = 全新增行），跑真实 checkDiff。
 * @returns {{skipped:boolean, reason?:string, error?:Error, hits?:Array, newHits?:Array, stale?:Array}}
 */
function scanSelfHits(allow) {
  const files = libFiles();
  const why = gitUsable();
  if (why) return { skipped: true, reason: why };
  const tmp = mkdtempSync(join(tmpdir(), 'cs-selfcheck-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'self-check@local');
    git('config', 'user.name', 'self-check');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    for (const path of files) {
      const dst = join(tmp, path);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(join(ROOT, path), dst);
    }

    const res = checkDiff(tmp, { scope: ['lib'], constraints: BUILTIN });
    if (res.verdict === 'UNKNOWN') return { skipped: true, reason: res.reason ?? 'git 判不了' };

    const hits = res.hits
      .filter((h) => h.id === INJECTION_ID)
      .map((h) => ({ path: h.path, line: h.line, snippet: snippetAt(h.path, h.line), evidence: h.evidence }));
    const allowed = new Set(allow.map((a) => keyOf(a.path, a.snippet)));
    const hitKeys = new Set(hits.map((h) => keyOf(h.path, h.snippet)));
    return {
      skipped: false,
      hits,
      newHits: hits.filter((h) => !allowed.has(keyOf(h.path, h.snippet))),
      stale: allow.filter((a) => !hitKeys.has(keyOf(a.path, a.snippet))),
    };
  } catch (error) {
    // 走到这里说明不是「git 不可用」——白名单坏了、checkDiff 签名变了、引擎抛了。
    // 这些是自检自身出错，按 FAIL 处理；吞成 SKIP 会让闸静默失效。
    return { skipped: false, error, hits: [], newHits: [], stale: [] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function snippetAt(path, line) {
  try {
    return (readFileSync(join(ROOT, path), 'utf8').split(/\r?\n/)[line - 1] ?? '').trim();
  } catch {
    return '';
  }
}

/** 2. 条数漂移：.md 与 lib/tools.js 里的「内置 N 条」。 */
function scanCountDrift() {
  const files = walk().filter((p) => p.endsWith('.md') || p === 'lib/tools.js');
  const problems = [];
  for (const path of files) {
    let text;
    try { text = readFileSync(join(ROOT, path), 'utf8'); } catch { continue; }
    COUNT_TEXT.lastIndex = 0;
    for (let m = COUNT_TEXT.exec(text); m; m = COUNT_TEXT.exec(text)) {
      const got = Number(m[1]);
      if (got !== BUILTIN.length) {
        problems.push({ path, line: lineOf(text, m.index), text: m[0], got, want: BUILTIN.length });
      }
    }
  }
  return problems;
}

/** 一行里第一个「真注释」`//` 的下标；落在字符串/模板字面量里的不算。没有就返回 -1。 */
function commentAt(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && line[i + 1] === '/') return i;
    if (c === "'" || c === '"' || c === '`') quote = c;
  }
  return -1;
}

/** 3. gate: safe 台账（只统计）。 */
function scanGateSafe() {
  const out = [];
  for (const dir of LEDGER_DIRS) {
    for (const path of walk(join(ROOT, dir))) {
      if (!/\.(?:js|mjs|cjs)$/.test(path)) continue;
      let text;
      try { text = readFileSync(join(ROOT, path), 'utf8'); } catch { continue; }
      text.split(/\r?\n/).forEach((line, i) => {
        // 只认真注释：判据自己的 check/action 描述里也写着 `// gate: safe <理由>`，
        // 那是文案不是豁免，混进台账会让「谁在用出口」这个数字直接失真。
        const at = commentAt(line);
        if (at < 0) return;
        const m = GATE_SAFE.exec(line.slice(at));
        if (!m) return;
        out.push({ path, line: i + 1, reason: m[1].replace(/[\s'"`,;)]+$/, '').trim() });
      });
    }
  }
  return out;
}

/**
 * 「自检自身出错」唯一通道（#84）：判据引擎崩了、白名单 JSON 坏了、checkDiff 改了签名 ——
 * 这些和「本机没有 git」是两回事，必须同一条文案 + 非 0 退出，混进 SKIP 就是无声失效。
 */
function failSelf(error, what) {
  console.error(`\n!! 自检自身出错（不是「判不了」，按 FAIL 处理）：${what}`);
  console.error(error?.stack ?? String(error));
  return `${what}：${error?.message ?? String(error)} —— 没有判定力，不能当通过`;
}

function main() {
  const problems = [];

  // 白名单先读一遍：它与 git 能不能用无关，不能只在第 1 项跑得动时才校验，
  // 否则「git 不可用 + 白名单坏」会静默 SKIP 成 exit 0。
  let allow = [];
  let allowErr = null;
  try { allow = loadAllow(); } catch (error) { allowErr = error; }
  if (allowErr) problems.push(failSelf(allowErr, '白名单 scripts/constraint-self-allow.json 读不了'));

  console.log('== 1. 自指命中（lib/**/*.js 全量当新增行跑 shell-template-injection）==');
  const self = allowErr ? { skipped: true, reason: '白名单读不了，无从判定' } : scanSelfHits(allow);
  if (self.error) {
    problems.push(failSelf(self.error, '第 1 项跑不动'));
  } else if (self.skipped) {
    console.log('');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.log(`!! SKIP：第 1 项未判定（${self.reason}）`);
    console.log('!! 自指命中这项在本次运行里没有判定力，覆盖缺口见末尾汇总');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  } else {
    console.log(`实际命中 ${self.hits.length} 条，白名单 ${allow.length} 条`);
    for (const h of self.hits) console.log(`  ${h.path}:${h.line} — ${h.evidence}`);
    for (const h of self.newHits) {
      problems.push(`自指命中未登记：${h.path}:${h.line} — ${h.evidence}\n    行内容：${h.snippet}\n    → 改措辞躲开，或加进 scripts/constraint-self-allow.json（带理由）`);
    }
    for (const a of self.stale) {
      problems.push(`白名单失效：${a.path} 的这条已不再命中（${a.snippet}）\n    → 删掉这条，白名单会腐烂`);
    }
  }

  console.log('\n== 2. 条数漂移（全仓 .md + lib/tools.js 的「内置 N 条」）==');
  const drift = scanCountDrift();
  console.log(`BUILTIN.length = ${BUILTIN.length}；不一致 ${drift.length} 处`);
  for (const d of drift) {
    problems.push(`条数漂移：${d.path}:${d.line} 写「${d.text}」，应为 ${d.want}`);
  }

  console.log('\n== 3. gate: safe 台账（lib/ + scripts/，只统计）==');
  const gates = scanGateSafe();
  console.log(`共 ${gates.length} 处`);
  for (const g of gates) console.log(`  ${g.path}:${g.line} — ${g.reason || '（理由为空，判据不认它当出口）'}`);

  if (problems.length) {
    console.log(`\nFAIL（${problems.length} 条）`);
    for (const p of problems) console.log(`- ${p}`);
    return 1;
  }
  // 通过也要把覆盖缺口写在最后一行：SKIP 不是 PASS，别让「全绿」把未判定盖过去。
  if (self.skipped) {
    console.log(`\nPASS（注意：第 1 项未判定 —— ${self.reason}）`);
    return 0;
  }
  console.log('\nPASS');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
