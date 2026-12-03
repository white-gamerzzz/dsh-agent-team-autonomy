/**
 * DSH 子会话适配器：进程内会话，start 走 subagents.startActivation。
 *
 * 与旧 `makeDshExecutor` 的差别只有一处：ctx 不再是闭包，而是每次调用传进来
 * （`opts.subagents/agents/parent/route/signal`）。行为逐条不变：continuable 激活、
 * depth cap、readOnly 钉板、end 事件由宿主喂进 `emitEnd`。
 */

import { normalizeOutcome } from './index.js';

export const name = 'dsh';

/** 六项能力：DSH 子会话全有（silicon-level 沙箱、宿主记忆、可持久化、可中断）。 */
export const caps = Object.freeze({ tools: true, skills: true, sandbox: true, memory: true, persist: true, interrupt: true });

const waiters = new Map(); // childId -> Set<resolve>（同一 id 可被多次等）
// 已结束的终态：end 先到、wait 后到的消费者必须立刻拿到结果，而不是永久挂起。
// 只留最近 50 条（childId 按 issue 唯一，量级与 issue 数同阶）；被淘汰的记进 ended，
// 之后 wait 只回 unknown —— 判不了 ≠ 挂起。
const OUTCOME_KEEP = 50;
const finished = new Map(); // childId -> 归一化产出
const ended = new Set();    // 终态已被淘汰的 childId

/**
 * @param {object} opts
 * @param {object} opts.subagents  ctx.get('subagents')
 * @param {object} [opts.agents]   ctx.get('agents')，只给 readOnly 钉板用
 * @param {object} opts.parent     父 Agent
 * @param {object} [opts.route]    角色 → provider/model
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.childId]
 * @param {string} [opts.label]
 * @param {string} [opts.prompt]
 * @param {string} [opts.cwd]
 * @param {boolean} [opts.readOnly]
 * @param {string} [opts.sandboxMode] 'read-only'|'workspace-write'；缺席时按 readOnly 折算
 */
export async function start({ subagents, agents, parent, route, signal, childId, label, prompt, cwd, readOnly = false, sandboxMode = '' } = {}) {
  if (typeof subagents?.startActivation !== 'function') throw new TypeError('dsh adapter: 缺少 subagents.startActivation。');
  if (!parent?.id) throw new TypeError('dsh adapter: 缺少 parent.id。');

  const { buildContinuableActivation, buildDispatchRequest, withDepthCap } = await import('../dispatch.js');
  const request = withDepthCap(buildDispatchRequest({ label, prompt, parent, signal, route, cwd }), subagents);
  const started = await subagents.startActivation(buildContinuableActivation({ childId, label, request }));
  const id = String(started?.childId ?? childId ?? '');
  // pinSandbox 仍住在 executor.js（对外导出没动），这里懒加载避开循环 import 的求值顺序。
  const { pinSandbox } = await import('../executor.js');
  // 常驻子会话一返回就钉沙箱：它已进 resident 表、还没跑第一次工具调用。
  const mode = String(sandboxMode ?? '').trim() || (readOnly ? 'read-only' : '');
  const sandboxPinned = mode ? pinSandbox(agents, id, mode) : false;
  return { childId: id, sandboxPinned, handle: { childId: id } };
}

/**
 * 等这个子会话的终态。结束事件从 ctx 来，由 executor 转进 `emitEnd`。
 * 没有超时：调用方用 AbortSignal 取消（与旧执行器一致，不另造一套超时语义）。
 * @param {{childId:string}} handle
 */
export function wait(handle = {}) {
  const id = String(handle.childId ?? '');
  if (!id) return Promise.resolve(normalizeOutcome({ status: 'unknown' }));
  const done = finished.get(id);
  if (done) return Promise.resolve(done);
  // 终态被淘汰过：判不了就是 unknown，绝不挂起。
  if (ended.has(id)) return Promise.resolve(normalizeOutcome({ status: 'unknown' }));
  return new Promise((resolve) => {
    if (!waiters.has(id)) waiters.set(id, new Set());
    waiters.get(id).add(resolve);
  });
}

/** 宿主把 subagent/end 原样喂进来后，executor 再转一手到这里。 */
export function emitEnd(info = {}) {
  const id = String(info?.childId ?? '');
  if (!id) return;
  const outcome = normalizeOutcome(info);
  // 先落终态再结算 waiter：在 onEnd 回调里紧接着 wait() 的消费者要能命中缓存。
  finished.set(id, outcome);
  while (finished.size > OUTCOME_KEEP) {
    const oldest = finished.keys().next().value;
    finished.delete(oldest);
    ended.add(oldest);
  }
  const pending = waiters.get(id);
  if (!pending) return;
  waiters.delete(id);
  for (const resolve of pending) resolve(outcome);
}

/**
 * @param {{childId:string}} handle
 * @param {{subagents?:object, parent?:object}} [ctx]
 * @returns {boolean} 是否真的发出了中断
 */
export function interrupt(handle = {}, { subagents, parent } = {}) {
  const id = String(handle.childId ?? '');
  if (!id || typeof subagents?.interrupt !== 'function') return false;
  subagents.interrupt(id, { kind: 'ancestor', agent: parent });
  return true;
}

/** 常驻子会话按 id 追回（原会话继续），不需要新开。 */
export function resume(childId) {
  return { childId: String(childId ?? '') };
}
