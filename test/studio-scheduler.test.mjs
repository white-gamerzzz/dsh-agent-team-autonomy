import { test } from "node:test";
import assert from "node:assert/strict";
import { createScheduler } from "../lib/studio-scheduler.js";

const fakeCtx = (core) => ({ get: (name) => (name === "botharness" ? core : undefined) });

test("discover 只按 [issue:N] 提取，._bound. 标题不再被误杀", () => {
	const core = {
		listAssignments: () => [
			{ sessionId: "s1", title: "[issue:60] 一单 ._bound." },
			{ sessionId: "s2", title: "[issue:61] 归档", archivedAt: "2026-12-04T00:00:00Z" },
			{ sessionId: "s3", title: "闲聊里提到 [issue:62]" },
			{ sessionId: "s4", title: "[issue:] 缺号" },
		],
	};
	const bot = createScheduler({ kind: "botharness", ctx: fakeCtx(core), dispatch: {} });
	const found = bot.discover("b1");
	assert.deepEqual(found, [{ sessionId: "s1", issueId: 60, title: "[issue:60] 一单 ._bound." }]);
});

test("capabilities 按现场探：补上 bindExisting / runtime.stopAssignment 后同一 scheduler 变 true", () => {
	const core = { listAssignments: () => [], runtime: {} };
	const dispatch = {};
	const bot = createScheduler({ kind: "botharness", ctx: fakeCtx(core), dispatch });

	assert.equal(bot.capabilities().bind, false);
	assert.equal(bot.capabilities().stop, false);

	dispatch.bindExisting = () => ({ ok: true });
	core.runtime.stopAssignment = () => ({ ok: true });

	assert.equal(bot.capabilities().bind, true);
	assert.equal(bot.capabilities().stop, true);
});

test("kind 惰性：botharness 后到，无需重建 scheduler 即从 agent 切到 botharness", () => {
	let core;
	const scheduler = createScheduler({ ctx: { get: () => core }, dispatch: () => "spawned" });

	assert.equal(scheduler.kind, "agent");
	assert.deepEqual(scheduler.capabilities(), { spawn: true, discover: false, bind: false, stop: false });

	core = { listAssignments: () => [] };

	assert.equal(scheduler.kind, "botharness");
	assert.equal(scheduler.capabilities().discover, true);
	assert.equal(scheduler.available(), true);
});
