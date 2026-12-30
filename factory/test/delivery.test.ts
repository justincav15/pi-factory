// Exercise delivery with real isolated Git worktrees, replayable history and a scripted PR host.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type DeliveryTarget, parseConfig } from "../core/config.ts";
import { LEAD } from "../core/contracts.ts";
import { deliver, type PullRequest, type Remote } from "../core/delivery.ts";
import * as jobs from "../core/jobs.ts";
import { allowedJobActions } from "../core/permissions.ts";
import { inspect } from "../core/views.ts";
import { childInstructions, leadPrompt } from "../pi/context.ts";
import { buildTools } from "../pi/tools.ts";
import { indexBoard } from "../ui/client/workstreams.ts";
import { snapshot } from "../ui/projection.ts";
import { git, head } from "../workspace/git.ts";
import { fixture } from "./fixture.ts";

const target: DeliveryTarget = { repository: "team/example", base: "main", mode: "merge" };

async function staged(t: TestContext) {
	const f = await fixture(t, [], { live: true });
	const { factory, cwd, host } = f;
	factory.config.delivery = { [cwd]: target };
	const view: Awaited<ReturnType<Remote["read"]>> = { base: await head(cwd) };
	const events: string[] = [];
	const bodies: string[] = [];
	const remote: Remote = {
		async read() {
			events.push("read");
			return structuredClone(view);
		},
		async fetchBase() {
			events.push("fetch");
		},
		async push(commit) {
			events.push("push");
			view.head = commit;
			if (view.pr) view.pr.head = commit;
		},
		async create(title, body) {
			events.push("create");
			bodies.push(title, body);
			view.pr = { state: "ready", head: view.head!, number: 23 };
			return 23;
		},
		async merge(number, sha) {
			assert.equal(number, 23);
			assert.equal(sha, view.head);
			events.push("merge");
			view.pr!.state = "merged";
			return "f".repeat(40);
		},
	};
	host.delivery = {
		current: () => factory.config,
		connect: async () => remote,
		wait: async () => {
			events.push("wait");
		},
	};
	const job = await jobs.create(factory, { objective: "Private planning text" });
	writeFileSync(join(job.cwd, "feature.txt"), "ready\n");
	await jobs.verify(factory, LEAD, "test -f feature.txt");
	return { ...f, job, remote, view, events, bodies };
}

test("dispatch names roles, independent of the configured provider and model", async (t) => {
	const { factory, profiles } = await fixture(t);
	const id = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "plan" });
	await factory.collect(LEAD);
	const prompts = () => [
		leadPrompt(profiles, true),
		leadPrompt(profiles),
		childInstructions(factory.state.run(id), profiles),
	];
	const original = prompts();
	for (const p of Object.values(profiles)) p.model = "another/alternative";
	assert.deepEqual(prompts(), original);
	for (const p of original) {
		assert.doesNotMatch(p, /deepseek|gpt-|openai\/|another\//i);
		assert.match(p, /worker/);
	}
	assert.ok(!allowedJobActions(id, profiles.domainLead).includes("deliver"));
	assert.ok(allowedJobActions(LEAD, profiles.lead).includes("deliver"));
});

test("only a live trusted project can authorize delivery and the lead can restrict it", async (t) => {
	for (const grant of [
		{ ...target, mode: "force" },
		{ ...target, base: "../main" },
		{ ...target, repository: "https://github.com/team/repo" },
		{ ...target, admin: true },
	])
		assert.throws(() => parseConfig({ delivery: { "/repo": grant } }), /delivery/);
	assert.throws(() => parseConfig({ delivery: { relative: target } }), /absolute/);
	for (const reason of ["untrusted", "foreground", "unconfigured", "local"]) {
		const { factory, host, events, job } = await staged(t);
		if (reason === "untrusted") host.delivery = undefined;
		if (reason === "foreground") host.live = false;
		if (reason === "unconfigured") factory.config.delivery = undefined;
		const done = await jobs.finish(factory, undefined, job.id, { limit: reason === "local" ? "local" : undefined });
		assert.ok(done.commit);
		assert.equal(done.delivery, undefined);
		assert.deepEqual(events, []);
		await assert.rejects(deliver(factory, job.id), /authorized|verified/);
	}
});

test("live finish publishes the exact verified commit once and confirms two green observations", async (t) => {
	const { factory, job, cwd, events, bodies, replay } = await staged(t);
	const original = await head(cwd);
	const result = await jobs.finish(factory, "Public title", job.id, { summary: "Public summary" });
	assert.equal(result.delivery?.stage, "merged", result.delivery?.note);
	assert.equal(result.delivery?.number, 23);
	assert.equal(result.delivery?.mergeCommit, "f".repeat(40));
	assert.deepEqual(events, ["read", "push", "create", "read", "wait", "read", "merge"]);
	assert.ok(bodies.join("").includes(result.commit!));
	assert.doesNotMatch(job.branch, /private|planning/);
	assert.doesNotMatch(bodies.join(""), /Private planning text|test -f/);
	assert.equal(await head(cwd), original);
	const restored = replay();
	assert.deepEqual(restored.state.job(job.id).delivery, result.delivery);
	await jobs.finish(restored);
	await deliver(restored, job.id);
	await assert.rejects(jobs.reopen(restored, job.id), /Already merged/);
	assert.equal(events.length, 7);
});

test("failed verification, changed trees and extra local commits cannot be published", async (t) => {
	const { factory, events, job } = await staged(t);
	await jobs.verify(factory, LEAD, "false");
	await assert.rejects(jobs.finish(factory), /successful/);
	await jobs.verify(factory, LEAD, "true");
	writeFileSync(join(job.cwd, "other.txt"), "another");
	await assert.rejects(jobs.finish(factory), /stale/);
	await git(job.cwd, ["commit", "--allow-empty", "-qm", "Unverified parent"]);
	await jobs.verify(factory, LEAD, "true");
	const done = await jobs.finish(factory);
	assert.equal(done.delivery?.stage, "blocked");
	assert.match(done.delivery?.note ?? "", /history/);
	assert.deepEqual(events, []);
});

test("PR-only keeps its ceiling on retries and updates a reopened branch without duplicating its PR", async (t) => {
	const { factory, job, events, view } = await staged(t);
	const first = await jobs.finish(factory, "First", job.id, { limit: "pr" });
	assert.equal(first.delivery?.stage, "open");
	const inventory = inspect(factory.state, LEAD) as { jobs: unknown[] };
	assert.deepEqual(inventory.jobs, [], "completed PR-only work stays out of the lead’s default inventory");
	await deliver(factory, job.id);
	await jobs.reopen(factory, job.id);
	writeFileSync(join(job.cwd, "other"), "new");
	await jobs.verify(factory, LEAD, "test -f other");
	const second = await jobs.finish(factory, "Second");
	assert.notEqual(first.commit, second.commit);
	assert.equal(view.head, second.commit);
	assert.equal(second.delivery?.stage, "open");
	assert.equal(events.filter((e) => e === "create").length, 1);
	assert.equal(events.filter((e) => e === "push").length, 2);
	assert.ok(!events.includes("merge"));
});

test("an interrupted PR creation reconciles by branch, then waits for checks without duplicating writes", async (t) => {
	const { factory, job, events, remote, host, view, replay } = await staged(t);
	const create = remote.create;
	remote.create = async (...args) => {
		await create(...args);
		throw new Error("Response lost");
	};
	const done = await jobs.finish(factory);
	assert.ok(done.commit);
	assert.equal(done.delivery?.stage, "blocked");
	assert.doesNotMatch(await git(job.cwd, ["log", "-1", "--format=%B"]), /Private planning text/);
	const restored = replay();
	assert.equal(events.length, 3);
	view.pr!.state = "waiting";
	host.delivery!.wait = async () => {
		view.pr!.state = "ready";
	};
	assert.equal((await deliver(restored, job.id)).delivery?.stage, "merged");
	assert.deepEqual(
		events.filter((e) => e !== "read"),
		["push", "create", "merge"],
	);
});

test("a blocked, closed or moved PR cannot merge and revocation is honored during polling", async (t) => {
	for (const state of ["blocked", "closed", "moved", "revoke", "cancel"]) {
		const { factory, host, events, view, job } = await staged(t);
		const controller = new AbortController();
		host.delivery!.wait = async () => {
			if (state === "revoke") factory.config.delivery = {};
			else if (state === "cancel") controller.abort();
			else if (state === "moved") view.head = view.pr!.head = "f".repeat(40);
			else view.pr!.state = state as PullRequest["state"];
		};
		const pending = jobs.finish(factory, "Verified", job.id, { signal: controller.signal });
		if (state === "cancel") await assert.rejects(pending, /abort/i);
		else await pending;
		assert.equal(factory.state.job(job.id).delivery?.stage, "blocked", state);
		assert.ok(!events.includes("merge"));
	}
});

test("a moving base is rechecked in isolation and a failed combined check prevents the merge", async (t) => {
	for (const pass of [true, false]) {
		const { cwd, job, view, factory, events } = await staged(t);
		writeFileSync(join(cwd, "upstream"), "landed first");
		await git(cwd, ["add", "upstream"]);
		await git(cwd, ["commit", "-qm", "Parallel job"]);
		view.base = await head(cwd);
		await jobs.verify(factory, LEAD, pass ? "test -f feature.txt" : "test ! -f upstream");
		const done = await jobs.finish(factory);
		assert.equal(done.delivery?.stage, pass ? "merged" : "blocked", done.delivery?.note);
		assert.equal(events.includes("merge"), pass);
		assert.ok([...factory.state.artifacts.values()].some((a) => a.kind === "integration"));
		assert.equal(await head(cwd), view.base);
		assert.equal((await git(cwd, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)?.length, 2);
		assert.equal(await head(job.cwd), done.commit);
	}
});

test("a lead gets a short actionable result and blocked delivery stays visible until a successful retry", async (t) => {
	const { factory, profiles, host, view, job, cwd, session } = await staged(t);
	const task = factory.work.create({ request: "Ship changes", jobId: job.id });
	await jobs.verify(factory, LEAD, "test -f feature.txt");
	await factory.work.complete(task.id);
	const tool = buildTools(() => factory, LEAD, profiles.lead).find((t) => t.name === "job")!;
	const invoke = async (action: string) => {
		const reply = await tool.execute(
			"test",
			{ action, jobId: job.id, title: "Publish", summary: "Details ".repeat(350) },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		const block = reply.content[0];
		assert.ok(block.type === "text");
		return factory.operations.settled(JSON.parse(block.text).id);
	};
	const row = () => indexBoard(snapshot(factory, session.getBranch(), "delivery", cwd, false, new Map())).rows[0];
	host.delivery!.wait = async () => {
		assert.equal(row().flags.active, true);
		assert.equal(row().counts[2], 1);
		view.pr!.state = "blocked";
		view.pr!.reason = "A check failed";
	};
	const blocked = await invoke("finish");
	assert.equal(blocked.status, "failed");
	assert.match(blocked.summary!, /pull\/23.*A check failed/);
	assert.doesNotMatch(blocked.summary!, /Details|Private planning text/);
	assert.equal(row().flags.completed, false);
	assert.equal(row().flags.active, false);
	assert.equal(row().flags.blocked, true);
	host.delivery!.wait = async () => {};
	view.pr!.state = "ready";
	const merged = await invoke("deliver");
	assert.equal(merged.status, "completed");
	assert.match(merged.summary!, /pull\/23.*merged/);
	assert.equal(row().flags.completed, true);
	assert.equal(row().flags.blocked, false);
	assert.equal(row().counts[4], 1);
});

test("both the session and the latest operator settings must still allow the recorded delivery", async (t) => {
	const { factory, job, cwd, host, events } = await staged(t);
	const grant = factory.config.delivery;
	host.delivery!.current = () => ({ ...factory.config, delivery: {} });
	const result = await jobs.finish(factory);
	assert.equal(result.delivery?.stage, "blocked");
	factory.config.delivery = { [cwd]: { ...target, mode: "pr" } };
	host.delivery!.current = () => ({ ...factory.config, delivery: grant });
	assert.equal((await deliver(factory, job.id)).delivery?.stage, "blocked");
	factory.config.delivery = grant;
	host.delivery!.current = () => ({ ...factory.config, requiredChecks: { [cwd]: "./stronger-check" } });
	assert.equal((await deliver(factory, job.id)).delivery?.stage, "blocked");
	assert.deepEqual(events, []);
});

test("a rewritten base during polling stops the merge before running integration checks", async (t) => {
	const { factory, job, host, view, events } = await staged(t);
	host.delivery!.wait = async () => {
		view.base = "e".repeat(40);
	};
	const result = await jobs.finish(factory, "Ship", job.id);
	assert.equal(result.delivery?.stage, "blocked");
	assert.match(result.delivery!.note!, /rewritten/);
	assert.ok(!events.includes("merge"));
	assert.ok(![...factory.state.artifacts.values()].some((a) => a.kind === "integration"));
});

test("reopening a local-only job never silently publishes its private history", async (t) => {
	const { factory, job, events } = await staged(t);
	await jobs.finish(factory, "Local only", job.id, { limit: "local" });
	await jobs.reopen(factory, job.id);
	writeFileSync(join(job.cwd, "extra.txt"), "more");
	await jobs.verify(factory, LEAD, "test -f extra.txt");
	const result = await jobs.finish(factory);
	assert.ok(result.commit);
	assert.equal(result.delivery, undefined);
	assert.deepEqual(events, []);
});

test("a delayed PR and a lost merge response reconcile without a second remote write", async (t) => {
	const { factory, job, events, remote, view } = await staged(t);
	const read = remote.read;
	let lag = true;
	remote.read = async () => {
		const result = await read();
		if (lag && view.pr) {
			lag = false;
			delete result.pr;
		}
		return result;
	};
	const merge = remote.merge;
	remote.merge = async (...args) => {
		view.pr!.mergeCommit = await merge(...args);
		delete view.head;
		throw new Error("Disconnected after merge");
	};
	const done = await jobs.finish(factory);
	assert.equal(done.delivery?.stage, "blocked");
	const reconciled = await deliver(factory, job.id);
	assert.equal(reconciled.delivery?.mergeCommit, "f".repeat(40));
	assert.equal(reconciled.delivery?.stage, "merged");
	assert.deepEqual(
		events.filter((e) => !["wait", "read"].includes(e)),
		["push", "create", "merge"],
	);
});
