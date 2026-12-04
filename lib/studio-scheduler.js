// 调度适配器：把「有活要干」翻译成两种执行世界各自的语言。
//
// 天花板（写在这里是为了别处不再重复踩）：
// - 无人值守的自主派单只在 agent 模式成立——DSS 子会话可以直接被 spawn 出来。
// - Bot 模式（@botharness assignment）必须有人类消息叫醒 orchestrator，
//   orchestrator 的 run 才能用 create_assignment 建出 assignment（core 对
//   非 orchestrator run 直接抛错）。本适配器不伪造唤醒，只负责 assignment
//   已经出现之后把它绑到 issue 上（建副本、set childId、mark）。
//
// 契约：createScheduler({ kind, ctx, dispatch }) -> {
//   kind, available(), capabilities: {spawn, discover, bind, stop},
//   spawn?, discover?, bind?, stop?
// }

const DEFAULT_CAPS = {
	agent: { spawn: true, discover: false, bind: false, stop: true },
	bot: { spawn: false, discover: true, bind: true, stop: true }
};

function createScheduler({ kind, ctx, dispatch }) {
	if (kind === "agent") {
		// spawn 直接委托注入的 dispatch —— 派单流水线（git 闸、副本、台账）
		// 只有一套，适配器不做第二份实现。
		return {
			kind,
			available: () => typeof dispatch === "function",
			capabilities: DEFAULT_CAPS.agent,
			spawn: (task) => dispatch(task)
		};
	}

	if (kind === "botharness") {
		const core = () => ctx?.get?.("botharness");
		return {
			kind,
			available: () => typeof core()?.listAssignments === "function",
			capabilities: DEFAULT_CAPS.bot,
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
				// 去重由调用方做：拿发现结果和台账里的 childId 对一遍，这里不重复记账。
				return rows
					.filter(
						(row) =>
							row?.archivedAt === undefined &&
							/^\[issue:\d+\]/.test(String(row?.title ?? "")) &&
							!/\._bound\./.test(String(row?.title ?? ""))
					)
					.map((row) => ({
						sessionId: row.sessionId,
						issueId: Number(String(row.title).match(/^\[issue:(\d+)\]/)[1]),
						title: row.title
					}));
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

	throw new Error(`Unknown scheduler kind: ${String(kind)}`);
}

export { createScheduler, DEFAULT_CAPS as SCHEDULER_CAPS };

if (process.argv[1] && process.argv[1].endsWith('studio-scheduler.js')) {
	const assert = (cond, msg) => { if (!cond) throw new Error(`studio-scheduler demo FAIL: ${msg}`); };
	const fakeCtx = (core) => ({ get: (name) => (name === 'botharness' ? core : undefined) });

	// agent 模式：spawn 委托注入的 dispatch
	let spawned;
	const agent = createScheduler({ kind: 'agent', ctx: fakeCtx(undefined), dispatch: (task) => (spawned = task) });
	assert(agent.kind === 'agent' && agent.available(), 'agent available');
	assert(agent.capabilities.spawn === true && !agent.capabilities.discover, 'agent caps');
	agent.spawn({ issue: '61' });
	assert(spawned?.issue === '61', 'agent spawn 委托 dispatch');

	// botharness 模式：服务不在 → available=false
	const none = createScheduler({ kind: 'botharness', ctx: fakeCtx(undefined), dispatch: {} });
	assert(none.available() === false, '无 botharness 服务 → 不可用');

	// botharness 模式：discover 只挑 [issue:N] 且未归档的 assignment；bind 缺 bindExisting 抛错
	const core = {
		listAssignments: (slug) => (slug === 'b1' ? [
			{ sessionId: 's1', title: '[issue:60] 一单', archivedAt: undefined },
			{ sessionId: 's2', title: '[issue:60] 归档', archivedAt: 'x' },
			{ sessionId: 's3', title: '闲聊' },
		] : []),
		runtime: {},
	};
	const bot = createScheduler({ kind: 'botharness', ctx: fakeCtx(core), dispatch: {} });
	assert(bot.kind === 'botharness' && bot.available(), 'bot available');
	assert(bot.capabilities.spawn === false && bot.capabilities.discover === true, 'bot caps');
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

	console.log('studio-scheduler: demo OK');
}
