// Live scheduling, grouped decisions, reconciliation and recovery in isolated Git repositories.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { agentResult, currentInputs, LEAD, openQuestion } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { allowedJobActions } from "../core/permissions.ts";
import { continuation, inspect, pendingDecisions, workView } from "../core/views.ts";
import { jobTool } from "../pi/job-tool.ts";
import { notifications } from "../pi/notifications.ts";
import { buildTools } from "../pi/tools.ts";
import { fixture } from "./fixture.ts";

const scout = { profile: "scout", objective: "Review options" };
const worker = { profile: "worker", objective: "feature.txt", scope: ["feature.txt"] };
const live = { live: true };
const one = { live: true, maxConcurrentChildren: 1 };
const timeout = { timeout: 10000 };

test("new live asks require a real comparison and replay keeps the product rationale", async (t) => {
	const { factory, replay } = await fixture(t, [], live);
	const tool = buildTools(() => factory, LEAD, factory.profiles.lead).find((t) => t.name === "ask")!;
	const call = async (fields: object) =>
		tool.execute(
			"ask",
			{ question: "Import partial files?", ...fields } as never,
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
	const ref = jobs.publish(factory, LEAD, {
		kind: "report",
		title: "Import replay",
		summary: "Retry cost",
		content: "7 duplicates on retry.",
	});
	const details = {
		supportingEvidence: [ref],
		context: "One invalid email can block the entire upload.",
		choices: [
			{ label: "Accept valid rows", pros: "Most contacts are ready.", cons: "A retry needs deduplication." },
			{ label: "Reject all", pros: "Can retry the same file.", cons: "One typo blocks the rest." },
		],
		recommendation: "Accept valid rows",
		rationale: "Users can fix only the rejected rows.",
	};
	await assert.rejects(call({ options: ["yes", "no"] }), /choices/);
	await assert.rejects(call({ ...details, supportingEvidence: [ref.split("@")[0]] }), /exact artifact/);
	await assert.rejects(call({ ...details, recommendation: "yes" }), /recommended label/);
	await assert.rejects(call({ ...details, choices: [details.choices[0], details.choices[0]] }), /distinct choices/);
	assert.equal(factory.state.decisions.size, 0);
	await call(details);
	const [decision] = pendingDecisions(replay().state);
	assert.deepEqual(decision.choices, details.choices);
	assert.equal(decision.rationale, details.rationale);
	assert.deepEqual(decision.supportingEvidence, [ref]);
	assert.equal(decision.evidence, undefined);
	await factory.work.answer(decision.id, "Accept valid rows");
	const answered = replay().state.decision(decision.id);
	assert.notEqual(answered.evidence, ref);
	assert.deepEqual(answered.supportingEvidence, [ref]);
});

test("uncapped live batches run all independent slices while dependencies still wait", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], live);
	const first = await factory.work.apply({ action: "create", request: "Research" });
	const then = await factory.work.apply({ action: "create", request: "Synthesize", after: [first.id] });
	const gate = Promise.withResolvers<void>();
	const entered = new Set<string>();
	host.execute = async (_, run) => {
		entered.add(run.id);
		await gate.promise;
		return agentResult("completed", "Done");
	};
	const blocked = await factory.delegate(LEAD, scout, { work: then.id });
	const batch = await factory.dispatch(
		LEAD,
		Array.from({ length: 32 }, () => scout),
		[],
		undefined,
		{ work: first.id },
	);
	const ids = batch.flatMap((r) => ("id" in r ? [r.id] : []));
	try {
		await setImmediate();
		assert.equal(ids.length, 32);
		assert.deepEqual(entered, new Set(ids));
		assert.equal(factory.state.run(blocked).phase, "queued");
	} finally {
		gate.resolve();
	}
	await factory.collect(LEAD, { ids });
	const evidence = factory.state.publish({
		owner: LEAD,
		kind: "report",
		title: "Research",
		content: "Findings",
		summary: "Ready",
	});
	await factory.work.complete(first.id, evidence);
	await factory.collect(LEAD, { ids: [blocked] });
	assert.ok(entered.has(blocked));
});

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
	const low = await factory.work.apply({ action: "create", request: "Later", jobId: job.id });
	const high = await factory.work.apply({ action: "create", request: "Soon", jobId: job.id });
	await assert.rejects(factory.delegate(LEAD, worker), /Choose the work/);
	const queued = await factory.delegate(LEAD, worker, { work: low.id });
	await factory.delegate(LEAD, scout, { work: high.id });
	assert.equal(existsSync(factory.state.run(queued).cwd), false);
	assert.deepEqual(await factory.collect(LEAD, { poll: true }), []);
	await factory.work.apply({ action: "update", id: high.id, priority: "urgent" });
	blocker.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(order, ["hold", scout.objective, worker.objective]);
});

test("a dependent edit starts from the reconciled tree, with no worktree while blocked", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const job = await jobs.create(factory, { objective: "Combined" });
	const first = await factory.work.apply({ action: "create", request: "API", jobId: job.id });
	const next = await factory.work.apply({ action: "create", request: "Client", jobId: job.id, after: [first.id] });
	await assert.rejects(factory.work.apply({ action: "update", id: first.id, after: [next.id] }), /Circular/);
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
	await factory.work.apply({ action: "complete", id: first.id });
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
		const work = await factory.work.apply({ action: "create", request: "Design" });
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
		const decision = factory.work.raise({ question: "Keep public API?", recommendation: "Keep" }, [], [a, b]);
		assert.throws(() => factory.work.raise({ question: "Again?" }, [], [a]), /already forwarded/);
		const amended = await factory.work.apply({ action: "update", id: work.id, request: "Include an example" });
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
		await factory.work.answer(decision.id, "Keep");
		await factory.collect(LEAD);
		for (const id of [a, b]) assert.match(factory.state.run(id).result?.summary ?? "", /^Keep/);
		await assert.rejects(factory.work.answer(decision.id, "Remove"), /open decision/);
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
		assert.equal(factory.slots.limit, undefined);
		const job = await jobs.create(factory, { objective: "First" });
		const item = await factory.work.apply({ action: "create", jobId: job.id, request: "Feature" });
		const id = await factory.delegate(LEAD, worker, { work: item.id });
		await factory.collect(LEAD);
		await factory.work.apply({ action: "update", id: item.id, request: "New spec" });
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
		await factory.work.apply({ action: "update", id: item.id, request: "More" });
		release.resolve();
		assert.equal((await verifying).passed, false);
		await jobs.verify(factory, LEAD, "true");
		writeFileSync(join(job.cwd, "new"), "after");
		await assert.rejects(factory.work.apply({ action: "complete", id: item.id }), /verify/);
		await assert.rejects(jobs.finish(factory), /Reconcile/);
	},
);

test(
	"different jobs run concurrently, ordered mutations stay on their original branch and never replay",
	timeout,
	async (t) => {
		const { factory, replay } = await fixture(t, [], live);
		const a = await jobs.create(factory, { objective: "A" });
		const item = await factory.work.apply({ action: "create", request: "Feature", jobId: a.id });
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
		const first = await factory.work.apply({ action: "create", request: "First" });
		const second = await factory.work.apply({ action: "create", request: "Next" });
		await factory.work.apply({ action: "defer", id: second.id });
		host.execute = async (f, r) => agentResult("completed", await f.ask(r.id, { question: "Use A?" }));
		const id = await factory.delegate(LEAD, scout, { work: first.id });
		const waiting = await factory.delegate(LEAD, scout, { work: second.id });
		await factory.collect(LEAD);
		factory.work.raise({ question: "Use A?" }, [], [id]);
		await factory.cancelTarget(LEAD, first.id);
		assert.equal(pendingDecisions(factory.state).length, 0);
		assert.equal(factory.state.run(id).result?.status, "cancelled");
		assert.equal(factory.state.run(waiting).phase, "queued");
		await factory.work.apply({ action: "resume", id: second.id });
		await factory.collect(LEAD);
		assert.ok(openQuestion(factory.state.run(waiting)));
		const op = factory.operations.enqueue(job.id, "verify", async () => assert.fail("cancelled"));
		await factory.cancelTarget(LEAD, op.id);
		await factory.operations.idle();
		assert.equal(factory.state.operations.get(op.id)?.status, "cancelled");
	},
);

test("the lead can steer a waiting domain while its worker still runs", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], { live: true, maxConcurrentChildren: 2 });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const woken = Promise.withResolvers<void>();
	const item = await factory.work.apply({ action: "create", request: "Review" });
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
	await factory.work.apply({ action: "update", id: item.id, request: "Include accessibility" });
	await woken.promise;
	release.resolve();
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
});

test("only a failed action stops queued successors, and finish refuses superseded requirements", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const { state, operations } = factory;
	const job = await jobs.create(factory, { objective: "Changes" });
	const work = await factory.work.apply({ action: "create", jobId: job.id, request: "One" });
	const ran: string[] = [];
	const action = (name: string, fail = false) =>
		operations.enqueue(job.id, name, async () => {
			ran.push(name);
			if (fail) throw new Error("conflict");
		});
	const hold = Promise.withResolvers<void>();
	operations.enqueue(job.id, "hold", () => hold.promise);
	const skipped = action("skipped");
	action("accept");
	operations.cancel(skipped.id);
	await factory.work.apply({ action: "update", id: work.id, request: "Two" });
	hold.resolve();
	await operations.idle();
	assert.deepEqual(ran, ["accept"]);
	assert.equal(state.operation(skipped.id).status, "cancelled");
	action("conflict", true);
	const finish = action("finish");
	await operations.idle();
	assert.equal(state.operation(finish.id).status, "failed");
	assert.deepEqual(ran, ["accept", "conflict"]);
	assert.ok((await jobs.verify(factory, LEAD, "true", undefined, job.id)).passed);
	await factory.work.apply({ action: "update", id: work.id, request: "Three" });
	await assert.rejects(jobs.finish(factory, undefined, job.id), /Requirements changed/);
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
	const item = await factory.work.apply({ action: "create", request: "Decide compatibility" });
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
	const d = factory.work.raise({ question: "Keep the header?" }, [], [parent]);
	assert.ok(openQuestion(factory.state.children(parent)[0]));
	await factory.work.answer(d.id, "Keep it");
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
	const old = await factory.work.apply({ action: "create", request: "Old", priority: "low" });
	const urgent = await factory.work.apply({ action: "create", request: "Urgent", priority: "urgent" });
	const id = await factory.delegate(LEAD, { ...scout, objective: "Old" }, { work: old.id });
	await factory.delegate(LEAD, { ...scout, objective: "Urgent" }, { work: urgent.id });
	factory.state.updateRun(id, { queuedAt: Date.now() - 180000 });
	release.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(order, [scout.objective, "Old", "Urgent"]);
});

test("deferred work never blocks finish, is released afterwards and can join a later job", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const job = await jobs.create(factory, { objective: "Ship" });
	const idea = await factory.work.apply({ action: "create", jobId: job.id, request: "Later idea" });
	await factory.work.apply({ action: "defer", id: idea.id });
	await assert.rejects(factory.delegate(LEAD, worker, { jobId: job.id }), /deferred/);
	const other = await jobs.create(factory, { objective: "Other" });
	const bound = await factory.work.apply({ action: "create", jobId: other.id, request: "Bound" });
	await assert.rejects(factory.work.apply({ action: "update", id: bound.id, jobId: job.id }), /another job/);
	assert.ok((await jobs.verify(factory, LEAD, "true", undefined, job.id)).passed);
	await jobs.finish(factory, undefined, job.id);
	assert.equal(factory.state.item(idea.id).status, "deferred");
	assert.equal(factory.state.item(idea.id).job, undefined);
	await factory.work.apply({ action: "update", id: idea.id, jobId: other.id });
	assert.equal(factory.state.item(idea.id).job, other.id);
});

test("a cancelled prerequisite is reported, and unbound work completes with cited evidence", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const first = await factory.work.apply({ action: "create", request: "API" });
	const next = await factory.work.apply({ action: "create", request: "Client", after: [first.id] });
	const cancelled = await factory.work.apply({ action: "cancel", id: first.id });
	assert.deepEqual("dependents" in cancelled && cancelled.dependents, [next.id]);
	assert.deepEqual(workView(factory.state, next.id)[0].blocked, [`${first.id}:cancelled`]);
	await assert.rejects(factory.work.apply({ action: "create", request: "Docs", after: [first.id] }), /cancelled/);
	await factory.work.apply({ action: "update", id: next.id, after: [] });
	assert.deepEqual(workView(factory.state, next.id)[0].blocked, []);
	await assert.rejects(factory.work.apply({ action: "complete", id: next.id }), /artifact reference/);
	await assert.rejects(factory.work.apply({ action: "complete", id: next.id, evidence: "looks fine" }), /Unknown/);
	const done = await factory.work.apply({ action: "complete", id: next.id, evidence: next.request });
	assert.equal(done.status, "done");
});

test("steering never answers, and an answer must name the open question", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], live);
	host.execute = async (f, r) => agentResult("completed", await f.ask(r.id, { question: "Which?" }));
	const id = await factory.delegate(LEAD, scout);
	await factory.collect(LEAD);
	const question = openQuestion(factory.state.run(id));
	assert.ok(question?.id);
	assert.equal(await factory.message(LEAD, id, "Context only"), "steered");
	await factory.steer(LEAD, id, "More context");
	assert.equal(openQuestion(factory.state.run(id))?.id, question.id);
	assert.throws(() => factory.answer(LEAD, id, "q-other", "A"), /no longer pending/);
	factory.answer(LEAD, id, question.id, "A");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.summary, "A");
});

test("a live job shares its requirements with its work, and quick actions answer inline", timeout, async (t) => {
	const { factory } = await fixture(t, [], live);
	const notices: unknown[] = [];
	factory.state.subscribe((change) => {
		if (change.kind === "operation" && change.value.ended && !change.value.awaited) notices.push(change);
	});
	const verifications: { operation?: string }[] = [];
	factory.host.onVerification = (result) => verifications.push(result);
	const tool = jobTool(() => factory, LEAD, allowedJobActions(LEAD, factory.profiles.lead));
	const call = async (params: Record<string, unknown>) => {
		const output = await tool.execute("call", params as never, undefined, undefined, {
			hasUI: false,
		} as ExtensionToolContext);
		const [content] = output.content;
		return JSON.parse(content.type === "text" ? content.text : "");
	};
	const created = await call({ action: "create", objective: "Shared", requirements: "Exact spec" });
	const item = factory.state.item(created.work);
	assert.equal(item.request, created.requirements);
	const id = await factory.delegate(LEAD, worker, { work: item.id });
	await factory.collect(LEAD);
	const inputs = factory.state.run(id).assignment.inputs;
	assert.equal(inputs.filter((ref) => factory.state.readArtifact(ref).includes("Exact spec")).length, 1);
	const amended = await factory.work.apply({ action: "update", id: item.id, request: "Also docs" });
	const next = await factory.delegate(LEAD, { ...worker, objective: "docs", scope: ["docs"] }, { work: item.id });
	assert.deepEqual(factory.state.run(next).assignment.inputs, [amended.request]);
	await factory.collect(LEAD);
	const rejected = await call({ action: "reject", jobId: created.id, id, reason: "Superseded" });
	assert.equal(rejected.rejection, "Superseded");
	const queued = await call({ action: "verify", jobId: created.id, command: "true" });
	assert.equal(queued.status, "queued");
	await factory.operations.idle();
	assert.deepEqual(
		notices.map((n) => (n as { value: { action: string } }).value.action),
		["verify"],
	);
	assert.deepEqual(verifications, [{ job: created.id, command: "true", passed: true, operation: queued.id }]);
});

test("the default inventory stays proportional to outstanding work, and observers cannot fail a write", async (t) => {
	const { factory } = await fixture(t, [], live);
	const { state } = factory;
	const done = await factory.delegate(LEAD, scout);
	await factory.collect(LEAD);
	const failures: unknown[] = [];
	state.subscribe(() => {
		throw new Error("observer");
	});
	state.onObserverError = (error) => failures.push(error);
	const job = await jobs.create(factory, { objective: "Open" });
	assert.equal(failures.length > 0, true);
	assert.equal(state.job(job.id).objective, "Open");
	const view = inspect(state, LEAD) as {
		agents: { id: string }[];
		jobs: unknown[];
		omitted: { settledAgents: number };
	};
	assert.deepEqual(view.agents, []);
	assert.equal(view.omitted.settledAgents, 1);
	assert.equal(view.jobs.length, 1);
	const all = inspect(state, LEAD, undefined, false, "all") as { agents: { id: string }[] };
	assert.deepEqual(
		all.agents.map((a) => a.id),
		[done],
	);
});

test("mixed intake can regroup four tasks without changing request pins or verification", timeout, async (t) => {
	const { factory, replay } = await fixture(t, [], live);
	const ui = await jobs.create(factory, { objective: "UI" });
	await assert.rejects(factory.delegate(LEAD, worker), /tracked task/);
	const check = await factory.delegate(LEAD, scout);
	await factory.collect(LEAD, { ids: [check] });
	assert.equal(factory.state.run(check).work, undefined);
	const refactor = factory.work.create({ workstream: "Interface", request: "Refactor the UI", jobId: ui.id });
	const bug = await jobs.create(factory, { objective: "Crash" });
	const repair = factory.work.create({
		workstream: "Reliability",
		request: "Fix the crash",
		jobId: bug.id,
		priority: "urgent",
	});
	const feature = factory.work.create({
		workstream: "Exports",
		request: "Implement exports",
		schedulingNote: "Explore data limits in parallel.",
	});
	const option = factory.work.create({ request: "Toolbar option", jobId: ui.id, after: [refactor.id] });
	assert.equal(factory.state.work.size, 4);
	assert.ok((await jobs.verify(factory, LEAD, "true", undefined, ui.id)).passed);
	const queue = await factory.work.apply({
		action: "update",
		id: option.id,
		workstream: "Interface",
		priority: "low",
		after: [refactor.id, repair.id],
		schedulingNote: "Depends on the new toolbar and crash fix.",
	});
	assert.equal(queue.request, option.request);
	assert.ok(factory.currentCheck(ui.id));
	const updated = await factory.work.apply({
		action: "update",
		id: repair.id,
		workstream: "Interface",
		schedulingNote: "Fix before the toolbar changes.",
	});
	assert.equal(updated.job, bug.id);
	const restored = replay();
	const tasks = workView(restored.state);
	assert.equal(tasks.filter((item) => item.workstream === "Interface").length, 3);
	assert.equal(tasks.find((item) => item.id === option.id)?.priority, "low");
	assert.deepEqual(tasks.find((item) => item.id === option.id)?.blocked, [refactor.id, repair.id]);
	assert.equal(restored.state.item(feature.id).schedulingNote, "Explore data limits in parallel.");
	assert.ok(restored.currentCheck(ui.id));
	assert.equal(restored.state.item(repair.id).job, bug.id);
});

test("an obsolete plan stops only the queued edits, before checkout or execution", timeout, async (t) => {
	const { factory, host, replay } = await fixture(t, [], one);
	const { work, state } = factory;
	const job = await jobs.create(factory, { objective: "Shared contract" });
	const item = work.create({ request: "Update view", jobId: job.id });
	const other = work.create({ request: "Independent change", jobId: job.id });
	const draft = { kind: "plan", title: "Interface", summary: "Version", content: "Original" };
	const plan = jobs.publish(factory, LEAD, draft);
	const dependent = jobs.publish(factory, LEAD, { ...draft, title: "Consumer", inputs: [plan] });
	const hold = Promise.withResolvers<void>();
	const started: string[] = [];
	host.execute = async (_, run) => {
		started.push(run.id);
		if (run.assignment.objective === "hold") await hold.promise;
		return agentResult("completed", "Done");
	};
	const busy = await factory.delegate(LEAD, { ...scout, objective: "hold" }, { work: other.id });
	const old = await factory.delegate(LEAD, { ...worker, inputs: [plan] }, { work: item.id, notify: "batch" });
	const indirect = await factory.delegate(LEAD, { ...worker, inputs: [dependent] }, { work: item.id });
	const history = await factory.delegate(LEAD, { ...scout, inputs: [plan] }, { work: item.id });
	const current = await factory.delegate(LEAD, worker, { work: other.id });
	jobs.publish(factory, LEAD, { ...draft, content: "Updated", previous: plan });
	hold.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(started, [busy, history, current]);
	for (const id of [old, indirect]) {
		const run = state.run(id);
		assert.equal(run.result?.status, "cancelled");
		assert.match(run.result?.summary ?? "", /Skipped before execution/);
		assert.ok(run.result?.summary.includes(plan));
		assert.equal(run.base, undefined);
		assert.equal(existsSync(run.cwd), false);
		assert.equal(run.tokens, 0);
		assert.equal(run.cost, 0);
		assert.equal(replay().state.run(id).result?.summary, run.result?.summary);
	}
	assert.equal(state.item(item.id).status, "open");
	assert.equal(factory.runningCount, 0);
});

test("admission uses effective grants, amended requirements and a late decision answer", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const { work, state } = factory;
	const job = await jobs.create(factory, { objective: "Import" });
	const item = work.create({ request: "Validate CSV", jobId: job.id });
	const question = work.raise({ question: "Accept partial files?" }, [item.id]);
	const draft = { kind: "plan", title: "Parser", summary: "Strategy", content: "Original" };
	const plan = jobs.publish(factory, LEAD, draft);
	const id = await factory.delegate(LEAD, { ...worker, inputs: [plan] }, { work: item.id });
	assert.equal(state.run(id).phase, "queued");
	const revision = jobs.publish(factory, LEAD, { ...draft, previous: plan, content: "Revised" });
	await factory.steer(LEAD, id, "Use this plan", [revision]);
	const amendment = await work.amend(item.id, { request: "Add a warning" });
	let pins: string[] = [];
	host.execute = async (_, run) => {
		pins = currentInputs(run);
		return agentResult("completed", "Updated");
	};
	const answer = await work.answer(question.id, "Yes");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	for (const ref of [revision, amendment.request, answer.evidence]) assert.ok(pins.includes(ref));
	assert.ok(!pins.includes(plan));
});

test("an input revised during checkout skips the model and releases the unused workspace", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], live);
	const job = await jobs.create(factory, { objective: "Change during admission" });
	const item = factory.work.create({ request: "Edit", jobId: job.id });
	const draft = { kind: "plan", title: "Plan", summary: "Contract", content: "Original" };
	const plan = jobs.publish(factory, LEAD, draft);
	let called = false;
	host.execute = async () => {
		called = true;
		return agentResult("completed", "Unexpected");
	};
	const unsubscribe = factory.state.subscribe((change) => {
		if (change.kind !== "runUpdate" || !factory.state.run(change.id).base) return;
		unsubscribe();
		jobs.publish(factory, LEAD, { ...draft, previous: plan, content: "New contract" });
	});
	const id = await factory.delegate(LEAD, { ...worker, inputs: [plan] }, { work: item.id });
	await factory.collect(LEAD);
	const run = factory.state.run(id);
	assert.equal(run.result?.status, "cancelled");
	assert.ok(run.base);
	assert.equal(called, false);
	assert.equal(existsSync(run.cwd), false);
});

test("a writing worker keeps its session when a pinned plan changes while it waits", timeout, async (t) => {
	const { factory, host } = await fixture(t, [], one);
	const job = await jobs.create(factory, { objective: "Preserve live edits" });
	const item = factory.work.create({ request: "Edit", jobId: job.id });
	const draft = { kind: "plan", title: "Plan", summary: "Contract", content: "Original" };
	const plan = jobs.publish(factory, LEAD, draft);
	host.execute = async (f, run) => {
		writeFileSync(join(run.cwd, worker.objective), "Keep this edit");
		await f.ask(run.id, { question: "Continue?" });
		return agentResult("completed", "Ready for reconciliation");
	};
	const id = await factory.delegate(LEAD, { ...worker, inputs: [plan] }, { work: item.id });
	const [waiting] = await factory.collect(LEAD);
	jobs.publish(factory, LEAD, { ...draft, previous: plan, content: "New contract" });
	factory.answer(LEAD, id, waiting.question!.id!, "Continue");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed");
	await assert.rejects(jobs.accept(factory, LEAD, id), /stale/);
	assert.equal(readFileSync(join(factory.state.run(id).cwd, worker.objective), "utf8"), "Keep this edit");
});

test("restoring a busy branch surfaces late exceptions and points to the full inventory", timeout, async (t) => {
	const { factory, host, replay } = await fixture(t, [], live);
	const { work } = factory;
	const job = await jobs.create(factory, { objective: "Many streams" });
	for (let i = 0; i < 50; i++) work.create({ request: `Routine item ${i}`, workstream: `Stream ${i}` });
	const urgent = work.create({ request: "Repair crash", priority: "urgent" });
	const decision = work.create({ request: "Choose a policy" });
	work.raise({ question: "Include archived records?" }, [decision.id]);
	const pending = work.create({ request: "Check the toolbar", jobId: job.id });
	const patch = await factory.delegate(LEAD, worker, { work: pending.id });
	await factory.collect(LEAD);
	const changed = work.create({ request: "Account settings", jobId: job.id });
	await factory.delegate(LEAD, worker, { work: changed.id });
	await factory.collect(LEAD);
	await work.amend(changed.id, { request: "Support teams" });
	const failed = work.create({ request: "Investigate" });
	host.execute = async () => agentResult("failed", "Needs a different approach");
	const failure = await factory.delegate(LEAD, scout, { work: failed.id });
	await factory.collect(LEAD);
	const state = replay().state;
	const summary = JSON.parse(continuation(state));
	assert.equal(summary.unfinished, 55);
	assert.equal(summary.work.length, 20);
	assert.equal(summary.work[0].id, decision.id);
	for (const w of [urgent, pending, changed, failed])
		assert.ok(summary.work.slice(0, 5).some((v: { id: string }) => v.id === w.id));
	assert.ok(JSON.stringify(summary.agents).includes(patch));
	assert.ok(JSON.stringify(summary.agents).includes(failure));
	assert.match(JSON.stringify(summary.agents), /inputs changed/);
	assert.match(summary.more, /work.*attention.*patches/);
	assert.equal(workView(state).length, 55);
});
