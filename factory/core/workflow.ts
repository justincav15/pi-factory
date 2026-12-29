// Follow a ready-made workflow in place of a model. Code decides each step and the harness runs every check.
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { discardWorktree, workingTree } from "../workspace/git.ts";
import { isCheckFile } from "../workspace/patches.ts";
import { outsideScope } from "../workspace/scope.ts";
import type { Target } from "./assignments.ts";
import { defaultWorkflowLimits, type WorkflowLimits } from "./config.ts";
import {
	type AgentResult,
	type ArtifactRef,
	type Assignment,
	agentResult,
	type Check,
	currentInputs,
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
import { tail } from "./workflows/common.ts";
import type { Workflow, WorkflowArgs, WorkflowField, WorkflowName, WorkflowResult } from "./workflows/define.ts";
import { workflows } from "./workflows/index.ts";
import { workflowSpend } from "./workflows/spend.ts";

/** How long siblings wait for the first worker's response, so their requests can reuse its cached prompt. */
const primeMs = 5000;
/** A long list of findings stays in the saved report, out of the session journal. */
const maxRecorded = 20;

export interface AgentRequest<T extends TSchema = TSchema> {
	objective: string;
	role?: string;
	workspace?: Assignment["workspace"];
	scope?: string[];
	inputs?: ArtifactRef[];
	constraints?: string[];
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
	/** Changed tests and test settings that the lead's scope does not name. */
	tests: string[];
	patch?: ArtifactRef;
	report?: ArtifactRef;
}

export type CheckOutcome = Check & { output: string };

export function workflowLimits(factory: Factory): WorkflowLimits {
	return { ...defaultWorkflowLimits, ...factory.config.workflowLimits };
}

export type WorkflowRequest = WorkflowArgs & { name: WorkflowName };

/** Check the request and start the workflow as a child of the lead that asked for it. */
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

	const { workers, sessionCostUsd } = workflowLimits(factory);
	if (args.items && args.items.length > workers)
		throw new Error(`${args.items.length} items exceed the limit of ${workers} workers. Split the list.`);
	if (workflowSpend(factory.state) >= sessionCostUsd)
		throw new Error(`Workflows have used this session's $${sessionCostUsd}. Delegate directly or tell the user.`);
	const role = args.role ?? workflow.roles.find((name) => Object.hasOwn(factory.profiles, name)) ?? "";
	const starter = actor === LEAD ? undefined : factory.state.run(actor).profile;
	if (!Object.hasOwn(factory.profiles, role) || !mayCall(starter, role, factory.profiles[role]))
		throw new Error(`Role ${role} is unavailable for ${name}.`);

	const { workspace } = workflow;
	const [started] = await factory.dispatch(
		actor,
		[
			{
				profile: name,
				objective: args.task ?? describe(args),
				scope: workflow.appliesScope ? undefined : args.scope,
				inputs: [...(args.inputs ?? []), ...(args.target ? [args.target] : [])],
				...(args.check && { acceptance: [`${args.check} passes`] }),
				workspace: typeof workspace === "function" ? workspace(args, factory.profiles[role]) : workspace,
				workflow: { name, args: { ...args, role } },
			},
		],
		undefined,
		signal,
		target,
	);
	if ("error" in started) throw new Error(started.error.replace(/^Error: /, ""));
	return { id: started.id, workflow: name };
}

function describe({ check, target, items }: WorkflowArgs) {
	if (check) return `Make ${check} pass`;
	return target ? `Review ${target}` : `${items?.length ?? 0} pieces of work`;
}

/** Factory calls this instead of the host's model runner. */
export async function runWorkflow(factory: Factory, run: Run, control: RunControl): Promise<AgentResult> {
	const flow = new WorkflowRun(factory, run, control);
	// Waiting for workers must hold no execution slot, or a limit of one could never admit them.
	return factory.slots.wait(run.id, flow.follow(), control.signal);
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
	private readonly turns: (() => void)[] = [];
	private readonly primed = new Map<string, Promise<void>>();
	private readonly messages: string[] = [];
	private readonly proofs: CheckOutcome[] = [];
	private checking: Promise<unknown> = Promise.resolve();
	private asking: Promise<unknown> = Promise.resolve();

	constructor(factory: Factory, run: Run, control: RunControl) {
		this.factory = factory;
		this.run = run;
		this.control = control;
		this.limits = workflowLimits(factory);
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
		await this.settle(result);
		const findings = [...(this.limit ? [this.limit] : []), ...(result.findings ?? [])];
		const decisions = result.decisions ?? [];
		return {
			...agentResult(result.ok ? "completed" : "failed", result.summary),
			findings: recorded(findings),
			decisions: recorded(decisions),
			data: { findings, decisions },
		};
	}

	/** Every patch needs a decision before the workflow can end. A success also clears the copies it did not keep. */
	private async settle({ ok }: WorkflowResult) {
		for (const child of this.state.children(this.run.id))
			if (child.candidate && !child.integrated && !child.rejection)
				await this.discard(child.id, "The workflow did not use this patch.");
		if (!ok) return;
		const root = await this.factory.repositoryRoot();
		for (const child of this.state.children(this.run.id))
			if (child.unused) await discardWorktree(root, this.state.directory, child);
	}

	/** Say what is happening now. The board and inspect show it. */
	step(step: string) {
		this.state.updateRun(this.run.id, { step });
	}

	/** Run every item through its own steps at once. Workers that fail return an outcome, so an error here is a bug. */
	async parallel<T, R>(items: readonly T[], each: (item: T, index: number) => Promise<R>): Promise<R[]> {
		const results = await Promise.allSettled(items.map((item, index) => each(item, index)));
		return results.map((result) => {
			if (result.status === "rejected") throw result.reason;
			return result.value;
		});
	}

	/** Start one worker and wait for its result. Aborting `stop` ends it early and sets it aside. */
	async agent<T extends TSchema>(request: AgentRequest<T>, stop?: AbortSignal): Promise<Outcome<Static<T>>> {
		const { role = "worker", workspace = this.run.assignment.workspace, inputs = [], constraints = [] } = request;
		// A schema object carries no behavior the worker needs. Record it as plain JSON.
		const output = request.output && (JSON.parse(JSON.stringify(request.output)) as object);
		const done = await this.turn();
		const release = await this.prime(JSON.stringify([role, workspace, output]));
		try {
			this.control.signal.throwIfAborted();
			if (stop?.aborted) return skipped("Not needed.");
			this.limit ??= this.reached();
			if (this.limit) return skipped(this.limit);
			this.started++;
			const [launched] = await this.factory.dispatch(
				this.run.id,
				[
					{
						profile: role,
						objective: request.objective,
						scope: request.scope,
						constraints: [...constraints, ...this.messages.map((text) => `The lead added: ${text}`)],
						// Workers see the evidence the lead gave the workflow, at its current revisions.
						inputs: [...new Set([...currentInputs(this.state.run(this.run.id)), ...inputs])],
						workspace,
						...(output && { output }),
					},
				],
				undefined,
				this.control.signal,
			);
			if ("error" in launched) return skipped(launched.error.replace(/^Error: /, ""));
			release(launched.id);
			await this.ended(launched.id, stop);
			return this.outcome(launched.id, output) as Outcome<Static<T>>;
		} finally {
			release();
			done();
		}
	}

	/** Admit a limited number of workers at once, in order. */
	private async turn() {
		if (this.active < this.limits.workersAtOnce) this.active++;
		else await new Promise<void>((resolve) => this.turns.push(resolve));
		return () => {
			const next = this.turns.shift();
			if (next) next();
			else this.active--;
		};
	}

	/** The first worker of each kind goes ahead. The returned function lets its siblings follow. */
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

	/** Wait for a worker, passing its questions to the lead meanwhile. */
	private async ended(id: string, stop?: AbortSignal) {
		let finished = false;
		let wake = () => {};
		const unsubscribe = this.state.subscribe((change) => {
			if (change.kind === "runUpdate" && change.id === id) wake();
		});
		const end = this.factory.ended(id).then(() => {
			finished = true;
			wake();
		});
		const halt = () => void this.factory.cancel(this.run.id, id);
		if (stop?.aborted) halt();
		stop?.addEventListener("abort", halt, { once: true });
		try {
			while (!finished) {
				const question = openQuestion(this.state.run(id));
				if (question?.id) await this.forward(id, question, end);
				else await new Promise<void>((resolve) => (wake = resolve));
			}
		} finally {
			unsubscribe();
			stop?.removeEventListener("abort", halt);
		}
		this.control.signal.throwIfAborted();
		this.state.updateRun(id, {
			delivered: true,
			...(stop?.aborted && !this.state.run(id).candidate && { unused: true }),
		});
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

	/** Ask the lead. A run can have one open question, so workers and the workflow itself take turns. */
	ask(request: QuestionRequest, moot?: AbortSignal): Promise<string> {
		const answer = this.asking.then(async () => {
			moot?.throwIfAborted();
			try {
				return await this.factory.ask(this.run.id, request, moot);
			} catch (error) {
				if (moot?.aborted && !this.control.signal.aborted) this.withdraw();
				throw error;
			}
		});
		this.asking = answer.catch(() => {});
		return answer;
	}

	/** The worker that asked is gone. Leave nothing for the lead to answer. */
	private withdraw() {
		const { questions } = this.state.run(this.run.id);
		this.state.updateRun(this.run.id, {
			questions: questions.map((q, i) =>
				i === questions.length - 1 && q.answer === undefined ? { ...q, answer: "Withdrawn. No longer needed." } : q,
			),
		});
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

	private outcome(id: string, output?: object): Outcome {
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
			patch: this.state.patchRef(run),
			report,
		};
	}

	kind(ref: ArtifactRef) {
		return this.state.artifact(ref).kind;
	}

	/** Run a command in a worker's copy, or in the workflow's own. One at a time, so test suites never collide. */
	check(command: string, id = this.run.id): Promise<CheckOutcome> {
		const result = this.checking.then(async () => {
			const worker = this.state.run(id);
			// A copy its worker left unchanged is already gone. The workflow's own tree is what it started from.
			const cwd = existsSync(worker.cwd) ? worker.cwd : this.run.cwd;
			const { job } = this.run;
			const { signal } = this.control;
			const result = await jobs.runCheck(this.factory, this.run.id, { job, cwd, command, signal });
			signal.throwIfAborted();
			this.proofs.push(result);
			return result;
		});
		this.checking = result.catch(() => {});
		return result;
	}

	/** Check the combined work and record the result on the workflow's own patch. */
	async verify(command: string): Promise<CheckOutcome> {
		const tree = await workingTree(this.run.cwd);
		// The winning copy has the same files, so its proof still holds.
		const proof = this.proofs.findLast((p) => p.passed && p.command === command && p.tree === tree);
		const { output, ...check } = proof ?? (await this.check(command));
		this.state.updateRun(this.run.id, { check });
		return { ...check, output };
	}

	/** Why an attempt cannot be kept, or nothing if the harness saw it pass. */
	async problem(attempt: Outcome, command?: string): Promise<string | undefined> {
		if (!attempt.ok) return attempt.summary;
		if (!attempt.changed.length) return `Changed no files. ${attempt.summary}`;
		if (attempt.tests.length) return `Changed tests or test settings: ${attempt.tests.join(", ")}`;
		if (!command) return;
		const { passed, output, evidence } = await this.check(command, attempt.id);
		if (!passed) return `Failed the check (${evidence}).\n${tail(output)}`;
	}

	/** Apply a worker's patch to the combined work, or say why it does not fit. */
	async merge(id: string): Promise<string | undefined> {
		try {
			await jobs.accept(this.factory, this.run.id, id);
		} catch (error) {
			this.control.signal.throwIfAborted();
			return error instanceof Error ? error.message : String(error);
		}
	}

	/** Set a worker aside. Unlike a rejection, this says nothing about its quality. */
	async discard(id: string, reason: string) {
		if (!id) return;
		const { candidate, integrated, rejection } = this.state.run(id);
		if (integrated) return;
		if (candidate && !rejection) await jobs.reject(this.factory, this.run.id, id, reason);
		this.state.updateRun(id, { unused: true });
	}
}

function recorded(items: string[]) {
	const more = items.length - maxRecorded;
	return more > 0 ? [...items.slice(0, maxRecorded), `${more} more in the saved report.`] : items;
}

function skipped(summary: string): Outcome<never> {
	return { id: "", ok: false, summary, findings: [], changed: [], tests: [] };
}
