/**
 * 执行器接口（用户 m14694 拍板：「我不想让我们这套工作方式捆绑我们自己的 Agent」）。
 *
 * 派单/结算曾经直接焊在 DSH 上：`subagents.startActivation` + `buildContinuableActivation`
 * 派单、`ctx.on('subagent/end')` 结算。于是 region/issue/副本/待合并区这一整套工作方式
 * 只能服务 DSH 自己的子 Agent。本模块把那四个焊点收成一个对象：
 *
 *   start({ childId, label, prompt, cwd, route, signal }) -> { childId }
 *   send({ childId, text, signal })                       -> void
 *   list({ signal })                                      -> [{ id, mode?, depth? }]
 *   isLive(childId)                                       -> boolean
 *   onEnd(handler)                                        -> unsubscribe   （可选，但结算必需）
 *
 * 谁实现它，谁就能挂进同一套流程：DSH 子 Agent（makeDshExecutor）、本机任意 CLI
 * （makeCliExecutor：claude / codex / 自写脚本都行）。上层 dispatchIssue / settleIssue
 * 只认这个接口，不再 import 任何宿主 API。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */

/** 执行器必须实现的方法（onEnd 单独判，因为只读执行器不需要结算）。 */
export const EXECUTOR_METHODS = ['start', 'send', 'list', 'isLive'];

/**
 * 校验一个对象够不够当执行器。缺方法时返回中文原因，够了返回 null。
 * @param {object} ex
 * @param {{needEnd?:boolean}} [opts] needEnd=true 时还要求 onEnd（要结算就必须有）
 * @returns {string|null}
 */
export function executorProblem(ex, opts = {}) {
  if (!ex || typeof ex !== 'object') return '执行器不是一个对象。';
  const missing = EXECUTOR_METHODS.filter((name) => typeof ex[name] !== 'function');
  if (missing.length) return `执行器缺少方法：${missing.join('、')}。`;
  if (opts.needEnd && typeof ex.onEnd !== 'function') return '执行器缺少 onEnd，无法把结算结果写回台账。';
  return null;
}

/** 把子 Agent 的结束信息规整成结算要的两段文本。 */
export function normalizeEnd(info = {}) {
  return { childId: String(info?.childId ?? info?.id ?? ''), lastAssistantMessage: info?.lastAssistantMessage, stopReason: info?.stopReason };
}

/**
 * DSH 子 Agent 执行器：把 ctx 的 subagents / agents 包成接口。
 * 结束事件由宿主喂进来（`ex.emitEnd(info)`），因为 DSH 的 end 事件从 ctx 发，不从 subagents 发。
 *
 * @param {object} spec
 * @param {object} spec.subagents   ctx.get('subagents')
 * @param {object} [spec.agents]    ctx.get('agents')，只用于 isLive 的「进程内还活着」判据
 * @param {object} spec.parent      派单的父 Agent（DSH 要求每个子会话有 parent）
 * @param {object} [spec.route]     角色 → provider/model 的路由
 * @param {AbortSignal} [spec.signal]
 * @returns {object} 执行器
 */
export function makeDshExecutor({ subagents, agents, parent, route, signal } = {}) {
  if (typeof subagents?.startActivation !== 'function') {
    throw new TypeError('makeDshExecutor: 缺少 subagents.startActivation。');
  }
  if (!parent?.id) throw new TypeError('makeDshExecutor: 缺少 parent.id。');

  const endHandlers = new Set();
  // DSH 的 listDescendants 是异步的，而 isLive 被 decideDispatch 同步调用 →
  // 先探一次缓存住，list() 再刷新。缓存为空时按「活着」处理（宁可不新建，也不重复开）。
  let durable = null;
  // 探测失败（服务缺失/报错）标记：此时 isLive 按「不活」处理，避免死会话永远走 reuse。
  let probeFailed = false;

  async function refreshDurable() {
    if (typeof subagents.listDescendants !== 'function') { probeFailed = false; return null; }
    try {
      const kids = await subagents.listDescendants(parent.id, signal);
      const set = new Set();
      for (const kid of Array.isArray(kids) ? kids : []) {
        if (kid?.mode !== 'continuable') continue;
        if (Number(kid?.depth) !== 1) continue;
        set.add(String(kid.id));
      }
      durable = set;
      probeFailed = false;
      return set;
    } catch {
      durable = null;
      probeFailed = true;
      return null;
    }
  }

  return {
    kind: 'dsh',
    async list(opts = {}) {
      if (!durable) await refreshDurable();
      return [...(durable ?? [])].map((id) => ({ id }));
    },
    isLive(childId) {
      const key = String(childId ?? '');
      if (!key) return false;
      if (typeof agents?.get === 'function' && agents.get(key) !== undefined) return true;
      // 探测失败 ≠ 活着：按「不活」处理，让调用方降级 create 而不是反复 send 一个死会话。
      if (durable === null) return !probeFailed;
      return durable.has(key);
    },
    async start({ childId, label, prompt, cwd, route: routeOverride, signal: sig, readOnly = false } = {}) {
      const { buildContinuableActivation, buildDispatchRequest, withDepthCap } = await import('./dispatch.js');
      const request = withDepthCap(buildDispatchRequest({
        label,
        prompt,
        parent,
        signal: sig ?? signal,
        route: routeOverride ?? route,
        cwd,
      }), subagents);
      const started = await subagents.startActivation(buildContinuableActivation({ childId, label, request }));
      const id = String(started?.childId ?? childId ?? '');
      // 常驻子会话一返回就钉只读：它已经进了 resident 表（`subagent/start` 在派单末尾发），
      // 但还没跑到第一次工具调用 —— 这是唯一既拿得到 Session、又抢在写操作之前的时机。
      // 钉不住不抛：CLI 执行器根本没有 Session，那是已知边界，由调用方把话说清楚。
      const sandboxPinned = readOnly ? pinReadOnly(agents, id) : false;
      return { childId: id, sandboxPinned };
    },
    async send({ childId, text, signal: sig } = {}) {
      if (typeof subagents.sendMessage !== 'function') {
        const err = new Error('执行器不支持 sendMessage（宿主没提供）。');
        err.code = 'NO_SEND_MESSAGE';
        throw err;
      }
      await subagents.sendMessage(parent, String(childId), [{ type: 'text', text: String(text ?? '') }], { signal: sig ?? signal });
    },
    onEnd(handler) {
      if (typeof handler !== 'function') return () => {};
      endHandlers.add(handler);
      return () => endHandlers.delete(handler);
    },
    /** 宿主把 subagent/end 原样喂进来。 */
    emitEnd(info) {
      const end = normalizeEnd(info);
      if (!end.childId) return;
      for (const handler of [...endHandlers]) {
        try { handler(end); } catch { /* 一个订阅者炸了不影响别人 */ }
      }
    },
    /** 中止一个子会话（可选能力；CLI 执行器是 kill 进程，这里转宿主 interrupt）。 */
    stop(childId) {
      if (typeof subagents.interrupt !== 'function') return;
      subagents.interrupt(String(childId), { kind: 'ancestor', agent: parent });
    },
  };
}

/**
 * 把一个子会话钉成只读。
 *
 * 为什么只能这么钉：`SubagentStartRequest` 里没有沙箱字段（子会话只继承父的**显式**覆盖，
 * `dsh-subagent/lib/types/child-agent.js` 的 `captureDelegatedPolicyOverrides`），
 * 所以「审校子会话强制 read-only」在派单请求里写不进去。宿主真正认的杠杆是
 * Session 上的 `sandbox/mode` 事件（`dsh-sandbox-policy` 的 `setSandboxMode` 就是
 * `session.append('sandbox/mode', { mode })`），沙箱投影逐次折叠它，
 * 之后的 bash/pwsh/文件工具每次调用都按 read-only 收权（Windows 走 windows-acl
 * 零授权 runner，是内核级拦截，不是提示词自律）。
 *
 * 数据只传 `{ mode }`：该事件的 schema 允许可选的 `source`，但唯一取值是 `"delegation"`，
 * 那是宿主自己写委托来源用的，插件冒充等于在日志里说谎。
 *
 * ponytail: 钉板发生在 `startActivation` 返回之后，与子会话自己的第一轮是同一条时间线上的
 * 竞速。这个窗口确实存在，但子会话要写东西得先跑完一整轮模型往返（秒级），而 `append` 就在
 * `startActivation` 返回后几微秒内发生 —— 实际撞不上，所以不留兜底闸（原先那道「指纹变了就
 * 判结论过期」的闸已随本改动删掉）。真见到这个窗口被撞上，再加「结算前读一次沙箱投影、确认
 * 是 read-only 才收 PASS」的检查。
 *
 * @param {object} agents ctx.get('agents')（缺席时无从钉，返回 false）
 * @param {string} childId 刚起的子会话 id
 * @returns {boolean} 是否真的追加成功
 */
export function pinReadOnly(agents, childId) {
  const id = String(childId ?? '');
  if (!id) return false;
  const session = agents?.get?.(id)?.session;
  if (!session || typeof session.append !== 'function') return false;
  // append 会做事件 schema 校验，会话已关也可能抛 —— 这里绝不能把派单带崩，
  // 钉不上就返回 false，由调用方如实交代（没有别的兜底，所以措辞必须诚实）。
  try {
    session.append('sandbox/mode', { mode: 'read-only' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 本机 CLI 执行器：每条 issue 起一个进程，stdout 当报告、退出码当成败。
 * 这是「外部 Agent 也能挂进来」的实证 —— claude / codex / 任何读 stdin 写 stdout 的脚本都行。
 *
 * @param {object} spec
 * @param {string} spec.command       可执行文件（如 'node'、'claude'）
 * @param {string[]|Function} spec.args 固定参数数组，或 (ctx) => string[]
 * @param {Function} [spec.cwdOf]      (ctx) => cwd，默认 ctx.cwd
 * @param {number} [spec.timeoutMs]    默认 30 分钟
 * @param {Function} [spec.spawnFn]    注入用（测试里换成假 spawn）
 * @returns {object} 执行器
 */
export function makeCliExecutor({ command, args = [], cwdOf = null, timeoutMs = 30 * 60 * 1000, spawnFn = null } = {}) {
  if (!command) throw new TypeError('makeCliExecutor: 缺少 command。');

  const runs = new Map();     // childId -> { child, timer }
  const endHandlers = new Set();

  async function resolveSpawn() {
    if (typeof spawnFn === 'function') return spawnFn;
    const { spawn } = await import('node:child_process');
    return spawn;
  }

  function emit(end) {
    for (const handler of [...endHandlers]) {
      try { handler(end); } catch { /* 同上 */ }
    }
  }

  return {
    kind: 'cli',
    async list() {
      return [...runs.keys()].map((id) => ({ id }));
    },
    isLive(childId) {
      return runs.has(String(childId ?? ''));
    },
    async start({ childId, label, prompt, cwd, signal } = {}) {
      const id = String(childId ?? `cli-${Date.now().toString(36)}`);
      const spawn = await resolveSpawn();
      const argv = typeof args === 'function' ? (args({ childId: id, label, prompt, cwd }) ?? []) : args;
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
      const finish = (stopReason) => {
        clearTimeout(timer);
        runs.delete(id);
        emit({
          childId: id,
          stopReason,
          lastAssistantMessage: [{ type: 'text', text: (out || err).trim() }],
        });
      };
      child.on('error', () => finish('error'));
      child.on('close', (code) => finish(code === 0 ? 'completed' : 'error'));
      if (signal?.aborted) { try { child.kill(); } catch { /* 忽略 */ } }
      runs.set(id, { child, timer });
      // 任务正文走 stdin：不经过命令行，免掉引号与长度上限两个坑。
      try { child.stdin?.end(String(prompt ?? '')); } catch { /* 子进程可能已退出 */ }
      return { childId: id };
    },
    async send({ childId, text } = {}) {
      const run = runs.get(String(childId ?? ''));
      if (!run) {
        const err = new Error(`CLI 执行器里没有在跑的子会话 ${childId}。`);
        err.code = 'NO_SEND_MESSAGE';
        throw err;
      }
      try { run.child.stdin?.write(`${String(text ?? '')}\n`); } catch { /* 已关闭 */ }
    },
    onEnd(handler) {
      if (typeof handler !== 'function') return () => {};
      endHandlers.add(handler);
      return () => endHandlers.delete(handler);
    },
    stop(childId) {
      const run = runs.get(String(childId ?? ''));
      if (!run) return false;
      try { run.child.kill(); } catch { /* 忽略 */ }
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// 自检：一个假执行器跑通 dispatchIssue，一个真 CLI 执行器跑通 start → 结束事件
// ---------------------------------------------------------------------------

async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { dispatchIssue, settleIssue } = await import('./studio-dispatch.js');

  // ① 接口校验
  assert(executorProblem(null) !== null, 'null 不是执行器');
  assert(executorProblem({ start() {}, send() {}, list() {}, isLive() {} }) === null, '四方法齐就够');
  assert(executorProblem({ start() {} }, { needEnd: true }) !== null, '缺 onEnd 要报');

  // ② 假执行器：dispatchIssue 全程不碰 DSH（目录须是真 git 仓库 → worktree 副本）
  const dir = await mkdtemp(join(tmpdir(), 'cs-exec-'));
  try {
    await writeFile(join(dir, 'a.txt'), 'A\n');
    const gitRun = async (cmd, opts = {}) => {
      const { exec } = await import('node:child_process');
      return await new Promise((resolve) => {
        exec(cmd, { cwd: opts.cwd ?? dir }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
      });
    };
    await gitRun('git init -q', { timeoutMs: 30000 });
    await gitRun('git -c user.name=t -c user.email=t@t commit --allow-empty -q -m init', { timeoutMs: 30000 });
    const calls = { start: [], send: [] };
    const fake = {
      kind: 'fake',
      async list() { return []; },
      isLive() { return false; },
      async start({ childId, prompt, cwd }) { calls.start.push({ childId, prompt, cwd }); return { childId }; },
      async send({ childId, text }) { calls.send.push({ childId, text }); },
      onEnd() { return () => {}; },
    };
    const runCommand = async (cmd, opts = {}) => {
      const { exec } = await import('node:child_process');
      return await new Promise((resolve) => {
        exec(cmd, { cwd: opts.cwd ?? dir }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
      });
    };
    const first = await dispatchIssue({
      dir, issue: { id: '1', folders: ['src'] }, role: 'implementer', prompt: '干活',
      parent: { id: 'p1' }, executor: fake, runCommand,
    });
    assert(first.ok && first.mode === 'create', 'create via fake executor: ' + JSON.stringify(first));
    assert(calls.start.length === 1, 'fake executor got exactly one start');
    assert(calls.start[0].prompt.includes('干活'), 'prompt reached the executor');

    const settled = await settleIssue(dir, '1', { ok: true, report: '写完了' });
    assert(settled.status === 'REVIEW', 'settle goes to REVIEW');

    // ③ 真 CLI 执行器：node 读 stdin 回一行，走完 start → onEnd
    const cli = makeCliExecutor({ command: process.execPath, args: ['-e', 'process.stdin.on("data", d => process.stdout.write("got:" + String(d).trim()))'] });
    const ended = new Promise((resolve) => { cli.onEnd(resolve); });
    const started = await cli.start({ childId: 'cli-1', prompt: 'hello', cwd: dir });
    assert(started.childId === 'cli-1', 'cli keeps given childId');
    assert(cli.isLive('cli-1') === true, 'cli run is live while running');
    const end = await ended;
    assert(end.childId === 'cli-1', 'cli end carries childId: ' + JSON.stringify(end));
    assert(end.stopReason === 'completed', 'cli exit 0 → completed');
    assert(String(end.lastAssistantMessage?.[0]?.text ?? '').includes('got:hello'), 'cli stdout became the report');
    assert(cli.isLive('cli-1') === false, 'cli run gone after exit');

    // ④ 只读钉板：reviewer 子会话一建好就追加 sandbox/mode=read-only
    const appended = [];
    const fakeAgents = { get: (id) => (id === 'rev-1' ? { id, session: { append: (type, data) => appended.push({ type, data }) } } : undefined) };
    assert(pinReadOnly(fakeAgents, 'rev-1') === true, '钉得住带 Session 的子会话');
    assert(appended.length === 1 && appended[0].type === 'sandbox/mode', '写的是 sandbox/mode 事件');
    assert(appended[0].data.mode === 'read-only', 'mode=read-only');
    assert(Object.keys(appended[0].data).length === 1, '只传 { mode }：source 是宿主自己的字段');
    assert(pinReadOnly(fakeAgents, 'nope') === false, '查不到会话就返回 false');
    assert(pinReadOnly(fakeAgents, '') === false, '空 id 返回 false');
    assert(pinReadOnly(null, 'rev-1') === false, '没有 agents 服务返回 false');
    // append 抛（会话已关 / schema 拒收）不能把派单带崩
    const angry = { get: () => ({ session: { append: () => { throw new Error('session closed'); } } }) };
    assert(pinReadOnly(angry, 'rev-1') === false, 'append 抛异常时返回 false 而不是冒泡');

    // 整条链：makeDshExecutor({readOnly:true}) → 子会话建好即钉板；readOnly:false 不碰
    const subs = {
      resolveMaxDepth: () => undefined,
      startActivation: async (spec) => ({ childId: spec.childId }),
      sendMessage: async () => 'm-1',
      getProvider: () => ({ prepareContinuable: () => ({}) }),
    };
    const pinned = makeDshExecutor({ subagents: subs, agents: fakeAgents, parent: { id: 'p1' } });
    const ro = await pinned.start({ childId: 'rev-1', label: 'issue:1', prompt: '审', cwd: dir, readOnly: true });
    assert(ro.sandboxPinned === true, 'readOnly:true → sandboxPinned:true');
    assert(appended.length === 2 && appended[1].data.mode === 'read-only', '执行器真的追加了只读事件');
    const rw = await pinned.start({ childId: 'rev-1', label: 'issue:1', prompt: '写', cwd: dir });
    assert(rw.sandboxPinned === false && appended.length === 2, '默认不钉只读');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log('executor: demo OK');
}

if (process.argv[1]?.endsWith('executor.js')) demo().catch((error) => { console.error(error); process.exitCode = 1; });
