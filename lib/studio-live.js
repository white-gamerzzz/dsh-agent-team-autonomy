/**
 * dsh-agent-team-autonomy / studio-live —— 主管的「现场」快照。
 *
 * 落盘：<repo>/.code-studio/memory/live.json
 * 台账 issues.json 仍是权威；本文件只是它的一个物化视图，只回答三个问题：
 *   谁在飞（inFlight） / 等我拍什么（awaitingMe） / 谁挂了（stuck）
 *
 * 为什么要有这份东西：主管换会话时，锚点只能读小文件（同步、每轮都在），
 * 而「哪些单在飞」原本要现算全台账，且算完只有本仓视角。
 * 刷新点只有一个：studio-store 的 saveIssues（台账唯一写口），
 * 所以不需要在派单/结算/失败三处各挂一次。
 *
 * 硬约束：本文件不要 import studio-store（否则 saveIssues 反向 import 成环）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const LIVE_FILE = 'live.json';
const STUDIO_DIR = '.code-studio';
const MEMORY_DIR = 'memory';
/** 每类最多列几条：锚点要短，多的自己去看 code_state。 */
export const MAX_ITEMS = 8;

export function livePath(repoRoot) {
  return join(repoRoot, STUDIO_DIR, MEMORY_DIR, LIVE_FILE);
}

const statusOf = (issue) => String(issue?.status ?? '').toUpperCase();

/**
 * 从台账数据推出现场。纯函数，不碰盘 —— 好测，也让 saveIssues 能直接喂内存里的 body。
 * @param {string} repoRoot
 * @param {{issues?:Array}} data 台账 body
 * @param {Date} [now]
 */
export function deriveLive(repoRoot, data, now = new Date()) {
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const pick = (...states) => issues.filter((i) => states.includes(statusOf(i)));
  const inFlight = pick('RUNNING', 'PLANNING', 'AUDITING').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    role: String(i.role ?? 'worker'),
    since: String(i.updatedAt ?? ''),
  }));
  const awaitingMe = pick('REVIEW', 'APPROVING').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    why: statusOf(i) === 'APPROVING'
      ? '等你放行'
      : (i.review?.verdict === 'PASS' ? '等合并' : '等审校'),
  }));
  const stuck = pick('FAILED').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    why: '失败',
  }));
  // 板子：还没人接的单。谁醒着谁认领，别等信使投递。
  const open = pick('READY').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    owner: String(i.owner ?? ''),
    title: String(i.title ?? '').slice(0, 40),
  }));
  return {
    updatedAt: now.toISOString(),
    repo: String(repoRoot ?? ''),
    inFlight,
    awaitingMe,
    stuck,
    open,
  };
}

/** 写 live.json（原子写；失败不抛，它只是视图不是账）。 */
export async function writeLive(repoRoot, data, now) {
  const view = deriveLive(repoRoot, data, now);
  const file = livePath(repoRoot);
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(view, null, 2)}\n`, 'utf8');
    try { await rename(tmp, file); } catch { await writeFile(file, `${JSON.stringify(view, null, 2)}\n`, 'utf8'); }
  } catch { /* 视图写不进去不影响台账 */ }
  return view;
}

/**
 * 同步读现场（给 systemPrompt.section 这类同步回调用）。
 * 文件缺/坏 → 返回空现场，不抛：锚点宁可少一行也不该炸掉整个提示词。
 */
export function readLiveSync(repoRoot) {
  const empty = { updatedAt: '', repo: String(repoRoot ?? ''), inFlight: [], awaitingMe: [], stuck: [], open: [] };
  try {
    const file = livePath(repoRoot);
    if (!existsSync(file)) return empty;
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!v || typeof v !== 'object') return empty;
    const arr = (x) => (Array.isArray(x) ? x : []);
    return { ...empty, ...v, inFlight: arr(v.inFlight), awaitingMe: arr(v.awaitingMe), stuck: arr(v.stuck), open: arr(v.open) };
  } catch {
    return empty;
  }
}

/** 异步版读现场；文件不存在时现算一份（首次运行/老仓库没有 live.json）。 */
export async function readLive(repoRoot, loadIssues) {
  const file = livePath(repoRoot);
  if (existsSync(file)) return readLiveSync(repoRoot);
  if (typeof loadIssues !== 'function') return readLiveSync(repoRoot);
  try {
    return deriveLive(repoRoot, await loadIssues(repoRoot));
  } catch {
    return readLiveSync(repoRoot);
  }
}

const ids = (list) => list.map((x) => `#${x.id}`).join(' ');

/**
 * 现场摘要（≤6 行）。空现场返回 ''，让锚点整段消失而不是显示一排「无」。
 */
export function liveSummaryText(view) {
  if (!view) return '';
  const lines = [];
  if (view.inFlight?.length) {
    lines.push(`- 在飞：${view.inFlight.map((x) => `#${x.id}(${x.role})`).join(' ')}`);
  }
  if (view.awaitingMe?.length) {
    lines.push(`- 等你：${view.awaitingMe.map((x) => `#${x.id} ${x.why}`).join('；')}`);
  }
  if (view.stuck?.length) {
    lines.push(`- 挂了：${ids(view.stuck)}`);
  }
  if (view.open?.length) {
    const mine = view.open.filter((x) => x.owner);
    const nobody = view.open.filter((x) => !x.owner);
    if (nobody.length) {
      lines.push(`- 没人接：${ids(nobody)}（要接就 code_op claim id=N by=<你的会话 id>）`);
    }
    if (mine.length) {
      lines.push(`- 已认领：${mine.map((x) => `#${x.id}(${x.owner})`).join(' ')}`);
    }
  }
  if (!lines.length) return '';
  return ['## 现场（live.json）', ...lines].join('\n');
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-live.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-live.js')) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-live demo FAIL: ${msg}`); };

  const ledger = {
    issues: [
      { id: '1', status: 'RUNNING', role: 'worker', updatedAt: 'T1' },
      { id: '2', status: 'REVIEW', review: { verdict: 'PASS' } },
      { id: '3', status: 'REVIEW' },
      { id: '4', status: 'APPROVING' },
      { id: '5', status: 'FAILED' },
      { id: '6', status: 'DONE' },
      { id: '7', status: 'READY', title: '没人接的单' },
      { id: '8', status: 'READY', owner: 'cs-x' },
    ],
  };
  const view = deriveLive('/x', ledger, new Date('2026-01-01T00:00:00Z'));
  assert(view.inFlight.length === 1 && view.inFlight[0].id === '1', 'inFlight');
  assert(view.awaitingMe.find((x) => x.id === '2').why === '等合并', 'PASS → 等合并');
  assert(view.awaitingMe.find((x) => x.id === '3').why === '等审校', 'no review → 等审校');
  assert(view.awaitingMe.find((x) => x.id === '4').why === '等你放行', 'APPROVING');
  assert(view.stuck.length === 1 && view.stuck[0].id === '5', 'stuck');
  assert(!view.awaitingMe.some((x) => x.id === '6'), 'DONE 不入现场');
  assert(view.open.length === 2, 'open 收 READY');
  assert(view.open.find((x) => x.id === '7').owner === '' && view.open.find((x) => x.id === '8').owner === 'cs-x', 'owner 透出');

  const ws = await mkdtemp(join(tmpdir(), 'cs-live-'));
  await writeLive(ws, ledger);
  const back = readLiveSync(ws);
  assert(back.inFlight.length === 1 && back.awaitingMe.length === 3, 'roundtrip');

  const text = liveSummaryText(back);
  assert(text.includes('在飞： #1(worker)'.replace('： ', '：')), 'summary in-flight');
  assert(text.includes('#2 等合并'), 'summary awaiting');
  assert(text.includes('没人接：#7'), 'summary open 未认领');
  assert(text.includes('已认领：#8(cs-x)'), 'summary open 已认领');
  assert(liveSummaryText({ inFlight: [], awaitingMe: [], stuck: [], open: [] }) === '', 'empty → 空串');
  assert(liveSummaryText(readLiveSync(join(ws, 'nope'))) === '', 'missing file → 空串');

  console.log('studio-live: demo OK');
}
