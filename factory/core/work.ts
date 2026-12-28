// Durable outcomes and user decisions. Agents choose owners, dependencies and the shape of each handoff.
import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import { workingTree } from "../workspace/git.ts";
import {
	type ArtifactRef,
	currentInputs,
	type Decision,
	type DecisionRequest,
	LEAD,
	newId,
	openQuestion,
	type Run,
	type WorkItem,
} from "./contracts.ts";
import type { Factory } from "./factory.ts";
import type { SessionState } from "./state.ts";

const text = Type.String({ pattern: "\\S" });
export const grouping = {
	workstream: Type.Optional(
		Type.String({ pattern: "\\S", maxLength: 90, description: "Short shared outcome name across tasks and jobs." }),
	),
	schedulingNote: Type.Optional(
		Type.String({ pattern: "\\S", maxLength: 320, description: "Why now, in parallel, or after a dependency." }),
	),
};
export const workSchema = Type.Object(
	{
		action: Type.Enum(["create", "update", "defer", "resume", "cancel", "complete"] as const, { type: "string" }),
		...grouping,
		id: Type.Optional(text),
		request: Type.Optional(
			Type.String({ pattern: "\\S", description: "Original request on create, additional requirements on update." }),
		),
		jobId: Type.Optional(text),
		priority: Type.Optional(Type.Enum(["low", "normal", "urgent"] as const, { type: "string" })),
		after: Type.Optional(Type.Array(text, { description: "Replace dependencies with these work IDs." })),
		evidence: Type.Optional(Type.String({ pattern: "\\S", description: "Artifact reference, for unbound work." })),
	},
	{ additionalProperties: false },
);
export type WorkRequest = Static<typeof workSchema>;

interface Revision {
	workstream?: string;
	schedulingNote?: string;
	request?: string;
	jobId?: string;
	priority?: WorkItem["priority"];
	after?: string[];
}

// Queries read only recorded state, so views and scheduling share them without a live Factory.

/** Unfinished prerequisites, a non-open status and unanswered decisions. A cancelled prerequisite never clears. */
export function blockers(state: SessionState, item: WorkItem) {
	const reasons = item.after.flatMap((id) => {
		const status = state.item(id).status;
		return status === "done" ? [] : [status === "cancelled" ? `${id}:cancelled` : id];
	});
	if (item.status !== "open") reasons.push(item.status);
	for (const decision of state.decisions.values())
		if (!decision.dismissed && !decision.answer && decision.work.includes(item.id)) reasons.push(decision.id);
	return reasons;
}

export function decisionRefs(state: SessionState, work: string) {
	return [...state.decisions.values()].flatMap((d) => (d.work.includes(work) && d.evidence ? [d.evidence] : []));
}

/** Test the effective grants, including dependencies of a shared plan. Only direct owners receive operator decisions. */
export function obsoleteEdit(state: SessionState, run: Run) {
	if (!run.work) return;
	const item = state.item(run.work);
	if (item.status === "cancelled") return "Task cancelled";
	const inputs = currentInputs(run);
	const stale = state.staleInputs(inputs);
	if (stale.length) return `Inputs since revised: ${stale.join(", ")}`;
	if (run.parent === LEAD) {
		const missing = [item.request, ...decisionRefs(state, run.work)].filter((ref) => !inputs.includes(ref));
		if (missing.length) return `Missing current request or answer: ${missing.join(", ")}`;
	}
}

export function jobWork(state: SessionState, job: string) {
	return [...state.work.values()].filter((item) => item.job === job);
}

// Verification depends on the exact request revisions and decisions, even when a correction changed no files.
export function workVersion(state: SessionState, job: string) {
	const items = jobWork(state, job);
	const choices = [...state.decisions.values()].filter(
		(d) => d.work.some((id) => state.item(id).job === job) || d.questions.some((q) => state.run(q.run).job === job),
	);
	if (!items.length && !choices.length) return undefined;
	return createHash("sha256")
		.update(
			JSON.stringify([
				items.map((w) => [w.id, w.request, w.status === "cancelled"]),
				choices.map((d) => [d.id, d.answer, d.dismissed]),
			]),
		)
		.digest("hex");
}

/** Deferred work stays open for a later job. Everything else must be reconciled before its job commits. */
export function assertReadyToFinish(state: SessionState, job: string) {
	for (const d of state.decisions.values()) {
		if (!d.answer && d.questions.some((q) => state.run(q.run).job === job && !state.run(q.run).result))
			throw new Error(`Resolve decision ${d.id}`);
	}
	for (const item of jobWork(state, job)) {
		if (item.status !== "open") continue;
		if (blockers(state, item).length) throw new Error(`Resolve work blockers for ${item.id}`);
		const owners = state.children(LEAD).filter((r) => r.work === item.id);
		if (
			!owners.some(
				(r) =>
					r.integrated &&
					[item.request, ...decisionRefs(state, item.id)].every((ref) => currentInputs(r).includes(ref)) &&
					!state.staleInputs(currentInputs(r)).length,
			)
		) {
			throw new Error(`Reconcile ${item.id} with its latest request or explicitly complete it after verification.`);
		}
	}
}

/** Owns every change to work items and decisions. Scheduling follows the recorded changes on its own. */
export class WorkCoordinator {
	private readonly factory: Factory;

	constructor(factory: Factory) {
		this.factory = factory;
	}

	private get state() {
		return this.factory.state;
	}

	/** The work tool's single schema. Each action maps to one method. */
	async apply(params: WorkRequest) {
		const { action, id, evidence, ...revision } = params;
		if (action === "create") return this.create(revision);
		const target = id ?? "";
		if (action === "update") return this.amend(target, revision);
		if (Object.values(revision).some((v) => v !== undefined)) throw new Error("Use update to revise work.");
		if (action !== "complete" && evidence) throw new Error("Only complete takes evidence.");
		switch (action) {
			case "defer":
				return this.transition(target, "deferred");
			case "resume":
				return this.transition(target, "open");
			case "cancel":
				return this.cancel(target);
			case "complete":
				return this.complete(target, evidence);
		}
	}

	/** Record a requested outcome. requestRef reuses a job's requirements instead of publishing a copy. */
	create({
		request = "",
		workstream,
		schedulingNote,
		requestRef,
		jobId,
		priority = "normal",
		after = [],
	}: Revision & { requestRef?: ArtifactRef }) {
		const { state } = this;
		const existing = requestRef && state.artifactFor(LEAD, requestRef) && requestRef;
		if (!existing && !request.trim()) throw new Error("Supply the original request.");
		if (jobId) this.factory.assertJobOpen(jobId);
		const id = newId("work");
		const dependencies = this.dependencies(id, after);
		const objective = existing ? state.artifact(existing).summary : request;
		const ref =
			existing ??
			state.publish({
				owner: LEAD,
				kind: "request",
				title: objective.slice(0, 100),
				summary: request,
				content: request,
			});
		const now = Date.now();
		const item: WorkItem = {
			id,
			objective,
			request: ref,
			workstream: workstream?.trim(),
			schedulingNote: schedulingNote?.trim(),
			job: jobId,
			priority,
			after: dependencies,
			created: now,
			updated: now,
			status: "open",
		};
		state.saveWork(item);
		return item;
	}

	/** Amend requirements, bind a branch, reprioritize or replace dependencies. Live owners receive the amendment. */
	async amend(id: string, { request, jobId, priority, after, workstream, schedulingNote }: Revision) {
		const { state } = this;
		const prior = this.open(id);
		const owners = this.owners(id);
		let job = prior.job;
		if (jobId && jobId !== prior.job) {
			// Deferred work can move to a later job. Anything else keeps the branch its evidence describes.
			if (prior.job && prior.status !== "deferred") throw new Error("Work already belongs to another job.");
			if (owners.length) throw new Error("Collect the live planning assignment before binding a branch.");
			job = jobId;
		}
		if (job) this.factory.assertJobOpen(job);
		let ref = prior.request;
		if (request) {
			const previous = state.artifact(prior.request);
			ref = state.publish({
				owner: LEAD,
				job: previous.job,
				kind: previous.kind,
				title: previous.title,
				summary: request,
				previous: prior.request,
				content: `${state.readArtifact(prior.request)}\n\nAmendment\n${request}`,
			});
		}
		const item = this.save(prior, {
			request: ref,
			job,
			workstream: workstream?.trim() ?? prior.workstream,
			schedulingNote: schedulingNote?.trim() ?? prior.schedulingNote,
			priority: priority ?? prior.priority,
			after: after ? this.dependencies(id, after, prior.after) : prior.after,
		});
		if (!request) return item;
		// A result that won the race keeps its old pins and will be flagged as stale.
		const deliveries = await Promise.allSettled(
			owners.map((r) => this.factory.steer(LEAD, r.id, `Requirements amended: ${request}`, [ref])),
		);
		const missed = owners.filter((_, i) => deliveries[i].status === "rejected").map((r) => r.id);
		return missed.length ? { ...item, missed } : item;
	}

	/** Stop the work's runs and dismiss decisions that only it was waiting on. Dependents are reported, not changed. */
	async cancel(id: string) {
		const { state } = this;
		const prior = this.open(id);
		if (prior.job) this.factory.assertJobOpen(prior.job);
		const item = this.save(prior, { status: "cancelled" });
		for (const decision of state.decisions.values()) {
			if (
				!decision.dismissed &&
				!decision.answer &&
				decision.work.includes(id) &&
				decision.work.every((key) => state.item(key).status === "cancelled")
			)
				state.saveDecision({ ...decision, dismissed: true, resolvedAt: Date.now() });
		}
		await Promise.all(this.owners(id).map((r) => this.factory.cancel(LEAD, r.id)));
		const dependents = [...state.work.values()]
			.filter((w) => (w.status === "open" || w.status === "deferred") && w.after.includes(id))
			.map((w) => w.id);
		return dependents.length ? { ...item, dependents } : item;
	}

	/**
	 * Close one item before its job finishes. Bound work needs a current verification of the combined tree and no
	 * unresolved patch for it. Unbound work cites an artifact as evidence.
	 */
	async complete(id: string, evidence?: ArtifactRef) {
		const { factory, state } = this;
		const prior = this.open(id);
		if (this.owners(id).length || blockers(state, prior).length)
			throw new Error("Resolve outstanding assignments and decisions first.");
		if (!prior.job) {
			if (!evidence) throw new Error("Cite an artifact reference as evidence to complete unbound work.");
			state.artifactFor(LEAD, evidence);
			return this.save(prior, { status: "done", evidence });
		}
		if (evidence) throw new Error("Bound work completes with its job's verification evidence.");
		const job = state.job(prior.job);
		factory.assertJobOpen(job.id);
		const unresolved = (r: Run) =>
			r.job === job.id && (r.pending || (r.work === id && r.candidate && !r.rejection && !r.integrated));
		const verified = () =>
			factory.currentCheck(job.id) && !state.children(LEAD).some(unresolved) && state.job(job.id) === job;
		if (!verified() || job.check?.tree !== (await workingTree(job.cwd)))
			throw new Error("Resolve outstanding patches and verify the combined job first.");
		// Recheck after Git yields. Another change may have landed while the tree was read.
		if (!verified() || state.item(id) !== prior) throw new Error("Work changed during completion. Try again.");
		factory.assertJobOpen(job.id);
		return this.save(prior, { status: "done", evidence: job.check?.evidence });
	}

	/** Group a consequential question for the user. Linked runs and work wait until it is answered. */
	raise(request: DecisionRequest, work: string[] = [], ids: string[] = []) {
		const { state } = this;
		if (request.supportingEvidence) {
			const refs = [...new Set(request.supportingEvidence)];
			for (const ref of refs) {
				state.artifactFor(LEAD, ref);
				state.readArtifact(ref);
			}
			request = { ...request, supportingEvidence: refs };
		}
		if (request.choices) {
			const labels = request.choices.map((choice) => choice.label.trim());
			if (
				labels.length < 2 ||
				request.choices.some((c) => !c.label.trim() || !c.pros.trim() || !c.cons.trim()) ||
				new Set(labels).size !== labels.length ||
				!request.context?.trim() ||
				!request.rationale?.trim() ||
				!request.recommendation ||
				!labels.includes(request.recommendation)
			)
				throw new Error(
					"Give context, distinct choices with pros and cons, the exact recommended label and your rationale.",
				);
			request = {
				...request,
				choices: request.choices.map((c, i) => ({ ...c, label: labels[i] })),
				options: labels,
			};
		}
		const questions = [...new Set(ids)].map((run) => {
			const q = openQuestion(state.child(LEAD, run));
			if (!q?.id) throw new Error(`No open question from ${run}`);
			if ([...state.decisions.values()].some((d) => !d.answer && d.questions.some((entry) => entry.id === q.id)))
				throw new Error("Question already forwarded.");
			return { run, id: q.id };
		});
		const affected = [...new Set([...work, ...ids.flatMap((id) => state.run(id).work ?? [])])];
		for (const id of affected) {
			const w = state.item(id);
			if (w.status === "cancelled" || w.status === "done") throw new Error("Work is closed.");
			if (w.job) this.factory.assertJobOpen(w.job, { allowFinished: true });
		}
		const decision: Decision = { ...request, id: newId("decision"), created: Date.now(), work: affected, questions };
		state.saveDecision(decision);
		return decision;
	}

	/** Record the user's answer as evidence, resume the waiting children and steer the other live owners. */
	async answer(id: string, answer: string) {
		const { factory, state } = this;
		const decision = state.decision(id);
		if (decision.dismissed || decision.answer || !answer.trim())
			throw new Error("Choose an open decision and supply an answer.");
		const evidence = state.publish({
			owner: LEAD,
			kind: "decision",
			title: decision.question.slice(0, 120),
			summary: answer,
			content: JSON.stringify({ id, question: decision.question, answer }),
		});
		state.saveDecision({ ...decision, answer, evidence, resolvedAt: Date.now() });
		const recipients = decision.questions.filter((q) => openQuestion(state.run(q.run))?.id === q.id);
		const resumed: string[] = [];
		for (const q of recipients) {
			try {
				factory.answer(LEAD, q.run, q.id, answer, [evidence]);
				resumed.push(q.run);
			} catch {
				// Reported as missed below.
			}
		}
		const owners = state
			.children(LEAD)
			.filter(
				(r) => !r.result && r.work && decision.work.includes(r.work) && !recipients.some((q) => q.run === r.id),
			);
		const steered = await Promise.allSettled(
			owners.map((r) => factory.steer(LEAD, r.id, `User decision on "${decision.question}": ${answer}`, [evidence])),
		);
		return {
			id,
			answer,
			work: decision.work,
			resumed,
			evidence,
			missed: [
				...decision.questions.filter((q) => !resumed.includes(q.run)).map((q) => q.run),
				...owners.filter((_, i) => steered[i].status === "rejected").map((r) => r.id),
			],
		};
	}

	/** A commit closes its open work. Deferred work is released for a later job. */
	finished(job: string, evidence: ArtifactRef) {
		for (const item of jobWork(this.state, job)) {
			if (item.status === "open") this.save(item, { status: "done", evidence });
			else if (item.status === "deferred") this.save(item, { job: undefined });
		}
	}

	/** Deferred work keeps its runs but admits no new ones until resumed. */
	private transition(id: string, status: "open" | "deferred") {
		const prior = this.open(id);
		if (prior.job) this.factory.assertJobOpen(prior.job);
		return this.save(prior, { status });
	}

	private open(id: string) {
		const item = this.state.item(id);
		if (item.status === "cancelled" || item.status === "done") throw new Error("Create a follow-up for closed work.");
		return item;
	}

	private owners(id: string) {
		return this.state.children(LEAD).filter((r) => r.work === id && !r.result);
	}

	private save(prior: WorkItem, changes: Partial<WorkItem>) {
		const item: WorkItem = { ...prior, ...changes, updated: Date.now() };
		this.state.saveWork(item);
		return item;
	}

	/** Reject cycles and new links to cancelled work. Existing links remain visible as blockers. */
	private dependencies(id: string, after: string[], previous: string[] = []) {
		const { state } = this;
		const unique = [...new Set(after)];
		for (const key of unique)
			if (!previous.includes(key) && state.item(key).status === "cancelled")
				throw new Error(`Work ${key} was cancelled. Depend on its replacement.`);
		const seen = new Set<string>();
		const remaining = [...unique];
		for (const key of remaining) {
			if (key === id) throw new Error("Circular work dependency.");
			if (seen.has(key)) continue;
			seen.add(key);
			remaining.push(...state.item(key).after);
		}
		return unique;
	}
}
