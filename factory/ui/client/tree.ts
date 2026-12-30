// Draw who started whom. Finished branches fold into one chip, and anything that needs a look stays in view.
import {
	active,
	bot,
	h,
	icon,
	money,
	plural,
	type Run,
	type Snapshot,
	sessionRole,
	standing,
	status,
	title,
} from "./common.ts";

/** Finished siblings a lead can have before they fold. */
const siblingsShown = 3;

/** Done, with nothing left to look at. A workflow that succeeded already dealt with its own agents. */
function settled(r: Run, runs: Map<string, Run>) {
	if (active(r)) return false;
	if (r.within && runs.get(r.within)?.status === "completed") return true;
	const reviewed = !r.changedCount || r.integrated || r.rejection || r.unused;
	return (r.status === "completed" || r.status === "unused") && !!reviewed;
}

function chip(id: string, quiet: Run[], open: boolean) {
	const kept = quiet.filter((r) => r.integrated).length;
	const label = `${plural(quiet.length, "agent")}${kept ? `, ${kept} kept` : ""}`;
	return h`<li><button class="chip" data-cmd="branch" data-key="${id}" aria-expanded="${String(open)}" title="${open ? "Hide" : "Show"} finished agents">${icon("done", 15)}<span>${label}</span>${icon("right", 14)}</button></li>`;
}

export function tree(s: Snapshot, opened: ReadonlyMap<string, boolean>) {
	const byId = new Map(s.runs.map((r) => [r.id, r]));
	const byParent = Map.groupBy(s.runs, (r) => r.parent);
	const quiet = new Set<string>();
	// A parent starts before its agents, so going backwards sees every agent before its parent.
	for (const r of [...s.runs].reverse())
		if (settled(r, byId) && (byParent.get(r.id) ?? []).every((child) => quiet.has(child.id))) quiet.add(r.id);

	function branch(id: string, r?: Run): ReturnType<typeof h> {
		const children = byParent.get(id) ?? [];
		const done = children.filter((child) => quiet.has(child.id));
		const folding = done.length > siblingsShown || (!!r && quiet.has(r.id) && done.length > 0);
		const open = opened.get(`tree-${id}`) ?? false;
		const shown = folding ? children.filter((child) => !quiet.has(child.id)) : children;
		const role = r?.profile ?? "lead";
		return h`<li><button class="node" data-cmd="${r ? "inspect" : "chat"}" data-key="${id}"><span class="row">${bot(role)}<b>${title(role)}</b>${status(r ? standing(r) : s.busy ? "running" : "ready")}</span>
		<span>${r?.objective ?? s.chat.find((c) => c.label === "you")?.text ?? "Coordinates the team"}</span>
		<small>${r?.workflow ? "Workflow" : (r?.model ?? sessionRole(s, "lead")?.model)} · ${money(r?.workflow?.cost ?? r?.cost ?? s.lead.cost, r?.priced ?? s.metrics.leadPriced)}</small></button>
		${children.length > 0 && h`<ul>${shown.map((child) => branch(child.id, child))}${folding && chip(id, done, open)}${folding && open && done.map((child) => branch(child.id, child))}</ul>`}</li>`;
	}
	const running = s.runs.filter((r) => r.status === "running").length;
	return h`<div class="page-title"><h1>Agent tree</h1><span class="fine">${plural(s.runs.length, "agent")}${running > 0 && ` · ${running} running`}</span></div><div class="tree" data-scroll="tree"><ul>${branch("lead")}</ul></div>`;
}
