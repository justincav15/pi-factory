// Exercise the board at realistic scale using the same branch projection as the browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { activity } from "../ui/client/activity.ts";
import { board } from "../ui/client/board.ts";
import { BoardView } from "../ui/client/board-view.ts";
import { BoardState } from "../ui/client/workstreams.ts";
import { snapshot } from "../ui/projection.ts";
import { fixture } from "./fixture.ts";

test("50 streams expose counts and search without building 250 hidden cards", { timeout: 15000 }, async (t) => {
	const { factory, session, cwd, host, profiles } = await fixture(t, [], { live: true });
	const { work } = factory;
	const a = await jobs.create(factory, { objective: "Account changes" });
	const b = await jobs.create(factory, { objective: "Billing changes" });
	const ids: string[] = [];
	for (let i = 0; i < 250; i++) {
		const item = work.create({
			request: `Task ${i}.`,
			workstream: `Stream ${Math.floor(i / 5)}`,
			jobId: i === 0 ? a.id : i === 1 ? b.id : undefined,
			after: i === 4 ? [ids[0]] : [],
			priority: i === 203 ? "urgent" : "normal",
		});
		ids.push(item.id);
	}
	const proof = factory.state.publish({
		owner: LEAD,
		kind: "report",
		title: "Proof",
		summary: "Checked",
		content: "Result",
	});
	for (let i = 10; i < 15; i++) await work.complete(ids[i], proof);
	work.raise({ question: "Select the billing policy" }, [ids[249], ids[248]]);
	profiles.domainLead.team = "Platform";
	profiles.domainLead.alsoCalls = ["scout"];
	const ready = Promise.withResolvers<string>();
	const gate = Promise.withResolvers<void>();
	host.execute = async (f, run) => {
		if (run.parent === LEAD) {
			await f.delegate(run.id, { profile: "scout", objective: "Trace invoices" });
			await f.collect(run.id);
		} else {
			ready.resolve(run.id);
			await gate.promise;
		}
		return agentResult("completed", "Done");
	};
	await factory.delegate(
		LEAD,
		{ profile: "domainLead", workspace: "read", objective: "Coordinate billing" },
		{ work: ids[0] },
	);
	try {
		const child = await ready.promise;
		const data = snapshot(factory, session.getBranch(), "wide", cwd, false, new Map());
		const view = new BoardView();
		const { state } = view;
		const index = state.read(data);
		assert.equal(index.rows.length, 50);
		assert.equal(index.total, 250);
		assert.ok(index.compact);
		assert.deepEqual(
			index.rows.slice(0, 3).map((r) => r.name),
			["Stream 49", "Stream 40", "Stream 0"],
		);
		assert.equal(index.rows.at(-1)?.name, "Stream 2");
		assert.deepEqual(index.rows[0].counts, [3, 0, 0, 2, 0]);
		assert.deepEqual(index.rows[2].counts, [4, 1, 0, 0, 0]);
		assert.equal(index.rows[2].jobs.length, 2);
		const html = () => board(data, state).value;
		assert.equal(html().match(/data-stream=/g)?.length, 50);
		assert.doesNotMatch(html(), /data-card=|class="monitor"/);
		for (const [filter, name] of [
			["decision", "Stream 49"],
			["active", "Stream 0"],
			["blocked", "Stream 0"],
			["completed", "Stream 2"],
		]) {
			state.filter = filter;
			assert.deepEqual(
				state.visible(index).map((r) => r.name),
				[name],
			);
		}
		state.clear();
		for (const query of ["Stream 0", "TASK 0.", a.branch, b.branch, "Trace invoices", "Domain Lead", child]) {
			state.query = query;
			assert.deepEqual(
				state.visible(index).map((r) => r.name),
				["Stream 0"],
			);
		}
		state.clear();
		state.team = "Platform";
		assert.equal(state.visible(index).length, 1);
		state.query = "unknown";
		assert.match(html(), /No matching workstreams/);
		assert.equal(state.reveal(index, child)?.card, ids[0]);
		assert.equal(state.visible(index).length, 50);
		assert.equal(html().match(/data-card=/g)?.length, 5);
		assert.ok(html().includes(a.branch) && html().includes(b.branch));
		view.change(data, "stream", "named:Stream 49");
		assert.equal(html().match(/data-card=/g)?.length, 10);
		assert.match(html(), /Select the billing policy/);
		state.filter = "decision";
		view.change(data, "collapse-streams", "");
		assert.doesNotMatch(html(), /data-card=/);
		view.change(data, "clear-streams", "");
		assert.equal(html().match(/data-card=/g)?.length, 5);
		view.change(data, "expand-streams", "");
		// One stream has five finished tasks. It shows three until someone asks for the rest.
		assert.equal(html().match(/data-card=/g)?.length, 248);
		assert.match(html(), /data-cmd="done" data-key="named:Stream 2" aria-expanded="false">2 more done/);
		view.change(data, "done", "named:Stream 2");
		assert.equal(html().match(/data-card=/g)?.length, 250);
		view.change(data, "done", "named:Stream 2");
		const card = (id: string) => html().includes(`data-card="${id}"`);
		assert.deepEqual(ids.slice(10, 15).map(card), [false, false, true, true, true]);
		assert.equal(state.reveal(index, ids[10])?.card, ids[10]);
		assert.ok(card(ids[10]));
		view.change(data, "collapse-streams", "");
		assert.doesNotMatch(html(), /data-card=/);
		view.change(data, "live-strip", "");
		assert.match(html(), /class="monitor"/);
		const metrics = activity(data, "").value;
		assert.match(metrics, /Verified tasks per hour/);
		assert.match(metrics, /Cost per verified task/);
		assert.match(metrics, /Splitting one request/);
	} finally {
		gate.resolve();
		await factory.collect(LEAD);
	}
});

test("the density threshold keeps explicit choices through new snapshots, filters and regrouping", async (t) => {
	const { factory, session, cwd } = await fixture(t, [], { live: true });
	const read = () => snapshot(factory, session.getBranch(), "small", cwd, false, new Map());
	const view = new BoardView();
	const { state } = view;
	const tasks = Array.from({ length: 5 }, (_, i) =>
		factory.work.create({ request: `Update ${i}`, workstream: `Area ${i}` }),
	);
	const first = read();
	assert.equal(board(first, state).value.match(/data-card=/g)?.length, 5);
	view.change(first, "stream", "named:Area 0");
	view.change(first, "stream", "named:Area 1");
	view.change(first, "stream", "named:Area 1");
	const extra = factory.work.create({ request: "Urgent fix", priority: "urgent", workstream: "<Release>" });
	const next = read();
	const dense = board(next, state).value;
	assert.match(dense, /&lt;Release&gt;/);
	assert.equal(dense.match(/data-card=/g)?.length, 1);
	assert.ok(dense.includes(tasks[1].id));
	state.filter = "blocked";
	assert.equal(state.visible(state.read(next)).length, 0);
	await factory.work.amend(tasks[1].id, { workstream: "Renamed", schedulingNote: "New boundary" });
	await factory.work.cancel(extra.id);
	const latest = read();
	assert.equal(state.reveal(state.read(latest), tasks[1].id)?.row.name, "Renamed");
	assert.equal(board(latest, state).value.match(/data-card=/g)?.length, 4);
	assert.equal(state.read(latest).targets.has(extra.id), false);
	assert.equal(board(latest, new BoardState()).value.match(/data-card=/g)?.length, 5);
});

test("expanded cards keep one preview and the full scheduling context without duplicating lane counts", async (t) => {
	const { factory, session, cwd } = await fixture(t, [], { live: true });
	const task = factory.work.create({
		request: "Validate imports before publishing a new contact list",
		workstream: "Imports",
		priority: "urgent",
		schedulingNote: 'Independent of the "Export" workstream.',
	});
	factory.work.create({ request: "Update help", workstream: "Imports", after: [task.id] });
	factory.work.raise({ question: "Keep partially valid files?" }, [task.id]);
	const data = snapshot(factory, session.getBranch(), "previews", cwd, false, new Map());
	const state = new BoardState();
	const html = board(data, state).value;
	assert.doesNotMatch(html, /class="lane-count|class="monitor"/);
	assert.equal(html.match(/class="owner"/g)?.length, 2);
	assert.equal(html.match(/class="caption"/g)?.length, 2);
	assert.match(html, /class="caption">Keep partially valid files\?/);
	assert.match(html, /class="caption">Waiting on Validate imports/);
	assert.match(html, /Independent of the &quot;Export&quot; workstream/);
	state.expanded.set("named:Imports", false);
	const collapsed = board(data, state).value;
	assert.match(collapsed, /aria-description="1 To do, 0 Working, 0 Checking, 1 Needs you, 0 Done"/);
	assert.doesNotMatch(collapsed, /data-card=/);
});

test("standalone decisions remain accessible without double counting their waiting child", async (t) => {
	const { factory, session, cwd, host } = await fixture(t, [], { live: true });
	host.execute = async (f, r) => agentResult("completed", await f.ask(r.id, { question: "Include drafts?" }));
	const child = await factory.delegate(LEAD, { profile: "scout", objective: "Inspect reports" });
	await factory.collect(LEAD);
	const decision = factory.work.raise({ question: "Include drafts?" }, [], [child]);
	const data = snapshot(factory, session.getBranch(), "question", cwd, false, new Map());
	const state = new BoardState();
	const index = state.read(data);
	assert.equal(index.total, 1);
	assert.equal(index.rows[0].counts[3], 1);
	assert.equal(state.reveal(index, child)?.card, decision.id);
	assert.match(board(data, state).value, /Include drafts/);
	await factory.work.answer(decision.id, "Yes");
	await factory.collect(LEAD);
});
