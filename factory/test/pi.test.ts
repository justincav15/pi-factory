// Exercise actual Pi child sessions against configured offline models.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { childRunner } from "../pi/child-session.ts";
import { projectMessages } from "../pi/context.ts";
import { reportFor } from "../pi/report.ts";
import { fixture as setup } from "./fixture.ts";

async function fixture(t: TestContext) {
	const result = await setup(t);
	for (const profile of Object.values(result.profiles)) {
		profile.model = "faux/faux-1";
		profile.thinking = "off";
	}
	return result;
}

test("projection stays prefix-stable as turns append and preserves evidence", () => {
	const content = "x".repeat(9000);
	const result = (id: string, text = content): Extract<AgentMessage, { role: "toolResult" }> => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	});
	const user: AgentMessage = { role: "user", content, timestamp: 0 };
	const old = result("old");
	const small = result("small", "short");
	const recent = result("recent");
	const messages = [user, old, small, fauxAssistantMessage("one"), recent, fauxAssistantMessage("two"), result("now")];
	const projected = projectMessages(messages);
	assert.deepEqual(projectMessages(messages.slice(0, 4)), projected.slice(0, 4));
	const evidence = [
		{ ...old, toolName: "inspect" },
		{ ...old, isError: true },
		{ ...old, toolName: "ask" },
	];
	assert.equal(projectMessages(evidence), evidence);
	assert.equal(projected[0], user);
	assert.equal(projected[2], small);
	assert.notEqual(projected[4], recent);
	const previous = projected[1];
	assert.ok(previous.role === "toolResult" && previous.content[0].type === "text");
	assert.match(previous.content[0].text, /toolCallId=old/);
	assert.equal(old.content[0].type === "text" && old.content[0].text, content);
});

const submit = (params: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall("submit_result", params), { stopReason: "toolUse" });

test("a child that answers in prose is reminded, then fails instead of completing", async (t) => {
	const { dir, factory, host, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
	faux.setResponses([
		fauxAssistantMessage("Looks fine to me."),
		submit({ status: "completed", summary: "Checked", decisions: ["Skipped docs"], findings: ["No issue"] }),
		fauxAssistantMessage("Still no tool call."),
		fauxAssistantMessage("Again."),
		fauxAssistantMessage("And again."),
	]);
	const reminded = await factory.delegate(LEAD, { profile: "scout", objective: "Check" });
	await factory.collect(LEAD);
	const result = factory.state.run(reminded).result;
	assert.equal(result?.status, "completed", result?.summary);
	assert.deepEqual(result?.findings, ["No issue"]);
	assert.deepEqual(result?.decisions, ["Skipped docs"]);

	const silent = await factory.delegate(LEAD, { profile: "scout", objective: "Check again" });
	await factory.collect(LEAD);
	const failed = factory.state.run(silent).result;
	assert.equal(failed?.status, "failed");
	assert.match(failed?.summary ?? "", /No result was submitted.*And again/s);
});

test("a child retries a transient provider error instead of failing the assignment", async (t) => {
	const { dir, factory, host, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" }),
		submit({ status: "completed", summary: "Recovered" }),
	]);
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Survive" });
	await factory.collect(LEAD);
	assert.equal(factory.state.run(id).result?.status, "completed", factory.state.run(id).result?.summary);
});

test("steering that arrives after a child's last turn reaches it before its result is accepted", async (t) => {
	const { dir, factory, host, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
	// The child has finished its turn and is settling its own children when the parent steers.
	const settle = factory.settle.bind(factory);
	let steered: string | undefined;
	factory.settle = async (actor, signal) => {
		if (actor !== LEAD && !steered) steered = await factory.message(LEAD, actor, "Also check the footer.");
		return settle(actor, signal);
	};
	let followUp = "";
	faux.setResponses([
		submit({ status: "completed", summary: "Header checked" }),
		(ctx) => {
			followUp = JSON.stringify(ctx.messages.at(-1));
			return submit({ status: "completed", summary: "Header and footer checked" });
		},
	]);
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Check header" });
	await factory.collect(LEAD);
	assert.equal(steered, "steered");
	assert.match(followUp, /Also check the footer/);
	assert.equal(factory.state.run(id).result?.summary, "Header and footer checked");
});

test("Pi SDK child uses a fresh trace, the chosen model, scoped tools and one usage record per inference", async (t) => {
	const { dir, factory, host, records, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), true, recordUsage);
	writeFileSync(join(dir, "APPEND_SYSTEM.md"), "Only the root should see this.");
	const job = await jobs.create(factory, { objective: "SDK", requirements: "Follow the request precisely." });
	writeFileSync(join(job.cwd, "AGENTS.md"), "Project convention for greetings.");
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
	const child = await factory.delegate(LEAD, {
		profile: "worker",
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
	const system = getCurrentSystemPrompt(request.messages) ?? "";
	assert.match(system, /You are the worker on a team of agents/);
	assert.equal(system.split("Project convention for greetings.").length - 1, 1);
	assert.doesNotMatch(system, /Only the root should see this|You lead a team/);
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
	await jobs.accept(factory, LEAD, child);
	assert.equal(readFileSync(join(job.cwd, "hello.txt"), "utf8"), "hello\n");
	factory.profiles.scout.model = "nonexistent/not-real";
	const bad = await factory.delegate(LEAD, {
		profile: "scout",
		objective: "Unavailable",
	});
	await factory.collect(LEAD);
	assert.match(factory.state.run(bad).result?.summary ?? "", /Unknown model/);
	assert.equal(records.length, 3);
});

test("a Pi domain lead rejects a patch and integrates its replacement without duplicating usage", async (t) => {
	const { factory, dir, host, records, session, replay, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const supervisor = fauxProvider({ provider: "supervisor", tokensPerSecond: 100000 });
	const worker = fauxProvider({ provider: "implementer", tokensPerSecond: 100000 });
	runtime.registerNativeProvider(supervisor.provider);
	runtime.registerNativeProvider(worker.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
	const job = await jobs.create(factory, { objective: "Delegate to domain" });
	factory.profiles.domainLead.model = "supervisor/faux-1";
	const domain = await factory.delegate(LEAD, {
		profile: "domainLead",
		objective: "Own domain",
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
		() => call("job", { action: "accept", ids: [attempt(1)] }),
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
	await jobs.accept(factory, LEAD, domain);
	assert.equal(readFileSync(join(job.cwd, "module/a"), "utf8"), "nested\n");

	const report = await reportFor(replay().state, session.getBranch(), job.id);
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

test("the cheap tier repairs out-of-scope edits before the parent sees them", async (t) => {
	const { dir, factory, host, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	host.execute = childRunner(dir, new ModelRegistry(runtime), false, recordUsage);
	const job = await jobs.create(factory, { objective: "Repair" });
	const call = (name: string, params: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, params), { stopReason: "toolUse" });
	let repairPrompt = "";
	faux.setResponses([
		call("write", { path: "src/a.txt", content: "a\n" }),
		call("bash", { command: "printf formatted > other.txt" }),
		submit({ status: "completed", summary: "Implemented" }),
		(ctx) => {
			const message = ctx.messages.findLast((item) => item.role === "user");
			const content = message?.content;
			repairPrompt =
				(typeof content === "string" ? content : content?.find((block) => block.type === "text")?.text) ?? "";
			return call("bash", { command: "rm other.txt" });
		},
		submit({ status: "completed", summary: "Reverted" }),
	]);
	const id = await factory.delegate(LEAD, {
		profile: "worker",
		objective: "Edit a",
		scope: ["src"],
	});
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	assert.equal(result.summary, "Reverted");
	assert.match(repairPrompt, /outside your scope: other.txt/);
	assert.deepEqual(factory.state.run(id).candidate?.paths, ["src/a.txt"]);
	await jobs.accept(factory, LEAD, id);
	assert.equal(readFileSync(join(job.cwd, "src/a.txt"), "utf8"), "a\n");
});

test("a key given with --api-key reaches child sessions", async (t) => {
	const { dir, factory, host, recordUsage } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	runtime.registerNativeProvider(faux.provider);
	await runtime.setRuntimeApiKey("faux", "sk-runtime-only");
	// The faux provider has its own auth, so stand in for a provider that reads the runtime key.
	const registry = new ModelRegistry(runtime);
	registry.getApiKeyForProvider = async () => "sk-runtime-only";
	const received = t.mock.method(ModelRuntime.prototype, "setRuntimeApiKey");
	host.execute = childRunner(dir, registry, false, recordUsage);
	faux.setResponses([submit({ status: "completed", summary: "Checked" })]);
	await factory.delegate(LEAD, { profile: "scout", objective: "Check" });
	await factory.collect(LEAD);
	assert.deepEqual(received.mock.calls.at(-1)?.arguments, ["faux", "sk-runtime-only"]);
});
