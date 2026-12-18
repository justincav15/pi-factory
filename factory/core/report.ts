// Derive a job or whole-session report from the lead's measured usage and the latest state of each run.
import { assertWorkspace, workingTree } from "../workspace/git.ts";
import type { Job, Run } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export type FactoryReport = Awaited<ReturnType<typeof buildReport>>;

/** The root's own usage. Only the host can measure it, because the host runs the root conversation. */
export interface LeadMeasure {
	elapsedMs: number | null;
	lead: {
		models: string[];
		tokens: number;
		cost: number;
		peakContextTokens: number | null;
		inferenceMs: number | null;
		turns: number;
		userQuestions: number;
	};
}

/** An omitted job ID includes planning and investigation outside a job. */
export async function buildReport(
	state: SessionState,
	{ lead, elapsedMs }: LeadMeasure,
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

	// Each run already contains its own usage, excluding descendants. Never add the Pi receipts again.
	for (const run of state.runs.values()) {
		if (jobId && run.job !== jobId) continue;
		delegatedTokens += run.tokens;
		delegatedCost += run.cost;
		if (run.assignment.reassigns) reassignments++;
		childQuestions += run.questions.length;
		const patch = patchStatus(run);
		if (patch) patches[patch]++;
		agents.push({
			id: run.id,
			parent: run.parent,
			job: run.job,
			profile: run.assignment.profile,
			model: run.profile.model,
			thinking: run.profile.thinking,
			status: run.result?.status ?? "running",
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

function patchStatus(run: Run) {
	if (!run.candidate) return undefined;
	if (run.integrated) return "accepted";
	if (run.rejection) return "rejected";
	if (run.pending) return "pending";
	return "unreviewed";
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
