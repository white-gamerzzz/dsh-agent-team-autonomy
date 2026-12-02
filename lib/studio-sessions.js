/**
 * dsh-agent-team-autonomy / studio-sessions —— 往**任意**会话投一条消息。
 *
 * 为什么需要：`lib/executor.js` 的 `subagents.sendMessage` 只能父→子。信使要把指令
 * 投给另一个项目的主管（两个独立根会话，互不为父子），那条路走不通。
 * 宿主自带的 `sessions` 服务能投：`prompt(sessionId, requestId, text, mode, live?)`，
 * 其中 requestId 是去重键（同一个 id 投两次不会重复入队），mode ∈ steer|queue。
 *
 * 只做投递，不建会话、不等结果：建会话要 `sessionController`，等结果要盯着别的东西，
 * 都不是「投一条话」的职责。投完拿不到回音是正常的——回音走 code_letter。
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

  console.log('studio-sessions: demo OK');
}
