/**
 * dsh-agent-team-autonomy / studio-sessions —— 往**任意**会话投一条消息。
 *
 * 为什么需要：`lib/executor.js` 的 `subagents.sendMessage` 只能父→子。信使要把指令
 * 投给另一个项目的主管（两个独立根会话，互不为父子），那条路走不通。
 * 宿主自带的 `sessions` 服务能投：`prompt(sessionId, requestId, text, mode, live?)`，
 * 其中 requestId 是去重键（同一个 id 投两次不会重复入队），mode ∈ steer|queue。
 *
 * 投递（`promptSession`）与**建会话**（`ensureSession`）两件事，都只碰宿主的
 * `sessions` / `sessionController` / `workspaceRegistry`，不猜它们内部。
 * 建会话的配方抄自 `dsh-superagent/lib/index.js:9309-9346`（resolveAgent → 命中
 * session/not-found 就 workspaceRegistry.create(cwd) → sessionController.create）。
 * 不设权限、不改模型：那两件是本插件的立场之外的事，留给用户/预设。
 *
 * 硬约束：不要加 `export default`。
 */

/** 取宿主的 sessions 服务（`ctx.get('sessions')`）。没有就返回 null，不抛。 */
export function hostSessions(ctx) {
  try {
    return ctx?.get?.('sessions') ?? null;
  } catch {
    return null;
  }
}

/**
 * 确保 `sessionId` 这个会话在 `cwd` 里存在（不存在就建）。
 * @param {object} ctx
 * @param {{sessionId:string, cwd:string, title?:string, agentPreset?:string}} opts
 * @returns {Promise<{ok:boolean, sessionId:string, created?:boolean, error?:string}>}
 */
export async function ensureSession(ctx, opts = {}) {
  const sid = String(opts.sessionId ?? '').trim();
  const cwd = String(opts.cwd ?? '').trim();
  if (!sid) return { ok: false, sessionId: '', error: 'MISSING_SESSION：需要会话 id' };
  if (!cwd) return { ok: false, sessionId: sid, error: 'MISSING_CWD：需要会话的工作目录' };
  const controller = safeGet(ctx, 'sessionController');
  if (!controller?.resolveAgent || !controller?.create) {
    return { ok: false, sessionId: sid, error: 'NO_SERVICE：宿主没有 sessionController（或缺少 resolveAgent/create）' };
  }
  let result;
  try {
    result = await controller.resolveAgent(sid);
  } catch (error) {
    return { ok: false, sessionId: sid, error: `RESOLVE_FAILED：${error?.message ?? error}` };
  }
  let created = false;
  if (result && 'error' in result && result.error?.code === 'session/not-found') {
    const registry = safeGet(ctx, 'workspaceRegistry');
    if (!registry?.create) {
      return { ok: false, sessionId: sid, error: 'NO_SERVICE：宿主没有 workspaceRegistry，建不出会话' };
    }
    try {
      const workspace = await registry.create(cwd);
      await controller.create({
        sessionId: sid,
        workspaceId: workspace.id,
        ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
      });
      result = await controller.resolveAgent(sid);
      created = true;
    } catch (error) {
      return { ok: false, sessionId: sid, error: `CREATE_FAILED：${error?.message ?? error}` };
    }
  }
  if (result && 'error' in result) {
    return { ok: false, sessionId: sid, error: `RESOLVE_FAILED：${result.error?.code ?? 'unknown'}` };
  }
  const title = String(opts.title ?? '').trim();
  if (title && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId: sid, title });
    } catch {
      /* 改名失败不影响会话可用 */
    }
  }
  return { ok: true, sessionId: sid, created };
}

/** 由项目目录推一个稳定的会话 id（同一项目永远同一个，换进程也不变）。 */
export function sessionIdForProject(cwd) {
  return `cs-${hash(String(cwd ?? '').toLowerCase())}`;
}

/** 取宿主服务，取不到返回 null。 */
function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/**
 * 投一条消息给指定会话。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 目标会话（必须是宿主里真实存在的 session id）
 * @param {string} text 正文
 * @param {{mode?:'steer'|'queue', requestId?:string, live?:Function}} [opts]
 *        mode 默认 queue：目标是**另一个主管**，它可能正在干活，steer 会打断它。
 * @returns {Promise<{ok:boolean, mode:string, error?:string}>}
 */
export async function promptSession(ctx, sessionId, text, opts = {}) {
  const sid = String(sessionId ?? '').trim();
  const body = String(text ?? '').trim();
  if (!sid) return { ok: false, mode: '', error: 'MISSING_SESSION：需要目标会话 id' };
  if (!body) return { ok: false, mode: '', error: 'MISSING_TEXT：正文为空' };
  const sessions = hostSessions(ctx);
  if (!sessions || typeof sessions.prompt !== 'function') {
    return { ok: false, mode: '', error: 'NO_SERVICE：宿主没有 sessions 服务（或没有 prompt）' };
  }
  const mode = opts.mode === 'steer' ? 'steer' : 'queue';
  // 去重键：不给就按正文内容哈希，同一个主管被同一句话投两次不会重复。
  const requestId = String(opts.requestId ?? `cs:${sid}:${hash(body)}`).trim();
  try {
    await sessions.prompt(sid, requestId, body, mode, opts.live);
    return { ok: true, mode, requestId };
  } catch (error) {
    return { ok: false, mode, requestId, error: `DELIVER_FAILED：${error?.message ?? error}` };
  }
}

/** 这一句是不是已经投过（宿主若支持 holds）。不支持就当没投过。 */
export function alreadyPrompted(ctx, sessionId, requestId) {
  const sessions = hostSessions(ctx);
  if (!sessions || typeof sessions.holds !== 'function') return false;
  try {
    return sessions.holds(String(sessionId ?? ''), String(requestId ?? '')) === true;
  } catch {
    return false;
  }
}

/** 短哈希（只用于去重键，不需要抗碰撞）。 */
function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-sessions.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-sessions.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-sessions demo FAIL: ${msg}`); };

  const calls = [];
  const ctx = {
    get: (name) => (name === 'sessions' ? {
      prompt: async (sid, rid, text, mode) => { calls.push({ sid, rid, text, mode }); },
      holds: (sid, rid) => calls.some((c) => c.sid === sid && c.rid === rid),
    } : null),
  };

  const miss = await promptSession(ctx, '', 'x');
  assert(!miss.ok && miss.error.startsWith('MISSING_SESSION'), '空 session 拒');
  const noText = await promptSession(ctx, 'S1', '  ');
  assert(!noText.ok && noText.error.startsWith('MISSING_TEXT'), '空正文拒');
  const noSvc = await promptSession({ get: () => null }, 'S1', 'hi');
  assert(!noSvc.ok && noSvc.error.startsWith('NO_SERVICE'), '无服务拒');

  const ok = await promptSession(ctx, 'S1', 'hello');
  assert(ok.ok && ok.mode === 'queue', '默认 queue');
  assert(calls.length === 1 && calls[0].sid === 'S1' && calls[0].mode === 'queue', '投到 S1');
  assert(ok.requestId.startsWith('cs:S1:'), '带去重键');

  // 同一句话再投一次：requestId 相同 → 宿主据此去重（这里断言键稳定）
  const again = await promptSession(ctx, 'S1', 'hello');
  assert(again.requestId === ok.requestId, '去重键稳定');
  assert(alreadyPrompted(ctx, 'S1', ok.requestId) === true, 'holds 认得已投');
  assert(alreadyPrompted(ctx, 'S2', ok.requestId) === false, '别的会话没投过');

  const steered = await promptSession(ctx, 'S1', 'urgent', { mode: 'steer', requestId: 'r-1' });
  assert(steered.ok && steered.mode === 'steer' && calls.at(-1).rid === 'r-1', 'steer + 自定义 requestId');

  const boom = await promptSession({ get: () => ({ prompt: async () => { throw new Error('nope'); } }) }, 'S1', 'x');
  assert(!boom.ok && boom.error.startsWith('DELIVER_FAILED'), '投递异常转成错误码');

  // ---- ensureSession：不存在就建，存在就不建，缺服务就报错 ----
  const trace = [];
  const mkCtx = (exists) => {
    let nowExists = exists;
    return {
      trace,
      get: (name) => {
        if (name === 'sessionController') {
          return {
            resolveAgent: async (sid) => {
              trace.push(['resolve', sid, nowExists]);
              return nowExists ? { agent: { id: sid } } : { error: { code: 'session/not-found' } };
            },
            create: async (payload) => { trace.push(['create', payload]); nowExists = true; },
            rename: async (payload) => { trace.push(['rename', payload]); },
          };
        }
        if (name === 'workspaceRegistry') {
          return { create: async (cwd) => { trace.push(['workspace', cwd]); return { id: 'ws-1' }; } };
        }
        return null;
      },
    };
  };

  const made = mkCtx(false);
  const r1 = await ensureSession(made, { sessionId: 'D1', cwd: 'C:/proj/a', title: '项目 A' });
  assert(r1.ok && r1.created === true, '不存在时建出来');
  const createCall = trace.find((t) => t[0] === 'create');
  assert(createCall && createCall[1].sessionId === 'D1' && createCall[1].workspaceId === 'ws-1', 'create 带上 sessionId/workspaceId');
  assert(trace.some((t) => t[0] === 'rename' && t[1].title === '项目 A'), '给标题');

  const existing = mkCtx(true);
  const r2 = await ensureSession(existing, { sessionId: 'D1', cwd: 'C:/proj/a' });
  assert(r2.ok && r2.created === false, '已存在时不重复建');
  assert(!trace.some((t) => t[0] === 'create' && t !== createCall), '只建过一次');

  const noCtl = await ensureSession({ get: () => null }, { sessionId: 'D1', cwd: 'C:/proj/a' });
  assert(!noCtl.ok && noCtl.error.startsWith('NO_SERVICE'), '无 sessionController 报 NO_SERVICE');
  const missingCwd = await ensureSession(mkCtx(true), { sessionId: 'D1' });
  assert(!missingCwd.ok && missingCwd.error.startsWith('MISSING_CWD'), '缺 cwd 拒');

  assert(sessionIdForProject('C:/proj/a') === sessionIdForProject('c:/PROJ/a'), '项目 id 大小写无关且稳定');
  assert(sessionIdForProject('C:/proj/a') !== sessionIdForProject('C:/proj/b'), '不同项目不同 id');

  console.log('studio-sessions: demo OK');
}
