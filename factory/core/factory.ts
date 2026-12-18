// One Factory lives for one Pi session branch. Only live tasks carry promises, abort controllers and open questions.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as git from "../workspace/git.ts";
import { assignmentBatch, type Prepared, type Target } from "./assignments.ts";
import type { Capability, FactoryConfig, Profiles } from "./config.ts";
import {
	type AgentResult,
	type Assignment,
	agentResult,
	type Candidate,
	currentInputs,
	type Job,
	LEAD,
	newId,
	openQuestion,
	type QuestionRequest,
	type Run,
} from "./contracts.ts";
import { captureCandidate } from "./jobs.ts";
import { JobOperations } from "./operations.ts";
import { allowedJobActions, type JobAction } from "./permissions.ts";
import { ChildSlots } from "./scheduling.ts";
import type { SessionState } from "./state.ts";
import { brief, type RunSummary, summarizeRun } from "./views.ts";
import { workVersion } from "./work.ts";

export interface RunControl {
	signal: AbortSignal;
	/** Replaced by the Pi adapter once the child session exists. Until then, steering is buffered. */
	steer: (text: string) => Promise<void>;
	steering: string[];
}

/** What a verification command returned. Killed covers abort and timeout. */
export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
	killed: boolean;
	truncated: boolean;
}

/** The host supplies these effects: Pi today, another runtime later. Tests replace them without a model. */
export interface FactoryHost {
	live?: boolean;
	onJournalError?: (error: unknown) => void;
	execute: (factory: Factory, run: Run, control: RunControl) => Promise<AgentResult>;
	verify: (cwd: string, command: string, signal?: AbortSignal) => Promise<CommandResult>;
	/** Only a new lead check can emit evidence. Saving or replaying a finished job cannot. */
	onVerification?: (result: { job: string; command: string; passed: boolean }) => void;
}

const unanswered = "No answer from your parent. Decide within your contract and report the assumption.";

interface LiveTask {
	controller: AbortController;
	control: RunControl;
	done: Promise<void>;
	finishing?: boolean;
	steered?: boolean;
	answer?: (text: string) => void;
}

interface CollectOptions {
	ids?: string[];
	any?: boolean;
	poll?: boolean;
	signal?: AbortSignal;
}

export class Factory {
	readonly state: SessionState;
	readonly profiles: Profiles;
	readonly host: FactoryHost;

	private readonly cwd: string;
	readonly slots: ChildSlots;
	readonly operations: JobOperations;
	readonly config: FactoryConfig;
	private readonly checks: Record<string, string>;
	readonly sharedPatterns: string[];
	private root?: Promise<string>;
	private readonly tasks = new Map<string, LiveTask>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly shown = new Map<string, Set<string>>();
	private readonly verifying = new Set<string>();
	private readonly restoring = new Map<string, Promise<void>>();
	private closed = false;

	constructor(state: SessionState, config: FactoryConfig, cwd: string, host: FactoryHost) {
		this.state = state;
		this.config = config;
		this.operations = new JobOperations(state, host.onJournalError);
		this.slots = new ChildSlots(state, config.maxConcurrentChildren ?? (host.live ? 4 : undefined));
		this.checks = config.requiredChecks ?? {};
		this.profiles = config.profiles;
		this.sharedPatterns = config.shared;
		this.cwd = cwd;
		this.host = host;
	}

	get runningCount() {
		return this.tasks.size + this.operations.size;
	}

	/** The original checkout. Outside Git, the launch directory until a job initializes it. */
	repositoryRoot(): Promise<string> {
		this.root ??= git.repository(this.cwd).then((root) => root ?? resolve(this.cwd));
		return this.root;
	}

	currentCheck(id: string) {
		const check = this.state.job(id).check;
		return check?.passed && check.workVersion === workVersion(this.state, id);
	}

	async requiredCheck(job?: Job) {
		const selected = job ?? (this.state.activeJobId ? this.state.job() : undefined);
		return this.checks[selected?.repositoryRoot ?? (await this.repositoryRoot())];
	}

	async shared(): Promise<git.SharedPaths> {
		return { from: await this.repositoryRoot(), patterns: this.sharedPatterns };
	}

	private activeProfile(actor: string) {
		if (this.closed) throw new Error("Session stopped.");
		if (actor === LEAD) return this.profiles.lead;
		this.liveTask(actor);
		return this.state.run(actor).profile;
	}

	private liveTask(actor: string) {
		const task = this.tasks.get(actor);
		if (!task || task.controller.signal.aborted) throw new Error("Assignment stopped.");
		return task;
	}

	requireCapability(actor: string, capability: Capability) {
		if (!this.activeProfile(actor).capabilities.includes(capability))
			throw new Error(`Missing capability ${capability}`);
	}

	requireJobAction(actor: string, action: JobAction) {
		if (!allowedJobActions(actor, this.activeProfile(actor)).includes(action))
			throw new Error(`Job action ${action} is unavailable to this agent.`);
	}

	/** Only the root follows job selection. Descendants keep their original job and directory. */
	jobIdFor(actor: string, jobId?: string) {
		if (actor !== LEAD && jobId !== undefined && this.state.run(actor).job !== jobId)
			throw new Error("Assignment belongs to another job.");
		return actor === LEAD
			? jobId === undefined
				? this.state.activeJobId
				: this.state.job(jobId).id
			: this.state.run(actor).job;
	}

	async workspaceFor(
		actor: string,
		access: "read" | "write",
		jobId: string | null | undefined = this.jobIdFor(actor),
	): Promise<string> {
		if (actor !== LEAD) {
			const run = this.state.run(actor);
			if (access === "write" && !run.base) throw new Error("Read-only assignment.");
			if (run.base) await git.assertWorkspace(run.cwd);
			return run.cwd;
		}
		if (!jobId && access === "read") return this.repositoryRoot();
		if (!jobId) throw new Error("Create or select a job first.");
		const job = this.state.job(jobId);
		if (job.commit && !existsSync(job.cwd)) await this.restore(job);
		await git.assertWorkspace(job.cwd, job.branch);
		if (access === "write" && job.commit)
			throw new Error("Job finished. Explicitly reopen its branch or create another job.");
		return job.cwd;
	}

	/** /prune removes committed job worktrees. Concurrent reads share one checkout of the branch. */
	private restore(job: Job) {
		let pending = this.restoring.get(job.id);
		if (!pending) {
			pending = (async () => {
				const root = job.repositoryRoot ?? (await this.repositoryRoot());
				await git.restoreWorktree(root, job.cwd, job.branch, await this.shared());
			})()
				.catch((error) => {
					throw new Error(`Could not restore ${job.cwd} from ${job.branch}: ${error}`);
				})
				.finally(() => this.restoring.delete(job.id));
			this.restoring.set(job.id, pending);
		}
		return pending;
	}

	/** Reserve the job or child from the first Git read through publication of the result.
	 * Acquiring after an await lets a later request overtake an earlier one. */
	async withVerification<T>(actor: string, check: () => Promise<T>, jobId?: string): Promise<T> {
		this.requireJobAction(actor, "verify");
		const job = actor === LEAD ? this.state.job(jobId) : undefined;
		if (job?.commit) throw new Error("Job finished. Explicitly reopen its branch or create another job.");
		const owner = job?.id ?? actor;
		if (this.verifying.has(owner)) throw new Error("Verification is already running in this worktree.");
		this.verifying.add(owner);
		try {
			return await check();
		} finally {
			this.verifying.delete(owner);
		}
	}

	async delegate(parent: string, assignment: Assignment, target?: Target): Promise<string> {
		this.requireCapability(parent, "delegate");
		return this.start(await assignmentBatch(this, parent, [], target)(assignment));
	}

	async dispatch(parent: string, assignments: Assignment[], inputs?: string[], signal?: AbortSignal, target?: Target) {
		this.requireCapability(parent, "delegate");
		const prepare = assignmentBatch(this, parent, inputs, target);
		const results: ({ profile: string; id: string } | { profile: string; error: string })[] = [];
		let index = 0;
		const launch = async () => {
			while (index < assignments.length && !signal?.aborted) {
				const i = index++;
				const assignment = assignments[i];
				const { profile } = assignment;
				try {
					results[i] = { profile, id: await this.start(await prepare(assignment), signal) };
				} catch (error) {
					results[i] = { profile, error: String(error) };
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(4, assignments.length) }, launch));
		if (signal?.aborted) {
			if (parent !== LEAD || !this.host.live)
				await Promise.all(results.map((r) => ("id" in r ? this.cancel(parent, r.id) : undefined)));
			signal.throwIfAborted();
		}
		return results;
	}

	private async start({ run: prepared, open }: Prepared, signal?: AbortSignal) {
		const { parent } = prepared;
		const run: Run =
			this.slots.limit !== undefined
				? { ...prepared, phase: "queued", queuedAt: Date.now() }
				: { ...prepared, phase: "running" };
		try {
			signal?.throwIfAborted();
			// The parent may have stopped while the worktree was being created.
			this.activeProfile(parent);
			if (run.job && parent === LEAD) {
				this.operations.assertMutable(run.job);
				if (run.assignment.workspace === "edit" && this.state.job(run.job).commit) throw new Error("Job finished.");
			}
			if (run.work) {
				const item = this.state.item(run.work);
				if (
					item.status === "done" ||
					item.status === "cancelled" ||
					(parent === LEAD && (!run.assignment.inputs.includes(item.request) || run.job !== item.job))
				)
					throw new Error("Work changed during dispatch.");
			}
			this.state.startRun(run);
		} catch (error) {
			await git.releaseWorktree(await this.repositoryRoot(), run);
			throw error;
		}
		const controller = new AbortController();
		const steering: string[] = [];
		const control: RunControl = {
			signal: controller.signal,
			steering,
			steer: async (text) => {
				steering.push(text);
			},
		};
		// Register the task before a fast child can finish or delegate again.
		const done = Promise.resolve()
			.then(() => this.execute(run, control, open))
			// Detached runs may finish long before anyone calls collect().
			.catch((error) => this.state.interruptRun(run.id, `Could not record completion: ${error}`))
			.finally(() => {
				this.slots.leave(run.id);
				this.tasks.delete(run.id);
				this.wake(run.parent);
			});
		this.tasks.set(run.id, { controller, control, done });
		return run.id;
	}

	private async execute(run: Run, control: RunControl, open?: Prepared["open"]) {
		let result: AgentResult;
		let candidate: Candidate | undefined;
		try {
			await this.slots.enter(run.id, control.signal);
			control.signal.throwIfAborted();
			if (open) run = await open();
			control.signal.throwIfAborted();
			result = await this.host.execute(this, this.state.run(run.id), control);
			control.signal.throwIfAborted();
			const task = this.liveTask(run.id);
			task.finishing = true;
			if (result.status === "completed") candidate = await captureCandidate(this, run);
			control.signal.throwIfAborted();
		} catch (error) {
			result = control.signal.aborted
				? agentResult("cancelled", "Cancelled by parent.")
				: agentResult("failed", String(error));
		}
		await this.cancelChildren(run.id);
		const reported = this.saveReport(run, result);
		const latest = this.state.run(run.id);
		const completed = this.state.updateRun(run.id, {
			phase: undefined,
			queuedAt: undefined,
			queueMs:
				(latest.queueMs ?? 0) + (latest.queuedAt === undefined ? 0 : Math.max(0, Date.now() - latest.queuedAt)),
			result: reported,
			ended: Date.now(),
			candidate: reported.status === "completed" ? candidate : undefined,
		});
		if (reported.status === "completed" && !candidate)
			await git.releaseWorktree(await this.repositoryRoot(), completed);
	}

	private saveReport(run: Run, result: AgentResult): AgentResult {
		const owned = this.state.artifactsOwnedBy(run.id);
		try {
			const report = this.state.publish({
				owner: run.id,
				job: run.job,
				kind: "report",
				title: run.assignment.objective,
				content: JSON.stringify({ ...result, artifacts: owned }, null, 2),
				summary: result.summary,
				inputs: currentInputs(this.state.run(run.id)),
			});
			return { ...result, summary: brief(result.summary, 1200), artifacts: [...owned, report] };
		} catch (error) {
			// Retain the worktree and earlier evidence. A missing report must not look like success.
			const failure = agentResult("failed", `Could not save report: ${error}`);
			return { ...failure, artifacts: owned };
		}
	}

	/**
	 * Return open questions from direct children at once. Otherwise wait for the selected children to finish.
	 * A parent can therefore never wait on a child that is waiting on the parent.
	 */
	async collect(actor: string, { ids, any, signal, poll }: CollectOptions = {}): Promise<RunSummary[]> {
		const actorTask = this.tasks.get(actor);
		const actorSignal = actorTask?.controller.signal;
		if (actorSignal) signal = signal && signal !== actorSignal ? AbortSignal.any([actorSignal, signal]) : actorSignal;
		const targets = ids
			? [...new Set(ids)].map((id) => this.state.child(actor, id).id)
			: this.state
					.children(actor)
					.filter((run) => !run.delivered)
					.map((run) => run.id);
		const abort = () => {
			if (!poll) for (const id of targets) this.abortSubtree(id);
			this.wake(actor);
		};
		const finished = (id: string) => !!this.state.run(id).result;
		const ready = () =>
			signal?.aborted ||
			poll ||
			actorTask?.steered ||
			!targets.length ||
			this.state.children(actor).some((run) => openQuestion(run)) ||
			(any ? targets.some(finished) : targets.every(finished));
		// Hold no execution slot through intermediate completions in a wait-for-all batch.
		const waitUntilReady = async () => {
			do {
				await this.nextWake(actor);
			} while (!ready());
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			// A question can be answered elsewhere while this parent is queued for its slot.
			// Only the root lacks a task signal, and it never holds a slot.
			while (!ready())
				await (actorSignal ? this.slots.wait(actor, waitUntilReady(), actorSignal) : waitUntilReady());
			if (signal?.aborted) {
				abort();
				if (!poll) await Promise.all(targets.map((id) => this.tasks.get(id)?.done));
				signal.throwIfAborted();
			}
			if (actorTask) actorTask.steered = false;
			const waiting = this.state.children(actor).filter((run) => openQuestion(run));
			const completed = targets.filter(finished).map((id) => this.state.run(id));
			for (const run of completed) if (!run.delivered) this.state.updateRun(run.id, { delivered: true });
			return [...waiting, ...completed].map((run) => summarizeRun(this.state, this.state.run(run.id)));
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	/**
	 * What an agent must resolve before it finishes: open child questions and uncollected results.
	 * A question it was already shown at its previous attempt to finish gets a fallback answer instead,
	 * so a parent that ignores a question cannot loop forever.
	 */
	async settle(actor: string, signal?: AbortSignal): Promise<RunSummary[]> {
		for (;;) {
			const results = await this.collect(actor, { signal });
			const keys = results.map((result) => `${result.id}:${this.state.run(result.id).questions.length}`);
			const shown = this.shown.get(actor);
			const repeated = results.every((result, i) => result.status === "waiting" && shown?.has(keys[i]));
			if (!results.length) {
				this.shown.delete(actor);
				return results;
			}
			this.shown.set(actor, new Set(keys));
			if (!repeated) return results;
			if (this.host.live) {
				if (actor === LEAD) return results;
				// Preserve a descendant's live session when its parent tries to finish without resolving a question.
				const child = results[0].id;
				const question = openQuestion(this.state.run(child))!;
				const answer = await this.ask(
					actor,
					{ question: question.question, options: question.options, recommendation: question.recommendation },
					signal,
				);
				if (openQuestion(this.state.run(child))?.id === question.id)
					await this.message(actor, child, answer, [], question.id);
				continue;
			}
			for (const result of results) await this.message(actor, result.id, unanswered);
		}
	}

	private nextWake(actor: string) {
		const { promise, resolve } = Promise.withResolvers<void>();
		const waiters = this.waiters.get(actor) ?? new Set();
		waiters.add(resolve);
		this.waiters.set(actor, waiters);
		return promise;
	}

	private wake(actor: string) {
		const waiters = this.waiters.get(actor);
		this.waiters.delete(actor);
		for (const resolve of waiters ?? []) resolve();
	}

	/** Escalate a decision to the direct parent and wait for its answer. The child keeps its live session. */
	async ask(actor: string, request: QuestionRequest, signal?: AbortSignal): Promise<string> {
		if (actor === LEAD) throw new Error("The root asks the user through the Pi interface.");
		signal?.throwIfAborted();
		const task = this.liveTask(actor);
		if (task.answer) throw new Error("Wait for the answer to your previous question.");
		const run = this.state.run(actor);
		this.state.updateRun(actor, { questions: [...run.questions, { ...request, id: newId("q") }] });
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const stop = () => reject(new Error("Assignment stopped while waiting for an answer."));
		task.answer = resolve;
		task.controller.signal.addEventListener("abort", stop, { once: true });
		signal?.addEventListener("abort", stop, { once: true });
		this.wake(run.parent);
		try {
			return await this.slots.wait(actor, promise, task.controller.signal);
		} finally {
			task.answer = undefined;
			task.controller.signal.removeEventListener("abort", stop);
			signal?.removeEventListener("abort", stop);
		}
	}

	/** Answer a direct child's open question, or steer any running descendant. */
	async message(
		actor: string,
		id: string,
		text: string,
		inputs: string[] = [],
		reply?: string,
	): Promise<"answered" | "steered"> {
		const run = this.state.child(actor, id, "descendant");
		const task = this.tasks.get(id);
		if (!task || task.finishing || run.result || task.controller.signal.aborted)
			throw new Error("Assignment is no longer running.");
		if (reply && reply !== "steer" && (run.parent !== actor || !task.answer || openQuestion(run)?.id !== reply))
			throw new Error("That question is no longer pending for this parent.");
		if (
			reply &&
			reply !== "steer" &&
			[...this.state.decisions.values()].some((d) => !d.answer && d.questions.some((q) => q.id === reply))
		)
			throw new Error("Reply to the pending user decision instead.");
		if (inputs.length) {
			this.state.child(actor, id);
			for (const key of inputs) {
				const artifact = this.state.artifactFor(actor, key);
				if (artifact.job !== undefined && artifact.job !== run.job)
					throw new Error("Grant inputs from this job only.");
				this.state.readArtifact(key);
			}
			this.state.updateRun(id, { grants: [...(run.grants ?? []), { inputs: [...new Set(inputs)], message: text }] });
			if (!reply || reply === "steer" || inputs.some((key) => this.state.artifact(key).kind !== "decision"))
				text += `\nUpdated inputs available via inspect: ${inputs.join(", ")}`;
		}
		if (task.answer && run.parent === actor && reply !== "steer" && (reply || !this.host.live)) {
			const questions = run.questions.map((question, i) =>
				i === run.questions.length - 1 ? { ...question, answer: text } : question,
			);
			this.state.updateRun(id, { questions });
			task.answer(text);
			// A resumed child may wait in the slot queue. Further messages are steering, not another answer.
			task.answer = undefined;
			return "answered";
		}
		await task.control.steer(text);
		if (this.waiters.has(id)) {
			task.steered = true;
			this.wake(id);
		}
		return "steered";
	}

	async cancel(actor: string, id: string) {
		this.state.child(actor, id, "descendant");
		const task = this.tasks.get(id);
		if (!task) return;
		this.abortSubtree(id);
		await task.done;
	}

	// Signal the entire subtree before awaiting anything. A parent may itself be waiting in collect().
	private abortSubtree(id: string) {
		const task = this.tasks.get(id);
		if (!task || task.controller.signal.aborted) return;
		task.controller.abort();
		for (const child of this.state.children(id)) this.abortSubtree(child.id);
	}

	async cancelChildren(actor: string) {
		const live = this.state.children(actor).filter((run) => this.tasks.has(run.id));
		await Promise.all(live.map((run) => this.cancel(actor, run.id)));
	}

	async close() {
		this.closed = true;
		await Promise.all([this.cancelChildren(LEAD), this.operations.close()]);
	}
}
