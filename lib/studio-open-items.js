/**
 * dsh-agent-team-autonomy / studio-open-items —— 「还剩什么」的可核验落盘（issue #42 A：后端）。
 *
 * 落盘：`<项目根>/.coordinate/open.json`
 *   { version, checkedAt, lastCheck: { at, results: { [key]: {state,value,reason,link} } },
 *     items: [{ seq, key, title, detail, probe, snapshot, verifiedAt, verifiedBy }] }
 * 清理留痕：`<项目根>/.coordinate/open-archive.json` —— 清掉的条目追加在这里，不真删。
 *
 * 为什么要它：长对话被压缩后，「还剩什么」只活在摘要文本里，做完的事不会自己失效。
 * 这里把它变成可核验条目：机器只回答「和上次比变了没有」（probe，本地毫秒级），
 * 人按记忆回答「这算不算完成」（verifiedAt）。机器永不下完成结论，也永不清除。
 *
 * 固定间隔（用户 m39463）：不看仓忙不忙，满一个间隔就跑；间隔/开关读
 * `.coordinate/open-config.json`（`{ intervalHours, enabled }`，缺省 6 小时、开），坏值回落常量。
 * 因为待办和单是挂在一起的，机器报 `changed` 之后**必须读一次单台账**：
 *   issue.openRef = { seq, key, part } —— 这一单做完待办里的哪一部分。
 *   - 相关单全都 DONE → `readyToClear`（提醒用户去面板点清理，机器不自动清）；
 *   - 还有单在飞      → `inProgress`；
 *   - 一条单都没有    → `noIssue`（提醒该开单）。
 * 只在已经发生的 code_op heartbeat / messenger 调用里搭车，绝不自己起轮次或定时器。
 * 手动重跑：删掉 open.json 里的 `checkedAt`（或调用方传 force:true）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { lettersRoot } from './studio-letters.js';

export const OPEN_FILE = 'open.json';
export const ARCHIVE_FILE = 'open-archive.json';
export const CONFIG_FILE = 'open-config.json';
/** 机器比对间隔：缺省 6 小时（open-config.json 的 intervalHours 可改，坏值回落这里）。 */
export const DEFAULT_INTERVAL_HOURS = 6;
export const CHECK_INTERVAL_MS = DEFAULT_INTERVAL_HOURS * 60 * 60 * 1000;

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

function studioFile(root, name) {
  return join(openRoot(root), STUDIO_DIR, name);
}
export function openPath(root) { return studioFile(root, OPEN_FILE); }
export function archivePath(root) { return studioFile(root, ARCHIVE_FILE); }
export function openConfigPath(root) { return studioFile(root, CONFIG_FILE); }

/**
 * 读 open-config.json（可选文件）：`{ intervalHours, enabled }`。
 * 坏值/坏文件一律回落常量，绝不抛 —— 面板改的就是这个文件，手改坏了不该炸心跳。
 * @returns {{intervalHours:number, intervalMs:number, enabled:boolean}}
 */
export function readOpenConfig(root) {
  const fallback = { intervalHours: DEFAULT_INTERVAL_HOURS, intervalMs: CHECK_INTERVAL_MS, enabled: true };
  let raw;
  try { raw = JSON.parse(readFileSync(openConfigPath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const hours = Number(raw.intervalHours);
  const intervalHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_INTERVAL_HOURS;
  return { intervalHours, intervalMs: intervalHours * 60 * 60 * 1000, enabled: raw.enabled !== false };
}

/**
 * 字段归一：坏值一律降级成空串/空对象，一个手改坏文件不该炸掉心跳。
 * **不裁剪**：未知字段（手写的 doneAt/doneBy/任意扩展）原样带过 —— 所有写回路径都是
 * 「读出来的内存对象整表回写」，白名单裁剪会让它们下一次心跳后静默消失（issue #43）。
 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const probe = raw.probe && typeof raw.probe === 'object' ? raw.probe : null;
  const snapshot = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : null;
  const seq = Number(raw.seq);
  return {
    ...raw,
    /** 待办序号：面板与心跳文案都用它（`待办 #3`）。 */
    seq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
    key: String(raw.key ?? '').trim(),
    title: String(raw.title ?? '').trim(),
    detail: String(raw.detail ?? ''),
    probe: probe ? { ...probe } : null,
    snapshot: snapshot ? { ...snapshot, value: String(snapshot.value ?? 'absent'), at: String(snapshot.at ?? '') } : null,
    verifiedAt: String(raw.verifiedAt ?? ''),
    verifiedBy: String(raw.verifiedBy ?? ''),
  };
}

/**
 * 重复 key：保留第一条、丢弃后面的并 warn（不抛）。
 * results 以 key 为唯一键，重复条目会让比对结果互相覆盖 —— 与其悄悄丢一半，不如第一条说了算。
 */
function dedupeByKey(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (seen.has(item.key)) {
      console.warn(`[code-studio] open.json 重复 key「${item.key}」：保留第一条（seq=${out.find((it) => it.key === item.key)?.seq ?? 0}），丢弃 seq=${item.seq}`);
      continue;
    }
    seen.add(item.key);
    out.push(item);
  }
  return out;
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
  const items = dedupeByKey(list.map(normalizeItem).filter((item) => item && item.key));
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

function writeAtomic(file, body) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  try { renameSync(tmp, file); } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件清不掉不挡主流程 */ }
    throw error;
  }
}

/** 原子写整份 open.json。条目只由 Agent/用户写；这里不建 DSL、不校验语义。 */
export function writeOpen(root, data) {
  const items = dedupeByKey((Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []))
    .map(normalizeItem).filter(Boolean));
  const body = {
    version: SCHEMA,
    checkedAt: String(data?.checkedAt ?? ''),
    lastCheck: data?.lastCheck ?? null,
    items,
  };
  writeAtomic(openPath(root), body);
  return body;
}

/**
 * 读-改-写里**只动自己那一行**：按 key 定位后 merge，不整表覆盖。
 * 这是并发写盘的收敛手段（两个 Agent 同时回写不会互相抹掉对方的条目字段），
 * 但不是互斥：同一毫秒级窗口里仍可能丢一次更新（见 checkOpenItems 上的 ponytail 注释）。
 * @returns {object|null} 更新后的条目；找不到 key 返回 null
 */
export function updateOpenItem(root, key, patch) {
  const latest = readOpen(root);
  const target = String(key ?? '').trim();
  let hit = null;
  const items = latest.items.map((item) => {
    if (item.key !== target) return item;
    hit = normalizeItem({ ...item, ...(patch ?? {}), key: item.key });
    return hit;
  });
  if (!hit) return null;
  writeOpen(root, { ...latest, items });
  return hit;
}

/** 只读 archive 条目（容错裸数组）。 */
export function readArchive(root) {
  let raw;
  try { raw = JSON.parse(readFileSync(archivePath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  return list.filter((item) => item && typeof item === 'object');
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

/**
 * 变了之后对台账：这条待办的关联单是「都做完」还是「还在飞」还是「压根没开单」。
 * @param {string} key 待办主键
 * @param {Array} issues 台账里的单（issue.openRef.key 对上即算关联）
 * @returns {'readyToClear'|'inProgress'|'noIssue'}
 */
export function linkOf(key, issues) {
  const id = String(key ?? '').trim();
  const related = (Array.isArray(issues) ? issues : [])
    .filter((issue) => String(issue?.openRef?.key ?? '').trim() === id);
  if (!related.length) return 'noIssue';
  const allDone = related.every((issue) => String(issue?.status ?? '').toUpperCase() === 'DONE');
  return allDone ? 'readyToClear' : 'inProgress';
}

/** 把比对结果与条目拼成视图行：补 stale / neverVerified（三档，别混一档）与 link。 */
export function decorateRows(items, results, now = Date.now()) {
  const rows = [];
  const byKey = results && typeof results === 'object' ? results : {};
  for (const it of (Array.isArray(items) ? items : []).map(normalizeItem).filter(Boolean)) {
    const cached = byKey[it.key] ?? { state: 'unverifiable', value: it.snapshot?.value ?? 'absent', reason: '未比对' };
    const verifiedMs = Date.parse(it.verifiedAt) || 0;
    rows.push({
      seq: it.seq,
      key: it.key,
      title: it.title,
      state: String(cached.state ?? 'unverifiable'),
      value: String(cached.value ?? 'absent'),
      reason: String(cached.reason ?? ''),
      link: cached.link ? String(cached.link) : '',
      verifiedAt: it.verifiedAt,
      // 三档：从没核过（neverVerified，不吓人、不进 openDue）/ 核过但过期（stale）/ 正常。
      neverVerified: !verifiedMs,
      stale: Boolean(verifiedMs) && now - verifiedMs > STALE_MS,
    });
  }
  return rows;
}

/** 计数（total 是全部未清理的待办）。 */
export function summarizeOpen(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return {
    total: list.length,
    changed: list.filter((row) => row.state === 'changed').length,
    unverified: list.filter((row) => row.state === 'unverifiable').length,
    stale: list.filter((row) => row.stale).length,
    neverVerified: list.filter((row) => row.neverVerified).length,
    readyToClear: list.filter((row) => row.link === 'readyToClear').length,
  };
}

const DONE_STATUS = 'DONE';
async function loadLedger(root) {
  try {
    const { loadIssues } = await import('./studio-store.js');
    return await loadIssues(openRoot(root));
  } catch { return null; }
}

/**
 * 机器那趟（便宜的一趟）。两条跳过规则：
 *   - open.json 不存在 → 什么都不做（不在每个仓里凭空建文件）。
 *   - open-config 的 enabled=false，或上一个间隔内跑过且已有结果 → 直接用上次结果。
 * 跑了之后：变了且台账里有单的，逐个判 readyToClear / inProgress / noIssue，写进 lastCheck。
 * **不自动清、不自动标完成** —— 清不清由用户验完自己决定。
 *
 * @returns {Promise<{ran:boolean, enabled:boolean, checkedAt:string, rows:Array}>}
 * 非幂等上下文：先读到写入之间若有别的写者，会丢它那次更新（文件本身 tmp+rename 不坏）。
 */
// ponytail: 读-改-写整份 open.json，无文件锁/CAS —— 心跳那趟与 Agent 回写并发时，
// 后写者可能带走一次 verifiedAt/snapshot（文件本身 tmp+rename 不坏）。写回只改机器那两个字段、
// 条目更新按 key 定位后 merge（见 updateOpenItem），把窗口压到最小；真要挡并发就上文件锁/单写者队列。
export async function checkOpenItems(root, { now = Date.now(), intervalMs, force = false, probe = runProbe, write = true, issues, config } = {}) {
  const conf = config && typeof config === 'object' ? { ...readOpenConfig(root), ...config } : readOpenConfig(root);
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { ran: false, enabled: conf.enabled, checkedAt: '', rows: [] };
  const data = readOpen(root);
  const cachedRows = decorateRows(data.items, data.lastCheck?.results ?? null, now);
  if (!conf.enabled) return { ran: false, enabled: false, checkedAt: data.checkedAt, rows: cachedRows };
  const lastMs = Date.parse(data.checkedAt) || 0;
  const gap = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0 ? Number(intervalMs) : conf.intervalMs;
  if (!force && lastMs && now - lastMs < gap && data.lastCheck) {
    return { ran: false, enabled: true, checkedAt: data.checkedAt, rows: cachedRows };
  }
  const results = {};
  for (const row of evaluateProbes(data.items, { root, probe })) {
    results[row.key] = { state: row.state, value: row.value, reason: row.reason };
  }
  // 变了 → 必须看单台账：单上带着「这一单做完待办的哪一部分」。
  const changedKeys = Object.keys(results).filter((key) => results[key].state === 'changed');
  if (changedKeys.length) {
    const ledger = Array.isArray(issues) ? { issues } : await loadLedger(root);
    if (ledger) {
      for (const key of changedKeys) results[key].link = linkOf(key, ledger.issues ?? []);
    }
  }
  const stamp = new Date(now).toISOString();
  // 只改自己那两个字段（checkedAt / lastCheck），按最新一次读盘合并，不整表覆盖条目字段。
  let rows = decorateRows(data.items, results, now);
  if (write) {
    try {
      // 写回前重读一次，只覆盖 checkedAt/lastCheck 两个机器字段（条目的 verifiedAt 等别丢）。
      const latest = readOpen(root);
      writeOpen(root, { ...latest, checkedAt: stamp, lastCheck: { at: stamp, results } });
      rows = decorateRows(latest.items, results, now);
    } catch { /* 视图写不进去不挡心跳 */ }
  }
  return { ran: true, enabled: true, checkedAt: stamp, rows };
}

/** 只读最近一次机器比对结果（live.json 用：不跑 probe，不写盘）。 */
export function readOpenCheckSync(root, now = Date.now()) {
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { checkedAt: '', items: [], total: 0, changed: 0, unverified: 0, stale: 0, readyToClear: 0 };
  const data = readOpen(root);
  const rows = decorateRows(data.items, data.lastCheck?.results ?? null, now);
  return { checkedAt: data.checkedAt, items: rows, ...summarizeOpen(rows) };
}

/**
 * 用户验过了：只记 verifiedAt（条目留在 open.json 里，stale 计时归零）。
 * 面板的首选一键 = 先 verify 再 clear（下面那个函数）；Agent 也可以只做这一步。
 */
export function verifyOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const item = updateOpenItem(root, key, { verifiedAt: stamp, verifiedBy: String(by || 'user') });
  return item ? { ok: true, item } : { ok: false, code: 'NOT_FOUND' };
}

/**
 * 清除一条待办：从 open.json 移出，条目追加进 open-archive.json（留痕，不真删）。
 *
 * **只有用户验过才能清**：条目没有 verifiedAt 就拒（`NOT_VERIFIED`）。
 * 路径有两条：面板一次点击（verify + clear 连着做），或用户口头说清、Agent 来跑
 * —— 后者也要求先前已经记过 verifiedAt，机器/Agent 自己无权清。
 * @returns {{ok:boolean, code?:string, archived?:object, message?:string}}
 */
export function clearOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const latest = readOpen(root);
  const target = String(key ?? '').trim();
  const item = latest.items.find((it) => it.key === target);
  if (!item) return { ok: false, code: 'NOT_FOUND', message: `open.json 里没有 ${target || '(空 key)'}` };
  if (!item.verifiedAt) {
    return {
      ok: false,
      code: 'NOT_VERIFIED',
      message: `待办 ${item.seq ? `#${item.seq} ` : ''}${item.key} 还没被用户验过 —— 先让用户看（面板点一下最快），验过才允许清。`,
    };
  }
  const stamp = new Date(now).toISOString();
  const archived = { ...item, clearedAt: stamp, clearedBy: String(by || 'user') };
  // 先落档再移除：两次写之间有窗口，宁可重复留痕也不丢记录。
  writeAtomic(archivePath(root), { version: SCHEMA, items: [...readArchive(root), archived] });
  writeOpen(root, { ...latest, items: latest.items.filter((it) => it.key !== target) });
  return { ok: true, archived };
}

/** 面板一键（用户点击）：先记「验过了」，再清掉。 */
export function verifyAndClearOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const v = verifyOpenItem(root, key, { by, now });
  if (!v.ok) return v;
  return clearOpenItem(root, key, { by, now });
}

/**
 * 心跳要的行（没有该报的就返回空数组）：
 *   - 计数一行（变了 / 单在飞 / 该开单 / 挂太久 / 核不了）；
 *   - 该看哪几条（先去重再截断，别让重叠条目把后面的挤掉）；
 *   - 单已全合、只等用户点头清理的那几条 —— 文案里明确让用户去面板点，比让它跑命令快。
 */
export function openHeartbeatLines(rows) {
  const live = Array.isArray(rows) ? rows : [];
  const changed = live.filter((row) => row.state === 'changed');
  const stale = live.filter((row) => row.stale);
  const unverified = live.filter((row) => row.state === 'unverifiable');
  const inProgress = changed.filter((row) => row.link === 'inProgress');
  const noIssue = changed.filter((row) => row.link === 'noIssue');
  const ready = changed.filter((row) => row.link === 'readyToClear');
  const counts = [];
  if (changed.length) counts.push(`变了 ${changed.length}`);
  if (inProgress.length) counts.push(`单在飞 ${inProgress.length}`);
  if (noIssue.length) counts.push(`该开单 ${noIssue.length}`);
  if (stale.length) counts.push(`挂太久 ${stale.length}`);
  if (unverified.length) counts.push(`核不了 ${unverified.length}`);
  if (!counts.length) return [];
  const lines = [`待办 ${live.length}：${counts.join(' · ')}`];
  const keys = [...new Set([...changed, ...stale].map((row) => row.key))].slice(0, 4);
  if (keys.length) lines.push(`待办待核（detail 见 .coordinate/open.json）：${keys.join(' ')}`);
  if (ready.length) {
    const names = ready.slice(0, 3).map((row) => `${row.seq ? `#${row.seq} ` : ''}\`${row.key}\``).join('、');
    lines.push(`待办 ${names} 的单已经合了，去面板点一下清理（比你让我跑命令快）`);
  }
  return lines;
}

/** 面板一行摘要（live.json 的 openItems 之外的文本版）。 */
export function openItemsText(view) {
  if (!view || !view.total) return '';
  const bits = [`共 ${view.total}`];
  if (view.changed) bits.push(`变了 ${view.changed}`);
  if (view.readyToClear) bits.push(`可清 ${view.readyToClear}`);
  if (view.unverified) bits.push(`核不了 ${view.unverified}`);
  if (view.neverVerified) bits.push(`未核 ${view.neverVerified}`);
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
    // 输出落文件再读：stdio:'pipe' 在受限沙箱里会 EPERM，写 fd 不会。
    const { openSync } = await import('node:fs');
    const revParse = (rev) => {
      const out = join(root, 'rev.txt');
      execFileSync('git', ['-C', repo, 'rev-parse', rev], { stdio: ['ignore', openSync(out, 'w'), 'ignore'] });
      return readFileSync(out, 'utf8').trim();
    };
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'A']);
    const shaA = revParse('HEAD');
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'B']);
    git(['checkout', '-q', '-b', 'side']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'C']);
    const shaC = revParse('HEAD');
    git(['checkout', '-q', '-']);

    const hashNow = runProbe({ kind: 'hash', path: 'hash.txt' }, root).value;
    const weekAgo = new Date(now - 8 * 24 * 3600_000).toISOString();
    const items = [
      { seq: 1, key: 'path-flip', title: '标记文件出现', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' } },
      { seq: 2, key: 'hash-stable', title: '文件没动', probe: { kind: 'hash', path: 'hash.txt' }, snapshot: { value: hashNow } },
      { seq: 3, key: 'git-yes', title: 'A 已在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaA }, snapshot: { value: 'no' } },
      { seq: 4, key: 'git-no', title: 'C 不在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaC }, snapshot: { value: 'yes' } },
      { seq: 5, key: 'git-absent', title: '仓没了', probe: { kind: 'git-contains', repo: 'no-such-repo', sha: shaA }, snapshot: { value: 'yes' } },
      { seq: 6, key: 'pure-sign', title: '纯签字', detail: '无 probe', probe: null, snapshot: null, verifiedAt: weekAgo },
      { seq: 7, key: 'old', title: '复核过期', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' }, verifiedAt: weekAgo },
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

    // ①b 三档：从没核过 ≠ 挂太久（否则新加一条待办就恒报，违反「白天别老被拉起」）。
    const fresh = decorateRows(items, null, now);
    assert(fresh.find((row) => row.key === 'path-flip').neverVerified, '从没核过 → neverVerified');
    assert(!fresh.find((row) => row.key === 'path-flip').stale, '从没核过不算 stale');
    assert(fresh.find((row) => row.key === 'old').stale && !fresh.find((row) => row.key === 'old').neverVerified, '核过但过期才算 stale');
    assert(fresh.find((row) => row.key === 'pure-sign').stale, '签过字但过期也算 stale');
    assert(summarizeOpen(fresh).stale === items.filter((it) => it.verifiedAt).length
      && summarizeOpen(fresh).neverVerified === items.filter((it) => !it.verifiedAt).length, '摘要分开计数');

    // ② 间隔：未到 → probe 零调用；到了 → 真跑（仓里有 RUNNING 单也照跑，不再按忙跳过）。
    let calls = 0;
    const stub = (probe) => { calls += 1; return runProbe(probe, root); };
    const running = [{ id: '9', status: 'RUNNING', openRef: { seq: 1, key: 'path-flip', part: '后端' } }];
    const first = await checkOpenItems(root, { now, probe: stub, issues: running });
    assert(first.ran && calls === probed, `首次该跑全部 probe（实际 ${calls}）`);
    assert(first.rows.find((row) => row.key === 'path-flip').state === 'changed', '首跑即 changed');
    assert(first.rows.find((row) => row.key === 'old').stale, 'verifiedAt 超 7 天 → stale');
    assert(readOpen(root).checkedAt === new Date(now).toISOString(), 'checkedAt 落盘');
    assert(first.rows.length === items.length, 'unverifiable 不划掉');

    calls = 0;
    const cached = await checkOpenItems(root, { now: now + 2 * 3600_000, probe: stub, issues: running });
    assert(!cached.ran && calls === 0, `间隔未到要跳过（实际跑了 ${calls}）`);
    assert(cached.rows.find((row) => row.key === 'path-flip').state === 'changed', '缓存结果照用');

    calls = 0;
    const expired = await checkOpenItems(root, { now: now + 7 * 3600_000, probe: stub, issues: running });
    assert(expired.ran && calls === probed, '超 6 小时要真跑（有 RUNNING 单也跑）');
    assert(readOpen(root).checkedAt === new Date(now + 7 * 3600_000).toISOString(), 'checkedAt 刷新');

    // ③ 变了之后看台账：单全 DONE → readyToClear；有单在飞 → inProgress；没单 → noIssue。
    const linkOfRows = async (issues) => {
      const r = await checkOpenItems(root, { now: now + 13 * 3600_000, probe: stub, issues, force: true });
      return Object.fromEntries(r.rows.map((row) => [row.key, row.link]));
    };
    const links = await linkOfRows([{ id: '9', status: 'DONE', openRef: { seq: 1, key: 'path-flip', part: '后端' } }]);
    assert(links['path-flip'] === 'readyToClear', '单全 DONE → readyToClear（不自动清）');
    assert(readOpen(root).items.some((it) => it.key === 'path-flip'), 'readyToClear 也不自动从 open.json 清掉');
    const flying = await linkOfRows([
      { id: '9', status: 'DONE', openRef: { key: 'git-yes' } },
      { id: '10', status: 'RUNNING', openRef: { key: 'git-yes' } },
    ]);
    assert(flying['git-yes'] === 'inProgress', '还有单在飞 → inProgress');
    assert(!flying['hash-stable'], 'unchanged 不带 link（没变就不看台账）');
    const noIssueLinks = await linkOfRows([]);
    assert(noIssueLinks['git-no'] === 'noIssue', '一条单都没有 → noIssue');

    // ④ 配置：intervalHours 可改，坏值回落常量，enabled=false 整趟跳过。
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(openConfigPath(root), JSON.stringify({ intervalHours: 12 }), 'utf8');
    assert(readOpenConfig(root).intervalMs === 12 * 3600_000, 'config 生效');
    calls = 0;
    const throttled = await checkOpenItems(root, { now: now + 18 * 3600_000, probe: stub });
    assert(!throttled.ran && calls === 0, '12h 间隔未到仍跳过');
    await wf(openConfigPath(root), '{bad json', 'utf8');
    assert(readOpenConfig(root).intervalHours === DEFAULT_INTERVAL_HOURS, '坏配置回落 6 小时');
    await wf(openConfigPath(root), JSON.stringify({ enabled: false }), 'utf8');
    calls = 0;
    const off = await checkOpenItems(root, { now: now + 48 * 3600_000, probe: stub, force: true });
    assert(!off.ran && calls === 0 && off.enabled === false, 'enabled:false 一个 probe 都不跑');
    await rm(openConfigPath(root), { force: true });

    // ⑤ 清除：Agent 未验过直接清 → 拒；用户验过 → 进 archive、open.json 里消失。
    const refuse = clearOpenItem(root, 'path-flip', { by: 'agent' });
    assert(!refuse.ok && refuse.code === 'NOT_VERIFIED', '没验过就清要拒（机器/Agent 无权清）');
    assert(readOpen(root).items.some((it) => it.key === 'path-flip'), '被拒时条目还在');
    const verified = verifyOpenItem(root, 'path-flip', { by: 'user', now });
    assert(verified.ok && verified.item.verifiedAt === new Date(now).toISOString(), '用户验过要记 verifiedAt');
    const cleared = verifyAndClearOpenItem(root, 'path-flip', { by: 'user', now });
    assert(cleared.ok, '验过后可清');
    assert(!readOpen(root).items.some((it) => it.key === 'path-flip'), '清除后 open.json 里消失');
    const archived = readArchive(root);
    assert(archived.length === 1 && archived[0].key === 'path-flip' && archived[0].clearedBy === 'user', '清除留痕进 open-archive.json');
    assert(clearOpenItem(root, 'nope').code === 'NOT_FOUND', '清不存在的条目要报 NOT_FOUND');

    // ⑥ 心跳行：先去重再截断（重叠的 key 不该把后面的挤掉）。
    const mk = (key, extra) => ({ seq: 0, key, title: key, state: 'changed', link: '', verifiedAt: '', stale: false, ...extra });
    const overlapRows = [
      mk('a'), mk('b'), mk('c', { stale: true }), mk('d', { state: 'unchanged', stale: true }),
    ];
    const overlapLines = openHeartbeatLines(overlapRows);
    assert(overlapLines[1].includes('d'), '先去重再截断：d 不该被 c 的重复挤掉: ' + overlapLines[1]);
    assert(overlapLines[1].split('：')[1].trim().split(/\s+/).length === 4, '去重后正好 4 个 key');
    const readyRows = [mk('ship-it', { seq: 3, link: 'readyToClear' })];
    const readyLines = openHeartbeatLines(readyRows);
    assert(readyLines.some((line) => line.includes('#3') && line.includes('ship-it') && line.includes('面板点一下清理')), 'readyToClear 提醒用户去面板点: ' + readyLines.join(' | '));
    assert(openHeartbeatLines([]).length === 0, '空表无行');
    assert(openHeartbeatLines([mk('ok', { state: 'unchanged' })]).length === 0, '全安静无行');

    // ⑦ 视图 / 只读缓存
    const view = readOpenCheckSync(root, now);
    assert(view.total === readOpen(root).items.length, 'total 是 open.json 现有条目数');
    assert(view.readyToClear >= 0, 'readyToClear 计数在');
    const bare = await mkdtemp(join(tmpdir(), 'cs-open-bare-'));
    assert(readOpenCheckSync(bare).total === 0, '无 open.json → 空视图');
    assert(readOpenConfig(bare).intervalHours === DEFAULT_INTERVAL_HOURS, '无配置 → 默认 6 小时');
    await rm(bare, { recursive: true, force: true });

    // ⑧ 重复 key：只留第一条，后者不覆盖前者的比对结果（results 以 key 为唯一键）。
    const dupRoot = await mkdtemp(join(tmpdir(), 'cs-open-dup-'));
    try {
      await mkdir(join(dupRoot, '.coordinate'), { recursive: true });
      writeOpen(dupRoot, {
        items: [
          { seq: 1, key: 'dup', title: '第一条', probe: { kind: 'path', path: 'x.txt' }, snapshot: { value: 'absent' } },
          { seq: 2, key: 'dup', title: '第二条', probe: { kind: 'path', path: 'x.txt' }, snapshot: { value: 'present' } },
        ],
      });
      await writeFile(join(dupRoot, 'x.txt'), 'y', 'utf8');
      const kept = readOpen(dupRoot).items;
      assert(kept.length === 1 && kept[0].seq === 1 && kept[0].title === '第一条', '重复 key 保留第一条: ' + JSON.stringify(kept));
      const dup = await checkOpenItems(dupRoot, { now });
      assert(dup.rows.length === 1 && dup.rows[0].state === 'changed', '重复 key 时前者结果不被 cover（present vs absent = changed）');
    } finally {
      await rm(dupRoot, { recursive: true, force: true });
    }

    // ⑩ 未约定字段原样保留（#43）：手写 doneAt/doneBy/extraNote → 跑一次机器比对后仍在盘上。
    await wf(openPath(root), JSON.stringify({
      items: [{
        seq: '2', key: ' keep-me ', title: '手写扩展字段',
        doneAt: '2026-12-01T00:00:00Z', doneBy: 'user', extraNote: { why: '手写' },
        probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent', note: '基线' },
      }],
    }), 'utf8');
    const extrasRun = await checkOpenItems(root, { now, force: true });
    assert(extrasRun.rows.length === 1 && extrasRun.rows[0].key === 'keep-me', '手写条目要读得出来');
    const onDisk = JSON.parse(readFileSync(openPath(root), 'utf8')).items[0];
    assert(onDisk.doneAt === '2026-12-01T00:00:00Z' && onDisk.doneBy === 'user', '心跳回写后 doneAt/doneBy 不该丢: ' + JSON.stringify(onDisk));
    assert(onDisk.extraNote?.why === '手写', '任意扩展字段原样保留');
    assert(onDisk.snapshot.note === '基线', 'snapshot 里的扩展字段也保留');
    assert(onDisk.seq === 2 && onDisk.key === 'keep-me', '已知字段仍归一（seq 转数字、key 去空格）');

    // ⑨ 坏文件不炸
    await wf(openPath(root), '{bad json', 'utf8');
    assert(readOpen(root).items.length === 0 && (await checkOpenItems(root, { now })).rows.length === 0, '坏文件当空表');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('studio-open-items: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-open-items.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
