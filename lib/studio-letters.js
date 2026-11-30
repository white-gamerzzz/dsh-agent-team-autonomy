/**
 * dsh-agent-team-autonomy / studio-letters —— 信件层（S6）。
 *
 * 落盘：`<工作区根>/.code-studio/letters/letters.jsonl`，一行一封信（append-only，
 * 只有「把原信 state 改成 replied」那一步才整文件原子重写）。
 *
 * 纪律与 studio-roles 同一条：IO 失败不抛，一律返回 `{ok:false, code, reason}`；
 * 成功返回 `{ok:true, ...}`（信的字段平铺在顶层，方便调用方直接取 id）。
 * 单行解析失败只跳过该行并把 `bad` 计数带出去，不整个炸 —— 一封信写坏了不该让整个信箱读不出来。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const STUDIO_DIR = '.code-studio';
const LETTERS_DIR = 'letters';
const LETTERS_FILE = 'letters.jsonl';

/** body 上限；超了截断并留 `…(truncated)` 标记。 */
export const BODY_MAX = 4000;
const TRUNC_MARK = '…(truncated)';

/** 收件人缺省：主管。 */
const DEFAULT_TO = 'director';

export function lettersPath(root) {
  return join(root, STUDIO_DIR, LETTERS_DIR, LETTERS_FILE);
}

function rand6() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

function newId() {
  return `${Date.now()}-${rand6()}`;
}

function normalizeBody(body) {
  const text = String(body ?? '').replace(/^\s+|\s+$/gu, '');
  // 按码点截断，不把 emoji/汉字切成半个代理对。
  const chars = Array.from(text);
  return chars.length > BODY_MAX ? chars.slice(0, BODY_MAX).join('') + TRUNC_MARK : text;
}

/** 读全量：坏行跳过并计数，文件不存在当空信箱。 */
function readAll(root) {
  const file = lettersPath(root);
  if (!existsSync(file)) return { rows: [], bad: 0 };
  let raw = '';
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return { rows: [], bad: 0 }; }
  const rows = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
      else bad += 1;
    } catch { bad += 1; }
  }
  return { rows, bad };
}

/** 先写 tmp 再 rename：整文件重写时不留半截信箱。 */
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件清不掉不挡主流程 */ }
    throw error;
  }
}

/**
 * 发一封信。
 * @param {string} root 工作区根
 * @param {{from?:string, to?:string, body:string, project?:string, at?:string}} letter
 * @returns {{ok:true, id:string, at:string, from:string, to:string, project?:string, body:string, state:'open'}|{ok:false, code:string, reason:string}}
 */
export function sendLetter(root, { from, to, body, project, at } = {}) {
  const text = normalizeBody(body);
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '信件正文不能为空。' };
  const row = {
    id: newId(),
    at: String(at ?? new Date().toISOString()),
    from: String(from ?? '').trim() || 'unknown',
    to: String(to ?? '').trim() || DEFAULT_TO,
    ...(project ? { project: String(project) } : {}),
    body: text,
    state: 'open',
  };
  try {
    const file = lettersPath(root);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { ok: true, ...row };
  } catch (error) {
    return { ok: false, code: 'LETTER_WRITE_FAILED', reason: `写信失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 读信箱：倒序（新的在前）。
 * @param {string} root
 * @param {{to?:string, since?:string|number, limit?:number}} [opts] `to` 精确匹配，缺省全给；
 *   `since` 是 ISO 时间或 epoch 毫秒，只要 `at >= since`；`limit` 默认 20。
 * @returns {{ok:true, letters:object[], bad:number}}
 */
export function readLetters(root, { to, since, limit = 20 } = {}) {
  const { rows, bad } = readAll(root);
  const toKey = String(to ?? '').trim();
  const sinceTime = since === undefined || since === null || since === '' ? NaN : Date.parse(
    typeof since === 'number' ? new Date(since).toISOString() : String(since),
  );
  let letters = rows;
  if (toKey) letters = letters.filter((row) => String(row?.to ?? '') === toKey);
  if (Number.isFinite(sinceTime)) letters = letters.filter((row) => Date.parse(String(row?.at ?? '')) >= sinceTime);
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 20;
  // 倒序：先按 at，同 at 再按 id（id 前缀是 Date.now()，同毫秒内也能排）。
  letters = [...letters].sort((a, b) => String(b?.at ?? '').localeCompare(String(a?.at ?? ''))
    || String(b?.id ?? '').localeCompare(String(a?.id ?? '')));
  return { ok: true, letters: letters.slice(0, max), bad };
}

/**
 * 回一封信：追加一封 `re:<原 id>` 的 closed 信，并把原信 state 改成 `replied`。
 * 原信找不到 → `LETTER_NOT_FOUND`（不新建，免得回信挂空）。
 * @param {string} root
 * @param {{id:string, by?:string, body:string}} reply
 * @returns {{ok:true, id:string, re:string, at:string, from:string, to:string, body:string, state:'closed'}|{ok:false, code:string, reason:string}}
 */
export function replyLetter(root, { id, by, body } = {}) {
  const re = String(id ?? '').trim();
  if (!re) return { ok: false, code: 'NO_LETTER_ID', reason: '回信需要原信 id。' };
  const text = normalizeBody(body);
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '信件正文不能为空。' };
  const { rows, bad } = readAll(root);
  const index = rows.findIndex((row) => String(row?.id ?? '') === re);
  if (index < 0) return { ok: false, code: 'LETTER_NOT_FOUND', reason: `找不到信件 ${re}（可能已被裁掉或 id 写错）。` };
  const original = rows[index];
  const reply = {
    id: newId(),
    re,
    at: new Date().toISOString(),
    from: String(by ?? '').trim() || 'unknown',
    to: String(original?.from ?? '').trim() || 'unknown',
    body: text,
    state: 'closed',
  };
  const next = rows.map((row, i) => (i === index ? { ...row, state: 'replied' } : row));
  next.push(reply);
  const file = lettersPath(root);
  const text4file = `${next.map((row) => JSON.stringify(row)).join('\n')}\n`;
  try {
    atomicWrite(file, text4file);
    return { ok: true, ...reply, bad };
  } catch (error) {
    return { ok: false, code: 'LETTER_WRITE_FAILED', reason: `回信失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-letters.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-letters-'));
  try {
    // 空信箱：三个函数都不抛。
    const empty = readLetters(root);
    assert(empty.ok && empty.letters.length === 0 && empty.bad === 0, 'missing file → empty inbox');
    assert(replyLetter(root, { id: 'nope', by: 'director', body: 'x' }).code === 'LETTER_NOT_FOUND', 'reply to unknown id');
    assert(sendLetter(root, { from: 'u1', body: '   ' }).code === 'EMPTY_BODY', 'blank body rejected');

    // 发送 2 封：to 缺省 director，body 去首尾空行，新信 state=open。
    const a = sendLetter(root, { from: 'u1', body: '\n\n第一封：把登录页改一下\n\n' });
    assert(a.ok && a.id && a.to === 'director' && a.state === 'open', 'send #1 shape: ' + JSON.stringify(a));
    assert(a.body === '第一封：把登录页改一下', 'body trimmed: ' + JSON.stringify(a.body));
    const b = sendLetter(root, { from: 'u1', to: 'director', body: 'x'.repeat(BODY_MAX + 10), project: 'demo' });
    assert(b.ok && b.project === 'demo', 'send #2 project');
    assert(b.body.startsWith('x'.repeat(BODY_MAX)) && b.body.endsWith(TRUNC_MARK), 'long body truncated');

    // 读回：倒序 2 封。
    const inbox = readLetters(root, { to: 'director' });
    assert(inbox.ok && inbox.letters.length === 2 && inbox.bad === 0, 'inbox has 2');
    assert(inbox.letters[0].id === b.id && inbox.letters[1].id === a.id, 'inbox newest first');
    assert(readLetters(root, { to: 'nobody' }).letters.length === 0, 'to filter exact');

    // 回复 1 封：原信 state 变 replied，回信 re/from/to 对齐。
    const r = replyLetter(root, { id: a.id, by: 'director', body: '收到，已拆单。' });
    assert(r.ok && r.re === a.id && r.from === 'director' && r.to === 'u1' && r.state === 'closed', 'reply shape: ' + JSON.stringify(r));
    const after = readLetters(root, {});
    const orig = after.letters.find((row) => row.id === a.id);
    assert(orig?.state === 'replied', 'original marked replied: ' + JSON.stringify(orig));

    // 坏行跳过：手写一行非 JSON，读回来只是 bad+1，不影响好信。
    appendFileSync(lettersPath(root), '{not json}\n', 'utf8');
    const dirty = readLetters(root, {});
    assert(dirty.ok && dirty.bad === 1 && dirty.letters.length === 3, 'bad line skipped: ' + JSON.stringify({ bad: dirty.bad, n: dirty.letters.length }));

    // since 过滤：用未来的时间点读，应该一封都不剩。
    assert(readLetters(root, { since: new Date(Date.now() + 60_000).toISOString() }).letters.length === 0, 'since filter');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-letters.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
