import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { continuation, digest } from "../core/views.ts";
import { reportFor } from "../pi/report.ts";
import { workspaceTools } from "../pi/workspace-tools.ts";
import { checkWrite } from "../workspace/scope.ts";
import { fixture } from "./fixture.ts";

test("a domain lead composes descendant patches against its own uncommitted tree", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Parent" });
	const executeWorker = host.execute;
	host.execute = async (runtime, run, control) => {
		if (run.assignment.profile !== "domainLead") return executeWorker(runtime, run, control);
		writeFileSync(join(run.cwd, "lead.txt"), "contract\n");
		const worker = await runtime.delegate(run.id, { profile: "worker", objective: "child.txt" });
		assert.equal(readFileSync(join(runtime.state.run(worker).cwd, "lead.txt"), "utf8"), "contract\n");
		await assert.rejects(
			async () => runtime.delegate(worker, { profile: "worker", objective: "grandchild" }),
			/capability/,
		);
		await runtime.collect(run.id);
		await assert.rejects(async () => jobs.accept(runtime, LEAD, worker), /different parent/);
		await assert.rejects(async () => jobs.reject(runtime, LEAD, worker, "Retry"), /different parent/);
		await assert.rejects(
			async () => await runtime.delegate(LEAD, { profile: "worker", objective: "other.txt", reassigns: worker }),
			/different parent/,
		);
		await jobs.accept(runtime, run.id, worker);
		return agentResult("completed", "Integrated");
	};
	const lead = await factory.delegate(LEAD, { profile: "domainLead", objective: "Implement domain" });
	await factory.collect(LEAD);
	assert.equal(factory.state.run(lead).result?.status, "completed", factory.state.run(lead).result?.summary);
	assert.deepEqual(factory.state.run(lead).candidate?.paths, ["child.txt", "lead.txt"]);
	await jobs.accept(factory, LEAD, lead);
	assert.ok(existsSync(join(job.cwd, "child.txt")));
});

test("path boundary, symlink escapes, nested scope escalation and shell side effects", async (t) => {
	const { factory, cwd } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Scope" });
	symlinkSync(cwd, join(job.cwd, "escape"));
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, "escape/example.txt")), /symlink/);
	assert.throws(() => checkWrite(job.cwd, join(cwd, "example.txt")), /outside/);
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, ".git")), /outside/);
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, "other"), ["src"]), /scope/);
	await assert.rejects(
		async () => factory.delegate(LEAD, { profile: "worker", objective: "x", scope: ["../src"] }),
		/relative/,
	);
	await assert.rejects(
		async () => factory.delegate(LEAD, { profile: "worker", objective: "x", scope: [] }),
		/Omit scope/,
	);
	const id = await factory.delegate(LEAD, { profile: "domainLead", objective: "other", scope: ["src"] });
	await assert.rejects(
		async () => factory.delegate(id, { profile: "worker", objective: "other", scope: ["other"] }),
		/scope/,
	);
	await factory.collect(LEAD);
	assert.equal(factory.state.run(id).result?.status, "failed");
	await assert.rejects(async () => jobs.accept(factory, LEAD, id), /completed/);
});

test("steering, recursive cancellation and restart never silently repeat an interrupted task", async (t) => {
	const { factory, host, replay } = await fixture(t);
	await jobs.create(factory, { objective: "Cancellation" });
	const ready = Promise.withResolvers<void>();
	let correction = "";
	host.execute = async (runtime, run, control) => {
		if (run.parent === LEAD) await runtime.delegate(run.id, { profile: "scout", objective: "Look" });
		else ready.resolve();
		control.steer = async (text) => {
			correction = text;
		};
		await new Promise<void>((resolve) => control.signal.addEventListener("abort", () => resolve(), { once: true }));
		return agentResult("completed", "Should cancel");
	};
	const lead = await factory.delegate(LEAD, { profile: "domainLead", objective: "Work" });
	await ready.promise;
	const child = factory.state.children(lead)[0];
	assert.equal(await factory.message(LEAD, child.id, "Change direction"), "steered");
	assert.equal(correction, "Change direction");
	const restored = replay();
	assert.equal(restored.state.run(lead).result?.status, "interrupted");
	assert.equal(restored.runningCount, 0);
	await factory.cancel(LEAD, lead);
	assert.equal(factory.state.run(lead).result?.status, "cancelled");
	assert.equal(factory.state.run(child.id).result?.status, "cancelled");
	assert.equal(factory.runningCount, 0);
});

test("large batches use a short summary with pointers and keep every report", async (t) => {
	const { factory, host } = await fixture(t);
	host.execute = async (_factory, run) => {
		const status = run.assignment.objective === "problem" ? "failed" : "completed";
		const result = agentResult(status, "x".repeat(750));
		if (run.assignment.profile === "reviewer") result.findings.push("Missing regression test");
		return result;
	};
	for (let i = 0; i < 30; i++) await factory.delegate(LEAD, { profile: "scout", objective: "look" });
	const review = await factory.delegate(LEAD, { profile: "reviewer", objective: "review" });
	const failed = await factory.delegate(LEAD, { profile: "scout", objective: "problem" });
	const all = await factory.collect(LEAD);
	const text = digest(all);
	assert.ok(text.length < 3000);
	assert.match(text, /"needsAttention":2/);
	assert.match(text, /Missing regression test/);
	assert.ok(text.includes(review));
	assert.ok(text.includes(failed));
	assert.equal(factory.state.runs.size, 32);
	for (const run of factory.state.runs.values()) {
		const key = run.result?.artifacts.at(-1);
		assert.ok(key);
		assert.match(factory.state.readArtifact(key), /x{750}/);
	}
});

test("aborting collection unblocks a domain lead waiting on a child", { timeout: 5000 }, async (t) => {
	const { factory, host } = await fixture(t);
	const ready = Promise.withResolvers<void>();
	host.execute = async (runtime, run, control) => {
		if (run.parent === LEAD) {
			await runtime.delegate(run.id, { profile: "scout", objective: "Wait" });
			await runtime.collect(run.id);
		} else {
			ready.resolve();
			await new Promise<void>((resolve) =>
				control.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
		return agentResult("completed", "Should cancel");
	};
	const domain = await factory.delegate(LEAD, {
		profile: "domainLead",
		workspace: "read",
		objective: "Wait for scout",
	});
	await ready.promise;
	const controller = new AbortController();
	const waiting = factory.collect(LEAD, { signal: controller.signal });
	controller.abort();
	await assert.rejects(waiting, { name: "AbortError" });
	assert.equal(factory.runningCount, 0);
	assert.equal(factory.state.run(domain).result?.status, "cancelled");
	assert.equal(factory.state.children(domain)[0].result?.status, "cancelled");
});

test("collecting results while an acceptance is in flight cannot overwrite it", async (t) => {
	const { factory } = await fixture(t);
	await jobs.create(factory, { objective: "Collect twice" });
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "file.txt" });
	await factory.collect(LEAD);
	const accepting = jobs.accept(factory, LEAD, id);
	const results = await factory.collect(LEAD, { ids: [id, id] });
	assert.equal(results.length, 1);
	const tree = await accepting;
	assert.equal(factory.state.run(id).integrated, tree);
	assert.equal(factory.state.run(id).delivered, true);
});

test("rejecting a candidate records a reason, retains evidence and lets a replacement start cleanly", async (t) => {
	const { factory, session, replay } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Retry a fix" });
	const original = await factory.delegate(LEAD, { profile: "worker", objective: "wrong.txt" });
	const retry = { profile: "worker", objective: "correct.txt", reassigns: original };
	await factory.collect(LEAD);
	const report = () => reportFor(replay().state, session.getBranch(), job.id);
	assert.equal((await report()).patches.unreviewed, 1);
	await assert.rejects(async () => jobs.reject(factory, LEAD, original, " "), /Specify why/);
	const decision = await jobs.reject(factory, LEAD, original, "Wrong filename");
	assert.deepEqual(await jobs.reject(factory, LEAD, original, "Repeated call"), decision);
	await assert.rejects(async () => jobs.accept(factory, LEAD, original), /rejected/);
	const restored = replay().state;
	assert.equal(restored.run(original).rejection, "Wrong filename");
	assert.ok(!continuation(restored).includes(original));
	assert.ok(existsSync(join(restored.run(original).cwd, "wrong.txt")));
	assert.ok(!existsSync(join(job.cwd, "wrong.txt")));

	const replacement = await factory.delegate(LEAD, retry);
	const [outcome] = await factory.collect(LEAD);
	assert.equal(outcome.reassigns, original);
	await jobs.accept(factory, LEAD, replacement);
	await assert.rejects(async () => jobs.reject(factory, LEAD, replacement, "Too late"), /accepted/);
	assert.deepEqual((await report()).patches, { accepted: 1, rejected: 1, pending: 0, unreviewed: 0 });
	assert.equal((await report()).reassignments, 1);
	assert.ok(existsSync(join(job.cwd, "correct.txt")));
	await jobs.create(factory, { objective: "Different job" });
	await assert.rejects(async () => factory.delegate(LEAD, retry), /same job/);
});

test("a failed worker returns its findings without offering a partial patch", async (t) => {
	const { factory, host } = await fixture(t);
	await jobs.create(factory, { objective: "Resolve ambiguity" });
	host.execute = async (_runtime, run) => {
		writeFileSync(join(run.cwd, "partial.txt"), "unfinished");
		return { ...agentResult("failed", "Cannot finish"), findings: ["Old name is exported"] };
	};
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "Update public types" });
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "failed");
	assert.deepEqual(result.findings, ["Old name is exported"]);
	assert.equal(factory.state.run(id).candidate, undefined);
	await assert.rejects(async () => jobs.accept(factory, LEAD, id), /candidate/);
});

test("a three-tier question is answered locally or forwarded upward one layer at a time", async (t) => {
	const { factory, host } = await fixture(t);
	await jobs.create(factory, { objective: "Escalate" });
	host.execute = async (runtime, run) => {
		if (run.assignment.profile === "worker") {
			const minor = await runtime.ask(run.id, { question: "Name the helper?", recommendation: "parse" });
			const major = await runtime.ask(run.id, { question: "Change the public API?", options: ["yes", "no"] });
			return { ...agentResult("completed", `${minor} ${major}`), decisions: [`Named ${minor}`] };
		}
		// The domain lead answers inside its contract and forwards what changes it.
		const worker = await runtime.delegate(run.id, { profile: "worker", workspace: "read", objective: "Implement" });
		let [waiting] = await runtime.collect(run.id);
		assert.equal(waiting.status, "waiting");
		assert.equal(waiting.question?.recommendation, "parse");
		assert.equal(await runtime.message(run.id, worker, "parse"), "answered");
		[waiting] = await runtime.collect(run.id);
		assert.equal(waiting.question?.question, "Change the public API?");
		const answer = await runtime.ask(run.id, { question: `Worker asks: ${waiting.question?.question}` });
		await runtime.message(run.id, worker, answer);
		const [done] = await runtime.collect(run.id);
		return agentResult("completed", done.summary);
	};
	const domain = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Own it" });
	const [waiting] = await factory.collect(LEAD);
	assert.equal(waiting.id, domain);
	assert.match(waiting.question?.question ?? "", /public API/);
	assert.equal(await factory.message(LEAD, domain, "no"), "answered");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.summary, "parse no");
	const worker = factory.state.children(domain)[0];
	assert.deepEqual(
		worker.questions.map((question) => question.answer),
		["parse", "no"],
	);
	assert.deepEqual(worker.result?.decisions, ["Named parse"]);
	assert.equal(factory.state.run(domain).questions[0].answer, "no");
});

test("waiting on one child returns early when another asks, and only the direct parent answers", async (t) => {
	const { factory, host } = await fixture(t);
	const release = Promise.withResolvers<void>();
	host.execute = async (runtime, run, control) => {
		if (run.assignment.objective === "slow") await release.promise;
		else if (run.assignment.objective === "asks") {
			const answer = await runtime.ask(run.id, { question: "Which?" });
			return agentResult("completed", answer);
		} else {
			const nested = await runtime.delegate(run.id, { profile: "scout", objective: "asks" });
			await runtime.collect(run.id, { ids: [nested], signal: control.signal });
			await new Promise((resolve) => control.signal.addEventListener("abort", resolve, { once: true }));
		}
		return agentResult("completed", "Done");
	};
	const slow = await factory.delegate(LEAD, { profile: "scout", objective: "slow" });
	const asks = await factory.delegate(LEAD, { profile: "scout", objective: "asks" });
	const [waiting] = await factory.collect(LEAD, { ids: [slow] });
	assert.equal(waiting.id, asks);
	assert.equal(factory.state.run(slow).delivered, undefined);
	assert.equal(await factory.message(LEAD, asks, "this one"), "answered");
	release.resolve();
	const results = await factory.collect(LEAD);
	assert.deepEqual(results.map((result) => result.summary).sort(), ["Done", "this one"]);

	const domain = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "nested" });
	while (!factory.state.children(domain).some((run) => run.questions.length))
		await new Promise((resolve) => setImmediate(resolve));
	const grandchild = factory.state.children(domain)[0].id;
	assert.equal(await factory.message(LEAD, grandchild, "Steer instead"), "steered");
	await factory.cancel(LEAD, domain);
	assert.equal(factory.state.run(grandchild).result?.status, "cancelled");
	assert.equal(factory.state.run(grandchild).questions[0].answer, undefined);
});

test("steering before a child session starts is buffered for it", async (t) => {
	const { factory, host } = await fixture(t);
	const started = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	let received: string[] = [];
	host.execute = async (_runtime, _run, control) => {
		started.resolve();
		await go.promise;
		received = control.steering.splice(0);
		return agentResult("completed", "Done");
	};
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Look" });
	await started.promise;
	await factory.message(LEAD, id, "Focus on tests");
	go.resolve();
	await factory.collect(LEAD);
	assert.deepEqual(received, ["Focus on tests"]);
});

test("a parent that tries to finish twice past an open question gives the child a fallback answer", async (t) => {
	const { factory, host } = await fixture(t);
	host.execute = async (runtime, run) => agentResult("completed", await runtime.ask(run.id, { question: "Which?" }));
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Ask" });
	const [first] = await factory.settle(LEAD);
	assert.equal(first.status, "waiting");
	const [second] = await factory.settle(LEAD);
	assert.equal(second.id, id);
	assert.equal(second.status, "completed");
	assert.match(second.summary, /No answer from your parent/);
	assert.deepEqual(await factory.settle(LEAD), []);
});

test("an already cancelled question never blocks its parent or creates a waiting record", {
	timeout: 5000,
}, async (t) => {
	const { factory, host } = await fixture(t);
	host.execute = async (runtime, run) => {
		await assert.rejects(runtime.ask(run.id, { question: "Too late?" }, AbortSignal.abort()), {
			name: "AbortError",
		});
		return agentResult("completed", "Stopped asking");
	};
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Inspect" });
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed");
	assert.deepEqual(factory.state.run(id).questions, []);
});

test("Pi's write and edit tools check the exact resolved target before touching the disk", async (t) => {
	const { factory, cwd } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Writes" });
	symlinkSync(cwd, join(job.cwd, "escape"));
	const tools = workspaceTools(() => factory, LEAD, factory.profiles.lead);
	const tool = (name: string) => {
		const found = tools.find((candidate) => candidate.name === name);
		assert.ok(found);
		return found;
	};
	// The routed tools replace cwd and Pi's file tools read nothing else from the context.
	const context = {} as ExtensionToolContext;
	const write = (path: string) =>
		tool("write").execute("call", { path, content: "x\n" }, undefined, undefined, context);
	await assert.rejects(write("@../outside.txt"), /outside/);
	await assert.rejects(write("escape/example.txt"), /symlink/);
	await assert.rejects(write(".git/config"), /outside/);
	await write("nested/dir/new.txt");
	assert.equal(readFileSync(join(job.cwd, "nested/dir/new.txt"), "utf8"), "x\n");
	const edit = (path: string) =>
		tool("edit").execute(
			"call",
			{ path, edits: [{ oldText: "original", newText: "changed" }] },
			undefined,
			undefined,
			context,
		);
	await assert.rejects(edit("escape/example.txt"), /symlink/);
	assert.equal(readFileSync(join(cwd, "example.txt"), "utf8"), "original\n");
	await edit("example.txt");
	assert.equal(readFileSync(join(job.cwd, "example.txt"), "utf8"), "changed\n");
});
