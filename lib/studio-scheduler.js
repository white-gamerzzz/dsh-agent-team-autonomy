// 调度适配器：把「有活要干」翻译成两种执行世界各自的语言。
//
// 天花板（写在这里是为了别处不再重复踩）：
// - 无人值守的自主派单只在 agent 模式成立——DSH 子会话可以直接被 spawn 出来。
// - Bot 模式（@botharness assignment）必须有人类消息叫醒 orchestrator，
//   orchestrator 的 run 才能用 create_assignment 建出 assignment（core 对
//   非 orchestrator run 直接抛错）。本适配器不伪造唤醒，只负责 assignment
//   已经出现之后把它绑到 issue 上（建副本、set childId、mark）。
//
// 契约：createScheduler({ kind?, ctx, dispatch }) -> {
//   kind（getter，每次读都现求值）, available(), capabilities() -> {spawn, discover, bind, stop},
//   spawn, discover, bind, stop
// }
// kind 省略时按现场探测：ctx.get('botharness') 命中 listAssignments 才算 botharness，
// 否则 agent；探测抛错也退 agent。传入字符串则固定该档。

function agentAdapter({ ctx, dispatch }) {
	return {
		available: () => typeof dispatch === "function",
		capabilities() {
			return { spawn: typeof dispatch === "function", discover: false, bind: false, stop: false };
		},
		// spawn 直接委托注入的 dispatch —— 派单流水线（git 闸、副本、台账）
		// 只有一套，适配器不做第二份实现。
		spawn: (task) => dispatch(task),
		discover: () => [],
		bind() {
			throw new Error("agent scheduler cannot bind an existing session; it spawns its own");
		},
		stop: () => ({ ok: false, reason: "agent scheduler has no stop" })
	};
}

function botAdapter({ ctx, dispatch }) {
	const core = () => ctx?.get?.("botharness");
	return {
		available: () => typeof core()?.listAssignments === "function",
		capabilities() {
			return {
				spawn: false,
				discover: typeof core()?.listAssignments === "function",
				bind: typeof dispatch?.bindExisting === "function",
				stop: typeof core()?.runtime?.stopAssignment === "function"
			};
		},
		spawn: () => {
			// BH assignment 只能由 orchestrator 的 run 经 create_assignment 创建，
			// 外部 spawn 造不出来。要做无人值守派单，用 agent 模式。
			throw new Error(
				"botharness scheduler cannot spawn: assignments are only created by the orchestrator run via create_assignment; use the agent scheduler for unattended dispatch"
			);
		},
		discover(botSlug) {
			const rows = core()?.listAssignments?.(botSlug);
			if (!Array.isArray(rows)) return [];
			// 去重与幂等由调用方（bindExisting）负责，这里只做发现。
			return rows.flatMap((row) => {
				if (row?.archivedAt !== undefined) return [];
				// 只认标题开头的显式标记；正文里顺带提到 [issue:N] 的闲聊不算派单。
				const matched = String(row?.title ?? "").match(/^\[issue:(\d+)\]/);
				if (!matched) return [];
				return [{ sessionId: row.sessionId, issueId: Number(matched[1]), title: row.title }];
			});
		},
		bind(issue, sessionId) {
			// 绑定 = 复用 dispatch 既有的 set childId / mark 语义，不另造一套。
			if (typeof dispatch?.bindExisting !== "function")
				throw new Error("dispatch did not provide bindExisting; wire it in tools.js before using botharness bind");
			return dispatch.bindExisting(issue, sessionId);
		},
		stop(sessionId) {
			const runtime = core()?.runtime;
			// ponytail: core 未承诺 runtime.stopAssignment 的公开契约，存在才用，
			// 拿不到就如实返回失败，不编造停止成功。
			if (typeof runtime?.stopAssignment !== "function")
				return { ok: false, reason: "botharness core does not expose runtime.stopAssignment" };
			return runtime.stopAssignment(sessionId);
		}
	};
}

function createScheduler({ kind, ctx, dispatch }) {
	if (typeof kind === "string" && kind !== "agent" && kind !== "botharness")
		throw new Error(`Unknown scheduler kind: ${String(kind)}`);

	const resolveKind = () => {
		if (typeof kind === "function") {
			try {
				return kind() === "botharness" ? "botharness" : "agent";
			} catch {
				return "agent";
			}
		}
		if (kind === "agent" || kind === "botharness") return kind;
		try {
			return typeof ctx?.get?.("botharness")?.listAssignments === "function" ? "botharness" : "agent";
		} catch {
			return "agent";
		}
	};

	const agent = agentAdapter({ ctx, dispatch });
	const bot = botAdapter({ ctx, dispatch });
	const pick = () => (resolveKind() === "botharness" ? bot : agent);

	// 每次调用都重新选档：宿主服务可能在插件装载之后才 provide，不能一次锁死。
	return {
		get kind() {
			return resolveKind();
		},
		available: () => pick().available(),
		capabilities: () => pick().capabilities(),
		spawn: (...args) => pick().spawn(...args),
		discover: (...args) => pick().discover(...args),
		bind: (...args) => pick().bind(...args),
		stop: (...args) => pick().stop(...args)
	};
}

export { createScheduler };

if (process.argv[1] && process.argv[1].endsWith('studio-scheduler.js')) {
	const assert = (cond, msg) => { if (!cond) throw new Error(`studio-scheduler demo FAIL: ${msg}`); };
	const fakeCtx = (core) => ({ get: (name) => (name === 'botharness' ? core : undefined) });

	// agent 模式：spawn 委托注入的 dispatch
	let spawned;
	const agent = createScheduler({ kind: 'agent', ctx: fakeCtx(undefined), dispatch: (task) => (spawned = task) });
	assert(agent.kind === 'agent' && agent.available(), 'agent available');
	assert(agent.capabilities().spawn === true && !agent.capabilities().discover, 'agent caps');
	agent.spawn({ issue: '61' });
	assert(spawned?.issue === '61', 'agent spawn 委托 dispatch');

	// botharness 模式：服务不在 → available=false
	const none = createScheduler({ kind: 'botharness', ctx: fakeCtx(undefined), dispatch: {} });
	assert(none.available() === false, '无 botharness 服务 → 不可用');

	// botharness 模式：discover 只挑带 [issue:N] 且未归档的 assignment；bind 缺 bindExisting 抛错
	const core = {
		listAssignments: (slug) => (slug === 'b1' ? [
			{ sessionId: 's1', title: '[issue:60] 一单 ._bound.' },
			{ sessionId: 's2', title: '[issue:60] 归档', archivedAt: 'x' },
			{ sessionId: 's3', title: '闲聊' },
		] : []),
		runtime: {},
	};
	const bot = createScheduler({ kind: 'botharness', ctx: fakeCtx(core), dispatch: {} });
	assert(bot.kind === 'botharness' && bot.available(), 'bot available');
	assert(bot.capabilities().spawn === false && bot.capabilities().discover === true, 'bot caps');
	const found = bot.discover('b1');
	assert(found.length === 1 && found[0].issueId === 60 && found[0].sessionId === 's1', 'discover 筛 [issue:N]');
	assert(bot.discover('ghost').length === 0, '未知 bot → 空');
	let bindErr;
	try { bot.bind({ id: '60' }, 's1'); } catch (e) { bindErr = e; }
	assert(bindErr && /bindExisting/.test(bindErr.message), 'bind 缺 bindExisting → 明确抛错');
	assert(bot.stop('s1').ok === false, 'stop 无公开契约 → 如实失败');
	let spawnErr;
	try { bot.spawn(); } catch (e) { spawnErr = e; }
	assert(spawnErr && /create_assignment/.test(spawnErr.message), 'bot spawn → 指路 create_assignment');

	let unknownErr;
	try { createScheduler({ kind: 'nope' }); } catch (e) { unknownErr = e; }
	assert(unknownErr && /Unknown scheduler kind/.test(unknownErr.message), '未知 kind → 抛错');

	// kind 惰性：同一个 scheduler，ctx.get 开始返回 botharness 后自动换档
	let live;
	const lazy = createScheduler({ ctx: { get: () => live }, dispatch: {} });
	assert(lazy.kind === 'agent', 'lazy 初始 agent');
	live = { listAssignments: () => [] };
	assert(lazy.kind === 'botharness' && lazy.capabilities().discover === true, 'provide 后自动 bot');

	console.log('studio-scheduler: demo OK');
}
