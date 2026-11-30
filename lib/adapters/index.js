/**
 * 执行器桥的适配器注册表。
 *
 * 契约（`lib/adapters/*.js` 每个文件都导出同一形状）：
 *
 *   export const name = 'dsh';
 *   export const caps = { tools, skills, sandbox, memory, persist, interrupt };
 *   export function start(opts)            -> { childId, handle, ... }
 *   export function wait(handle, opts)     -> 归一化产出
 *   export function interrupt(handle, opts)
 *   export function resume?(childId)       （可选）
 *
 * caps 手写常量：不探测、不推断。探到的能力会骗人，写死的能力至少可读、可测。
 */

import * as dsh from './dsh.js';
import * as cli from './cli.js';

export const ADAPTERS = Object.freeze({ dsh, cli });

/**
 * @param {string} name
 * @returns {object|null} 适配器模块；不认识返回 null（不抛：让调用方决定怎么报错）
 */
export function resolveAdapter(name) {
  const key = String(name ?? '');
  return Object.prototype.hasOwnProperty.call(ADAPTERS, key) ? ADAPTERS[key] : null;
}

