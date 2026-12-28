// Exercise mixed live batches, interruption boundaries and evidence with real branch replay and no providers.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { agentResult, LEAD } from "../core/contracts.ts";
import { impact, overlaps } from "../core/impact.ts";
import * as jobs from "../core/jobs.ts";
import { loadView, needsAttention, summarizeRun } from "../core/views.ts";
import { assignmentPrompt } from "../pi/context.ts";
import { notifications } from "../pi/notifications.ts";
import { buildTools } from "../pi/tools.ts";
import { board } from "../ui/client/board.ts";
import { inspector } from "../ui/client/details.ts";
import { snapshot } from "../ui/projection.ts";
import { fixture } from "./fixture.ts";

const scout = { profile: "scout", objective: "Compare" };
const live = { live: true };

async function controlledBatch(t: TestContext) {
	const { factory, host, replay } = await fixture(t, [], live);
	const { state } = factory;
	const messages: { details: { runs: string[]; questions: string[] }; content: string }[] = [];
	const notices = notifications(
		{ sendMessage: (msg: (typeof messages)[number]) => messages.push(msg) } as unknown as ExtensionAPI,
		state,
	);
	state.subscribe(notices.changed);
	t.after(() => notices.close());
	const gates = Array.from({ length: 3 }, () => Promise.withResolvers<string>());
	host.execute = async (f, run) => {
		const value = await gates[Number(run.assignment.objective)].promise;
		if (value === "question") {
			const answer = await f.ask(run.id, { question: "Which input?" });
			return agentResult("completed", answer);
		}
		return agentResult(value === "fail" ? "failed" : "completed", value);
	};
	const tool = buildTools(() => factory, LEAD, factory.profiles.lead).find((t) => t.name === "delegate")!;
	await tool.execute(
		"call",
		{ notify: "batch", assignments: gates.map((_g, i) => ({ ...scout, objective: String(i) })) } as never,
		undefined,
		undefined,
		{} as ExtensionToolContext,
	);
	const runs = state.children(LEAD).sort((a, b) => a.assignment.objective.localeCompare(b.assignment.objective));
	assert.equal(runs.length, 3);
	assert.equal(new Set(runs.map((r) => r.batch)).size, 1);
	assert.ok(runs.every((r) => r.notify === "batch"));
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const finish = async (index: number, value = "ok") => {
		gates[index].resolve(value);
		await setImmediate();
		const run = state.run(runs[index].id);
		assert.ok(value === "question" ? run.questions.length : run.result);
	};
	return { factory, messages, notices, runs, finish, replay };
}

test("a staggered batch delivers once, without holding a separate as-ready result", async (t) => {
	const { factory, messages, notices, runs, finish, replay } = await controlledBatch(t);
	await finish(0);
	t.mock.timers.tick(1000);
	await finish(1);
	t.mock.timers.tick(1000);
	assert.equal(messages.length, 0);
	factory.host.execute = async () => agentResult("completed", "urgent");
	const fast = await factory.delegate(LEAD, scout);
	await setImmediate();
	t.mock.timers.tick(76);
	assert.deepEqual(messages[0].details.runs, [fast]);
	await finish(2);
	t.mock.timers.tick(76);
	assert.deepEqual(
		messages[1].details.runs,
		runs.map((r) => r.id),
	);
	for (const message of messages) notices.delivered(message.details);
	t.mock.timers.tick(40_000);
	assert.equal(messages.length, 2);
	assert.ok(
		replay()
			.state.children(LEAD)
			.every((r) => r.delivered),
	);
});

test("the oldest unseen success bounds latency, even across a busy lead turn and manual collection", async (t) => {
	const { factory, messages, runs, finish, notices } = await controlledBatch(t);
	await finish(0);
	t.mock.timers.tick(12_000);
	notices.started();
	await finish(1);
	t.mock.timers.tick(14_000);
	notices.settled();
	t.mock.timers.tick(3999);
	assert.equal(messages.length, 0);
	t.mock.timers.tick(1);
	assert.deepEqual(messages[0].details.runs, [runs[0].id, runs[1].id]);
	notices.delivered(messages[0].details);
	await finish(2);
	await factory.collect(LEAD, { ids: [runs[2].id] });
	t.mock.timers.tick(60_000);
	assert.equal(messages.length, 1);
});

test("a question and a failed sibling break the hold, and steering cannot answer the question", async (t) => {
	const { factory, messages, runs, finish, notices } = await controlledBatch(t);
	await finish(0);
	t.mock.timers.tick(90);
	await finish(1, "question");
	t.mock.timers.tick(76);
	assert.deepEqual(messages[0].details.runs, [runs[0].id]);
	const q = messages[0].details.questions[0];
	assert.ok(q);
	notices.delivered(messages[0].details);
	await factory.message(LEAD, runs[1].id, "Also check the output");
	await finish(2, "fail");
	t.mock.timers.tick(76);
	assert.deepEqual(messages[1].details.runs, [runs[2].id]);
	assert.equal(messages[1].details.questions.length, 0);
	await factory.message(LEAD, runs[1].id, "Use A", [], q);
	await setImmediate();
	t.mock.timers.tick(76);
	assert.match(messages[2].content, /Use A/);
});

test("a mixed intake exposes pending overlaps, stale owners, checks and transitive dependencies without blocking unrelated work", async (t) => {
	const { factory, host, session, cwd } = await fixture(t, [], live);
	const { state, work } = factory;
	const job = await jobs.create(factory, { objective: "Interface" });
	const refactor = work.create({ jobId: job.id, request: "Refactor the UI", workstream: "Interface" });
	const bug = work.create({ jobId: job.id, request: "Fix crash", priority: "urgent" });
	const feature = work.create({ request: "Large export feature", after: [refactor.id] });
	const small = work.create({ request: "Toolbar option", after: [feature.id] });
	const plan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "Shared design",
		summary: "Use this contract",
		content: `Shared principle\n${"Other section\n".repeat(550)}button.test.ts must preserve focus.`,
	});
	const gate = Promise.withResolvers<void>();
	host.execute = async (_f, run) => {
		if (run.work === refactor.id) await gate.promise;
		if (run.assignment.workspace === "edit") writeFileSync(join(run.cwd, "button.test.ts"), "assert(true)\n");
		return agentResult("completed", "Done");
	};
	const edit = { profile: "worker", objective: "Update test", scope: ["button.test.ts"] };
	const owner = await factory.delegate(LEAD, { ...edit, inputs: [plan] }, { work: refactor.id });
	const kickoff = JSON.parse(assignmentPrompt(state, state.run(owner)));
	const preview = kickoff.inputs.find((v: { id: string }) => v.id === plan).content;
	assert.match(preview, /Shared principle/);
	assert.match(preview, /must preserve focus/);
	const patch = await factory.delegate(LEAD, edit, { work: bug.id });
	await factory.collect(LEAD, { ids: [patch] });
	const fresh = await factory.delegate(LEAD, scout, { work: feature.id });
	assert.equal(loadView(state, LEAD).queued, 1);
	const other = await factory.delegate(LEAD, scout, { work: bug.id });
	await factory.collect(LEAD, { ids: [other] });
	assert.equal(state.run(other).result?.status, "completed");
	assert.equal(state.run(fresh).phase, "queued");
	await work.amend(bug.id, { request: "Preserve the old shortcut" });
	const result = impact(state, [], refactor.id);
	assert.deepEqual(result.dependents, [feature.id, small.id]);
	assert.deepEqual(result.runs.find((r) => r.id === patch)?.stale, [bug.request]);
	assert.equal(result.runs.find((r) => r.id === patch)?.patch, state.patchRef(state.run(patch)));
	assert.deepEqual(overlaps(state).get(owner), [patch]);
	const view = snapshot(factory, session.getBranch(), "test", cwd, false, new Map());
	assert.match(board(view, "").value, /Possible overlap/);
	assert.match(inspector(view, patch).value, /Verification files changed/);
	assert.equal(state.run(patch).candidate?.checkChanges?.[0].added, 1);
	await assert.rejects(jobs.accept(factory, LEAD, patch), /stale/);
	await jobs.reject(factory, LEAD, patch, "Rework with amendment");
	assert.equal(overlaps(state).size, 0);
	gate.resolve();
	await factory.collect(LEAD, { ids: [owner] });
	await factory.cancel(LEAD, fresh);
	assert.equal(state.item(small.id).status, "open");
});

test("deleting a check flags the candidate for inspection and keeps exact patch evidence", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Verify" });
	writeFileSync(join(job.cwd, "check.sh"), "test -s a\ntest -s b\n");
	host.execute = async (_f, r) => {
		writeFileSync(join(r.cwd, "check.sh"), "test -s a\n");
		return agentResult("completed", "Checks modified");
	};
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "Update checks" });
	await factory.collect(LEAD);
	const summary = summarizeRun(factory.state, factory.state.run(id));
	assert.deepEqual(summary.checkChanges, [{ path: "check.sh", added: 0, removed: 1 }]);
	assert.ok(needsAttention(summary));
	assert.match(factory.state.readArtifact(summary.patchRef!), /-test -s b/);
});

test("a wide tree matches directory boundaries without treating a lead as a competing owner", async (t) => {
	const { factory, profiles, cwd } = await fixture(t, [], live);
	const { state } = factory;
	function add(id: string, path: string, parent = LEAD) {
		state.startRun({
			id,
			parent,
			cwd,
			profile: profiles.worker,
			assignment: { profile: "worker", objective: id, workspace: "edit", scope: [path], inputs: [] },
			started: Date.now(),
			tokens: 0,
			cost: 0,
			questions: [],
		});
	}
	add("domain", "src/modules");
	for (let i = 0; i < 200; i++) add(`edit-${i}`, `src/modules/${i}/feature.ts`, "domain");
	assert.equal(overlaps(state).size, 0);
	add("outside", "src/modules/12");
	const risk = overlaps(state);
	assert.deepEqual(new Set(risk.get("outside")), new Set(["domain", "edit-12"]));
	assert.equal(risk.size, 3);
	add("unscoped", ".");
	assert.equal(overlaps(state).get("unscoped")?.length, 202);
});

test("a blocked batch releases held success and cancellation never emits a duplicate", async (t) => {
	const { factory, host } = await fixture(t, [], live);
	const { state } = factory;
	const item = factory.work.create({ request: "Comparison" });
	const slow = Promise.withResolvers<void>();
	const messages: { details: { runs: string[] } }[] = [];
	const notices = notifications(
		{ sendMessage: (m: (typeof messages)[number]) => messages.push(m) } as unknown as ExtensionAPI,
		state,
	);
	state.subscribe(notices.changed);
	host.execute = async (_f, run, control) => {
		if (run.assignment.objective === "slow") {
			control.signal.addEventListener("abort", () => slow.resolve(), { once: true });
			await slow.promise;
		}
		return agentResult("completed", "Proof");
	};
	try {
		await factory.dispatch(LEAD, [scout, { ...scout, objective: "slow" }], [], undefined, {
			work: item.id,
			notify: "batch",
		});
		await setImmediate();
		const [fast, tail] = ["Compare", "slow"].map(
			(name) => state.children(LEAD).find((r) => r.assignment.objective === name)!,
		);
		assert.ok(fast.result);
		await factory.work.apply({ action: "defer", id: item.id });
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(messages[0]?.details.runs, [fast.id]);
		notices.delivered(messages[0].details);
		await factory.cancel(LEAD, tail.id);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(state.run(tail.id).result?.status, "cancelled");
		assert.deepEqual(
			messages.map((m) => m.details.runs),
			[[fast.id], [tail.id]],
		);
	} finally {
		slow.resolve();
		notices.close();
	}
});
