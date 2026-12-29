// Remove worktrees whose work is committed, integrated or can no longer be accepted. Branches, artifacts and traces stay.

import { existsSync } from "node:fs";
import * as git from "../workspace/git.ts";
import { type Job, LEAD, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";

export interface Worktree {
	/** Job or run ID. */
	id: string;
	path: string;
	reason: string;
}

interface Expected {
	head: string;
	branch: string;
	clean: boolean;
}

type Removal = Worktree & Expected;

export interface PrunePlan {
	remove: Removal[];
	keep: Worktree[];
}

function busy(factory: Factory, job: string) {
	const { state } = factory;
	return (
		state.children(LEAD).some((r) => r.job === job && !r.result) ||
		[...state.operations.values()].some((o) => o.job === job && (o.status === "running" || o.status === "queued"))
	);
}

/**
 * Judge only the selected Pi branch's records. Worktrees that only another branch knows are never listed.
 * Removal requires HEAD and branch to match the record. Abandoned work in an open job must also be unchanged.
 */
export async function planPrune(factory: Factory): Promise<PrunePlan> {
	const { state } = factory;
	const plan: PrunePlan = { remove: [], keep: [] };
	for (const job of state.jobs.values()) {
		if (!job.commit || !existsSync(job.cwd)) continue;
		const item = { id: job.id, path: job.cwd };
		if (busy(factory, job.id)) {
			plan.keep.push({ ...item, reason: "active work" });
			continue;
		}
		if (job.id === state.activeJobId) {
			plan.keep.push({ ...item, reason: "selected job" });
			continue;
		}
		await judge(plan, { ...item, reason: "job committed" }, { head: job.commit, branch: job.branch, clean: true });
	}
	for (const run of state.runs.values()) {
		if (!run.base || !existsSync(run.cwd)) continue;
		const item = { id: run.id, path: run.cwd };
		const retained = keepReason(factory, run);
		if (retained) {
			plan.keep.push({ ...item, reason: retained });
			continue;
		}
		const { reason, clean } = releaseReason(factory, run);
		await judge(plan, { ...item, reason }, { head: run.base, branch: "", clean });
	}
	return plan;
}

async function judge(plan: PrunePlan, item: Worktree, expected: Expected) {
	const problem = await check(item.path, expected);
	if (problem) plan.keep.push({ ...item, reason: problem });
	else plan.remove.push({ ...item, ...expected });
}

async function check(path: string, expected: Expected) {
	try {
		const status = await git.worktreeStatus(path);
		if (status.head !== expected.head || status.branch !== expected.branch) return "HEAD or branch moved";
		if (expected.clean && !status.clean) return "uncommitted changes";
	} catch {
		return "not a Git worktree";
	}
}

function keepReason(factory: Factory, run: Run) {
	const { state } = factory;
	if (!run.result) return "running";
	// A pending write lives in the parent's worktree. Keep both sides until recovery finishes.
	if (run.pending || state.children(run.id).some((child) => child.pending)) return "pending integration";
	const open = run.job !== undefined && !state.job(run.job).commit;
	const decidable = run.parent === LEAD || !state.run(run.parent).result;
	if (run.candidate && !run.integrated && !run.rejection && open && decidable) return "patch awaiting a decision";
}

function releaseReason(factory: Factory, run: Run) {
	if (run.job && factory.state.job(run.job).commit) return { reason: "job committed", clean: false };
	if (run.integrated) return { reason: "patch accepted", clean: false };
	if (run.unused) return { reason: "attempt not used", clean: false };
	if (run.rejection) return { reason: "patch rejected", clean: false };
	if (run.candidate) return { reason: "parent ended without a decision", clean: false };
	// Failed, cancelled or interrupted work in an open job may exist nowhere else.
	return { reason: `run ${run.result?.status}`, clean: true };
}

/** Re-check each listed worktree because time passed while the operator confirmed, then remove it. */
export async function prune(factory: Factory, plan: PrunePlan) {
	const root = await factory.repositoryRoot();
	const removed: Worktree[] = [];
	const kept: Worktree[] = [...plan.keep];
	for (const { head, branch, clean, ...item } of plan.remove) {
		const problem = await check(item.path, { head, branch, clean });
		if (
			branch &&
			(factory.state.activeJobId === item.id || !factory.state.job(item.id).commit || busy(factory, item.id))
		) {
			kept.push({ ...item, reason: "job active since listing" });
			continue;
		}
		if (problem) {
			kept.push({ ...item, reason: `${problem} since listing` });
			continue;
		}
		try {
			await git.removeWorktree(root, item.path);
			removed.push(item);
		} catch (error) {
			kept.push({ ...item, reason: String(error) });
		}
	}
	await git.forgetMissingWorktrees(root);
	return { removed, kept };
}

/** Live cleanup has no force path. Serialize reclamation with a new reader's restore. */
export class AutomaticCleanup {
	readonly reasons = new Map<string, string>();
	private readonly factory: Factory;
	private sweeping?: Promise<void>;
	private requested = false;
	private closing = false;
	private turn = false;

	constructor(factory: Factory) {
		this.factory = factory;
	}

	started() {
		this.turn = true;
	}
	settled() {
		this.turn = false;
		return this.request();
	}
	async beforeAccess() {
		while (this.sweeping) await this.sweeping;
	}
	request(closing = false) {
		this.closing ||= closing;
		if (!this.factory.tracksWork || (this.turn && !this.closing)) return;
		this.requested = true;
		this.sweeping ??= this.sweep().finally(() => {
			this.sweeping = undefined;
			this.factory.host.onCleanup?.();
			if (this.requested) void this.request();
		});
		return this.sweeping;
	}
	private keep(job: Job) {
		const { state } = this.factory;
		if (state.job(job.id) !== job || !job.commit) return "job changed";
		if (!this.closing && job.id === state.activeJobId) return "selected job";
		if ((!this.closing && this.turn) || busy(this.factory, job.id)) return "active work";
		for (const run of state.runs.values()) {
			if (run.job === job.id && (run.pending || !run.result)) return "pending integration or assignment";
		}
	}
	private async sweep() {
		const { state } = this.factory;
		while (this.requested) {
			this.requested = false;
			for (const job of state.jobs.values()) {
				if (!job.commit || !existsSync(job.cwd)) continue;
				try {
					const reason = this.keep(job);
					if (reason) {
						this.reasons.set(job.id, reason);
						continue;
					}
					const root = await this.factory.repositoryRoot();
					if (
						!git.managedWorkspace(state.directory, job.id, job.cwd) ||
						(job.repositoryRoot && job.repositoryRoot !== root)
					) {
						this.reasons.set(job.id, "ownership uncertain");
						continue;
					}
					const problem =
						(await check(job.cwd, { head: job.commit, branch: job.branch, clean: true })) ??
						(await git.cleanupProblem(job.cwd, await this.factory.shared(), job.commit, job.branch)) ??
						this.keep(job);
					if (problem) {
						this.reasons.set(job.id, problem);
						continue;
					}
					await git.git(root, ["worktree", "remove", job.cwd]);
					this.reasons.delete(job.id);
				} catch {
					this.reasons.set(job.id, "could not prove safe removal");
				}
			}
		}
	}
}

export function worktreeInfo(factory: Factory, record: Job | Run) {
	const { state } = factory;
	const present = existsSync(record.cwd);
	if ("assignment" in record) {
		const reason =
			record.assignment.workspace === "read"
				? "Shared read-only workspace"
				: !present
					? record.result
						? record.base
							? "Released"
							: "No worktree allocated"
						: "Waiting for admission"
					: (keepReason(factory, record) ?? "Retained for inspection");
		return { present, reason, path: record.cwd };
	}
	const reason = !present
		? record.commit
			? "Released · restores on access"
			: "Missing"
		: !record.commit
			? "Open job"
			: state.activeJobId === record.id
				? "Selected job"
				: (factory.cleanup.reasons.get(record.id) ?? "Awaiting cleanup");
	return { present, reason, path: record.cwd };
}
