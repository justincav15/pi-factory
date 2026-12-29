// Exercise the actual extension loader, Pi prompt lifecycle and Factory launcher offline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { edit } from "../src/administration.ts";
import { memoryHome, projectKey, saveSettings } from "../src/config.ts";
import { Repository } from "../src/storage/repository.ts";

// The pinned npm release, exactly as the launcher runs it.
const piCli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js");

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "memory-extension-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	const agentDir = join(root, "agent");
	const home = memoryHome(agentDir);
	mkdirSync(cwd);
	const project = projectKey(cwd);
	const store = new Repository(home);
	t.after(() => store.close());
	const source = resolve(import.meta.dirname, "../..");
	const bundle = join(root, "standalone");
	for (const name of ["src", "prompts", "index.ts", "package.json"])
		cpSync(join(source, "pi-memory", name), join(bundle, name), { recursive: true });
	const provider = join(import.meta.dirname, "provider.ts");
	function invoke(mode: "standalone" | "factory", scenario: string, ...args: string[]) {
		if (scenario === "child")
			writeFileSync(
				join(agentDir, "factory.json"),
				JSON.stringify({ profiles: { scout: { model: "faux/faux-1", thinking: "off" } } }),
			);
		const prefix = mode === "standalone" ? [process.execPath, piCli, "-e", bundle] : [join(source, "bin/pi-factory")];
		const result = spawnSync(
			prefix[0],
			[
				...prefix.slice(1),
				"--agent-dir",
				agentDir,
				"--offline",
				"--no-skills",
				"--no-extensions",
				"-e",
				provider,
				"--model",
				"faux/faux-1",
				"--thinking",
				"off",
				...args,
			],
			{
				cwd,
				timeout: 35000,
				encoding: "utf8",
				env: { HOME: root, PATH: process.env.PATH, SCENARIO: scenario },
			},
		);
		assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
		assert.doesNotMatch(result.stderr, /Extension error|Failed to load extension|Unknown option|unknown flag/i);
		return result.stdout.trim();
	}
	function seed() {
		edit(store, project, "remember", "routing", "lilac-moon");
		edit(store, project, "remember", "personal/style", "alpine-snow");
	}
	return { invoke, store, project, seed, home, agentDir, root, source, cwd, bundle, provider };
}

test("Pi's bundled CLI can install, run and remove the independent local package", (t) => {
	const { root, agentDir, cwd, bundle, provider, source, seed } = fixture(t);
	function pi(...args: string[]) {
		const result = spawnSync(process.execPath, [piCli, ...args], {
			cwd,
			encoding: "utf8",
			timeout: 30000,
			env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
		});
		assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
		assert.doesNotMatch(result.stderr, /Extension error|Failed to load extension|Conflicting command/);
		return result.stdout;
	}
	pi("install", bundle);
	seed();
	const args = ["-e", provider, "--model", "faux/faux-1", "-p", "installation test"];
	assert.match(pi(...args), /primary=1 available=true recalled=true/);
	assert.match(pi("-e", join(source, "pi-memory", "index.ts"), ...args), /primary=1 available=true recalled=true/);
	pi("remove", bundle);
	assert.match(pi(...args), /primary=0 available=false recalled=false/);
});

test("a copied package works without Factory and memory defaults on in a new chat", (t) => {
	const { invoke, store, project, seed } = fixture(t);
	seed();
	assert.match(
		invoke("standalone", "", "-p", "fresh request"),
		/primary=1 available=true recalled=true personal=true/,
	);
	const [episode] = store.queue.pending(project, 5);
	assert.ok(episode);
	assert.match(episode.text, /fresh request/);
	assert.doesNotMatch(episode.text, /lilac-moon|alpine-snow/);
	assert.doesNotMatch(readFileSync(episode.file, "utf8"), /lilac-moon|alpine-snow|pi-memory.primary/);
});

test("a dream learns from an ordinary chat without approval and recalls it on a fresh task only with memory enabled", (t) => {
	const { invoke, store, project, home } = fixture(t);
	invoke("standalone", "", "-p", "We moved staging to lilac-moon last week.");
	assert.equal(store.queue.pending(project, 10).length, 1);
	saveSettings(home, { dreamModel: "faux/faux-1", intervalHours: 6, primaryTokenBudget: 1500 });
	invoke("standalone", "learn", "-p", "/memory dream");
	assert.deepEqual(store.essentials(project), ["deployment"]);
	assert.equal(store.current(project, "deployment")?.status, "published");
	assert.equal(store.queue.pending(project, 10).length, 0);
	const heldOut = "Which staging host should receive this build?";
	assert.match(invoke("standalone", "", "--no-memory", "-p", heldOut), /recalled=false/);
	assert.match(invoke("standalone", "", "-p", heldOut), /recalled=true/);
});

test("a chat opts out before turn one, stays off on resume and can turn back on without backfilling", (t) => {
	const { invoke, store, project, seed } = fixture(t);
	seed();
	assert.match(
		invoke("factory", "", "--no-memory", "-p", "private message"),
		/primary=0 available=false recalled=false/,
	);
	assert.match(invoke("factory", "", "--continue", "-p", "still private"), /primary=0 available=false recalled=false/);
	assert.equal(store.queue.pending(project, 10).length, 0);
	assert.match(
		invoke("factory", "", "--continue", "-p", "/memory on", "public message"),
		/primary=1 available=true recalled=true/,
	);
	const saved = store.queue.pending(project, 10);
	assert.equal(saved.length, 1);
	assert.match(saved[0].text, /public message/);
	assert.doesNotMatch(saved[0].text, /private/);
	const result = invoke("factory", "", "--continue", "-p", "/memory off", "private again");
	assert.match(result, /primary=0 available=false recalled=false/);
	assert.equal(store.queue.pending(project, 10).length, 0);
	assert.match(invoke("factory", "", "-p", "different chat"), /primary=1 available=true recalled=true/);
	assert.equal(store.queue.pending(project, 10).length, 1);
});

test("a Factory child receives matching project memory without personal or irrelevant facts", (t) => {
	const { invoke, store, project, seed, agentDir } = fixture(t);
	seed();
	edit(store, project, "remember", "unrelated", "yellow-flower");
	assert.match(invoke("factory", "child", "-p", "delegate lookup"), /scoped lookup/);
	const traces = readdirSync(agentDir, { recursive: true, encoding: "utf8" }).filter(
		(name) => name.includes("/traces/") && name.endsWith(".jsonl"),
	);
	assert.equal(traces.length, 1);
	assert.doesNotMatch(readFileSync(join(agentDir, traces[0]), "utf8"), /lilac-moon|alpine-snow|yellow-flower/);
	assert.equal(store.queue.pending(project, 10).length, 1);
});

test("a lookup is an ordinary tool result that stays in the saved chat, and the read is recorded", (t) => {
	const { invoke, store, project, seed } = fixture(t);
	seed();
	assert.match(invoke("standalone", "read", "-p", "look up the route"), /read succeeded/);
	const [saved] = store.queue.pending(project, 1);
	assert.deepEqual(saved.used, ["routing@1"]);
	assert.doesNotMatch(saved.text, /lilac-moon/);
	assert.match(readFileSync(saved.file, "utf8"), /lilac-moon/);
});

test("untrusted and temporary sessions never expose tools, queue work, or recall a project", (t) => {
	const { invoke, store, project, seed } = fixture(t);
	seed();
	for (const flag of ["--no-approve", "--no-session"])
		assert.match(
			invoke("standalone", "", flag, "-p", "private"),
			/primary=0 available=false recalled=false personal=false/,
		);
	assert.deepEqual(store.queue.pending(project, 1), []);
});

test("Factory's checkout commands can inspect memory without authentication or Factory configuration", (t) => {
	const { agentDir, root, cwd, source } = fixture(t);
	function memory(...args: string[]) {
		const result = spawnSync(join(source, "bin/pi-factory"), ["memory", ...args, "--agent-dir", agentDir], {
			cwd,
			encoding: "utf8",
			env: { HOME: root, PATH: process.env.PATH },
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	}
	assert.match(memory("remember", "tests", "Use the local suite."), /published/);
	assert.match(memory("core"), /Use the local suite/);
	const prefix = spawnSync(join(source, "bin/pi-factory"), ["--agent-dir", agentDir, "memory", "core"], {
		cwd,
		encoding: "utf8",
		env: { HOME: root, PATH: process.env.PATH },
	});
	assert.equal(prefix.status, 0, prefix.stderr);
	assert.match(prefix.stdout, /Use the local suite/);
	assert.match(memory("dream"), /No eligible/);
	assert.match(memory("status"), /pi-factory memory --help/);
	assert.match(memory("--help"), /pi-factory memory configure/);
	assert.match(memory("unschedule"), /refinement is off/);
	assert.match(memory("unschedule"), /refinement is off/);
	assert.ok(!existsSync(join(agentDir, "factory.json")));
});

test("the standalone scheduled worker uses the exact configured Pi provider and never produces a chat", (t) => {
	const { invoke, store, project, home } = fixture(t);
	invoke("standalone", "", "-p", "ordinary work");
	assert.equal(store.queue.pending(project, 2).length, 1);
	saveSettings(home, { dreamModel: "faux/faux-1", intervalHours: 6, primaryTokenBudget: 1500 });
	const db = new DatabaseSync(join(home, "memory.sqlite"));
	t.after(() => db.close());
	db.prepare("UPDATE projects SET lastRun=0").run();
	invoke("standalone", "dream", "--no-session", "--no-tools", "--memory-run-due", "-p");
	assert.equal(store.queue.pending(project, 2).length, 0);
	assert.equal(db.prepare("SELECT count(*) AS n FROM episodes").get()?.n, 1);
});
