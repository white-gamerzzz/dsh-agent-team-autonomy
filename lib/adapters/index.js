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
 * 派单前先 `checkCaps(adapter, required)`（S6 才接线，本单只做库层）。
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

/**
 * @param {string} name
 * @returns {object|null} 能力清单的副本（防止调用方改到常量）；不认识返回 null
 */
export function capsFor(name) {
  const adapter = resolveAdapter(name);
  return adapter ? { ...adapter.caps } : null;
}

/**
 * 派单前的能力校验：required 里每一项都得是 caps 里的真值。
 * @param {string} adapterName
 * @param {string[]} required 字段名数组
 * @returns {{ok:boolean, missing:string[], code:string|null}}
 */
export function checkCaps(adapterName, required = []) {
  const caps = capsFor(adapterName);
  if (!caps) return { ok: false, missing: [...required], code: 'CAPS_UNKNOWN_ADAPTER' };
  const missing = required.filter((key) => !caps[key]);
  return missing.length ? { ok: false, missing, code: 'CAPS_MISSING' } : { ok: true, missing: [], code: null };
}

/** 把模型消息（字符串 / [{type:'text',text}]）压成一段文本。 */
function messageText(message) {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return '';
  return message
    .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * 两路产出 → 台账认的一份结构。
 *
 * status 的规矩：只有「明确收敛」才算 ok —— stopReason ∈ completed/exit/done 且报告非空。
 * 被中断/中止/超时/被杀即使留了半截 stdout 也是 fail（报告照留，方便人看）。
 * 其余（没有 stopReason、只有 exitCode、stopReason 不认识）一律 unknown：判不了 ≠ 通过。
 *
 * @param {object} raw
 * @returns {{status:'ok'|'fail'|'unknown', report:string, verdict?:string, exitCode?:number, artifacts?:string[], usage?:object}}
 */
export function normalizeOutcome(raw = {}) {
  const r = raw ?? {};
  const report = (typeof r.report === 'string' ? r.report : messageText(r.lastAssistantMessage)).trim();
  const exitCode = Number.isInteger(r.exitCode) ? r.exitCode : undefined;
  const verdict = typeof r.verdict === 'string' && r.verdict.trim() ? r.verdict.trim() : undefined;
  const stopReason = typeof r.stopReason === 'string' ? r.stopReason : undefined;

  const OK_REASONS = new Set(['completed', 'exit', 'done']);
  const FAIL_REASONS = new Set(['error', 'interrupted', 'aborted', 'stopped', 'killed', 'timeout']);

  let status = 'unknown';
  if (r.error || (stopReason && FAIL_REASONS.has(stopReason))) status = 'fail';
  else if (stopReason && OK_REASONS.has(stopReason) && report) status = 'ok';
  // 调用方自带 status 只在它降级时采信（ok → 必须自己满足上面的收敛条件），
  // 否则「上游说 ok」就能绕过判据，和「判不了 ≠ 通过」相反。
  else if (r.status === 'fail') status = 'fail';
  // 没报告或停止原因不认识 → 留在 unknown，绝不把「没证据」当通过。

  const outcome = { status, report };
  if (verdict) outcome.verdict = verdict;
  if (exitCode !== undefined) outcome.exitCode = exitCode;
  if (Array.isArray(r.artifacts)) outcome.artifacts = [...r.artifacts];
  if (r.usage && typeof r.usage === 'object') outcome.usage = r.usage;
  return outcome;
}

