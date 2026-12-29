// Exercise the pinned launcher and terminal modes in an isolated home.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { type Change, FACTORY_ENTRY, WORK_ENTRY } from "../core/contracts.ts";
import type { FactoryReport } from "../core/report.ts";
import { REPORT_ENTRY } from "../pi/report.ts";
import { git, head } from "../workspace/git.ts";

async function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	await git(cwd, ["init", "-q"]);
	await git(cwd, ["config", "user.name", "Factory test"]);
	await git(cwd, ["config", "user.email", "test@example.org"]);
	await git(cwd, ["commit", "--allow-empty", "-qm", "initial"]);
	writeFileSync(
		join(agentDir, "factory.json"),
		JSON.stringify({
			profiles: {
				lead: { model: "faux/faux-1", thinking: "off" },
				scout: { model: "faux/faux-1", thinking: "off" },
				worker: { model: "faux/faux-1", thinking: "off" },
			},
		}),
	);
	function invoke(mode: string, ...args: string[]) {
		const result = spawnSync(
			resolve(import.meta.dirname, "../../bin/pi-factory"),
			[
				"--agent-dir",
				agentDir,
				"--offline",
				"--no-skills",
				"-e",
				join(import.meta.dirname, "provider.ts"),
				...args,
				"-p",
				"Factory smoke test",
			],
			{
				cwd,
				encoding: "utf8",
				timeout: 60000,
				env: { PATH: process.env.PATH, HOME: dir, FACTORY_TEST_CASE: mode },
				maxBuffer: 8 * 1024 * 1024,
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		return result;
	}
	function json(mode: string) {
		return invoke(mode, "--mode", "json")
			.stdout.trim()
			.split("\n")
			.map(
				(line) =>
					JSON.parse(line) as {
						type: string;
						isError?: boolean;
						entry?: { customType?: string; data?: unknown; kind?: string };
						message?: { role: string; content: { text?: string }[]; usage?: { totalTokens: number } };
					},
			);
	}
	return { cwd, invoke, json, agentDir, dir };
}

test("launcher honors agent-dir, routes real Pi writes into a task worktree, emits clean JSON and resumes", async (t) => {
	const { cwd, invoke, json } = await setup(t);
	const initial = await head(cwd);
	const events = json("direct");
	assert.equal(events[0].type, "session");
	assert.equal(events.at(-1)?.type, "agent_settled");
	assert.equal(events.filter((e) => e.type === "tool_execution_end" && e.isError).length, 0);
	const changes = events.filter((e) => e.entry?.customType === FACTORY_ENTRY).map((e) => e.entry?.data as Change);
	const job = changes.findLast((c) => c.kind === "job");
	assert.ok(job?.kind === "job" && job.value.commit && job.value.check?.passed);
	assert.equal(await head(cwd), initial);
	assert.ok(!existsSync(join(cwd, "smoke.txt")));
	assert.equal(await git(cwd, ["show", `${job.value.commit}:smoke.txt`]), "factory works");
	const reports = events.filter((event) => event.entry?.customType === REPORT_ENTRY);
	assert.equal(reports.length, 1);
	const report = reports[0].entry?.data as FactoryReport;
	assert.equal(report.job?.commit, job.value.commit);
	assert.equal(report.verification?.status, "passed");
	assert.deepEqual(report.lead.models, ["faux/faux-1"]);
	assert.ok(report.lead.tokens > 0);
	const leadTokens = events
		.filter((event) => event.type === "message_end" && event.message?.role === "assistant")
		.reduce((sum, event) => sum + (event.message?.usage?.totalTokens ?? 0), 0);
	assert.equal(report.tokens, leadTokens);
	assert.equal(report.agents.length, 0);
	const resumed = invoke("resume", "--continue");
	assert.match(resumed.stdout, /Resumed factory branch/);
	assert.doesNotMatch(resumed.stderr, /Peak lead context/);
});

test("a one-shot run drains detached work, wakes the parent once and charges child usage once", async (t) => {
	const { json } = await setup(t);
	const events = json("delegate");
	assert.equal(events.filter((e) => e.entry?.kind === "subagent").length, 1);
	assert.equal(events.filter((e) => e.entry?.customType === "factory.results").length, 1);
	assert.equal(events.filter((e) => e.type === "agent_settled").length, 1);
	const reply = events.findLast((e) => e.type === "message_end" && e.message?.role === "assistant");
	assert.equal(reply?.message?.content[0].text, "Collected scout reply.");
});

test("without a user, the root's questions and Git initialization fall back to its own decision", async (t) => {
	const { invoke } = await setup(t);
	assert.equal(invoke("ask").stdout.trim(), "Decided without the user.");
});

test("print sends the job report to stderr and keeps stdout usable in scripts", async (t) => {
	const { invoke } = await setup(t);
	const { stdout, stderr } = invoke("direct");
	assert.equal(stdout.trim(), "Factory direct reply.");
	assert.match(stderr, /Peak lead context/);
	assert.match(stderr, /Verification passed/);
	assert.doesNotMatch(stderr, /Reassignments|Patches|Delegated/);
});

test("Pi package commands after --agent-dir skip Factory configuration", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "factory-list-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "factory.json"), JSON.stringify({ unknown: true }));
	const result = spawnSync(resolve(import.meta.dirname, "../../bin/pi-factory"), ["--agent-dir", dir, "list"], {
		cwd: dir,
		encoding: "utf8",
		timeout: 60000,
		env: { PATH: process.env.PATH, HOME: dir },
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /No packages installed/);
});

test("launcher help exposes the browser and rejects invalid ports before opening a chat", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "factory-help-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agent = join(dir, "agent");
	const run = (...args: string[]) =>
		spawnSync(resolve(import.meta.dirname, "../../bin/pi-factory"), ["--agent-dir", agent, ...args], {
			cwd: dir,
			encoding: "utf8",
			timeout: 15000,
			env: { PATH: process.env.PATH, HOME: dir, PI_NO_LOCAL_LLM: "1" },
		});
	const help = run("--help");
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /pi-factory ui --continue/);
	assert.match(help.stdout, /pi-factory memory --help/);
	assert.match(help.stdout, /--factory-foreground/);
	const browser = run("ui", "--help");
	assert.equal(browser.status, 0, browser.stderr);
	assert.match(browser.stdout, /--no-memory/);
	// A malformed invocation must fail before reading settings or changing a resumed chat.
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "factory.json"), "private-value");
	const invalid = run("ui", "--continue", "--no-memory", "--port", "65536");
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /65535 for --port/);
	assert.doesNotMatch(invalid.stderr, /SyntaxError|RangeError|node:/);
	const fallback = run("-h");
	assert.equal(fallback.status, 0, fallback.stderr);
	assert.match(fallback.stdout, /pi-factory ui --continue/);
	assert.match(fallback.stdout, /Usage:/);
	for (const result of [fallback, run("ui"), run("--print", "hello")]) {
		if (result !== fallback) assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Invalid JSON in .*factory\.json/);
		assert.doesNotMatch(result.stderr, /private-value|SyntaxError|node:/);
	}
});

test("missing optional memory commands stop before launching a chat", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "factory-alone-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "factory");
	mkdirSync(path);
	// Memory commands dispatch before the launcher loads Factory configuration.
	copyFileSync(join(import.meta.dirname, "../launch.mjs"), join(path, "launch.mjs"));
	for (const prefix of [[], ["--agent-dir", root]]) {
		const result = spawnSync(
			process.execPath,
			[join(path, "launch.mjs"), ...prefix, "memory", "remember", "note", "private example"],
			{
				cwd: root,
				encoding: "utf8",
				env: { HOME: root, PATH: process.env.PATH },
			},
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Pi Memory is unavailable/);
		assert.doesNotMatch(result.stderr + result.stdout, /private example/);
	}
});

function rpc({ cwd, dir, agentDir }: Awaited<ReturnType<typeof setup>>, mode: string, ...flags: string[]) {
	const child = spawn(
		resolve(import.meta.dirname, "../../bin/pi-factory"),
		[
			"--agent-dir",
			agentDir,
			"--offline",
			"--no-skills",
			"-e",
			join(import.meta.dirname, "provider.ts"),
			"--mode",
			"rpc",
			...flags,
		],
		{ cwd, env: { PATH: process.env.PATH, HOME: dir, FACTORY_TEST_CASE: mode } },
	);
	const stderr: string[] = [];
	child.stderr.on("data", (data) => stderr.push(String(data)));
	const prompt = (message: string) =>
		child.stdin.write(`${JSON.stringify({ type: "prompt", message, streamingBehavior: "followUp" })}\n`);
	const timer = setTimeout(() => child.kill(), 15000);
	async function* events() {
		try {
			for await (const line of createInterface({ input: child.stdout })) {
				const event = JSON.parse(line);
				if (event.type === "response" && !event.success) assert.fail(event.error);
				if (event.type === "tool_execution_end" && event.isError) assert.fail(JSON.stringify(event.result));
				yield event;
			}
		} finally {
			clearTimeout(timer);
			child.stdin.end();
			child.kill();
		}
	}
	return {
		events: events(),
		prompt,
		stderr,
		command: (type: string) => child.stdin.write(`${JSON.stringify({ type })}\n`),
	};
}

test("RPC settles with a live scout, compacts, handles unrelated input and resumes a grouped decision", {
	timeout: 30000,
}, async (t) => {
	const project = await setup(t);
	writeFileSync(join(project.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 32 } }));
	const { events, prompt, stderr, command } = rpc(project, "live");
	const replies: string[] = [];
	let decision: string | undefined;
	let delivered = false;
	let phase = 0;
	prompt("Start scout");
	for await (const event of events) {
		if (event.type === "entry_appended") {
			const entry = event.entry;
			if (entry.customType === WORK_ENTRY && entry.data.kind === "decision") decision = entry.data.value.id;
			if (entry.customType === FACTORY_ENTRY && entry.data.kind === "runUpdate" && entry.data.set.delivered)
				delivered = true;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			for (const part of event.message.content) if (part.type === "text") replies.push(part.text);
		}
		if (event.type === "response" && event.command === "compact") command("get_entries");
		if (event.type === "response" && event.command === "get_entries") {
			assert.ok(
				event.data.entries.some(
					(e: { customType?: string; content?: string }) =>
						e.customType === "factory.state" && e.content?.includes(decision!),
				),
			);
			prompt("Second request");
		}
		if (event.type !== "agent_settled") continue;
		if (phase === 0 && replies.includes("Please choose.")) {
			assert.ok(decision);
			assert.equal(delivered, false);
			phase++;
			command("compact");
		} else if (phase === 1 && replies.includes("Independent answer.")) {
			assert.equal(delivered, false);
			phase++;
			prompt(`/answer ${decision} green`);
		} else if (phase === 2 && replies.includes("Confirmed palette.")) {
			phase++;
			break;
		}
	}
	assert.equal(phase, 3, JSON.stringify({ replies, decision, delivered, stderr }));
	assert.equal(delivered, true);
	assert.equal(replies.filter((text) => text === "Please choose.").length, 1);
});

test("a live RPC worker commits a verified branch and background operations wake the lead", {
	timeout: 30000,
}, async (t) => {
	const project = await setup(t);
	const { events, prompt, stderr } = rpc(project, "live-edit");
	let report: FactoryReport | undefined;
	let confirmed = false;
	const actions: string[] = [];
	prompt("Start editing");
	for await (const event of events) {
		if (event.type === "entry_appended") {
			const entry = event.entry;
			if (entry.customType === WORK_ENTRY && entry.data.kind === "operation" && entry.data.value.ended) {
				assert.equal(entry.data.value.status, "completed", entry.data.value.summary);
				actions.push(entry.data.value.action);
			}
			if (entry.customType === REPORT_ENTRY) report = entry.data;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			for (const part of event.message.content) {
				if (part.text === "Branch verified.") confirmed = true;
				if (part.text === "Leaked tool" || part.text?.startsWith("Unexpected update")) assert.fail(part.text);
			}
		}
		if (confirmed && report) break;
	}
	assert.ok(report?.job?.commit, stderr.join(""));
	assert.ok(confirmed);
	assert.deepEqual(actions, ["accept", "finish"]);
	assert.equal(report.verifiedOutcomes, 1);
	assert.equal(report.sharedLead, true);
	assert.equal(report.agents.length, 1);
	assert.equal(await git(project.cwd, ["show", `${report.job.commit}:sample.txt`]), "coordinated");
	assert.equal(existsSync(join(project.cwd, "sample.txt")), false);
});

test("RPC foreground flag retains drain-before-settle semantics", { timeout: 30000 }, async (t) => {
	const { events, prompt } = rpc(await setup(t), "delegate", "--factory-foreground");
	let reply = "";
	prompt("Start");
	for await (const event of events) {
		if (event.type === "message_end" && event.message.role === "assistant")
			reply = event.message.content.at(-1)?.text;
		if (event.type === "agent_settled") break;
	}
	assert.equal(reply, "Collected scout reply.");
});
