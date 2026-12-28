// Only explicit user commands can publish personal memory or override an existing decision.

import { type Document, PERSONAL, reference, target, validId } from "./domain.ts";
import { redact } from "./redaction.ts";
import type { Repository } from "./storage/repository.ts";

type Edit = "remember" | "correct" | "approve" | "retire" | "rollback" | "share" | "forget";

/** Save a manual decision and its primary selection atomically. A forget removes the entire history. */
export function edit(
	store: Repository,
	project: string,
	command: Edit,
	ref: string,
	input: string,
	expectedRevision?: number,
): string {
	return store.write(() => {
		const { scope, id } = target(project, ref);
		const previous = store.current(scope, id);
		if (expectedRevision !== undefined && previous?.revision !== expectedRevision)
			throw new Error("Memory changed elsewhere. Reload and review the latest revision.");
		if (command === "forget") return forget(store, scope, id, previous);
		if (!validId(id)) throw new Error("Provide a short lowercase identifier with letters, digits and hyphens.");

		const next =
			command === "remember" || command === "correct"
				? writeText(command, { scope, id }, input, previous)
				: revise(store, command, input, previous);
		store.save(next);
		const ids = store.essentials(next.scope).filter((key) => key !== next.id);
		if (next.status === "published" && next.knowledge.kind === "topic") ids.unshift(next.id);
		store.prioritize(next.scope, ids);
		return `${reference(next)} · revision ${next.revision} · ${next.status}`;
	});
}

function writeText(
	command: "remember" | "correct",
	key: Pick<Document, "scope" | "id">,
	input: string,
	previous?: Document,
): Document {
	if (command === "remember" && previous) throw new Error("Use correct to change an existing memory.");
	if (command === "correct" && !previous) throw new Error("Unknown memory.");
	const value = redact(input.trim());
	if (!value || value.length > 1200) throw new Error("Enter a fact or preference up to 1200 characters.");
	const skill = previous?.knowledge.kind === "skill" ? previous.knowledge : undefined;
	return {
		...key,
		revision: (previous?.revision ?? 0) + 1,
		updated: Date.now(),
		knowledge: skill ? { ...skill, steps: [value] } : { kind: "topic", facts: [value] },
		summary: skill && previous ? previous.summary : value.slice(0, 140),
		evidence: [],
		approved: true,
		status: "published",
	};
}

function revise(
	store: Repository,
	command: "approve" | "retire" | "rollback" | "share",
	input: string,
	previous?: Document,
): Document {
	if (!previous) throw new Error("Unknown memory.");
	const { scope, id } = previous;
	const decision = { revision: previous.revision + 1, updated: Date.now(), approved: true };
	switch (command) {
		case "approve":
			if (previous.evidence.some((source) => store.forgotten(scope, source)))
				throw new Error("The supporting evidence was forgotten. Correct the document explicitly.");
			return { ...previous, ...decision, status: "published" };
		case "retire":
			return { ...previous, ...decision, status: "retired" };
		case "rollback": {
			const old = store.history(scope, id).find((doc) => doc.revision === Number(input));
			if (!old || old.evidence.some((source) => store.forgotten(scope, source)))
				throw new Error("Unknown revision or forgotten evidence.");
			return { ...old, ...decision, status: "published" };
		}
		case "share":
			if (scope === PERSONAL || previous.status !== "published")
				throw new Error("Share a published project document.");
			if (store.current(PERSONAL, id)) throw new Error("A personal document already uses that name.");
			// A personal copy starts its own history. Never copy project evidence into it.
			return { ...previous, ...decision, scope: PERSONAL, revision: 1, check: undefined, evidence: [] };
	}
}

function forget(store: Repository, scope: string, id: string, doc?: Document) {
	if (!doc && !store.episode(scope, id)) throw new Error("Unknown document or episode.");
	const sources = new Set(store.history(scope, id).flatMap((item) => item.evidence));
	sources.add(id);
	for (const source of sources) store.erase(scope, source);
	// Other claims supported by the same episode should become unsearchable too.
	for (const item of store.list(scope)) {
		if (
			item.status !== "retired" &&
			item.status !== "review" &&
			item.evidence.some((source) => sources.has(source))
		) {
			store.save({ ...item, status: "review", updated: Date.now(), revision: item.revision + 1 });
		}
	}
	return "Forgot the indexed memory and its evidence. Original Pi session files are unchanged.";
}
