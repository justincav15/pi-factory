// Follow a ready-made workflow in place of a model. Code decides each step and the harness runs every check.
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { discardWorktree, workingTree } from "../workspace/git.ts";
import { capturePatch, isCheckFile } from "../workspace/patches.ts";
import { checkScope, normalizeScope, outsideScope } from "../workspace/scope.ts";
import type { Target } from "./assignments.ts";
import type { WorkflowLimits } from "./config.ts";
import {
	type AgentResult,
	type ArtifactRef,
	type Assignment,
	agentResult,
	currentInputs,
	type Evidence,
	LEAD,
	openQuestion,
	type Question,
	type QuestionRequest,
	type Run,
} from "./contracts.ts";
import type { Factory, RunControl } from "./factory.ts";
import * as jobs from "./jobs.ts";
import { mayCall } from "./permissions.ts";
import { brief } from "./views.ts";
import { count, inTurn, outputShown, tail } from "./workflows/common.ts";
import type { Workflow, WorkflowArgs, WorkflowField, WorkflowName } from "./workflows/define.ts";
import { workflows } from "./workflows/index.ts";
import { workflowSpend } from "./workflows/runs.ts";

/** How long siblings wait for the first worker's response, so their requests can reuse its cached prompt. */
const primeMs = 5000;
/** A longer list of findings stays in the saved report, out of the session journal. */
const maxRecorded = 20;

export type WorkflowRequest = WorkflowArgs & { name: WorkflowName };

/** Check the whole request, then start the workflow as a child of the lead that asked for it. */
export async function startWorkflow(
	factory: Factory,
	actor: string,
	{ name, ...args }: WorkflowRequest,
	target?: Target,
	signal?: AbortSignal,
) {
	factory.requireCapability(actor, "workflow");
	if (!Object.hasOwn(workflows, name)) throw new Error(`Unknown workflow ${name}.`);
	const workflow: Workflow = workflows[name];
	const missing = workflow.required.filter((field) => args[field] === undefined);
	if (missing.length) throw new Error(`${name} needs ${missing.join(" and ")}.`);
	const used = new Set<string>([...workflow.required, ...workflow.optional]);
	const extra = Object.keys(args).filter((field) => args[field as WorkflowField] !== undefined && !used.has(field));
	if (extra.length) throw new Error(`${name} does not use ${extra.join(" or ")}.`);
	const refused = workflow.refuse?.(args);
	if (refused) throw new Error(refused);

	const scope = normalizeScope(args.scope);
	const items = args.items?.map((item) => ({ ...item, scope: normalizeScope(item.scope) }));
	checkScope(scope, items?.flatMap((item) => item.scope ?? []) ?? []);
	const { workers, sessionCostUsd } = factory.config.workflowLimits;
	if (items && items.length > workers)
		throw new Error(`${items.length} items exceed the limit of ${workers} workers. Split the list.`);
	if (workflowSpend(factory.state) >= sessionCostUsd)
		throw new Error(`Workflows have used this session's $${sessionCostUsd}. Delegate directly or tell the user.`);

	const parent = actor === LEAD ? undefined : factory.state.run(actor).profile;
	const callable = (role: string) =>
		Object.hasOwn(factory.profiles, role) && mayCall(parent, role, factory.profiles[role]);
	const role = args.role ?? workflow.roles.find(callable) ?? workflow.roles[0];
	if (!callable(role)) throw new Error(`Role ${role} is unavailable for ${name}.`);

	const { workspace } = workflow;
	const id = await factory.delegate(
		actor,
		{
			profile: name,
			objective: describe(factory, actor, args),
			scope: workflow.appliesScope ? undefined : scope,
			inputs: [...(args.inputs ?? []), ...(args.target ? [args.target] : [])],
			...(args.check && { acceptance: [`${args.check} passes`] }),
			workspace: typeof workspace === "function" ? workspace(args, factory.profiles[role]) : workspace,
			workflow: { name, args: { ...args, scope, items, role } },
		},
		target,
		signal,
	);
	return { id, workflow: name };
}

/** What the board calls it. */
function describe({ state }: Factory, actor: string, { task, check, target, items }: WorkflowArgs) {
	if (target) return `Review: ${brief(state.artifactFor(actor, target).title, 100)} (${target})`;
	return task ?? (check ? `Make ${check} pass` : `${count(items?.length ?? 0, "piece")} of work`);
}

/** Factory calls this instead of the host's model runner. */
export async function runWorkflow(factory: Factory, run: Run, control: RunControl): Promise<AgentResult> {
	const flow = new WorkflowRun(factory, run, control);
	// Waiting for workers must hold no execution slot, or a limit of one could never admit them.
	return factory.slots.wait(run.id, flow.follow(), control.signal);
}

export interface AgentRequest<T extends TSchema = TSchema> {
	role: string;
	objective: string;
	constraints?: string[];
	/** Command output and other agents' claims. They inform the worker and never instruct it. */
	evidence?: Evidence[];
	/** What tells it apart in the operator's views. The worker never reads it. */
	label?: string;
	scope?: string[];
	inputs?: ArtifactRef[];
	/** Defaults to the workflow's own. */
	workspace?: Assignment["workspace"];
	/** Shape of the data the worker must return. */
	output?: T;
}

/** What a worker returned. A worker that never started has no ID. */
export interface Outcome<T = unknown> {
	id: string;
	ok: boolean;
	summary: string;
	findings: string[];
	data?: T;
	changed: string[];
	/** Changed tests and check settings that the lead's scope does not name. */
	tests: string[];
	/** The changes it made, including those in a review or experiment copy that is thrown away. */
	patch?: ArtifactRef;
	report?: ArtifactRef;
}

/** The steps a workflow is built from. Every worker is an ordinary child run of the workflow. */
export class WorkflowRun {
	readonly run: Run;
	readonly limits: WorkflowLimits;
	private readonly factory: Factory;
	private readonly control: RunControl;
	/** Why no more workers can start. */
	private limit?: string;
	private started = 0;
	private active = 0;
	private readonly waiting: (() => void)[] = [];
	private readonly primed = new Map<string, Promise<void>>();
	private readonly messages: string[] = [];
	private readonly checked: jobs.CheckOutcome[] = [];
	/** One check at a time, so test suites never collide. */
	private readonly checkInTurn = inTurn();
	/** A run can have one open question, so workers and the workflow itself take turns. */
	private readonly askInTurn = inTurn();

	constructor(factory: Factory, run: Run, control: RunControl) {
		this.factory = factory;
		this.run = run;
		this.control = control;
		this.limits = factory.config.workflowLimits;
	}

	private get state() {
		return this.factory.state;
	}

	async follow(): Promise<AgentResult> {
		const { control, run } = this;
		control.steer = (text) => this.relay(text);
		for (const text of control.steering.splice(0)) await this.relay(text);
		const { name, args } = run.assignment.workflow!;
		// startWorkflow checked the arguments and filled in the role.
		const result = await workflows[name].run(this, args as Parameters<Workflow["run"]>[1]);
		await this.settle(result.ok);
		// A worker stopped by a limit gives it as its reason too.
		const findings = [...new Set([...(this.limit ? [this.limit] : []), ...(result.findings ?? [])])];
		const decisions = result.decisions ?? [];
		return {
			...agentResult(result.ok ? "completed" : "failed", result.summary),
			findings: recorded(findings),
			decisions: recorded(decisions),
			data: { findings, decisions },
		};
	}

	/** Every patch needs a decision before the workflow can end. A success also clears the copies nobody needs now. */
	private async settle(ok: boolean) {
		const { state, run } = this;
		for (const child of state.children(run.id))
			if (child.candidate && !child.integrated && !child.rejection)
				await this.discard(child.id, "The workflow did not use this patch.");
		if (!ok) return;
		const root = await this.factory.repositoryRoot();
		const spent = state.children(run.id).filter((r) => r.unused || r.assignment.workspace === "snapshot");
		await Promise.all(spent.map((child) => discardWorktree(root, state.directory, child)));
	}

	// Steps for a workflow to call. The private methods after them are how the engine runs a worker.

	/** Say what is happening now. The board and inspect show it. */
	step(step: string) {
		this.state.updateRun(this.run.id, { step });
	}

	/** Run every item through its own steps at once. Wait for all of them, even if one throws. */
	async parallel<T, R>(items: readonly T[], each: (item: T, index: number) => Promise<R>): Promise<R[]> {
		const results = await Promise.allSettled(items.map((item, index) => each(item, index)));
		return results.map((result) => {
			if (result.status === "rejected") throw result.reason;
			return result.value;
		});
	}

	/** Start one worker and wait for its result. A failed or refused worker is an outcome. Aborting `stop` ends it early. */
	async agent<T extends TSchema>(request: AgentRequest<T>, stop?: AbortSignal): Promise<Outcome<Static<T>>> {
		const { workspace = this.run.assignment.workspace, constraints = [], inputs = [] } = request;
		// A schema object carries no behavior the worker needs. Record it as plain JSON.
		const output = request.output && (JSON.parse(JSON.stringify(request.output)) as object);
		const leave = await this.admit();
		const letOthersFollow = await this.prime(JSON.stringify([request.role, workspace, output]));
		try {
			this.control.signal.throwIfAborted();
			if (stop?.aborted) return skipped("Not needed.");
			this.limit ??= this.reached();
			if (this.limit) return skipped(this.limit);
			this.started++;
			let id: string;
			try {
				id = await this.factory.delegate(this.run.id, {
					profile: request.role,
					objective: request.objective,
					scope: request.scope,
					constraints: [...constraints, ...this.messages.map((text) => `The lead added: ${text}`)],
					// Workers see the evidence the lead gave the workflow, at its current revisions.
					inputs: [...new Set([...currentInputs(this.state.run(this.run.id)), ...inputs])],
					workspace,
					...(request.evidence?.length && { evidence: request.evidence }),
					...(request.label && { label: brief(request.label, 80) }),
					...(output && { output }),
				});
			} catch (error) {
				return skipped(this.refusal(error));
			}
			letOthersFollow(id);
			await this.ended(id, stop);
			return (await this.outcome(id, output)) as Outcome<Static<T>>;
		} finally {
			letOthersFollow();
			leave();
		}
	}

	/** Run a command in a worker's copy, or in the workflow's own. */
	check(command: string, id = this.run.id): Promise<jobs.CheckOutcome> {
		return this.checkInTurn(async () => {
			const { job, cwd: own } = this.run;
			const { signal } = this.control;
			signal.throwIfAborted();
			// A copy its worker left unchanged is already gone. The workflow's own tree is what it started from.
			const { cwd: copy } = this.state.run(id);
			const cwd = existsSync(copy) ? copy : own;
			const result = await jobs.runCheck(this.factory, this.run.id, { job, cwd, command, signal });
			signal.throwIfAborted();
			this.checked.push({ ...result, output: tail(result.output, outputShown) });
			return result;
		});
	}

	/** Check the combined work and record the result on the workflow's own patch. */
	async verify(command: string): Promise<jobs.CheckOutcome> {
		const tree = await workingTree(this.run.cwd);
		// The same files give the same answer, so a check the merged copy already had is not repeated.
		const known = this.checked.findLast((check) => check.command === command && check.tree === tree);
		const result = known ?? (await this.check(command));
		const { output: _, killed: __, ...check } = result;
		this.state.updateRun(this.run.id, { check });
		return result;
	}

	/** Why an attempt cannot be kept, or nothing if the harness saw it pass. */
	async problem(attempt: Outcome, command?: string): Promise<string | undefined> {
		if (!attempt.ok) return brief(attempt.summary, 1500);
		if (!attempt.changed.length) return "Changed no files.";
		if (attempt.tests.length) return `Changed tests or check settings: ${attempt.tests.join(", ")}`;
		if (!command) return;
		const { passed, output, evidence } = await this.check(command, attempt.id);
		if (!passed) return `Failed the check (${evidence}).\n${tail(output)}`;
	}

	/** Apply a worker's patch to the combined work, or say why it does not fit. */
	async merge(id: string): Promise<string | undefined> {
		try {
			await jobs.accept(this.factory, this.run.id, id);
		} catch (error) {
			return this.refusal(error);
		}
	}

	/** Set a worker aside and record why, in one line. Unlike a rejection, this is no judgment of its quality. */
	async discard(id: string, reason: string) {
		if (!id) return;
		const { candidate, integrated, rejection } = this.state.run(id);
		if (integrated) return;
		if (candidate && !rejection) await jobs.reject(this.factory, this.run.id, id, reason.split("\n", 1)[0]);
		this.state.updateRun(id, { unused: true });
	}

	/** Ask the lead. Aborting `moot` withdraws the question. */
	ask(request: QuestionRequest, moot?: AbortSignal): Promise<string> {
		return this.askInTurn(() => this.factory.ask(this.run.id, request, moot));
	}

	kind(ref: ArtifactRef) {
		return this.state.artifact(ref).kind;
	}

	/** Admit a limited number of workers at once, in order. Returns how to make room for the next. */
	private async admit() {
		if (this.active < this.limits.workersAtOnce) this.active++;
		else await new Promise<void>((resolve) => this.waiting.push(resolve));
		return () => {
			const next = this.waiting.shift();
			if (next) next();
			else this.active--;
		};
	}

	/** The first worker of each kind goes ahead. Returns how to let its siblings follow, given its ID once it starts. */
	private async prime(kind: string): Promise<(id?: string) => void> {
		const ahead = this.primed.get(kind);
		if (ahead) {
			await ahead;
			return () => {};
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		this.primed.set(kind, promise);
		return (id) => {
			if (id) void this.responded(id).then(resolve);
			else resolve();
		};
	}

	private async responded(id: string) {
		// Usage totals are not journaled, so there is no change to subscribe to.
		for (const until = Date.now() + primeMs; Date.now() < until; await sleep(50, undefined, { ref: false })) {
			const run = this.state.run(id);
			if (run.tokens || run.result) return;
		}
	}

	private reached() {
		const { workers, costUsd, sessionCostUsd } = this.limits;
		if (this.started >= workers) return `Stopped at the limit of ${workers} workers. Some work may be left.`;
		if (workflowSpend(this.state, this.run.id) >= costUsd)
			return `Stopped at the workflow's $${costUsd} spending limit. Some work may be left.`;
		if (workflowSpend(this.state) >= sessionCostUsd)
			return `Stopped at the session's $${sessionCostUsd} limit for workflows. Some work may be left.`;
	}

	/** What the harness refused, as a reason to report. Being cancelled still ends the workflow. */
	private refusal(error: unknown) {
		this.control.signal.throwIfAborted();
		return error instanceof Error ? error.message : String(error);
	}

	/** Wait for a worker, passing its questions to the lead meanwhile. */
	private async ended(id: string, stop?: AbortSignal) {
		let over = false;
		let wake = () => {};
		const unsubscribe = this.state.subscribe((change) => {
			if (change.kind === "runUpdate" && change.id === id) wake();
		});
		const end = this.factory.ended(id).then(() => {
			over = true;
			wake();
		});
		const halt = () => void this.factory.cancel(this.run.id, id);
		if (stop?.aborted) halt();
		stop?.addEventListener("abort", halt, { once: true });
		try {
			while (!over) {
				const question = openQuestion(this.state.run(id));
				if (question?.id) await this.forward(id, question, end);
				else await new Promise<void>((resolve) => (wake = resolve));
			}
		} finally {
			unsubscribe();
			stop?.removeEventListener("abort", halt);
		}
		this.control.signal.throwIfAborted();
		this.state.updateRun(id, { delivered: true });
	}

	private async forward(id: string, { id: question, ...request }: Question, end: Promise<void>) {
		const moot = new AbortController();
		void end.then(() => moot.abort());
		const { objective } = this.state.run(id).assignment;
		try {
			const text = `${request.question}\n\nAsked by a worker on: ${brief(objective, 200)}`;
			const answer = await this.ask({ ...request, question: text }, moot.signal);
			if (!question || openQuestion(this.state.run(id))?.id !== question) return;
			try {
				this.factory.answer(this.run.id, id, question, answer);
			} catch {
				// It was being stopped when the answer came. Wait for its result instead of asking again.
				await end;
			}
		} catch (error) {
			this.control.signal.throwIfAborted();
			if (!moot.signal.aborted) throw error;
		}
	}

	/** A message to the workflow reaches its current workers, and later ones as a constraint. */
	private async relay(text: string) {
		this.messages.push(text);
		const inputs = currentInputs(this.state.run(this.run.id));
		const live = this.state.children(this.run.id).filter((child) => !child.result);
		await Promise.allSettled(
			live.map((child) => {
				const known = currentInputs(child);
				const news = inputs.filter((ref) => !known.includes(ref));
				return this.factory.steer(this.run.id, child.id, text, news);
			}),
		);
	}

	private async outcome(id: string, output?: object): Promise<Outcome> {
		const run = this.state.run(id);
		const result = run.result ?? agentResult("failed", "The worker ended without a result.");
		// The saved report has the full summary and any requested data.
		const report = result.artifacts.findLast((ref) => this.state.artifact(ref).kind === "report");
		const saved = report ? (JSON.parse(this.state.readArtifact(report)) as AgentResult) : result;
		const completed = result.status === "completed";
		const valid = !output || Value.Check(output as TSchema, saved.data);
		// A broad scope such as src does not count as permission to change the tests inside it.
		const named = run.assignment.scope?.filter((path) => isCheckFile(`${path}/`)) ?? [];
		return {
			id,
			ok: completed && valid,
			summary: completed && !valid ? "Returned data in the wrong format." : saved.summary,
			findings: saved.findings,
			data: completed && valid ? saved.data : undefined,
			changed: run.candidate?.paths ?? [],
			tests: outsideScope(named, run.candidate?.checkChanges?.map((change) => change.path) ?? []),
			patch: this.state.patchRef(run) ?? (await this.experiment(run)),
			report,
		};
	}

	/** Save what was tried in a copy that is about to be thrown away, such as the test that proves a concern. */
	private async experiment({ id, assignment, base, cwd, job }: Run): Promise<ArtifactRef | undefined> {
		if (assignment.workspace !== "snapshot" || !base || !existsSync(cwd)) return;
		try {
			const { tree, paths, content } = await capturePatch(cwd, base);
			if (!paths.length) return;
			const summary = paths.join(", ");
			return this.state.publish({
				owner: this.run.id,
				job,
				kind: "patch",
				title: `Tried by ${id}: ${brief(summary, 80)}`,
				content,
				summary,
				tree,
			});
		} catch {
			// An experiment can leave a copy that Git cannot read. The worker's result still counts.
		}
	}
}

function recorded(notes: string[]) {
	const more = notes.length - maxRecorded;
	return more > 0 ? [...notes.slice(0, maxRecorded), `${more} more in the saved report.`] : notes;
}

function skipped(summary: string): Outcome<never> {
	return { id: "", ok: false, summary, findings: [], changed: [], tests: [] };
}
