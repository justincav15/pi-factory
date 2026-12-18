// One Factory lives for one Pi session branch. Only live tasks carry promises, abort controllers and open questions.
import { resolve } from "node:path";
import * as git from "../workspace/git.ts";
import { prepareRun } from "./assignments.ts";
import type { Capability, FactoryConfig, Profiles } from "./config.ts";
import {
	type AgentResult,
	type Assignment,
	agentResult,
	type Candidate,
	LEAD,
	openQuestion,
	type QuestionRequest,
	type Run,
} from "./contracts.ts";
import { captureCandidate } from "./jobs.ts";
import { allowedJobActions, type JobAction } from "./permissions.ts";
import type { SessionState } from "./state.ts";
import { brief, type RunSummary, summarizeRun } from "./views.ts";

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
	answer?: (text: string) => void;
}

interface CollectOptions {
	ids?: string[];
	any?: boolean;
	signal?: AbortSignal;
}

export class Factory {
	readonly state: SessionState;
	readonly profiles: Profiles;
	readonly host: FactoryHost;

	private readonly cwd: string;
	readonly sharedPatterns: string[];
	private root?: Promise<string>;
	private readonly tasks = new Map<string, LiveTask>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly shown = new Map<string, Set<string>>();
	private readonly verifying = new Set<string>();
	private closed = false;

	constructor(state: SessionState, config: FactoryConfig, cwd: string, host: FactoryHost) {
		this.state = state;
		this.profiles = config.profiles;
		this.sharedPatterns = config.shared;
		this.cwd = cwd;
		this.host = host;
	}

	get runningCount() {
		return this.tasks.size;
	}

	/** The original checkout. Outside Git, the launch directory until a job initializes it. */
	repositoryRoot(): Promise<string> {
		this.root ??= git.repository(this.cwd).then((root) => root ?? resolve(this.cwd));
		return this.root;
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
	jobIdFor(actor: string) {
		return actor === LEAD ? this.state.activeJobId : this.state.run(actor).job;
	}

	async workspaceFor(actor: string, access: "read" | "write"): Promise<string> {
		if (actor !== LEAD) {
			const run = this.state.run(actor);
			if (access === "write" && !run.base) throw new Error("Read-only assignment.");
			if (run.base) await git.assertWorkspace(run.cwd);
			return run.cwd;
		}
		if (!this.state.activeJobId && access === "read") return this.repositoryRoot();
		const job = this.state.job();
		await git.assertWorkspace(job.cwd, job.branch);
		if (access === "write" && job.commit)
			throw new Error("Job finished. Explicitly reopen its branch or create another job.");
		return job.cwd;
	}

	/** Reserve the job or child from the first Git read through publication of the result.
	 * Acquiring after an await lets a later request overtake an earlier one. */
	async withVerification<T>(actor: string, check: () => Promise<T>): Promise<T> {
		this.requireJobAction(actor, "verify");
		const job = actor === LEAD ? this.state.job() : undefined;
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

	async delegate(parent: string, assignment: Assignment): Promise<string> {
		this.requireCapability(parent, "delegate");
		const run = await prepareRun(this, parent, assignment);
		try {
			// The parent may have stopped while the worktree was being created.
			this.activeProfile(parent);
		} catch (error) {
			await git.releaseWorktree(await this.repositoryRoot(), run);
			throw error;
		}
		this.state.startRun(run);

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
			.then(() => this.execute(run, control))
			// Detached runs may finish long before anyone calls collect().
			.catch((error) => this.state.interruptRun(run.id, `Could not record completion: ${error}`))
			.finally(() => {
				this.tasks.delete(run.id);
				this.wake(run.parent);
			});
		this.tasks.set(run.id, { controller, control, done });
		return run.id;
	}

	private async execute(run: Run, control: RunControl) {
		let result: AgentResult;
		let candidate: Candidate | undefined;
		try {
			control.signal.throwIfAborted();
			result = await this.host.execute(this, run, control);
			control.signal.throwIfAborted();
			if (result.status === "completed") candidate = await captureCandidate(this, run);
		} catch (error) {
			result = control.signal.aborted
				? agentResult("cancelled", "Cancelled by parent.")
				: agentResult("failed", String(error));
		}
		await this.cancelChildren(run.id);
		const reported = this.saveReport(run, result);
		const completed = this.state.updateRun(run.id, {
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
				inputs: run.assignment.inputs,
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
	async collect(actor: string, { ids, any, signal }: CollectOptions = {}): Promise<RunSummary[]> {
		const targets = ids
			? [...new Set(ids)].map((id) => this.state.child(actor, id).id)
			: this.state
					.children(actor)
					.filter((run) => !run.delivered)
					.map((run) => run.id);
		const abort = () => {
			for (const id of targets) this.abortSubtree(id);
			this.wake(actor);
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			for (;;) {
				if (signal?.aborted) {
					abort();
					await Promise.all(targets.map((id) => this.tasks.get(id)?.done));
					signal.throwIfAborted();
				}
				const waiting = this.state.children(actor).filter((run) => openQuestion(run));
				const finished = targets.map((id) => this.state.run(id)).filter((run) => run.result);
				const settled = any ? finished.length > 0 : finished.length === targets.length;
				if (waiting.length || settled || !targets.length) {
					// Acceptance and other collectors can replace a record while this call waits.
					for (const run of finished) if (!run.delivered) this.state.updateRun(run.id, { delivered: true });
					return [...waiting, ...finished].map((run) => summarizeRun(this.state, this.state.run(run.id)));
				}
				await this.nextWake(actor);
			}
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
			this.shown.set(actor, new Set(keys));
			if (!results.length || !repeated) return results;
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
		this.state.updateRun(actor, { questions: [...run.questions, { ...request }] });
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const stop = () => reject(new Error("Assignment stopped while waiting for an answer."));
		task.answer = resolve;
		task.controller.signal.addEventListener("abort", stop, { once: true });
		signal?.addEventListener("abort", stop, { once: true });
		this.wake(run.parent);
		try {
			return await promise;
		} finally {
			task.answer = undefined;
			task.controller.signal.removeEventListener("abort", stop);
			signal?.removeEventListener("abort", stop);
		}
	}

	/** Answer a direct child's open question, or steer any running descendant. */
	async message(actor: string, id: string, text: string): Promise<"answered" | "steered"> {
		const run = this.state.child(actor, id, "descendant");
		const task = this.tasks.get(id);
		if (!task) throw new Error("Assignment is no longer running.");
		if (task.answer && run.parent === actor) {
			const questions = run.questions.map((question, i) =>
				i === run.questions.length - 1 ? { ...question, answer: text } : question,
			);
			this.state.updateRun(id, { questions });
			task.answer(text);
			return "answered";
		}
		await task.control.steer(text);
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
		await this.cancelChildren(LEAD);
	}
}
