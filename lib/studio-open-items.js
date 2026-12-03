/**
 * dsh-agent-team-autonomy / studio-open-items —— 「还剩什么」的可核验落盘（issue #42 A：后端）。
 *
 * 落盘：`<项目根>/.coordinate/open.json`
 *   { version, checkedAt, lastCheck: { at, results: { [key]: {state,value,reason} } },
 *     items: [{ key, title, detail, probe, snapshot, verifiedAt, verifiedBy, doneAt, doneBy }] }
 *
 * 为什么要它：长对话被压缩后，「还剩什么」只活在摘要文本里，做完的事不会自己失效。
 * 这里把它变成可核验条目：机器只回答「和上次比变了没有」（probe，本地毫秒级），
 * 人/Agent 按记忆回答「这算不算完成」（verifiedAt / doneAt）。机器永不下结论。
 *
 * 节流（用户 m39440）：probe 是幂等的本地 stat，但每轮心跳都跑没必要 —— 默认
 * CHECK_THROTTLE_MS（3 小时）内直接用上次结果，一个 probe 都不碰。
 * 手动重跑：删掉 open.json 里的 `checkedAt`（或调用方传 force:true），不额外开工具口子。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { lettersRoot } from './studio-letters.js';

export const OPEN_FILE = 'open.json';
/** 机器比对节流：3 小时内不重跑 probe（一个都不碰），直接用上次结果。 */
export const CHECK_THROTTLE_MS = 3 * 60 * 60 * 1000;
/** verifiedAt 超过 7 天没复核 → stale（心跳/面板要报出来，不许无声无息挂着）。 */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** 面板只显示短标签；条目多了自己去看 open.json。 */
export const MAX_VIEW_ITEMS = 8;
const STUDIO_DIR = '.coordinate';
const SCHEMA = 1;
const GIT_TIMEOUT_MS = 5000;

/** 条目永远落到主仓根（与信件/心跳同口径），不落进副本。 */
export function openRoot(p) {
  try { return lettersRoot(p); } catch { return String(p ?? ''); }
}

export function openPath(root) {
  return join(openRoot(root), STUDIO_DIR, OPEN_FILE);
}

/** 字段归一：坏值一律降级成空串/空对象，一个手改坏文件不该炸掉心跳。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const probe = raw.probe && typeof raw.probe === 'object' ? raw.probe : null;
  const snapshot = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : null;
  return {
    key: String(raw.key ?? '').trim(),
    title: String(raw.title ?? '').trim(),
    detail: String(raw.detail ?? ''),
    probe: probe ? { ...probe } : null,
    snapshot: snapshot ? { value: String(snapshot.value ?? 'absent'), at: String(snapshot.at ?? '') } : null,
    verifiedAt: String(raw.verifiedAt ?? ''),
    verifiedBy: String(raw.verifiedBy ?? ''),
    doneAt: String(raw.doneAt ?? ''),
    doneBy: String(raw.doneBy ?? ''),
  };
}

/**
 * 读 open.json。坏文件/不存在都返回空壳，绝不抛。
 * 容忍裸数组（手写格式）、容忍 lastCheck 缺失（→ 当作「该跑了」）。
 */
export function readOpen(root) {
  const empty = { version: SCHEMA, checkedAt: '', lastCheck: null, items: [] };
  let raw;
  try { raw = JSON.parse(readFileSync(openPath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return empty; }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  const items = list.map(normalizeItem).filter((item) => item && item.key);
  const check = raw?.lastCheck && typeof raw.lastCheck === 'object' ? raw.lastCheck : null;
  const results = check?.results && typeof check.results === 'object' ? check.results : null;
  const checkedAt = String(check?.at ?? raw?.checkedAt ?? '');
  return {
    version: SCHEMA,
    checkedAt: Number.isFinite(Date.parse(checkedAt)) ? checkedAt : '',
    lastCheck: results ? { at: checkedAt, results } : null,
    items,
  };
}

/** 原子写。条目只由 Agent 写；这里不建 DSL、不校验语义。 */
export function writeOpen(root, data) {
  const file = openPath(root);
  const items = (Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []))
    .map(normalizeItem).filter(Boolean);
  const body = {
    version: SCHEMA,
    checkedAt: String(data?.checkedAt ?? ''),
    lastCheck: data?.lastCheck ?? null,
    items,
  };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  try { renameSync(tmp, file); } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件清不掉不挡主流程 */ }
    throw error;
  }
  return body;
}

function probePathOf(root, p) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  return isAbsolute(raw) ? raw : resolve(openRoot(root), raw);
}

/** repo 可给绝对路径、名字（本仓根或其兄弟目录下的同名目录）；空 = 本仓根。 */
function repoDirOf(root, repo) {
  const raw = String(repo ?? '').trim();
  if (!raw) return openRoot(root);
  if (isAbsolute(raw)) return existsSync(raw) ? raw : '';
  const base = openRoot(root);
  for (const dir of [resolve(base, raw), resolve(dirname(base), raw)]) {
    if (existsSync(dir)) return dir;
  }
  return '';
}

/**
 * 跑一次 probe。三种，全部本地毫秒级：
 *   {kind:'path', path}                 → present / absent
 *   {kind:'hash', path}                 → sha256 前 16 位 / absent
 *   {kind:'git-contains', repo, sha}    → yes / no / absent
 * `ok:false` 表示「跑不动」（路径没了、git 报错、未知 kind）→ 上层判 unverifiable，不划掉。
 * @returns {{ok:boolean, value:string, reason?:string}}
 */
export function runProbe(probe, root) {
  const kind = String(probe?.kind ?? '').trim().toLowerCase();
  try {
    if (kind === 'path') {
      const file = probePathOf(root, probe?.path);
      if (!file) return { ok: false, value: 'absent', reason: 'probe.path 缺失' };
      return { ok: true, value: existsSync(file) ? 'present' : 'absent' };
    }
    if (kind === 'hash') {
      const file = probePathOf(root, probe?.path);
      if (!file) return { ok: false, value: 'absent', reason: 'probe.path 缺失' };
      if (!existsSync(file)) return { ok: true, value: 'absent' };
      return { ok: true, value: createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16) };
    }
    if (kind === 'git-contains') {
      const dir = repoDirOf(root, probe?.repo);
      const sha = String(probe?.sha ?? '').trim();
      if (!dir) return { ok: false, value: 'absent', reason: '找不到 repo' };
      if (!sha) return { ok: false, value: 'absent', reason: 'probe.sha 缺失' };
      try {
        execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
          stdio: 'ignore', timeout: GIT_TIMEOUT_MS, windowsHide: true,
        });
        return { ok: true, value: 'yes' };
      } catch (error) {
        // 退出码 1 = 确实不是祖先（合法结论）；128/超时等 = 跑不动。
        if (error?.status === 1) return { ok: true, value: 'no' };
        return { ok: false, value: 'absent', reason: `git 跑不动（${error?.status ?? error?.message ?? 'error'}）` };
      }
    }
    return { ok: false, value: 'absent', reason: `未知 probe kind：${kind || '(空)'}` };
  } catch (error) {
    return { ok: false, value: 'absent', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 对照 snapshot 判 unchanged / changed / unverifiable。纯函数（probe 可注入，好测）。
 * 无 probe、无 snapshot 的条目一律 unverifiable —— 没有基线就谈不上「变了没有」。
 * @returns {Array<{key,title,state,value,reason}>}
 */
export function evaluateProbes(items, { root, probe = runProbe } = {}) {
  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    const it = normalizeItem(item);
    if (!it) continue;
    if (!it.probe || !it.snapshot) {
      rows.push({ key: it.key, title: it.title, state: 'unverifiable', value: it.snapshot?.value ?? 'absent', reason: '无 probe 或无基线' });
      continue;
    }
    const res = typeof probe === 'function' ? probe(it.probe, root) : { ok: false, value: 'absent' };
    if (!res || res.ok === false) {
      rows.push({ key: it.key, title: it.title, state: 'unverifiable', value: String(res?.value ?? 'absent'), reason: String(res?.reason ?? '') });
      continue;
    }
    const same = String(res.value) === String(it.snapshot.value);
    rows.push({ key: it.key, title: it.title, state: same ? 'unchanged' : 'changed', value: String(res.value), reason: '' });
  }
  return rows;
}

/** 把比对结果与条目拼成视图行：补 stale（verifiedAt 超 7 天 / 从未复核）。 */
export function decorateRows(items, results, now = Date.now()) {
  const rows = [];
  const byKey = results && typeof results === 'object' ? results : {};
  for (const it of (Array.isArray(items) ? items : []).map(normalizeItem).filter(Boolean)) {
    const done = Boolean(it.doneAt);
    const cached = byKey[it.key] ?? { state: 'unverifiable', value: it.snapshot?.value ?? 'absent', reason: '未比对' };
    const verifiedMs = Date.parse(it.verifiedAt) || 0;
    const stale = !done && (!verifiedMs || now - verifiedMs > STALE_MS);
    rows.push({
      key: it.key,
      title: it.title,
      state: done ? 'done' : String(cached.state ?? 'unverifiable'),
      value: String(cached.value ?? 'absent'),
      reason: String(cached.reason ?? ''),
      verifiedAt: it.verifiedAt,
      stale,
      done,
    });
  }
  return rows;
}

/** 计数：total 只算未完成条目。 */
export function summarizeOpen(rows) {
  const live = (Array.isArray(rows) ? rows : []).filter((row) => !row.done);
  return {
    total: live.length,
    changed: live.filter((row) => row.state === 'changed').length,
    unverified: live.filter((row) => row.state === 'unverifiable').length,
    stale: live.filter((row) => row.stale).length,
  };
}

/**
 * 机器那趟（便宜的一趟）。三条跳过规则：
 *   - open.json 不存在 → 什么都不做（不在每个仓里凭空建文件）。
 *   - 忙（`busy:true`，由调用方用现有 live.json 的 inFlight 判）→ 一个 probe 都不跑，
 *     沿用上次结果，`checkedAt` 不动；等仓闲下来再说。
 *   - 3 小时节流内 → 直接用上次结果。
 * 只在已经发生的 code_op heartbeat / messenger 调用里搭车，绝不自己起轮次或定时器。
 * @returns {{ran:boolean, checkedAt:string, rows:Array}}
 */
export function checkOpenItems(root, { now = Date.now(), throttleMs = CHECK_THROTTLE_MS, force = false, busy = false, probe = runProbe, write = true } = {}) {
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { ran: false, checkedAt: '', rows: [] };
  const data = readOpen(root);
  const stamp = new Date(now).toISOString();
  const lastMs = Date.parse(data.checkedAt) || 0;
  if ((busy && !force) || (!force && lastMs && now - lastMs < throttleMs && data.lastCheck)) {
    return { ran: false, checkedAt: data.checkedAt, rows: decorateRows(data.items, data.lastCheck?.results ?? null, now) };
  }
  const results = {};
  for (const row of evaluateProbes(data.items, { root, probe })) {
    results[row.key] = { state: row.state, value: row.value, reason: row.reason };
  }
  const next = { ...data, checkedAt: stamp, lastCheck: { at: stamp, results } };
  if (write) {
    try { writeOpen(root, next); } catch { /* 视图写不进去不挡心跳 */ }
  }
  return { ran: true, checkedAt: stamp, rows: decorateRows(data.items, results, now) };
}

/** 只读最近一次机器比对结果（live.json 用：不跑 probe，不写盘）。 */
export function readOpenCheckSync(root, now = Date.now()) {
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { checkedAt: '', items: [], total: 0, changed: 0, unverified: 0, stale: 0 };
  const data = readOpen(root);
  const rows = decorateRows(data.items, data.lastCheck?.results ?? null, now);
  return { checkedAt: data.checkedAt, items: rows, ...summarizeOpen(rows) };
}

/**
 * 心跳要的行（没有该报的就返回空数组）：
 *   - 机器报「变了」/ 挂太久的条目 —— 只有这几条会惊动 Agent。
 *   - 一句读取口，别把 detail 塞进上下文。
 */
export function openHeartbeatLines(rows) {
  const live = (Array.isArray(rows) ? rows : []).filter((row) => !row.done);
  const changed = live.filter((row) => row.state === 'changed');
  const stale = live.filter((row) => row.stale);
  const unverified = live.filter((row) => row.state === 'unverifiable');
  const counts = [];
  if (changed.length) counts.push(`变了 ${changed.length}`);
  if (stale.length) counts.push(`挂太久 ${stale.length}`);
  if (unverified.length) counts.push(`核不了 ${unverified.length}`);
  if (!counts.length) return [];
  const lines = [`待办 ${live.length}：${counts.join(' · ')}`];
  const keys = [...new Set([...changed, ...stale].slice(0, 4).map((row) => row.key))];
  if (keys.length) lines.push(`待办待核（detail 见 .coordinate/open.json）：${keys.join(' ')}`);
  return lines;
}

/** 面板一行摘要（live.json 的 openItems 之外的文本版）。 */
export function openItemsText(view) {
  if (!view || !view.total) return '';
  const bits = [`共 ${view.total}`];
  if (view.changed) bits.push(`变了 ${view.changed}`);
  if (view.unverified) bits.push(`核不了 ${view.unverified}`);
  if (view.stale) bits.push(`挂太久 ${view.stale}`);
  return `待办 ${bits.join(' · ')}`;
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-open-items.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-open-items demo FAIL: ${msg}`); };
  const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');

  const root = await mkdtemp(join(tmpdir(), 'cs-open-'));
  try {
    await mkdir(join(root, '.coordinate'), { recursive: true });
    const now = Date.parse('2026-12-03T10:00:00Z');
    const marker = join(root, 'marker.txt');
    const file = join(root, 'hash.txt');
    await writeFile(file, 'hello', 'utf8');

    // 真 git 仓：A → B；分支上的 C 不是 HEAD 的祖先。
    const repo = join(root, 'dsh-agent-team-autonomy');
    await mkdir(repo, { recursive: true });
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'A']);
    const shaA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'B']);
    git(['checkout', '-q', '-b', 'side']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'C']);
    const shaC = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    git(['checkout', '-q', '-']);

    const hashNow = runProbe({ kind: 'hash', path: 'hash.txt' }, root).value;
    const weekAgo = new Date(now - 8 * 24 * 3600_000).toISOString();
    const items = [
      { key: 'path-flip', title: '标记文件出现', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' } },
      { key: 'hash-stable', title: '文件没动', probe: { kind: 'hash', path: 'hash.txt' }, snapshot: { value: hashNow } },
      { key: 'git-yes', title: 'A 已在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaA }, snapshot: { value: 'no' } },
      { key: 'git-no', title: 'C 不在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaC }, snapshot: { value: 'yes' } },
      { key: 'git-absent', title: '仓没了', probe: { kind: 'git-contains', repo: 'no-such-repo', sha: shaA }, snapshot: { value: 'yes' } },
      { key: 'pure-sign', title: '纯签字', detail: '无 probe', probe: null, snapshot: null, verifiedAt: weekAgo },
      { key: 'old', title: '复核过期', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' }, verifiedAt: weekAgo },
    ];
    writeOpen(root, { items });
    await writeFile(marker, 'here', 'utf8');
    // probe 调用计数只覆盖真正带 probe + 基线的条目。
    const probed = items.filter((it) => it.probe && it.snapshot).length;

    // ① probe 三种取值（changed / unchanged / unverifiable）
    const byKey = Object.fromEntries(evaluateProbes(items, { root }).map((row) => [row.key, row]));
    assert(byKey['path-flip'].state === 'changed', 'path absent→present 判 changed');
    assert(byKey['hash-stable'].state === 'unchanged', 'hash 未变判 unchanged');
    assert(byKey['git-yes'].value === 'yes' && byKey['git-yes'].state === 'changed', 'git-contains yes');
    assert(byKey['git-no'].value === 'no' && byKey['git-no'].state === 'changed', 'git-contains no');
    assert(byKey['git-absent'].state === 'unverifiable', 'repo 找不到 → unverifiable');
    assert(byKey['pure-sign'].state === 'unverifiable', '无 probe → unverifiable');

    // ② 节流：3 小时内跳过（probe 一次都不调）；超期才跑并刷新 checkedAt。
    let calls = 0;
    const stub = (probe) => { calls += 1; return runProbe(probe, root); };
    const first = checkOpenItems(root, { now, probe: stub });
    assert(first.ran && calls === probed, `首次该跑全部 probe（实际 ${calls}）`);
    assert(first.rows.find((row) => row.key === 'path-flip').state === 'changed', '首跑即 changed');
    assert(first.rows.find((row) => row.key === 'old').stale, 'verifiedAt 超 7 天 → stale');
    assert(readOpen(root).checkedAt === new Date(now).toISOString(), 'checkedAt 落盘');
    assert(first.rows.filter((row) => !row.done).length === items.length, 'unverifiable 不划掉');

    calls = 0;
    const cached = checkOpenItems(root, { now: now + 2 * 3600_000, probe: stub });
    assert(!cached.ran && calls === 0, `3 小时内跳过（实际跑了 ${calls}）`);
    assert(cached.rows.length === items.length && cached.rows.find((row) => row.key === 'path-flip').state === 'changed', '缓存结果照用');

    calls = 0;
    const expired = checkOpenItems(root, { now: now + 4 * 3600_000, probe: stub });
    assert(expired.ran && calls === probed, '超 3 小时要真跑');
    assert(readOpen(root).checkedAt === new Date(now + 4 * 3600_000).toISOString(), 'checkedAt 刷新');

    // 删检查点 = 手动重跑口子
    calls = 0;
    const data = readOpen(root);
    writeOpen(root, { ...data, checkedAt: '', lastCheck: null });
    assert(checkOpenItems(root, { now: now + 4 * 3600_000 + 1000, probe: stub }).ran && calls > 0, '无 checkedAt → 当作该跑了');

    // 忙（仓里有 RUNNING 单）：一个 probe 都不跑，checkedAt 不动，沿用上次结果。
    const stampBefore = readOpen(root).checkedAt;
    calls = 0;
    const busySkip = checkOpenItems(root, { now: now + 48 * 3600_000, busy: true, probe: stub });
    assert(!busySkip.ran && calls === 0, `忙时跳过机器比对（实际跑了 ${calls}）`);
    assert(readOpen(root).checkedAt === stampBefore, '忙时 checkedAt 不动');
    assert(busySkip.rows.length === items.length, '忙时仍沿用上次结果');

    // ③ 完成后不再计数、不算 stale
    const doneItems = items.map((it) => (it.key === 'path-flip' ? { ...it, doneAt: new Date(now).toISOString() } : it));
    const doneRows = decorateRows(doneItems, readOpen(root).lastCheck.results, now);
    assert(!doneRows.find((row) => row.key === 'path-flip').stale, '完成条目不算 stale');
    assert(summarizeOpen(doneRows).total === items.length - 1, 'total 只算未完成');

    // ④ 心跳行
    const lines = openHeartbeatLines(doneRows);
    assert(lines[0].includes('待办') && lines.some((line) => line.includes('git-yes')), '心跳行带变了/挂太久的 key: ' + lines.join(' | '));
    assert(openHeartbeatLines(doneRows.map((row) => ({ ...row, done: true }))).length === 0, '全完成 → 无行');
    writeOpen(root, { ...readOpen(root), items: doneItems });
    assert(readOpenCheckSync(root, now).total === items.length - 1, 'live 只读视图能算总数（完成不入）');
    const bare = await mkdtemp(join(tmpdir(), 'cs-open-bare-'));
    assert(readOpenCheckSync(bare).total === 0, '无 open.json → 空视图');
    await rm(bare, { recursive: true, force: true });

    // ⑤ 坏文件不炸
    await writeFile(join(root, '.coordinate', OPEN_FILE), '{bad json', 'utf8');
    assert(readOpen(root).items.length === 0 && checkOpenItems(root, { now }).rows.length === 0, '坏文件当空表');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('studio-open-items: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-open-items.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
