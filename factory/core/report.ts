// Derive a job or whole-session report from the lead's measured usage and the latest state of each run.
import { assertWorkspace, workingTree } from "../workspace/git.ts";
import { currentInputs, type Job, LEAD, patchDisposition, type Run, runStatus } from "./contracts.ts";
import { isReview, type Measurements } from "./measurements.ts";
import type { SessionState } from "./state.ts";
import { workVersion } from "./work.ts";
import { workflowFor } from "./workflows/runs.ts";

export type FactoryReport = Awaited<ReturnType<typeof buildReport>>;

/** The root's own usage. Only the host can measure it, because the host runs the root conversation. */
export interface LeadMeasure {
	samples: ReturnType<Measurements["summary"]>;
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

interface WorkflowTotal {
	runs: number;
	completed: number;
	workers: number;
	unused: number;
	cost: number;
	priced: boolean;
}

/** An omitted job ID includes planning and investigation outside a job. */
export async function buildReport(state: SessionState, measure: LeadMeasure, jobId?: string, now = Date.now()) {
	const job = jobId ? state.job(jobId) : undefined;
	return {
		...reportTotals(state, measure, jobId, now),
		verification: job && {
			status: await verificationStatus(job, state),
			evidence: job.check?.evidence,
			tree: job.check?.tree,
		},
	};
}

/** Safe to compute for a live view. Never run a command or read worktrees while observing. */
export function reportTotals(
	state: SessionState,
	{ lead, elapsedMs, peakConcurrency, verificationFailures, usage, sharedLead, samples }: LeadMeasure,
	jobId?: string,
	now = Date.now(),
) {
	const job = jobId ? state.job(jobId) : undefined;
	const agents = [];
	const patches = { accepted: 0, rejected: 0, pending: 0, unreviewed: 0 };
	const workflows: Record<string, WorkflowTotal> = {};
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
	let reworkCost = 0;
	let reworkPriced = true;
	let failedPriced = true;
	let reviews = 0;
	let findings = 0;
	let executionMs = 0;
	let unpriced = samples.unpriced.has(LEAD) || (lead.tokens > 0 && !lead.cost);
	const byWork = new Map<string, Run[]>();
	const replacements = new Set<string>();

	// Each run already contains its own usage, excluding descendants. Never add the Pi receipts again.
	for (const run of state.runs.values()) {
		if (jobId && (run.job ?? (run.work && state.item(run.work).job)) !== jobId) continue;
		if (run.work) {
			const group = byWork.get(run.work) ?? [];
			group.push(run);
			byWork.set(run.work, group);
		}
		if (isReview(run) && run.result) {
			reviews++;
			findings += run.result.findings.length;
		}
		const priced = !(samples.unpriced.has(run.id) || (run.tokens > 0 && run.cost === 0));
		// Runs enter the journal parent first. Include nested work on an explicit replacement exactly once.
		if (run.assignment.reassigns || replacements.has(run.parent)) {
			replacements.add(run.id);
			reworkCost += run.cost;
			reworkPriced &&= priced;
		}
		unpriced ||= !priced;
		const executing = samples.execution.get(run.id) ?? 0;
		executionMs += executing;
		if (run.assignment.workspace === "read") readOnlyCost += run.cost;
		const { workflow } = run.assignment;
		const within = workflow ? run : workflowFor(state, run);
		if (within) countWorkflow(workflows, within, run, priced);
		// Stopping an attempt that another one beat is no failure.
		const beaten = run.unused && run.result?.status === "cancelled";
		if (run.result && run.result.status !== "completed" && !beaten) {
			failedCost += run.cost;
			failedPriced &&= priced;
		}
		childCompactions += run.compactions ?? 0;
		delegatedTokens += run.tokens;
		delegatedCost += run.cost;
		// A workflow uses no model. Its workers count under their own roles.
		if (!workflow) {
			const name = run.assignment.profile;
			profiles[name] ??= { tokens: 0, cost: 0 };
			profiles[name].tokens += run.tokens;
			profiles[name].cost += run.cost;
		}
		if (run.batch && run.dispatchedAt !== undefined)
			dispatches.set(run.batch, Math.max(dispatches.get(run.batch) ?? 0, run.started - run.dispatchedAt));
		const queued =
			(run.queueMs ?? 0) + (!run.result && run.queuedAt !== undefined ? Math.max(0, now - run.queuedAt) : 0);
		queueMs += queued;
		if (run.assignment.reassigns) reassignments++;
		childQuestions += run.questions.length;
		const patch = run.candidate && patchDisposition(run);
		// An attempt a workflow set aside counts under its workflow. Nobody judged it.
		if (patch && patch !== "unused") patches[patch]++;
		agents.push({
			id: run.id,
			parent: run.parent,
			job: run.job,
			work: run.work,
			batch: run.batch,
			notify: run.notify,
			started: run.started,
			ended: run.ended,
			executionMs: executing,
			review: isReview(run),
			findings: run.result?.findings.length ?? 0,
			inputs: currentInputs(run),
			priced,
			profile: run.assignment.profile,
			workflow: workflow?.name,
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
	const byJob = Map.groupBy(state.work.values(), (item) => item.job);
	let outcomes = 0;
	for (const verified of verifiedJobs) {
		const items = byJob.get(verified.id) ?? [];
		outcomes += items.length ? items.filter((w) => w.status === "done" && w.evidence).length : 1;
	}
	// Unbound work, such as an investigation, counts once it cites evidence.
	if (!job) outcomes += [...state.work.values()].filter((w) => !w.job && w.status === "done" && w.evidence).length;
	// Descendants inherit their root assignment's work, so each run is charged to one outcome.
	const work = [...state.work.values()]
		.filter((w) => !jobId || w.job === jobId)
		.map((w) => {
			const runs = byWork.get(w.id) ?? [];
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
		job: job && {
			id: job.id,
			objective: job.objective,
			branch: job.branch,
			commit: job.commit,
			delivery: job.delivery,
		},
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
		costPerVerifiedOutcome: outcomes && !unpriced ? cost / outcomes : null,
		verifiedPerHour: elapsedMs ? (outcomes * 3600000) / elapsedMs : null,
		delegatedTokens,
		delegatedCost,
		delegatedTokenShare: tokens ? delegatedTokens / tokens : null,
		reassignments,
		questions: { children: childQuestions, user: lead.userQuestions },
		patches,
		workflows,
		metrics: {
			...samples.stats,
			executionMs,
			reviews,
			findings,
			reworkCost,
			reworkPriced,
			failedPriced,
			pricing: unpriced ? (cost ? "partial" : "unavailable") : "reported",
			leadPriced: !samples.unpriced.has(LEAD),
		},
	};
}

/** A ready-made workflow answers for everything its workers did. */
function countWorkflow(totals: Record<string, WorkflowTotal>, workflow: Run, run: Run, priced: boolean) {
	const name = workflow.assignment.profile;
	totals[name] ??= { runs: 0, completed: 0, workers: 0, unused: 0, cost: 0, priced: true };
	const total = totals[name];
	total.cost += run.cost;
	total.priced &&= priced;
	if (run === workflow) {
		total.runs++;
		if (run.result?.status === "completed") total.completed++;
	} else {
		total.workers++;
		if (run.unused) total.unused++;
	}
}

/** Explicit allowlist. Job titles, commands, artifact contents and message text stay on the branch. */
export function exportMetrics(state: SessionState, measure: LeadMeasure, now = Date.now()) {
	const report = reportTotals(state, measure, undefined, now);
	return {
		schema: "factory.metrics.v1",
		observedAt: now,
		metrics: report.metrics,
		lead: report.lead,
		usage: report.usage,
		agents: report.agents,
		workflows: report.workflows,
		checks: measure.samples.checks,
		wakes: measure.samples.wakes,
		concurrency: measure.samples.concurrency,
		work: report.work.map(({ id, job, status, runs, tokens, cost }) => {
			const { request, evidence, after, priority, created, updated } = state.item(id);
			return { id, job, status, runs, tokens, cost, request, evidence, after, priority, created, updated };
		}),
		decisions: [...state.decisions.values()].map(
			({ id, work, created, resolvedAt, dismissed, supportingEvidence, evidence }) => ({
				id,
				work,
				created,
				resolvedAt,
				dismissed,
				supportingEvidence,
				evidence,
			}),
		),
		elapsedMs: report.elapsedMs,
		peakConcurrency: report.peakConcurrency,
		queueMs: report.queueMs,
		cost: report.cost,
		failedCost: report.failedCost,
		delegatedCost: report.delegatedCost,
		reassignments: report.reassignments,
		verificationFailures: report.verificationFailures,
		verifiedOutcomes: report.verifiedOutcomes,
		costPerVerifiedOutcome: report.costPerVerifiedOutcome,
		verifiedPerHour: report.verifiedPerHour,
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
