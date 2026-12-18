// The model proposes and its validated proposals publish. These rules decide what a dream may never override.
import type { Document, Episode, Knowledge } from "../domain.ts";
import type { Change } from "./validation.ts";

interface Evidence {
	project: string;
	current: Document[];
	changes: Change[];
	batch: Episode[];
	now: number;
}

/** Produce at most one new revision per ID, leaving storage untouched. */
export function decide(input: Evidence): Document[] {
	const prior = new Map(input.current.map((doc) => [doc.id, doc]));
	const updates = new Map<string, Document>();
	for (const change of input.changes) {
		const next = applyProposal(change, prior.get(change.id), input);
		if (next) updates.set(next.id, next);
	}

	// Suspend procedures and pass records contradicted by the batch's final outcome.
	// A failure followed by a pass, in the same turn or a later one, is ordinary development.
	const failures = unresolvedFailures(input.batch);
	for (const doc of new Map([...prior, ...updates]).values()) {
		if (doc.approved || doc.status !== "published" || (doc.knowledge.kind !== "skill" && doc.basis !== "check"))
			continue;
		const previous = prior.get(doc.id);
		const failed = failures.filter(
			({ command }) => reliesOn(doc, command) || (previous !== undefined && reliesOn(previous, command)),
		);
		if (!failed.length) continue;
		updates.set(doc.id, {
			...doc,
			revision: (previous?.revision ?? 0) + 1,
			status: "review",
			evidence: [...new Set([...doc.evidence, ...failed.map(({ episode }) => episode.id)])],
			updated: input.now,
		});
	}
	return [...updates.values()];
}

function applyProposal(change: Change, previous: Document | undefined, input: Evidence): Document | undefined {
	// Only the user can change a manual decision.
	if (previous?.approved) return;
	const revision = (previous?.revision ?? 0) + 1;
	if (change.op !== "upsert") {
		if (!previous || previous.status === "retired") return;
		return {
			...previous,
			revision,
			status: change.op === "retire" ? "retired" : "review",
			updated: input.now,
			evidence: [...new Set([...previous.evidence, ...change.evidence])],
		};
	}

	const { knowledge, basis, context, alternative } = change;
	if (previous?.basis === "user" && basis !== "user") return;
	if (previous && knowledge.kind !== previous.knowledge.kind) return;
	// A hidden document returns only on new evidence. An unchanged published claim accumulates support.
	const inherited =
		previous?.status === "published" && previous.basis === basis && sameKnowledge(previous.knowledge, knowledge)
			? previous.evidence
			: [];
	return {
		id: change.id,
		scope: input.project,
		revision,
		summary: change.summary,
		basis,
		context,
		alternative,
		knowledge,
		approved: false,
		status: "published",
		evidence: [...new Set([...inherited, ...change.evidence])],
		check: change.check,
		updated: input.now,
	};
}

function unresolvedFailures(batch: Episode[]) {
	const last = new Map<string, Episode | undefined>();
	for (const episode of batch.toSorted((a, b) => a.timestamp - b.timestamp))
		for (const check of episode.checks) last.set(check.command, check.passed ? undefined : episode);
	return [...last].flatMap(([command, episode]) => (episode ? [{ episode, command }] : []));
}

function reliesOn(doc: Document, command: string) {
	const { knowledge } = doc;
	return (
		doc.check === command ||
		(knowledge.kind === "skill" && (knowledge.verify === command || knowledge.steps.includes(command)))
	);
}

function sameKnowledge(previous: Knowledge, next: Knowledge) {
	if (previous.kind === "topic" && next.kind === "topic")
		return previous.facts.length === next.facts.length && previous.facts.every((fact, i) => fact === next.facts[i]);
	return (
		previous.kind === "skill" &&
		next.kind === "skill" &&
		previous.verify === next.verify &&
		previous.when === next.when &&
		previous.avoid === next.avoid &&
		previous.steps.length === next.steps.length &&
		previous.steps.every((step, i) => step === next.steps[i])
	);
}
