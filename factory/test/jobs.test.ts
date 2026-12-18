// Verify job isolation, patch recovery and combined checks in temporary Git repositories.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { git, head, initialize, workingTree } from "../workspace/git.ts";
import { applyIntegration, prepareIntegration } from "../workspace/patches.ts";
import { fixture } from "./fixture.ts";

test("dirty original stays untouched across independent, dependent and reopened jobs", async (t) => {
	const { cwd, factory, replay } = await fixture(t);
	writeFileSync(join(cwd, "example.txt"), "staged");
	await git(cwd, ["add", "example.txt"]);
	writeFileSync(join(cwd, "example.txt"), "local");
	const original = await head(cwd);
	const job = await jobs.create(factory, { objective: "Fix something" });
	assert.equal(readFileSync(join(job.cwd, "example.txt"), "utf8"), "original\n");
	writeFileSync(join(job.cwd, "example.txt"), "fixed");
	await assert.rejects(async () => jobs.finish(factory), /verification/);
	assert.equal((await jobs.verify(factory, LEAD, "grep -q fixed example.txt")).passed, true);
	writeFileSync(join(job.cwd, "example.txt"), "additional");
	await assert.rejects(async () => jobs.finish(factory), /stale/);
	assert.equal((await jobs.verify(factory, LEAD, "printf modified > example.txt")).passed, false);
	assert.equal((await jobs.verify(factory, LEAD, "false | true")).passed, false);
	assert.equal((await jobs.verify(factory, LEAD, "grep -q modified example.txt")).passed, true);
	const finished = await jobs.finish(factory, "Fix file");
	assert.ok(finished.commit);
	assert.equal(await git(cwd, ["rev-parse", job.branch]), finished.commit);
	assert.equal(await head(cwd), original);
	assert.equal(await git(cwd, ["show", ":example.txt"]), "staged");
	assert.equal(readFileSync(join(cwd, "example.txt"), "utf8"), "local");
	assert.equal((await jobs.create(factory, { objective: "Separate" })).base, original);
	const dependent = await jobs.create(factory, { objective: "Follow-up", from: job.id });
	assert.equal(dependent.base, finished.commit);
	const resumed = replay();
	assert.equal(resumed.state.activeJobId, dependent.id);
	assert.equal(resumed.state.job(job.id).commit, finished.commit);
	assert.equal((await jobs.reopen(resumed, job.id)).cwd, job.cwd);
	await assert.rejects(async () => jobs.finish(resumed), /verification/);
});

test("a verify request that cannot run and reopening an open job keep the passing check", async (t) => {
	const { factory } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Keep evidence" });
	const passed = await jobs.verify(factory, LEAD, "true");
	assert.equal(passed.passed, true);
	await assert.rejects(async () => jobs.verify(factory, LEAD), /Specify a verification command/);
	assert.equal(factory.state.job().check?.evidence, passed.evidence);
	jobs.select(factory, LEAD);
	assert.equal((await jobs.reopen(factory, job.id)).check?.evidence, passed.evidence);
	assert.equal(factory.state.activeJobId, job.id);
	assert.ok((await jobs.finish(factory)).commit);
});

test("parallel candidates integrate serially, overlapping edits are retained, acceptance is idempotent", async (t) => {
	const { factory } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Parallel writes" });
	const start = (file: string) => factory.delegate(LEAD, { profile: "worker", objective: file, scope: [file] });
	const first = await start("example.txt");
	const independent = await start("new file.txt");
	const overlap = await start("example.txt");
	assert.equal((await factory.collect(LEAD)).length, 3);
	assert.deepEqual(await factory.collect(LEAD), []);
	const accepted = await jobs.accept(factory, LEAD, first);
	assert.equal(await jobs.accept(factory, LEAD, first), accepted);
	assert.ok(!existsSync(factory.state.run(first).cwd));
	await jobs.accept(factory, LEAD, independent);
	assert.equal(readFileSync(join(job.cwd, "new file.txt"), "utf8"), `${independent}  \n`);
	await assert.rejects(async () => jobs.accept(factory, LEAD, overlap), /Overlapping/);
	assert.ok(existsSync(factory.state.run(overlap).cwd));
	assert.equal(readFileSync(join(job.cwd, "example.txt"), "utf8"), `${first}  \n`);
});

for (const applied of [false, true]) {
	test(`acceptance recovers a crash ${applied ? "after" : "before"} applying the patch`, async (t) => {
		const { factory, replay } = await fixture(t);
		const job = await jobs.create(factory, { objective: "Resume" });
		const id = await factory.delegate(LEAD, { profile: "worker", objective: "resume.txt" });
		await factory.collect(LEAD);
		const { candidate } = factory.state.run(id);
		assert.ok(candidate);
		const patch = readFileSync(candidate.patch, "utf8");
		const pending = await prepareIntegration(job.cwd, candidate, patch);
		factory.state.updateRun(id, { pending });
		if (applied) await applyIntegration(job.cwd, patch, pending);

		const restored = replay();
		await jobs.verify(restored, LEAD, "test -f example.txt");
		await assert.rejects(async () => jobs.finish(restored), /pending integrations/);
		assert.equal(await jobs.accept(restored, LEAD, id), pending.after);
		assert.equal(await workingTree(job.cwd), pending.after);
		assert.equal(restored.state.run(id).pending, undefined);
		assert.equal(restored.state.run(id).integrated, pending.after);
	});
}

test("initializing an empty base preserves staged data", async (t) => {
	const { dir } = await fixture(t);
	const empty = join(dir, "new");
	mkdirSync(empty);
	await git(empty, ["init", "-q"]);
	writeFileSync(join(empty, "precious"), "local");
	await git(empty, ["add", "precious"]);
	await initialize(empty);
	assert.equal(await git(empty, ["ls-tree", "HEAD"]), "");
	assert.equal(await git(empty, ["show", ":precious"]), "local");
});

test("binary content and deletions round trip through a patch", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Binary" });
	const data = Buffer.from([0, 20, 30, 255, 99, 87]);
	host.execute = async (_factory, run) => {
		unlinkSync(join(run.cwd, "example.txt"));
		writeFileSync(join(run.cwd, ":literal.bin"), data);
		return agentResult("completed", "Binary");
	};
	const child = await factory.delegate(LEAD, { profile: "worker", objective: "Replace file" });
	await factory.collect(LEAD);
	await jobs.accept(factory, LEAD, child);
	assert.ok(!existsSync(join(job.cwd, "example.txt")));
	assert.deepEqual(readFileSync(join(job.cwd, ":literal.bin")), data);
});

test("a detached task activated during a job switch can only integrate into its original job", async (t) => {
	const { factory } = await fixture(t);
	const first = await jobs.create(factory, { objective: "First" });
	const candidate = await factory.delegate(LEAD, { profile: "worker", objective: "isolated.txt" });
	const second = await jobs.create(factory, { objective: "Second" });
	await factory.collect(LEAD);
	await assert.rejects(async () => jobs.accept(factory, LEAD, candidate), /selected job/);
	factory.state.selectJob(first.id);
	await jobs.accept(factory, LEAD, candidate);
	assert.ok(existsSync(join(first.cwd, "isolated.txt")));
	assert.ok(!existsSync(join(second.cwd, "isolated.txt")));
});

test("a changed patch fails integrity checks before any parent files change", async (t) => {
	const { factory } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Check artifact" });
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "example.txt" });
	await factory.collect(LEAD);
	const { candidate } = factory.state.run(id);
	assert.ok(candidate);
	const before = await workingTree(job.cwd);
	writeFileSync(candidate.patch, "different bytes");
	await assert.rejects(async () => jobs.accept(factory, LEAD, id), /integrity/);
	assert.equal(await workingTree(job.cwd), before);
	assert.equal(factory.state.run(id).pending, undefined);
});

test("cleanup keeps a private worktree when its HEAD moved unexpectedly", async (t) => {
	const { factory, host } = await fixture(t);
	await jobs.create(factory, { objective: "Preserve work" });
	host.execute = async (_factory, run) => {
		await git(run.cwd, ["commit", "--allow-empty", "-qm", "Unexpected commit"]);
		return agentResult("completed", "No patch");
	};
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "Check workspace" });
	await factory.collect(LEAD);
	const run = factory.state.run(id);
	assert.equal(run.candidate, undefined);
	assert.equal(run.result?.status, "completed");
	assert.ok(existsSync(run.cwd));
	assert.notEqual(await head(run.cwd), run.base);
});

test("a pending nested write blocks its domain candidate and leaves the root job usable", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Recover nested work" });
	const executeWorker = host.execute;
	host.execute = async (runtime, run, control) => {
		if (run.parent !== LEAD) return executeWorker(runtime, run, control);
		writeFileSync(join(run.cwd, "domain.txt"), "partial work");
		const id = await runtime.delegate(run.id, { profile: "worker", objective: "nested.txt" });
		await runtime.collect(run.id);
		const child = runtime.state.run(id);
		assert.ok(child.candidate);
		const patch = readFileSync(child.candidate.patch, "utf8");
		const pending = await prepareIntegration(run.cwd, child.candidate, patch);
		runtime.state.updateRun(id, { pending });
		return agentResult("completed", "Attempted to finish with a pending write");
	};
	const domain = await factory.delegate(LEAD, { profile: "domainLead", objective: "Build domain" });
	const [summary] = await factory.collect(LEAD);
	assert.equal(summary.status, "failed");
	assert.match(summary.summary, /pending integrations/);
	assert.equal(factory.state.run(domain).candidate, undefined);
	assert.ok(existsSync(join(factory.state.run(domain).cwd, "domain.txt")));
	assert.ok(!existsSync(join(job.cwd, "domain.txt")));
	await jobs.verify(factory, LEAD, "test ! -e nested.txt");
	assert.equal((await jobs.finish(factory)).commit, job.base);
});

test("a new verification revokes an older pass even when the command cannot start", async (t) => {
	const { factory, host, replay } = await fixture(t);
	await jobs.create(factory, { objective: "Verify again" });
	const previous = await jobs.verify(factory, LEAD, "true");
	assert.ok(previous.passed);

	const start = Promise.withResolvers<void>();
	host.verify = async () => {
		await start.promise;
		throw new Error("Command unavailable");
	};
	const attempt = jobs.verify(factory, LEAD, "missing-command");
	await assert.rejects(async () => jobs.finish(factory), /verification/);
	start.resolve();
	await assert.rejects(attempt, /Command unavailable/);
	await assert.rejects(async () => jobs.finish(factory), /verification/);
	const restored = replay();
	await assert.rejects(async () => jobs.finish(restored), /verification/);
	assert.ok(restored.state.readArtifact(previous.evidence).includes('"passed":true'));
});

test("verification stays with the original job when the root switches jobs mid-command", async (t) => {
	const { factory, host } = await fixture(t);
	const first = await jobs.create(factory, { objective: "First" });
	const start = Promise.withResolvers<void>();
	const verify = host.verify;
	host.verify = async (...args) => {
		await start.promise;
		return verify(...args);
	};
	const attempt = jobs.verify(factory, LEAD, "test -f example.txt");
	const second = await jobs.create(factory, { objective: "Second" });
	start.resolve();
	const check = await attempt;
	assert.ok(check.passed);
	assert.equal(factory.state.job(first.id).check?.evidence, check.evidence);
	assert.equal(factory.state.artifact(check.evidence).job, first.id);
	assert.equal(factory.state.job(second.id).check, undefined);
	await assert.rejects(async () => jobs.finish(factory), /verification/);
});

test("only new lead checks produce verification events, including failures", async (t) => {
	const { factory, host, replay } = await fixture(t);
	const results: { job: string; command: string; passed: boolean }[] = [];
	host.onVerification = (result) => {
		assert.equal(factory.state.job(result.job).check?.passed, result.passed);
		results.push(result);
	};
	const job = await jobs.create(factory, { objective: "Verify once" });
	await jobs.verify(factory, LEAD, "false");
	await jobs.verify(factory, LEAD, "true");
	await jobs.finish(factory);
	await jobs.finish(replay());
	assert.deepEqual(results, [
		{ job: job.id, command: "false", passed: false },
		{ job: job.id, command: "true", passed: true },
	]);
});

test("a worktree has one live verification while other jobs remain independent", async (t) => {
	const { factory, host } = await fixture(t);
	const first = await jobs.create(factory, { objective: "First tree" });
	const started = Promise.withResolvers<void>();
	const verify = host.verify;
	host.verify = async (cwd, command, signal) => {
		if (cwd === first.cwd) await started.promise;
		return verify(cwd, command, signal);
	};
	const pending = jobs.verify(factory, LEAD, "false");
	await assert.rejects(jobs.verify(factory, LEAD, "true"), /already running/);
	await jobs.create(factory, { objective: "Second tree" });
	assert.equal((await jobs.verify(factory, LEAD, "true")).passed, true);
	started.resolve();
	assert.equal((await pending).passed, false);
	assert.ok((await jobs.finish(factory)).commit);
	jobs.select(factory, LEAD, first.id);
	await assert.rejects(async () => jobs.finish(factory), /verification/);
	assert.equal((await jobs.verify(factory, LEAD, "true")).passed, true);
});

test("shared dependencies are linked into every worktree, kept out of patches and survive cleanup", async (t) => {
	const { cwd, factory, host } = await fixture(t, ["node_modules", "packages/*/node_modules", "vendor"]);
	writeFileSync(join(cwd, ".gitignore"), "node_modules\nbuild\n");
	mkdirSync(join(cwd, "packages/a"), { recursive: true });
	writeFileSync(join(cwd, "packages/a/index.txt"), "a\n");
	await git(cwd, ["add", "."]);
	await git(cwd, ["commit", "-qm", "packages"]);
	for (const dir of ["node_modules/dep", "packages/a/node_modules/dep", "vendor"]) {
		mkdirSync(join(cwd, dir), { recursive: true });
		writeFileSync(join(cwd, dir, "file.txt"), "installed\n");
	}
	const job = await jobs.create(factory, { objective: "Use dependencies" });
	assert.ok(lstatSync(join(job.cwd, "node_modules")).isSymbolicLink());
	assert.equal(readFileSync(join(job.cwd, "packages/a/node_modules/dep/file.txt"), "utf8"), "installed\n");
	// vendor is not ignored, so linking it would put the link into every patch.
	assert.ok(!existsSync(join(job.cwd, "vendor")));
	host.execute = async (_runtime, run) => {
		assert.ok(lstatSync(join(run.cwd, "node_modules")).isSymbolicLink());
		mkdirSync(join(run.cwd, "build"));
		writeFileSync(join(run.cwd, "build/out.txt"), "generated");
		writeFileSync(join(run.cwd, "code.txt"), "code\n");
		return agentResult("completed", "Built");
	};
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "Build" });
	await factory.collect(LEAD);
	assert.deepEqual(factory.state.run(id).candidate?.paths, ["code.txt"]);
	await jobs.accept(factory, LEAD, id);
	// Ignored build output no longer keeps an integrated worktree alive. The link target is untouched.
	assert.ok(!existsSync(factory.state.run(id).cwd));
	assert.equal(readFileSync(join(cwd, "node_modules/dep/file.txt"), "utf8"), "installed\n");
});

test("a batch acceptance applies patches in order and stops at the first conflict", async (t) => {
	const { factory } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Batch" });
	const start = (file: string) => factory.delegate(LEAD, { profile: "worker", objective: file });
	const ids = [await start("one.txt"), await start("example.txt"), await start("example.txt"), await start("two.txt")];
	await factory.collect(LEAD);
	const results = await jobs.acceptAll(factory, LEAD, ids);
	assert.deepEqual(
		results.map((result) => [result.id, Boolean(result.tree), /Overlapping/.test(result.error ?? "")]),
		[
			[ids[0], true, false],
			[ids[1], true, false],
			[ids[2], false, true],
		],
	);
	assert.ok(!existsSync(join(job.cwd, "two.txt")));
	await jobs.acceptAll(factory, LEAD, [ids[3]]);
	assert.ok(existsSync(join(job.cwd, "two.txt")));
});

test("a snapshot keeps its original requirements and worktree when selection changes during Git I/O", async (t) => {
	const { factory } = await fixture(t);
	const first = await jobs.create(factory, { objective: "Capture this tree" });
	writeFileSync(join(first.cwd, "first.txt"), "first");
	const other = await jobs.create(factory, { objective: "Unrelated" });
	jobs.select(factory, LEAD, first.id);
	const pending = jobs.snapshot(factory, LEAD);
	jobs.select(factory, LEAD, other.id);
	const { ref } = await pending;
	const artifact = factory.state.artifact(ref);
	assert.equal(artifact.job, first.id);
	assert.deepEqual(artifact.inputs, [first.requirements]);
	assert.match(factory.state.readArtifact(ref), /first.txt/);
	assert.equal(factory.state.activeJobId, other.id);
});

test("rejecting verification of a finished job preserves its original evidence", async (t) => {
	const { factory } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Keep the report" });
	const pass = await jobs.verify(factory, LEAD, "true");
	await jobs.finish(factory);
	await assert.rejects(jobs.verify(factory, LEAD, "false"), /Job finished/);
	assert.equal(factory.state.job(job.id).check?.evidence, pass.evidence);
});
