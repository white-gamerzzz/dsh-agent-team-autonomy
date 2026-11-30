/**
 * dsh-agent-team-autonomy / studio-memory-events —— 记忆事件流（JSONL，一行一条）。
 *
 * 落盘（见 docs/memory-architecture.md §5/§7）：
 *   <repo>/.code-studio/memory/events/workspace.jsonl          热层：跨会话事件
 *   <repo>/.code-studio/memory/events/sessions/<sid>.jsonl     热层：单会话事件
 *   <repo>/.code-studio/memory/archive/*.jsonl                 冷层：按月归档，只查不删
 *
 * 写入只追加（appendFileSync，单行远小于 PIPE_BUF），读侧容忍坏行（截断/半行直接跳过）。
 * 下沉一律「写归档 → 读回校验行数 → 再重写热层」，绝不就地改归档文件。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CODE_STUDIO_DIR, MEMORY_DIR, sanitizeId } from './studio-workspace.js';

export const SUMMARY_MAX = 120;
const HOT_MAX = 200;
const QUERY_LIMIT = 50;

export function eventsDir(root) { return join(root, CODE_STUDIO_DIR, MEMORY_DIR, 'events'); }
export function workspaceEventsFile(root) { return join(eventsDir(root), 'workspace.jsonl'); }
export function sessionsEventsDir(root) { return join(eventsDir(root), 'sessions'); }
export function sessionEventsFile(root, sid) { return join(sessionsEventsDir(root), `${sanitizeId(sid)}.jsonl`); }
export function archiveDir(root) { return join(root, CODE_STUDIO_DIR, MEMORY_DIR, 'archive'); }

/** 按字符（码点）截断，中文/emoji 不会被切半个。 */
export function truncate(text, max = SUMMARY_MAX) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

function monthOf(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 7);
}

function readLines(file) {
  try { return readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; }
}

/** 读一个 JSONL 文件的全部可解析事件；坏行与空行跳过，绝不抛错。 */
function readEvents(file) {
  const out = [];
  for (const line of readLines(file)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object') out.push(ev);
    } catch { /* 半行/截断行：跳过 */ }
  }
  return out;
}

function rewriteLines(file, lines) {
  const text = lines.length ? `${lines.join('\n')}\n` : '';
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  try { renameSync(tmp, file); } catch { writeFileSync(file, text, 'utf8'); }
}

/**
 * 追加一条事件。scope='workspace' 落 workspace.jsonl；scope='session' 落 sessions/<sid>.jsonl。
 * `summary` 按字符硬截 120；不传 ts 时用当前时间。返回最终写入的事件对象。
 */
export function appendEvent(root, { scope = 'workspace', sid, ev } = {}) {
  const src = ev && typeof ev === 'object' ? ev : {};
  const target = scope === 'session' ? sessionEventsFile(root, sid) : workspaceEventsFile(root);
  const record = {
    ...src,
    ts: src.ts ? new Date(src.ts).toISOString() : new Date().toISOString(),
    summary: truncate(src.summary ?? src.text ?? ''),
  };
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

function pick(ev, sid) {
  return {
    ts: ev.ts,
    role: ev.role,
    issue: ev.issue,
    text: ev.text,
    summary: ev.summary,
    ...(sid ? { sid } : {}),
  };
}

/** 热层尾部 n 条，最新在前。 */
export function readRecentEvents(root, n = 3, { scope = 'workspace', sid } = {}) {
  const file = scope === 'session' ? sessionEventsFile(root, sid) : workspaceEventsFile(root);
  const events = readEvents(file);
  const count = Number(n) > 0 ? Number(n) : 3;
  return events.slice(-count).reverse().map((ev) => pick(ev, scope === 'session' ? sid : undefined));
}

/**
 * 穿透查询：热层（workspace + 全部 sessions）+ 冷层 archive/*.jsonl。
 * since/until 为时间边界（含）；issue 精确匹配；text 对 text+summary 做大小写不敏感子串匹配。
 * 结果按 ts 倒序合并，默认上限 50。
 */
export function queryEvents(root, { since, until, issue, text, limit } = {}) {
  const files = [workspaceEventsFile(root)];
  try {
    for (const name of readdirSync(sessionsEventsDir(root))) {
      if (name.endsWith('.jsonl')) files.push(join(sessionsEventsDir(root), name));
    }
  } catch { /* 无 sessions 热层 */ }
  try {
    for (const name of readdirSync(archiveDir(root))) {
      if (name.endsWith('.jsonl')) files.push(join(archiveDir(root), name));
    }
  } catch { /* 无冷层 */ }

  const sinceMs = since ? Date.parse(since) : null;
  const untilMs = until ? Date.parse(until) : null;
  const needle = text ? String(text).toLowerCase() : null;
  const wantedIssue = issue === undefined || issue === null || issue === '' ? null : String(issue);

  const all = [];
  for (const file of files) {
    const sid = dirname(file) === sessionsEventsDir(root) ? basename(file, '.jsonl') : undefined;
    for (const ev of readEvents(file)) {
      const ms = Date.parse(ev.ts);
      if (sinceMs !== null && !(ms >= sinceMs)) continue;
      if (untilMs !== null && !(ms <= untilMs)) continue;
      if (wantedIssue !== null && String(ev.issue ?? '') !== wantedIssue) continue;
      if (needle !== null && !(`${ev.text ?? ''}\n${ev.summary ?? ''}`.toLowerCase().includes(needle))) continue;
      all.push(pick(ev, sid));
    }
  }
  all.sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
  const cap = Number(limit) > 0 ? Number(limit) : QUERY_LIMIT;
  return all.slice(0, cap);
}

/** 归档落盘并校验行数：写不成功/行数对不上就抛错，热层原样保留。 */
function appendToArchive(archiveFile, lines) {
  mkdirSync(dirname(archiveFile), { recursive: true });
  const before = readLines(archiveFile).filter((l) => l.trim()).length;
  appendFileSync(archiveFile, `${lines.join('\n')}\n`, 'utf8');
  const after = readLines(archiveFile).filter((l) => l.trim()).length;
  if (after !== before + lines.length) {
    throw new Error(`archive verify failed: ${archiveFile} ${before}+${lines.length} != ${after}`);
  }
}

/**
 * 热 → 冷下沉。三条规则（docs §7）：
 *   1. 月份边界：ts 属旧月份的工作区条目挪 archive/workspace-<yyyy-mm>.jsonl；
 *   2. 会话边界：会话文件最末事件已属旧月份（会话不再活跃）时整份挪 archive/session-<sid>-<yyyy-mm>.jsonl；
 *   3. 条数兜底：热层 >200 条时最老的先挪当月归档。
 * 每条路径都是「写归档 → 读回校验 → 重写/删除热层」。失败抛错，不静默丢数据。
 */
export function rollEvents(root, now = new Date()) {
  const currentMonth = new Date(now).toISOString().slice(0, 7);
  const out = { archived: 0, overflow: 0, sessionsArchived: 0 };

  // 1 + 3：工作区热层
  const hotFile = workspaceEventsFile(root);
  const raw = readLines(hotFile).filter((l) => l.trim());
  if (raw.length) {
    const keep = [];
    const stale = [];
    for (const line of raw) {
      let ev = null;
      try { ev = JSON.parse(line); } catch { /* 坏行留在热层，读侧会跳过，不在这里删 */ }
      const month = ev ? monthOf(ev.ts) : null;
      if (month && month < currentMonth) stale.push({ line, month });
      else keep.push(line);
    }
    for (const [month, group] of groupBy(stale)) {
      appendToArchive(join(archiveDir(root), `workspace-${month}.jsonl`), group);
      out.archived += group.length;
    }
    let rest = keep;
    if (rest.length > HOT_MAX) {
      // 按 ts 从旧到新排，挪走最老的；坏行（无 ts）排最前，一并下沉兜底。
      const ordered = rest.map((line) => {
        let ts = '';
        try { ts = String(JSON.parse(line).ts ?? ''); } catch { ts = ''; }
        return { line, ts };
      }).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      const cut = ordered.length - HOT_MAX;
      appendToArchive(join(archiveDir(root), `workspace-${currentMonth}.jsonl`), ordered.slice(0, cut).map((x) => x.line));
      out.overflow += cut;
      rest = ordered.slice(cut).map((x) => x.line);
    }
    if (stale.length || out.overflow) rewriteLines(hotFile, rest);
  }

  // 2：已不活跃的会话整份下沉
  let sessionFiles = [];
  try { sessionFiles = readdirSync(sessionsEventsDir(root)).filter((n) => n.endsWith('.jsonl')); } catch { sessionFiles = []; }
  for (const name of sessionFiles) {
    const file = join(sessionsEventsDir(root), name);
    const rawSession = readLines(file).filter((l) => l.trim());
    const events = readEvents(file);
    if (!events.length) continue;
    const lastMonth = events.map((ev) => monthOf(ev.ts)).filter(Boolean).sort().pop();
    if (!lastMonth || lastMonth >= currentMonth) continue;
    const target = join(archiveDir(root), `session-${basename(name, '.jsonl')}-${lastMonth}.jsonl`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
    const got = readLines(target).filter((l) => l.trim()).length;
    if (got !== rawSession.length) throw new Error(`session archive verify failed: ${target} ${rawSession.length} != ${got}`);
    unlinkSync(file);
    out.sessionsArchived += 1;
  }
  return out;
}

function groupBy(items) {
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.month)) map.set(item.month, []);
    map.get(item.month).push(item.line);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-memory-events.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (c, m) => { if (!c) throw new Error(`demo failed: ${m}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-mem-events-'));
  try {
    // 1) 追加一行且可 parse
    appendEvent(root, { ev: { issue: '1', role: 'worker', text: 'merge 热层', summary: '第一条' } });
    const lines = readLines(workspaceEventsFile(root)).filter(Boolean);
    assert(lines.length === 1, 'append adds one line');
    assert(JSON.parse(lines[0]).issue === '1', 'line parses');

    // 2) summary 超长中文截 120 字符
    appendEvent(root, { ev: { issue: '2', role: 'worker', summary: '中'.repeat(200) } });
    const recent = readRecentEvents(root, 3);
    assert(recent.length === 2, 'recent returns appended');
    assert(Array.from(recent[0].summary).length === SUMMARY_MAX, 'summary truncated to 120 chars');
    assert(recent[0].ts && recent[0].role, 'recent has ts/role');

    // 3) 上月事件 → rollEvents 下沉到 archive，热层不再有
    appendEvent(root, { ev: { ts: '2020-01-05T00:00:00.000Z', issue: '3', role: 'worker', text: 'merge 冷层', summary: '旧事件' } });
    const rolled = rollEvents(root, new Date('2026-11-30T00:00:00.000Z'));
    assert(rolled.archived === 1, `archived 1, got ${rolled.archived}`);
    assert(existsSync(join(archiveDir(root), 'workspace-2020-01.jsonl')), 'archive month file');
    assert(readEvents(workspaceEventsFile(root)).every((ev) => ev.issue !== '3'), 'stale gone from hot');

    // 4) query 同时命中热冷各一条
    const hits = queryEvents(root, { text: 'MERGE' });
    assert(hits.length === 2, `query hits hot+cold, got ${hits.length}`);
    // 5) 坏行跳过
    appendFileSync(workspaceEventsFile(root), '{"ts":"2026-11-30T00:00:00.000Z","issue":"9"\n');
    assert(queryEvents(root, { text: 'merge' }).length === 2, 'bad line skipped, no throw');
    // 6) 会话文件整份下沉
    appendEvent(root, { scope: 'session', sid: 's-old', ev: { ts: '2020-02-01T00:00:00.000Z', issue: '4', summary: '旧会话' } });
    const r2 = rollEvents(root, new Date('2026-11-30T00:00:00.000Z'));
    assert(r2.sessionsArchived === 1, `session archived, got ${r2.sessionsArchived}`);
    assert(!existsSync(sessionEventsFile(root, 's-old')), 'session hot file removed');
    assert(queryEvents(root, { issue: '4' }).length === 1, 'cold session queryable');
    console.log('studio-memory-events: demo OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith('studio-memory-events.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
