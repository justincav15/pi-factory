// Reports reconstruct usage from the selected Pi branch. They do not generate model messages.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { exportMetrics } from "../core/report.ts";
import { formatReport, measureLead, reportFor } from "../pi/report.ts";
import { fixture } from "./fixture.ts";

function reply(tokens: number, action?: string) {
	const message = action
		? fauxAssistantMessage(fauxToolCall("job", { action }), { stopReason: "toolUse" })
		: fauxAssistantMessage("Answer");
	return {
		...message,
		durationMs: 100,
		usage: {
			...message.usage,
			cacheRead: tokens,
			totalTokens: tokens,
			cost: { ...message.usage.cost, total: tokens / 100 },
		},
	};
}

test("job selection attributes lead requests to the destination and leaves running children with the original job", async (t) => {
	const { factory, host, session, replay, recordUsage } = await fixture(t);
	host.execute = async (runtime, run) => {
		const { usage } = reply(50);
		runtime.state.addUsage(run.id, usage.totalTokens, usage.cost.total);
		recordUsage({ kind: "subagent", provider: "faux", model: "faux-1", note: run.id, usage });
		return agentResult("completed", "Found the entry point.");
	};
	session.appendMessage(reply(1)); // Planning before either job.
	session.appendMessage(reply(10, "create"));
	const first = await jobs.create(factory, { objective: "First" });
	await factory.delegate(LEAD, { profile: "scout", objective: "Locate code" });
	session.appendMessage(reply(20, "create"));
	const second = await jobs.create(factory, { objective: "Second" });
	await factory.collect(LEAD);
	session.appendMessage(reply(30, "select"));
	factory.state.selectJob(first.id);
	session.appendCompaction("Summary", null, 30, undefined, false, reply(10).usage);
	session.appendMessage(reply(100, "leave"));
	factory.state.selectJob();
	session.appendMessage(reply(200));

	const entries = session.getBranch();
	const state = replay().state;
	const firstReport = await reportFor(state, entries, first.id);
	assert.equal(firstReport.lead.tokens, 150);
	assert.equal(firstReport.lead.peakContextTokens, 100);
	assert.equal(firstReport.lead.inferenceMs, 300);
	assert.equal(firstReport.lead.turns, 3);
	assert.equal(firstReport.lead.turnsAfterDelegation, 2);
	assert.deepEqual(firstReport.profiles.scout, { tokens: 50, cost: 0.5 });
	assert.equal(firstReport.tokens, 200);
	assert.equal(firstReport.cost, 2);
	assert.equal(firstReport.delegatedTokenShare, 0.25);
	assert.equal(firstReport.delegatedCost, 0.5);
	assert.match(formatReport(firstReport), /└─ scout/);
	const secondReport = await reportFor(state, entries, second.id);
	assert.equal(secondReport.tokens, 20);
	assert.equal(secondReport.lead.turnsAfterDelegation, 0);
	assert.equal(secondReport.agents.length, 0);
	const all = await reportFor(state, entries);
	assert.equal(all.tokens, 421);
	assert.equal(all.lead.peakContextTokens, 200);
	assert.equal(all.agents.length, 1);
	assert.equal(all.verification, undefined);
});

test("verification reflects the current worktree and a committed job includes its final reply only", async (t) => {
	const { factory, session } = await fixture(t);
	const job = await jobs.create(factory, { objective: "Verify" });
	const report = () => reportFor(factory.state, session.getBranch(), job.id);
	assert.equal((await report()).verification?.status, "not verified");
	await jobs.verify(factory, LEAD, "false");
	assert.equal((await report()).verification?.status, "failed");
	const passed = await jobs.verify(factory, LEAD, "true");
	assert.equal((await report()).verification?.status, "passed");
	assert.equal((await report()).verification?.evidence, passed.evidence);
	writeFileSync(join(job.cwd, "change"), "new");
	assert.equal((await report()).verification?.status, "stale");
	await jobs.verify(factory, LEAD, "test -f change");
	session.appendMessage(reply(10, "finish"));
	await jobs.finish(factory);
	session.appendMessage(reply(20));
	const finished = await report();
	assert.equal(finished.tokens, 30);
	assert.equal(finished.verification?.status, "passed");
	session.appendMessage({ role: "user", content: "Different question", timestamp: Date.now() });
	session.appendMessage(reply(40));
	assert.deepEqual(await report(), finished);
	assert.equal((await reportFor(factory.state, session.getBranch())).tokens, 70);
	session.appendMessage(reply(50, "reopen"));
	await jobs.reopen(factory, job.id);
	assert.equal((await report()).tokens, 80);
	assert.equal((await report()).verification?.status, "not verified");
});

test("an empty report and paged agent trees remain readable without token or timing data", async (t) => {
	const { factory, session } = await fixture(t);
	const report = () => reportFor(factory.state, session.getBranch());
	assert.equal((await report()).elapsedMs, null);
	assert.equal((await report()).delegatedTokenShare, null);
	assert.match(formatReport(await report()), /Peak lead context n\/a/);
	for (let i = 0; i < 17; i++) await factory.delegate(LEAD, { profile: "scout", objective: String(i) });
	await factory.collect(LEAD);
	const all = await report();
	const page = formatReport(all);
	assert.match(page, /Page 1\/2 · \/report session 2/);
	assert.ok(!page.includes(all.agents[16].id));
	assert.ok(formatReport(all, 2).includes(all.agents[16].id));
	assert.throws(() => formatReport(all, 3), /2 page/);
});

test("session costs retain planning, failed attempts and shared lead usage exactly once", async (t) => {
	const { factory, host, session, recordUsage, replay } = await fixture(t, [], {
		live: true,
		maxConcurrentChildren: 1,
	});
	const item = await factory.work.apply({ action: "create", request: "Implement the public interface" });
	session.appendMessage(reply(100));
	host.execute = async (f, r) => {
		const { usage } = reply(50);
		f.state.addUsage(r.id, usage.cacheRead, usage.cost.total);
		recordUsage({ kind: "subagent", provider: "faux", model: "faux-1", note: r.id, usage });
		if (r.assignment.profile === "scout") return agentResult("failed", "Not found");
		if (r.assignment.workspace === "read") {
			assert.ok(!r.profile.capabilities.includes("edit"));
			const scout = await f.delegate(r.id, { profile: "scout", objective: "Locate interface" });
			await f.collect(r.id);
			assert.equal(f.state.run(scout).result?.status, "failed");
			const plan = jobs.publish(f, r.id, {
				kind: "plan",
				title: "Kickoff",
				summary: "Add one method",
				content: "Use existing naming and test it.",
			});
			return agentResult("completed", plan);
		}
		assert.equal(r.assignment.profile, "worker");
		assert.match(f.state.readArtifact(r.assignment.inputs.at(-1)!), /existing naming/);
		writeFileSync(join(r.cwd, "interface"), "Implemented");
		return agentResult("completed", "Done");
	};
	const planner = await factory.delegate(
		LEAD,
		{ profile: "domainLead", workspace: "read", objective: "Plan" },
		{ work: item.id },
	);
	const [plan] = await factory.collect(LEAD);
	assert.equal(plan.status, "completed", plan.summary);
	const job = await jobs.create(factory, { objective: "Interface" });
	await factory.work.apply({ action: "update", id: item.id, jobId: job.id });
	const worker = await factory.delegate(
		LEAD,
		{ profile: "worker", objective: "Implement", inputs: [plan.summary] },
		{ work: item.id },
	);
	assert.notEqual(planner, worker);
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	await jobs.acceptAndVerify(factory, LEAD, [worker], "test -s interface");
	await jobs.finish(factory);
	session.appendCompaction("Done", null, 12, undefined, false, reply(25).usage);
	const state = replay().state;
	const entries = session.getBranch();
	const all = await reportFor(state, entries);
	const scoped = await reportFor(state, entries, job.id);
	assert.equal(all.verifiedJobs, 1);
	assert.equal(all.verifiedOutcomes, 1);
	assert.equal(all.costPerVerifiedOutcome, 2.75);
	assert.match(formatReport(all), /1 verified task · \$2\.75.*per verified task/);
	assert.equal(all.readOnlyCost, 1);
	assert.equal(all.failedCost, 0.5);
	assert.equal(all.usage.cacheRead, 275);
	assert.equal(all.usage.compactions, 1);
	assert.equal(scoped.cost, 1.5);
	assert.equal(scoped.usage.cacheRead, 150);
	assert.equal(scoped.lead.cost, 0);
	assert.equal(scoped.agents.length, 3);
	assert.equal(scoped.sharedLead, true);
});

test("first checks, review findings, replacements and decision latency survive replay without exposing content", async (t) => {
	const { factory, session, host, replay, recordUsage } = await fixture(t, [], { live: true });
	const { work } = factory;
	const job = await jobs.create(factory, { objective: "private-brief" });
	const item = work.create({ request: "private-request", jobId: job.id });
	const decision = work.raise({ question: "private-question", supportingEvidence: [item.request] }, [item.id]);
	await work.answer(decision.id, "private-answer");
	host.execute = async (f, r) => {
		const { usage } = reply(10);
		f.state.addUsage(r.id, 10, usage.cost.total);
		recordUsage({ kind: "subagent", provider: "faux", model: "faux-1", note: r.id, usage });
		return { ...agentResult("completed", "private-summary"), findings: ["private-finding"] };
	};
	const review = await factory.delegate(
		LEAD,
		{ profile: "reviewer", objective: "private-review", inputs: [item.request] },
		{ work: item.id },
	);
	await factory.collect(LEAD);
	const redo = await factory.delegate(
		LEAD,
		{ profile: "scout", objective: "private-retry", reassigns: review },
		{ work: item.id },
	);
	await factory.collect(LEAD);
	await jobs.verify(factory, LEAD, "false # private-check");
	await jobs.verify(factory, LEAD, "true");
	await work.amend(item.id, { request: "private-amendment" });
	await jobs.verify(factory, LEAD, "true");
	const branch = session.getBranch();
	const restored = replay().state;
	const report = await reportFor(restored, branch);
	assert.equal(report.metrics.firstPassed, 1);
	assert.equal(report.metrics.firstChecks, 2);
	assert.equal(report.metrics.checks, 3);
	assert.equal(report.metrics.reviews, 1);
	assert.equal(report.metrics.findings, 1);
	assert.equal(report.metrics.failuresAfterReview, 1);
	assert.equal(report.metrics.reworkCost, 0.1);
	assert.equal(report.metrics.decisionMs, restored.decision(decision.id).resolvedAt! - decision.created);
	assert.ok(report.metrics.verificationMs !== null);
	assert.equal(report.agents.find((a) => a.id === redo)?.reassigns, review);
	const data = exportMetrics(restored, measureLead(branch, undefined, Date.now(), restored));
	assert.equal(data.checks.length, 3);
	assert.equal(data.agents.find((a) => a.id === review)?.review, true);
	assert.ok(data.agents.find((a) => a.id === review)?.inputs.includes(item.request));
	assert.equal(data.decisions[0].supportingEvidence?.[0], item.request);
	assert.notEqual(data.decisions[0].evidence, item.request);
	assert.doesNotMatch(JSON.stringify(data), /private-|command|summary|branch/);
	assert.match(formatReport(report), /1\/2 job revisions/);
});

test("unpriced token usage cannot present a verified outcome as free", async (t) => {
	const { factory, session } = await fixture(t, [], { live: true });
	const item = factory.work.create({ request: "Investigate" });
	const evidence = jobs.publish(factory, LEAD, {
		kind: "report",
		title: "Found",
		summary: "Answer",
		content: "Proof",
	});
	await factory.work.apply({ action: "complete", id: item.id, evidence });
	const unpriced = reply(10);
	unpriced.usage.cost.total = 0;
	session.appendMessage(unpriced);
	const report = await reportFor(factory.state, session.getBranch());
	assert.equal(report.verifiedOutcomes, 1);
	assert.equal(report.costPerVerifiedOutcome, null);
	assert.equal(report.metrics.pricing, "unavailable");
	assert.match(formatReport(report), /Pricing unavailable/);
	session.appendMessage(reply(20));
	const partial = await reportFor(factory.state, session.getBranch());
	assert.equal(partial.metrics.pricing, "partial");
	assert.equal(partial.cost, 0.2);
	assert.equal(partial.costPerVerifiedOutcome, null);
});
