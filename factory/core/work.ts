// Durable outcomes and user decisions. Agents choose owners, dependencies and the shape of each handoff.
import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import { workingTree } from "../workspace/git.ts";
import {
	currentInputs,
	type Decision,
	LEAD,
	newId,
	openQuestion,
	type QuestionRequest,
	type WorkItem,
} from "./contracts.ts";
import type { Factory } from "./factory.ts";
import type { SessionState } from "./state.ts";

const text = Type.String({ pattern: "\\S" });
export const workSchema = Type.Object(
	{
		action: Type.Enum(["create", "update", "defer", "resume", "cancel", "complete"] as const, { type: "string" }),
		id: Type.Optional(text),
		request: Type.Optional(
			Type.String({ pattern: "\\S", description: "Original request on create, additional requirements on update." }),
		),
		jobId: Type.Optional(text),
		priority: Type.Optional(Type.Enum(["low", "normal", "urgent"] as const, { type: "string" })),
		after: Type.Optional(Type.Array(text, { description: "Replace dependencies with these work IDs." })),
		evidence: Type.Optional(text),
	},
	{ additionalProperties: false },
);
type WorkRequest = Static<typeof workSchema>;

export function blockers(state: SessionState, item: WorkItem) {
	const reasons = item.after.filter((id) => state.item(id).status !== "done");
	if (item.status !== "open") reasons.push(item.status);
	for (const decision of state.decisions.values())
		if (!decision.dismissed && !decision.answer && decision.work.includes(item.id)) reasons.push(decision.id);
	return reasons;
}

export function decisionRefs(state: SessionState, work: string) {
	return [...state.decisions.values()].flatMap((d) => (d.work.includes(work) && d.evidence ? [d.evidence] : []));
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

function validateDependencies(state: SessionState, id: string, after: string[]) {
	const seen = new Set<string>();
	const remaining = [...after];
	for (const key of remaining) {
		if (key === id) throw new Error("Circular work dependency.");
		if (seen.has(key)) continue;
		seen.add(key);
		remaining.push(...state.item(key).after);
	}
}

export async function manageWork(factory: Factory, params: WorkRequest) {
	const { state } = factory;
	const { action, request, jobId } = params;
	const prior = action === "create" ? undefined : state.item(params.id ?? "");
	if (!prior && !request?.trim()) throw new Error("Supply the original request.");
	if (prior && (prior.status === "cancelled" || prior.status === "done"))
		throw new Error("Create a follow-up for closed work.");
	if (action !== "create" && action !== "update" && (request || jobId || params.priority || params.after))
		throw new Error("Use update to revise work.");
	if (prior?.job && jobId && prior.job !== jobId) throw new Error("Work already belongs to another job.");
	const job = jobId ?? prior?.job;
	if (job) {
		if (state.job(job).commit) throw new Error("Reopen the finished branch first.");
		factory.operations.assertMutable(job);
	}
	const id = prior?.id ?? newId("work");
	const after = [...new Set(params.after ?? prior?.after ?? [])];
	validateDependencies(state, id, after);
	const owners = state.children(LEAD).filter((r) => r.work === id && !r.result);
	if (owners.length && job !== prior?.job)
		throw new Error("Collect the live planning assignment before binding a branch.");
	if (action === "complete" && prior) {
		if (owners.length || blockers(state, prior).length)
			throw new Error("Resolve outstanding assignments and decisions first.");
		if (job) {
			const checked = state.job(job);
			if (
				!factory.currentCheck(job) ||
				checked.check?.tree !== (await workingTree(checked.cwd)) ||
				state.item(id) !== prior ||
				state.job(job) !== checked ||
				!factory.currentCheck(job) ||
				state
					.children(LEAD)
					.some(
						(r) =>
							r.job === job &&
							(r.pending || (r.work === id && (!r.result || (r.candidate && !r.rejection && !r.integrated)))),
					)
			)
				throw new Error("Resolve outstanding patches and verify the combined job first.");
			factory.operations.assertMutable(job);
		}
		if (!job && !params.evidence?.trim()) throw new Error("Cite the outcome or evidence to complete read-only work.");
	}
	const objective = prior?.objective ?? request ?? "";
	const now = Date.now();
	const ref = request
		? state.publish({
				owner: LEAD,
				kind: "request",
				title: objective.slice(0, 100),
				summary: request,
				previous: prior?.request,
				content: prior ? `${state.readArtifact(prior.request)}\n\nAmendment\n${request}` : request,
			})
		: prior!.request;
	const transitions = {
		create: "open",
		update: prior?.status ?? "open",
		complete: "done",
		cancel: "cancelled",
		defer: "deferred",
		resume: "open",
	} as const;
	const item: WorkItem = {
		id,
		objective,
		request: ref,
		job,
		priority: params.priority ?? prior?.priority ?? "normal",
		after,
		created: prior?.created ?? now,
		updated: now,
		status: transitions[action],
		evidence: action === "complete" ? (job ? state.job(job).check?.evidence : params.evidence) : undefined,
	};
	state.save({ kind: "work", value: item });
	if (action === "cancel") {
		for (const decision of state.decisions.values()) {
			if (
				!decision.dismissed &&
				!decision.answer &&
				decision.work.includes(id) &&
				decision.work.every((key) => state.item(key).status === "cancelled")
			)
				state.save({ kind: "decision", value: { ...decision, dismissed: true } });
		}
		await Promise.all(owners.map((r) => factory.cancel(LEAD, r.id)));
	} else if (prior && request) {
		// A result that won the race keeps its old pins and will be flagged as stale.
		const deliveries = await Promise.allSettled(
			owners.map((r) => factory.message(LEAD, r.id, `Requirements amended: ${request}`, [ref], "steer")),
		);
		const missed = owners.filter((_, i) => deliveries[i].status === "rejected").map((r) => r.id);
		if (missed.length) {
			factory.slots.schedule();
			return { ...item, missed };
		}
	}
	factory.slots.schedule();
	return item;
}

export function raiseDecision(factory: Factory, request: QuestionRequest, work: string[] = [], ids: string[] = []) {
	const { state } = factory;
	const questions = [...new Set(ids)].map((run) => {
		const child = state.child(LEAD, run);
		const q = openQuestion(child);
		if (!q?.id) throw new Error(`No open question from ${run}`);
		if ([...state.decisions.values()].some((d) => !d.answer && d.questions.some((entry) => entry.id === q.id)))
			throw new Error("Question already forwarded.");
		return { run, id: q.id };
	});
	const affected = [...new Set([...work, ...ids.flatMap((id) => state.run(id).work ?? [])])];
	for (const id of affected) {
		const w = state.item(id);
		if (w.job) factory.operations.assertMutable(w.job);
		if (w.status === "cancelled" || w.status === "done") throw new Error("Work is closed.");
	}
	const decision: Decision = { ...request, id: newId("decision"), created: Date.now(), work: affected, questions };
	state.save({ kind: "decision", value: decision });
	return decision;
}

export async function answerDecision(factory: Factory, id: string, answer: string) {
	const { state } = factory;
	const decision = state.decisions.get(id);
	if (!decision || decision.dismissed || decision.answer || !answer.trim())
		throw new Error("Choose an open decision and supply an answer.");
	const evidence = state.publish({
		owner: LEAD,
		kind: "decision",
		title: decision.question.slice(0, 120),
		summary: answer,
		content: JSON.stringify({ id, question: decision.question, answer }),
	});
	state.save({ kind: "decision", value: { ...decision, answer, evidence } });
	const recipients = decision.questions.filter((q) => openQuestion(state.run(q.run))?.id === q.id);
	const owners = state
		.children(LEAD)
		.filter((r) => !r.result && r.work && decision.work.includes(r.work) && !recipients.some((q) => q.run === r.id));
	const deliveries = await Promise.allSettled([
		...recipients.map((q) => factory.message(LEAD, q.run, answer, [evidence], q.id)),
		...owners.map((r) =>
			factory.message(LEAD, r.id, `User decision on "${decision.question}": ${answer}`, [evidence], "steer"),
		),
	]);
	const resumed = recipients.filter((_, i) => deliveries[i].status === "fulfilled").map((q) => q.run);
	factory.slots.schedule();
	return {
		id,
		answer,
		work: decision.work,
		resumed,
		evidence,
		missed: [
			...decision.questions.filter((q) => !resumed.includes(q.run)).map((q) => q.run),
			...owners.filter((_, i) => deliveries[i + recipients.length].status === "rejected").map((r) => r.id),
		],
	};
}

export function assertReadyToFinish(state: SessionState, job: string) {
	for (const d of state.decisions.values()) {
		if (!d.answer && d.questions.some((q) => state.run(q.run).job === job && !state.run(q.run).result))
			throw new Error(`Resolve decision ${d.id}`);
	}
	for (const item of jobWork(state, job)) {
		if (item.status === "cancelled" || item.status === "done") continue;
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

export function finishWork(factory: Factory, job: string, evidence: string) {
	for (const item of jobWork(factory.state, job)) {
		if (item.status === "open")
			factory.state.save({ kind: "work", value: { ...item, status: "done", updated: Date.now(), evidence } });
	}
	factory.slots.schedule();
}

export async function cancelTarget(factory: Factory, actor: string, id: string) {
	if (actor === LEAD && factory.state.operations.has(id)) factory.operations.cancel(id);
	else if (actor === LEAD && factory.state.work.has(id)) await manageWork(factory, { id, action: "cancel" });
	else await factory.cancel(actor, id);
}
