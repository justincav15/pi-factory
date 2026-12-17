// One Factory lives for one Pi session branch. Only live tasks carry promises and abort controllers.
import { resolve } from "node:path";
import type { ExecResult, UsageRecord } from "@earendil-works/pi-coding-agent";
import * as git from "../workspace/git.ts";
import { prepareRun } from "./assignments.ts";
import { type AgentResult, type Assignment, agentResult, type Candidate, LEAD, type Run } from "./contracts.ts";
import { captureCandidate } from "./jobs.ts";
import { allowedJobActions, type JobAction } from "./permissions.ts";
import type { Capability, Profiles } from "./profiles.ts";
import type { SessionState } from "./state.ts";
import { brief, type RunSummary, summarizeRun } from "./views.ts";

export interface RunControl {
	signal: AbortSignal;
	steer: (text: string) => Promise<void>;
}

/** The Pi adapter supplies these effects. Tests can replace them without simulating Git. */
export interface FactoryHost {
	execute: (factory: Factory, run: Run, control: RunControl) => Promise<AgentResult>;
	verify: (cwd: string, command: string, signal?: AbortSignal) => Promise<ExecResult>;
	usage: (record: UsageRecord) => void;
	/** Only a new lead check can emit evidence. Saving or replaying a finished job cannot. */
	onVerification?: (result: { job: string; command: string; passed: boolean }) => void;
}

interface LiveTask {
	controller: AbortController;
	control: RunControl;
	done: Promise<void>;
}

interface CollectOptions {
	ids?: string[];
	any?: boolean;
	signal?: AbortSignal;
}

export class Factory {
	readonly state: SessionState;
	readonly profiles: Profiles;
	readonly repositoryRoot: string;
	readonly host: FactoryHost;

	private readonly tasks = new Map<string, LiveTask>();
	private readonly verifying = new Set<string>();
	private closed = false;

	constructor(state: SessionState, profiles: Profiles, cwd: string, host: FactoryHost) {
		this.state = state;
		this.profiles = profiles;
		this.repositoryRoot = git.repository(cwd) ?? resolve(cwd);
		this.host = host;
	}

	get runningCount() {
		return this.tasks.size;
	}

	private activeProfile(actor: string) {
		if (this.closed) throw new Error("Session stopped.");
		if (actor === LEAD) return this.profiles.lead;
		const task = this.tasks.get(actor);
		if (!task || task.controller.signal.aborted) throw new Error("Assignment stopped.");
		return this.state.run(actor).profile;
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

	workspaceFor(actor: string, access: "read" | "write"): string {
		if (actor !== LEAD) {
			const run = this.state.run(actor);
			if (access === "write" && !run.base) throw new Error("Read-only assignment.");
			if (run.base) git.assertWorkspace(run.cwd);
			return run.cwd;
		}
		if (!this.state.activeJobId && access === "read") return this.repositoryRoot;
		const job = this.state.job();
		git.assertWorkspace(job.cwd, job.branch);
		if (access === "write" && job.commit)
			throw new Error("Job finished. Explicitly reopen its branch or create another job.");
		return job.cwd;
	}

	/** Concurrent jobs can verify independently. Two checks on one tree could finish out of order. */
	async verifyWorkspace(cwd: string, command: string, signal?: AbortSignal) {
		if (this.verifying.has(cwd)) throw new Error("Verification is already running in this worktree.");
		this.verifying.add(cwd);
		try {
			const result = await this.host.verify(cwd, command, signal);
			if (this.closed) throw new Error("Session stopped during verification.");
			return result;
		} finally {
			this.verifying.delete(cwd);
		}
	}

	delegate(parent: string, assignment: Assignment): string {
		this.requireCapability(parent, "delegate");
		const run = prepareRun(this, parent, assignment);
		this.state.startRun(run);

		const controller = new AbortController();
		const control: RunControl = {
			signal: controller.signal,
			steer: async () => {
				throw new Error("Assignment is starting. Try steering again once it has a trace.");
			},
		};
		// Register the task before a fast child can finish or delegate again.
		const done = Promise.resolve()
			.then(() => this.execute(run, control))
			// Detached runs may finish long before anyone calls collect().
			.catch((error) => this.state.interruptRun(run.id, `Could not record completion: ${error}`))
			.finally(() => this.tasks.delete(run.id));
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
			if (result.status === "completed") candidate = captureCandidate(this, run);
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
		if (reported.status === "completed" && !candidate) git.releaseWorktree(this.repositoryRoot, completed);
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

	async collect(actor: string, { ids, any, signal }: CollectOptions = {}) {
		const runs = ids
			? [...new Set(ids)].map((id) => this.state.child(actor, id))
			: this.state.children(actor).filter((run) => !run.delivered);
		if (!runs.length) return [];
		const pending = runs.map((run) => this.tasks.get(run.id)?.done ?? Promise.resolve());
		const abort = () => {
			for (const run of runs) this.abortSubtree(run.id);
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			if (signal?.aborted) abort();
			if (any) await Promise.race(pending);
			else await Promise.all(pending);
			signal?.throwIfAborted();
			// Acceptance and other collectors can replace a record while this call waits.
			const summaries: RunSummary[] = [];
			for (const { id } of runs) {
				const run = this.state.run(id);
				if (!run.result) continue;
				if (!run.delivered) this.state.updateRun(id, { delivered: true });
				summaries.push(summarizeRun(this.state, run));
			}
			return summaries;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	async steer(actor: string, id: string, message: string) {
		this.state.child(actor, id, "descendant");
		const task = this.tasks.get(id);
		if (!task) throw new Error("Assignment is no longer running.");
		await task.control.steer(message);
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
