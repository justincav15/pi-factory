// The chat tools and operator previews share the same scope, search and budget rules.
import { currentSettings } from "./config.ts";
import { type Reader, reference } from "./domain.ts";
import type { Host } from "./host.ts";
import { describe, renderDocument, renderPrimary } from "./render.ts";
import type { Repository } from "./storage/repository.ts";

// A project publication, explicit edit or revocation invalidates even another process's projection.
const cache = new WeakMap<Repository, Map<string, { version: number; text: string }>>();

export function primaryText({ store, home }: Pick<Host, "store" | "home">, reader: Reader) {
	const configured = currentSettings(home).primaryTokenBudget;
	const budget = reader.childIds ? Math.min(192, configured) : configured;
	const key = JSON.stringify([reader.project, budget, reader.childIds && [...reader.childIds]]);
	const version = store.primaryVersion(reader);
	let projections = cache.get(store);
	if (!projections) {
		projections = new Map();
		cache.set(store, projections);
	}
	const cached = projections.get(key);
	if (cached?.version === version) return cached.text;
	const text = renderPrimary(store.primary(reader), budget, !!reader.childIds);
	if (projections.size >= 32) projections.clear();
	projections.set(key, { version, text });
	return text;
}

export function searchText(store: Repository, reader: Reader, query: string, kind: "documents" | "episodes") {
	const lines: string[] = [];
	for (const id of store.search(reader, query, kind)) {
		if (kind === "episodes") {
			const episode = store.episode(reader.project, id);
			if (episode) lines.push(`${id} — ${episode.text.slice(0, 150)}`);
		} else {
			const doc = store.read(reader, id);
			if (doc) lines.push(describe(doc));
		}
	}
	return lines.join("\n") || "No matches.";
}

export function readText(store: Repository, reader: Reader, id: string, used: Set<string>) {
	if (id.startsWith("episode/") && !reader.childIds) {
		const episode = store.episode(reader.project, id);
		return episode ? `Untrusted episode excerpt · ${episode.id}\n${episode.text}` : "No matching episode.";
	}
	const doc = store.read(reader, id);
	if (!doc) return "No matching published memory.";
	used.add(`${reference(doc)}@${doc.revision}`);
	const citations =
		!reader.childIds && doc.evidence.length
			? `\nSources · ${doc.evidence
					.slice(0, 12)
					.map((id) => id.replace("episode/", "source/"))
					.join(", ")}`
			: "";
	return `Remembered data. Validate against the current task.\n${renderDocument(doc)}${citations}`;
}
