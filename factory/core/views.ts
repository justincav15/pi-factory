// Compact model-facing views. Nothing in this file changes recorded evidence.
import { readFileSync } from "node:fs";
import { artifactRef, currentInputs, LEAD, openQuestion, patchDisposition, type Run, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";
import { blockers, decisionRefs, workVersion } from "./work.ts";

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
		work: run.work,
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
	filter?: "active" | "stale" | "patches" | "attention" | "work" | "impact" | "all",
	paths?: string[],
) {
	if (actor === LEAD) {
		if (filter === "impact") return impact(state, paths ?? [], key);
		if (key) {
			if (state.work.has(key)) return { ...state.item(key), ...workView(state, key)[0] };
			if (state.decisions.has(key)) return state.decisions.get(key);
			if (state.operations.has(key)) return state.operations.get(key);
		}
		if (filter === "work")
			return {
				work: workView(state),
				decisions: pendingDecisions(state),
				operations: [...state.operations.values()].filter((o) => !o.ended),
			};
	}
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
		if (filter === "all")
			return {
				active: state.activeJobId,
				jobs: [...state.jobs.values()],
				work: workView(state),
				decisions: pendingDecisions(state),
				agents,
				artifacts: artifactList(state),
			};
		// The default stays proportional to unfinished work, however long the session has run.
		const open = [...state.jobs.values()].filter((job) => !job.commit);
		const current = agents.filter((agent) => outstanding(state.run(agent.id)));
		const artifacts = artifactList(state).filter((a) => !a.job || open.some((job) => job.id === a.job));
		return {
			active: state.activeJobId,
			jobs: open.map(({ id, objective, branch, check }) => ({
				id,
				objective: brief(objective, 140),
				branch,
				check: check && { passed: check.passed, evidence: check.evidence },
			})),
			work: workView(state),
			decisions: pendingDecisions(state),
			agents: current,
			artifacts: artifacts.slice(-20),
			omitted: {
				finishedJobs: state.jobs.size - open.length,
				settledAgents: agents.length - current.length,
				artifacts: state.latest.size - Math.min(artifacts.length, 20),
				more: 'Use filter "all" for the complete inventory, or inspect an ID.',
			},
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

/** Live, uncollected, mid-integration or awaiting the lead's decision on its patch. */
function outstanding(run: Run) {
	return (
		!run.result ||
		!!run.pending ||
		(run.parent === LEAD && (!run.delivered || (!!run.candidate && !run.integrated && !run.rejection)))
	);
}

/** Only unfinished work and pointers to current decisions need to survive context compaction. */
export function continuation(state: SessionState) {
	const job = state.activeJobId ? state.job() : undefined;
	const live = [...state.runs.values()].filter(outstanding);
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
		workCount: state.work.size,
		work: workView(state).slice(0, 20),
		decisionCount: pendingDecisions(state).length,
		decisions: pendingDecisions(state)
			.slice(0, 16)
			.map((d) => [d.id, brief(d.question, 180)]),
		operations: [...state.operations.values()].slice(-8).map((o) => [o.id, o.job, o.action, o.status]),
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

export function pendingDecisions(state: SessionState) {
	return [...state.decisions.values()].filter((d) => !d.answer && !d.dismissed);
}

export function workView(state: SessionState, id?: string) {
	const owners = Map.groupBy(state.children(LEAD), (run) => run.work);
	const stale = new Map<string, boolean>();
	return [...state.work.values()]
		.filter((w) => (id ? w.id === id : w.status === "open" || w.status === "deferred"))
		.map((w) => {
			const runs = owners.get(w.id) ?? [];
			const check = w.job ? state.job(w.job).check : undefined;
			if (w.job && check && !stale.has(w.job)) stale.set(w.job, check.workVersion !== workVersion(state, w.job));
			const live = runs.filter((r) => !r.result);
			const blocked = blockers(state, w);
			let phase: string = w.status;
			if (w.status === "open") {
				if (blocked.length) phase = "blocked";
				else if (live.some((r) => runStatus(r) === "running")) phase = "running";
				else if (live.length) phase = runStatus(live[0]);
				else if (runs.some((r) => r.candidate && !r.rejection && !r.integrated)) phase = "review";
				else phase = "ready";
			}
			return {
				id: w.id,
				job: w.job,
				objective: brief(w.objective, 140),
				request: w.request,
				decisions: decisionRefs(state, w.id),
				priority: w.priority,
				after: w.after,
				blocked,
				phase,
				owners: live.map((r) => r.id),
				latest: runs.at(-1)?.id,
				check: check?.evidence,
				requirementsChanged: w.job ? stale.get(w.job) : undefined,
			};
		});
}

function impact(state: SessionState, paths: string[], key?: string) {
	const matches = (scopes: string[]) =>
		paths.some((p) => scopes.some((s) => s === p || s.startsWith(`${p}/`) || p.startsWith(`${s}/`)));
	const runs = [...state.runs.values()].filter((r) => !r.result || (r.candidate && !r.rejection && !r.integrated));
	const ref = key && state.work.has(key) ? state.item(key).request : key;
	const uses = (inputs: string[]) => {
		if (!ref) return false;
		const remaining = new Set(inputs);
		for (const input of remaining) {
			if (input.split("@")[0] === ref.split("@")[0]) return true;
			for (const other of state.artifact(input).inputs) remaining.add(other);
		}
		return false;
	};
	return {
		runs: runs
			.filter(
				(r) =>
					(r.work === key && !!key) ||
					uses(currentInputs(r)) ||
					(!paths.length && !key) ||
					(paths.length &&
						r.assignment.workspace === "edit" &&
						(!r.assignment.scope || matches(r.assignment.scope) || matches(r.candidate?.paths ?? []))),
			)
			.map((r) => ({
				id: r.id,
				work: r.work,
				job: r.job,
				parent: r.parent,
				scope: r.assignment.scope,
				changed: r.candidate?.paths,
				inputs: currentInputs(r),
				status: runStatus(r),
			})),
		artifacts: [...state.latest.values()].filter((a) => uses(a.inputs)).map(artifactRef),
		dependents: [...state.work.values()].filter((w) => key && w.after.includes(key)).map((w) => w.id),
	};
}
