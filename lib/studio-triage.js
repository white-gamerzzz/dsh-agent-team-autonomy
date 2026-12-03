// lib/studio-triage.js — 四档分流：一张单该走主干、副本、拆单，还是先问人。
//
// 为什么需要它：闸（`lib/studio-tool-gate.js`）只认「这张单占着这片写域」，
// 于是任何 READY/REVIEW 单都会把主目录的对应路径锁死 —— 连一个两行的错别字都改不了。
// 真正的纪律不是「一律不许直改主干」，而是「小改允许直改、其余必须走副本」。
// 判据必须是可跑的纯函数：同样的输入永远同样的结论，能被复现、能被回归测试。
//
// 两条铁律（用户 2026-11 定）：
//   ① 后判覆盖前判，只升不降 —— 任何一条规则命中就升档，没有规则能把档降下来。
//   ② 标签只能升级不能豁免 —— `security` 能把 trunk 升成 branch，但没有任何标签能让
//      大改动留在 trunk。否则「谁提单谁决定审不审」。
//
// 四档：
//   trunk   只收文档（docs/、*.md 之类）≤2 文件、≤100 行、非敏感、不与在飞单重叠 → 主干直改
//   branch  其余一切 —— 走副本 + 审校 + 合并（默认档，代码与配置无例外）
//   split   碰到 ≥3 个顶层目录 → 一张单干不完，退回拆单
//   blocked 没给路径、或带了 `needs-info` → 信息不足，等人补
//
// 为什么 trunk 只留文档（用户 2026-12 定）：「不支持在主干上直接写未验证的内容」。
// 文档写错了不会让程序跑飞，代码会 —— 于是代码一律走副本，主干只接收合并结果。
//
// 用法：
//   const { decision, hits, reasons } = classifyTriage({ paths, numstat, tags, inFlight });

/** 主干直改的预算：文档写得长一点也不至于出事，但仍然不该拿它当代码通道。 */
export const TRUNK_MAX_FILES = 2;
export const TRUNK_MAX_LINES = 100;

/** 只有文档能走 trunk。`docs/**`、放在哪的 `.md`/`.mdx`/`.txt` 都算。 */
export function isDocPath(path) {
  const posix = toPosix(path).toLowerCase();
  if (!posix) return false;
  if (posix === 'docs' || posix.startsWith('docs/')) return true;
  return /\.(md|mdx|txt)$/.test(posix.replace(/\*\*?$/, ''));
}

/** 一张单最多碰几个顶层目录 —— 再多就该拆。 */
export const SPLIT_MAX_ROOTS = 2;

/** 敏感面：命中这些词的路径无论多小都走副本。副本才有审校闸。 */
const SENSITIVE = /(?:^|[^a-z0-9])(gate|merge|sandbox|auth|token|constraint|review|dispatch)(?:[^a-z0-9]|$)/i;

/** 只能升级不能豁免的标签。 */
const UPGRADE_TAGS = new Set(['security']);

/** 必须停下来等人的标签。 */
const BLOCK_TAGS = new Set(['needs-info']);

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function topOf(path) {
  const posix = toPosix(path);
  const cut = posix.indexOf('/');
  return cut === -1 ? '.' : posix.slice(0, cut);
}

/**
 * 把 numstat 汇总成行数。没有 numstat 就返回 undefined —— 判不了不等于 0 行。
 * @param {Array<{path?:string,added?:number,deleted?:number}>|undefined} numstat
 */
function linesOf(numstat) {
  if (!Array.isArray(numstat) || !numstat.length) return undefined;
  let sum = 0;
  for (const row of numstat) {
    const added = Number(row?.added) || 0;
    const deleted = Number(row?.deleted) || 0;
    sum += added + deleted;
  }
  return sum;
}

/**
 * 该走哪一档。
 *
 * @param {object} input
 * @param {string[]} [input.paths] 改动涉及的文件（仓库相对路径）
 * @param {Array<{path?:string,added?:number,deleted?:number}>} [input.numstat] `git diff --numstat` 的结果
 * @param {string[]} [input.tags] 标签；未知文本一律当 `needs-info`
 * @param {Array<{id:string,title?:string,status?:string,write_scope?:string[],folders?:string[]}>} [input.inFlight]
 *   台账里还在飞的单（用来判写域重叠）
 * @param {(path:string, scope:string)=>boolean} [input.overlaps] 自定义重叠判据（默认见 `pathInScope`）
 * @returns {{decision:'trunk'|'branch'|'split'|'blocked', hits:string[], reasons:string[]}}
 */
export function classifyTriage(input = {}) {
  const paths = (Array.isArray(input.paths) ? input.paths : []).map(toPosix).filter(Boolean);
  const tags = (Array.isArray(input.tags) ? input.tags : []).map((tag) => String(tag ?? '').trim().toLowerCase()).filter(Boolean);
  const inFlight = Array.isArray(input.inFlight) ? input.inFlight : [];
  const hits = [];
  const reasons = [];

  // 从最松开始，逐条升级。只升不降：`rank` 只增不减。
  let decision = 'trunk';
  const rank = { trunk: 0, branch: 1, split: 2, blocked: 3 };
  const upgrade = (next, why) => {
    if (rank[next] > rank[decision]) { reasons.push(why); decision = next; }
    else if (rank[next] === rank[decision]) reasons.push(why);
  };

  if (!paths.length) {
    upgrade('blocked', '没有改动路径：判不了，先补清单');
  }

  for (const tag of tags) {
    if (BLOCK_TAGS.has(tag)) upgrade('blocked', `标签 \`${tag}\` 要求先补信息`);
    if (UPGRADE_TAGS.has(tag)) upgrade('branch', `标签 \`${tag}\` 只能升级：安全相关一律走副本`);
  }

  // 自由文本标签不认识 —— 不认识就当「信息不足」，别让它默默按 trunk 放过去。
  const KNOWN = new Set(['bug', 'feature', 'security', 'urgent', 'needs-info']);
  for (const tag of tags) {
    if (!KNOWN.has(tag)) upgrade('blocked', `无法识别的标签 \`${tag}\`：按 needs-info 处理`);
  }

  const files = new Set(paths);
  if (files.size > TRUNK_MAX_FILES) {
    upgrade('branch', `碰 ${files.size} 个文件，超过主干直改上限 ${TRUNK_MAX_FILES}`);
  }

  const lines = linesOf(input.numstat);
  if (lines === undefined && paths.length) {
    // 没给 diff 统计就不知道体积 —— 主干直改要求可核验，判不了就不给 trunk。
    upgrade('branch', '没有 numstat：体积不可核验，不给主干直改');
  } else if (lines !== undefined && lines > TRUNK_MAX_LINES) {
    upgrade('branch', `改 ${lines} 行，超过主干直改上限 ${TRUNK_MAX_LINES}`);
  }

  for (const path of files) {
    if (!isDocPath(path)) upgrade('branch', `\`${path}\` 不是文档：主干只接收合并结果，代码与配置走副本`);
    if (SENSITIVE.test(path)) {
      hits.push(path);
      upgrade('branch', `\`${path}\` 落在敏感面（gate/merge/sandbox/auth/token/constraint/review/dispatch）`);
    }
  }

  const roots = new Set(paths.map(topOf));
  if (roots.size > SPLIT_MAX_ROOTS) {
    upgrade('split', `跨 ${roots.size} 个顶层目录（${[...roots].join('、')}）：一张单干不完`);
  }

  const overlaps = typeof input.overlaps === 'function' ? input.overlaps : pathInScope;
  for (const issue of inFlight) {
    const scopes = scopesOfIssue(issue);
    if (!scopes.length) continue;
    const hit = paths.filter((path) => scopes.some((scope) => overlaps(path, scope)));
    if (!hit.length) continue;
    hits.push(`#${issue.id}`);
    upgrade('branch', `与在飞单 #${issue.id}（${issue.status ?? '?'}）写域重叠：${hit.join('、')}`);
  }

  if (decision === 'trunk' && !reasons.length) reasons.push('小改、非敏感、无重叠：允许主干直改');
  return { decision, hits, reasons };
}

/** 一张单声明的写域：显式 write_scope 优先，否则由 folders 派生。 */
export function scopesOfIssue(issue) {
  const explicit = Array.isArray(issue?.write_scope)
    ? issue.write_scope.map((item) => toPosix(item)).filter(Boolean)
    : [];
  if (explicit.length) return explicit;
  return Array.isArray(issue?.folders)
    ? issue.folders.map((item) => toPosix(item)).filter(Boolean).map((folder) => `${folder}/**`)
    : [];
}

/** 仓库相对路径 `path` 是否落在 scope 里（`**` 跨层级，`*` 不跨）。 */
export function pathInScope(path, scope) {
  const rel = toPosix(path).toLowerCase();
  const raw = toPosix(scope).toLowerCase();
  if (!rel || !raw) return false;
  if (raw.endsWith('/**')) {
    const base = raw.slice(0, -3);
    return rel === base || rel.startsWith(`${base}/`);
  }
  if (raw.includes('*')) {
    const body = raw.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
    return new RegExp(`^${body}$`).test(rel);
  }
  return rel === raw || rel.startsWith(`${raw}/`);
}

/** 这张单能不能直改主干（闸用）。`trunk` 才放行，且它自己不能带安全标签、写域只能全是文档。 */
export function trunkAllowed(issue) {
  if (String(issue?.triage?.decision ?? issue?.triage ?? '') !== 'trunk') return false;
  const tags = Array.isArray(issue?.tags) ? issue.tags.map((tag) => String(tag).toLowerCase()) : [];
  if (tags.some((tag) => UPGRADE_TAGS.has(tag) || BLOCK_TAGS.has(tag))) return false;
  const scopes = scopesOfIssue(issue);
  // 写域都没有就谈不上「认领了这条路径」，闸不接受空头支票。
  return scopes.length > 0 && scopes.every(isDocPath);
}

// ---- 自检：`node lib/studio-triage.js` ----
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-triage.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const small = { paths: ['docs/a.md'], numstat: [{ path: 'docs/a.md', added: 3, deleted: 1 }] };

  let r = classifyTriage(small);
  assert(r.decision === 'trunk', '两个文件以内的文档 → trunk');

  r = classifyTriage({ paths: ['lib/foo.js'], numstat: [{ added: 3, deleted: 1 }] });
  assert(r.decision === 'branch', '代码再小也不给 trunk（主干只收合并结果）');

  r = classifyTriage({ paths: ['README.md'], numstat: [{ added: 3, deleted: 1 }] });
  assert(r.decision === 'trunk', '根目录 .md 也算文档');

  r = classifyTriage({ paths: ['docs/a.md'], numstat: [{ added: 60, deleted: 60 }] });
  assert(r.decision === 'branch', '120 行文档超过 100 行预算 → branch');

  r = classifyTriage({ ...small, paths: ['lib/a.js', 'lib/b.js', 'lib/c.js'], numstat: [{ added: 1 }, { added: 1 }, { added: 1 }] });
  assert(r.decision === 'branch', '3 个文件 → 升 branch');

  r = classifyTriage({ paths: ['lib/a.js'], numstat: [{ added: 30, deleted: 30 }] });
  assert(r.decision === 'branch', '60 行 → 升 branch');

  r = classifyTriage({ paths: ['lib/a.js'] });
  assert(r.decision === 'branch', '没有 numstat → 不给 trunk（体积不可核验）');

  r = classifyTriage({ ...small, tags: ['security'] });
  assert(r.decision === 'branch', 'security 标签只能升级');

  r = classifyTriage({ ...small, paths: ['lib/studio-tool-gate.js'], numstat: [{ added: 1 }] });
  assert(r.decision === 'branch', '敏感文件名 → branch');

  r = classifyTriage({ ...small, tags: ['随便写的'] });
  assert(r.decision === 'blocked', '未知标签按 needs-info');

  r = classifyTriage({ paths: [], numstat: [] });
  assert(r.decision === 'blocked', '没路径 → blocked');

  r = classifyTriage({ paths: ['lib/a.js', 'web/b.js', 'docs/c.md'], numstat: [{ added: 1 }] });
  assert(r.decision === 'split', '3 个顶层目录 → split');

  r = classifyTriage({
    paths: ['lib/a.js'],
    numstat: [{ added: 1 }],
    inFlight: [{ id: '42', status: 'RUNNING', write_scope: ['lib/**'] }],
  });
  assert(r.decision === 'branch' && /#42/.test(r.reasons.join()), '与在飞单写域重叠 → branch');

  // 写域重叠判据本身
  assert(pathInScope('lib/a/b.js', 'lib/**'), '** 跨层级');
  assert(!pathInScope('src/a.js', 'lib/**'), '不在写域内');
  assert(pathInScope('lib/a.js', 'lib/*.js'), '段内 * 匹配一层');
  assert(!pathInScope('lib/x/a.js', 'lib/*.js'), '段内 * 不跨层级');

  // 闸的放行判据
  assert(trunkAllowed({ triage: 'trunk', write_scope: ['docs/**'] }), 'trunk + 文档写域 → 可直改');
  assert(!trunkAllowed({ triage: 'trunk', write_scope: ['lib/**'] }), 'trunk + 代码写域 → 不可直改');
  assert(!trunkAllowed({ triage: 'trunk' }), 'trunk 但没写域 → 不可直改（不接受空头支票）');
  assert(!trunkAllowed({ triage: 'trunk', write_scope: ['docs/**'], tags: ['security'] }), 'trunk + security → 不可直改');
  assert(!trunkAllowed({ triage: 'branch', write_scope: ['docs/**'] }), 'branch → 不可直改');
  assert(!trunkAllowed({}), '没判过 → 不可直改（默认走副本）');

  console.log('studio-triage: demo OK');
}
