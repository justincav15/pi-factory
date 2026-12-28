// Optional operator surface. Pi Memory keeps authority over scope, projection and revision changes.
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { edit } from "../administration.ts";
import { currentSettings } from "../config.ts";
import { type Document, PERSONAL, reference, target } from "../domain.ts";
import type { Host } from "../host.ts";
import { renderDocument, renderPrimary } from "../render.ts";
import { assignmentReader } from "./factory.ts";
import { citations, readSource, sources } from "./sources.ts";

interface Request {
	section: string;
	assignment?: { objective: string; scope: string[] };
	id?: string;
	query?: string;
	offset?: number;
	sessionFilter?: string;
	operation?: string;
	text?: string;
	revision?: number;
}

function summary(doc: Document) {
	return {
		id: reference(doc),
		kind: doc.knowledge.kind,
		personal: doc.scope === PERSONAL,
		summary: doc.summary,
		revision: doc.revision,
		status: doc.status,
		time: doc.updated,
	};
}

export function strata(host: Host, request: Request) {
	const { project, store } = host;
	if (!store.enabled(project, host.session)) return { enabled: false };
	const { section, id = "", operation, revision, text = "", sessionFilter } = request;
	if (operation !== undefined) {
		if (
			!["correct", "approve", "rollback", "retire"].includes(operation) ||
			typeof text !== "string" ||
			typeof revision !== "number" ||
			!Number.isSafeInteger(revision)
		)
			throw new Error("Invalid memory change.");
		return {
			message: edit(store, project, operation as "correct" | "approve" | "rollback" | "retire", id, text, revision),
		};
	}
	const query = (request.query ?? "").trim().slice(0, 200);
	const offset = Math.max(0, Math.floor(request.offset || 0));
	const limit = 30;
	if (section === "context") {
		const reader = request.assignment ? assignmentReader(host, request.assignment) : { project };
		const selected: Document[] = [];
		const configured = currentSettings(host.home).primaryTokenBudget;
		const budget = request.assignment ? Math.min(192, configured) : configured;
		const primary = renderPrimary(store.primary(reader), budget, !!request.assignment, selected);
		return {
			enabled: true,
			budget,
			primary,
			selected: selected.map(summary),
		};
	}
	if (section === "sources") {
		const rows = sources(host, query, offset, limit + 1, sessionFilter);
		return {
			enabled: true,
			items: rows.slice(0, limit),
			more: rows.length > limit,
			source: id ? readSource(host, id) : undefined,
		};
	}
	if (section !== "topics" && section !== "skills") throw new Error("Unknown memory section.");
	const kind = section === "topics" ? "topic" : "skill";
	const items = [...store.list(project), ...store.list(PERSONAL)]
		.filter(
			(doc) =>
				doc.knowledge.kind === kind && (!query || renderDocument(doc).toLowerCase().includes(query.toLowerCase())),
		)
		.sort((a, b) => b.updated - a.updated);
	const key = target(project, id);
	const history = id
		? store
				.history(key.scope, key.id)
				.filter((doc) => doc.knowledge.kind === kind)
				.map((doc) => ({
					...summary(doc),
					knowledge: doc.knowledge,
					evidence: doc.evidence,
					basis: doc.basis,
					context: doc.context,
					approved: doc.approved,
					check: doc.check,
					alternative: doc.alternative,
				}))
		: [];
	return {
		enabled: true,
		items: items.slice(offset, offset + limit).map(summary),
		citations: citations(host, new Set(history.flatMap((item) => item.evidence))),
		more: items.length > offset + limit,
		history,
	};
}

// The local operator calls this bus directly. Agents receive only the read-only lookup tools.
export function connectStrata(events: EventBus, current: () => Host | undefined) {
	events.on("pi-memory:strata", (data) => {
		if (
			!data ||
			typeof data !== "object" ||
			!("respond" in data) ||
			typeof data.respond !== "function" ||
			!("request" in data)
		)
			return;
		try {
			const host = current();
			data.respond(host ? strata(host, data.request as Request) : { enabled: false });
		} catch (error) {
			data.respond({ error: error instanceof Error ? error.message : String(error) });
		}
	});
}
