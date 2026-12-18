// Exercise Pi history independently of the model loop, including interrupted and failed writes.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { SessionState } from "../core/state.ts";
import { factoryChange } from "../pi/journal.ts";
import { fixture } from "./fixture.ts";

test("a report write failure is collectable and keeps the candidate worktree for inspection", async (t) => {
	const { factory, replay } = await fixture(t);
	await jobs.create(factory, { objective: "Keep evidence" });
	const publish = factory.state.publish.bind(factory.state);
	t.mock.method(factory.state, "publish", (draft: Parameters<typeof publish>[0]) => {
		if (draft.kind === "report") throw new Error("Report storage unavailable");
		return publish(draft);
	});

	const id = await factory.delegate(LEAD, { profile: "worker", objective: "kept.txt" });
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "failed");
	assert.match(result.summary, /Report storage unavailable/);
	const restored = replay().state.run(id);
	assert.equal(restored.result?.status, "failed");
	assert.equal(restored.candidate, undefined);
	assert.ok(restored.result.artifacts.length);
	assert.ok(existsSync(join(restored.cwd, "kept.txt")));
	await assert.rejects(async () => jobs.accept(factory, LEAD, id), /completed/);
});

test("an unrecorded completion surfaces as interrupted even when collected later", async (t) => {
	const { factory, replay } = await fixture(t);
	t.mock.method(
		factory.state,
		"updateRun",
		() => {
			throw new Error("Session log unavailable");
		},
		{ times: 1 },
	);
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Inspect" });
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(factory.runningCount, 0);
	assert.equal(replay().state.run(id).result?.status, "interrupted");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "interrupted");
	assert.match(result.summary, /Session log unavailable/);
});

test("run updates preserve independent usage, trace and delivery records across replay", async (t) => {
	const { factory, host, replay } = await fixture(t);
	host.execute = async (runtime, initial) => {
		runtime.state.addUsage(initial.id, 120, 0.25);
		runtime.state.updateRun(initial.id, { trace: "trace.jsonl" });
		runtime.state.addUsage(initial.id, 30, 0.5);
		assert.equal(initial.tokens, 0);
		assert.equal(initial.trace, undefined);
		return agentResult("completed", "Reported");
	};
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Inspect" });
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	const restored = replay().state.run(id);
	assert.equal(restored.tokens, 150);
	assert.equal(restored.cost, 0.75);
	assert.equal(restored.trace, "trace.jsonl");
	assert.equal(restored.delivered, true);
});

test("replay counts recorded inferences once when a run stops before its final record", async (t) => {
	const { factory, host, replay, recordUsage } = await fixture(t);
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	host.execute = async (runtime, run) => {
		const usage = fauxAssistantMessage("Partial response").usage;
		const record = { ...usage, totalTokens: 40, cost: { ...usage.cost, total: 0.125 } };
		for (let step = 0; step < 2; step++) {
			runtime.state.addUsage(run.id, record.totalTokens, record.cost.total);
			recordUsage({ kind: "subagent", note: run.id, provider: "faux", model: "faux-1", usage: record });
			if (!step) runtime.state.updateRun(run.id, { trace: "partial.jsonl" });
		}
		ready.resolve();
		await release.promise;
		return agentResult("completed", "Done");
	};
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Inspect" });
	await ready.promise;
	try {
		const interrupted = replay().state.run(id);
		assert.equal(interrupted.result?.status, "interrupted");
		assert.equal(interrupted.tokens, 80);
		assert.equal(interrupted.cost, 0.25);
		assert.equal(interrupted.trace, "partial.jsonl");
	} finally {
		release.resolve();
	}
	await factory.collect(LEAD);
	const finished = replay().state.run(id);
	assert.equal(finished.result?.status, "completed");
	assert.equal(finished.tokens, 80);
	assert.equal(finished.cost, 0.25);
});

test("run updates journal only changed fields and usage, and full v1 run records still replay", async (t) => {
	const { factory, replay, session, dir } = await fixture(t, [], { live: true, maxConcurrentChildren: 1 });
	const { state } = factory;
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Small" });
	await factory.collect(LEAD);
	state.addUsage(id, 120, 0.5);
	state.updateRun(id, { rejection: "Not needed" });
	const updates = session.getBranch().flatMap((entry) => {
		const change = factoryChange(entry);
		return change?.kind === "runUpdate" && change.id === id ? [change] : [];
	});
	assert.ok(updates.length > 2);
	for (const update of updates) assert.ok(!("assignment" in update.set) && !("profile" in update.set));
	assert.ok(updates.some((update) => update.unset?.includes("phase")));
	assert.deepEqual(updates.at(-1)?.set, { rejection: "Not needed", tokens: 120, cost: 0.5 });
	const live = JSON.stringify(state.run(id));
	assert.equal(JSON.stringify(replay().state.run(id)), live);
	const legacy = new SessionState(
		join(dir, "legacy"),
		[
			{ kind: "change", change: { kind: "run", value: { ...state.run(id), result: undefined, phase: "running" } } },
			{ kind: "change", change: { kind: "run", value: state.run(id) } },
		],
		() => {},
	);
	assert.equal(JSON.stringify(legacy.run(id)), live);
});
