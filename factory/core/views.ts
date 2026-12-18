// Compact model-facing views. Nothing in this file changes recorded evidence.
import { readFileSync } from "node:fs";
import { artifactRef, currentInputs, LEAD, openQuestion, patchDisposition, type Run, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export type RunSummary = ReturnType<typeof summarizeRun>;

export function brief(text: string, limit = 600) {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function needsAttention(result: RunSummary) {
	return (
		result.status !== "completed" ||
		result.verification?.passed === false ||
		result.verification?.stale ||
		result.rejection ||
		result.pending ||
		result.stale.length ||
		result.findings?.length
	);
}

// This view is delivered once. Never slice away questions, patch IDs or a failed run.
export function digest(results: RunSummary[]) {
	return JSON.stringify(resultView(results));
}

export function resultView(results: RunSummary[]) {
	if (JSON.stringify(results).length <= 12000) return results;
	const counts: Record<string, number> = {};
	for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
	const attention = results.filter(needsAttention);
	return {
		counts,
		needsAttention: attention.length,
		questions: attention.filter((r) => r.question).map(({ id, question }) => ({ id, question })),
		attention: attention
			.filter((r) => !r.question)
			.map((r) => ({
				id: r.id,
				status: r.status,
				summary: brief(r.summary, 180),
				finding: r.findings?.[0],
				rejection: r.rejection,
				verification: r.verification,
				stale: r.stale.length ? r.stale : undefined,
			})),
		patches: results
			.filter((r) => r.changedCount)
			.map((r) => ({
				id: r.id,
				patchRef: r.patchRef,
				disposition: patchDisposition(r),
				paths: r.changed?.slice(0, 3).map((path) => brief(path, 100)),
				files: r.changedCount,
				check: r.verification?.stale ? "stale" : (r.verification?.passed ?? "unchecked"),
			})),
		other: results.filter((r) => !r.changedCount && !needsAttention(r)).map((r) => r.id),
		more: "Inspect individual IDs for full reports, artifacts and paths.",
	};
}

export function loadView(state: SessionState, actor: string, limit?: number) {
	const runs = actor === LEAD ? [...state.runs.values()] : state.children(actor);
	const statuses = runs.map(runStatus);
	const count = (status: ReturnType<typeof runStatus>) => statuses.filter((item) => item === status).length;
	return {
		running: count("running"),
		queued: count("queued"),
		waiting: count("waiting"),
		limit: limit ?? null,
		tokens: runs.reduce((total, r) => total + r.tokens, 0),
		cost: runs.reduce((total, r) => total + r.cost, 0),
	};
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
		status: runStatus(run),
		elapsedMs: Math.max(0, (run.ended ?? Date.now()) - run.started),
		question,
		summary: brief(run.result?.summary ?? ""),
		artifacts: run.result?.artifacts,
		decisions: run.result?.decisions.slice(0, 5).map((item) => brief(item, 240)),
		findings: run.result?.findings.slice(0, 3).map((item) => brief(item, 240)),
		patchRef: state.patchRef(run),
		changed: run.candidate?.paths.slice(0, 12),
		changedCount: run.candidate?.paths.length,
		integrated: run.integrated,
		pending: run.pending,
		rejection: run.rejection && brief(run.rejection, 240),
		reassigns: run.assignment.reassigns,
		verification: run.check && {
			passed: run.check.passed,
			evidence: run.check.evidence,
			...(run.candidate && run.check.tree !== run.candidate.tree ? { stale: true } : {}),
		},
		stale: state.staleInputs(currentInputs(run)),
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

export function inspect(
	state: SessionState,
	actor: string,
	key?: string,
	trace = false,
	filter?: "active" | "stale" | "patches" | "attention",
) {
	if (!key) {
		const runs = actor === LEAD ? [...state.runs.values()] : state.children(actor);
		const agents = runs.map((run) => summarizeRun(state, run));
		if (filter === "stale") return agents.filter((agent) => agent.stale.length);
		if (filter === "patches")
			return agents
				.filter((agent) => agent.parent === actor && agent.changedCount && !agent.integrated && !agent.rejection)
				.map(({ id, job, patchRef, changed, changedCount, pending, verification, stale }) => ({
					id,
					job,
					patchRef,
					changed,
					changedCount,
					pending,
					verification,
					stale,
				}));
		if (filter === "attention") return agents.filter(needsAttention);
		if (filter === "active") return agents.filter((agent) => !state.run(agent.id).result);
		if (actor !== LEAD) return agents;
		return {
			active: state.activeJobId,
			jobs: [...state.jobs.values()],
			agents,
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
	return { ...run, currentInputs: currentInputs(run), stale: state.staleInputs(currentInputs(run)) };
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
		agents: live.slice(-16).map((run) => [run.id, run.assignment.profile, runStatus(run)]),
		questions: live
			.filter((run) => run.parent === LEAD && openQuestion(run))
			.map((run) => [run.id, brief(openQuestion(run)?.question ?? "", 200)]),
		planCount: plans.length,
		plans: plans.slice(-8).map(artifactRef),
	});
}
