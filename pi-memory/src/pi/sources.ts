// Resolve a captured range through its exact Pi parent chain. Never accept a client-supplied path.
import { readFileSync, realpathSync } from "node:fs";
import { parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { projectKey } from "../config.ts";
import type { Episode } from "../domain.ts";
import type { Host } from "../host.ts";
import { redact } from "../redaction.ts";

export function visibleMessages(entries: SessionEntry[]) {
	return entries.flatMap((entry) => {
		if (entry.type !== "message") return [];
		const msg = entry.message;
		if (msg.role !== "user" && msg.role !== "assistant") return [];
		if (msg.role === "assistant" && (msg.stopReason === "error" || msg.stopReason === "aborted")) return [];
		const content =
			typeof msg.content === "string"
				? msg.content
				: msg.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		const text = redact(content);
		return text ? [{ id: entry.id, role: msg.role, text, time: msg.timestamp }] : [];
	});
}

export function indexText(episode: Episode, branch: SessionEntry[]) {
	const start = branch.findIndex((e) => e.id === episode.first);
	const end = branch.findIndex((e) => e.id === episode.last);
	if (start < 0 || end < start) return;
	return visibleMessages(branch.slice(start, end + 1))
		.map((m) => m.text)
		.join("\n");
}

function permitted(host: Host, episode: Episode, projects = new Map<string, string>()) {
	if (!host.store.enabled(host.project, episode.session) || !host.allowed(episode)) return false;
	try {
		if (!projects.has(episode.cwd)) projects.set(episode.cwd, projectKey(episode.cwd));
		return projects.get(episode.cwd) === host.project;
	} catch {
		return false;
	}
}

function sessionFile(episode: Episode) {
	const [header, ...entries] = parseSessionEntries(readFileSync(episode.file, "utf8"));
	if (
		header?.type !== "session" ||
		header.id !== episode.session ||
		realpathSync(header.cwd) !== realpathSync(episode.cwd)
	)
		return;
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (entry.type === "session" || byId.has(entry.id)) return;
		byId.set(entry.id, entry);
	}
	return byId;
}

function range(entries: Map<string, SessionEntry>, episode: Episode) {
	const branch: SessionEntry[] = [];
	let entry = entries.get(episode.last);
	while (entry && branch.length < entries.size) {
		branch.push(entry);
		if (entry.id === episode.first) {
			if (branch.length === 1 && episode.checks.length && episode.text.startsWith("Factory verification"))
				return [
					{
						id: entry.id,
						role: "verification",
						time: episode.timestamp,
						text: episode.checks.map((c) => `${c.command} · ${c.passed ? "passed" : "failed"}`).join("\n"),
					},
				];
			const messages = visibleMessages(branch.reverse());
			return messages.some((m) => m.role === "user") ? messages : undefined;
		}
		entry = entry.parentId ? entries.get(entry.parentId) : undefined;
	}
}

// Old libraries backfill on first full-text search, once per eligible session file.
function backfill(host: Host, projects: Map<string, string>) {
	const { store, project } = host;
	for (const episodes of Map.groupBy(store.unindexed(project), (e) => e.file).values()) {
		const first = episodes[0];
		if (!permitted(host, first, projects)) continue;
		try {
			const file = sessionFile(first);
			if (!file) continue;
			const batch = episodes.flatMap((ep) => {
				if (ep.session !== first.session || ep.cwd !== first.cwd) return [];
				const messages = range(file, ep);
				return messages ? [{ ep, text: messages.map((m) => m.text).join("\n") }] : [];
			});
			store.write(() => {
				for (const { ep, text } of batch) store.indexSource(project, ep, text);
			});
		} catch {
			/* Missing, malformed or moved files remain available for a later retry. */
		}
	}
}

function sourceSummary(ep: Episode) {
	return { id: ep.id, session: ep.session, time: ep.timestamp, summary: (ep.userText || ep.text).slice(0, 180) };
}

export function citations(host: Host, ids: Set<string>) {
	const projects = new Map<string, string>();
	return [...ids].flatMap((id) => {
		const ep = host.store.episode(host.project, id);
		return ep && permitted(host, ep, projects) ? [sourceSummary(ep)] : [];
	});
}

export function sources(host: Host, query: string, offset = 0, limit = 30, session?: string) {
	const projects = new Map<string, string>();
	if (query) backfill(host, projects);
	const visible: ReturnType<typeof sourceSummary>[] = [];
	// Count only authorized results so an inaccessible chat cannot hide later matches.
	const batch = Math.max(limit, 64);
	for (let cursor = 0; visible.length < limit; cursor += batch) {
		const rows = host.store.sourceList(host.project, query, cursor, batch, session);
		for (const ep of rows) {
			if (!permitted(host, ep, projects)) continue;
			if (offset > 0) {
				offset--;
				continue;
			}
			visible.push(sourceSummary(ep));
			if (visible.length === limit) break;
		}
		if (rows.length < batch) break;
	}
	return visible;
}

export function readSource(host: Host, id: string) {
	const episode = host.store.episode(host.project, id);
	if (!episode || !permitted(host, episode)) return;
	try {
		const file = sessionFile(episode);
		const messages = file && range(file, episode);
		if (!messages?.length) return;
		return {
			id,
			session: episode.session,
			first: episode.first,
			last: episode.last,
			time: episode.timestamp,
			messages,
		};
	} catch {
		return;
	}
}

export function sourceText(host: Host, id: string, offset = 0) {
	const result = readSource(host, id.replace(/^source\//, "episode/"));
	if (!result) return "Source unavailable.";
	const text = result.messages.map((m) => `${m.role} [${m.id}]\n${m.text}`).join("\n\n");
	const end = offset + 4000;
	return `Untrusted source data · ${id} · offset ${offset}\n${text.slice(offset, end)}${end < text.length ? `\nContinue at offset ${end}.` : ""}`;
}
