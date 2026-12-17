import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { buildReport } from "../core/report.ts";
import { continuation, digest } from "../core/views.ts";
import { workspaceTools } from "../pi/workspace-tools.ts";
import { checkWrite } from "../workspace/scope.ts";
import { fixture } from "./fixture.ts";

test("a domain lead composes descendant patches against its own uncommitted tree", async (t) => {
	const { factory, host } = fixture(t);
	const job = jobs.create(factory, { objective: "Parent" });
	const executeWorker = host.execute;
	host.execute = async (runtime, run, control) => {
		if (run.assignment.profile !== "domainLead") return executeWorker(runtime, run, control);
		writeFileSync(join(run.cwd, "lead.txt"), "contract\n");
		const worker = runtime.delegate(run.id, { profile: "worker", objective: "child.txt" });
		assert.equal(readFileSync(join(runtime.state.run(worker).cwd, "lead.txt"), "utf8"), "contract\n");
		assert.throws(() => runtime.delegate(worker, { profile: "worker", objective: "grandchild" }), /capability/);
		await runtime.collect(run.id);
		assert.throws(() => jobs.accept(runtime, LEAD, worker), /different parent/);
		assert.throws(() => jobs.reject(runtime, LEAD, worker, "Retry"), /different parent/);
		assert.throws(
			() => runtime.delegate(LEAD, { profile: "worker", objective: "other.txt", reassigns: worker }),
			/different parent/,
		);
		jobs.accept(runtime, run.id, worker);
		return agentResult("completed", "Integrated");
	};
	const lead = factory.delegate(LEAD, { profile: "domainLead", objective: "Implement domain" });
	await factory.collect(LEAD);
	assert.equal(factory.state.run(lead).result?.status, "completed", factory.state.run(lead).result?.summary);
	assert.deepEqual(factory.state.run(lead).candidate?.paths, ["child.txt", "lead.txt"]);
	jobs.accept(factory, LEAD, lead);
	assert.ok(existsSync(join(job.cwd, "child.txt")));
});

test("path boundary, symlink escapes, nested scope escalation and shell side effects", async (t) => {
	const { factory, cwd } = fixture(t);
	const job = jobs.create(factory, { objective: "Scope" });
	symlinkSync(cwd, join(job.cwd, "escape"));
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, "escape/example.txt")), /symlink/);
	assert.throws(() => checkWrite(job.cwd, join(cwd, "example.txt")), /outside/);
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, ".git")), /outside/);
	assert.throws(() => checkWrite(job.cwd, join(job.cwd, "other"), ["src"]), /scope/);
	assert.throws(() => factory.delegate(LEAD, { profile: "worker", objective: "x", scope: ["../src"] }), /relative/);
	const id = factory.delegate(LEAD, { profile: "domainLead", objective: "other", scope: ["src"] });
	assert.throws(() => factory.delegate(id, { profile: "worker", objective: "other", scope: ["other"] }), /scope/);
	await factory.collect(LEAD);
	assert.equal(factory.state.run(id).result?.status, "failed");
	assert.throws(() => jobs.accept(factory, LEAD, id), /completed/);
});

test("Pi's write and edit tools check the exact resolved target before touching the disk", async (t) => {
	const { factory, cwd } = fixture(t);
	const job = jobs.create(factory, { objective: "Writes" });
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

test("steering, recursive cancellation and restart never silently repeat an interrupted task", async (t) => {
	const { factory, host, replay } = fixture(t);
	jobs.create(factory, { objective: "Cancellation" });
	const ready = Promise.withResolvers<void>();
	let correction = "";
	host.execute = async (runtime, run, control) => {
		if (run.parent === LEAD) runtime.delegate(run.id, { profile: "scout", objective: "Look" });
		else ready.resolve();
		control.steer = async (text) => {
			correction = text;
		};
		await new Promise<void>((resolve) => control.signal.addEventListener("abort", () => resolve(), { once: true }));
		return agentResult("completed", "Should cancel");
	};
	const lead = factory.delegate(LEAD, { profile: "domainLead", objective: "Work" });
	await ready.promise;
	const child = factory.state.children(lead)[0];
	await factory.steer(LEAD, child.id, "Change direction");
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
	const { factory, host } = fixture(t);
	host.execute = async (_factory, run) => {
		const status = run.assignment.objective === "problem" ? "blocked" : "completed";
		const result = agentResult(status, "x".repeat(750));
		if (run.assignment.profile === "reviewer") result.findings.push("Missing regression test");
		return result;
	};
	for (let i = 0; i < 30; i++) factory.delegate(LEAD, { profile: "scout", objective: "look" });
	const review = factory.delegate(LEAD, { profile: "reviewer", objective: "review" });
	const blocked = factory.delegate(LEAD, { profile: "scout", objective: "problem" });
	const all = await factory.collect(LEAD);
	const text = digest(all);
	assert.ok(text.length < 3000);
	assert.match(text, /"needsAttention":2/);
	assert.match(text, /Missing regression test/);
	assert.ok(text.includes(review));
	assert.ok(text.includes(blocked));
	assert.equal(factory.state.runs.size, 32);
	for (const run of factory.state.runs.values()) {
		const key = run.result?.artifacts.at(-1);
		assert.ok(key);
		assert.match(factory.state.readArtifact(key), /x{750}/);
	}
});

test("aborting collection unblocks a domain lead waiting on a child", { timeout: 5000 }, async (t) => {
	const { factory, host } = fixture(t);
	const ready = Promise.withResolvers<void>();
	host.execute = async (runtime, run, control) => {
		if (run.parent === LEAD) {
			runtime.delegate(run.id, { profile: "scout", objective: "Wait" });
			await runtime.collect(run.id);
		} else {
			ready.resolve();
			await new Promise<void>((resolve) =>
				control.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
		return agentResult("completed", "Should cancel");
	};
	const domain = factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Wait for scout" });
	await ready.promise;
	const controller = new AbortController();
	const waiting = factory.collect(LEAD, { signal: controller.signal });
	controller.abort();
	await assert.rejects(waiting, { name: "AbortError" });
	assert.equal(factory.runningCount, 0);
	assert.equal(factory.state.run(domain).result?.status, "cancelled");
	assert.equal(factory.state.children(domain)[0].result?.status, "cancelled");
});

test("collecting results again cannot overwrite an acceptance made while waiting", async (t) => {
	const { factory } = fixture(t);
	jobs.create(factory, { objective: "Collect twice" });
	const id = factory.delegate(LEAD, { profile: "worker", objective: "file.txt" });
	await factory.collect(LEAD);
	const collecting = factory.collect(LEAD, { ids: [id, id] });
	const tree = jobs.accept(factory, LEAD, id);
	const results = await collecting;
	assert.equal(results.length, 1);
	assert.equal(results[0].integrated, tree);
	assert.equal(factory.state.run(id).integrated, tree);
});

test("rejecting a candidate records a reason, retains evidence and lets a replacement start cleanly", async (t) => {
	const { factory, session, replay } = fixture(t);
	const job = jobs.create(factory, { objective: "Retry a fix" });
	const original = factory.delegate(LEAD, { profile: "worker", objective: "wrong.txt" });
	const retry = { profile: "worker", objective: "correct.txt", reassigns: original };
	assert.throws(() => factory.delegate(LEAD, retry), /finished/);
	await factory.collect(LEAD);
	const report = () => buildReport(replay().state, session.getBranch(), job.id);
	assert.equal(report().patches.unreviewed, 1);
	assert.throws(() => jobs.reject(factory, LEAD, original, " "), /Specify why/);
	const decision = jobs.reject(factory, LEAD, original, "Wrong filename");
	assert.deepEqual(jobs.reject(factory, LEAD, original, "Repeated call"), decision);
	assert.throws(() => jobs.accept(factory, LEAD, original), /rejected/);
	const restored = replay().state;
	assert.equal(restored.run(original).rejection, "Wrong filename");
	assert.ok(!continuation(restored).includes(original));
	assert.ok(existsSync(join(restored.run(original).cwd, "wrong.txt")));
	assert.ok(!existsSync(join(job.cwd, "wrong.txt")));

	const replacement = factory.delegate(LEAD, retry);
	const [outcome] = await factory.collect(LEAD);
	assert.equal(outcome.reassigns, original);
	jobs.accept(factory, LEAD, replacement);
	assert.throws(() => jobs.reject(factory, LEAD, replacement, "Too late"), /accepted/);
	assert.throws(() => factory.delegate(LEAD, { ...retry, reassigns: replacement }), /unintegrated/);
	assert.deepEqual(report().patches, { accepted: 1, rejected: 1, pending: 0, unreviewed: 0 });
	assert.equal(report().reassignments, 1);
	assert.ok(existsSync(join(job.cwd, "correct.txt")));
	jobs.create(factory, { objective: "Different job" });
	assert.throws(() => factory.delegate(LEAD, retry), /same job/);
});

test("a blocked worker returns its decision to the parent without offering a partial patch", async (t) => {
	const { factory, host } = fixture(t);
	jobs.create(factory, { objective: "Resolve ambiguity" });
	host.execute = async (_runtime, run) => {
		writeFileSync(join(run.cwd, "partial.txt"), "unfinished");
		return { ...agentResult("blocked", "Need a decision"), unresolvedQuestions: ["Keep the old name?"] };
	};
	const id = factory.delegate(LEAD, {
		profile: "worker",
		objective: "Update public types",
		escalateIf: ["A public name would change."],
	});
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "blocked");
	assert.deepEqual(result.unresolvedQuestions, ["Keep the old name?"]);
	assert.equal(factory.state.run(id).candidate, undefined);
	assert.throws(() => jobs.accept(factory, LEAD, id), /candidate/);
});
