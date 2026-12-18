// Live scheduling, grouped decisions, reconciliation and recovery in isolated Git repositories.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentResult, currentInputs, LEAD, openQuestion } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { continuation, inspect, pendingDecisions, workView } from "../core/views.ts";
import { answerDecision, cancelTarget, manageWork, raiseDecision } from "../core/work.ts";
import { notifications } from "../pi/notifications.ts";
import { fixture } from "./fixture.ts";

const scout = { profile: "scout", objective: "Review options" };
const worker = { profile: "worker", objective: "feature.txt", scope: ["feature.txt"] };
const live = { live: true };
const one = { live: true, maxConcurrentChildren: 1 };
const timeout = { timeout: 10000 };

test("live work shares a bounded pool and a priority change reorders unstarted work", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const blocker = Promise.withResolvers<void>();
	const order: string[] = [];
	host.execute = async (_factory, run) => {
		order.push(run.assignment.objective);
		if (run.assignment.objective === "hold") await blocker.promise;
		return agentResult("completed", "Done");
	};
	await factory.delegate(LEAD, { ...scout, objective: "hold" });
	const job = await jobs.create(factory, { objective: "Concurrent" });
	const low = await manageWork(factory, { action: "create", request: "Later", jobId: job.id });
	const high = await manageWork(factory, { action: "create", request: "Soon", jobId: job.id });
	await assert.rejects(factory.delegate(LEAD, worker), /Choose the work/);
	const queued = await factory.delegate(LEAD, worker, { work: low.id });
	await factory.delegate(LEAD, scout, { work: high.id });
	assert.equal(existsSync(factory.state.run(queued).cwd), false);
	assert.deepEqual(await factory.collect(LEAD, { poll: true }), []);
	await manageWork(factory, { action: "update", id: high.id, priority: "urgent" });
	blocker.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(order, ["hold", scout.objective, worker.objective]);
});

test("a dependent edit starts from the reconciled tree, with no worktree while blocked", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const job = await jobs.create(factory, { objective: "Combined" });
	const first = await manageWork(factory, { action: "create", request: "API", jobId: job.id });
	const next = await manageWork(factory, { action: "create", request: "Client", jobId: job.id, after: [first.id] });
	await assert.rejects(manageWork(factory, { action: "update", id: first.id, after: [next.id] }), /Circular/);
	const id = await factory.delegate(LEAD, worker, { work: next.id });
	assert.equal(existsSync(factory.state.run(id).cwd), false);
	assert.deepEqual(workView(factory.state, next.id)[0].blocked, [first.id]);
	const previous = await factory.delegate(LEAD, { profile: "worker", objective: "api" }, { work: first.id });
	await factory.collect(LEAD, { ids: [previous] });
	const accepted = await jobs.acceptAndVerify(factory, LEAD, [previous], "test -s api");
	assert.ok(accepted.verification?.passed);
	const execute = host.execute;
	host.execute = async (f, r, c) => {
		assert.ok(existsSync(join(r.cwd, "api")));
		return execute(f, r, c);
	};
	await manageWork(factory, { action: "complete", id: first.id });
	const [result] = await factory.collect(LEAD, { ids: [id] });
	assert.equal(result.status, "completed", result.summary);
	assert.ok(
		(await jobs.acceptAndVerify(factory, LEAD, [id], "test -s api && test -s feature.txt")).verification?.passed,
	);
	const finished = await jobs.finish(factory);
	assert.ok(finished.commit);
	assert.equal(factory.state.item(next.id).status, "done");
	assert.equal(workView(factory.state).length, 0);
});

test(
	"waiting questions free the last slot, steering preserves them and one answer reaches both owners",
	timeout,
	async (t) => {
		const { factory, host, replay } = await fixture(t, [], one);
		const work = await manageWork(factory, { action: "create", request: "Design" });
		const asked = Promise.withResolvers<void>();
		let count = 0;
		host.execute = async (f, r) => {
			if (!r.work) return agentResult("completed", "Independent");
			const answer = f.ask(r.id, { question: "Keep public API?" });
			if (++count === 2) asked.resolve();
			return agentResult("completed", await answer);
		};
		const a = await factory.delegate(LEAD, scout, { work: work.id });
		const b = await factory.delegate(LEAD, scout, { work: work.id });
		await asked.promise;
		const decision = raiseDecision(factory, { question: "Keep public API?", recommendation: "Keep" }, [], [a, b]);
		assert.throws(() => raiseDecision(factory, { question: "Again?" }, [], [a]), /already forwarded/);
		const amended = await manageWork(factory, { action: "update", id: work.id, request: "Include an example" });
		assert.ok(currentInputs(factory.state.run(a)).includes(amended.request));
		assert.ok(openQuestion(factory.state.run(a)));
		await assert.rejects(factory.message(LEAD, a, "yes", [], openQuestion(factory.state.run(a))?.id), /decision/);
		assert.equal(await factory.message(LEAD, b, "Review usage."), "steered");
		const other = await factory.delegate(LEAD, scout);
		while (!factory.state.run(other).result) await setImmediate();
		assert.equal(factory.state.run(other).result?.summary, "Independent");
		const restored = replay();
		assert.equal(pendingDecisions(restored.state).length, 1);
		assert.match(continuation(restored.state), /Keep public API/);
		assert.equal(restored.state.run(a).result?.status, "interrupted");
		assert.equal(restored.runningCount, 0);
		await answerDecision(factory, decision.id, "Keep");
		await factory.collect(LEAD);
		for (const id of [a, b]) assert.match(factory.state.run(id).result?.summary ?? "", /^Keep/);
		await assert.rejects(answerDecision(factory, decision.id, "Remove"), /open decision/);
		assert.equal(pendingDecisions(replay().state).length, 0);
		const ref = factory.state.decisions.get(decision.id)?.evidence;
		assert.ok(ref);
		assert.match(factory.state.readArtifact(ref), /Keep/);
		host.execute = async () => agentResult("completed", "OK");
		const next = await factory.delegate(LEAD, scout, { work: work.id });
		assert.ok(currentInputs(factory.state.run(next)).includes(ref));
		await factory.collect(LEAD);
	},
);

test(
	"a late requirement invalidates a finished candidate, and an in-flight check cannot certify a new request",
	timeout,
	async (t) => {
		const { factory, host } = await fixture(t, [], live);
		assert.equal(factory.slots.limit, 4);
		const job = await jobs.create(factory, { objective: "First" });
		const item = await manageWork(factory, { action: "create", jobId: job.id, request: "Feature" });
		const id = await factory.delegate(LEAD, worker, { work: item.id });
		await factory.collect(LEAD);
		await manageWork(factory, { action: "update", id: item.id, request: "New spec" });
		await assert.rejects(jobs.accept(factory, LEAD, id), /stale/);
		await jobs.reject(factory, LEAD, id, "obsolete");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const run = host.verify;
		host.verify = async (...args) => {
			started.resolve();
			await release.promise;
			return run(...args);
		};
		const verifying = jobs.verify(factory, LEAD, "true");
		await started.promise;
		await manageWork(factory, { action: "update", id: item.id, request: "More" });
		release.resolve();
		assert.equal((await verifying).passed, false);
		await jobs.verify(factory, LEAD, "true");
		writeFileSync(join(job.cwd, "new"), "after");
		await assert.rejects(manageWork(factory, { action: "complete", id: item.id }), /verify/);
		await assert.rejects(jobs.finish(factory), /Reconcile/);
	},
);

test(
	"different jobs run concurrently, ordered mutations stay on their original branch and never replay",
	timeout,
	async (t) => {
		const { factory, replay } = await fixture(t, [], live);
		const a = await jobs.create(factory, { objective: "A" });
		const item = await manageWork(factory, { action: "create", request: "Feature", jobId: a.id });
		const b = await jobs.create(factory, { objective: "B" });
		const id = await factory.delegate(LEAD, worker, { work: item.id });
		await factory.collect(LEAD);
		const impact = inspect(factory.state, LEAD, undefined, false, "impact", ["feature.txt"]);
		assert.match(JSON.stringify(impact), new RegExp(id));
		const locked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const op = factory.operations.enqueue(a.id, "accept", async () => {
			locked.resolve();
			await release.promise;
			return jobs.accept(factory, LEAD, id, a.id);
		});
		await locked.promise;
		const verify = factory.operations.enqueue(a.id, "verify", (signal) =>
			jobs.verify(factory, LEAD, "test -s feature.txt", signal, a.id),
		);
		factory.operations.enqueue(b.id, "verify", async (signal) => {
			await jobs.verify(factory, LEAD, "true", signal, b.id);
			done.resolve();
		});
		await done.promise;
		assert.equal(factory.state.operations.get(verify.id)?.status, "queued");
		assert.equal(replay().state.operations.get(op.id)?.status, "interrupted");
		assert.equal(factory.state.job(b.id).check?.passed, true);
		release.resolve();
		await factory.operations.idle();
		assert.equal(factory.state.job(a.id).check?.passed, true);
		assert.equal(factory.state.activeJobId, b.id);
		assert.equal(existsSync(join(b.cwd, "feature.txt")), false);
		assert.match(readFileSync(join(a.cwd, "feature.txt"), "utf8"), new RegExp(id));
		await jobs.finish(factory, "Combined", a.id);
		assert.equal(replay().state.item(item.id).status, "done");
	},
);

test(
	"targeted cancellation leaves unrelated work running and dismisses only abandoned questions",
	timeout,
	async (t) => {
		const { factory, host } = await fixture(t, [], live);
		const job = await jobs.create(factory, { objective: "task" });
		const first = await manageWork(factory, { action: "create", request: "First" });
		const second = await manageWork(factory, { action: "create", request: "Next" });
		await manageWork(factory, { action: "defer", id: second.id });
		host.execute = async (f, r) => agentResult("completed", await f.ask(r.id, { question: "Use A?" }));
		const id = await factory.delegate(LEAD, scout, { work: first.id });
		const waiting = await factory.delegate(LEAD, scout, { work: second.id });
		await factory.collect(LEAD);
		raiseDecision(factory, { question: "Use A?" }, [], [id]);
		await cancelTarget(factory, LEAD, first.id);
		assert.equal(pendingDecisions(factory.state).length, 0);
		assert.equal(factory.state.run(id).result?.status, "cancelled");
		assert.equal(factory.state.run(waiting).phase, "queued");
		await manageWork(factory, { action: "resume", id: second.id });
		await factory.collect(LEAD);
		assert.ok(openQuestion(factory.state.run(waiting)));
		const op = factory.operations.enqueue(job.id, "verify", async () => assert.fail("cancelled"));
		await cancelTarget(factory, LEAD, op.id);
		await factory.operations.idle();
		assert.equal(factory.state.operations.get(op.id)?.status, "cancelled");
	},
);

test("the lead can steer a waiting domain while its worker still runs", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], { live: true, maxConcurrentChildren: 2 });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const woken = Promise.withResolvers<void>();
	const item = await manageWork(factory, { action: "create", request: "Review" });
	host.execute = async (f, r, c) => {
		if (r.parent === LEAD) {
			await f.delegate(r.id, scout);
			const partial = await f.collect(r.id);
			assert.deepEqual(partial, []);
			assert.match(c.steering[0], /amended/);
			woken.resolve();
			await f.collect(r.id);
		} else {
			started.resolve();
			await release.promise;
		}
		return agentResult("completed", "Done");
	};
	const domain = await factory.delegate(
		LEAD,
		{ profile: "domainLead", workspace: "read", objective: "Assess" },
		{ work: item.id },
	);
	await started.promise;
	await setImmediate();
	assert.equal(factory.state.run(domain).phase, "waiting");
	await manageWork(factory, { action: "update", id: item.id, request: "Include accessibility" });
	await woken.promise;
	release.resolve();
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
});

test("a queued finish cannot overtake a failed action or use superseded requirements", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const job = await jobs.create(factory, { objective: "Changes" });
	const work = await manageWork(factory, { action: "create", jobId: job.id, request: "One" });
	let committed = false;
	const enqueue = () =>
		factory.operations.enqueue(job.id, "finish", async () => {
			committed = true;
		});
	factory.operations.enqueue(job.id, "accept", async () => {
		throw new Error("conflict");
	});
	const finish = enqueue();
	await factory.operations.idle();
	assert.equal(factory.state.operations.get(finish.id)?.status, "failed");
	const stale = enqueue();
	await manageWork(factory, { action: "update", id: work.id, request: "Two" });
	await factory.operations.idle();
	assert.match(factory.state.operations.get(stale.id)?.summary ?? "", /changed/);
	assert.equal(committed, false);
});

test("a busy lead receives one follow-up for a burst, with no repeats after collection", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const state = factory.state;
	const ids = [await factory.delegate(LEAD, scout), await factory.delegate(LEAD, scout)];
	while (ids.some((id) => !state.run(id).result)) await setImmediate();
	const messages: { details: unknown; content: string }[] = [];
	const notices = notifications(
		{
			sendMessage(message: (typeof messages)[number]) {
				messages.push(message);
			},
		} as unknown as ExtensionAPI,
		state,
	);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	notices.started();
	for (const id of ids) {
		notices.changed({ kind: "run", value: state.run(id) });
		t.mock.timers.tick(300);
	}
	assert.equal(messages.length, 0);
	notices.settled();
	t.mock.timers.tick(76);
	assert.equal(messages.length, 1);
	for (const id of ids) assert.ok(messages[0].content.includes(id));
	notices.delivered(messages[0].details);
	for (const id of ids) {
		assert.equal(state.run(id).delivered, true);
		notices.changed({ kind: "run", value: state.run(id) });
	}
	t.mock.timers.tick(76);
	assert.equal(messages.length, 1);
	notices.close();
});

test("an unresolved nested question moves up without an assumed answer, even at one slot", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const item = await manageWork(factory, { action: "create", request: "Decide compatibility" });
	host.execute = async (f, r) => {
		if (r.parent !== LEAD) {
			const answer = await f.ask(r.id, { question: "Keep the header?", recommendation: "Keep it" });
			return agentResult("completed", answer);
		}
		await f.delegate(r.id, scout);
		const [first] = await f.settle(r.id);
		assert.equal(first.status, "waiting");
		const [resolved] = await f.settle(r.id);
		return agentResult("completed", resolved.summary);
	};
	const parent = await factory.delegate(
		LEAD,
		{ profile: "domainLead", workspace: "read", objective: "Design" },
		{ work: item.id },
	);
	const [request] = await factory.collect(LEAD);
	assert.equal(request.question?.question, "Keep the header?");
	const d = raiseDecision(factory, { question: "Keep the header?" }, [], [parent]);
	assert.ok(openQuestion(factory.state.children(parent)[0]));
	await answerDecision(factory, d.id, "Keep it");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	assert.equal(result.summary, "Keep it");
});

test("a long-queued low priority item eventually outranks new urgent work", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const release = Promise.withResolvers<void>();
	const order: string[] = [];
	host.execute = async (_f, r) => {
		order.push(r.assignment.objective);
		if (!r.work) await release.promise;
		return agentResult("completed", "Done");
	};
	await factory.delegate(LEAD, scout);
	const old = await manageWork(factory, { action: "create", request: "Old", priority: "low" });
	const urgent = await manageWork(factory, { action: "create", request: "Urgent", priority: "urgent" });
	const id = await factory.delegate(LEAD, { ...scout, objective: "Old" }, { work: old.id });
	await factory.delegate(LEAD, { ...scout, objective: "Urgent" }, { work: urgent.id });
	factory.state.updateRun(id, { queuedAt: Date.now() - 180000 });
	release.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(order, [scout.objective, "Old", "Urgent"]);
});
