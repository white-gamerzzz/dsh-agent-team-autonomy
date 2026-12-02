/**
 * dsh-agent-team-autonomy / studio-github —— 从 GitHub Issues 拉单（Source）。
 *
 * 与 studio-watch 同构：都是「把外部来的东西变成 issue 丢进派单管线」。
 *   - studio-watch：本地收件目录 <repo>/.codewrite/inbox/*.json
 *   - studio-github：GitHub 仓库的 open issues（按工作区绑定）
 *
 * PAT 单独存 <repo>/.codewrite/github-token（纯文本一行），**不进 github.json、
 * 不进版本库**（.codewrite/ 已 gitignore）。client 的 Tab 只读 github.json 里的
 * hasToken 布尔，永远拿不到明文。
 *
 * 格式（github.json）：
 *   {
 *     "enabled": true,
 *     "repo": "owner/name",     // 也接受完整 URL
 *     "labels": "",             // 可选：只拉带这些标签的 issue（逗号分隔）
 *     "assignee": "",           // 可选：只拉指派给某人的
 *     "intervalMs": 120000
 *   }
 * 是否已存 token 由 github-token 文件是否存在决定（loadGithub 返回 hasToken）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CODE_STUDIO_DIR as STUDIO_DIR, studioEntry } from './studio-workspace.js';
export { STUDIO_DIR };
export const GITHUB_FILE = 'github.json';
export const TOKEN_FILE = 'github-token';
export const DEFAULT_INTERVAL_MS = 120000;
export const MIN_INTERVAL_MS = 30000;
export const API_BASE = 'https://api.github.com';
// Full request URL is the cache key, including query parameters and page number.
const GITHUB_RESPONSE_CACHE = new Map();
// ponytail: 简单 FIFO 上限防长驻进程无界增长；命中不提升（LRU 复杂度不值得）。
const GITHUB_RESPONSE_CACHE_MAX = 500;
function cacheSet(cache, url, value) {
  cache.set(url, value);
  if (cache === GITHUB_RESPONSE_CACHE && cache.size > GITHUB_RESPONSE_CACHE_MAX) {
    for (const k of cache.keys()) {
      cache.delete(k);
      if (cache.size <= GITHUB_RESPONSE_CACHE_MAX) break;
    }
  }
}

/** 工作区级配置：新目录优先，没有就回退旧 `.codewrite/`（老工作区免迁移）。 */
function githubPath(repoRoot) { return studioEntry(repoRoot, GITHUB_FILE); }
function tokenPath(repoRoot) { return studioEntry(repoRoot, TOKEN_FILE); }
/** 写路径：永远写新目录（读才回退旧目录，否则老工作区永远写不回来）。 */
function githubWritePath(repoRoot) { return join(repoRoot, STUDIO_DIR, GITHUB_FILE); }
function tokenWritePath(repoRoot) { return join(repoRoot, STUDIO_DIR, TOKEN_FILE); }

/* ── 会话级变体：直接把 github.json / github-token 放到给定目录（.code-studio/sessions/<sid>/） ── */
function githubFileIn(dir) { return join(dir, GITHUB_FILE); }
function tokenFileIn(dir) { return join(dir, TOKEN_FILE); }

/** 从任意目录读 github.json（与 loadGithub 同构，但 dir 就是「放配置的目录」）。
 *  hasToken 反映「生效的 PAT」：优先本目录 token，其次 workspaceRoot/.codewrite/github-token。 */
export async function loadGithubFrom(dir, workspaceRoot) {
  let text;
  try { text = await readFile(githubFileIn(dir), 'utf8'); } catch { return null; }
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  const cfg = normalizeGithub(obj);
  return { ...cfg, hasToken: !!(await loadTokenFrom(dir, workspaceRoot)) };
}

/** 写 github.json 到指定目录（patch.token 仍写「该目录同级的 token 或回退工作区级」，此处只落 json）。 */
export async function saveGithubTo(dir, patch = {}) {
  const { token, ...rest } = patch && typeof patch === 'object' ? patch : {};
  if (token !== undefined) {
    const f = tokenFileIn(dir);
    const v = String(token ?? '').trim();
    if (!v) await unlink(f).catch(() => {});
    else { await mkdir(dir, { recursive: true }); try { await writeFile(f, v, { encoding: 'utf8', mode: 0o600 }); } catch { await writeFile(f, v, 'utf8'); } }
  }
  const prev = await loadGithubFrom(dir);
  const base = prev ? { ...prev } : {};
  delete base.hasToken;
  const next = normalizeGithub({ ...base, ...rest });
  const file = githubFileIn(dir);
  await mkdir(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  try { await rename(tmp, file); } catch (error) { await unlink(tmp).catch(() => {}); throw error; }
  const hasToken = !!((await readFile(tokenFileIn(dir), 'utf8').catch(() => '')).trim());
  return { ...next, hasToken };
}

/** 读指定目录下的 token（先会话目录，再回退 workspaceRoot/.codewrite/github-token）。 */
export async function loadTokenFrom(dir, workspaceRoot) {
  try { const t = (await readFile(tokenFileIn(dir), 'utf8')).trim(); if (t) return t; } catch { /* 落回退 */ }
  return loadGithubToken(workspaceRoot ?? dir);
}

/** 从 "owner/name"、"https://github.com/owner/name" 或 "git@github.com:owner/name.git" 里取 owner/repo。 */
export function parseRepoSlug(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const s = raw
    .replace(/^git@github\.com:/i, '')
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/);
  return m ? { owner: m[1], repo: m[2], slug: `${m[1]}/${m[2]}` } : null;
}

/** 把任意输入规整成合法配置（不含 token —— token 单独存 github-token 文件）。 */
export function normalizeGithub(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  let intervalMs = Number(input.intervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) intervalMs = DEFAULT_INTERVAL_MS;
  if (intervalMs < MIN_INTERVAL_MS) intervalMs = MIN_INTERVAL_MS;
  const parsed = parseRepoSlug(input.repo);
  return {
    enabled: input.enabled === true && !!parsed,
    autoMerge: input.autoMerge === true,
    repo: parsed ? parsed.slug : '',
    labels: String(input.labels ?? '').trim(),
    assignee: String(input.assignee ?? '').trim(),
    intervalMs,
  };
}

/** 读 PAT（无则空串）。 */
export async function loadGithubToken(repoRoot) {
  try {
    const text = (await readFile(tokenPath(repoRoot), 'utf8')).trim();
    return text || '';
  } catch { return ''; }
}

/** 存/清 PAT（空串 = 删除）。返回写入后的值。 */
export async function saveGithubToken(repoRoot, token) {
  const file = tokenWritePath(repoRoot);
  const value = String(token ?? '').trim();
  if (!value) { await unlink(file).catch(() => {}); return ''; }
  await mkdir(dirname(file), { recursive: true });
  try { await writeFile(file, value, { encoding: 'utf8', mode: 0o600 }); }
  catch { await writeFile(file, value, 'utf8'); } // 某些 FS 不支持 mode，退回普通写
  return value;
}

/** 读配置；不存在/坏 → null。带 hasToken（不返回明文）。 */
export async function loadGithub(repoRoot) {
  let text;
  try { text = await readFile(githubPath(repoRoot), 'utf8'); } catch { return null; }
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  const cfg = normalizeGithub(obj);
  return { ...cfg, hasToken: !!(await loadGithubToken(repoRoot)) };
}

/**
 * 写配置（原子 tmp+rename），返回规整后的值（含 hasToken）。
 * patch.token 若给 → 写进 github-token 文件，**不写进 github.json**。
 */
export async function saveGithub(repoRoot, patch = {}) {
  const { token, ...rest } = patch && typeof patch === 'object' ? patch : {};
  if (token !== undefined) await saveGithubToken(repoRoot, token);
  const prev = await loadGithub(repoRoot);
  const base = prev ? { ...prev } : {};
  delete base.hasToken;
  const next = normalizeGithub({ ...base, ...rest });
  const file = githubWritePath(repoRoot);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  try { await rename(tmp, file); } catch (error) { await unlink(tmp).catch(() => {}); throw error; }
  return { ...next, hasToken: !!(await loadGithubToken(repoRoot)) };
}

/**
 * 从 issue 正文/标签里抽文件夹（懒启发式，够了）：
 *   - 显式 `folders: src/a, src/b` 或 `<!-- folders: src/a, src/b -->`
 *   - 正文里像路径的 token（含 `/`），文件取所在目录
 * @returns {string[]}
 */
export function inferFolders(text) {
  const body = String(text ?? '');
  const explicit = body.match(/(?:<!--\s*)?folders?\s*[:：]\s*([^\n>]+)/i);
  const out = new Set();
  if (explicit) {
    for (const part of explicit[1].split(/[,，、\s]+/)) {
      const f = part.replace(/[`'"[\]]/g, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim();
      if (f) out.add(f);
    }
  }
  const tokens = body.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?/g) ?? [];
  for (const tok of tokens) {
    const clean = tok.replace(/\/+$/, '');
    const segs = clean.split('/');
    const last = segs[segs.length - 1] ?? '';
    const folder = last.includes('.') ? segs.slice(0, -1).join('/') : clean;
    if (folder && folder.includes('/')) out.add(folder);
  }
  return [...out].slice(0, 12);
}

/** 只看 github.json 里的字段（不含 hasToken）——给只能读文件的客户端用。 */
export function githubPublic(config) {
  const raw = config && typeof config === 'object' ? config : {};
  return {
    enabled: raw.enabled === true,
    autoMerge: raw.autoMerge === true,
    repo: String(raw.repo ?? ''),
    labels: String(raw.labels ?? ''),
    assignee: String(raw.assignee ?? ''),
    intervalMs: Number(raw.intervalMs) || DEFAULT_INTERVAL_MS,
  };
}

/**
 * 拉一页 open issues（默认 50 条）。注入 fetchImpl 便于单测。
 * @param {object} cfg normalizeGithub 的产物
 * @param {Function} [fetchImpl]
 * @param {{etag?:string, token?:string}} [opts]
 * @returns {Promise<{ok:true, issues:object[], etag?:string, notModified?:boolean}
 *                 | {ok:false, code:string, reason:string}>}
 */
export async function fetchOpenIssues(cfg, fetchImpl, opts = {}) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch，无法拉 GitHub。' };

  const params = new URLSearchParams({ state: 'open', per_page: '50', sort: 'created', direction: 'asc' });
  if (cfg.labels) params.set('labels', cfg.labels);
  if (cfg.assignee) params.set('assignee', cfg.assignee);
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues?${params.toString()}`;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-agent-team-autonomy' };
  const token = String(opts.token ?? cfg?.token ?? '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.etag) headers['If-None-Match'] = opts.etag;

  let res;
  try { res = await doFetch(url, { headers }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 304) return { ok: true, issues: [], notModified: true, etag: opts.etag };
  if (res?.status === 401 || res?.status === 403) {
    return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无效或额度/权限不足。` };
  }
  if (res?.status === 404) return { ok: false, code: 'NOT_FOUND', reason: `仓库 ${parsed.slug} 不存在或无权访问。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };

  let data;
  try { data = await res.json(); } catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error) }; }
  if (!Array.isArray(data)) return { ok: false, code: 'BAD_SHAPE', reason: 'GitHub 返回不是数组。' };

  const issues = data
    .filter((it) => it && !it.pull_request) // PR 也会出现在 issues 接口，排除
    .map((it) => {
      const body = String(it.body ?? '');
      const labelNames = Array.isArray(it.labels) ? it.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];
      const number = String(it.number);
      return {
        id: number,
        title: String(it.title ?? ''),
        body,
        url: String(it.html_url ?? ''),
        labels: labelNames,
        folders: inferFolders(`${body}\n${labelNames.join(' ')}`),
        source: 'github',       // 标记来源，结算后要回写 GitHub
        githubNumber: number,
      };
    });
  const etag = res.headers?.get?.('etag') ?? undefined;
  return { ok: true, issues, etag };
}

function rateLimitDelay(res) {
  const get = (name) => res?.headers?.get?.(name) ?? '';
  const retryAfter = String(get('retry-after') ?? '').trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const reset = Number(get('x-ratelimit-reset'));
  if (String(get('x-ratelimit-remaining')) === '0' && Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - Date.now());
  }
  return 0;
}

async function getGithubJson(url, fetchImpl, opts = {}) {
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: 'Current Node has no global fetch.' };
  const cache = opts.cache instanceof Map ? opts.cache : GITHUB_RESPONSE_CACHE;
  const cached = cache.get(url);
  const headers = ghHeaders(opts.token);
  if (cached?.etag) headers['If-None-Match'] = cached.etag;
  let res;
  try { res = await doFetch(url, { headers }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  const status = Number(res?.status);
  if (status === 304) {
    if (cached && Object.hasOwn(cached, 'data')) {
      return { ok: true, data: cached.data, notModified: true, etag: cached.etag };
    }
    return { ok: false, code: 'CACHE_MISS', reason: 'GitHub returned 304 without a cached response for this URL.' };
  }
  const common = { status, retryAfterMs: rateLimitDelay(res) };
  if (status === 401) return { ok: false, code: 'AUTH', reason: 'GitHub authentication failed.', ...common };
  if (status === 403) return { ok: false, code: 'FORBIDDEN', reason: 'GitHub access is forbidden or unavailable.', ...common };
  if (status === 404) return { ok: false, code: 'NOT_FOUND', reason: 'GitHub resource was not found.', ...common };
  if (status === 429) return { ok: false, code: 'RATE_LIMIT', reason: 'GitHub rate limit exceeded.', ...common };
  if (status >= 500) return { ok: false, code: 'UNAVAILABLE', reason: `GitHub returned ${status}.`, ...common };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub returned ${res?.status ?? 'unknown'}.`, ...common };
  let data;
  try { data = await res.json(); }
  catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error), ...common }; }
  const etag = res?.headers?.get?.('etag') ?? cached?.etag;
  cacheSet(cache, url, { etag, data });
  return { ok: true, data, etag, retryAfterMs: common.retryAfterMs };
}

function readRepo(input) {
  return parseRepoSlug(typeof input === 'object' ? input?.repo : input);
}

/** Read repository identity needed by bindings.json. */
export async function fetchRepository(repo, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  const result = await getGithubJson(`${API_BASE}/repos/${parsed.owner}/${parsed.repo}`, fetchImpl, opts);
  if (!result.ok) return result;
  const repoId = Number(result.data?.id);
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return { ok: false, code: 'BAD_SHAPE', reason: 'Repository id is missing.' };
  return {
    ok: true,
    repository: {
      repoId,
      fullName: String(result.data?.full_name ?? parsed.slug),
      defaultBranch: String(result.data?.default_branch ?? 'main'),
    },
    notModified: result.notModified,
  };
}

/** Read one issue by number. A 404 is explicit; transient errors stay distinguishable. */
export async function fetchIssueByNumber(repo, number, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  if (!/^\d+$/.test(n)) return { ok: false, code: 'NO_NUMBER', reason: 'A numeric issue number is required.' };
  const result = await getGithubJson(`${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}`, fetchImpl, opts);
  if (!result.ok) return result;
  if (!result.data || result.data.pull_request) return { ok: false, code: 'BAD_SHAPE', reason: 'The response is not an issue.' };
  const issue = {
    ...result.data,
    githubNumber: String(result.data.number ?? n),
    folders: inferFolders(`${result.data.body ?? ''}\n${(result.data.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean).join(' ')}`),
  };
  return { ok: true, issue, notModified: result.notModified };
}

/** Fetch all changed issues with state=all, excluding PR rows and following every page. */
export async function fetchSince(repo, since, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  const issues = [];
  let page = 1;
  let allNotModified = true;
  let retryAfterMs = 0;
  for (;;) {
    const params = new URLSearchParams({ state: opts.discovery === true ? 'open' : 'all', per_page: '100', sort: 'updated', direction: 'asc', page: String(page) });
    if (since) params.set('since', String(since));
    if (opts.labels) params.set('labels', String(opts.labels));
    if (opts.assignee) params.set('assignee', String(opts.assignee));
    const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues?${params.toString()}`;
    const result = await getGithubJson(url, fetchImpl, opts);
    if (!result.ok) return { ...result, issues: [] };
    retryAfterMs = Math.max(retryAfterMs, Number(result.retryAfterMs) || 0);
    allNotModified = allNotModified && result.notModified === true;
    if (!Array.isArray(result.data)) return { ok: false, code: 'BAD_SHAPE', reason: 'GitHub issue page is not an array.', issues: [] };
    for (const item of result.data) {
      if (!item || item.pull_request) continue;
      const labelNames = Array.isArray(item.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];
      issues.push({ ...item, githubNumber: String(item.number), folders: inferFolders(`${item.body ?? ''}\n${labelNames.join(' ')}`) });
    }
    if (result.data.length < 100) break;
    page += 1;
  }
  return { ok: true, issues, notModified: allNotModified, pages: page, retryAfterMs };
}

/** Read a single PR by its persisted number through gh, including closed and merged states. */
export async function fetchPrByNumber(repo, number, runCommand, opts = {}) {
  const parsed = readRepo(repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  if (!/^\d+$/.test(n)) return { ok: false, code: 'NO_NUMBER', reason: 'A numeric PR number is required.' };
  if (typeof runCommand !== 'function') return { ok: false, code: 'NO_RUN_COMMAND', reason: 'gh PR reads require runCommand.' };
  const command = ['gh', 'pr', 'view', n, '--repo', parsed.slug, '--json', 'id,number,state,isDraft,mergedAt,mergeCommit,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,url,author,autoMergeRequest,labels,mergeable,reviewDecision,reviews,statusCheckRollup'];
  let result;
  try { result = await runCommand(command, { cwd: opts.cwd, timeoutMs: 60000 }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (result?.code !== 0) return { ok: false, code: 'PR_UNAVAILABLE', reason: String(result?.stderr ?? result?.stdout ?? '').slice(0, 500) };
  try {
    const pr = JSON.parse(String(result.stdout ?? ''));
    return { ok: true, pr: { ...pr, baseRepo: parsed.slug } };
  } catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error) }; }
}

/**
 * Legacy import-and-dispatch entry point. Read-only watchers use fetchSince and reconcile instead.
 * Existing callers retain their old behavior; new polling must not dispatch automatically.
 */
export async function syncGithub({ repoRoot, cfg, listIssues, dispatchIssueFn, onDispatched, fetchImpl, etag, token }) {
  const pat = token !== undefined ? String(token ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const fetched = await fetchOpenIssues(cfg, fetchImpl, { etag, token: pat });
  if (!fetched.ok) return { ok: false, code: fetched.code, reason: fetched.reason };
  if (fetched.notModified) return { ok: true, status: 'not-modified', results: [], etag: fetched.etag };

  const seen = new Set((await listIssues()).map((item) => String(item?.id ?? '')));
  const results = [];
  for (const issue of fetched.issues) {
    const issueId = String(issue.id);
    if (seen.has(issueId)) { results.push({ id: issueId, status: 'dup' }); continue; }
    const outcome = await dispatchIssueFn(issue).catch((error) => ({ ok: false, code: 'THROW', reason: String(error?.message ?? error) }));
    if (outcome?.ok) {
      seen.add(issueId);
      if (typeof onDispatched === 'function') { try { onDispatched(issue, outcome); } catch { /* 忽略回调异常 */ } }
      results.push({ id: issueId, status: 'dispatched', mode: outcome.mode, title: issue.title });
    } else {
      results.push({ id: issueId, status: 'pending', code: outcome?.code, reason: outcome?.reason, title: issue.title });
    }
  }
  return { ok: true, status: 'synced', results, etag: fetched.etag };
}

/* ────────────────────────── 回写 GitHub（本地 → 远程） ────────────────────────── */

/** 拼接 GitHub API 基础头（含 token）。 */
function ghHeaders(token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-agent-team-autonomy' };
  const t = String(token ?? '').trim();
  if (t) headers.Authorization = `Bearer ${t}`;
  return headers;
}

/**
 * 给某条 issue 发一条评论（回写处理结果 / PR 链接）。
 * @returns {Promise<{ok:true,url?:string}|{ok:false,code:string,reason:string}>}
 */
export async function postIssueComment(repoRoot, cfg, number, body, fetchImpl, tokenOverride) {
  const parsed = parseRepoSlug(cfg?.repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  if (!n) return { ok: false, code: 'NO_NUMBER', reason: '缺少 issue 编号。' };
  const text = String(body ?? '').trim();
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '评论正文为空。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch。' };
  const token = tokenOverride !== undefined ? String(tokenOverride ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}/comments`;
  let res;
  try {
    res = await doFetch(url, { method: 'POST', headers: { ...ghHeaders(token), 'content-type': 'application/json' }, body: JSON.stringify({ body: text }) });
  } catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 401 || res?.status === 403) return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无权评论。` };
  if (res?.status === 410 || res?.status === 404) return { ok: false, code: 'NOT_FOUND', reason: `issue #${n} 不存在或已删。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };
  let data = {};
  try { data = await res.json(); } catch { /* 有的响应无 body */ }
  return { ok: true, url: String(data?.html_url ?? '') };
}

/**
 * 关闭一条 issue（结算/PR 合并后回写状态）。
 * @returns {Promise<{ok:true}|{ok:false,code:string,reason:string}>}
 */
export async function closeIssue(repoRoot, cfg, number, fetchImpl, tokenOverride) {
  const parsed = parseRepoSlug(cfg?.repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  if (!n) return { ok: false, code: 'NO_NUMBER', reason: '缺少 issue 编号。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch。' };
  const token = tokenOverride !== undefined ? String(tokenOverride ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}`;
  let res;
  try {
    res = await doFetch(url, { method: 'PATCH', headers: { ...ghHeaders(token), 'content-type': 'application/json' }, body: JSON.stringify({ state: 'closed' }) });
  } catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 401 || res?.status === 403) return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无权关单。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };
  return { ok: true };
}

/**
 * 把一条本地已结算的 issue 回写 GitHub：评论结果（+ PR 链接），可选关单。
 * 只处理来源是 GitHub 的 issue（issue.source==='github' 或有 githubNumber）。
 * @param {{repoRoot:string, cfg:object, issue:object, close?:boolean, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:boolean, skipped?:boolean, comment?:boolean, closed?:boolean, code?:string, reason?:string}>}
 */
export async function writeBackIssue({ repoRoot, cfg, issue, close = false, fetchImpl, token }) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库。' };
  const number = issue?.githubNumber ?? (issue?.source === 'github' ? issue?.id : null);
  if (!number) return { ok: true, skipped: true, reason: '该 issue 不是来自 GitHub。' };
  const ic = cfg?.intervalMs; // 只为 lint 不报未使用，实际无用途
  void ic;
  const lines = [];
  const st = String(issue?.status ?? '').toUpperCase();
  // 幂等标记：重试/重扫时不重复发同一结算评论。
  const marker = `<!--code-studio:issue:${issue?.id}:${st}-->`;
  if (issue?.prUrl) lines.push(`已建 PR：${issue.prUrl}`);
  if (issue?.report) lines.push(`处理结果：${String(issue.report).slice(0, 1500)}`);
  if (issue?.error) lines.push(`处理失败：${String(issue.error).slice(0, 800)}`);
  if (!lines.length) lines.push(st === 'DONE' ? '已完成。' : `状态：${st || '未知'}`);
  lines.push(marker);
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (doFetch && repoRoot) {
    // 只在能读评论列表时做幂等检查；读不到就照发（乐观）。
    const parsed0 = parseRepoSlug(cfg?.repo);
    if (parsed0) {
      try {
        const tok = token !== undefined ? String(token ?? '') : (await loadGithubToken(repoRoot));
        const listUrl = `${API_BASE}/repos/${parsed0.owner}/${parsed0.repo}/issues/${encodeURIComponent(number)}/comments?per_page=100`;
        const r = await doFetch(listUrl, { method: 'GET', headers: ghHeaders(tok) });
        if (r?.ok) {
          const list = await r.json();
          if (Array.isArray(list) && list.some((c) => String(c?.body ?? '').includes(marker))) {
            return { ok: true, skipped: true, comment: false, reason: '结算评论已存在，跳过重复回写。' };
          }
        }
      } catch { /* 幂等检查失败不阻塞回写 */ }
    }
  }
  const comment = await postIssueComment(repoRoot, cfg, number, lines.join('\n\n'), fetchImpl, token);
  const out = { ok: true, comment: comment.ok, ...(comment.ok ? {} : { code: comment.code, reason: comment.reason }) };
  if (close) {
    const c = await closeIssue(repoRoot, cfg, number, fetchImpl, token);
    out.closed = c.ok;
    if (!c.ok) { out.ok = false; out.code = c.code; out.reason = c.reason; }
  }
  return out;
}



async function demo() {
  const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-github-'));
  try {
    // parseRepoSlug
    assert(parseRepoSlug('o/n').slug === 'o/n', 'slug plain');
    assert(parseRepoSlug('https://github.com/o/n').slug === 'o/n', 'slug url');
    assert(parseRepoSlug('git@github.com:o/n.git').slug === 'o/n', 'slug ssh');
    assert(parseRepoSlug('') === null, 'slug empty');

    // normalize / persist（token 不进 json）
    const d = normalizeGithub({});
    assert(d.enabled === false && d.autoMerge === false && d.repo === '' && d.intervalMs === DEFAULT_INTERVAL_MS, 'defaults');
    assert(!('token' in d), 'normalize has no token field');
    assert((await loadGithub(root)) === null, 'absent null');
    const saved = await saveGithub(root, { enabled: true, repo: 'acme/app', token: 'ghp_secret' });
    assert(saved.enabled === true && saved.repo === 'acme/app', 'save normalized');
    assert(saved.hasToken === true, 'save reports hasToken');
    const rawJson = await readFile(join(root, '.code-studio', 'github.json'), 'utf8');
    assert(!rawJson.includes('ghp_secret'), 'token NOT in github.json');
    assert((await loadGithubToken(root)) === 'ghp_secret', 'token file roundtrip');
    assert((await loadGithub(root)).hasToken === true, 'loadGithub hasToken true');
    const t2 = await saveGithub(root, { token: 'ghp_new' });
    assert(t2.repo === 'acme/app' && t2.hasToken === true, 'token-only patch keeps repo');
    assert((await loadGithubToken(root)) === 'ghp_new', 'token overwritten');
    await saveGithub(root, { token: '' });
    assert((await loadGithubToken(root)) === '', 'token cleared');
    assert((await loadGithub(root)).hasToken === false, 'hasToken false after clear');
    assert(normalizeGithub({ enabled: true, repo: '' }).enabled === false, 'enabled requires repo');
    assert(normalizeGithub({ repo: 'a/b', intervalMs: 5 }).intervalMs === MIN_INTERVAL_MS, 'interval clamped');
    assert(normalizeGithub({ repo: 'a/b', autoMerge: true }).autoMerge === true, 'explicit autoMerge opt-in');

    // githubPublic：只暴露 json 字段（不含 hasToken）
    const pub = githubPublic({ enabled: true, autoMerge: true, repo: 'a/b', labels: 'bug', assignee: '', intervalMs: 120000, hasToken: true });
    assert(pub.enabled === true && pub.autoMerge === true && pub.repo === 'a/b' && pub.labels === 'bug', 'public passthrough');
    assert(!('hasToken' in pub), 'public drops hasToken');

    // inferFolders
    assert(inferFolders('folders: src/auth, src/api').join(',') === 'src/auth,src/api', 'explicit folders');
    const f2 = inferFolders('改 `src/auth/login.js` 和 src/api/user.ts 的校验');
    assert(f2.includes('src/auth') && f2.includes('src/api'), 'inferred folders from paths: ' + f2.join(','));

    // fetchOpenIssues（假 fetch）：成功 + 排除 PR + 抽 folders + 带 token
    let seenAuth = '';
    const fakeFetch = async (url, init) => {
      seenAuth = init.headers.Authorization ?? '';
      return {
        ok: true, status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"e1"' : undefined) },
        json: async () => ([
          { number: 12, title: '修登录', body: 'folders: src/auth', labels: [{ name: 'bug' }], html_url: 'u12' },
          { number: 13, title: 'PR', body: '', labels: [], pull_request: { url: 'x' } },
        ]),
      };
    };
    const got = await fetchOpenIssues({ repo: 'acme/app' }, fakeFetch, { token: 'ghp_x' });
    assert(got.ok && got.issues.length === 1 && got.issues[0].id === '12', 'fetch filters PR');
    assert(got.issues[0].folders.includes('src/auth'), 'fetch infers folders');
    assert(got.etag === '"e1"', 'etag captured');
    assert(seenAuth === 'Bearer ghp_x', 'token sent in Authorization header');

    // 304 / 401
    const f304 = async () => ({ status: 304, ok: false, headers: { get: () => undefined } });
    const r304 = await fetchOpenIssues({ repo: 'acme/app' }, f304, { etag: '"e1"' });
    assert(r304.ok && r304.notModified === true, '304 notModified');
    const f401 = async () => ({ status: 401, ok: false, headers: { get: () => undefined } });
    const r401 = await fetchOpenIssues({ repo: 'acme/app' }, f401);
    assert(!r401.ok && r401.code === 'AUTH', '401 auth');

    // syncGithub：dup 跳过、成功派单、被拒 pending；token 从 github-token 读
    await saveGithub(root, { repo: 'acme/app', enabled: true, token: 'ghp_sync' });
    let syncAuth = '';
    const dispatched = [];
    const sync = await syncGithub({
      repoRoot: root,
      cfg: { repo: 'acme/app' },
      listIssues: async () => [{ id: '12' }],
      dispatchIssueFn: async (issue) => (issue.id === '14' ? { ok: true, mode: 'create', childId: 'c1' } : { ok: false, code: 'TOO_MANY_GROUPS' }),
      onDispatched: (issue, o) => dispatched.push(issue.id),
      fetchImpl: async (url, init) => {
        syncAuth = init.headers.Authorization ?? '';
        return {
          ok: true, status: 200, headers: { get: () => undefined },
          json: async () => ([
            { number: 12, title: 'old', body: '' },
            { number: 14, title: 'new', body: 'src/export' },
            { number: 15, title: 'rejected', body: 'src/billing' },
          ]),
        };
      },
    });
    assert(sync.ok, 'sync ok');
    assert(syncAuth === 'Bearer ghp_sync', 'sync uses stored token');
    const byId = Object.fromEntries(sync.results.map((r) => [r.id, r]));
    assert(byId['12'].status === 'dup', 'dup skipped');
    assert(byId['14'].status === 'dispatched' && dispatched[0] === '14', 'dispatched');
    assert(byId['15'].status === 'pending' && byId['15'].code === 'TOO_MANY_GROUPS', 'rejected pending');

    // ── 回写 GitHub（本地 → 远程）：评论 + 关单 ──
    const wbCalls = [];
    const wbFetch = async (url, init) => {
      wbCalls.push({ url, method: init.method, body: init.body, auth: init.headers.Authorization });
      return { ok: true, status: 201, headers: { get: () => undefined }, json: async () => ({ html_url: 'c/1' }) };
    };
    await saveGithub(root, { repo: 'acme/app', token: 'ghp_wb' });
    const pc = await postIssueComment(root, { repo: 'acme/app' }, '12', '改好了', wbFetch);
    assert(pc.ok && wbCalls[0].method === 'POST' && /\/issues\/12\/comments$/.test(wbCalls[0].url), 'postIssueComment POSTs to comments endpoint');
    assert(wbCalls[0].auth === 'Bearer ghp_wb', 'postIssueComment sends token');
    const pcEmpty = await postIssueComment(root, { repo: 'acme/app' }, '12', '  ', wbFetch);
    assert(!pcEmpty.ok && pcEmpty.code === 'EMPTY_BODY', 'empty comment body rejected');
    const cl = await closeIssue(root, { repo: 'acme/app' }, '12', wbFetch);
    assert(cl.ok && wbCalls[1].method === 'PATCH' && JSON.parse(wbCalls[1].body).state === 'closed', 'closeIssue PATCHes state=closed');
    const wbAuth = async () => ({ ok: false, status: 403, headers: { get: () => undefined } });
    assert((await postIssueComment(root, { repo: 'acme/app' }, '12', 'x', wbAuth)).code === 'AUTH', 'post 403 → AUTH');

    // writeBackIssue：GitHub 来源的 issue → 评论成功并关单；非 GitHub 来源 → skipped
    const wbRes = await writeBackIssue({ repoRoot: root, cfg: { repo: 'acme/app' }, issue: { id: '12', source: 'github', status: 'DONE', report: 'r', prUrl: 'u' }, close: true, fetchImpl: wbFetch });
    assert(wbRes.ok && wbRes.comment === true && wbRes.closed === true, 'writeBackIssue comments + closes: ' + JSON.stringify(wbRes));
    const wbSkip = await writeBackIssue({ repoRoot: root, cfg: { repo: 'acme/app' }, issue: { id: '9', status: 'DONE' }, fetchImpl: wbFetch });
    assert(wbSkip.ok && wbSkip.skipped === true, 'writeBackIssue skips non-github issue');

    // ── 会话级配置：github.json/github-token 落在给定目录（.code-studio/sessions/<sid>/） ──
    const sessDir = join(root, '.code-studio', 'sessions', 'sid-A');
    assert((await loadGithubFrom(sessDir)) === null, 'session cfg absent → null');
    const s1 = await saveGithubTo(sessDir, { enabled: true, repo: 'me/proj', token: 'ghp_sess' });
    assert(s1.repo === 'me/proj' && s1.enabled === true && s1.hasToken === true, 'session save ok');
    assert(existsSync(join(sessDir, 'github.json')) && existsSync(join(sessDir, 'github-token')), 'session files in sessions dir');
    assert(!(await readFile(join(sessDir, 'github.json'), 'utf8')).includes('ghp_sess'), 'session token not in json');
    assert((await loadTokenFrom(sessDir)) === 'ghp_sess', 'loadTokenFrom session');
    // 两会话互不干扰
    const sessB = join(root, '.code-studio', 'sessions', 'sid-B');
    await saveGithubTo(sessB, { enabled: true, repo: 'other/repo' });
    assert((await loadGithubFrom(sessDir)).repo === 'me/proj', 'session A unchanged by B');
    assert((await loadGithubFrom(sessB)).repo === 'other/repo', 'session B own repo');
    // 回退：会话目录无 token → 用 workspaceRoot/.codewrite/github-token（工作区级共享 PAT）
    await saveGithubTo(sessDir, { token: '' }); // 清掉会话 token
    await saveGithub(root, { token: 'ghp_ws' }); // 工作区级 PAT
    assert((await loadTokenFrom(sessDir, root)) === 'ghp_ws', 'token falls back to workspace .codewrite');
    assert((await loadGithubFrom(sessDir, root)).hasToken === true, 'loadGithubFrom hasToken via workspace token');

    // Read-only sync helpers: pagination, PR exclusion, URL/page ETag reuse and error classes.
    const repoRead = await fetchRepository('acme/app', async () => ({
      ok: true, status: 200, headers: { get: () => undefined },
      json: async () => ({ id: 101, full_name: 'acme/app', default_branch: 'trunk' }),
    }));
    assert(repoRead.ok && repoRead.repository.repoId === 101 && repoRead.repository.defaultBranch === 'trunk', 'repository binding read');
    const pageOne = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: 'open', labels: [], ...(i === 0 ? { pull_request: {} } : {}) }));
    let cachedReads = false;
    const readCalls = [];
    const readFetch = async (url, init) => {
      const page = Number(new URL(url).searchParams.get('page'));
      readCalls.push({ url, etag: init.headers['If-None-Match'] });
      if (cachedReads) return { ok: false, status: 304, headers: { get: () => undefined } };
      return {
        ok: true, status: 200, headers: { get: (name) => name.toLowerCase() === 'etag' ? `"page-${page}"` : undefined },
        json: async () => page === 1 ? pageOne : [{ number: 101, state: 'closed', labels: [] }],
      };
    };
    const readCache = new Map();
    const changed = await fetchSince('acme/app', '2026-01-01T00:00:00Z', readFetch, { cache: readCache });
    assert(changed.ok && changed.pages === 2 && changed.issues.length === 100, 'fetchSince follows pages and excludes PRs');
    assert(new URL(readCalls[0].url).searchParams.get('state') === 'all' && new URL(readCalls[0].url).searchParams.has('since'), 'fetchSince state=all and since');
    readCalls.length = 0;
    const discovery = await fetchSince('acme/app', '', readFetch, { cache: new Map(), discovery: true, labels: 'bug', assignee: 'me' });
    const discoveryParams = new URL(readCalls[0].url).searchParams;
    assert(discovery.ok && discoveryParams.get('state') === 'open' && discoveryParams.get('labels') === 'bug' && discoveryParams.get('assignee') === 'me', 'open discovery with shard filters');
    cachedReads = true;
    readCalls.length = 0;
    const cached = await fetchSince('acme/app', '2026-01-01T00:00:00Z', readFetch, { cache: readCache });
    assert(cached.ok && cached.notModified && cached.issues.length === 100, '304 reuses cached page bodies');
    assert(readCalls[0].etag === '"page-1"' && readCalls[1].etag === '"page-2"', 'ETag is keyed by complete page URL');
    for (const [status, code] of [[403, 'FORBIDDEN'], [429, 'RATE_LIMIT'], [500, 'UNAVAILABLE']]) {
      const failed = await fetchIssueByNumber('acme/app', 12, async () => ({ ok: false, status, headers: { get: () => undefined } }));
      assert(!failed.ok && failed.code === code && failed.retryAfterMs === 0, `read error ${status} stays non-destructive`);
    }
    const missingRead = await fetchIssueByNumber('acme/app', 12, async () => ({ ok: false, status: 404, headers: { get: () => undefined } }));
    assert(missingRead.code === 'NOT_FOUND', 'numbered GET exposes explicit 404');
    let prArgv;
    const prRead = await fetchPrByNumber('acme/app', 7, async (argv) => { prArgv = argv; return { code: 0, stdout: '{"id":"PR_7","number":7,"state":"MERGED","isDraft":false,"mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"m1"},"baseRefName":"main","headRefName":"issue/7","headRefOid":"h1","headRepository":{"name":"app"},"headRepositoryOwner":{"login":"acme"},"url":"https://github.com/acme/app/pull/7"}' } });
    assert(prRead.ok && prRead.pr.state === 'MERGED' && prRead.pr.baseRepo === 'acme/app' && prRead.pr.headRefOid === 'h1' && prRead.pr.mergeCommit.oid === 'm1', 'numbered PR read carries full identity');
    assert(Array.isArray(prArgv) && prArgv[3] === '7' && prArgv[5] === 'acme/app', 'numbered PR read uses argv');

    console.log('studio-github: demo OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && (await import('node:path')).normalize(process.argv[1]).endsWith('studio-github.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
