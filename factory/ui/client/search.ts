// Find any record in the session. Results are grouped by type, and each group starts with a few.
import { h, inspect, type Snapshot } from "./common.ts";
import { decisionLink, runLinks } from "./details.ts";

const shown = 6;

export function search(s: Snapshot, query: string) {
	const words = query.trim().toLowerCase();
	const match = (...parts: (string | undefined)[]) => parts.join(" ").toLowerCase().includes(words);
	const newest = <T>(items: T[]) => [...items].reverse();
	function group<T>(name: string, found: T[], rows: (items: T[]) => unknown) {
		const count = found.length > shown ? `${shown} of ${found.length}` : found.length;
		return (
			found.length > 0 &&
			h`<section><h3>${name} <small>${count}</small></h3>${rows(found.slice(0, shown))}</section>`
		);
	}
	const groups = [
		group(
			"Decisions",
			newest(s.decisions.filter((d) => match(d.id, d.question, d.answer))).sort(
				(a, b) => Number(!!a.answer) - Number(!!b.answer),
			),
			(items) => items.map(decisionLink),
		),
		group(
			"Tasks",
			s.work
				.filter((w) => match(w.id, w.objective, w.workstream, w.schedulingNote))
				.sort((a, b) => Number(a.status === "done") - Number(b.status === "done")),
			(items) => items.map((w) => inspect(w.id, w.objective, "board")),
		),
		group("Agents", newest(s.runs.filter((r) => match(r.profile, r.objective, r.id, r.model))), runLinks),
		group("Branches", newest(s.jobs.filter((j) => match(j.id, j.objective, j.branch))), (items) =>
			items.map((j) => inspect(j.id, j.branch, "branch")),
		),
		group("Files", newest(s.artifacts.filter((a) => match(a.key, a.title, a.kind))), (items) =>
			items.map((a) => inspect(a.key, a.title, "file")),
		),
	].filter(Boolean);
	return h`<h2 id="popup-title">Search session</h2><input type="search" id="query" placeholder="Tasks, agents, decisions or files" aria-label="Search session" value="${query}">
	<div id="results" aria-live="polite">${groups.length ? groups : h`<p class="muted">No matching records</p>`}</div>`;
}
