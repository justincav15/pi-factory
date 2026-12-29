// One Factory lives for one Pi session branch. Only live tasks carry promises, abort controllers and open questions.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as git from "../workspace/git.ts";
import { assignmentBatch, type Prepared, type Target } from "./assignments.ts";
import { AutomaticCleanup } from "./cleanup.ts";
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
import type { DeliveryService } from "./delivery.ts";
import { captureCandidate } from "./jobs.ts";
import { JobOperations } from "./operations.ts";
import { allowedJobActions, type JobAction } from "./permissions.ts";
import { ChildSlots } from "./scheduling.ts";
import type { SessionState } from "./state.ts";
import { brief, type RunSummary, summarizeRun } from "./views.ts";
import { obsoleteEdit, WorkCoordinator, workVersion } from "./work.ts";
import { runWorkflow } from "./workflow.ts";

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
	delivery?: DeliveryService;
	live?: boolean;
	onCleanup?: () => void;
	onJournalError?: (error: unknown) => void;
	execute: (factory: Factory, run: Run, control: RunControl) => Promise<AgentResult>;
	verify: (cwd: string, command: string, signal?: AbortSignal) => Promise<CommandResult>;
	/**
	 * Only a new lead check can emit evidence. Saving or replaying a finished job cannot.
	 * A background check names its operation so the host can attribute it to the chat that queued it.
	 */
	onVerification?: (result: { job: string; command: string; passed: boolean; operation?: string }) => void;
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
	readonly cleanup = new AutomaticCleanup(this);
	readonly work: WorkCoordinator;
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
		this.work = new WorkCoordinator(this);
		// The lead decides how much to dispatch. Only an explicit operator limit caps execution.
		this.slots = new ChildSlots(state, config.maxConcurrentChildren);
		this.checks = config.requiredChecks ?? {};
		this.profiles = config.profiles;
		this.sharedPatterns = config.shared;
		this.cwd = cwd;
		this.host = host;
	}

	// A live host keeps the lead conversational. These name the policies that follow, so each stays greppable.

	/** The root returns after dispatch and learns of results through notifications. Children still block. */
	get detachedLead() {
		return Boolean(this.host.live);
	}

	/** Work items, user decisions and background job operations exist only for a detached lead. */
	get tracksWork() {
		return this.detachedLead;
	}

	/** An edit takes its base when admitted, so queued work starts from the latest accepted tree. */
	get baseAtAdmission() {
		return this.detachedLead;
	}

	/** Every candidate needs an explicit accept or reject before its parent can finish. */
	get requiresDisposition() {
		return this.detachedLead;
	}

	/** An ignored child question moves to the next parent instead of receiving an assumed answer. */
	get escalatesQuestions() {
		return this.detachedLead;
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

	/**
	 * Reject changes to a job while the session is stopping or its commit is in progress.
	 * A finished job accepts no new work unless it is explicitly reopened. Read-only uses may allow it.
	 */
	assertJobOpen(jobId: string, { allowFinished = false } = {}) {
		this.operations.assertMutable(jobId);
		if (!allowFinished && this.state.job(jobId).commit)
			throw new Error("Job finished. Explicitly reopen its branch or create another job.");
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
		await this.cleanup.beforeAccess();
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

	/** Start one assignment. Unlike dispatch, a refusal is an error. */
	async delegate(parent: string, assignment: Assignment, target?: Target, signal?: AbortSignal): Promise<string> {
		this.requireCapability(parent, "delegate");
		return this.start(await assignmentBatch(this, parent, [], target)(assignment), signal);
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
			if (parent !== LEAD || !this.detachedLead)
				await Promise.all(results.map((r) => ("id" in r ? this.cancel(parent, r.id) : undefined)));
			signal.throwIfAborted();
		}
		return results;
	}

	private async start({ run: prepared, open }: Prepared, signal?: AbortSignal) {
		const { parent } = prepared;
		const run: Run =
			this.slots.limit !== undefined || (this.tracksWork && prepared.work)
				? { ...prepared, phase: "queued", queuedAt: Date.now() }
				: { ...prepared, phase: "running" };
		try {
			signal?.throwIfAborted();
			// The parent may have stopped while the worktree was being created.
			this.activeProfile(parent);
			if (run.job && parent === LEAD)
				this.assertJobOpen(run.job, { allowFinished: run.assignment.workspace !== "edit" });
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
			await git.releaseWorktree(await this.repositoryRoot(), this.state.directory, run);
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
		let obsolete: string | undefined;
		// Only check first admission. A returning worker may already have changes to reconcile.
		const check = () =>
			this.tracksWork && run.assignment.workspace === "edit"
				? obsoleteEdit(this.state, this.state.run(run.id))
				: undefined;
		try {
			await this.slots.enter(run.id, control.signal);
			control.signal.throwIfAborted();
			obsolete = check();
			if (!obsolete && open) {
				run = await open();
				control.signal.throwIfAborted();
				obsolete = check();
			}
			if (obsolete) {
				this.liveTask(run.id).finishing = true;
				result = agentResult(
					"cancelled",
					`Skipped before execution. ${obsolete}. Inspect ${run.work} and reassign if needed.`,
				);
			} else {
				const current = this.state.run(run.id);
				result = run.assignment.workflow
					? await runWorkflow(this, current, control)
					: await this.host.execute(this, current, control);
				control.signal.throwIfAborted();
				this.liveTask(run.id).finishing = true;
				if (result.status === "completed") candidate = await captureCandidate(this, run);
				control.signal.throwIfAborted();
			}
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
		if (
			(reported.status === "completed" && !candidate) ||
			(obsolete && completed.base && reported.status === "cancelled")
		)
			await git.releaseWorktree(await this.repositoryRoot(), this.state.directory, completed);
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
			const { data: _, ...recorded } = result;
			return { ...recorded, summary: brief(result.summary, 1200), artifacts: [...owned, report] };
		} catch (error) {
			// Retain the worktree and earlier evidence. A missing report must not look like success.
			const failure = agentResult("failed", `Could not save report: ${error}`);
			return { ...failure, artifacts: owned };
		}
	}

	/** Resolves once an assignment has recorded its result and given up its slot. */
	ended(id: string): Promise<void> {
		return this.tasks.get(id)?.done ?? Promise.resolve();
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
			if (this.escalatesQuestions) {
				if (actor === LEAD) return results;
				// Preserve a descendant's live session when its parent tries to finish without resolving a question.
				const child = results[0].id;
				const question = openQuestion(this.state.run(child))!;
				const answer = await this.ask(
					actor,
					{ question: question.question, options: question.options, recommendation: question.recommendation },
					signal,
				);
				if (question.id && openQuestion(this.state.run(child))?.id === question.id)
					this.answer(actor, child, question.id, answer);
				continue;
			}
			for (const result of results) {
				const open = openQuestion(this.state.run(result.id));
				if (open?.id) this.answer(actor, result.id, open.id, unanswered);
			}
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
		} catch (error) {
			// The asker gave up, but its run goes on. Leave nothing for the parent to answer.
			if (signal?.aborted && !task.controller.signal.aborted)
				this.recordAnswer(actor, "Withdrawn. No longer needed.");
			throw error;
		} finally {
			task.answer = undefined;
			task.controller.signal.removeEventListener("abort", stop);
			signal?.removeEventListener("abort", stop);
		}
	}

	/**
	 * Route a parent's message. An explicit questionId answers. Without one, a foreground parent answers its waiting
	 * direct child, while a detached lead and every live descendant steer, so unrelated text never answers a question.
	 */
	async message(actor: string, id: string, text: string, inputs: string[] = [], questionId?: string) {
		const run = this.state.child(actor, id, "descendant");
		const waiting = run.parent === actor && this.tasks.get(id)?.answer ? openQuestion(run)?.id : undefined;
		const target = questionId ?? (this.escalatesQuestions ? undefined : waiting);
		if (target) {
			this.answer(actor, id, target, text, inputs);
			return "answered" as const;
		}
		await this.steer(actor, id, text, inputs);
		return "steered" as const;
	}

	/** Answer a direct child's open question. The child continues with its live session. */
	answer(actor: string, id: string, questionId: string, text: string, inputs: string[] = []) {
		const { run, task } = this.reachable(actor, id, "direct");
		if (!task.answer || openQuestion(run)?.id !== questionId)
			throw new Error("That question is no longer pending for this parent.");
		if ([...this.state.decisions.values()].some((d) => !d.answer && d.questions.some((q) => q.id === questionId)))
			throw new Error("Reply to the pending user decision instead.");
		// A decision artifact is the answer itself. Point to any other grant explicitly.
		if (inputs.length) this.grant(actor, run, inputs, text);
		if (inputs.some((key) => this.state.artifact(key).kind !== "decision"))
			text += `\nUpdated inputs available via inspect: ${inputs.join(", ")}`;
		this.recordAnswer(id, text);
		task.answer(text);
		// A resumed child may wait in the slot queue. Further messages are steering, not another answer.
		task.answer = undefined;
	}

	/** Only the last question can be open. */
	private recordAnswer(id: string, answer: string) {
		const { questions } = this.state.run(id);
		this.state.updateRun(id, { questions: questions.with(-1, { ...questions.at(-1)!, answer }) });
	}

	/** Steer any running descendant. A waiting child keeps its question open. */
	async steer(actor: string, id: string, text: string, inputs: string[] = []) {
		const { run, task } = this.reachable(actor, id, "descendant");
		if (inputs.length) {
			this.grant(actor, run, inputs, text);
			text += `\nUpdated inputs available via inspect: ${inputs.join(", ")}`;
		}
		await task.control.steer(text);
		if (this.waiters.has(id)) {
			task.steered = true;
			this.wake(id);
		}
	}

	private reachable(actor: string, id: string, relation: "direct" | "descendant") {
		const run = this.state.child(actor, id, relation);
		const task = this.tasks.get(id);
		if (!task || task.finishing || run.result || task.controller.signal.aborted)
			throw new Error("Assignment is no longer running.");
		return { run, task };
	}

	/** Pin newer revisions for a direct child. Only evidence from its own job, or no job, may be granted. */
	private grant(actor: string, run: Run, inputs: string[], message: string) {
		this.state.child(actor, run.id);
		for (const key of inputs) {
			const artifact = this.state.artifactFor(actor, key);
			if (artifact.job !== undefined && artifact.job !== run.job)
				throw new Error("Grant inputs from this job only.");
			this.state.readArtifact(key);
		}
		this.state.updateRun(run.id, { grants: [...(run.grants ?? []), { inputs: [...new Set(inputs)], message }] });
	}

	/** The lead can stop a background operation, a work item with its runs, or any assignment subtree. */
	async cancelTarget(actor: string, id: string) {
		if (actor === LEAD && this.state.operations.has(id)) this.operations.cancel(id);
		else if (actor === LEAD && this.state.work.has(id)) await this.work.cancel(id);
		else await this.cancel(actor, id);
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
		await this.cleanup.request(true);
	}
}
