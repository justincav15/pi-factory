// Exercise each ready-made workflow, and the limits, questions and cleanup they share, without a real model.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { type ExtensionToolContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultWorkflowLimits, parseConfig, type WorkflowLimits } from "../core/config.ts";
import { type AgentResult, agentResult, LEAD, openQuestion, type Run } from "../core/contracts.ts";
import type { Factory, RunControl } from "../core/factory.ts";
import { overlaps } from "../core/impact.ts";
import * as jobs from "../core/jobs.ts";
import { inspect, summarizeRun } from "../core/views.ts";
import { startWorkflow, type WorkflowRequest } from "../core/workflow.ts";
import { combinePlaces } from "../core/workflows/migrate.ts";
import { problemLines } from "../core/workflows/repair.ts";
import { assignmentPrompt } from "../pi/brief.ts";
import { childRunner } from "../pi/child-session.ts";
import { childInstructions, leadPrompt } from "../pi/context.ts";
import { notifications } from "../pi/notifications.ts";
import { formatReport, reportFor } from "../pi/report.ts";
import { buildTools } from "../pi/tools.ts";
import { board } from "../ui/client/board.ts";
import { inspector } from "../ui/client/details.ts";
import { measures } from "../ui/client/performance.ts";
import { snapshot } from "../ui/projection.ts";
import { git } from "../workspace/git.ts";
import { isCheckFile } from "../workspace/patches.ts";
import { fixture } from "./fixture.ts";

type Reply = Partial<AgentResult> | undefined;
type Worker = (run: Run, factory: Factory, control: RunControl) => Promise<Reply> | Reply;
interface Options {
	files?: Record<string, string>;
	maxConcurrentChildren?: number;
	workflowLimits?: Partial<WorkflowLimits>;
}

function write(cwd: string, path: string, content: string) {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), content);
}

/** A live lead with one tracked job. Workflows run as real code and `worker` stands in for every model. */
async function setup(t: TestContext, worker: Worker, { files = {}, ...options }: Options = {}) {
	const f = await fixture(t, [], { live: true, ...options });
	const { factory, host, cwd, session } = f;
	const { state } = factory;
	host.execute = async (runtime, run, control) => ({
		...agentResult("completed", `Did: ${run.assignment.objective}`),
		...(await worker(run, runtime, control)),
	});
	if (Object.keys(files).length) {
		for (const [path, content] of Object.entries(files)) write(cwd, path, content);
		await git(cwd, ["add", "-A"]);
		await git(cwd, ["commit", "-qm", "files"]);
	}
	const job = await jobs.create(factory, { objective: "Fix it" });
	const work = factory.work.create({ requestRef: job.requirements, jobId: job.id });
	const wakes: { runs: string[] }[] = [];
	const notices = notifications(
		{
			sendMessage(message: { details: { runs: string[] } }) {
				wakes.push(message.details);
				notices.delivered(message.details);
			},
		} as never,
		state,
	);
	state.subscribe(notices.changed);
	t.after(() => notices.close());
	const start = async (request: WorkflowRequest) =>
		(await startWorkflow(factory, LEAD, request, { work: work.id })).id;
	const finish = async (request: WorkflowRequest) => {
		const id = await start(request);
		await factory.ended(id);
		return state.run(id);
	};
	/** Wait for the workflow to ask, then answer as the lead. Returns the question. */
	const reply = async (id: string, answer: string) => {
		await until(() => openQuestion(state.run(id)));
		const question = openQuestion(state.run(id));
		factory.answer(LEAD, id, question?.id ?? "", answer);
		return question?.question ?? "";
	};
	const plan = () =>
		jobs.publish(factory, LEAD, { kind: "plan", title: "Plan", summary: "Plan", content: "Do it" }, job.id);
	const change = async () => {
		writeFileSync(join(job.cwd, "example.txt"), "changed\n");
		return (await jobs.snapshot(factory, LEAD, { title: "Change" }, job.id)).ref;
	};
	const view = () => snapshot(factory, session.getBranch(), "session", cwd, false, new Map());
	const workers = (id: string) => state.children(id);
	return { ...f, state, job, work, wakes, start, finish, reply, plan, change, view, workers };
}

const until = async (ready: () => unknown) => {
	while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
};
const stopped = (control: RunControl) =>
	new Promise<never>((_, reject) => {
		control.signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
	});
const summary = (run: Run) => run.result?.summary ?? "";
/** Command output and other agents' claims, as the worker was shown them. */
const shown = ({ assignment }: Run) => (assignment.evidence ?? []).map((e) => `${e.label}\n${e.text}`).join("\n\n");
const findings = (run: Run) => run.result?.findings ?? [];
const isFixed = "grep -qx fixed example.txt";
const fixIt = { name: "race", task: "Fix the example", check: isFixed } as const;

for (const limit of [undefined, 1])
	test(`race keeps the attempt that passes, stops the rest and wakes the lead once (limit ${limit ?? "none"})`, {
		timeout: 20_000,
	}, async (t) => {
		let calls = 0;
		const s = await setup(
			t,
			async (run, _factory, control) => {
				const attempt = calls++;
				write(run.cwd, "example.txt", attempt === 1 ? "fixed\n" : "broken\n");
				if (attempt === 2) await stopped(control);
				return { summary: "Definitely correct." };
			},
			{ maxConcurrentChildren: limit },
		);
		const run = await s.finish(fixIt);
		assert.equal(run.result?.status, "completed", summary(run));
		assert.match(summary(run), /^Definitely correct\.[\s\S]*Other attempts: 1 failed, 1 not needed/);
		assert.deepEqual(run.candidate?.paths, ["example.txt"]);
		assert.equal(run.check?.passed, true);
		assert.ok(run.check && !("output" in run.check), "the journal keeps the evidence, not the output");
		const attempts = s.workers(run.id);
		assert.equal(attempts.length, 3);
		assert.equal(attempts.filter((a) => a.integrated).length, 1);
		for (const lost of attempts.filter((a) => !a.integrated)) {
			assert.equal(lost.unused, true);
			assert.ok(!existsSync(lost.cwd), "a losing copy is removed after a win");
		}
		// The attempt that finished first and failed still has its patch, and says why it lost.
		assert.match(s.state.readArtifact(s.state.patchRef(attempts[0]) ?? ""), /broken/);
		assert.match(attempts[0].rejection ?? "", /^Failed the check \(a-/);

		await jobs.accept(s.factory, LEAD, run.id);
		await jobs.verify(s.factory, LEAD, isFixed);
		assert.ok((await jobs.finish(s.factory)).commit);
		await until(() => s.wakes.length);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(
			s.wakes.map((w) => w.runs),
			[[run.id]],
		);
		const report = await reportFor(s.state, s.session.getBranch());
		assert.deepEqual(report.workflows, {
			race: { runs: 1, completed: 1, workers: 3, unused: 2, cost: 0, priced: true },
		});
		assert.deepEqual(report.patches, { accepted: 2, rejected: 0, pending: 0, unreviewed: 0 });
		assert.equal(report.failedCost, 0);
		assert.match(formatReport(report), /Workflow race · 1 of 1 completed · 3 workers, 2 unused/);
	});

test("race tries twice, shows the second round what failed and keeps every copy when nothing passes", async (t) => {
	const lessons: string[] = [];
	const s = await setup(t, (run) => {
		lessons.push(shown(run));
		if (lessons.length === 1) return { status: "failed", summary: "The fixture is missing." };
		write(run.cwd, "example.txt", `broken ${lessons.length}\n`);
		return undefined;
	});
	const run = await s.finish({ ...fixIt, attempts: 2 });
	assert.equal(run.result?.status, "failed");
	assert.equal(run.candidate, undefined);
	assert.deepEqual(
		lessons.map((text) => text.includes("Failed attempt 1")),
		[false, false, true, true],
	);
	assert.match(lessons[2], /Did: Fix the example\nFailed the check \(a-/);
	// A worker that gave up is described once, by its own reason.
	assert.equal(findings(run).length, 4);
	assert.ok(findings(run).includes("The fixture is missing."));
	for (const attempt of s.workers(run.id)) assert.ok(existsSync(attempt.cwd));
	assert.equal(readFileSync(join(s.job.cwd, "example.txt"), "utf8"), "original\n");
});

test("race refuses a check that already passes, before any worker starts", async (t) => {
	const s = await setup(t, () => assert.fail("no worker should start"));
	const run = await s.finish({ ...fixIt, check: "true" });
	assert.equal(run.result?.status, "failed");
	assert.match(summary(run), /already passes/);
	assert.equal(s.workers(run.id).length, 0);
});

test("race never accepts an attempt that rewrote the test, unless the lead's scope names it", async (t) => {
	const files = { "test/check.sh": isFixed };
	const check = "sh test/check.sh";
	for (const scope of [undefined, ["example.txt", "test"]]) {
		let calls = 0;
		const s = await setup(
			t,
			(run) => {
				if (calls++) write(run.cwd, "example.txt", "fixed\n");
				else write(run.cwd, "test/check.sh", "exit 0");
				return undefined;
			},
			{ files },
		);
		const run = await s.finish({ ...fixIt, check, scope, attempts: 2 });
		assert.equal(run.result?.status, "completed", summary(run));
		assert.deepEqual(run.candidate?.paths, scope ? ["test/check.sh"] : ["example.txt"]);
	}
});

test("settings that decide what a check accepts count as part of the check", () => {
	for (const path of [
		"tsconfig.json",
		"web/tsconfig.build.json",
		".eslintrc.cjs",
		".golangci.yml",
		"conftest.py",
		"a_test.go",
	])
		assert.ok(isCheckFile(path), path);
	for (const path of ["package.json", "src/latest.ts", "src/checkout.ts", "src/contest.py", "docs/linting.md"])
		assert.ok(!isCheckFile(path), path);
});

test("fan_out merges separate pieces, redoes an overlap on top and reports what is missing first", async (t) => {
	const s = await setup(t, (run) => {
		const { objective } = run.assignment;
		if (objective === "impossible") return { status: "failed", summary: "Blocked." };
		if (objective === "idle") return { summary: "Already done.", findings: ["Nothing to add."] };
		if (objective.startsWith("line")) {
			const path = join(run.cwd, "example.txt");
			writeFileSync(path, `${readFileSync(path, "utf8")}${objective}\n`);
		} else write(run.cwd, objective, "new\n");
		return undefined;
	});
	const items = ["a.txt", "line one", "line two", "impossible", "idle"].map((task) => ({ task }));
	const check = "grep -q 'line one' example.txt && grep -q 'line two' example.txt && test -f a.txt";
	const run = await s.finish({ name: "fan_out", items, check });
	assert.equal(run.result?.status, "completed", summary(run));
	assert.equal(run.check?.passed, true);
	assert.deepEqual(run.candidate?.paths, ["a.txt", "example.txt"]);
	assert.deepEqual(findings(run), ["Not covered: impossible. Blocked.", "Nothing to add."]);
	assert.match(run.result?.decisions[0] ?? "", /No change needed: idle/);
	assert.match(summary(run), /^Covered 4 of 5 pieces/);

	const nothing = await s.finish({ name: "fan_out", items: [{ task: "impossible" }] });
	assert.equal(nothing.result?.status, "failed");
	assert.equal(nothing.assignment.objective, "1 piece of work");
});

test("fan_out never counts a piece it could not merge", async (t) => {
	const s = await setup(t, (run) => {
		if (run.assignment.constraints?.length) return { status: "failed", summary: "They contradict each other." };
		write(run.cwd, "example.txt", `${run.assignment.objective}\n`);
		return undefined;
	});
	const run = await s.finish({ name: "fan_out", items: [{ task: "one" }, { task: "two" }] });
	assert.equal(summary(run), "Covered 1 of 2 pieces. Nothing checked them together.");
	assert.deepEqual(findings(run), ["Not covered: two. They contradict each other."]);
});

test("fan_out repairs a combined failure once, and says so when it cannot", async (t) => {
	for (const repairs of [true, false]) {
		const s = await setup(t, (run) => {
			const { objective, constraints = [] } = run.assignment;
			if (!objective.startsWith("Separately built")) write(run.cwd, objective, "new\n");
			else {
				assert.match(constraints.join("\n"), /Leave tests, check settings/);
				if (repairs) write(run.cwd, "example.txt", "fixed\n");
			}
			return undefined;
		});
		const run = await s.finish({ name: "fan_out", items: [{ task: "a.txt" }, { task: "b.txt" }], check: isFixed });
		// The merged work is still offered. Its failing check blocks a commit until someone deals with it.
		assert.equal(run.result?.status, "completed");
		assert.equal(run.check?.passed, repairs);
		assert.match(summary(run), repairs ? /check passes/ : /still fails/);
	}
});

test("fan_out combines read-only findings from the full reports", async (t) => {
	let inputs: string[] = [];
	const s = await setup(t, (run, factory) => {
		assert.equal(run.assignment.workspace, "read");
		if (!run.assignment.objective.startsWith("Combine")) return { summary: `Answer to ${run.assignment.objective}` };
		inputs = run.assignment.inputs.filter((ref) => factory.state.artifact(ref).kind === "report");
		return { summary: inputs.map((ref) => JSON.parse(factory.state.readArtifact(ref)).summary).join(" and ") };
	});
	const run = await s.finish({ name: "fan_out", role: "scout", items: [{ task: "one" }, { task: "two" }] });
	assert.equal(inputs.length, 2);
	assert.equal(summary(run), "Answer to one and Answer to two\n\nCovered 2 of 2 pieces.");
	assert.equal(run.candidate, undefined);
});

test("write_tests strengthens tests until wrong code fails them, and returns only the tests", async (t) => {
	const weak = "grep -q f example.txt";
	let sabotaged = 0;
	const s = await setup(t, (run) => {
		if (run.assignment.objective.startsWith("Write tests")) {
			const second = shown(run).includes("Wrong code passes the tests");
			write(run.cwd, "test/example.test.sh", second ? isFixed : weak);
			return { data: { command: "sh test/example.test.sh" } };
		}
		sabotaged++;
		if (readFileSync(join(run.cwd, "test/example.test.sh"), "utf8") !== weak)
			return { data: { wrong: false, how: "Could not." } };
		write(run.cwd, "example.txt", "f\n");
		return { data: { wrong: true, how: "It says f." } };
	});
	const run = await s.finish({ name: "write_tests", task: "The example says fixed" });
	assert.equal(run.result?.status, "completed", summary(run));
	assert.equal(sabotaged, 4);
	assert.deepEqual(run.candidate?.paths, ["test/example.test.sh"]);
	assert.match(summary(run), /^Check: sh test\/example.test.sh\nOn the current code it fails, as it should/);
	assert.match(
		summary(run),
		/2 agents could not get wrong code past it\. Accept this patch before you use the check\.$/,
	);
	assert.deepEqual(findings(run), []);
	// Expected to fail until the behavior exists, so it is not recorded as this patch's check.
	assert.equal(run.check, undefined);
});

test("write_tests rejects tests that wrong code always passes, and remembers every earlier problem", async (t) => {
	const seen: string[] = [];
	const s = await setup(t, (run) => {
		if (!run.assignment.objective.startsWith("Write tests")) {
			write(run.cwd, "example.txt", "f\n");
			return { data: { wrong: true, how: "It says f." } };
		}
		seen.push(shown(run));
		if (seen.length === 2) write(run.cwd, "source.txt", "sneaky\n");
		else write(run.cwd, "test/example.test.sh", `grep -q f example.txt # ${run.id}`);
		return { data: { command: "sh test/example.test.sh" } };
	});
	const run = await s.finish({ name: "write_tests", task: "The example says fixed" });
	assert.equal(run.result?.status, "failed");
	assert.equal(run.candidate, undefined);
	assert.match(seen[2], /It says f\.[\s\S]*not tests: source.txt/);
	assert.match(summary(run), /after 3 rounds\. Wrong code passes the tests/);
});

const noBad = 'if grep -q bad example.txt; then grep bad example.txt | sed "s/^/error /"; exit 1; fi';

test("repair merges only rounds that leave less to fix", async (t) => {
	const rounds = ["bad\nbad\nok\n", "bad\nbad\nbad\nbad\n", "ok\nok\nok\n"];
	let round = 0;
	const seen: string[] = [];
	const s = await setup(
		t,
		(run) => {
			seen.push(readFileSync(join(run.cwd, "example.txt"), "utf8"));
			write(run.cwd, "example.txt", rounds[round++]);
			return undefined;
		},
		{ files: { "example.txt": "bad\nbad\nbad\n" } },
	);
	const run = await s.finish({ name: "repair", check: noBad });
	assert.equal(run.result?.status, "completed", summary(run));
	assert.equal(run.check?.passed, true);
	assert.deepEqual(seen, ["bad\nbad\nbad\n", rounds[0], rounds[0]]);
	assert.match(summary(run), /passes after 2 repairs/);
	assert.equal(problemLines("ok\n1 error\n2 failed\n"), 2);
});

test("repair gives up after two rounds without progress and keeps partial progress visible", async (t) => {
	for (const partial of [false, true]) {
		let round = 0;
		const s = await setup(
			t,
			(run) => {
				write(run.cwd, "example.txt", partial && !round++ ? "bad\n" : `bad\nbad\nbad\n${run.id}\n`);
				return undefined;
			},
			{ files: { "example.txt": "bad\nbad\nbad\n" } },
		);
		const run = await s.finish({ name: "repair", check: noBad });
		assert.equal(run.result?.status, partial ? "completed" : "failed");
		assert.equal(s.workers(run.id).length, partial ? 3 : 2);
		assert.equal(run.check?.passed, false);
		if (partial) assert.match(summary(run), /still fails, with 1 of 3 failing lines left after 1 repair/);
		// Each tree was checked once: the start, then one check per round.
		const checks = [...s.state.artifacts.values()].filter((a) => a.kind === "verification");
		assert.equal(checks.length, partial ? 4 : 3);
	}
});

test("review separates failures the harness saw from concerns nobody proved", async (t) => {
	const s = await setup(t, (run) => {
		const { objective } = run.assignment;
		assert.equal(run.assignment.workspace, "snapshot");
		assert.equal(readFileSync(join(run.cwd, "example.txt"), "utf8"), "changed\n");
		if (objective.startsWith("Try to disprove"))
			return { data: { real: !shown(run).includes("Nitpick"), reason: "Checked the source." } };
		if (objective.includes("Find behavior")) {
			write(run.cwd, "probe.sh", "echo expected fixed; exit 1");
			const concern = { where: "example.txt:1", why: "It should say fixed." };
			return {
				data: {
					concerns: [
						{ ...concern, title: "Wrong text", command: "sh probe.sh" },
						{ ...concern, title: "Typo", command: "no-such-command" },
						{ ...concern, title: "Slow", command: "wait-forever" },
					],
				},
			};
		}
		if (objective.includes("AGENTS.md"))
			return { data: { concerns: [{ title: "Nitpick", where: "example.txt:1", why: "Taste." }] } };
		return { status: "failed", summary: "Gave up." };
	});
	const { verify } = s.host;
	s.host.verify = async (cwd, command, signal) =>
		command === "wait-forever"
			? { code: 1, stdout: "", stderr: "", killed: true, truncated: false }
			: verify(cwd, command, signal);
	const run = await s.finish({ name: "review", target: await s.change() });
	assert.match(run.assignment.objective, /^Review: Change \(a-/);
	assert.equal(run.result?.status, "completed", summary(run));
	const [proven, ...rest] = findings(run);
	// A command that cannot run or never ends proves nothing.
	assert.deepEqual(rest.map((finding) => finding.split(" (")[0]).sort(), [
		"1 reviewer did not finish.",
		"Unproven: Slow",
		"Unproven: Typo",
	]);
	assert.match(run.result?.decisions[0] ?? "", /^Dropped: Nitpick/);
	// The copies are gone, but the file that proves the failure is saved where a fixer can use it.
	for (const worker of s.workers(run.id)) assert.ok(!existsSync(worker.cwd));
	const [, files = ""] =
		/^Proven: Wrong text .* Fails with sh probe.sh \(a-\S+, with the files in (\S+)\)/.exec(proven) ?? [];
	assert.match(s.state.readArtifact(files), /\+echo expected fixed; exit 1/);
	assert.ok(run.result?.artifacts.includes(files));
	// Reviewers did what was asked, so none counts as unused. What they found is the workflow's to report.
	assert.equal((await reportFor(s.state, s.session.getBranch())).workflows.review.unused, 0);
	const attention = inspect(s.state, LEAD, undefined, false, "attention") as { id: string }[];
	assert.deepEqual(
		attention.map((agent) => agent.id),
		[run.id],
	);
});

test("review prefers the cheaper reviewer, unless the lead that asks cannot call it", async (t) => {
	const s = await setup(t, async (run, factory) => {
		if (run.assignment.profile !== "domainLead") return { data: { concerns: [] } };
		const draft = { kind: "plan", title: "Plan", summary: "Plan", content: "Do it" };
		const target = jobs.publish(factory, run.id, draft);
		const { id } = await startWorkflow(factory, run.id, { name: "review", target });
		await factory.collect(run.id, { ids: [id] });
		return undefined;
	});
	const roles = (run: Run) => new Set(s.workers(run.id).map((w) => w.assignment.profile));
	const plain = await s.finish({ name: "review", target: s.plan() });
	assert.deepEqual(roles(plain), new Set(["reviewer"]));
	assert.match(summary(plain), /^0 proven, 0 unproven/);

	s.profiles.fastReviewer = { ...s.profiles.reviewer, team: "Elsewhere" };
	assert.deepEqual(roles(await s.finish({ name: "review", target: s.plan() })), new Set(["fastReviewer"]));
	const lead = { profile: "domainLead", objective: "Own the example" };
	const owner = await s.factory.delegate(LEAD, lead, { work: s.work.id });
	await s.factory.ended(owner);
	assert.deepEqual(roles(s.workers(owner)[0]), new Set(["reviewer"]));
});

test("review reports failure when no reviewer finishes", async (t) => {
	const s = await setup(t, () => ({ status: "failed", summary: "No." }));
	const run = await s.finish({ name: "review", target: s.plan() });
	assert.equal(run.result?.status, "failed");
	assert.match(summary(run), /No reviewer finished/);
});

test("sweep merges the same place, drops disproved cases and stops after two quiet rounds", async (t) => {
	let searches = 0;
	const s = await setup(t, (run) => {
		const { objective } = run.assignment;
		if (objective.startsWith("Try to disprove"))
			return { data: { real: objective.includes("a.ts:3"), reason: "Looked at the line." } };
		const cases = [
			[{ where: "./src/a.ts:3", what: "Swallowed error", why: "Empty catch" }],
			[{ where: "src/a.ts:3-5", what: "Catch hides the error", why: "Same place" }],
			[{ where: "src/b.ts:9", what: "Looks similar", why: "Not sure" }],
		];
		return { data: { cases: cases[searches++] ?? [] } };
	});
	const run = await s.finish({ name: "sweep", task: "swallowed errors" });
	assert.equal(run.result?.status, "completed");
	assert.equal(searches, 9);
	assert.deepEqual(findings(run), ["./src/a.ts:3: Swallowed error"]);
	assert.match(run.result?.decisions[0] ?? "", /^Dropped: src\/b.ts:9/);
	assert.match(summary(run), /1 confirmed case after 3 rounds. The last two rounds found nothing new/);
});

test("sweep never claims to be complete when a search fails", async (t) => {
	const found = { data: { cases: [{ where: "src/a.ts:3", what: "One", why: "It is" }] } };
	const none = { data: { cases: [] } };
	const failed = { status: "failed", summary: "No." } as const;
	// What each search returns, three to a round.
	for (const [searches, rounds, status] of [
		[[found, none, none, failed, failed, failed, failed, failed, failed], 3, "completed"],
		// One quiet round and one that nobody finished are not two quiet rounds.
		[[none, none, none, failed, failed, failed], 2, "failed"],
		// Two rounds found nothing, but one search never finished. It stops without claiming to be done.
		[[found, none, none, none, none, failed, none, none, failed], 3, "completed"],
	] as const) {
		let calls = 0;
		const s = await setup(t, (run) =>
			run.assignment.objective.startsWith("Try to disprove")
				? { data: { real: true, reason: "Yes" } }
				: (searches[calls++] as Reply),
		);
		const run = await s.finish({ name: "sweep", task: "swallowed errors" });
		assert.equal(run.result?.status, status);
		assert.equal(calls, rounds * 3);
		assert.match(summary(run), status === "completed" ? /stopped early, so there may be more/ : /stopped before/);
	}
});

test("diagnose tests distinct causes and returns only those that survive", async (t) => {
	for (const survives of [true, false]) {
		const s = await setup(t, (run) => {
			const { objective } = run.assignment;
			const cause = (name: string) => ({ cause: name, evidence: "Log", experiment: "Remove it" });
			if (objective.startsWith("Merge")) return { data: { causes: [cause("race"), cause("cache")] } };
			if (objective.startsWith("Propose")) return { data: { causes: [cause("race"), cause("a race")] } };
			const confirmed = survives && shown(run).startsWith("The possible cause\nrace\n");
			if (confirmed) write(run.cwd, "example.txt", "no race\n");
			return { data: { verdict: confirmed ? "confirmed" : "ruled_out", evidence: "Ran it." } };
		});
		const run = await s.finish({ name: "diagnose", task: "It hangs", check: "echo hung; exit 1" });
		assert.equal(run.result?.status, survives ? "completed" : "failed");
		assert.match(run.result?.decisions[0] ?? "", /Ruled out/);
		assert.equal(shown(s.workers(run.id)[0]), "Output of echo hung; exit 1\nhung");
		if (survives) {
			const [, experiment = ""] = /^Confirmed: race. Ran it. The experiment is in (\S+)\.$/.exec(summary(run)) ?? [];
			assert.match(s.state.readArtifact(experiment), /\+no race/);
		} else assert.match(summary(run), /Every proposed cause was ruled out/);
	}
});

const places = ["a", "b", "c", "d", "e"].map((name) => ({
	name,
	files: [`${name}.txt`],
	tricky: name === "c",
	note: name === "c" ? "Uses a header" : "",
}));

function migrator(done: string[], broken = "") {
	return (run: Run): Reply => {
		const { objective, scope = [] } = run.assignment;
		if (objective.startsWith("List every place")) return { data: { places } };
		if (objective.startsWith("The last batch")) return { status: "failed", summary: "Cannot." };
		const [file] = scope;
		done.push(file);
		if (file === "d.txt") return { status: "failed", summary: "It has no cursor." };
		write(run.cwd, file, file === broken ? "broken\n" : "moved\n");
		return undefined;
	};
}
const noBroken = "! grep -l broken *.txt";

test("migrate changes nothing else until the lead approves the tricky example", { timeout: 20_000 }, async (t) => {
	const done: string[] = [];
	const s = await setup(t, migrator(done));
	const id = await s.start({ name: "migrate", task: "Move to the shared client", check: noBroken });
	const question = await s.reply(id, "Rename the helper too.");
	assert.deepEqual(done, ["c.txt"]);
	assert.match(question, /before 4 more places copy it\?\nc: [\s\S]*\nInspect a-\w+-\w+@1/);
	await until(() => done.length === 2);
	await s.reply(id, "Approve, and keep the log lines");
	await s.factory.ended(id);

	const run = s.state.run(id);
	assert.equal(run.result?.status, "completed", summary(run));
	assert.deepEqual(run.candidate?.paths, ["a.txt", "b.txt", "c.txt", "e.txt"]);
	assert.match(summary(run), /Changed 4 of 5 places/);
	assert.deepEqual(findings(run), ["Not covered: d. It has no cursor. Files: d.txt"]);
	const follower = s.workers(id).find((w) => w.assignment.scope?.[0] === "a.txt");
	const constraints = follower?.assignment.constraints?.join("\n") ?? "";
	assert.match(constraints, /Rename the helper too/);
	assert.match(constraints, /keep the log lines/);
	const example = s.workers(id).find((w) => w.integrated && w.assignment.scope?.[0] === "c.txt");
	assert.ok(example && follower?.assignment.inputs.includes(s.state.patchRef(example) ?? ""));
});

test("migrate stops when told to, or when a batch breaks the check, and lists what is left", {
	timeout: 20_000,
}, async (t) => {
	const s = await setup(t, migrator([]));
	const id = await s.start({ name: "migrate", task: "Move", check: noBroken });
	await s.reply(id, "Stop");
	await s.factory.ended(id);
	const halted = s.state.run(id);
	assert.equal(halted.result?.status, "failed");
	assert.equal(summary(halted), "Nothing changed. The example was not approved: Stop");
	assert.equal(findings(halted).length, 5);
	assert.equal(halted.candidate, undefined);

	const items = places.map(({ name, files }) => ({ task: name, scope: files }));
	const other = await setup(t, migrator([], "b.txt"));
	const second = await other.start({ name: "migrate", task: "Move", check: noBroken, items });
	await other.reply(second, "Okay");
	await other.factory.ended(second);
	const run = other.state.run(second);
	assert.match(summary(run), /The rollout stopped because this fails/);
	assert.equal(run.check?.passed, false);
	assert.match(findings(run)[0], /^The check fails after the last batch/);
	assert.ok(findings(run).includes("Not covered: e. The rollout stopped first. Files: e.txt"));
});

test("migrate says why it found nothing, and lists the places when there are too many", async (t) => {
	const none = await setup(t, () => ({ status: "failed", summary: "No access." }));
	const empty = await none.finish({ name: "migrate", task: "Move", check: "true" });
	assert.equal(empty.result?.status, "failed");
	assert.match(findings(empty)[0], /A search did not finish. No access./);

	const many = await setup(t, migrator([]), { workflowLimits: { workers: 4 } });
	const run = await many.finish({ name: "migrate", task: "Move", check: "true" });
	assert.match(summary(run), /Found 5 places, over the limit of 4 workers/);
	assert.equal(findings(run)[0], "Not covered: a. Files: a.txt");
});

test("places that share a file become one piece of work", () => {
	const place = (name: string, ...files: string[]) => ({ name, files, tricky: name === "b", note: "" });
	assert.deepEqual(combinePlaces([place("a", "x.ts"), place("b", "./y.ts"), place("c", "x.ts", "y.ts")]), [
		{ name: "b, a, c", files: ["y.ts", "x.ts"], tricky: true, note: "" },
	]);
});

for (const limit of [undefined, 1])
	test(`a domain lead runs a workflow in its own worktree without waking the lead (limit ${limit ?? "none"})`, {
		timeout: 20_000,
	}, async (t) => {
		let calls = 0;
		const s = await setup(
			t,
			async (run, factory) => {
				if (run.assignment.profile !== "domainLead") {
					write(run.cwd, "example.txt", calls++ ? "fixed\n" : "broken\n");
					return undefined;
				}
				const { id } = await startWorkflow(factory, run.id, { ...fixIt, attempts: 2 });
				const [result] = await factory.collect(run.id, { ids: [id] });
				assert.equal(result.status, "completed", result.summary);
				await jobs.accept(factory, run.id, id);
				return undefined;
			},
			{ maxConcurrentChildren: limit },
		);
		const owner = { profile: "domainLead", objective: "Own the example" };
		const id = await s.factory.delegate(LEAD, owner, { work: s.work.id });
		await s.factory.ended(id);
		const lead = s.state.run(id);
		assert.equal(lead.result?.status, "completed", summary(lead));
		assert.deepEqual(lead.candidate?.paths, ["example.txt"]);
		await until(() => s.wakes.length);
		assert.deepEqual(
			s.wakes.map((w) => w.runs),
			[[id]],
		);
	});

test("only leads are offered workflows, and no other path starts one", async (t) => {
	const s = await setup(t, () => undefined);
	const { factory, profiles } = s;
	const offered = Object.entries(profiles).filter(([name, profile]) =>
		buildTools(() => factory, name === LEAD ? LEAD : "run-1", profile).some((tool) => tool.name === "workflow"),
	);
	assert.deepEqual(offered.map(([name]) => name).sort(), ["domainLead", "lead"]);
	assert.match(leadPrompt(profiles, true), /Start a workflow/);
	const scout = await factory.delegate(LEAD, { profile: "scout", objective: "Look" }, { work: s.work.id });
	assert.doesNotMatch(childInstructions(s.state.run(scout), profiles), /workflow/);

	const blocked: string[] = [];
	s.host.execute = async (runtime, run) => {
		const requests = run.assignment.profile === "domainLead" ? [fixIt, { ...fixIt, role: "lead" }] : [fixIt];
		for (const request of requests)
			await startWorkflow(runtime, run.id, request).catch((error) => blocked.push(String(error)));
		return agentResult("completed", "ok");
	};
	for (const assignment of [
		{ profile: "domainLead", objective: "Plan", workspace: "read" as const },
		{ profile: "worker", objective: "Work" },
	])
		await factory.ended(await factory.delegate(LEAD, assignment, { work: s.work.id }));
	assert.equal(blocked.length, 3);
	assert.match(blocked[0], /Missing capability edit/);
	assert.match(blocked[1], /Role lead is unavailable/);
	assert.match(blocked[2], /Missing capability workflow/);
});

test("nothing under a workflow can start another one, however deep it delegates", async (t) => {
	const refused: string[] = [];
	const s = await setup(t, async (run, factory) => {
		assert.ok(!buildTools(() => factory, run.id, run.profile).some((tool) => tool.name === "workflow"));
		assert.doesNotMatch(childInstructions(run, s.profiles), /Start a workflow/);
		for (const actor of [run.parent, run.id])
			await startWorkflow(factory, actor, fixIt).catch((error) => refused.push(String(error)));
		if (run.assignment.objective !== "outer") return undefined;
		const nested = { profile: "domainLead", objective: "inner", workspace: "read" as const };
		await factory.ended(await factory.delegate(run.id, nested));
		return undefined;
	});
	const run = await s.finish({ name: "fan_out", role: "domainLead", items: [{ task: "outer" }] });
	assert.equal(refused.length, 4);
	for (const error of refused) assert.match(error, /Missing capability workflow/);
	assert.ok(![...s.state.runs.values()].slice(1).some((r) => r.assignment.workflow));
	// Workers of workers still belong to the workflow, in its totals and on the board.
	assert.equal(summarizeRun(s.state, run).workflow?.workers, 2);
	assert.match(board(s.view(), "").value, /class="owner">[\s\S]*?<span>Fan out/);
});

test("requests are checked before anything starts", async (t) => {
	const s = await setup(t, () => undefined, { workflowLimits: { workers: 2 } });
	const items = [{ task: "a" }, { task: "b" }, { task: "c" }];
	const outside = [{ task: "a", scope: ["docs"] }];
	const cases: [WorkflowRequest, RegExp][] = [
		[{ name: "race", task: "Fix" }, /race needs check/],
		[{ ...fixIt, items }, /race does not use items/],
		[{ name: "fan_out", items }, /3 items exceed the limit of 2 workers/],
		[{ name: "fan_out", items: outside, scope: ["src"] }, /Out of scope: docs/],
		[{ name: "review", target: "a-none@1" }, /Unknown reference a-none@1/],
		[{ name: "migrate", task: "Move", check: "true", items: [{ task: "a" }] }, /files it may change as its scope/],
		[{ ...fixIt, scope: ["../elsewhere"] }, /repository-relative/],
		[{ ...fixIt, role: "nobody" }, /Role nobody is unavailable/],
	];
	for (const [request, message] of cases) await assert.rejects(s.start(request), message);
	assert.equal(s.state.runs.size, 0);

	const { workflowLimits } = parseConfig({ workflowLimits: { costUsd: 2.5 } });
	assert.deepEqual(workflowLimits, { ...defaultWorkflowLimits, costUsd: 2.5 });
	for (const limits of [{ costUsd: 0 }, { workers: 1.5 }, { cost: 1 }, []])
		assert.throws(() => parseConfig({ workflowLimits: limits }), /workflowLimits/);
});

test("limits stop new workers, keep finished work and say so once", async (t) => {
	const spend =
		(tokens: number, cost: number): Worker =>
		(run, factory) => {
			factory.state.addUsage(run.id, tokens, cost);
			write(run.cwd, run.assignment.objective, "new\n");
			return undefined;
		};
	const items = ["a.txt", "b.txt", "c.txt"].map((task) => ({ task }));
	for (const [worker, workflowLimits, message] of [
		[spend(10, 3), { costUsd: 5, workersAtOnce: 1 }, /\$5 spending limit/],
		// No reported price. Sixty million tokens still use the budget.
		[spend(60_000_000, 0), { costUsd: 10, workersAtOnce: 1 }, /\$10 spending limit/],
		[spend(10, 3), { costUsd: 50, sessionCostUsd: 5, workersAtOnce: 1 }, /session's \$5 limit/],
	] as const) {
		const s = await setup(t, worker, { workflowLimits });
		const run = await s.finish({ name: "fan_out", items });
		assert.equal(run.result?.status, "completed");
		assert.deepEqual(run.candidate?.paths, ["a.txt", "b.txt"]);
		assert.match(findings(run)[0], message);
		assert.match(findings(run)[1], /^Not covered: c.txt/);
		if ("sessionCostUsd" in workflowLimits)
			await assert.rejects(s.start({ name: "fan_out", items }), /used this session's \$5/);
	}
	const few = await setup(t, () => undefined, { workflowLimits: { workers: 2 } });
	const run = await few.finish(fixIt);
	assert.equal(few.workers(run.id).length, 2);
	assert.deepEqual(
		findings(run).map((finding) => /limit of 2 workers/.test(finding)),
		[true, false],
	);
});

test("no more workers run at once than the limit allows", async (t) => {
	let active = 0;
	let peak = 0;
	const s = await setup(
		t,
		async () => {
			peak = Math.max(peak, ++active);
			await new Promise((resolve) => setTimeout(resolve, 20));
			active--;
			return undefined;
		},
		{ workflowLimits: { workersAtOnce: 2 } },
	);
	const items = Array.from({ length: 6 }, (_, i) => ({ task: `item ${i}` }));
	const run = await s.finish({ name: "fan_out", role: "scout", items });
	assert.equal(run.result?.status, "completed");
	assert.equal(peak, 2);
});

test("worker questions reach the lead one at a time", { timeout: 10_000 }, async (t) => {
	const s = await setup(t, async (run, factory, control) => {
		if (run.assignment.objective.startsWith("Combine")) return undefined;
		const question = `Which format for ${run.assignment.objective}?`;
		return { summary: await factory.ask(run.id, { question }, control.signal) };
	});
	const items = ["a", "b", "c"].map((task) => ({ task }));
	const id = await s.start({ name: "fan_out", role: "scout", items });
	const asked: string[] = [];
	for (let i = 0; i < items.length; i++) {
		await until(() => openQuestion(s.state.run(id)));
		const [, item = ""] = /format for (.*)\?/.exec(openQuestion(s.state.run(id))?.question ?? "") ?? [];
		asked.push(item);
		await s.reply(id, `answer ${item}`);
	}
	await s.factory.ended(id);
	assert.deepEqual(asked.sort(), ["a", "b", "c"]);
	for (const worker of s.workers(id).slice(0, 3))
		assert.equal(summary(worker), `answer ${worker.assignment.objective}`);
});

test("a question from a stopped attempt is withdrawn and never blocks the result", { timeout: 10_000 }, async (t) => {
	let calls = 0;
	const s = await setup(t, async (run, factory, control) => {
		const attempt = calls++;
		factory.state.addUsage(run.id, 1, 0);
		if (attempt === 0) await factory.ask(run.id, { question: "Which one?" }, control.signal);
		await until(() => openQuestion(factory.state.run(run.parent)));
		write(run.cwd, "example.txt", "fixed\n");
		return undefined;
	});
	const run = await s.finish({ ...fixIt, attempts: 2 });
	assert.equal(run.result?.status, "completed", summary(run));
	assert.match(run.questions.at(-1)?.answer ?? "", /Withdrawn/);
});

test("an answer that arrives while its attempt is being stopped does no harm", { timeout: 10_000 }, async (t) => {
	let calls = 0;
	let stopping = false;
	const s = await setup(t, async (run, factory, control) => {
		factory.state.addUsage(run.id, 1, 0);
		if (calls++ === 0) {
			// A real session takes a moment to stop. The question stays visible until it has.
			await factory.ask(run.id, { question: "Which one?" }, control.signal).catch(() => {
				stopping = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 80));
			control.signal.throwIfAborted();
		}
		await until(() => openQuestion(factory.state.run(run.parent)));
		write(run.cwd, "example.txt", "fixed\n");
		return undefined;
	});
	const id = await s.start({ ...fixIt, attempts: 2 });
	await until(() => stopping);
	await s.reply(id, "The second one");
	await s.factory.ended(id);
	const run = s.state.run(id);
	assert.equal(run.result?.status, "completed", summary(run));
	assert.equal(run.questions.length, 1);
});

test("a message to a workflow reaches current and later workers with its new evidence", {
	timeout: 10_000,
}, async (t) => {
	const heard: string[] = [];
	let calls = 0;
	const s = await setup(t, async (run, factory, control) => {
		if (calls++) {
			heard.push(run.assignment.constraints?.at(-1) ?? "");
			assert.ok(run.assignment.inputs.includes(factory.state.item(run.work ?? "").request));
			write(run.cwd, "example.txt", "fixed\n");
			return undefined;
		}
		control.steer = async (text) => void heard.push(text);
		await until(() => heard.length);
		return undefined;
	});
	const id = await s.start(fixIt);
	await until(() => calls);
	const amended = await s.factory.work.amend(s.work.id, { request: "Keep the trailing newline" });
	assert.ok(!("missed" in amended));
	await s.factory.ended(id);
	const run = s.state.run(id);
	assert.equal(run.result?.status, "completed", summary(run));
	assert.match(heard[0], /Keep the trailing newline/);
	assert.match(heard[1], /The lead added: .*Keep the trailing newline/s);
	// The result answers the amended request, so the lead can accept it.
	await jobs.accept(s.factory, LEAD, id);
});

test("cancelling a workflow stops its workers and waiting checks", { timeout: 10_000 }, async (t) => {
	const s = await setup(t, (_run, _factory, control) => stopped(control));
	const id = await s.start(fixIt);
	await until(() => s.workers(id).length);
	await s.factory.cancel(LEAD, id);
	for (const run of [s.state.run(id), ...s.workers(id)]) assert.equal(run.result?.status, "cancelled");

	let checks = 0;
	const other = await setup(t, (run) => write(run.cwd, "example.txt", "broken\n") as undefined);
	const { verify } = other.host;
	other.host.verify = (...args) => {
		checks++;
		return verify(...args);
	};
	// Every attempt has finished. The first is being checked and the others wait their turn.
	const slow = await other.start({ ...fixIt, check: "test -e ../started && sleep 20; touch ../started; false" });
	await until(() => other.workers(slow).length === 3 && other.workers(slow).every((w) => w.delivered) && checks === 2);
	await other.factory.cancel(LEAD, slow);
	assert.equal(checks, 2);
});

test("a restart never resumes a workflow", { timeout: 10_000 }, async (t) => {
	const s = await setup(t, (_run, _factory, control) => stopped(control));
	const id = await s.start(fixIt);
	await until(() => s.workers(id).length);
	const restored = s.replay();
	assert.equal(restored.state.run(id).result?.status, "interrupted");
	assert.equal(restored.runningCount, 0);
	await restored.close();
});

test("a workflow stands for its workers, so only real contention is reported", { timeout: 10_000 }, async (t) => {
	const s = await setup(t, async (run, factory, control) => {
		factory.state.addUsage(run.id, 1000, 0.25);
		return stopped(control);
	});
	const items = ["a", "b"].map((name) => ({ task: name, scope: [`./src/${name}/`] }));
	const id = await s.start({ name: "fan_out", items });
	const other = (path: string) =>
		s.factory.delegate(LEAD, { profile: "worker", objective: path, scope: [path] }, { work: s.work.id });
	const [near, far] = [await other("src/a/index.ts"), await other("src/c")];
	await until(() => s.workers(id).filter((w) => w.cost).length === 2);
	const found = overlaps(s.state);
	assert.deepEqual([found.get(near), found.get(far), found.get(id)], [[id], undefined, [near]]);

	const { workflow, profile, cost } = summarizeRun(s.state, s.state.run(id));
	assert.equal(profile, "fan_out");
	assert.equal(cost, 0);
	assert.deepEqual(workflow, { step: "Working on 2 pieces", workers: 2, active: 2, tokens: 2000, cost: 0.5 });
	await s.factory.cancelChildren(LEAD);
});

test("the board credits the workflow, not an attempt it stopped", { timeout: 20_000 }, async (t) => {
	const s = await setup(t, async (run, factory, control) => {
		// Parallel workers can begin in any order. Their run order is fixed, and the last one is stopped.
		const attempt = factory.state.children(run.parent).findIndex(({ id }) => id === run.id);
		write(run.cwd, "example.txt", attempt === 1 ? "fixed\n" : "broken\n");
		if (attempt === 2) await stopped(control);
		return { summary: "Changed the text." };
	});
	const id = await s.start(fixIt);
	await until(() => s.workers(id).length === 3);
	const during = s.view();
	assert.match(board(during, "").value, /Race<small>Trying 3 ways/);
	assert.match(board(during, "").value, /class="caption">Trying 3 ways/);
	assert.match(inspector(during, id).value, /Now<\/h3><p>Trying 3 ways[\s\S]*3 agents, \d running/);
	await s.factory.ended(id);
	await jobs.accept(s.factory, LEAD, id);
	const after = s.view();
	assert.equal(s.workers(id)[2].result?.status, "cancelled");
	assert.equal(after.runs.at(-1)?.status, "unused");
	const text = board(after, "").value;
	assert.doesNotMatch(text, /Agent stopped/);
	assert.match(text, /class="owner">.*Race/s);
	assert.doesNotMatch(inspector(after, id).value, /Trying 3 ways/);
	assert.match(inspector(after, id).value, /Worker · kept/);
	assert.match(
		inspector(after, s.workers(id)[0].id).value,
		/Not used<\/h3><p>Failed the check \(a-\S+\)\.<[\s\S]*1 file, unused[\s\S]*<li>example.txt</,
	);
	// The label helps the operator tell attempts apart. The agents never see it.
	assert.match(inspector(after, id).value, /Attempt 2: Fix the example/);
	for (const worker of s.workers(id)) assert.doesNotMatch(assignmentPrompt(s.state, worker), /Attempt \d/);
	assert.match(measures(after).value, /Race<\/dt><dd>1 \/ 1 completed · 3 agents, 2 unused/);
});

test("real Pi workers return checked data, and the tool starts a workflow for the lead", {
	timeout: 30_000,
}, async (t) => {
	const s = await setup(t, () => undefined);
	for (const profile of Object.values(s.profiles)) Object.assign(profile, { model: "faux/faux-1", thinking: "off" });
	const runtime = await ModelRuntime.create({ authPath: join(s.dir, "auth.json"), modelsPath: null });
	const faux = fauxProvider({ tokensPerSecond: 100_000 });
	runtime.registerNativeProvider(faux.provider);
	s.host.execute = childRunner(s.dir, new ModelRegistry(runtime), true, s.recordUsage);
	const submit = (params: Record<string, unknown>) =>
		fauxAssistantMessage(fauxToolCall("submit_result", { status: "completed", summary: "Looked", ...params }), {
			stopReason: "toolUse",
		});
	const replies: string[] = [];
	faux.setResponses(
		Array.from({ length: 30 }, () => (ctx) => {
			const text = JSON.stringify(ctx.messages);
			const last = JSON.stringify(ctx.messages.at(-1));
			if (text.includes("Try to disprove")) return submit({ data: { real: true, reason: "Read it" } });
			if (text.includes("Report only others")) return submit({ data: { cases: [] } });
			// The first answer has the wrong shape and the second leaves the data out.
			if (!last.includes('"toolResult"')) return submit({ data: { cases: [{ where: 3 }] } });
			replies.push(last);
			if (!last.includes("requested format")) return submit({});
			return submit({ data: { cases: [{ where: "example.txt:1", what: "original", why: "It is there" }] } });
		}),
	);
	const tool = buildTools(() => s.factory, LEAD, s.profiles.lead).find(({ name }) => name === "workflow");
	const params = { name: "sweep", task: "the word original", work: s.work.id };
	const started = await tool?.execute("id", params, undefined, undefined, {} as ExtensionToolContext);
	const [block] = started?.content ?? [];
	assert.ok(block?.type === "text");
	const { id, workflow } = JSON.parse(block.text);
	assert.equal(workflow, "sweep");
	await s.factory.ended(id);
	const run = s.state.run(id);
	assert.equal(run.result?.status, "completed", summary(run));
	assert.deepEqual(findings(run), ["example.txt:1: original"]);
	assert.ok(replies.some((reply) => /validation|must|expected/i.test(reply)));
	assert.ok(replies.some((reply) => /requested format/.test(reply)));
	assert.ok(s.workers(id).every((worker) => worker.trace && worker.tokens > 0));
});
