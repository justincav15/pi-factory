// Exercise each ready-made workflow, and the limits, questions and cleanup they share, without a real model.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { type ExtensionToolContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultProfiles, parseConfig, type WorkflowLimits } from "../core/config.ts";
import { type AgentResult, agentResult, LEAD, openQuestion, type Run } from "../core/contracts.ts";
import type { Factory, RunControl } from "../core/factory.ts";
import { overlaps } from "../core/impact.ts";
import * as jobs from "../core/jobs.ts";
import { summarizeRun } from "../core/views.ts";
import { startWorkflow, type WorkflowRequest } from "../core/workflow.ts";
import { combinePlaces } from "../core/workflows/migrate.ts";
import { problemLines } from "../core/workflows/repair.ts";
import { childRunner } from "../pi/child-session.ts";
import { childInstructions, leadPrompt } from "../pi/context.ts";
import { notifications } from "../pi/notifications.ts";
import { formatReport, reportFor } from "../pi/report.ts";
import { buildTools } from "../pi/tools.ts";
import { board } from "../ui/client/board.ts";
import { inspector } from "../ui/client/details.ts";
import { performance } from "../ui/client/performance.ts";
import { snapshot } from "../ui/projection.ts";
import { git } from "../workspace/git.ts";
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
	const { factory, host, cwd } = f;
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
		factory.state,
	);
	factory.state.subscribe(notices.changed);
	t.after(() => notices.close());
	const start = async (request: WorkflowRequest) =>
		(await startWorkflow(factory, LEAD, request, { work: work.id })).id;
	const finish = async (request: WorkflowRequest) => {
		const id = await start(request);
		await factory.ended(id);
		return factory.state.run(id);
	};
	const workers = (id: string) => factory.state.children(id);
	return { ...f, job, work, wakes, start, finish, workers };
}

const until = async (ready: () => unknown) => {
	while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
};
const stopped = (control: RunControl) =>
	new Promise<never>((_, reject) => {
		control.signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
	});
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
		assert.equal(run.result?.status, "completed", run.result?.summary);
		assert.deepEqual(run.candidate?.paths, ["example.txt"]);
		assert.equal(run.check?.passed, true);
		const attempts = s.workers(run.id);
		assert.equal(attempts.filter((a) => a.integrated).length, 1);
		assert.equal(attempts.length, 3);
		for (const lost of attempts.filter((a) => !a.integrated)) {
			assert.equal(lost.unused, true);
			assert.ok(!existsSync(lost.cwd), "a losing copy is removed after a win");
		}
		// The attempt that finished first and failed still has its saved patch.
		const patch = s.factory.state.patchRef(attempts[0]);
		assert.match(s.factory.state.readArtifact(patch ?? ""), /broken/);

		await jobs.accept(s.factory, LEAD, run.id);
		await jobs.verify(s.factory, LEAD, isFixed);
		assert.ok((await jobs.finish(s.factory)).commit);
		await until(() => s.wakes.length);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(
			s.wakes.map((w) => w.runs),
			[[run.id]],
		);
		const report = await reportFor(s.factory.state, s.session.getBranch());
		assert.deepEqual(report.workflows, {
			race: { runs: 1, completed: 1, workers: 3, unused: 2, cost: 0, priced: true },
		});
		assert.deepEqual(report.patches, { accepted: 2, rejected: 0, pending: 0, unreviewed: 0 });
		assert.equal(report.failedCost, 0);
		assert.match(formatReport(report), /Workflow race · 1 of 1 completed · 3 workers, 2 set aside/);
	});

test("race tries twice, shows the second round what failed and keeps every copy when nothing passes", async (t) => {
	const lessons: string[] = [];
	const s = await setup(t, (run) => {
		lessons.push(run.assignment.constraints?.find((c) => c.startsWith("Earlier attempts")) ?? "");
		write(run.cwd, "example.txt", `broken ${lessons.length}\n`);
		return undefined;
	});
	const run = await s.finish({ ...fixIt, attempts: 2 });
	assert.equal(run.result?.status, "failed");
	assert.equal(run.candidate, undefined);
	assert.equal(run.result?.findings.length, 4);
	assert.deepEqual(
		lessons.map((text) => text !== ""),
		[false, false, true, true],
	);
	assert.match(lessons[2], /Failed the check \(a-/);
	for (const attempt of s.workers(run.id)) assert.ok(existsSync(attempt.cwd));
	assert.equal(readFileSync(join(s.job.cwd, "example.txt"), "utf8"), "original\n");
});

test("race refuses a check that already passes, before any worker starts", async (t) => {
	const s = await setup(t, () => assert.fail("no worker should start"));
	const run = await s.finish({ ...fixIt, check: "true" });
	assert.equal(run.result?.status, "failed");
	assert.match(run.result?.summary ?? "", /already passes/);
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
		assert.equal(run.result?.status, "completed", run.result?.summary);
		assert.deepEqual(run.candidate?.paths, scope ? ["test/check.sh"] : ["example.txt"]);
	}
});

test("fan_out merges separate pieces, redoes an overlap on top and reports what is missing", async (t) => {
	const s = await setup(t, (run) => {
		const { objective } = run.assignment;
		if (objective === "impossible") return { status: "failed", summary: "Blocked." };
		if (objective === "idle") return { summary: "Already done." };
		if (objective.startsWith("line")) {
			const path = join(run.cwd, "example.txt");
			writeFileSync(path, `${readFileSync(path, "utf8")}${objective}\n`);
		} else write(run.cwd, objective, "new\n");
		return undefined;
	});
	const items = ["a.txt", "line one", "line two", "impossible", "idle"].map((task) => ({ task }));
	const check = "grep -q 'line one' example.txt && grep -q 'line two' example.txt && test -f a.txt";
	const run = await s.finish({ name: "fan_out", items, check });
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.equal(run.check?.passed, true);
	assert.deepEqual(run.candidate?.paths, ["a.txt", "example.txt"]);
	assert.deepEqual(run.result?.findings, ["Not covered: impossible. Blocked."]);
	assert.match(run.result?.decisions[0] ?? "", /No change needed: idle/);
	assert.match(run.result?.summary ?? "", /4 of 5 pieces/);

	const nothing = await s.finish({ name: "fan_out", items: [{ task: "impossible" }] });
	assert.equal(nothing.result?.status, "failed");
});

test("fan_out repairs a combined failure once, and says so when it cannot", async (t) => {
	for (const repairs of [true, false]) {
		const s = await setup(t, (run) => {
			const { objective } = run.assignment;
			if (!objective.startsWith("Separately built")) write(run.cwd, objective, "new\n");
			else if (repairs) write(run.cwd, "example.txt", "fixed\n");
			return undefined;
		});
		const run = await s.finish({ name: "fan_out", items: [{ task: "a.txt" }, { task: "b.txt" }], check: isFixed });
		// The merged work is still offered. Its failing check blocks a commit until someone deals with it.
		assert.equal(run.result?.status, "completed");
		assert.equal(run.check?.passed, repairs);
		assert.match(run.result?.summary ?? "", repairs ? /check passes/ : /still fails/);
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
	assert.match(run.result?.summary ?? "", /Answer to one and Answer to two/);
	assert.equal(run.candidate, undefined);
});

test("write_tests strengthens tests until wrong code fails them, and returns only the tests", async (t) => {
	const weak = "grep -q f example.txt";
	let sabotaged = 0;
	const s = await setup(t, (run) => {
		const { objective, constraints = [] } = run.assignment;
		if (objective.startsWith("Write tests")) {
			const second = constraints.some((c) => c.includes("Wrong code passes these tests"));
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
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.equal(sabotaged, 4);
	assert.deepEqual(run.candidate?.paths, ["test/example.test.sh"]);
	assert.match(run.result?.summary ?? "", /Check: sh test\/example.test.sh\nIt fails on the current code/);
	assert.deepEqual(run.result?.findings, []);
	// Expected to fail until the behavior exists, so it is not recorded as this patch's check.
	assert.equal(run.check, undefined);
});

test("write_tests rejects tests that wrong code always passes, or that change other files", async (t) => {
	for (const strays of [false, true]) {
		const s = await setup(t, (run) => {
			if (!run.assignment.objective.startsWith("Write tests")) {
				write(run.cwd, "example.txt", "f\n");
				return { data: { wrong: true, how: "It says f." } };
			}
			write(run.cwd, "test/example.test.sh", `grep -q f example.txt # ${run.id}`);
			if (strays) write(run.cwd, "source.txt", "sneaky\n");
			return { data: { command: "sh test/example.test.sh" } };
		});
		const run = await s.finish({ name: "write_tests", task: "The example says fixed" });
		assert.equal(run.result?.status, "failed");
		assert.match(run.result?.summary ?? "", strays ? /not tests: source.txt/ : /Wrong code passes/);
		assert.equal(run.candidate, undefined);
	}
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
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.equal(run.check?.passed, true);
	assert.deepEqual(seen, ["bad\nbad\nbad\n", rounds[0], rounds[0]]);
	assert.match(run.result?.summary ?? "", /passes after 2 repairs/);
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
		if (partial)
			assert.match(run.result?.summary ?? "", /still fails, with 1 failing line of 3|1 of 3 failing lines/);
	}
});

test("review separates failures the harness saw from concerns nobody proved", async (t) => {
	const s = await setup(t, (run) => {
		const { objective } = run.assignment;
		assert.equal(run.assignment.workspace, "snapshot");
		assert.equal(readFileSync(join(run.cwd, "example.txt"), "utf8"), "changed\n");
		if (objective.startsWith("Try to disprove"))
			return { data: { real: !objective.includes("Nitpick"), reason: "Checked the source." } };
		if (objective.includes("Find behavior")) {
			write(run.cwd, "probe.sh", "echo expected fixed; exit 1");
			const concern = { where: "example.txt:1", why: "It should say fixed." };
			return {
				data: {
					concerns: [
						{ ...concern, title: "Wrong text", command: "sh probe.sh" },
						{ ...concern, title: "Typo", command: "no-such-command" },
					],
				},
			};
		}
		if (objective.includes("AGENTS.md"))
			return { data: { concerns: [{ title: "Nitpick", where: "example.txt:1", why: "Taste." }] } };
		return { status: "failed", summary: "Gave up." };
	});
	writeFileSync(join(s.job.cwd, "example.txt"), "changed\n");
	const { ref } = await jobs.snapshot(s.factory, LEAD, { title: "Change" }, s.job.id);
	const run = await s.finish({ name: "review", target: ref });
	assert.equal(run.result?.status, "completed", run.result?.summary);
	const findings = run.result?.findings ?? [];
	assert.match(findings[0], /^Proven: Wrong text .* Fails with sh probe.sh \(a-/);
	assert.match(findings[1], /^Unproven: Typo/);
	assert.match(findings[2], /1 reviewer did not finish/);
	assert.match(run.result?.decisions[0] ?? "", /^Dropped: Nitpick/);
	// The reviewer's probe file was thrown away with its copy.
	for (const worker of s.workers(run.id)) assert.ok(!existsSync(worker.cwd));
});

test("review prefers the cheaper reviewer when one is configured", async (t) => {
	const s = await setup(t, () => ({ data: { concerns: [] } }));
	const plan = jobs.publish(
		s.factory,
		LEAD,
		{ kind: "plan", title: "Plan", summary: "Plan", content: "Do it" },
		s.job.id,
	);
	const roles = async () => {
		const run = await s.finish({ name: "review", target: plan });
		assert.match(run.result?.summary ?? "", /^0 proven, 0 unproven/);
		return new Set(s.workers(run.id).map((w) => w.assignment.profile));
	};
	assert.deepEqual(await roles(), new Set(["reviewer"]));
	s.profiles.fastReviewer = { ...s.profiles.reviewer };
	assert.deepEqual(await roles(), new Set(["fastReviewer"]));
});

test("review reports failure when no reviewer finishes", async (t) => {
	const s = await setup(t, () => ({ status: "failed", summary: "No." }));
	const plan = jobs.publish(
		s.factory,
		LEAD,
		{ kind: "plan", title: "Plan", summary: "Plan", content: "Do it" },
		s.job.id,
	);
	const run = await s.finish({ name: "review", target: plan });
	assert.equal(run.result?.status, "failed");
	assert.match(run.result?.summary ?? "", /No reviewer finished/);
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
	assert.deepEqual(run.result?.findings, ["./src/a.ts:3: Swallowed error"]);
	assert.match(run.result?.decisions[0] ?? "", /^Dropped: src\/b.ts:9/);
	assert.match(run.result?.summary ?? "", /1 confirmed case after 3 rounds. The last two rounds found nothing new/);
});

test("sweep never claims to be complete when its searches fail", async (t) => {
	let calls = 0;
	const s = await setup(t, (run) => {
		if (run.assignment.objective.startsWith("Try to disprove")) return { data: { real: true, reason: "Yes" } };
		return calls++ < 3
			? { data: { cases: [{ where: "src/a.ts:3", what: "One", why: "It is" }] } }
			: { status: "failed", summary: "No." };
	});
	const partial = await s.finish({ name: "sweep", task: "swallowed errors" });
	assert.match(partial.result?.summary ?? "", /stopped early, so there may be more/);
	const nothing = await s.finish({ name: "sweep", task: "swallowed errors" });
	assert.equal(nothing.result?.status, "failed");
});

test("diagnose tests distinct causes and returns only those that survive", async (t) => {
	for (const survives of [true, false]) {
		const s = await setup(t, (run) => {
			const { objective } = run.assignment;
			const cause = (name: string) => ({ cause: name, evidence: "Log", experiment: "Remove it" });
			if (objective.startsWith("Merge")) return { data: { causes: [cause("race"), cause("cache")] } };
			if (objective.startsWith("Propose")) return { data: { causes: [cause("race"), cause("a race")] } };
			const confirmed = survives && objective.endsWith("race");
			return { data: { verdict: confirmed ? "confirmed" : "ruled_out", evidence: "Ran it." } };
		});
		const run = await s.finish({ name: "diagnose", task: "It hangs", check: "echo hung; exit 1" });
		assert.equal(run.result?.status, survives ? "completed" : "failed");
		assert.match(
			run.result?.summary ?? "",
			survives ? /^Confirmed: race. Ran it./ : /Every proposed cause was ruled out/,
		);
		assert.match(run.result?.decisions[0] ?? "", /Ruled out/);
		assert.match(s.workers(run.id)[0].assignment.constraints?.join("\n") ?? "", /fails with:\nhung/);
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

test("migrate changes nothing else until the lead approves the tricky example", { timeout: 20_000 }, async (t) => {
	const done: string[] = [];
	const s = await setup(t, migrator(done));
	const request = { name: "migrate", task: "Move to the shared client", check: "! grep -l broken *.txt" } as const;
	const id = await s.start(request);
	const asked = () => openQuestion(s.factory.state.run(id));
	await until(asked);
	assert.deepEqual(done, ["c.txt"]);
	assert.match(asked()?.question ?? "", /before 4 more places copy it\?\nc: [\s\S]*\nInspect a-\w+-\w+@1/);
	s.factory.answer(LEAD, id, asked()?.id ?? "", "Rename the helper too.");
	await until(() => done.length === 2 && asked());
	assert.deepEqual(done, ["c.txt", "c.txt"]);
	s.factory.answer(LEAD, id, asked()?.id ?? "", "Approve, and keep the log lines");
	await s.factory.ended(id);

	const run = s.factory.state.run(id);
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.deepEqual(run.candidate?.paths, ["a.txt", "b.txt", "c.txt", "e.txt"]);
	assert.match(run.result?.summary ?? "", /Changed 4 of 5 places/);
	assert.deepEqual(run.result?.findings, ["Not covered: d. It has no cursor."]);
	const follower = s.workers(id).find((w) => w.assignment.scope?.[0] === "a.txt");
	const constraints = follower?.assignment.constraints?.join("\n") ?? "";
	assert.match(constraints, /Rename the helper too/);
	assert.match(constraints, /keep the log lines/);
	const example = s.workers(id).find((w) => w.integrated && w.assignment.scope?.[0] === "c.txt");
	assert.ok(example && follower?.assignment.inputs.includes(s.factory.state.patchRef(example) ?? ""));
});

test("migrate stops when told to, or when a batch breaks the check, and lists what is left", {
	timeout: 20_000,
}, async (t) => {
	const check = "! grep -l broken *.txt";
	const s = await setup(t, migrator([]));
	const id = await s.start({ name: "migrate", task: "Move", check });
	await until(() => openQuestion(s.factory.state.run(id)));
	s.factory.answer(LEAD, id, openQuestion(s.factory.state.run(id))?.id ?? "", "Stop");
	await s.factory.ended(id);
	const halted = s.factory.state.run(id);
	assert.equal(halted.result?.status, "failed");
	assert.equal(halted.result?.findings.length, 4);
	assert.equal(halted.candidate, undefined);

	const items = places.map(({ name, files }) => ({ task: name, scope: files }));
	const other = await setup(t, migrator([], "b.txt"));
	const second = await other.start({ name: "migrate", task: "Move", check, items });
	await until(() => openQuestion(other.factory.state.run(second)));
	other.factory.answer(LEAD, second, openQuestion(other.factory.state.run(second))?.id ?? "", "Approve");
	await other.factory.ended(second);
	const run = other.factory.state.run(second);
	assert.match(run.result?.summary ?? "", /The rollout stopped because this fails/);
	assert.equal(run.check?.passed, false);
	assert.ok(run.result?.findings.some((f) => f.startsWith("Not covered: e. The rollout stopped first")));
});

test("migrate says why when it finds nothing", async (t) => {
	const s = await setup(t, () => ({ status: "failed", summary: "No access." }));
	const run = await s.finish({ name: "migrate", task: "Move", check: "true" });
	assert.equal(run.result?.status, "failed");
	assert.match(run.result?.findings[0] ?? "", /A search did not finish. No access./);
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
		let nested = "";
		let calls = 0;
		const s = await setup(
			t,
			async (run, factory) => {
				if (run.assignment.profile !== "domainLead") {
					write(run.cwd, "example.txt", calls++ ? "fixed\n" : "broken\n");
					return undefined;
				}
				nested = (await startWorkflow(factory, run.id, { ...fixIt, attempts: 2 })).id;
				const [result] = await factory.collect(run.id, { ids: [nested] });
				assert.equal(result.status, "completed", result.summary);
				await jobs.accept(factory, run.id, nested);
				return undefined;
			},
			{ maxConcurrentChildren: limit },
		);
		const [started] = await s.factory.dispatch(
			LEAD,
			[{ profile: "domainLead", objective: "Own the example" }],
			undefined,
			undefined,
			{ work: s.work.id },
		);
		assert.ok("id" in started);
		await s.factory.ended(started.id);
		const lead = s.factory.state.run(started.id);
		assert.equal(lead.result?.status, "completed", lead.result?.summary);
		assert.deepEqual(lead.candidate?.paths, ["example.txt"]);
		await until(() => s.wakes.length);
		assert.deepEqual(
			s.wakes.map((w) => w.runs),
			[[started.id]],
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
	const [scout] = await factory.dispatch(LEAD, [{ profile: "scout", objective: "Look" }], undefined, undefined, {
		work: s.work.id,
	});
	assert.ok("id" in scout);
	assert.doesNotMatch(childInstructions(factory.state.run(scout.id), profiles), /workflow/);

	const blocked: string[] = [];
	s.host.execute = async (runtime, run) => {
		if (run.assignment.profile === "domainLead") {
			for (const start of [
				() => startWorkflow(runtime, run.id, fixIt),
				() => startWorkflow(runtime, run.id, { ...fixIt, role: "lead" }),
			])
				await start().catch((error) => blocked.push(String(error)));
		} else await startWorkflow(runtime, run.id, fixIt).catch((error) => blocked.push(String(error)));
		return agentResult("completed", "ok");
	};
	const assignments = [
		{ profile: "domainLead", objective: "Plan", workspace: "read" as const },
		{ profile: "worker", objective: "Work" },
	];
	for (const run of await factory.dispatch(LEAD, assignments, undefined, undefined, { work: s.work.id })) {
		assert.ok("id" in run);
		await factory.ended(run.id);
	}
	assert.equal(blocked.length, 3);
	assert.ok(blocked.some((e) => /Missing capability edit/.test(e)));
	assert.ok(blocked.some((e) => /Role lead is unavailable/.test(e)));
	assert.ok(blocked.some((e) => /Missing capability workflow/.test(e)));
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
	await s.finish({ name: "fan_out", role: "domainLead", items: [{ task: "outer" }] });
	assert.equal(refused.length, 4);
	for (const error of refused) assert.match(error, /Missing capability workflow/);
	assert.ok(![...s.factory.state.runs.values()].slice(1).some((run) => run.assignment.workflow));
});

test("requests are checked before anything starts", async (t) => {
	const s = await setup(t, () => undefined, { workflowLimits: { workers: 2 } });
	const items = [{ task: "a" }, { task: "b" }, { task: "c" }];
	const cases: [WorkflowRequest, RegExp][] = [
		[{ name: "race", task: "Fix" }, /race needs check/],
		[{ ...fixIt, items }, /race does not use items/],
		[{ name: "fan_out", items }, /3 items exceed the limit of 2 workers/],
		[{ ...fixIt, role: "nobody" }, /Role nobody is unavailable/],
	];
	for (const [request, message] of cases) await assert.rejects(s.start(request), message);
	assert.equal(s.factory.state.runs.size, 0);

	assert.deepEqual(parseConfig({ workflowLimits: { costUsd: 2.5 } }).workflowLimits, { costUsd: 2.5 });
	for (const workflowLimits of [{ costUsd: 0 }, { workers: 1.5 }, { cost: 1 }, []])
		assert.throws(() => parseConfig({ workflowLimits }), /workflowLimits/);
});

test("limits stop new workers, keep finished work and say so", async (t) => {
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
		assert.match(run.result?.findings[0] ?? "", message);
		assert.ok(run.result?.findings.some((f) => f.startsWith("Not covered: c.txt")));
		if ("sessionCostUsd" in workflowLimits)
			await assert.rejects(s.start({ name: "fan_out", items }), /used this session's \$5/);
	}
	const few = await setup(t, () => undefined, { workflowLimits: { workers: 2 } });
	const run = await few.finish(fixIt);
	assert.equal(few.workers(run.id).length, 2);
	assert.match(run.result?.findings[0] ?? "", /limit of 2 workers/);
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
	const s = await setup(t, async (run, factory, control) => ({
		summary: await factory.ask(run.id, { question: `Which format for ${run.assignment.objective}?` }, control.signal),
	}));
	const items = ["a", "b", "c"].map((task) => ({ task }));
	const id = await s.start({ name: "fan_out", role: "scout", items: items.slice(0, 3) });
	const answers: string[] = [];
	while (!s.factory.state.run(id).result) {
		const question = openQuestion(s.factory.state.run(id));
		if (question?.id) {
			const item = /format for (.*)\?/.exec(question.question)?.[1] ?? "combine";
			answers.push(item);
			s.factory.answer(LEAD, id, question.id, `answer ${item}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.deepEqual(answers.slice(0, 3).sort(), ["a", "b", "c"]);
	for (const worker of s.workers(id).slice(0, 3))
		assert.equal(worker.result?.summary, `answer ${worker.assignment.objective}`);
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
	assert.equal(run.result?.status, "completed", run.result?.summary);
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
	const question = openQuestion(s.factory.state.run(id));
	assert.ok(question?.id);
	s.factory.answer(LEAD, id, question.id, "The second one");
	await s.factory.ended(id);
	const run = s.factory.state.run(id);
	assert.equal(run.result?.status, "completed", run.result?.summary);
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
	const run = s.factory.state.run(id);
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.match(heard[0], /Keep the trailing newline/);
	assert.match(heard[1], /The lead added: .*Keep the trailing newline/s);
	// The result answers the amended request, so the lead can accept it.
	await jobs.accept(s.factory, LEAD, id);
});

test("cancelling a workflow stops its workers, and a restart never resumes it", { timeout: 10_000 }, async (t) => {
	const s = await setup(t, (_run, _factory, control) => stopped(control));
	const first = await s.start(fixIt);
	await until(() => s.workers(first).length);
	await s.factory.cancel(LEAD, first);
	for (const run of [s.factory.state.run(first), ...s.workers(first)]) assert.equal(run.result?.status, "cancelled");

	const second = await s.start(fixIt);
	await until(() => s.workers(second).length);
	const restored = s.replay();
	assert.equal(restored.state.run(second).result?.status, "interrupted");
	assert.equal(restored.runningCount, 0);
	await restored.close();
});

test("views show a workflow's step and cost, and never call its own attempts a conflict", {
	timeout: 10_000,
}, async (t) => {
	const s = await setup(t, async (run, factory, control) => {
		factory.state.addUsage(run.id, 1000, 0.25);
		return stopped(control);
	});
	const id = await s.start({ ...fixIt, attempts: 2 });
	await until(() => s.workers(id).filter((w) => w.cost).length === 2);
	const { workflow, profile, cost } = summarizeRun(s.factory.state, s.factory.state.run(id));
	assert.equal(profile, "race");
	assert.equal(cost, 0);
	assert.deepEqual(workflow, { step: "Trying 2 ways", workers: 2, active: 2, tokens: 2000, cost: 0.5 });
	assert.equal(overlaps(s.factory.state).size, 0);
	await s.factory.cancel(LEAD, id);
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
	const view = () => snapshot(s.factory, s.session.getBranch(), "session", s.cwd, false, new Map());
	await until(() => s.workers(id).length === 3);
	assert.match(board(view(), "").value, /Race<small>Trying 3 ways/);
	await s.factory.ended(id);
	await jobs.accept(s.factory, LEAD, id);
	const after = view();
	assert.equal(after.runs.at(-1)?.status, "cancelled");
	const text = board(after, "").value;
	assert.doesNotMatch(text, /Assignment cancelled/);
	assert.match(text, /class="owner">.*Race/s);
	assert.match(inspector(after, id).value, /Workflow · 3 workers/);
	assert.match(inspector(after, id).value, /Last step · Recording the check/);
	assert.match(inspector(after, s.workers(id)[0].id).value, /Unused patch/);
	assert.match(performance(after).value, /Race<\/dt><dd>1 \/ 1 completed · 3 workers, 2 set aside/);
	const { summary, decisions } = s.factory.state.run(id).result ?? agentResult("failed", "");
	assert.match(summary, /Other attempts: 1 failed, 1 not needed/);
	assert.match(decisions[0], /^Failed attempt: Changed the text. Failed the check \(a-\S+\).$/);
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
	const run = s.factory.state.run(id);
	assert.equal(run.result?.status, "completed", run.result?.summary);
	assert.deepEqual(run.result?.findings, ["example.txt:1: original"]);
	assert.ok(replies.some((reply) => /validation|must|expected/i.test(reply)));
	assert.ok(replies.some((reply) => /requested format/.test(reply)));
	assert.ok(s.workers(id).every((worker) => worker.trace && worker.tokens > 0));
	assert.equal(defaultProfiles.lead.capabilities.includes("workflow"), true);
});
