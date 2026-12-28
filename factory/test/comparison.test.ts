// Compare optional handoffs on the same scripted task. Faux usage tests accounting, never real pricing or quality.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { childRunner } from "../pi/child-session.ts";
import { reportFor } from "../pi/report.ts";
import { fixture } from "./fixture.ts";

const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const done = tool("submit_result", { status: "completed", summary: "Complete" });

test("direct delegation, a fresh kickoff and optional independent review produce the same verified tree", async (t) => {
	const trees = new Set<string>();
	for (const strategy of ["worker", "plan", "review"]) {
		const { factory, host, dir, profiles, session, recordUsage, records } = await fixture(t, [], { live: true });
		for (const profile of Object.values(profiles)) {
			profile.model = "faux/faux-1";
			profile.thinking = "off";
		}
		const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
		const faux = fauxProvider({ tokensPerSecond: 100000 });
		runtime.registerNativeProvider(faux.provider);
		host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
		const objective = "Write hello to greeting.txt";
		const work = await factory.work.apply({ action: "create", request: objective });
		const inputs: string[] = [];
		if (strategy !== "worker") {
			faux.setResponses([
				tool("job", { action: "publish", kind: "plan", title: "Kickoff", content: "Use a trailing newline." }),
				done,
			]);
			const planner = await factory.delegate(
				LEAD,
				{ profile: "domainLead", workspace: "read", objective: "Publish the plan" },
				{ work: work.id },
			);
			const [plan] = await factory.collect(LEAD);
			assert.equal(plan.status, "completed", plan.summary);
			const ref = factory.state.artifactsOwnedBy(planner).find((id) => factory.state.artifact(id).kind === "plan");
			assert.ok(ref);
			inputs.push(ref);
			if (strategy === "review") {
				faux.setResponses([done]);
				await factory.delegate(
					LEAD,
					{ profile: "reviewer", workspace: "read", objective: "Check the plan", inputs },
					{ work: work.id },
				);
				const [review] = await factory.collect(LEAD);
				assert.equal(review.status, "completed", review.summary);
			}
		}
		const job = await jobs.create(factory, { objective });
		await factory.work.apply({ action: "update", id: work.id, jobId: job.id });
		faux.setResponses([
			(ctx) => {
				const kickoff = JSON.stringify(ctx.messages);
				if (inputs.length) assert.match(kickoff, /Use a trailing newline/);
				assert.doesNotMatch(kickoff, /Publish the plan|Check the plan/);
				return tool("write", { path: "greeting.txt", content: "hello\n" });
			},
			done,
		]);
		const run = await factory.delegate(
			LEAD,
			{ profile: "worker", objective, inputs, scope: ["greeting.txt"] },
			{ work: work.id },
		);
		const [result] = await factory.collect(LEAD);
		assert.equal(result.status, "completed", result.summary);
		const accepted = await jobs.acceptAndVerify(factory, LEAD, [run], "grep -qx hello greeting.txt");
		assert.ok(accepted.verification?.passed);
		trees.add(accepted.verification.tree);
		await jobs.finish(factory);
		const report = await reportFor(factory.state, session.getBranch());
		assert.equal(report.verifiedOutcomes, 1);
		assert.equal(report.metrics.firstChecks, 1);
		assert.equal(report.metrics.firstPassed, 1);
		assert.equal(report.metrics.reviews, strategy === "review" ? 1 : 0);
		assert.equal(report.agents.length, { worker: 1, plan: 2, review: 3 }[strategy]);
		assert.equal(
			report.tokens,
			records.reduce((n, r) => n + r.usage.totalTokens, 0),
		);
		t.diagnostic(
			JSON.stringify({
				strategy,
				childCalls: records.length,
				childTokens: report.delegatedTokens,
				queueMs: report.queueMs,
				cacheRead: report.usage.cacheRead,
				verified: report.verifiedOutcomes,
				reviews: report.metrics.reviews,
				leadTurns: report.lead.turns,
				verificationMs: report.metrics.verificationMs,
				replacements: report.reassignments,
			}),
		);
	}
	assert.equal(trees.size, 1);
});
