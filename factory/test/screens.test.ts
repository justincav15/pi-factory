// Check what each screen shows first, what it folds away and what it must never hide.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { defaultProfiles } from "../core/config.ts";
import { LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { activity } from "../ui/client/activity.ts";
import type { Run, Snapshot } from "../ui/client/common.ts";
import { inspector } from "../ui/client/details.ts";
import { inbox } from "../ui/client/inbox.ts";
import { RoleEditor } from "../ui/client/roles.ts";
import { search } from "../ui/client/search.ts";
import { tree } from "../ui/client/tree.ts";
import { snapshot } from "../ui/projection.ts";
import type { Settings } from "../ui/settings.ts";
import { fixture } from "./fixture.ts";

/** One finished worker on one task and branch. Tests change copies of these records to reach other states. */
async function session(t: TestContext) {
	const { factory, session, cwd } = await fixture(t, [], { live: true });
	const job = await jobs.create(factory, { objective: "Greet people" });
	const work = factory.work.create({ requestRef: job.requirements, jobId: job.id, workstream: "Greetings" });
	const assignment = { profile: "worker", objective: "hello.txt", acceptance: ["It greets."], scope: ["hello.txt"] };
	const id = await factory.delegate(LEAD, assignment, { work: work.id });
	await factory.collect(LEAD);
	const data = snapshot(factory, session.getBranch(), "screens", cwd, false, new Map());
	const [run] = data.runs;
	const agent = (id: string, changes: Partial<Run> = {}): Run => ({
		...run,
		id,
		changed: undefined,
		changedCount: undefined,
		patchRef: undefined,
		...changes,
	});
	return { data, run, agent, job: data.jobs[0], work: data.work[0], id };
}
const closed = '<div class="folds">';
/** What the operator sees before opening anything. */
const visible = (html: string) => html.split(closed)[0];
const rows = (html: string) => [...html.matchAll(/<summary>.*?<span>(.*?)<\/span>(?:<small>(.*?)<\/small>)?/g)];

test("an agent shows its result first and names what every closed section holds", async (t) => {
	const { data, id } = await session(t);
	const html = inspector(data, id).value;
	assert.match(visible(html), /Completed[\s\S]*hello\.txt[\s\S]*Result<\/h3><p class="prose">Done\./);
	assert.doesNotMatch(html, /class="fold"[^>]* open/);
	const sections = rows(html).map(([, name, hint]) => [name, hint]);
	assert.deepEqual(
		sections.map(([name]) => name),
		["Changes", "Assignment", "Evidence", "Details"],
	);
	assert.equal(sections[0][1], "1 file, waiting for review");
	assert.equal(sections[1][1], "1 goal, 1 path, 1 input");
	for (const [name, hint] of sections) assert.ok(hint, name);
});

test("anything that needs a look stays in view", async (t) => {
	const { data, run, agent, job, work } = await session(t);
	const check = { command: "npm test", tree: "t", exitCode: 1, passed: false, evidence: "a-1@1" };
	const show = (changes: Partial<Run>, others: Run[] = []) =>
		visible(inspector({ ...data, runs: [{ ...run, ...changes }, ...others] }, run.id).value);
	assert.match(show({ check }), /alert red"><h3>Check failed[\s\S]*npm test/);
	const stale = { passed: true, evidence: "a-1@1", stale: true };
	assert.match(show({ check: { ...check, passed: true }, verification: stale }), /Check needs updating/);
	assert.match(show({ rejection: "It breaks greetings." }), /Patch rejected<\/h3><p>It breaks greetings\./);
	assert.match(show({ stale: ["a-2@1"] }), /Inputs changed[\s\S]*a-2@1/);
	assert.match(
		show({ overlaps: ["run-2"] }, [agent("run-2", { objective: "Also greets" })]),
		/overlap[\s\S]*Also greets/,
	);
	const checkChanges = [{ path: "test/a.ts", added: 0, removed: 3 }];
	assert.match(show({ checkChanges }), /Verification files changed[\s\S]*test\/a\.ts · \+0 −3/);
	assert.match(show({ status: "waiting", question: { question: "Formal or casual?" } }), /Formal or casual\?/);
	assert.match(show({ status: "failed", summary: "No access." }), /Why it failed<\/h3><p class="prose">No access\./);

	const base = { repository: "team/app", base: "main", mode: "pr", title: "Greet", number: 7, updated: 0 } as const;
	for (const [stage, status] of [
		["blocked", "Blocked"],
		["checking", "Checking"],
		["open", "Done"],
	] as const) {
		const delivered = { ...job, commit: "abc", delivery: { ...base, stage, note: "A review is missing." } };
		const finished = [{ ...work, status: "done" as const, phase: "done" }];
		for (const id of [job.id, work.id]) {
			const html = visible(inspector({ ...data, jobs: [delivered], work: finished }, id).value);
			assert.match(html, new RegExp(`class="status \\w+"><i></i>${status}<`));
			assert.match(html, /pull\/7"[\s\S]*PR #7[\s\S]*A review is missing\./);
			assert.equal(html.includes("alert red"), stage === "blocked");
		}
	}
	const operations = [{ id: "op-1", job: job.id, action: "verify", status: "running" as const, started: 0 }];
	assert.match(
		visible(inspector({ ...data, operations }, job.id).value),
		/Verify[\s\S]*data-cmd="cancel" data-key="op-1"/,
	);
});

test("the tree folds finished branches and never a failure, a question or a patch nobody reviewed", async (t) => {
	const { data, run, agent } = await session(t);
	const draw = (runs: Run[], folds = new Map<string, boolean>()) => {
		const html = tree({ ...data, runs } as Snapshot, folds).value;
		const nodes = [...html.matchAll(/class="node" data-cmd="inspect" data-key="(.*?)"/g)].map(([, id]) => id);
		return { nodes, chips: [...html.matchAll(/class="chip".*?<span>(.*?)<\/span>/g)].map(([, text]) => text) };
	};
	const race = agent("race", { profile: "race", workflow: { step: "", workers: 2, active: 0, tokens: 0, cost: 0 } });
	const tries = [
		agent("try-1", { parent: "race", within: "race", changedCount: 1, integrated: "tree" }),
		agent("try-2", { parent: "race", within: "race", changedCount: 1, status: "failed" }),
	];
	assert.deepEqual(draw([race, ...tries]), { nodes: ["race"], chips: ["2 agents, 1 kept"] });
	const opened = draw([race, ...tries], new Map([["tree-race", true]]));
	assert.deepEqual(opened, { nodes: ["race", "try-1", "try-2"], chips: ["2 agents, 1 kept"] });
	// A workflow that failed or still runs has not dealt with its agents yet.
	for (const status of ["failed", "running"] as const)
		assert.deepEqual(draw([{ ...race, status }, ...tries]).nodes, ["race", "try-1", "try-2"]);
	const lost = Array.from({ length: 5 }, (_, i) =>
		agent(`lost-${i}`, { parent: "race", within: "race", status: "failed" }),
	);
	assert.equal(draw([{ ...race, status: "failed" }, ...lost]).nodes.length, 6);

	const quiet = ["a", "b", "c", "d"].map((id) => agent(id));
	assert.deepEqual(draw(quiet.slice(1)).nodes, ["b", "c", "d"]);
	const open = [
		agent("failed", { status: "failed" }),
		agent("asks", { status: "waiting" }),
		{ ...run, id: "patch" },
		agent("calm"),
		agent("calm-1", { parent: "calm" }),
		agent("stuck"),
		agent("stuck-1", { parent: "stuck", status: "failed" }),
	];
	assert.deepEqual(draw([...quiet, ...open]).nodes, ["failed", "asks", "patch", "stuck", "stuck-1"]);
	assert.deepEqual(draw([...quiet, ...open]).chips, ["5 agents"]);
});

test("activity groups agents by task and opens the ones a filter asks for", async (t) => {
	const { data, run, agent, work } = await session(t);
	const other = agent("run-2", { work: undefined, status: "failed", objective: "Look around" });
	const s = { ...data, runs: [run, other] };
	const html = activity(s, "").value;
	const names = rows(html).map(([, name]) => name);
	assert.deepEqual(new Set(names), new Set(["Not part of a task", work.objective, "More numbers"]));
	assert.equal(names.at(-1), "More numbers");
	assert.doesNotMatch(html, /class="fold"[^>]* open/);
	assert.match(activity(s, "failed").value, /data-fold="runs-" open>.*Not part of a task[\s\S]*Look around/);
	assert.doesNotMatch(activity(s, "failed").value, new RegExp(`data-fold="runs-${work.id}"`));
});

test("search groups what it finds, starts with a few and says when nothing matches", async (t) => {
	const { data, agent } = await session(t);
	const runs = Array.from({ length: 9 }, (_, i) => agent(`run-${i}`, { objective: `Part ${i}` }));
	const html = search({ ...data, runs }, "").value;
	assert.deepEqual(
		[...html.matchAll(/<h3>(.*?) <small>(.*?)<\/small>/g)].map(([, name, count]) => `${name} ${count}`),
		["Tasks 1", "Agents 6 of 9", "Branches 1", `Files ${data.artifacts.length}`],
	);
	assert.match(search({ ...data, runs }, "part 3").value, /Agents <small>1<\/small>[\s\S]*Part 3/);
	assert.match(search(data, "nowhere").value, /No matching records/);
});

test("a recommendation appears once, on the option it argues for or on its own", async (t) => {
	const { data, work } = await session(t);
	const choices = ["Formal", "Casual"].map((label) => ({ label, pros: "Good.", cons: "Bad." }));
	const decision = { id: "decision-1", work: [work.id], questions: [], created: 0, question: "Which tone?", choices };
	const show = (recommendation: string) =>
		inbox(
			{ ...data, decisions: [{ ...decision, recommendation, rationale: "Fits the brand." }] },
			"",
			false,
			new Map(),
		).value;
	for (const [recommendation, block] of [
		["Casual", false],
		["Ask the brand team", true],
	] as const) {
		const html = show(recommendation);
		assert.equal(html.split("Fits the brand.").length - 1, 1);
		assert.equal(html.includes("Lead recommendation"), block);
		assert.ok(html.indexOf("Which tone?") < html.indexOf("Compare options"));
		assert.ok(html.indexOf("Compare options") < html.indexOf("Affected work"));
	}
});

test("saving a form changes only the settings it shows", () => {
	const settings = {
		revision: "1",
		overrides: { worker: { team: "Core", alsoCalls: ["scout"], tools: ["read", "edit"] } },
		limit: 8,
		delivery: { repository: "team/app", base: "main", mode: "pr" },
		defaults: defaultProfiles,
	} as unknown as Settings;
	const editor = new RoleEditor(settings);
	const save = (fields: Record<string, string[]>) => {
		const values = new FormData();
		for (const [name, all] of Object.entries(fields)) for (const value of all) values.append(name, value);
		editor.apply(values, (name) => name in fields);
	};
	editor.select("worker");
	save({ purpose: ["Builds one thing."] });
	assert.deepEqual(settings.overrides.worker, {
		team: "Core",
		alsoCalls: ["scout"],
		tools: ["read", "edit"],
		purpose: "Builds one thing.",
	});
	assert.equal(settings.limit, 8);
	assert.equal(settings.delivery?.mode, "pr");
	// A list the form shows with nothing ticked is a choice.
	save({ capabilities: [], alsoCalls: [], tools: defaultProfiles.worker.tools });
	assert.deepEqual(settings.overrides.worker, { team: "Core", purpose: "Builds one thing.", capabilities: [] });
	editor.team = true;
	save({ limit: [""], delivery: ["merge"] });
	assert.equal(settings.limit, null);
	assert.equal(settings.delivery?.mode, "merge");
	assert.equal(settings.overrides.worker.purpose, "Builds one thing.");
});
