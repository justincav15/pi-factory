// The chat tools and operator previews share the same scope, search and budget rules.
import { loadSettings } from "./config.ts";
import { type Reader, reference } from "./domain.ts";
import type { Host } from "./host.ts";
import { describe, renderDocument, renderPrimary } from "./render.ts";
import type { Repository } from "./storage/repository.ts";

export function primaryText({ store, home }: Pick<Host, "store" | "home">, reader: Reader) {
	const budget = loadSettings(home).primaryTokenBudget;
	return renderPrimary(store.primary(reader), reader.childIds ? Math.min(600, budget) : budget);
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
	return `Remembered data. Validate against the current task.\n${renderDocument(doc)}`;
}
