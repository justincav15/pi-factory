// Exercise the pinned launcher and terminal modes in an isolated home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { type Change, FACTORY_ENTRY } from "../core/contracts.ts";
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
	return { cwd, invoke, json };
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
