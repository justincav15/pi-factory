import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { buildReport } from "../core/report.ts";
import { childRunner } from "../pi/child-session.ts";
import { projectMessages } from "../pi/context.ts";
import { fixture } from "./fixture.ts";

test("projection keeps current outputs and messages intact while providing a reference to consumed output", () => {
	const content = "x".repeat(6000);
	const result: AgentMessage = {
		role: "toolResult",
		toolCallId: "id",
		toolName: "read",
		content: [{ type: "text", text: content }],
		isError: false,
		timestamp: 0,
	};
	const user: AgentMessage = { role: "user", content, timestamp: 0 };
	const projected = projectMessages([user, result, fauxAssistantMessage("next"), result]);
	assert.equal(projected[0], user);
	assert.equal(projected[3], result);
	const previous = projected[1];
	assert.ok(previous.role === "toolResult" && previous.content[0].type === "text");
	assert.match(previous.content[0].text, /toolCallId=id/);
	assert.equal(result.content[0].type === "text" && result.content[0].text, content);
});

const submit = (params: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall("submit_result", params), { stopReason: "toolUse" });

test("a child that answers in prose is reminded once, then returns blocked instead of completed", async (t) => {
	const { dir, factory, host } = fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false);
	faux.setResponses([
		fauxAssistantMessage("Looks fine to me."),
		submit({ status: "completed", summary: "Checked", findings: ["No issue"] }),
		fauxAssistantMessage("Still no tool call."),
		fauxAssistantMessage("And again."),
	]);
	const reminded = factory.delegate(LEAD, { profile: "scout", model: "faux/faux-1", objective: "Check" });
	await factory.collect(LEAD);
	const result = factory.state.run(reminded).result;
	assert.equal(result?.status, "completed", result?.summary);
	assert.deepEqual(result?.findings, ["No issue"]);

	const silent = factory.delegate(LEAD, { profile: "scout", model: "faux/faux-1", objective: "Check again" });
	await factory.collect(LEAD);
	const blocked = factory.state.run(silent).result;
	assert.equal(blocked?.status, "blocked");
	assert.match(blocked?.summary ?? "", /No result was submitted.*And again/s);
});

test("a child retries a transient provider error instead of failing the assignment", async (t) => {
	const { dir, factory, host } = fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false);
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" }),
		submit({ status: "completed", summary: "Recovered" }),
	]);
	const id = factory.delegate(LEAD, { profile: "scout", model: "faux/faux-1", objective: "Survive" });
	await factory.collect(LEAD);
	assert.equal(factory.state.run(id).result?.status, "completed", factory.state.run(id).result?.summary);
});

test("Pi SDK child uses a fresh trace, the chosen model, scoped tools and one usage record per inference", async (t) => {
	const { dir, factory, host, records } = fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false);
	const job = jobs.create(factory, { objective: "SDK", requirements: "Follow the request precisely." });
	const plan = jobs.publish(factory, LEAD, {
		kind: "plan",
		title: "Contract",
		content: "Use hello.txt",
		summary: "Implement",
	});
	let request: TranscriptContext | undefined;
	faux.setResponses([
		(ctx) => {
			request = ctx;
			return fauxAssistantMessage(fauxToolCall("write", { path: "hello.txt", content: "hello\n" }), {
				stopReason: "toolUse",
			});
		},
		fauxAssistantMessage(fauxToolCall("job", { action: "verify", command: "grep -q hello hello.txt" }), {
			stopReason: "toolUse",
		}),
		submit({ status: "completed", summary: "Implemented" }),
	]);
	const child = factory.delegate(LEAD, {
		profile: "worker",
		model: "faux/faux-1",
		thinking: "off",
		objective: "Write file",
		scope: ["hello.txt"],
		decisions: ["One greeting per line."],
		references: ["example.txt"],
		acceptance: ["Ends with a newline."],
		escalateIf: ["A greeting already exists."],
		inputs: [plan],
	});
	const [summary] = await factory.collect(LEAD);
	const run = factory.state.run(child);
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.ok(request);
	const prompt = request.messages.find((message) => message.role === "user")?.content;
	const text = typeof prompt === "string" ? prompt : prompt?.find((block) => block.type === "text")?.text;
	assert.ok(text);
	assert.ok(text.includes("Use hello.txt"));
	assert.ok(text.includes("One greeting per line."));
	assert.ok(text.includes("example.txt"));
	assert.ok(text.includes("Ends with a newline."));
	assert.ok(text.includes("A greeting already exists."));
	assert.ok(text.includes("Follow the request precisely."));
	const tools = request.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []));
	assert.ok(tools.some((tool) => tool.name === "write"));
	assert.ok(!tools.some((tool) => tool.name === "delegate"));
	assert.ok(run.trace && existsSync(run.trace));
	assert.ok(run.check?.passed, JSON.stringify(run.result));
	assert.deepEqual(summary.verification, { passed: true, evidence: run.check.evidence });
	assert.equal(records.length, 3);
	assert.ok(records.every((r) => r.note === child));
	assert.ok(!existsSync(join(job.cwd, "hello.txt")));
	jobs.accept(factory, LEAD, child);
	assert.equal(readFileSync(join(job.cwd, "hello.txt"), "utf8"), "hello\n");
	const bad = factory.delegate(LEAD, { profile: "scout", model: "nonexistent/not-real", objective: "Unavailable" });
	await factory.collect(LEAD);
	assert.match(factory.state.run(bad).result?.summary ?? "", /Unknown model/);
	assert.equal(records.length, 3);
});

test("a Pi domain lead rejects a patch and integrates its replacement without duplicating usage", async (t) => {
	const { factory, dir, host, records, session, replay } = fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const supervisor = fauxProvider({ provider: "supervisor", tokensPerSecond: 100000 });
	const worker = fauxProvider({ provider: "implementer", tokensPerSecond: 100000 });
	runtime.registerNativeProvider(supervisor.provider);
	runtime.registerNativeProvider(worker.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false);
	const job = jobs.create(factory, { objective: "Delegate to domain" });
	const domain = factory.delegate(LEAD, {
		profile: "domainLead",
		objective: "Own domain",
		model: "supervisor/faux-1",
		thinking: "off",
		scope: ["module"],
	});
	const call = (name: string, params: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, params), { stopReason: "toolUse" });
	factory.profiles.worker.model = "implementer/faux-1";
	factory.profiles.worker.thinking = "off";
	const assignment = {
		profile: "worker",
		objective: "Implement",
		scope: ["module/a"],
		decisions: ["Write a single line."],
		acceptance: ["Line ends in a newline."],
	};
	const attempt = (index: number) => factory.state.children(domain)[index].id;
	supervisor.setResponses([
		call("delegate", { assignments: [assignment] }),
		call("await_results", {}),
		() => call("job", { action: "reject", id: attempt(0), reason: "Missing newline" }),
		() =>
			call("delegate", {
				assignments: [{ ...assignment, reassigns: attempt(0), decisions: ["Include a trailing newline."] }],
			}),
		call("await_results", {}),
		() => call("job", { action: "accept", id: attempt(1) }),
		submit({ status: "completed", summary: "Domain complete" }),
	]);
	worker.setResponses([
		call("write", { path: "module/a", content: "nested" }),
		submit({ status: "completed", summary: "First attempt" }),
		call("write", { path: "module/a", content: "nested\n" }),
		submit({ status: "completed", summary: "Implemented" }),
	]);
	const [outcome] = await factory.collect(LEAD);
	assert.equal(outcome.status, "completed", outcome.summary);
	const [first, nested] = factory.state.children(domain);
	assert.equal(first.rejection, "Missing newline");
	assert.equal(nested.assignment.reassigns, first.id);
	assert.deepEqual(nested.assignment.decisions, ["Include a trailing newline."]);
	assert.equal(nested.profile.model, "implementer/faux-1");
	assert.ok(nested.integrated, nested.result?.summary);
	assert.equal(records.filter((r) => r.note === domain).length, 7);
	assert.equal(records.filter((r) => r.note === nested.id).length, 2);
	assert.equal(records.length, 11);
	assert.ok(!existsSync(join(job.cwd, "module/a")));
	jobs.accept(factory, LEAD, domain);
	assert.equal(readFileSync(join(job.cwd, "module/a"), "utf8"), "nested\n");

	const report = buildReport(replay().state, session.getBranch(), job.id);
	assert.equal(
		report.delegatedTokens,
		records.reduce((sum, record) => sum + record.usage.totalTokens, 0),
	);
	assert.equal(report.agents.length, 3);
	assert.equal(report.patches.rejected, 1);
	assert.equal(report.reassignments, 1);
	assert.equal(report.agents[1].parent, domain);
	assert.equal(report.patches.accepted, 2);
});
