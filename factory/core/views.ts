// Compact model-facing views. Nothing in this file changes recorded evidence.
import { readFileSync } from "node:fs";
import { artifactRef, currentInputs, LEAD, openQuestion, patchDisposition, type Run, runStatus } from "./contracts.ts";
import { impact } from "./impact.ts";
import { isReview } from "./measurements.ts";
import type { SessionState } from "./state.ts";
import { blockers, decisionRefs, workVersion } from "./work.ts";
import { workflowFor, workflowWorkers } from "./workflows/runs.ts";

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
		result.checkChanges?.some((c) => c.removed > 0) ||
		result.findings?.length
	);
}

// This view is delivered once. Never slice away questions, patch IDs or a failed run.
export function digest(results: RunSummary[]) {
	return JSON.stringify(resultView(results));
}

/** What a lead can act on. Model, time and cost are for the operator, and an empty list says nothing. */
function actionable(result: RunSummary) {
	const {
		parent: _,
		model: _model,
		elapsedMs: _time,
		tokens: _tokens,
		cost: _cost,
		workflow: _flow,
		...rest
	} = result;
	return Object.fromEntries(
		Object.entries(rest).filter(([, value]) => value !== undefined && !(Array.isArray(value) && !value.length)),
	);
}

export function resultView(results: RunSummary[]) {
	const full = results.map(actionable);
	if (JSON.stringify(full).length <= 12000) return full;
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
				checkChanges: r.checkChanges?.slice(0, 3),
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
				checksChanged: r.checkChanges?.length,
				check: r.verification?.stale ? "stale" : (r.verification?.passed ?? "unchecked"),
			})),
		other: results.filter((r) => !r.changedCount && !needsAttention(r)).map((r) => r.id),
		more: "Inspect individual IDs for full reports, artifacts and paths.",
	};
}

export function loadView(state: SessionState, actor: string, limit?: number) {
	const runs = actor === LEAD ? [...state.runs.values()] : state.children(actor);
	const statuses = runs.map(runStatus);
	const now = Date.now();
	const live = runs.filter((r) => !r.result);
	const count = (status: ReturnType<typeof runStatus>) => statuses.filter((item) => item === status).length;
	return {
		running: count("running"),
		queued: count("queued"),
		waiting: count("waiting"),
		limit: limit ?? null,
		longestActiveMs: live.reduce((max, r) => Math.max(max, now - r.started), 0),
		oldestQueuedMs: live.reduce((max, r) => Math.max(max, r.queuedAt === undefined ? 0 : now - r.queuedAt), 0),
		pricingIncomplete: runs.some((r) => r.tokens > 0 && r.cost === 0),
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
		reviewedInputs: isReview(run) ? currentInputs(run) : undefined,
		artifacts: run.result?.artifacts,
		decisions: run.result?.decisions.slice(0, 5).map((item) => brief(item, 240)),
		findings: run.result?.findings.slice(0, 3).map((item) => brief(item, 240)),
		patchRef: state.patchRef(run),
		changed: run.candidate?.paths.slice(0, 12),
		changedCount: run.candidate?.paths.length,
		checkChanges: run.candidate?.checkChanges,
		integrated: run.integrated,
		pending: run.pending,
		rejection: run.rejection && brief(run.rejection, 240),
		unused: run.unused,
		workflow: run.assignment.workflow && workflowView(state, run),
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

/** A workflow uses no model itself, so report what its workers cost. */
function workflowView(state: SessionState, run: Run) {
	const workers = workflowWorkers(state, run.id);
	return {
		step: run.step,
		workers: workers.length,
		active: workers.filter((worker) => !worker.result).length,
		tokens: workers.reduce((total, worker) => total + worker.tokens, 0),
		cost: workers.reduce((total, worker) => total + worker.cost, 0),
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
				.map(({ id, job, patchRef, changed, changedCount, checkChanges, pending, verification, stale }) => ({
					id,
					job,
					patchRef,
					changed,
					changedCount,
					checkChanges,
					pending,
					verification,
					stale,
				}));
		// A workflow already dealt with its workers' results. It reports what still matters.
		if (filter === "attention")
			return agents.filter((agent) => needsAttention(agent) && !workflowFor(state, state.run(agent.id)));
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
		const open = [...state.jobs.values()].filter(({ commit, delivery }) => {
			if (!commit) return true;
			if (!delivery || delivery.stage === "merged") return false;
			return delivery.mode !== "pr" || delivery.stage !== "open";
		});
		const current = agents.filter((agent) => outstanding(state.run(agent.id)));
		const artifacts = artifactList(state).filter((a) => !a.job || open.some((job) => job.id === a.job));
		return {
			active: state.activeJobId,
			jobs: open.map(({ id, objective, branch, check, delivery, commit }) => ({
				commit,
				delivery: delivery && { stage: delivery.stage, number: delivery.number, note: delivery.note },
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

/** Put unresolved work ahead of routine inventory when resuming a long conversation. */
export function continuation(state: SessionState) {
	const job = state.activeJobId ? state.job() : undefined;
	const work = workView(state);
	const decisions = pendingDecisions(state);
	const awaiting = new Set(decisions.flatMap((d) => d.work));
	const important = new Set(work.filter((w) => w.priority === "urgent").map((w) => w.id));
	const latest = new Set(work.map((w) => w.latest));
	const plans = [...state.latest.values()].filter(
		(artifact) => artifact.job === state.activeJobId && artifact.kind === "plan",
	);
	const operations = [...state.operations.values()].reverse().sort((a, b) => Number(!!a.ended) - Number(!!b.ended));
	const issues = new Map<string, string>();
	const ranks = new Map<string, number>();
	const agents = [];
	let activeCount = 0;
	for (const run of state.runs.values()) {
		const failed = run.result && (run.result.status !== "completed" || run.check?.passed === false);
		if (outstanding(run)) activeCount++;
		else if (!(failed && latest.has(run.id))) continue;
		const question = openQuestion(run);
		const stale = state.staleInputs(currentInputs(run)).length;
		const patch = run.candidate && !run.integrated && !run.rejection;
		const issue = question
			? "question"
			: run.pending
				? "integration pending"
				: stale
					? "inputs changed"
					: failed
						? run.check?.passed === false
							? "check failed"
							: run.result?.status
						: patch
							? "patch ready"
							: undefined;
		const rank =
			question || run.pending ? 0 : stale || failed ? 1 : run.work && important.has(run.work) ? 2 : patch ? 3 : 4;
		if (run.work && rank < (ranks.get(run.work) ?? Infinity)) {
			ranks.set(run.work, rank);
			if (issue) issues.set(run.work, issue);
		}
		agents.push({ run, rank, issue });
	}
	agents.sort((a, b) => a.rank - b.rank);
	const questions = agents.filter(({ run }) => run.parent === LEAD && openQuestion(run));
	function priority(w: (typeof work)[number]) {
		if (awaiting.has(w.id)) return 0;
		if (w.requirementsChanged || (w.job && state.job(w.job).check?.passed === false)) return 1;
		return Math.min(
			ranks.get(w.id) ?? 5,
			important.has(w.id) ? 2 : w.phase === "review" ? 3 : w.phase === "deferred" ? 6 : 5,
		);
	}
	work.sort((a, b) => priority(a) - priority(b));
	return JSON.stringify({
		active: job && {
			id: job.id,
			objective: brief(job.objective),
			branch: job.branch,
			cwd: job.cwd,
			requirements: job.requirements,
			commit: job.commit,
			delivery: job.delivery?.stage,
			check: job.check?.evidence,
		},
		workCount: state.work.size,
		unfinished: work.length,
		work: work.slice(0, 20).map((w) => ({
			id: w.id,
			workstream: w.workstream,
			objective: brief(w.objective, 100),
			phase: w.phase,
			priority: w.priority,
			latest: w.latest,
			issue:
				issues.get(w.id) ??
				(w.requirementsChanged
					? "check outdated"
					: w.job && state.job(w.job).check?.passed === false
						? "check failed"
						: undefined),
			blockedBy: w.blocked.length ? w.blocked.slice(0, 3) : undefined,
		})),
		decisionCount: decisions.length,
		decisions: decisions.slice(0, 16).map((d) => [d.id, brief(d.question, 140)]),
		operationCount: operations.length,
		operations: operations.slice(0, 8).map((o) => [o.id, o.job, o.action, o.status]),
		jobCount: state.jobs.size,
		activeCount,
		agentCount: agents.length,
		agents: agents
			.slice(0, 16)
			.map(({ run, issue }) => [run.id, run.assignment.profile, runStatus(run), ...(issue ? [issue] : [])]),
		questionCount: questions.length,
		questions: questions.slice(0, 16).map(({ run }) => [run.id, brief(openQuestion(run)?.question ?? "", 160)]),
		planCount: plans.length,
		plans: plans.slice(-8).map(artifactRef),
		more: 'Inspect an ID for details. Use inspect filters "work" for all open tasks and decisions, "attention" for exceptions and questions, "patches" for pending edits, "all" for inventory. Page with offset.',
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
				workstream: w.workstream,
				schedulingNote: w.schedulingNote,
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
