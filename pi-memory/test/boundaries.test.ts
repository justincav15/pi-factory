// Check privacy, bounded context, scope and scheduling independently of model quality.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionToolContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { edit } from "../src/administration.ts";
import { prepareEpisode } from "../src/capture.ts";
import { projectKey } from "../src/config.ts";
import { timerName, units } from "../src/pi/scheduler.ts";
import { type Lookup, memoryTools } from "../src/pi/tools.ts";
import { primaryText } from "../src/recall.ts";
import { redact } from "../src/redaction.ts";
import { renderPrimary } from "../src/render.ts";
import { Repository } from "../src/storage/repository.ts";
import { localHost } from "./fixture.ts";

test("only new turns are captured. Hidden messages, thinking, raw tool output and common secrets stay out", () => {
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "a",
			parentId: null,
			timestamp: "",
			message: { role: "user", content: "pre-activation", timestamp: 0 },
		},
		{
			type: "message",
			id: "b",
			parentId: "a",
			timestamp: "",
			message: { role: "user", content: "test password=abcdefghi", timestamp: 1 },
		},
		{
			type: "custom_message",
			id: "c",
			parentId: "b",
			timestamp: "",
			customType: "summary",
			content: "memory echo",
			display: false,
		},
		{
			type: "message",
			id: "d",
			parentId: "c",
			timestamp: "",
			message: {
				role: "toolResult",
				content: [{ type: "text", text: "long raw output" }],
				toolName: "read",
				toolCallId: "1",
				isError: false,
				timestamp: 1,
			},
		},
		{
			type: "message",
			id: "e",
			parentId: "d",
			timestamp: "",
			message: {
				...fauxAssistantMessage("done"),
				content: [
					{ type: "thinking", thinking: "hidden thinking" },
					{ type: "text", text: "done. Bearer confidential0123456789" },
				],
			},
		},
	];
	const turn = { start: "a", checks: [], used: new Set<string>() };
	const ep = prepareEpisode(turn, entries, "chat", "file", "cwd");
	assert.ok(ep);
	assert.equal(ep.first, "b");
	assert.equal(ep.last, "e");
	assert.match(ep.text, /done/);
	assert.doesNotMatch(
		JSON.stringify(ep),
		/pre-activation|long raw output|abcdefghi|memory echo|hidden thinking|confidential/,
	);
	assert.equal(prepareEpisode({ ...turn, start: "missing" }, entries, "chat", "file", "cwd"), undefined);
});

test("a retried provider failure keeps the turn. A failed final reply drops it", () => {
	const message = (
		id: string,
		parentId: string | null,
		value: Extract<SessionEntry, { type: "message" }>["message"],
	) => ({ type: "message", id, parentId, timestamp: "", message: value }) as SessionEntry;
	const user = message("a", null, { role: "user", content: "Deploy staging", timestamp: 0 });
	const failed = message("b", "a", { ...fauxAssistantMessage(""), stopReason: "error", errorMessage: "529" });
	const reply = message("c", "b", fauxAssistantMessage("Deployed."));
	const turn = { start: null, checks: [], used: new Set<string>() };
	assert.match(prepareEpisode(turn, [user, failed, reply], "chat", "file", "cwd")?.text ?? "", /Deployed/);
	assert.equal(prepareEpisode(turn, [user, reply, failed], "chat", "file", "cwd"), undefined);
});

test("redaction removes common credential formats and leaves ordinary prose", () => {
	for (const prose of [
		"use basic auth for staging",
		"Bearer tokens expire after 5 minutes",
		"max_tokens: 4096",
		"the tokenizer: bpe",
		"npm_config_registry=https://registry.example",
	])
		assert.equal(redact(prose), prose);
	for (const secret of [
		"AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG",
		"DB_PASSWORD_PROD=hunter2",
		"sk_live_abcdefghijklmnop1234",
		"ghs_abcdefghijklmnopqrstu",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
		"postgres://user:pw@host/db",
		"curl --password hunter2",
		"Authorization: Basic dXNlcjpwYXNzd29yZDE=",
	])
		assert.match(redact(secret), /\[redacted\]/, secret);
	const started = performance.now();
	redact("ab-".repeat(80000));
	assert.ok(performance.now() - started < 1000);
});

test("the budget is enforced without duplicating essentials. The full directory stays searchable", (t) => {
	const { store, project } = localHost(t);
	for (let index = 0; index < 80; index++)
		edit(store, project, "remember", `fact-${index}`, `Deployment procedure code${index}.`);
	const core = renderPrimary(store.primary({ project }), 300);
	assert.ok(core.length <= 1200);
	assert.match(core, /More available/);
	assert.equal(core.match(/code79/g)?.length, 1);
	assert.deepEqual(store.search({ project }, "code0"), ["fact-0"]);
	assert.doesNotMatch(core, /code0\./);
});

test("project-only and child queries enforce their scopes for search and direct IDs", (t) => {
	const { store } = localHost(t);
	edit(store, "one", "remember", "sample", "Shared keyword");
	edit(store, "one", "remember", "hidden", "Shared keyword");
	edit(store, "two", "remember", "other", "Shared keyword");
	edit(store, "one", "share", "hidden", "");
	const child = { project: "one", childIds: new Set(["sample"]) };
	assert.deepEqual(store.search(child, "keyword"), ["sample"]);
	assert.deepEqual(store.search(child, "keyword", "episodes"), []);
	assert.equal(store.read(child, "hidden"), undefined);
	assert.equal(store.read(child, "personal/hidden"), undefined);
	assert.equal(store.read({ project: "two" }, "sample"), undefined);
	assert.equal(store.read({ project: "two" }, "personal/hidden")?.approved, true);
	assert.deepEqual(store.search({ project: "one" }, "keyword", "project").sort(), ["hidden", "sample"]);
	assert.equal(store.read({ project: "one", childIds: new Set() }, "sample"), undefined);
});

test("primary memory is rebuilt from current records across SQLite connections", (t) => {
	const host = localHost(t);
	const peer = new Repository(host.home);
	t.after(() => peer.close());
	const reader = { project: host.project };
	edit(peer, host.project, "remember", "route", "old destination");
	assert.match(primaryText(host, reader), /old destination/);
	edit(peer, host.project, "correct", "route", "new destination");
	assert.doesNotMatch(primaryText(host, reader), /old destination/);
	assert.match(primaryText(host, reader), /new destination/);
	edit(peer, host.project, "forget", "route", "");
	assert.equal(primaryText(host, reader), "");
});

test("Git worktrees share project identity while other repositories stay isolated", (t) => {
	const { home } = localHost(t);
	const repo = join(home, "repo");
	const worktree = join(home, "other-tree");
	const git = (...args: string[]) => {
		const run = spawnSync("git", args, { cwd: home, encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
	};
	git("init", "-q", repo);
	git(
		"-C",
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@example.org",
		"commit",
		"--allow-empty",
		"-qm",
		"first",
	);
	git("-C", repo, "worktree", "add", "--detach", worktree);
	assert.equal(projectKey(repo), projectKey(worktree));
	assert.notEqual(projectKey(home), projectKey(repo));
	const previous = process.env.GIT_DIR;
	try {
		process.env.GIT_DIR = join(repo, ".git");
		assert.notEqual(projectKey(home), projectKey(repo));
		assert.equal(projectKey(worktree), projectKey(repo));
	} finally {
		if (previous === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = previous;
	}
});

test("generated user units validate locally without changing a running systemd manager", (t) => {
	const { home } = localHost(t);
	const id = timerName(home);
	assert.notEqual(id, timerName(`${home}-other`));
	const service = join(home, `${id}.service`);
	const timer = join(home, `${id}.timer`);
	const contents = units(home, [process.execPath, "--version"]);
	assert.match(contents.service, /ExecCondition=.*due\.mjs/);
	assert.doesNotMatch(contents.service, /api.key|auth\.json/i);
	writeFileSync(service, contents.service);
	writeFileSync(timer, contents.timer);
	const check = spawnSync("systemd-analyze", ["verify", service, timer], { encoding: "utf8" });
	if (check.error && "code" in check.error && check.error.code === "ENOENT") {
		t.skip("No systemd tools installed");
		return;
	}
	assert.equal(check.status, 0, check.stderr);
});

test("lookups return the record as ordinary tool output, record the read and stop when memory is off", async (t) => {
	const host = localHost(t);
	edit(host.store, host.project, "remember", "route", "secret route");
	let active: Lookup | undefined = { host, reader: { project: host.project }, used: new Set() };
	const read = memoryTools(() => active).find((tool) => tool.name === "memory_read");
	assert.ok(read);
	// The memory tools read nothing from Pi's tool context.
	const context = {} as ExtensionToolContext;
	const result = await read.execute("call", { id: "route" }, undefined, undefined, context);
	assert.match(JSON.stringify(result.content), /secret route/);
	assert.deepEqual([...(active?.used ?? [])], ["route@1"]);
	active = undefined;
	await assert.rejects(read.execute("call", { id: "route" }, undefined, undefined, context), /off/);
});

test("a plain Pi check must match its tool result and exclude compound or sensitive commands", () => {
	const entries: SessionEntry[] = [
		{
			id: "q",
			parentId: null,
			timestamp: "",
			type: "message",
			message: { role: "user", content: "Check the project", timestamp: 0 },
		},
	];
	for (const command of ["npm run check", "npm test && echo fake", "pytest --token=sensitive", "go test ./..."]) {
		const call = fauxToolCall("bash", { command });
		const id = String(entries.length);
		entries.push({
			type: "message",
			id,
			parentId: "q",
			timestamp: "",
			message: fauxAssistantMessage(call, { stopReason: "toolUse" }),
		});
		entries.push({
			type: "message",
			id: `result-${id}`,
			parentId: id,
			timestamp: "",
			message: {
				role: "toolResult",
				toolName: "bash",
				toolCallId: call.id,
				timestamp: 1,
				isError: command.startsWith("go"),
				content: [{ type: "text", text: "hidden" }],
			},
		});
	}
	const ep = prepareEpisode({ start: null, used: new Set(), checks: [] }, entries, "session", "file", "cwd");
	assert.deepEqual(ep?.checks, [
		{ command: "npm run check", attempt: "session", passed: true },
		{ command: "go test ./...", attempt: "session", passed: false },
	]);
	assert.doesNotMatch(JSON.stringify(ep), /hidden|sensitive|fake/);
});

test("primary projections honor preferences and child allowlists without repeating legacy or speculative claims", (t) => {
	const host = localHost(t);
	const { project, store } = host;
	for (let i = 0; i < 24; i++)
		edit(store, project, "remember", `route-${i}`, `Deploy to route ${i} with ${"a".repeat(80)}`);
	const sample = store.current(project, "route-0")!;
	store.save({
		...sample,
		id: "legacy",
		approved: false,
		knowledge: { kind: "topic", facts: ["Only use last year's runner."] },
	});
	store.prioritize(project, ["legacy", ...store.essentials(project)]);
	const lead = primaryText(host, { project });
	assert.ok(lead.length <= 512 * 4 && lead.length > 192 * 4);
	assert.doesNotMatch(lead, /last year's runner|legacy/);
	assert.deepEqual(store.search({ project }, "runner"), ["legacy"]);
	const child = primaryText(host, { project, childIds: new Set(store.essentials(project)) });
	assert.ok(child.length <= 192 * 4);
	assert.doesNotMatch(child, /last year's runner/);
	assert.match(primaryText(host, { project, childIds: new Set(["route-1"]) }), /route 1 with/);
	assert.doesNotMatch(primaryText(host, { project, childIds: new Set(["route-0"]) }), /route 1 with/);
	assert.equal(primaryText(host, { project, childIds: new Set() }), "");
	writeFileSync(join(host.home, "config.json"), JSON.stringify({ primaryTokenBudget: 1500 }));
	assert.ok(primaryText(host, { project }).length > lead.length);
	writeFileSync(join(host.home, "config.json"), JSON.stringify({ primaryTokenBudget: 128 }));
	assert.ok(primaryText(host, { project, childIds: new Set(store.essentials(project)) }).length <= 128 * 4);
});
