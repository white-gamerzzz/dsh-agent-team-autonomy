// lib/web-server.js — 工作室网页与 HTTP 层：intake 收件 + page/state/action 三条路由。
// 自 index.js 原样搬出（重构第⑥步）。路径解析助手（projectsRootDir/isWorkDir/sessionCwd）与 opRegistry
// 由 index 注入；merge/cancel/run 收口走 opRegistry（契约在 lib/ops.js）。
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve as resolvePath, win32, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const GITHUB_REPO_OPS = new Set(['github', 'githubOff', 'githubSync', 'token', 'tokenOff']);

function repoPathKey(dir, platform = process.platform) {
  const absolute = (platform === 'win32' ? win32 : posix).resolve(dir);
  return platform === 'win32' || platform === 'darwin' ? absolute.toLowerCase() : absolute;
}

/** 仓库归属到路径最长的授权工作区；分隔符边界避免 C:\Work 吞 C:\Workshop。 */
export function repoWorkspaceDir(repoDir, workspaces, platform = process.platform) {
  const repoKey = repoPathKey(repoDir, platform);
  const separator = platform === 'win32' ? '\\' : '/';
  let match = '';
  let matchKeyLength = -1;
  for (const workspaceDir of workspaces) {
    const workspaceKey = repoPathKey(workspaceDir, platform);
    const prefix = workspaceKey.endsWith(separator) ? workspaceKey : workspaceKey + separator;
    if ((repoKey === workspaceKey || repoKey.startsWith(prefix)) && workspaceKey.length > matchKeyLength) {
      match = workspaceDir;
      matchKeyLength = workspaceKey.length;
    }
  }
  return match;
}

export function resolveAuthorizedRepoDir(repoDirs, repoDir) {
  const raw = typeof repoDir === 'string' ? repoDir.trim() : '';
  if (!raw) return null;
  const key = repoPathKey(raw);
  return repoDirs.find((d) => repoPathKey(d) === key) ?? null;
}

export function githubConfigPatch(body) {
  const patch = {};
  if (body.repo !== undefined) {
    const parsed = parseRepoSlug(String(body.repo ?? '').trim());
    if (!parsed) return { error: '仓库格式应为 owner/repo。' };
    patch.repo = parsed.slug;
    if (body.enabled === undefined) patch.enabled = true;
  }
  if (body.enabled !== undefined) patch.enabled = body.enabled === true;
  if (body.autoMerge !== undefined) patch.autoMerge = body.autoMerge === true;
  return Object.keys(patch).length ? { patch } : { error: '没有要保存的 GitHub 配置。' };
}

export function collectRepos(root, listRepos, workspaces = []) {
  const seen = new Set();
  const repoDirs = [];
  const repoNames = new Map();
  const addRepo = (d, name) => {
    if (typeof d !== 'string' || !d) return;
    const key = repoPathKey(d);
    if (seen.has(key)) return;
    seen.add(key);
    repoDirs.push(d);
    repoNames.set(key, name || basename(d));
  };
  const addChildren = (parent) => {
    if (typeof listRepos !== 'function') return;
    for (const repo of listRepos(parent)) {
      const d = typeof repo === 'string' ? repo : repo?.dir;
      addRepo(d, (typeof repo === 'object' && repo?.name) || undefined);
    }
  };
  if (root) {
    addRepo(root, basename(root));
    addChildren(root);
  }
  for (const wsRoot of workspaces) {
    addRepo(wsRoot, basename(wsRoot));
    addChildren(wsRoot);
  }
  return { repoDirs, repoNames };
}

function authorizedRepos(dir, listRepos) {
  return collectRepos(dir, listRepos, loadWorkspaces());
}

export function sessionCwdsFile() {
  return join(dirname(workspacesFile()), 'session-cwds.json');
}

function safeSessionKey(sid) {
  const raw = String(sid ?? '').trim();
  return raw && sanitizeId(raw) === raw ? raw : '';
}

function readSessionCwds(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function resolveGithubAuthRoot({ sid, agent, sessionCwd, storeFile = sessionCwdsFile() }) {
  const key = safeSessionKey(sid);
  const liveCwd = agent ? normalizeWorkspace(sessionCwd({ agent })) : '';
  if (key && liveCwd) {
    const all = readSessionCwds(storeFile);
    all[key] = liveCwd;
    mkdirSync(dirname(storeFile), { recursive: true });
    const tmp = `${storeFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
    try {
      renameSync(tmp, storeFile);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* noop */ }
      throw error;
    }
    return liveCwd;
  }
  const saved = key ? normalizeWorkspace(readSessionCwds(storeFile)[key]) : '';
  return saved || process.cwd();
}

export async function clearSessionAndLegacyToken(repoDir, agentOrSid) {
  const sdir = await sessionStudioDir(repoDir, agentOrSid);
  await saveGithubTo(sdir, { token: '' });
  await saveGithubTo(join(repoDir, '.coordinate'), { token: '' });
}

/** 仓库一句话简介：package.json 的 description（没有就空）。 */
function repoDesc(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return String(pkg.description || '').slice(0, 80);
  } catch {
    return '';
  }
}

// 面板诊断日志：单行化 + 大小滚动（超过 1MB 转成 .old，只留一代）。
function appendPanelLog(line) {
  const logPath = join(dirname(workspacesFile()), 'panel-debug.log');
  mkdirSync(dirname(logPath), { recursive: true });
  try {
    if (statSync(logPath).size > 1024 * 1024) {
      try { unlinkSync(`${logPath}.old`); } catch { /* 首代不存在 */ }
      renameSync(logPath, `${logPath}.old`);
    }
  } catch { /* 还没写过 */ }
  appendFileSync(logPath, `${line.replace(/\r?\n/g, ' ').slice(0, 500)}\n`);
}
import { loadIssues } from './studio-store.js';
import { loadWatch, saveWatch, normalizeWatch, inboxDir } from './studio-watch.js';
import { parseRepoSlug, normalizeGithub, githubPublic, saveGithubTo } from './studio-github.js';
import { sessionStudioDir, loadSessionGithub, loadSessionToken, saveSessionGithub as persistSessionGithub } from './watcher.js';
import { normalizeIssue } from './studio-intake.js';
import { PAGE_PATH, API_STATE, API_ACTION, renderStudioHtml } from './studio-web.js';
import { panelToken } from './studio-panel-token.js';
import { loadTheme, saveTheme, PRESETS } from './studio-theme.js';
import { canonicalOp, OPS } from './ops.js';
import { loadWorkspaces, authorizeWorkspace, unauthorizeWorkspace, workspacesFile, normalizeWorkspace } from './studio-workspaces.js';
import { sanitizeId } from './studio-workspace.js';

export function installWebServer(env) {
  const {
    ctx,
    sessionCwd,
    opRegistry,
    config,
    listRepos,
    runScan,
    runGithubSync,
    ensureWatcher,
    summarizeScan,
    formatGithubResults,
    sessionStudioDir,
    saveSessionGithub,
  } = env;

  // 外置 Agent 的 HTTP 写入接口：POST /code-studio/intake
  // 让外部程序（不只丢文件）把 issue 提进某个工作区。落盘走和 inbox 同一条路：
  // 规范化后写 `<repo>/.coordinate/inbox/*.json`，由该工作区的 watcher 扫走派单。
  // 可选依赖 webServer：没有就跳过（不硬依赖 Host 版本）。
  {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (webServer?.register) {
      const MAX_BODY = 64 * 1024;
      const readBody = (req) => new Promise((resolve) => {
        let buf = '';
        let over = false;
        req.on('data', (chunk) => {
          if (over) return;
          buf += chunk;
          if (buf.length > MAX_BODY) { over = true; try { req.destroy(); } catch { /* 忽略 */ } }
        });
        req.on('end', () => resolve(over ? undefined : buf));
        req.on('error', () => resolve(undefined));
      });
      const sendJson = (res, status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      const resolveRepoDir = (repo) => {
        const trimmed = typeof repo === 'string' ? repo.trim() : '';
        if (!trimmed) return sessionCwd() ?? process.cwd();
        // 白名单：只认授权清单里已有的仓库目录，绝不信请求方自报的任意路径
        const { repoDirs } = authorizedRepos(sessionCwd() ?? process.cwd(), listRepos);
        const hit = resolveAuthorizedRepoDir(repoDirs, trimmed);
        if (hit) return hit;
        // 未授权：退回默认根目录（不带 query 指定的路径写文件）
        return sessionCwd() ?? process.cwd();
      };
      const release = webServer.register({
        kind: 'prefix',
        path: '/code-studio/intake',
        handler: async (req, res) => {
          try {
            const rejection = ctx.get?.('connection')?.requestRejection?.(req);
            if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
            if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只接受 POST' }); return; }
            const raw = await readBody(req);
            if (raw === undefined) { sendJson(res, 413, { ok: false, error: '请求体过大或读取失败' }); return; }
            let payload;
            try { payload = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'body 不是合法 JSON' }); return; }
            const norm = normalizeIssue(payload, { idFallback: `http-${Date.now().toString(36)}` });
            if (!norm.ok) { sendJson(res, 400, { ok: false, error: '缺少必填字段', missing: norm.missing }); return; }
            const dir = resolveRepoDir(payload.repo);
            const cfg = await loadWatch(dir).catch(() => null);
            const inbox = inboxDir(dir, cfg ?? normalizeWatch({}));
            try { mkdirSync(inbox, { recursive: true }); } catch { /* 已存在 */ }
            const file = join(inbox, `http-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`);
            writeFileSync(file, JSON.stringify(norm.issue, null, 2), 'utf8');
            sendJson(res, 200, { ok: true, id: norm.issue.id, status: norm.issue.status, unrouted: norm.unrouted === true, dir, inbox, file });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
            console.error('[code-studio:web] 请求处理异常：', error);
          }
        },
      });
      if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { release?.(); } catch { /* 忽略 */ } }, 'code-studio: intake endpoint');
    }
  }

  // 工作室内置网页：右侧栏 iframe 里跑的一张独立页面，样式/布局完全由插件自己控制（不吃宿主 slot 的挤压）。
  // 三条路由：GET 页面 / GET 状态 / POST 动作。同样把 webServer 当可选依赖。
  {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (webServer?.register) {
      const MAX_BODY = 64 * 1024;
      const readBody = (req) => new Promise((resolve) => {
        let buf = '';
        let over = false;
        req.on('data', (chunk) => {
          if (over) return;
          buf += chunk;
          if (buf.length > MAX_BODY) { over = true; try { req.destroy(); } catch { /* 忽略 */ } }
        });
        req.on('end', () => resolve(over ? undefined : buf));
        req.on('error', () => resolve(undefined));
      });
      const sendJson = (res, status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      // 解析这次请求对应的工作区目录：优先 query.dir（iframe 会带 cwd），否则按 sid 找活 Agent 的 cwd。
      const resolveDir = (sid, dirQuery) => {
        const d = typeof dirQuery === 'string' ? dirQuery.trim() : '';
        if (d) return d;
        const agent = sid ? ctx.get?.('agents')?.get?.(sid) : undefined;
        return sessionCwd({ agent }) ?? process.cwd();
      };
      const liveAgent = (sid) => (sid ? ctx.get?.('agents')?.get?.(sid) : undefined);
      // 白名单锚点：以会话 cwd（缺省 process.cwd）为根展开授权仓库清单，不信请求自报的 dir
      const anchorDir = () => sessionCwd() ?? process.cwd();
      const authorizedRepoDirs = async () => (await authorizedRepos(anchorDir(), listRepos)).repoDirs;
      // 主题目录：未授权目录只读/写默认主题（落到锚点目录），不落请求指定路径
      const themeDir = async (sid, dirQuery) => {
        const d = resolveDir(sid, dirQuery);
        const hit = resolveAuthorizedRepoDir(await authorizedRepoDirs(), d);
        return hit ?? anchorDir();
      };

      const releasePage = webServer.register({
        kind: 'prefix',
        path: PAGE_PATH,
        handler: async (req, res) => {
          const rejection = ctx.get?.('connection')?.requestRejection?.(req);
          if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
          const u = new URL(req.url ?? PAGE_PATH, 'http://localhost');
          const sidQ = u.searchParams.get('sid') ?? '';
          const dirQ = u.searchParams.get('dir') ?? '';
          // 面板诊断：每次页面被加载（BH iframe 重挂载会在这里留下连续记录）
          try {
            appendPanelLog(`[page] ${new Date().toISOString()} view=${u.searchParams.get('view') ?? ''} ua=${(req.headers['user-agent'] ?? '').slice(0, 80)}`);
          } catch { /* 日志失败不影响页面 */ }
          let th = {};
          try { th = loadTheme(await themeDir(sidQ, dirQ)); } catch { /* 忽略 */ }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(renderStudioHtml({ sid: sidQ, dir: dirQ, theme: th, presets: PRESETS, panelToken: panelToken() }));
        },
      });

      const releaseState = webServer.register({
        kind: 'prefix',
        path: API_STATE,
        handler: async (req, res) => {
          try {
            const rejection = ctx.get?.('connection')?.requestRejection?.(req);
            if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
            const u = new URL(req.url ?? API_STATE, 'http://localhost');
            const sid = u.searchParams.get('sid') ?? '';
            const dir = resolveDir(sid, u.searchParams.get('dir'));
            // 多仓聚合：仓库清单 = 会话工作区（自身 + depth 2 子仓库）+ 全局授权工作区
            // （BH 场景下面板不捆绑工作区，仓库来自 ~/.dsh/coordinate/workspaces.json）。
            // 零 issue 的仓库也进 repos（仓库列表视图要有东西可点），每条 issue 带 __dir 供动作回传。
            const { repoDirs, repoNames } = await authorizedRepos(dir, listRepos);
            const workspaces = loadWorkspaces();
            const aggregated = [];
            const reposOut = [];
            const githubByRepo = {};
            let gh = null;
            let token = '';
            const currentKey = repoPathKey(dir);
            for (const d of repoDirs) {
              const key = repoPathKey(d);
              const name = repoNames.get(key) || basename(d);
              const own = (await loadIssues(d).catch(() => ({ issues: [] }))).issues ?? [];
              const repoGh = await loadSessionGithub(d, sid).catch(() => null);
              const repoToken = await loadSessionToken(d, sid).catch(() => '');
              githubByRepo[d] = { ...githubPublic(repoGh), hasToken: !!repoToken };
              if (key === currentKey) { gh = repoGh; token = repoToken; }
              reposOut.push({ dir: d, name, count: own.length, desc: repoDesc(d), workspaceDir: repoWorkspaceDir(d, workspaces) });
              aggregated.push(...own.map((i) => ({ ...i, __dir: d, repoName: name })));
            }
            const watch = await loadWatch(dir).catch(() => null);
            sendJson(res, 200, { ok: true, dir, issues: aggregated, repos: reposOut, workspaces, watch, githubByRepo, github: gh ? githubPublic(gh) : null, hasToken: !!token });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
            console.error('[code-studio:web] 请求处理异常：', error);
          }
        },
      });

      const releaseAction = webServer.register({
        kind: 'prefix',
        path: API_ACTION,
        handler: async (req, res) => {
          try {
            const rejection = ctx.get?.('connection')?.requestRejection?.(req);
            if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
            if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只接受 POST' }); return; }
            const raw = await readBody(req);
            if (raw === undefined) { sendJson(res, 413, { ok: false, error: '请求体过大或读取失败' }); return; }
            let body;
            try { body = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'body 不是合法 JSON' }); return; }
            const op = String(body.op ?? '').trim();
            const sid = String(body.sid ?? '').trim();
            const dir = resolveDir(sid, body.dir);
            const agent = liveAgent(sid);
            const needAgent = () => {
              if (!agent) { sendJson(res, 409, { ok: false, error: '该会话当前不活跃，派单/扫描需要一个活着的会话。请先在对话里说句话再试。' }); return true; }
              return false;
            };
            // dir 仅用于 issue/页面展示；GitHub 授权根独立于 body.dir，防止请求自行扩白名单。
            let repoDir = null;
            if (GITHUB_REPO_OPS.has(op)) {
              const authRoot = resolveGithubAuthRoot({ sid, agent, sessionCwd });
              const authorized = authorizedRepos(authRoot, listRepos);
              repoDir = resolveAuthorizedRepoDir(authorized.repoDirs, body.repoDir);
              if (!repoDir) {
                sendJson(res, body.repoDir ? 403 : 400, { ok: false, error: body.repoDir ? 'repoDir 不是已授权仓库。' : '缺少 repoDir。' });
                return;
              }
            }
            if (op === 'panelLog') {
              // 面板诊断：页面内 JS 报错回传（只记日志，不算用户操作）
              try {
                appendPanelLog(`[err] ${new Date().toISOString()} ${String(body.msg ?? '').slice(0, 300)}`);
              } catch { /* 忽略 */ }
              sendJson(res, 200, { ok: true });
            } else if (op === 'theme') {
              const next = saveTheme(await themeDir(sid, body.dir), body.theme ?? {});
              sendJson(res, 200, { ok: true, text: '配色已保存', theme: next });
            } else if (op === 'authorize') {
              const r = authorizeWorkspace(body.wsDir);
              sendJson(res, r.ok ? 200 : 400, r.ok
                ? { ok: true, text: `已授权工作区 ${r.dir}`, dir: r.dir }
                : { ok: false, error: r.error ?? '授权失败' });
            } else if (op === 'unauthorize') {
              const r = unauthorizeWorkspace(body.wsDir);
              sendJson(res, 200, { ok: true, text: `已移除工作区 ${r.dir}`, dir: r.dir });
            } else if (op === 'scan') {
              if (needAgent()) return;
              const cfg = normalizeWatch((await loadWatch(dir)) ?? {});
              const results = await runScan(dir, agent, cfg);
              const gh = await loadSessionGithub(dir, agent);
              let ghText = '';
              if (gh?.enabled) { const r = await runGithubSync(dir, agent, gh); ghText = r?.ok ? `；GitHub：${formatGithubResults(r)}` : `；GitHub 失败（${r?.code}）`; }
              sendJson(res, 200, { ok: true, text: summarizeScan(results) + ghText });
            } else if (op === 'watchOn' || op === 'watchOff') {
              await saveWatch(dir, { enabled: op === 'watchOn' });
              if (agent) await ensureWatcher(dir, agent);
              sendJson(res, 200, { ok: true, text: op === 'watchOn' ? '本地收件监听已开。' : '本地收件监听已关。' });
            } else if (op === 'github') {
              const parsed = githubConfigPatch(body);
              if (parsed.error) { sendJson(res, 400, { ok: false, error: parsed.error }); return; }
              await saveSessionGithub(repoDir, sid || agent, parsed.patch);
              if (agent) await ensureWatcher(repoDir, agent);
              sendJson(res, 200, { ok: true, text: agent ? 'GitHub 配置已保存并重载监听。' : 'GitHub 配置已保存，会话活跃后重载监听。' });
            } else if (op === 'githubOff') {
              await saveSessionGithub(repoDir, sid || agent, { repo: '', enabled: false, autoMerge: false });
              if (agent) await ensureWatcher(repoDir, agent);
              sendJson(res, 200, { ok: true, text: agent ? '已解绑 GitHub 仓库。' : '已解绑并保存，会话活跃后重载监听。' });
            } else if (op === 'githubSync') {
              if (!agent) { sendJson(res, 409, { ok: false, error: '立即同步需要活跃会话，请先在对话里说句话再试。' }); return; }
              const gh = await loadSessionGithub(repoDir, agent);
              if (!gh?.repo) { sendJson(res, 400, { ok: false, error: '当前仓库未绑定 GitHub。' }); return; }
              const result = await runGithubSync(repoDir, agent, gh);
              const text = result?.ok ? `GitHub 同步完成：${formatGithubResults(result)}` : `GitHub 同步失败（${result?.code || 'UNKNOWN'}）。`;
              sendJson(res, result?.ok ? 200 : 502, { ok: !!result?.ok, text, ...(result?.ok ? {} : { error: text }) });
            } else if (op === 'token') {
              const tok = String(body.token ?? '').trim();
              if (!tok) { sendJson(res, 400, { ok: false, error: 'PAT 为空。' }); return; }
              const sdir = await sessionStudioDir(repoDir, sid || agent);
              await saveGithubTo(sdir, { token: tok });
              sendJson(res, 200, { ok: true, text: 'PAT 已存（只在本机会话目录，不进版本库）。' });
            } else if (op === 'tokenOff') {
              await clearSessionAndLegacyToken(repoDir, sid || agent);
              sendJson(res, 200, { ok: true, text: '会话及 legacy PAT 已清除。' });
            } else if (op === 'pr') {
              // 与 code_op / code_studio 同一张操作表（lib/ops.js），不再自实现。
              const id = String(body.id ?? '').trim();
              if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
              const requestedWork = String(body.dir ?? '').trim();
              const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
              if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
              const r = await opRegistry.run('pr', { work, id, prRepo: body.prRepo, prHeadOwner: body.prHeadOwner },
                { dir: work, agent, exec: { agent } });
              sendJson(res, 200, { ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}) });
            } else if (op === 'merge') {
              // 待合并区的手动落地：走同一张操作表（跟 code_op / code_merge 一份实现）。
              const id = String(body.id ?? '').trim();
              if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
              const requestedWork = String(body.dir ?? '').trim();
              const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
              if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
              const r = await opRegistry.run('merge', {
                work, id,
                allowDrift: body.allowDrift === true,
                rebased: body.rebased === true,
                skipReview: body.skipReview === true,
                skipAudit: body.skipAudit === true,
                skipTest: body.skipTest === true,
                // 面板放行 APPROVING 单：只传意图，身份仍由插件按会话头判（判不出就拒）。
                approve: body.approve === true,
              }, { dir: work, agent, exec: { agent } });
              sendJson(res, r.ok ? 200 : 200, { ok: r.ok, text: r.text, ...(r.ok ? {} : { error: r.text }) });
            } else if (op === 'cancel') {
              const id = String(body.id ?? '').trim();
              if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
              const requestedWork = String(body.dir ?? '').trim();
              const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
              if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
              const r = await opRegistry.run('cancel', { work, id, removeCopy: body.removeCopy === true }, { dir: work, agent, exec: { agent } });
              sendJson(res, 200, { ok: r.ok, text: r.text });
            } else if (op === 'run') {
              // 规格化入口：外部 Agent（CLI / 别的 harness）按同一份契约调这一条。
              const name = canonicalOp(body.name ?? body.action);
              if (!name) {
                sendJson(res, 400, { ok: false, error: `未知操作：${body.name ?? '（空）'}。可用：${OPS.map((o) => o.name).join('、')}` });
                return;
              }
              const requestedWork = body.args?.work;
              let work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
              if (requestedWork && !work) {
                sendJson(res, 403, { ok: false, error: 'work 不是已授权仓库。' });
                return;
              }
              if (!work) work = anchorDir();
              const r = await opRegistry.run(name, { ...(body.args ?? {}), work }, { dir, agent, exec: { agent } });
              sendJson(res, 200, { ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}) });
            } else {
              sendJson(res, 400, { ok: false, error: `未知操作：${op}` });
            }
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
            console.error('[code-studio:web] 请求处理异常：', error);
          }
        },
      });

      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          try { releasePage?.(); } catch { /* 忽略 */ }
          try { releaseState?.(); } catch { /* 忽略 */ }
          try { releaseAction?.(); } catch { /* 忽略 */ }
        }, 'code-studio: web panel routes');
      }
    }
  }
}

async function demo() {
  const root = resolvePath(process.cwd(), 'repo-a');
  const child = join(root, 'packages', 'child');
  const outside = resolvePath(process.cwd(), 'untrusted');
  const { repoDirs } = collectRepos(root, (parent) => parent === root ? [{ dir: child, name: 'child' }] : []);
  const bodyDir = outside;
  const bodyRepoDir = outside;
  assert.equal(resolveAuthorizedRepoDir(repoDirs, bodyRepoDir), null, 'body.dir === repoDir must not authorize an outside path');
  assert.equal(bodyDir, bodyRepoDir);
  assert.equal(resolveAuthorizedRepoDir(repoDirs, child), child, 'authorized child repo remains usable');
  assert.equal(resolveAuthorizedRepoDir(repoDirs, ''), null);
  const differentlyCased = root.toUpperCase();
  assert.equal(resolveAuthorizedRepoDir([root], differentlyCased), process.platform === 'linux' ? null : root);

  const winWorkspaces = ['C:\\Work', 'c:\\work\\nested'];
  assert.equal(repoWorkspaceDir('c:/work/repo', winWorkspaces, 'win32'), 'C:\\Work', 'Windows ownership ignores case and slash style');
  assert.equal(repoWorkspaceDir('C:/Workshop/repo', winWorkspaces, 'win32'), '', 'workspace ownership respects directory boundaries');
  assert.equal(repoWorkspaceDir('C:/Work/nested/repo', winWorkspaces, 'win32'), 'c:\\work\\nested', 'nested workspace uses longest normalized path');
  assert.equal(repoWorkspaceDir('/Work/repo', ['/work'], 'linux'), '', 'Linux ownership remains case-sensitive');
  assert.equal(repoWorkspaceDir('/work/repo', ['/work'], 'linux'), '/work');
  const currentOwner = repoWorkspaceDir('C:/Work/nested', winWorkspaces, 'win32');
  const currentGroups = [...new Set([currentOwner].filter(Boolean).map((d) => repoPathKey(d, 'win32')))];
  assert.equal(currentGroups.length, 1, 'an authorized current dir has one current group');
  const sameNameRepos = [{ dir: 'C:/Work/a/app', name: 'app' }, { dir: 'C:/Work/b/app', name: 'app' }];
  const repoIdentities = new Set(sameNameRepos.map((r) => repoPathKey(r.dir, 'win32')));
  assert.equal(repoIdentities.size, 2, 'same-name repositories retain distinct full-dir identities');

  assert.deepEqual(githubConfigPatch({ autoMerge: true }), { patch: { autoMerge: true } });
  const binding = githubConfigPatch({ repo: 'owner/repo' });
  assert.deepEqual(binding, { patch: { repo: 'owner/repo', enabled: true } });
  const normalized = normalizeGithub(binding.patch);
  assert.equal(normalized.repo, 'owner/repo');
  assert.equal(normalized.enabled, true);
  assert.ok(githubConfigPatch({ repo: 'not a repo' }).error);

  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const legacyRoot = await mkdtemp(join(tmpdir(), 'studio-web-token-'));
  try {
    const ordinaryCwd = join(legacyRoot, 'ordinary-cwd');
    mkdirSync(ordinaryCwd, { recursive: true });
    const storeFile = join(legacyRoot, 'session-cwds.json');
    const sid = 'ordinary-sid';
    const cwdFor = () => ordinaryCwd;
    const liveRoot = resolveGithubAuthRoot({ sid, agent: {}, sessionCwd: cwdFor, storeFile });
    assert.equal(liveRoot, ordinaryCwd, 'live ordinary cwd must be persisted by sid');
    assert.equal(JSON.parse(readFileSync(storeFile, 'utf8'))[sid], ordinaryCwd);
    for (const op of ['github', 'token', 'tokenOff']) {
      const offlineRoot = resolveGithubAuthRoot({ sid, agent: undefined, sessionCwd: cwdFor, storeFile });
      const offlineRepos = collectRepos(offlineRoot, () => [], []);
      assert.equal(resolveAuthorizedRepoDir(offlineRepos.repoDirs, ordinaryCwd), ordinaryCwd, `${op} must keep the persisted ordinary cwd authorization`);
    }
    await persistSessionGithub(ordinaryCwd, sid, { repo: 'owner/repo', enabled: true });
    assert.equal((await loadSessionGithub(ordinaryCwd, sid)).repo, 'owner/repo', 'offline github config persists');
    const sdir = await sessionStudioDir(ordinaryCwd, sid);
    await saveGithubTo(sdir, { token: 'session-token' });
    assert.equal(await loadSessionToken(ordinaryCwd, sid), 'session-token', 'offline token persists');
    await clearSessionAndLegacyToken(ordinaryCwd, sid);
    assert.equal(await loadSessionToken(ordinaryCwd, sid), '', 'offline tokenOff clears token');
    assert.equal((await loadSessionGithub(ordinaryCwd, sid)).repo, 'owner/repo', 'tokenOff does not unbind repo');
    for (const otherSid of ['different-sid', 'unknown-sid']) {
      const otherRoot = resolveGithubAuthRoot({ sid: otherSid, agent: undefined, sessionCwd: cwdFor, storeFile });
      const otherRepos = collectRepos(otherRoot, () => [], []);
      assert.equal(resolveAuthorizedRepoDir(otherRepos.repoDirs, ordinaryCwd), null, `${otherSid} cannot self-authorize dir === repoDir`);
    }

    await saveGithubTo(join(legacyRoot, '.coordinate'), { token: 'legacy-only' });
    assert.equal(await loadSessionToken(legacyRoot, 'demo-sid'), 'legacy-only');
    await clearSessionAndLegacyToken(legacyRoot, 'demo-sid');
    assert.equal(await loadSessionToken(legacyRoot, 'demo-sid'), '', 'legacy fallback token must be cleared');
  } finally {
    await rm(legacyRoot, { recursive: true, force: true });
  }
  console.log('web-server repo targeting/token demo: ok');
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
