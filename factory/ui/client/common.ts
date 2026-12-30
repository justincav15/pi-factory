// Small, escaped HTML components shared by the board, inbox and inspectors.
import type { Snapshot } from "../projection.ts";

export type { Snapshot };
export type Run = Snapshot["runs"][number];
export type Work = Snapshot["work"][number];
export type Decision = Snapshot["decisions"][number];

class Markup {
	value: string;
	constructor(value: string) {
		this.value = value;
	}
}
function escapeHTML(value: unknown): string {
	if (value instanceof Markup) return value.value;
	if (Array.isArray(value)) return value.map(escapeHTML).join("");
	if (value === undefined || value === null || value === false) return "";
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}
export function h(strings: TemplateStringsArray, ...values: unknown[]) {
	return new Markup(strings.reduce((text, s, i) => text + escapeHTML(values[i - 1]) + s, ""));
}

const paths = {
	team: "M15 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.5 3.5 0 0 1 0 7M17 14a5 5 0 0 1 5 5v1",
	urgent: "m5 12 7-7 7 7M5 19l7-7 7 7",
	blocked: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12",
	pause: "M9 6v12M15 6v12",
	expand: "M6 8l6-5 6 5M6 16l6 5 6-5",
	collapse: "M6 3l6 5 6-5M6 21l6-5 6 5",
	strata: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4",
	board: "M3 5h18v14H3z M9 5v14M15 5v14",
	inbox: "M3 14l3-9h12l3 9v5H3zM3 14h5l2 3h4l2-3h5",
	tree: "M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6zM12 8v4M6 16v-4h12v4",
	chart: "M3 18h18M5 14V9m5 5V5m5 9v-3m5 3V7",
	chat: "M4 4h16v13H9l-5 4zM8 9h8m-8 4h5",
	history: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v6l4 2",
	settings: "M3 7h5m4 0h9M3 17h10m4 0h4 M8 4h4v6H8zM13 14h4v6h-4z",
	search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
	plus: "M12 5v14M5 12h14",
	close: "M6 6l12 12M18 6L6 18",
	up: "M12 19V5M5 12l7-7 7 7",
	arrow: "M5 12h14m-7-7 7 7-7 7",
	right: "M9 5l7 7-7 7",
	down: "M5 9l7 7 7-7",
	folder: "M3 6h7l2 2h9v11H3z",
	terminal: "M4 6l6 6-6 6m9 0h7",
	check: "M4 12l5 5L20 6",
	done: "M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M8 12l3 3 5-6",
	todo: "M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9",
	working: "M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M12 7a5 5 0 0 1 0 10Z",
	checking: "M3 12q9-14 18 0-9 14-18 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
	file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4",
	branch:
		"M6 7v10M6 17c0-6 12-3 12-10M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0M20 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
	stop: "M5 5h14v14H5z",
	download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
	back: "M19 12H5m7 7-7-7 7-7",
	spark: "M12 2Q12 12 2 12Q12 12 12 22Q12 12 22 12Q12 12 12 2Z",
	minus: "M5 12h14",
	clock: "M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M12 7v5l4 2",
	filter: "M3 6h18M6 12h12M9 18h6",
};
export type Icon = keyof typeof paths;
export function icon(name: Icon, size = 18) {
	return h`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
export function action(cmd: string, label: string, ico?: Icon, key = "", cls = "btn") {
	return h`<button type="button" class="${cls}" title="${label}" aria-label="${label}" data-cmd="${cmd}" data-key="${key}">${ico && icon(ico, 17)}${!cls.includes("icon-only") && label}</button>`;
}
export function title(name: string) {
	return name === "lead"
		? "Lead"
		: name
				.replace(/([a-z])([A-Z])/g, "$1 $2")
				.replace(/[-_]/g, " ")
				.replace(/^./, (c) => c.toUpperCase());
}
const bots: Record<string, number> = {
	lead: 0,
	domainLead: 1,
	scout: 2,
	worker: 3,
	reviewer: 4,
	researcher: 5,
	writer: 6,
};
export function bot(role: string) {
	const n = Object.hasOwn(bots, role)
		? bots[role]
		: 1 + (Array.from(role).reduce((a, c) => a + c.charCodeAt(0), 0) % 6);
	const shapes = [
		"M4 9 8 5H16L20 9V18L16 21H8L4 18Z",
		"M4 8H7V5H17V8H20V19H4Z",
		"M2 13 6 6H18L22 13 19 19H5Z",
		"M3 9Q3 6 6 6H18Q21 6 21 9V19H3Z",
		"M3 7 12 3 21 7V15L12 22 3 15Z",
		"M3 15Q3 5 12 5Q21 5 21 15V18H3Z",
		"M4 7H20V17L16 21H4Z",
	];
	return h`<span class="bot b${n}" aria-hidden="true"><svg viewBox="0 0 24 24"><path fill="currentColor" d="${shapes[n]}"/><path stroke="currentColor" stroke-width="2" fill="none" d="${["M8 6V2M16 6V2", "M2 11v5M22 11v5", "M12 6V2", "M7 20v2M17 20v2M12 6V3", "M12 3v3", "M7 6V3M17 6V3", "M7 3h10"][n]}"/><path d="M9 11v3M15 11v3" stroke="#171920" stroke-linecap="round" stroke-width="2.6"/></svg></span>`;
}
export const active = (r: Run) => ["running", "waiting", "queued"].includes(r.status);
export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
/** What an agent is doing or what became of it, in one word for every screen. Only a question leaves it waiting. */
export function standing(r: Run) {
	if (r.integrated) return "kept";
	if (r.unused) return "unused";
	if (r.status === "cancelled" || r.status === "interrupted") return "stopped";
	return r.status === "waiting" && !r.question ? "coordinating" : r.status;
}
/** How many agents there are and what became of them, in the same words on every screen. */
export function tally(runs: Run[]) {
	const states = Map.groupBy(runs, standing);
	const parts = ["running", "coordinating", "queued", "waiting", "failed", "stopped", "kept"].flatMap((name) => {
		const count = states.get(name)?.length;
		if (!count) return [];
		const text = runs.length > 1 ? `${count} ${name}` : name;
		return h`, ${name === "failed" || name === "waiting" ? h`<span class="${name}">${text}</span>` : text}`;
	});
	return h`${plural(runs.length, "agent")}${parts}`;
}
export const pending = (s: Snapshot) => s.decisions.filter((d) => !d.answer && !d.dismissed);
export const money = (value: number, priced = true) =>
	!priced && !value ? "—" : `${priced ? "" : "≥"}$${value.toFixed(value && value < 0.01 ? 4 : 2)}`;
export const cost = (s: Snapshot) => s.lead.cost + s.runs.reduce((t, r) => t + r.cost, 0);
export const num = (v: number) => v.toLocaleString("en-US");
export const time = (v: number) => new Date(v).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const date = (v: number | string) =>
	new Date(v).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
export function duration(ms: number) {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor(sec / 60) % 60}m`;
	return sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`;
}
export function status(value: string) {
	return h`<span class="status ${value}"><i></i>${title(value)}</span>`;
}
/** The one expandable section. Its closed row says what is inside, so nobody has to open it to find out. */
export function fold(key: string, label: unknown, hint: unknown, body: unknown, open = false) {
	return h`<details class="fold" data-fold="${key}" ${open && "open"}><summary>${icon("right", 14)}<span>${label}</span>${hint && h`<small>${hint}</small>`}</summary><div class="fold-body">${body}</div></details>`;
}
export const sessionRole = (s: Snapshot, name: string) => s.roles.find((r) => r.name === name);
export const inspect = (key: string, label: string, ico: Icon = "right") =>
	h`<button class="link-row" data-cmd="inspect" data-key="${key}"><span>${label}</span>${icon(ico, 15)}</button>`;
