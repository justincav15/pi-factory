// Exercise the loopback UI against isolated Pi sessions and the scripted offline provider.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ExtensionFactory, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../core/config.ts";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { activity } from "../ui/client/activity.ts";
import { board, composer, laneFor } from "../ui/client/board.ts";
import { chat } from "../ui/client/details.ts";
import { inbox } from "../ui/client/inbox.ts";
import { RoleEditor } from "../ui/client/roles.ts";
import { type Snapshot, snapshot } from "../ui/projection.ts";
import { serve } from "../ui/server.ts";
import type { Settings } from "../ui/settings.ts";
import { git } from "../workspace/git.ts";
import { fixture } from "./fixture.ts";
import scriptedProvider from "./provider.ts";

const timeout = { timeout: 20000 };
async function connect(
	t: TestContext,
	mode = "live",
	noMemory = true,
	trusted = true,
	extension: ExtensionFactory = scriptedProvider,
) {
	const { dir, cwd } = await fixture(t);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	new ProjectTrustStore(agentDir).set(cwd, trusted);
	writeFileSync(join(cwd, "AGENTS.md"), "Inspect tests before implementing.");
	writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "Keep the lead response concise.");

	const role = { model: "faux/faux-1", thinking: "off" };
	const path = join(agentDir, "factory.json");
	writeFileSync(
		path,
		JSON.stringify({
			profiles: { lead: role, scout: role, worker: role },
			shared: ["node_modules"],
			verifyTimeoutMinutes: 7,
		}),
	);
	const prior = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		FACTORY_TEST_CASE: process.env.FACTORY_TEST_CASE,
	};
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.FACTORY_TEST_CASE = mode;
	const app = await serve({ cwd, extension, noMemory });
	t.after(async () => {
		await app.close();
		for (const [key, value] of Object.entries(prior)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const { origin, hash } = new URL(app.url);
	const headers = { authorization: `Bearer ${hash.slice(1)}` };
	const endpoint = (path: string) => `${origin}/api/${path}`;
	const get = (path: string) => fetch(endpoint(path), { headers });
	async function state(): Promise<Snapshot> {
		const res = await get("state");
		assert.equal(res.status, 200);
		return res.json();
	}
	const initial = await state();
	const post = (action: string, fields: object = {}) =>
		fetch(endpoint("command"), {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ session: initial.id, action, ...fields }),
		});
	async function until(ready: (data: Snapshot) => boolean) {
		for (let attempt = 0; attempt < 200; attempt++) {
			const data = await state();
			assert.ifError(data.error);
			if (ready(data)) return data;
			await sleep(40);
		}
		assert.fail(JSON.stringify(await state()));
	}
	return { get, post, state, initial, origin, headers, endpoint, until, agentDir, path, cwd };
}

test("an occupied port cannot change memory on a resumed chat", timeout, async (t) => {
	const { initial, origin, cwd, get, post, until } = await connect(t, "live", false);
	const memory = async () => (await (await get(`strata?session=${initial.id}&section=topics`)).json()).enabled;
	assert.equal((await post("prompt", { text: "Start scout" })).status, 200);
	await until((s) => s.decisions.length === 1 && !s.busy);
	assert.equal(await memory(), true);
	const port = Number(new URL(origin).port);
	await assert.rejects(serve({ cwd, port, continuing: true, noMemory: true, extension: scriptedProvider }), {
		code: "EADDRINUSE",
	});
	assert.equal(await memory(), true);
});

test("local API protects session state, streams updates and resumes only the chosen decision", timeout, async (t) => {
	const { get, post, initial, origin, headers, endpoint, until, state } = await connect(t);
	assert.equal((await fetch(endpoint("state"))).status, 401);
	assert.equal(
		(await fetch(endpoint("state"), { headers: { ...headers, Origin: "https://foreign.example" } })).status,
		403,
	);
	assert.equal((await post("prompt", { session: "stale", text: "Ignore" })).status, 409);
	assert.equal((await get("artifact?id=../auth.json")).status, 400);
	const index = await fetch(origin);
	assert.match(index.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
	assert.ok(!(await index.text()).includes(headers.authorization.slice(7)));
	assert.match(await (await fetch(`${origin}/app.ts`)).text(), /function connect/);
	const font = await fetch(`${origin}/latin.woff2`);
	assert.equal(font.headers.get("content-type"), "font/woff2");
	assert.equal(Buffer.from(await font.arrayBuffer()).toString("ascii", 0, 4), "wOF2");
	assert.match(await (await fetch(`${origin}/OFL.txt`)).text(), /SIL OPEN FONT LICENSE/);
	assert.equal((await fetch(`${origin}/unknown.woff2`)).status, 404);
	const stream = await get("events");
	const reader = stream.body!.getReader();
	assert.match(new TextDecoder().decode((await reader.read()).value), /connected/);
	assert.equal((await post("prompt", { text: "Start scout" })).status, 200);
	assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/);
	await reader.cancel();
	const waiting = await until((s) => s.decisions.length === 1 && !s.busy);
	const [decision] = waiting.decisions;
	assert.deepEqual(decision.options, ["blue", "green"]);
	assert.equal(decision.recommendation, "blue");
	assert.match(inbox(waiting, "", false, new Map()).value, /Keeps selection distinct/);
	assert.match(board(waiting, "").value, /Change palette/);
	assert.equal(waiting.runs[0].status, "waiting");
	assert.equal((await post("open")).status, 400);
	assert.equal((await post("message", { id: waiting.runs[0].id, text: "Check contrast too." })).status, 200);
	assert.equal((await state()).decisions[0].answer, undefined);
	assert.equal((await post("answer", { id: decision.id, text: "green" })).status, 200);
	const done = await until(
		(s) => !s.busy && s.runs[0]?.status === "completed" && s.chat.some((c) => c.text === "Confirmed palette."),
	);
	assert.equal((await post("answer", { id: decision.id, text: "blue" })).status, 400);
	assert.equal(done.peak, 1);
	assert.equal(done.metrics.decisions, 1);
	assert.equal(done.metrics.openDecisions, 0);
	assert.equal(done.metrics.results, 1);
	assert.equal(done.metrics.wakes, 2);
	assert.match(activity(done, "").value, /Export JSON/);
	const exported = await (await get(`metrics?session=${initial.id}`)).json();
	assert.equal(exported.schema, "factory.metrics.v1");
	assert.equal(exported.wakes.length, done.metrics.wakes);
	assert.equal(exported.agents[0].id, done.runs[0].id);
	assert.doesNotMatch(
		JSON.stringify(exported),
		/palette|contrast|green|blue|Start scout|systemPrompt|cwd|auth\.json/i,
	);
	const trace = await get(`trace?id=${done.runs[0].id}`);
	assert.equal(trace.status, 200);
	assert.match(await trace.text(), /Change palette/);
	const evidence = await get(`artifact?id=${done.decisions[0].evidence}`);
	assert.match(await evidence.text(), /green/);
	const history = await (await get("sessions")).json();
	assert.ok(history.some((item: { id: string }) => item.id === initial.id));
	assert.equal((await post("open")).status, 200);
	const empty = await state();
	assert.equal(empty.decisions.length, 0);
	assert.equal((await get(`metrics?session=${initial.id}`)).status, 409);
	assert.equal((await (await get(`metrics?session=${empty.id}`)).json()).agents.length, 0);
	assert.notEqual(empty.id, initial.id);
	assert.equal((await post("open", { session: empty.id, id: initial.id })).status, 200);
	const restored = await state();
	assert.equal(restored.decisions[0].answer, "green");
	assert.deepEqual(restored.metrics, done.metrics);
	assert.equal(restored.runs.length, 1);
	assert.equal(restored.busy, false);
});

test(
	"project delivery is operator-only, scoped to the displayed GitHub origin and independent of roles",
	timeout,
	async (t) => {
		const { get, post, path, cwd } = await connect(t);
		await git(cwd, ["remote", "add", "origin", "git@github.com:team/project.git"]);
		await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
		const settings: Settings = await (await get("settings")).json();
		const grant = { repository: "team/project", base: "main", mode: "merge" };
		assert.deepEqual(settings.delivery, { ...grant, mode: "local" });
		const editor = new RoleEditor(settings);
		assert.doesNotMatch(editor.view().value, /Project delivery|name="limit"/);
		editor.team = true;
		assert.match(editor.view().value, /name="limit"[\s\S]*Project delivery/);
		const { revision, overrides, limit } = settings;
		const fields = { revision, overrides, limit };
		for (const patch of [{ repository: "other/fork" }, { base: "release" }, { mode: "force" }])
			assert.equal((await post("save", { ...fields, delivery: { ...grant, ...patch } })).status, 400);
		const saved = await post("save", { ...fields, delivery: grant });
		assert.equal(saved.status, 200);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).delivery, { [cwd]: grant });
		const updated: Settings = await saved.json();
		assert.deepEqual(updated.delivery, grant);
		const reset = await post("save", {
			...fields,
			revision: updated.revision,
			delivery: { ...grant, mode: "local" },
		});
		assert.equal(reset.status, 200);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).delivery, {});
	},
);

test("untrusted projects cannot grant delivery", timeout, async (t) => {
	const { get, post, cwd } = await connect(t, "live", true, false);
	await git(cwd, ["remote", "add", "origin", "git@github.com:team/project.git"]);
	await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
	const settings: Settings = await (await get("settings")).json();
	assert.equal(settings.delivery, undefined);
	assert.equal(
		(await post("save", { ...settings, delivery: { repository: "team/project", base: "main", mode: "merge" } }))
			.status,
		400,
	);
});

test(
	"role drafts keep permissions, preserve unrelated configuration and apply only on session open",
	timeout,
	async (t) => {
		const { get, post, initial, agentDir, state, path } = await connect(t);
		const original = readFileSync(path, "utf8");
		const settings: Settings = await (await get("settings")).json();
		const editor = new RoleEditor(settings);
		editor.preset();
		assert.equal(editor.profile("lead").model, "faux/faux-1");
		assert.equal(editor.profile("reviewer").model, settings.defaults.reviewer.model);
		assert.equal(editor.profile("fastReviewer").model, "deepseek/deepseek-flash");
		assert.deepEqual(editor.profile("fastReviewer").capabilities, ["verify"]);
		assert.equal(editor.profile("worker").model, "deepseek/deepseek-flash");
		assert.deepEqual(editor.profile("researchLead").capabilities, ["delegate"]);
		assert.deepEqual(editor.profile("writer").capabilities, []);
		editor.add("copyReviewer", "reviewer");
		assert.equal(editor.profile("copyReviewer").purpose, undefined);
		assert.notEqual(editor.profile("writer").purpose, editor.profile("writer").instructions);
		assert.equal(readFileSync(path, "utf8"), original);
		const { revision, overrides } = editor.data;
		const fields = { revision, overrides, limit: 8 };
		assert.equal((await post("save", { ...fields, limit: 0 })).status, 400);
		assert.equal((await post("save", { ...fields, overrides: { lead: { model: "bogus/model" } } })).status, 400);
		assert.equal(readFileSync(path, "utf8"), original);
		const saved = await post("save", fields);
		assert.equal(saved.status, 200, await saved.text());
		assert.equal((await post("save", fields)).status, 400);
		assert.equal(loadConfig(agentDir).verifyTimeoutMinutes, 7);
		assert.equal((await state()).limit, initial.limit);
		assert.equal((await post("open")).status, 200);
		const next = await state();
		assert.equal(next.limit, 8);
		assert.equal(next.roles.find((r) => r.name === "writer")?.team, "Research & writing");
		assert.equal(next.roles.find((r) => r.name === "worker")?.model, "deepseek/deepseek-flash");
		assert.equal(next.roles.find((r) => r.name === "fastReviewer")?.model, "deepseek/deepseek-flash");
	},
);

test(
	"board reflects the live factory's worker, verified commit and evidence without changing checkout",
	timeout,
	async (t) => {
		const { post, get, until, cwd } = await connect(t, "live-edit");
		assert.equal((await post("prompt", { text: "Start editing" })).status, 200);
		const done = await until((s) => !s.busy && s.chat.some((c) => c.text === "Branch verified."));
		assert.equal(done.runs[0].profile, "worker");
		assert.equal(done.work[0].status, "done");
		assert.equal(done.work[0].workstream, "Sample delivery");
		assert.match(done.work[0].schedulingNote ?? "", /independent job/);
		assert.equal(laneFor(done, done.work[0], done.runs), 4);
		assert.ok(done.jobs[0].check?.passed);
		assert.equal(existsSync(join(cwd, "sample.txt")), false);
		assert.equal((await git(cwd, ["show", `${done.jobs[0].commit}:sample.txt`])).trim(), "coordinated");
		assert.equal((await get(`artifact?id=${done.work[0].evidence}`)).status, 200);
	},
);

test(
	"Strata shows a trusted lead's personal instructions with memory off and excludes them from children",
	timeout,
	async (t) => {
		const { initial, get, post, until, agentDir } = await connect(t);
		const context = async (id = "lead", previous = 0) =>
			(await get(`context?session=${initial.id}&id=${id}&previous=${previous}`)).json();
		const start = await context();
		assert.ok(start.personal, JSON.stringify(start).slice(-400));
		assert.equal(start.enabled, false);
		assert.match(start.role, /workstream/);
		assert.match(start.append[0].content, /lead response concise/);
		assert.ok(start.files.some((file: { content: string }) => file.content.includes("Inspect tests")));

		assert.equal(start.previous, false);
		const change = { text: "Keep answers compact.", revision: start.personal.revision };
		assert.equal((await post("instructions", change)).status, 200);
		assert.equal((await post("instructions", change)).status, 400);
		assert.equal(readFileSync(join(agentDir, "factory-instructions.md"), "utf8"), change.text);
		assert.equal((await get("context?session=stale")).status, 409);
		await post("prompt", { text: "Start scout" });
		const waiting = await until((s) => s.decisions.length === 1 && !s.busy);
		const lead = await context("lead", 1);
		assert.equal(lead.previous, true);
		assert.match(lead.observedPersonal, /Keep answers compact/);
		assert.ok(lead.system.length > 100);
		const child = await context(waiting.runs[0].id, 1);
		assert.equal(child.previous, true);
		assert.doesNotMatch(JSON.stringify(child), /Keep answers compact/);
		assert.equal(child.primary, "");
		assert.deepEqual(child.append, []);
		assert.ok(child.files.some((file: { content: string }) => file.content.includes("Inspect tests")));
		assert.doesNotMatch(child.system, /lead response concise/);

		assert.equal((await get(`strata?session=${initial.id}&section=topics`)).status, 200);
	},
);

test(
	"Strata resolves the actual enabled session range and rejects operator changes without a valid revision",
	timeout,
	async (t) => {
		const { initial, get, post, until } = await connect(t, "live", false);
		const read = async (query: string) => (await get(`strata?session=${initial.id}&${query}`)).json();
		const before = await read("section=context");
		assert.equal(before.enabled, true, JSON.stringify(before));
		assert.equal(before.budget, 512);
		assert.equal((await post("curate", { id: "example", operation: "forget", revision: 1 })).status, 400);
		await post("prompt", { text: `Second request ${"content ".repeat(1000)}violetmarker` });
		await until((s) => !s.busy && s.chat.some((c) => c.text === "Independent answer."));
		const hits = await read("section=sources&q=violetmarker");
		assert.equal(hits.items?.length, 1, JSON.stringify(hits));
		const result = await read(`section=sources&id=${hits.items[0].id}`);
		assert.ok(result.source, JSON.stringify(result).slice(-300));
		assert.equal(result.source.session, initial.id);
		assert.match(result.source.messages[0].text, /violetmarker/);
		assert.equal(result.source.messages.at(-1).text, "Independent answer.");
	},
);

test("one board row spans jobs and preserves actual delegation ancestry through a team filter", timeout, async (t) => {
	const { factory, cwd, session, profiles, host, replay } = await fixture(t, [], { live: true });
	profiles.domainLead.team = "Platform";
	profiles.domainLead.alsoCalls = ["scout"];
	const first = await jobs.create(factory, { objective: "Interface" });
	const second = await jobs.create(factory, { objective: "Rollout" });
	const workstream = "Redesign & rollout";
	const task = factory.work.create({
		request: "Inspect compatibility",
		jobId: first.id,
		workstream,
		schedulingNote: "Independent of rollout.",
	});
	factory.work.create({ request: "Update release notes", jobId: second.id, workstream, after: [task.id] });
	const started = Promise.withResolvers<void>();
	const stop = Promise.withResolvers<void>();
	host.execute = async (f, r) => {
		if (r.parent === LEAD) {
			await f.delegate(r.id, { profile: "scout", objective: "Check context" });
			await f.collect(r.id);
		} else {
			started.resolve();
			await stop.promise;
		}
		return agentResult("completed", "Reviewed");
	};
	const id = await factory.delegate(
		LEAD,
		{ profile: "domainLead", objective: "Review interface", workspace: "read" },
		{ work: task.id },
	);
	try {
		await started.promise;
		const data = snapshot(factory, session.getBranch(), "test", cwd, false, new Map());
		const html = board(data, "").value;
		assert.equal(html.match(/class="stream"/g)?.length, 1);
		assert.ok(html.includes(first.branch) && html.includes(second.branch));
		assert.match(html, /Redesign &amp; rollout/);
		assert.match(html, /Independent of rollout/);
		const roster = board(data, "Engineering").value.split("</aside>")[0];
		assert.match(roster, new RegExp(`class="family" data-fold="run-${id}"[^]*Domain Lead[^]*Check context`));
	} finally {
		stop.resolve();
		await factory.collect(LEAD);
	}
	const saved = snapshot(replay(), session.getBranch(), "test", cwd, false, new Map());
	assert.equal(board(saved, "").value.match(/class="stream"/g)?.length, 1);
});

test(
	"untrusted sessions cannot see or change personal instructions or use the operator memory bridge",
	timeout,
	async (t) => {
		const { get, post, initial, agentDir } = await connect(t, "live", false, false);
		writeFileSync(join(agentDir, "factory-instructions.md"), "Private preferences.");
		const context = await (await get(`context?session=${initial.id}`)).json();
		assert.equal(context.trusted, false);
		assert.equal(context.enabled, false);
		assert.doesNotMatch(JSON.stringify(context), /Private preferences/);
		assert.equal((await post("instructions", { text: "Changed", revision: "" })).status, 400);
		assert.equal(readFileSync(join(agentDir, "factory-instructions.md"), "utf8"), "Private preferences.");
	},
);

test(
	"busy submissions steer by default, follow-up remains explicit and only delivered messages enter the chat",
	timeout,
	async (t) => {
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const { post, state, until } = await connect(t, "intake", true, true, (pi) => {
			scriptedProvider(pi);
			pi.on("tool_call", async (e) => {
				if (e.toolName === "inspect") {
					entered.resolve();
					await release.promise;
				}
			});
		});
		try {
			await post("prompt", { text: "Start planning" });
			await entered.promise;
			const markup = composer(await state()).value;
			assert.ok(markup.indexOf("Steer now") < markup.indexOf("Follow up"));
			await post("followUp", { text: "After the turn" });
			await post("prompt", { text: "Urgent change" });
			const queued = await until((s) => s.submissions.length === 2);
			assert.equal(queued.submissions[0].text, "Urgent change");
			assert.equal(queued.submissions[1].text, "After the turn");
			assert.match(chat(queued).value, /Queued for next turn/);
			assert.match(chat(queued).value, /Queued as follow-up/);
			assert.equal(queued.chat.filter((l) => l.label === "you").length, 1);
		} finally {
			release.resolve();
		}
		const done = await until((s) => !s.busy && s.chat.some((c) => c.text === "Follow-up received."));
		assert.deepEqual(
			done.chat.map((c) => c.text),
			["Start planning", "Urgent change", "Replanned.", "After the turn", "Follow-up received."],
		);
		assert.equal(done.submissions.length, 0);
		assert.match(chat(done).value, /Delivered/);
	},
);

test("the inbox preserves exact proposal evidence separately from the recorded answer", async (t) => {
	const { factory, session, cwd } = await fixture(t, [], { live: true });
	const evidence = jobs.publish(factory, LEAD, {
		kind: "report",
		title: "Retry & audit",
		summary: "Review",
		content: "Replay produced two duplicate rows.",
	});
	const decision = factory.work.raise({ question: "Import valid rows?", supportingEvidence: [evidence] });
	const render = (history: boolean) =>
		inbox(snapshot(factory, session.getBranch(), "test", cwd, false, new Map()), decision.id, history, new Map())
			.value;
	assert.match(render(false), /Supporting evidence/);
	assert.match(render(false), /Retry &amp; audit/);
	assert.ok(render(false).includes(`data-key="${evidence}"`));
	await factory.work.answer(decision.id, "Import valid rows");
	const answer = factory.state.decision(decision.id).evidence;
	const saved = render(true);
	assert.ok(saved.includes(`data-key="${evidence}"`));
	assert.ok(saved.includes(`data-key="${answer}"`));
});
