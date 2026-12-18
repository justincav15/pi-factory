// Derive a job or whole-session report from the lead's measured usage and the latest state of each run.
import { assertWorkspace, workingTree } from "../workspace/git.ts";
import { type Job, patchDisposition, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";
import { jobWork, workVersion } from "./work.ts";

export type FactoryReport = Awaited<ReturnType<typeof buildReport>>;

/** The root's own usage. Only the host can measure it, because the host runs the root conversation. */
export interface LeadMeasure {
	elapsedMs: number | null;
	peakConcurrency: number;
	verificationFailures: number;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; compactions: number };
	sharedLead: boolean;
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
	{ lead, elapsedMs, peakConcurrency, verificationFailures, usage, sharedLead }: LeadMeasure,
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
	let readOnlyCost = 0;
	let childCompactions = 0;
	let failedCost = 0;

	// Each run already contains its own usage, excluding descendants. Never add the Pi receipts again.
	for (const run of state.runs.values()) {
		if (jobId && (run.job ?? (run.work && state.item(run.work).job)) !== jobId) continue;
		if (run.assignment.workspace === "read") readOnlyCost += run.cost;
		if (run.result && run.result.status !== "completed") failedCost += run.cost;
		childCompactions += run.compactions ?? 0;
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
	const cost = lead.cost + delegatedCost;
	const verifiedJobs = (job ? [job] : [...state.jobs.values()]).filter((j) => j.commit && j.check?.passed);
	let outcomes = 0;
	for (const verified of verifiedJobs) {
		const items = jobWork(state, verified.id);
		outcomes += items.length ? items.filter((w) => w.status === "done" && w.evidence).length : 1;
	}
	// Unbound work, such as an investigation, counts once it cites evidence.
	if (!job) outcomes += [...state.work.values()].filter((w) => !w.job && w.status === "done" && w.evidence).length;
	// Descendants inherit their root assignment's work, so each run is charged to one outcome.
	const work = [...state.work.values()]
		.filter((w) => !jobId || w.job === jobId)
		.map((w) => {
			const runs = [...state.runs.values()].filter((run) => run.work === w.id);
			return {
				id: w.id,
				objective: w.objective,
				job: w.job,
				status: w.status,
				runs: runs.length,
				tokens: runs.reduce((sum, run) => sum + run.tokens, 0),
				cost: runs.reduce((sum, run) => sum + run.cost, 0),
			};
		});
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
		work,
		tokens,
		cost,
		sharedLead,
		usage: { ...usage, compactions: usage.compactions + childCompactions },
		readOnlyCost,
		failedCost,
		verifiedJobs: verifiedJobs.length,
		verifiedOutcomes: outcomes,
		costPerVerifiedOutcome: outcomes ? cost / outcomes : null,
		verifiedPerHour: elapsedMs ? (outcomes * 3600000) / elapsedMs : null,
		delegatedTokens,
		delegatedCost,
		delegatedTokenShare: tokens ? delegatedTokens / tokens : null,
		reassignments,
		questions: { children: childQuestions, user: lead.userQuestions },
		patches,
		verification: job && {
			status: await verificationStatus(job, state),
			evidence: job.check?.evidence,
			tree: job.check?.tree,
		},
	};
}

async function verificationStatus(job: Job, state: SessionState) {
	if (!job.check) return "not verified";
	if (!job.check.passed) return "failed";
	if (job.commit) return "passed";
	if (job.check.workVersion !== workVersion(state, job.id)) return "stale";
	try {
		await assertWorkspace(job.cwd, job.branch);
		return (await workingTree(job.cwd)) === job.check.tree ? "passed" : "stale";
	} catch {
		return "worktree unavailable";
	}
}
