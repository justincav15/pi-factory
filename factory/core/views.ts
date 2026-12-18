// Compact model-facing views. Nothing in this file changes recorded evidence.
import { readFileSync } from "node:fs";
import { artifactRef, LEAD, openQuestion, type Run } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export type RunSummary = ReturnType<typeof summarizeRun>;

export function brief(text: string, limit = 600) {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// Large batches stay inspectable without making the lead ingest every summary at once.
export function digest(results: RunSummary[]) {
	const full = JSON.stringify(results);
	if (full.length <= 12000) return full;
	const counts: Record<string, number> = {};
	for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
	const attention = results.filter(
		(result) =>
			result.status !== "completed" ||
			result.verification?.passed === false ||
			result.rejection ||
			result.stale.length ||
			result.findings?.length,
	);
	return JSON.stringify({
		counts,
		needsAttention: attention.length,
		examples: attention.slice(0, 8).map((result) => ({
			id: result.id,
			status: result.status,
			question: result.question,
			summary: result.summary,
			finding: result.findings?.[0],
			rejection: result.rejection,
			verification: result.verification,
			stale: result.stale.length || undefined,
		})),
		more: "Use inspect with offset to page through the full inventory, then inspect individual IDs.",
	});
}

/** A waiting run is live and blocked on its open question until its parent answers with message. */
export function summarizeRun(state: SessionState, run: Run) {
	const question = openQuestion(run);
	return {
		id: run.id,
		parent: run.parent,
		job: run.job,
		profile: run.assignment.profile,
		model: run.profile.model,
		objective: brief(run.assignment.objective, 140),
		status: run.result?.status ?? (question ? "waiting" : "running"),
		question,
		summary: brief(run.result?.summary ?? ""),
		artifacts: run.result?.artifacts,
		decisions: run.result?.decisions.slice(0, 5).map((item) => brief(item, 240)),
		findings: run.result?.findings.slice(0, 3).map((item) => brief(item, 240)),
		changed: run.candidate?.paths.slice(0, 12),
		changedCount: run.candidate?.paths.length,
		integrated: run.integrated,
		rejection: run.rejection && brief(run.rejection, 240),
		reassigns: run.assignment.reassigns,
		verification: run.check && { passed: run.check.passed, evidence: run.check.evidence },
		stale: state.staleInputs(run.assignment.inputs),
		tokens: run.tokens,
		cost: run.cost,
	};
}

export function artifactList(state: SessionState) {
	return [...state.latest.values()].map((artifact) => ({
		ref: artifactRef(artifact),
		kind: artifact.kind,
		job: artifact.job,
		title: artifact.title,
		owner: artifact.owner,
		stale: state.staleInputs(artifact.inputs),
	}));
}

export function inspect(state: SessionState, actor: string, key?: string, trace = false) {
	if (!key) {
		if (actor !== LEAD) return state.children(actor).map((run) => summarizeRun(state, run));
		return {
			active: state.activeJobId,
			jobs: [...state.jobs.values()],
			agents: [...state.runs.values()].map((run) => summarizeRun(state, run)),
			artifacts: artifactList(state),
		};
	}
	if (state.artifacts.has(key)) {
		const artifact = state.artifactFor(actor, key);
		return { artifact, stale: state.staleInputs(artifact.inputs), content: state.readArtifact(key) };
	}
	if (actor === LEAD && state.jobs.has(key)) return state.job(key);
	const run = state.child(actor, key, "descendant");
	if (trace && run.trace) return readFileSync(run.trace, "utf8");
	return { ...run, stale: state.staleInputs(run.assignment.inputs) };
}

/** Only unfinished work and pointers to current decisions need to survive context compaction. */
export function continuation(state: SessionState) {
	const job = state.activeJobId ? state.job() : undefined;
	const live = [...state.runs.values()].filter(
		(run) =>
			!run.result ||
			run.pending ||
			(!run.delivered && run.parent === LEAD) ||
			(run.job === state.activeJobId && run.candidate && !run.integrated && !run.rejection && run.parent === LEAD),
	);
	const plans = [...state.latest.values()].filter(
		(artifact) => artifact.job === state.activeJobId && artifact.kind === "plan",
	);
	return JSON.stringify({
		active: job && {
			id: job.id,
			objective: brief(job.objective),
			branch: job.branch,
			cwd: job.cwd,
			requirements: job.requirements,
			commit: job.commit,
			check: job.check?.evidence,
		},
		jobCount: state.jobs.size,
		activeCount: live.length,
		agents: live.slice(-16).map((run) => [run.id, run.assignment.profile, run.result?.status ?? "running"]),
		questions: live
			.filter((run) => run.parent === LEAD && openQuestion(run))
			.map((run) => [run.id, brief(openQuestion(run)?.question ?? "", 200)]),
		planCount: plans.length,
		plans: plans.slice(-8).map(artifactRef),
	});
}
