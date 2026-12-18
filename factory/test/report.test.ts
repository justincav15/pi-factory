// Reports reconstruct usage from the selected Pi branch. They do not generate model messages.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { formatReport, reportFor } from "../pi/report.ts";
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
