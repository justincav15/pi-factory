// Derive a job or whole-session report from the lead's measured usage and the latest state of each run.
import { assertWorkspace, workingTree } from "../workspace/git.ts";
import { type Job, patchDisposition, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export type FactoryReport = Awaited<ReturnType<typeof buildReport>>;

/** The root's own usage. Only the host can measure it, because the host runs the root conversation. */
export interface LeadMeasure {
	elapsedMs: number | null;
	peakConcurrency: number;
	verificationFailures: number;
	lead: {
		models: string[];
		tokens: number;
		cost: number;
		peakContextTokens: number | null;
		inferenceMs: number | null;
		turns: number;
		turnsAfterDelegation: number;
		userQuestions: number;
	};
}

/** An omitted job ID includes planning and investigation outside a job. */
export async function buildReport(
	state: SessionState,
	{ lead, elapsedMs, peakConcurrency, verificationFailures }: LeadMeasure,
	jobId?: string,
	now = Date.now(),
) {
	const job = jobId ? state.job(jobId) : undefined;
	const agents = [];
	const patches = { accepted: 0, rejected: 0, pending: 0, unreviewed: 0 };
	let delegatedTokens = 0;
	let delegatedCost = 0;
	let reassignments = 0;
	let childQuestions = 0;
	const profiles: Record<string, { tokens: number; cost: number }> = {
		lead: { tokens: lead.tokens, cost: lead.cost },
	};
	const dispatches = new Map<string, number>();
	let queueMs = 0;

	// Each run already contains its own usage, excluding descendants. Never add the Pi receipts again.
	for (const run of state.runs.values()) {
		if (jobId && run.job !== jobId) continue;
		delegatedTokens += run.tokens;
		delegatedCost += run.cost;
		const name = run.assignment.profile;
		profiles[name] ??= { tokens: 0, cost: 0 };
		profiles[name].tokens += run.tokens;
		profiles[name].cost += run.cost;
		if (run.batch && run.dispatchedAt !== undefined)
			dispatches.set(run.batch, Math.max(dispatches.get(run.batch) ?? 0, run.started - run.dispatchedAt));
		const queued =
			(run.queueMs ?? 0) + (!run.result && run.queuedAt !== undefined ? Math.max(0, now - run.queuedAt) : 0);
		queueMs += queued;
		if (run.assignment.reassigns) reassignments++;
		childQuestions += run.questions.length;
		const patch = run.candidate && patchDisposition(run);
		if (patch) patches[patch]++;
		agents.push({
			id: run.id,
			parent: run.parent,
			job: run.job,
			profile: run.assignment.profile,
			model: run.profile.model,
			thinking: run.profile.thinking,
			status: runStatus(run),
			queueMs: queued,
			elapsedMs: run.result?.status === "interrupted" ? null : Math.max(0, (run.ended ?? now) - run.started),
			tokens: run.tokens,
			cost: run.cost,
			patch,
			questions: run.questions.length,
			decisions: run.result?.decisions.length ?? 0,
			reassigns: run.assignment.reassigns,
		});
	}

	const tokens = lead.tokens + delegatedTokens;
	return {
		job: job && { id: job.id, objective: job.objective, branch: job.branch, commit: job.commit },
		elapsedMs,
		profiles,
		peakConcurrency,
		verificationFailures,
		queueMs,
		dispatchMs: [...dispatches.values()].reduce((sum, ms) => sum + ms, 0),
		lead,
		agents,
		tokens,
		cost: lead.cost + delegatedCost,
		delegatedTokens,
		delegatedCost,
		delegatedTokenShare: tokens ? delegatedTokens / tokens : null,
		reassignments,
		questions: { children: childQuestions, user: lead.userQuestions },
		patches,
		verification: job && {
			status: await verificationStatus(job),
			evidence: job.check?.evidence,
			tree: job.check?.tree,
		},
	};
}

async function verificationStatus(job: Job) {
	if (!job.check) return "not verified";
	if (!job.check.passed) return "failed";
	if (job.commit) return "passed";
	try {
		await assertWorkspace(job.cwd, job.branch);
		return (await workingTree(job.cwd)) === job.check.tree ? "passed" : "stale";
	} catch {
		return "worktree unavailable";
	}
}
