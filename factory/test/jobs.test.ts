import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { git, head, initialize, workingTree } from "../workspace/git.ts";
import { applyIntegration, prepareIntegration } from "../workspace/patches.ts";
import { fixture } from "./fixture.ts";

test("dirty original stays untouched across independent, dependent and reopened jobs", async (t) => {
	const { cwd, factory, replay } = fixture(t);
	writeFileSync(join(cwd, "example.txt"), "staged");
	git(cwd, ["add", "example.txt"]);
	writeFileSync(join(cwd, "example.txt"), "local");
	const original = head(cwd);
	const job = jobs.create(factory, { objective: "Fix something" });
	assert.equal(readFileSync(join(job.cwd, "example.txt"), "utf8"), "original\n");
	writeFileSync(join(job.cwd, "example.txt"), "fixed");
	assert.throws(() => jobs.finish(factory), /verification/);
	assert.equal((await jobs.verify(factory, LEAD, "grep -q fixed example.txt")).passed, true);
	writeFileSync(join(job.cwd, "example.txt"), "additional");
	assert.throws(() => jobs.finish(factory), /stale/);
	assert.equal((await jobs.verify(factory, LEAD, "printf modified > example.txt")).passed, false);
	assert.equal((await jobs.verify(factory, LEAD, "false | true")).passed, false);
	assert.equal((await jobs.verify(factory, LEAD, "grep -q modified example.txt")).passed, true);
	const finished = jobs.finish(factory, "Fix file");
	assert.ok(finished.commit);
	assert.equal(git(cwd, ["rev-parse", job.branch]), finished.commit);
	assert.equal(head(cwd), original);
	assert.equal(git(cwd, ["show", ":example.txt"]), "staged");
	assert.equal(readFileSync(join(cwd, "example.txt"), "utf8"), "local");
	assert.equal(jobs.create(factory, { objective: "Separate" }).base, original);
	const dependent = jobs.create(factory, { objective: "Follow-up", from: job.id });
	assert.equal(dependent.base, finished.commit);
	const resumed = replay();
	assert.equal(resumed.state.activeJobId, dependent.id);
	assert.equal(resumed.state.job(job.id).commit, finished.commit);
	assert.equal(jobs.reopen(resumed, job.id).cwd, job.cwd);
	assert.throws(() => jobs.finish(resumed), /verification/);
});

test("parallel candidates integrate serially, overlapping edits are retained, acceptance is idempotent", async (t) => {
	const { factory } = fixture(t);
	const job = jobs.create(factory, { objective: "Parallel writes" });
	const start = (file: string) => factory.delegate(LEAD, { profile: "worker", objective: file, scope: [file] });
	const first = start("example.txt");
	const independent = start("new file.txt");
	const overlap = start("example.txt");
	assert.equal((await factory.collect(LEAD)).length, 3);
	assert.deepEqual(await factory.collect(LEAD), []);
	const accepted = jobs.accept(factory, LEAD, first);
	assert.equal(jobs.accept(factory, LEAD, first), accepted);
	assert.ok(!existsSync(factory.state.run(first).cwd));
	jobs.accept(factory, LEAD, independent);
	assert.equal(readFileSync(join(job.cwd, "new file.txt"), "utf8"), `${independent}  \n`);
	assert.throws(() => jobs.accept(factory, LEAD, overlap), /Overlapping/);
	assert.ok(existsSync(factory.state.run(overlap).cwd));
	assert.equal(readFileSync(join(job.cwd, "example.txt"), "utf8"), `${first}  \n`);
});

for (const applied of [false, true]) {
	test(`acceptance recovers a crash ${applied ? "after" : "before"} applying the patch`, async (t) => {
		const { factory, replay } = fixture(t);
		const job = jobs.create(factory, { objective: "Resume" });
		const id = factory.delegate(LEAD, { profile: "worker", objective: "resume.txt" });
		await factory.collect(LEAD);
		const { candidate } = factory.state.run(id);
		assert.ok(candidate);
		const patch = readFileSync(candidate.patch, "utf8");
		const pending = prepareIntegration(job.cwd, candidate, patch);
		factory.state.updateRun(id, { pending });
		if (applied) applyIntegration(job.cwd, patch, pending);

		const restored = replay();
		await jobs.verify(restored, LEAD, "test -f example.txt");
		assert.throws(() => jobs.finish(restored), /pending integrations/);
		assert.equal(jobs.accept(restored, LEAD, id), pending.after);
		assert.equal(workingTree(job.cwd), pending.after);
		assert.equal(restored.state.run(id).pending, undefined);
		assert.equal(restored.state.run(id).integrated, pending.after);
	});
}

test("initializing an empty base preserves staged data", (t) => {
	const { dir, factory } = fixture(t);
	const empty = join(dir, "new");
	mkdirSync(empty);
	git(empty, ["init", "-q"]);
	writeFileSync(join(empty, "precious"), "local");
	git(empty, ["add", "precious"]);
	assert.throws(() => jobs.initialize(factory), /explicitly authorizes/);
	initialize(empty);
	assert.equal(git(empty, ["ls-tree", "HEAD"]), "");
	assert.equal(git(empty, ["show", ":precious"]), "local");
});

test("binary content and deletions round trip through a patch", async (t) => {
	const { factory, host } = fixture(t);
	const job = jobs.create(factory, { objective: "Binary" });
	const data = Buffer.from([0, 20, 30, 255, 99, 87]);
	host.execute = async (_factory, run) => {
		unlinkSync(join(run.cwd, "example.txt"));
		writeFileSync(join(run.cwd, ":literal.bin"), data);
		return agentResult("completed", "Binary");
	};
	const child = factory.delegate(LEAD, { profile: "worker", objective: "Replace file" });
	await factory.collect(LEAD);
	jobs.accept(factory, LEAD, child);
	assert.ok(!existsSync(join(job.cwd, "example.txt")));
	assert.deepEqual(readFileSync(join(job.cwd, ":literal.bin")), data);
});

test("a detached task activated during a job switch can only integrate into its original job", async (t) => {
	const { factory } = fixture(t);
	const first = jobs.create(factory, { objective: "First" });
	const candidate = factory.delegate(LEAD, { profile: "worker", objective: "isolated.txt" });
	const second = jobs.create(factory, { objective: "Second" });
	await factory.collect(LEAD);
	assert.throws(() => jobs.accept(factory, LEAD, candidate), /selected job/);
	factory.state.selectJob(first.id);
	jobs.accept(factory, LEAD, candidate);
	assert.ok(existsSync(join(first.cwd, "isolated.txt")));
	assert.ok(!existsSync(join(second.cwd, "isolated.txt")));
});

test("a changed patch fails integrity checks before any parent files change", async (t) => {
	const { factory } = fixture(t);
	const job = jobs.create(factory, { objective: "Check artifact" });
	const id = factory.delegate(LEAD, { profile: "worker", objective: "example.txt" });
	await factory.collect(LEAD);
	const { candidate } = factory.state.run(id);
	assert.ok(candidate);
	const before = workingTree(job.cwd);
	writeFileSync(candidate.patch, "different bytes");
	assert.throws(() => jobs.accept(factory, LEAD, id), /integrity/);
	assert.equal(workingTree(job.cwd), before);
	assert.equal(factory.state.run(id).pending, undefined);
});

test("cleanup keeps a private worktree when its HEAD moved unexpectedly", async (t) => {
	const { factory, host } = fixture(t);
	jobs.create(factory, { objective: "Preserve work" });
	host.execute = async (_factory, run) => {
		git(run.cwd, ["commit", "--allow-empty", "-qm", "Unexpected commit"]);
		return agentResult("completed", "No patch");
	};
	const id = factory.delegate(LEAD, { profile: "worker", objective: "Check workspace" });
	await factory.collect(LEAD);
	const run = factory.state.run(id);
	assert.equal(run.candidate, undefined);
	assert.equal(run.result?.status, "completed");
	assert.ok(existsSync(run.cwd));
	assert.notEqual(head(run.cwd), run.base);
});

test("a pending nested write blocks its domain candidate and leaves the root job usable", async (t) => {
	const { factory, host } = fixture(t);
	const job = jobs.create(factory, { objective: "Recover nested work" });
	const executeWorker = host.execute;
	host.execute = async (runtime, run, control) => {
		if (run.parent !== LEAD) return executeWorker(runtime, run, control);
		writeFileSync(join(run.cwd, "domain.txt"), "partial work");
		const id = runtime.delegate(run.id, { profile: "worker", objective: "nested.txt" });
		await runtime.collect(run.id);
		const child = runtime.state.run(id);
		assert.ok(child.candidate);
		const patch = readFileSync(child.candidate.patch, "utf8");
		const pending = prepareIntegration(run.cwd, child.candidate, patch);
		runtime.state.updateRun(id, { pending });
		return agentResult("completed", "Attempted to finish with a pending write");
	};
	const domain = factory.delegate(LEAD, { profile: "domainLead", objective: "Build domain" });
	const [summary] = await factory.collect(LEAD);
	assert.equal(summary.status, "failed");
	assert.match(summary.summary, /pending integrations/);
	assert.equal(factory.state.run(domain).candidate, undefined);
	assert.ok(existsSync(join(factory.state.run(domain).cwd, "domain.txt")));
	assert.ok(!existsSync(join(job.cwd, "domain.txt")));
	await jobs.verify(factory, LEAD, "test ! -e nested.txt");
	assert.equal(jobs.finish(factory).commit, job.base);
});

test("a new verification revokes an older pass even when the command cannot start", async (t) => {
	const { factory, host, replay } = fixture(t);
	jobs.create(factory, { objective: "Verify again" });
	const previous = await jobs.verify(factory, LEAD, "true");
	assert.ok(previous.passed);

	const start = Promise.withResolvers<void>();
	host.verify = async () => {
		await start.promise;
		throw new Error("Command unavailable");
	};
	const attempt = jobs.verify(factory, LEAD, "missing-command");
	assert.throws(() => jobs.finish(factory), /verification/);
	start.resolve();
	await assert.rejects(attempt, /Command unavailable/);
	assert.throws(() => jobs.finish(factory), /verification/);
	const restored = replay();
	assert.throws(() => jobs.finish(restored), /verification/);
	assert.ok(restored.state.readArtifact(previous.evidence).includes('"passed":true'));
});

test("verification stays with the original job when the root switches jobs mid-command", async (t) => {
	const { factory, host } = fixture(t);
	const first = jobs.create(factory, { objective: "First" });
	const start = Promise.withResolvers<void>();
	const verify = host.verify;
	host.verify = async (...args) => {
		await start.promise;
		return verify(...args);
	};
	const attempt = jobs.verify(factory, LEAD, "test -f example.txt");
	const second = jobs.create(factory, { objective: "Second" });
	start.resolve();
	const check = await attempt;
	assert.ok(check.passed);
	assert.equal(factory.state.job(first.id).check?.evidence, check.evidence);
	assert.equal(factory.state.artifact(check.evidence).job, first.id);
	assert.equal(factory.state.job(second.id).check, undefined);
	assert.throws(() => jobs.finish(factory), /verification/);
});

test("only new lead checks produce verification events, including failures", async (t) => {
	const { factory, host, replay } = fixture(t);
	const results: { job: string; command: string; passed: boolean }[] = [];
	host.onVerification = (result) => {
		assert.equal(factory.state.job(result.job).check?.passed, result.passed);
		results.push(result);
	};
	const job = jobs.create(factory, { objective: "Verify once" });
	await jobs.verify(factory, LEAD, "false");
	await jobs.verify(factory, LEAD, "true");
	jobs.finish(factory);
	jobs.finish(replay());
	assert.deepEqual(results, [
		{ job: job.id, command: "false", passed: false },
		{ job: job.id, command: "true", passed: true },
	]);
});

test("a worktree has one live verification while other jobs remain independent", async (t) => {
	const { factory, host } = fixture(t);
	const first = jobs.create(factory, { objective: "First tree" });
	const started = Promise.withResolvers<void>();
	const verify = host.verify;
	host.verify = async (cwd, command, signal) => {
		if (cwd === first.cwd) await started.promise;
		return verify(cwd, command, signal);
	};
	const pending = jobs.verify(factory, LEAD, "false");
	await assert.rejects(jobs.verify(factory, LEAD, "true"), /already running/);
	jobs.create(factory, { objective: "Second tree" });
	assert.equal((await jobs.verify(factory, LEAD, "true")).passed, true);
	started.resolve();
	assert.equal((await pending).passed, false);
	assert.ok(jobs.finish(factory).commit);
	jobs.select(factory, LEAD, first.id);
	assert.throws(() => jobs.finish(factory), /verification/);
	assert.equal((await jobs.verify(factory, LEAD, "true")).passed, true);
});
