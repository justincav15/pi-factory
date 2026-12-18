// Exercise parallel dispatch, reversible design decisions, bounded execution and trusted verification.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../core/config.ts";
import { agentResult, currentInputs, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { digest, inspect, loadView, summarizeRun } from "../core/views.ts";
import { assignmentPrompt, childInstructions, leadPrompt } from "../pi/context.ts";
import { factoryChange } from "../pi/journal.ts";
import { reportFor } from "../pi/report.ts";
import { buildTools } from "../pi/tools.ts";
import { fixture } from "./fixture.ts";

test("a 20-item batch shares a plan, preserves all patch IDs and verifies once", async (t) => {
	const { factory, host, session, replay } = await fixture(t);
	const job = await jobs.create(factory, {
		objective: "20 UI changes",
		requirements: "User requirements ".repeat(400),
	});
	writeFileSync(join(job.cwd, "design.txt"), "shared change");
	const plan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "UI",
		summary: "Design decisions",
		content: "D".repeat(9000),
	});
	const assignments = Array.from({ length: 20 }, (_, index) => ({
		profile: "worker",
		objective: `item-${index}.txt`,
		scope: [`item-${index}.txt`],
	}));
	const runWorker = host.execute;
	host.execute = async (...args) => {
		const run = args[1];
		assert.deepEqual(run.assignment.inputs, [job.requirements, plan]);
		assert.equal(readFileSync(join(run.cwd, "design.txt"), "utf8"), "shared change");
		await runWorker(...args);
		return agentResult("completed", "x".repeat(420));
	};
	const tools = buildTools(() => factory, LEAD, factory.profiles.lead);
	const invoke = async (name: string, params: Record<string, unknown>) => {
		const response = await tools
			.find((tool) => tool.name === name)!
			.execute("id", params, undefined, undefined, {} as ExtensionToolContext);
		const block = response.content[0];
		assert.ok(block.type === "text");
		return JSON.parse(block.text);
	};
	const { results, outstanding } = await invoke("delegate", { assignments, inputs: [plan], wait: true });
	assert.deepEqual(outstanding, []);
	const ids = results.patches.map((r: { id: string }) => r.id);
	assert.equal(new Set(ids).size, 20);
	const runs = factory.state.children(LEAD);
	assert.deepEqual(new Set(ids), new Set(runs.map((r) => r.id)));
	assert.equal(new Set(runs.map((r) => r.base)).size, 1);
	assert.equal(new Set(runs.map((r) => r.cwd)).size, 20);
	const prompt = JSON.parse(assignmentPrompt(factory.state, runs[0]));
	assert.ok(prompt.inputs.reduce((n: number, i: { content: string }) => n + i.content.length, 0) <= 4500);
	assert.ok(prompt.inputs.every((i: { truncated: boolean }) => i.truncated));
	assert.equal(factory.state.readArtifact(plan).length, 9000);
	const { inventory } = await invoke("inspect", { filter: "patches" });
	assert.equal(inventory.length, 20);
	for (const patch of [...results.patches, ...inventory]) {
		const artifact = factory.state.artifact(patch.patchRef);
		assert.equal(artifact.kind, "patch");
		assert.equal(artifact.owner, patch.id);
	}
	const combined = await invoke("job", { action: "accept", ids, command: 'test "$(ls item-*.txt | wc -l)" -eq 20' });
	assert.equal(combined.verification.passed, true);
	for (const { objective } of assignments) assert.ok(existsSync(join(job.cwd, objective)));
	assert.equal(factory.state.job().commit, undefined);
	const report = await reportFor(replay().state, session.getBranch(), job.id);
	assert.equal(report.patches.accepted, 20);
	assert.ok(report.dispatchMs > 0);
	assert.ok(report.peakConcurrency > 1);
	assert.equal(report.profiles.worker.tokens, report.delegatedTokens);
	assert.deepEqual(await factory.settle(LEAD), []);
});

test("unrelated dispatch errors return immediately and preserve valid assignments", async (t) => {
	const { factory, host } = await fixture(t);
	const ready = Promise.withResolvers<void>();
	host.execute = async () => {
		await ready.promise;
		return agentResult("completed", "ok");
	};
	try {
		const delegate = buildTools(() => factory, LEAD, factory.profiles.lead).find((tool) => tool.name === "delegate")!;
		const result = await delegate.execute(
			"id",
			{
				wait: true,
				assignments: [
					{ profile: "scout", objective: "Look" },
					{ profile: "lead", objective: "Override" },
				],
			},
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.match(JSON.stringify(result), /reserved/);
		assert.equal(factory.state.runs.size, 1);
		assert.equal(factory.runningCount, 1);
	} finally {
		ready.resolve();
	}
	await factory.collect(LEAD);
});

test("a single slot passes between domain lead, asking worker and siblings without deadlock", {
	timeout: 6000,
}, async (t) => {
	const { factory, host, session, replay } = await fixture(t, [], { maxConcurrentChildren: 1 });
	const seen: string[] = [];
	host.execute = async (runtime, run) => {
		seen.push(run.assignment.objective);
		if (run.parent === LEAD) {
			await runtime.dispatch(run.id, [
				{ profile: "scout", objective: "asks" },
				{ profile: "scout", objective: "sibling" },
			]);
			const [waiting] = await runtime.collect(run.id);
			assert.equal(waiting.status, "waiting");
			const answer = await runtime.ask(run.id, { question: "Change API?" });
			await runtime.message(run.id, waiting.id, answer);
			await runtime.collect(run.id);
		} else if (run.assignment.objective === "asks") {
			assert.equal(await runtime.ask(run.id, { question: "Change API?" }), "Keep it");
		}
		return agentResult("completed", "ok");
	};
	const domain = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "domain" });
	const [waiting] = await factory.collect(LEAD);
	assert.equal(waiting.question?.question, "Change API?");
	await factory.message(LEAD, domain, "Keep it");
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	assert.deepEqual(seen, ["domain", "asks", "sibling"]);
	const report = await reportFor(replay().state, session.getBranch());
	assert.equal(report.peakConcurrency, 1);
	assert.ok(report.queueMs >= 0);
});

test("queued cancellation and buffered steering never start the cancelled child", { timeout: 5000 }, async (t) => {
	const { factory, host } = await fixture(t, [], { maxConcurrentChildren: 1 });
	const gate = Promise.withResolvers<void>();
	const seen: string[] = [];
	host.execute = async (_, run, control) => {
		seen.push(run.assignment.objective, ...control.steering);
		await gate.promise;
		return agentResult("completed", "Done");
	};
	try {
		await factory.dispatch(
			LEAD,
			["first", "cancel", "steer"].map((objective) => ({ profile: "scout", objective })),
		);
		const [, cancel, steer] = factory.state.children(LEAD);
		assert.equal(loadView(factory.state, LEAD).queued, 2);
		await factory.message(LEAD, steer.id, "Use the new example");
		await factory.cancel(LEAD, cancel.id);
		assert.equal(factory.state.run(cancel.id).result?.status, "cancelled");
	} finally {
		gate.resolve();
	}
	await factory.collect(LEAD);
	assert.deepEqual(seen, ["first", "steer", "Use the new example"]);
});

test("revision grants preserve original pins, stale siblings and exact replay", async (t) => {
	const { factory, host, replay } = await fixture(t);
	const draft = { kind: "plan", title: "Adapter contract", summary: "Cursor rules", content: "Stop on empty" };
	const initial = jobs.publish(factory, LEAD, draft);
	host.execute = async (runtime, run) => {
		if (run.assignment.objective === "challenge") {
			const answer = await runtime.ask(run.id, {
				question: "Empty page has a next cursor",
				recommendation: "Follow the cursor",
			});
			assert.match(answer, /Updated inputs/);
			const revised = currentInputs(runtime.state.run(run.id))[0];
			assert.equal(runtime.state.readArtifact(revised), "Follow the cursor");
			assert.doesNotThrow(() => runtime.state.artifactFor(run.id, initial));
		}
		return agentResult("completed", "done");
	};
	const sibling = await factory.delegate(LEAD, { profile: "scout", objective: "sibling", inputs: [initial] });
	await factory.collect(LEAD);
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "challenge", inputs: [initial] });
	await factory.collect(LEAD);
	const revision = jobs.publish(factory, LEAD, { ...draft, previous: initial, content: "Follow the cursor" });
	await assert.rejects(factory.message(LEAD, id, "invalid", ["unknown"]), /Unknown/);
	assert.throws(() => factory.state.artifactFor(id, revision), /not assigned/);
	await factory.message(LEAD, id, "Counterexample verified", [revision]);
	const [done] = await factory.collect(LEAD);
	assert.equal(done.status, "completed", done.summary);
	assert.deepEqual(done.stale, []);
	const { state } = replay();
	assert.deepEqual(state.run(id).assignment.inputs, [initial]);
	assert.deepEqual(currentInputs(state.run(id)), [revision]);
	assert.equal(state.run(id).grants?.[0].message, "Counterexample verified");
	assert.deepEqual(state.artifact(done.artifacts!.at(-1)!).inputs, [revision]);
	assert.deepEqual(inspect(state, LEAD, undefined, false, "stale"), [summarizeRun(state, state.run(sibling))]);
});

test("a failed combined check retains edits and only the configured command authorizes finish", async (t) => {
	const requiredChecks: Record<string, string> = {};
	const { factory, cwd, session } = await fixture(t, [], { requiredChecks });
	requiredChecks[cwd] = "test -f first";
	const job = await jobs.create(factory, { objective: "Required checks" });
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "first" });
	await factory.collect(LEAD);
	const result = await jobs.acceptAndVerify(factory, LEAD, [id], "false");
	assert.equal(result.verification?.passed, false);
	assert.ok(existsSync(join(job.cwd, "first")));
	await jobs.verify(factory, LEAD, "true");
	await assert.rejects(jobs.finish(factory), /required job verification/);
	const checked = await jobs.verify(factory, LEAD);
	assert.equal(checked.command, requiredChecks[cwd]);
	assert.ok((await jobs.finish(factory)).commit);
	assert.equal((await reportFor(factory.state, session.getBranch(), job.id)).verificationFailures, 1);
});

test("combined acceptance stops at the first conflict and skips verification", async (t) => {
	const { factory, host } = await fixture(t);
	await jobs.create(factory, { objective: "Combine" });
	const ids = [];
	for (const objective of ["same", "same", "other"])
		ids.push(await factory.delegate(LEAD, { profile: "worker", objective }));
	await factory.collect(LEAD);
	host.verify = async () => assert.fail("No check on a partial batch");
	const result = await jobs.acceptAndVerify(factory, LEAD, ids, "true");
	assert.ok(result.patches[0].tree);
	assert.match(result.patches[1].error ?? "", /Overlapping/);
	assert.deepEqual(result.pending, [ids[2]]);
	assert.equal(factory.state.job().check, undefined);
});

test("prompt, configuration and oversized question regressions", async (t) => {
	const { factory, profiles, dir } = await fixture(t);
	for (const config of [
		{ maxConcurrentChildren: 0 },
		{ maxConcurrentChildren: 1.5 },
		{ requiredChecks: { ".": "true" } },
		{ requiredChecks: { "/repo": " " } },
		{ verifyTimeoutMinutes: 0 },
		{ verifyTimeoutMinutes: "5" },
	]) {
		writeFileSync(join(dir, "factory.json"), JSON.stringify(config));
		assert.throws(() => loadConfig(dir), /requiredChecks|maxConcurrentChildren|verifyTimeoutMinutes/);
	}
	writeFileSync(join(dir, "factory.json"), "{}");
	assert.equal(loadConfig(dir).verifyTimeoutMinutes, 30);
	writeFileSync(join(dir, "factory.json"), JSON.stringify({ verifyTimeoutMinutes: 5 }));
	assert.equal(loadConfig(dir).verifyTimeoutMinutes, 5);
	writeFileSync(join(dir, "factory.json"), JSON.stringify({ requiredChecks: { [`${dir}/repo/`]: "./check.sh" } }));
	assert.deepEqual(loadConfig(dir).requiredChecks, { [await factory.repositoryRoot()]: "./check.sh" });
	assert.ok(leadPrompt(profiles).length < 1500);
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "inspect" });
	const run = factory.state.run(id);
	assert.ok(childInstructions(run, profiles).length < 650);
	const questions = Array.from({ length: 15 }, (_, i) => ({
		...summarizeRun(factory.state, run),
		id: `question-${i}`,
		status: "waiting" as const,
		question: { question: "?".repeat(1100) },
	}));
	assert.equal(JSON.parse(digest(questions)).questions.length, 15);
	await factory.collect(LEAD);
});

test("a domain lead groups 20 requests by owner and revises a bad design without waking the root", async (t) => {
	const { factory, host, replay } = await fixture(t, [], { maxConcurrentChildren: 2 });
	const groups = ["header", "sidebar", "forms", "footer"];
	const files = groups.map((group) => `${group}.txt`);
	const job = await jobs.create(factory, { objective: "Polish UI", requirements: "Preserve keyboard access." });
	host.execute = async (runtime, run) => {
		if (run.parent === LEAD) {
			const draft = { kind: "plan", title: "Focus", summary: "Focus style", content: "Remove focus outlines." };
			const first = jobs.publish(runtime, run.id, draft);
			const starts = await runtime.dispatch(
				run.id,
				files.map((file, i) => ({
					profile: "worker",
					objective: file,
					scope: [file],
					acceptance: Array.from({ length: 5 }, (_, n) => `issue-${5 * i + n}`),
				})),
				[first],
			);
			const ids = starts.map((start) => {
				assert.ok("id" in start);
				return start.id;
			});
			const waiting = (await runtime.collect(run.id)).find((item) => item.question);
			assert.ok(waiting);
			assert.match(waiting.question!.question, /keyboard/);
			const next = jobs.publish(runtime, run.id, { ...draft, previous: first, content: "Keep focus outlines." });
			await runtime.message(run.id, waiting.id, "Keyboard access requires a visible focus indicator.", [next]);
			await runtime.collect(run.id);
			const combined = await jobs.acceptAndVerify(runtime, run.id, ids, "grep -q 'Keep focus' header.txt");
			assert.ok(combined.verification?.passed);
			return agentResult("completed", "All requests covered.");
		}
		const { objective, acceptance } = run.assignment;
		assert.deepEqual(run.assignment.scope, [objective]);
		let focus = "";
		if (objective === "header.txt") {
			await runtime.ask(run.id, {
				question: "Outline removal hides keyboard focus in the header.",
				recommendation: "Keep visible focus.",
			});
			const pinned = currentInputs(runtime.state.run(run.id));
			assert.equal(pinned[0], job.requirements);
			focus = runtime.state.readArtifact(pinned[1]);
		}
		writeFileSync(join(run.cwd, objective), `${acceptance!.join("\n")}\n${focus}`);
		return agentResult("completed", objective);
	};
	const domain = await factory.delegate(LEAD, {
		profile: "domainLead",
		objective: "Handle all four areas",
		scope: files,
	});
	const [done] = await factory.collect(LEAD);
	assert.equal(done.status, "completed", done.summary);
	assert.equal(done.question, undefined);
	assert.equal(replay().state.children(domain).length, 4);
	await jobs.accept(factory, LEAD, domain);
	const issues = files.flatMap((file) => readFileSync(join(job.cwd, file), "utf8").match(/issue-\d+/g) ?? []);
	assert.deepEqual(
		issues,
		Array.from({ length: 20 }, (_, i) => `issue-${i}`),
	);
	assert.match(readFileSync(join(job.cwd, files[0]), "utf8"), /Keep focus/);
});

test("waiting for a whole batch reacquires a slot only once", { timeout: 5000 }, async (t) => {
	const { factory, host, session } = await fixture(t, [], { maxConcurrentChildren: 1 });
	host.execute = async (runtime, run) => {
		if (run.parent === LEAD) {
			await runtime.dispatch(
				run.id,
				Array.from({ length: 12 }, (_, i) => ({ profile: "scout", objective: `lookup ${i}` })),
			);
			assert.equal((await runtime.collect(run.id)).length, 12);
		}
		return agentResult("completed", "Done");
	};
	const id = await factory.delegate(LEAD, {
		profile: "domainLead",
		workspace: "read",
		objective: "Gather all evidence",
	});
	const [done] = await factory.collect(LEAD);
	assert.equal(done.status, "completed", done.summary);
	const phases = session.getBranch().flatMap((entry) => {
		const change = factoryChange(entry);
		if (change?.kind === "run" && change.value.id === id && change.value.phase) return [change.value.phase];
		return change?.kind === "runUpdate" && change.id === id && change.set.phase ? [change.set.phase] : [];
	});
	assert.deepEqual(phases, ["queued", "running", "waiting", "running"]);
});

test("a new input grant requires a direct parent and a matching job at every level", { timeout: 8000 }, async (t) => {
	const { factory, host } = await fixture(t);
	const draft = { kind: "plan", title: "Scope", summary: "Boundaries", content: "Keep the interface." };
	await jobs.create(factory, { objective: "First" });
	const plan = jobs.publish(factory, LEAD, draft);
	host.execute = async (runtime, run) => {
		if (run.parent === LEAD) {
			await assert.rejects(runtime.delegate(run.id, { profile: LEAD, objective: "Override" }), /reserved/);
			const child = await runtime.delegate(run.id, { profile: "scout", objective: "Check the plan" });
			await runtime.collect(run.id);
			await assert.rejects(runtime.message(run.id, child, "Unassigned", [plan]), /not assigned/);
			await runtime.ask(run.id, { question: child });
			await runtime.message(run.id, child, "Use the shared plan", [plan]);
			const [result] = await runtime.collect(run.id);
			assert.equal(result.status, "completed", result.summary);
		} else {
			await runtime.ask(run.id, { question: "Which plan?" });
			assert.equal(runtime.state.artifactFor(run.id, plan).owner, LEAD);
		}
		return agentResult("completed", "Done");
	};
	const domain = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Check" });
	const [waiting] = await factory.collect(LEAD);
	assert.ok(waiting.question, waiting.summary);
	await assert.rejects(factory.message(LEAD, waiting.question.question, "Skip parent", [plan]), /different parent/);
	await jobs.create(factory, { objective: "Second" });
	const foreign = jobs.publish(factory, LEAD, draft);
	await assert.rejects(factory.message(LEAD, domain, "Wrong plan", [foreign]), /this job only/);
	assert.equal(factory.state.run(domain).grants, undefined);
	await factory.message(LEAD, domain, "Confirmed", [plan]);
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
});
