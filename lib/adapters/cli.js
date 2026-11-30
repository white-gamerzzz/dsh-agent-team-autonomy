/**
 * 本机 CLI 适配器：每条 issue 起一个进程，stdout 当报告、退出码当成败。
 * `claude` / `codex` / 任何读 stdin 写 stdout 的脚本都行。
 *
 * 与旧 `makeCliExecutor` 行为一致：prompt 走 stdin、超时 kill、结束事件由进程退出喂。
 */

import { normalizeOutcome } from './index.js';

export const name = 'cli';

/**
 * CLI 子进程只有 interrupt 是确定能做的：
 * 工具/技能/记忆由被拉起的那个 Agent 自己说了算，桥不冒充；没有宿主级沙箱，也没有持久会话。
 */
export const caps = Object.freeze({ tools: false, skills: false, sandbox: false, memory: false, persist: false, interrupt: true });

const runs = new Map(); // childId -> { child, timer, resolve }
// ponytail: 同进程里两个 CLI 执行器用同一个 childId 会撞（childId 按 issue 唯一，实际不撞）。

/**
 * @param {object} opts
 * @param {string} opts.command        可执行文件
 * @param {string[]|Function} [opts.args]
 * @param {Function} [opts.cwdOf]
 * @param {number} [opts.timeoutMs]
 * @param {Function} [opts.spawnFn]    注入用（测试换假 spawn）
 * @param {Function} [opts.onEnd]      结束回调（executor 在包装层收着订阅者集合）
 * @param {string} [opts.childId]
 * @param {string} [opts.label]
 * @param {string} [opts.prompt]
 * @param {string} [opts.cwd]
 * @param {AbortSignal} [opts.signal]
 */
export async function start({ command, args = [], cwdOf = null, timeoutMs = 30 * 60 * 1000, spawnFn = null, onEnd = null, childId, label, prompt, cwd, signal } = {}) {
  if (!command) throw new TypeError('cli adapter: 缺少 command。');

  const id = String(childId ?? `cli-${Date.now().toString(36)}`);
  const spawn = typeof spawnFn === 'function' ? spawnFn : (await import('node:child_process')).spawn;
  const argv = typeof args === 'function' ? args({ childId: id, label, prompt, cwd }) ?? [] : args;
  const child = spawn(command, argv, {
    cwd: (typeof cwdOf === 'function' ? cwdOf({ childId: id, cwd }) : cwd) || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk) => { out += String(chunk); });
  child.stderr?.on('data', (chunk) => { err += String(chunk); });
  const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, timeoutMs);
  timer.unref?.();
  const entry = { child, timer, resolve: null };
  runs.set(id, entry);
  const finish = (stopReason, exitCode) => {
    clearTimeout(timer);
    runs.delete(id);
    const end = { childId: id, stopReason, exitCode, lastAssistantMessage: [{ type: 'text', text: (out || err).trim() }] };
    entry.resolve?.(normalizeOutcome(end));
    try { onEnd?.(end); } catch { /* 订阅者炸了不影响进程收尾 */ }
  };
  child.on('error', () => finish('error', undefined));
  child.on('close', (code) => finish(code === 0 ? 'completed' : 'error', typeof code === 'number' ? code : undefined));
  if (signal?.aborted) { try { child.kill(); } catch { /* 忽略 */ } }
  // 任务正文走 stdin：不经过命令行，免掉引号与长度上限两个坑。
  try { child.stdin?.end(String(prompt ?? '')); } catch { /* 子进程可能已退出 */ }
  return { childId: id, handle: { childId: id } };
}

/**
 * @param {{childId:string}} handle
 * @returns {Promise<object>} 归一化产出；进程已结束的 handle 立即给 unknown
 */
export function wait(handle = {}) {
  const run = runs.get(String(handle.childId ?? ''));
  if (!run) return Promise.resolve(normalizeOutcome({ status: 'unknown' }));
  return new Promise((resolve) => { run.resolve = resolve; });
}

/** 往标准输入写一行（继续对话）。 */
export function send({ childId, text } = {}) {
  const run = runs.get(String(childId ?? ''));
  if (!run) {
    const error = new Error(`CLI 执行器里没有在跑的子会话 ${childId}。`);
    error.code = 'NO_SEND_MESSAGE';
    throw error;
  }
  try { run.child.stdin?.write(`${String(text ?? '')}\n`); } catch { /* 已关闭 */ }
}

/** @returns {boolean} 是否真的杀了一个在跑的进程 */
export function interrupt(handle = {}) {
  const run = runs.get(String(handle.childId ?? ''));
  if (!run) return false;
  try { run.child.kill(); } catch { /* 忽略 */ }
  return true;
}
