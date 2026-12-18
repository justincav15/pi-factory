import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { inspect, summarizeRun } from "../core/views.ts";
import { buildTools } from "../pi/tools.ts";
import { fixture } from "./fixture.ts";

test("read-only plan reviews keep the original input and become stale when it changes", async (t) => {
	const { factory, cwd } = await fixture(t);
	const initialPlan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "Sequence",
		content: "Plan A",
		summary: "first",
	});
	const review = await factory.delegate(LEAD, {
		profile: "reviewer",
		objective: "Assess the plan",
		inputs: [initialPlan],
	});
	const reviewRun = factory.state.run(review);
	assert.equal(reviewRun.cwd, cwd);
	assert.equal(reviewRun.base, undefined);
	const names = buildTools(() => factory, reviewRun.id, reviewRun.profile).map((t) => t.name);
	for (const name of ["bash", "write", "edit", "delegate", "message"]) assert.ok(!names.includes(name));
	await factory.collect(LEAD);
	const revisedPlan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "Sequence",
		content: "Plan B",
		summary: "second",
		previous: initialPlan,
	});
	assert.equal(factory.state.readArtifact(initialPlan), "Plan A");
	assert.equal(factory.state.readArtifact(revisedPlan), "Plan B");
	assert.deepEqual(summarizeRun(factory.state, reviewRun).stale, [initialPlan]);
	assert.throws(
		() =>
			jobs.publish(factory, LEAD, {
				kind: "plan",
				title: "Sequence",
				content: "Plan C",
				summary: "third",
				previous: initialPlan,
			}),
		/latest/,
	);
	await assert.rejects(
		async () => await factory.delegate(LEAD, { profile: "reviewer", objective: "Edit", workspace: "edit" }),
		/cannot edit/,
	);
	assert.throws(() => inspect(factory.state, review, revisedPlan), /not assigned/);
	writeFileSync(factory.state.artifact(initialPlan).reference, "tampered");
	assert.throws(() => factory.state.readArtifact(initialPlan), /integrity/);
});

test("review tests see the candidate revision and cannot change the candidate", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Test in snapshot" });
	const worker = await factory.delegate(LEAD, { profile: "worker", objective: "code.txt" });
	await factory.collect(LEAD);
	const run = factory.state.run(worker);
	const patch = run.result?.artifacts.find((key) => factory.state.artifact(key).kind === "patch");
	assert.ok(patch);
	host.execute = async (runtime, reviewer) => {
		const check = await jobs.verify(runtime, reviewer.id, "test -f code.txt");
		writeFileSync(join(reviewer.cwd, "code.txt"), "reviewer");
		return agentResult(check.passed ? "completed" : "failed", "Reviewed.");
	};
	const review = await factory.delegate(LEAD, {
		profile: "reviewer",
		objective: "Test",
		workspace: "snapshot",
		inputs: [patch],
	});
	await factory.collect(LEAD);
	assert.ok(factory.state.run(review).check?.passed);
	assert.equal(factory.state.run(review).candidate, undefined);
	assert.ok(!existsSync(join(job.cwd, "code.txt")));
	await jobs.accept(factory, LEAD, worker);
	assert.equal(readFileSync(join(job.cwd, "code.txt"), "utf8"), `${worker}  \n`);
});

test("a lead can pin its combined changes for review before finishing", async (t) => {
	const { factory, host } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Review direct work" });
	const file = join(job.cwd, "example.txt");
	writeFileSync(file, "version 1\n");
	const first = await jobs.snapshot(factory, LEAD);
	writeFileSync(file, "version 2\n");
	const second = await jobs.snapshot(factory, LEAD, { title: "Revision", previous: first.ref });
	assert.notEqual(first.tree, second.tree);
	host.execute = async (_factory, run) => agentResult("completed", readFileSync(join(run.cwd, "example.txt"), "utf8"));
	await factory.delegate(LEAD, {
		profile: "reviewer",
		objective: "Inspect first version",
		workspace: "snapshot",
		inputs: [first.ref],
	});
	const [result] = await factory.collect(LEAD);
	assert.equal(result.summary, "version 1\n");
	assert.deepEqual(result.stale, [first.ref]);
	assert.equal(readFileSync(file, "utf8"), "version 2\n");
});

test("a domain lead can pass on only the artifacts it can inspect", async (t) => {
	const { factory } = await fixture(t);
	const plan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "Private plan",
		summary: "Draft",
		content: "Draft",
	});
	const domain = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Research" });
	const assignment = { profile: "scout", objective: "Read plan", inputs: [plan] };
	assert.throws(() => inspect(factory.state, domain, plan), /not assigned/);
	await assert.rejects(async () => factory.delegate(domain, assignment), /not assigned/);
	assert.throws(
		() =>
			jobs.publish(factory, domain, {
				kind: "note",
				title: "Follow-up",
				summary: "Note",
				content: "Note",
				inputs: [plan],
			}),
		/not assigned/,
	);
	const authorized = await factory.delegate(LEAD, { ...assignment, profile: "domainLead", workspace: "read" });
	const scout = await factory.delegate(authorized, assignment);
	assert.equal(factory.state.artifactFor(scout, plan).title, "Private plan");
	await factory.collect(LEAD);
});

test("snapshot review rejects patch text without a recorded Git tree", async (t) => {
	const { factory } = await fixture(t);
	await jobs.create(factory, { objective: "Reproduce a change" });
	const text = jobs.publish(factory, LEAD, { kind: "patch", title: "Proposal", content: "diff", summary: "Draft" });
	await assert.rejects(
		async () =>
			await factory.delegate(LEAD, {
				profile: "reviewer",
				workspace: "snapshot",
				objective: "Run tests",
				inputs: [text],
			}),
		/no Git tree/,
	);
	assert.equal(factory.state.runs.size, 0);
});
