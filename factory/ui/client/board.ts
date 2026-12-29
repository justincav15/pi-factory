// Render queue state, ownership and evidence as views over the same session records.
import {
	action,
	active,
	bot,
	date,
	duration,
	h,
	icon,
	money,
	num,
	pending,
	type Run,
	type Snapshot,
	sessionRole,
	status,
	title,
	type Work,
} from "./common.ts";
import { performance } from "./performance.ts";
import {
	type BoardIndex,
	type BoardItem,
	BoardState,
	changedInputs,
	lanes,
	type Stream,
	streamFilters,
} from "./workstreams.ts";

export { laneFor } from "./workstreams.ts";

function captionFor(index: BoardIndex, w: Work, item: BoardItem, owner?: Run) {
	if (w.status === "done") {
		const delivery = w.job && index.deliveries.get(w.job);
		if (delivery) return delivery.stage === "blocked" ? "Delivery blocked" : "Checking delivery";
		return w.evidence ? "Evidence recorded" : "Completed";
	}
	if (w.status === "deferred") return "Deferred";
	if (w.blocked.length) {
		const [id, status] = w.blocked[0].split(":");
		const task = index.work.get(id)?.objective ?? id;
		return status === "cancelled" ? `Prerequisite cancelled · ${task}` : `Waiting on ${task}`;
	}
	if (w.phase === "review") return "Patch ready for review";
	if (w.stale) return "Check needs updating";
	if (owner && active(owner)) return owner.objective;
	if (owner?.status === "cancelled" && owner.stale.length) return "Inputs changed · awaiting reassignment";
	if (owner && ["interrupted", "failed", "cancelled"].includes(owner.status)) return `Assignment ${owner.status}`;
	return item.lane === 2 ? "Verifying changes" : (w.schedulingNote ?? "Ready for the lead");
}

function taskOwner(owner: Run | undefined, otherOwners: number, key: string) {
	const role = owner?.profile ?? "lead";
	const shortId = (key.split("-")[1] ?? key).slice(0, 4);
	return h`<span class="owner">${bot(role)}<span>${title(role)}</span>${otherOwners > 0 && h`<small>+${otherOwners}</small>`}<small class="task-id">#${shortId}</small></span>`;
}

function teamList(s: Snapshot, runs: Run[], team: string) {
	const live = runs.filter(active);
	const included = new Set(live.map((r) => r.id));
	const parents = new Map(s.runs.map((r) => [r.id, r.parent]));
	for (const id of included) {
		const parent = parents.get(id);
		if (parent && parent !== "lead") included.add(parent);
	}
	const byParent = Map.groupBy(
		s.runs.filter((r) => included.has(r.id)),
		(r) => r.parent,
	);
	const idle = s.roles.filter(
		(r) =>
			r.name !== "lead" && (!team || (r.team ?? "Engineering") === team) && !live.some((a) => a.profile === r.name),
	);
	function member(run: Run): ReturnType<typeof h> {
		const children = byParent.get(run.id);
		const row = h`<button class="person" data-cmd="inspect" data-key="${run.id}" title="${run.objective} · ${run.model} · ${title(run.status)}">${bot(run.profile)}<span>${title(run.profile)}<small>${run.workflow?.step ?? run.objective}</small></span><i class="dot ${run.status}" role="img" aria-label="${title(run.status)}"></i></button>`;
		return children
			? h`<details class="family" data-fold="run-${run.id}" open><summary>${icon("right", 13)}${row}</summary><div>${children.map(member)}</div></details>`
			: row;
	}
	return h`<aside class="roster" aria-label="Factory team">
 <button class="person" data-cmd="chat">${bot("lead")}<span>Factory lead<small>${s.busy ? "Coordinating work" : sessionRole(s, "lead")?.model.split("/").at(-1)}</small></span><i class="dot ${s.busy ? "running" : "ready"}"></i></button>
 <details class="people" data-scroll="roster" data-fold="agents" ${(globalThis.matchMedia?.("(min-width:821px)").matches ?? true) && "open"}><summary class="section-label">${icon("right", 13)} Agents <span>${live.length} live</span></summary>
 <div class="people-list" data-scroll="people">${byParent.get("lead")?.map(member)}
 ${
		idle.length > 0 &&
		h`<details class="available" data-fold="idle"><summary>${icon("right", 13)} Available roles <small>${idle.length}</small></summary>
 ${idle.map((r) => h`<button class="person" data-cmd="role" data-key="${r.name}">${bot(r.name)}<span>${title(r.name)}<small>${r.purpose ?? r.model.split("/").at(-1)}</small></span></button>`)}</details>`
 }</div></details>
 ${action("roles", "Configure roles", "settings", "", "quiet")}</aside>`;
}
function card(index: BoardIndex, item: BoardItem) {
	const { work, decision, runs, lane, id } = item;
	const live = runs.filter(active);
	// A workflow answers for its own workers, including the attempts it stopped or set aside.
	const workflows = new Set(runs.filter((r) => r.workflow).map((r) => r.id));
	const owners = runs.filter((r) => !workflows.has(r.parent));
	const working = owners.filter(active);
	const owner = work ? (working.find((r) => r.status === "running") ?? working[0] ?? owners.at(-1)) : runs[0];
	const objective = work?.objective ?? decision?.question ?? runs[0].objective;
	const caption = work
		? captionFor(index, work, item, owner)
		: decision
			? owner?.objective
			: owner && title(owner.status);
	const overlap = new Set(runs.flatMap((r) => r.overlaps)).size;
	const risk =
		lane !== 4 && (runs.some(changedInputs) ? "Inputs changed" : overlap > 0 && `Possible overlap · ${overlap}`);
	const priority = lane !== 4 && work?.priority;
	const note = lane !== 4 && work?.schedulingNote;
	// Show one preview and keep scheduling details in the tooltip and inspector.
	const preview = [decision?.question, decision?.context, risk, caption, note].find(
		(text) => text && text !== objective,
	);
	const tooltip = new Set([
		objective,
		preview,
		risk,
		note,
		priority && priority !== "normal" && `${title(priority)} priority`,
		id,
	]);
	return h`<button class="task lane${lane}" data-cmd="${decision ? "decision" : "inspect"}" data-key="${decision?.id ?? id}" data-card="${id}" title="${[...tooltip].filter(Boolean).join("\n")}">
	<span class="task-title">${priority === "urgent" && h`<span class="priority" aria-label="Urgent" title="Urgent">${icon("urgent", 14)}</span>`}${objective}</span>
	${preview && h`<span class="caption">${preview}</span>`}
	${!work && decision && !owner ? h`<span class="owner">Open decision ${icon("arrow", 14)}</span>` : taskOwner(owner, live.length - 1, id)}
	</button>`;
}

function progress(done: number, total: number) {
	return h`<span class="progress" title="${done} of ${total} done">
	<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
	<circle cx="10" cy="10" r="7.5"/><circle cx="10" cy="10" r="7.5" pathLength="100" stroke-dasharray="${(100 * done) / total} 100"/>
	</svg>${done}/${total}</span>`;
}

function warnings(row: Stream) {
	const notes = [
		row.jobs.some((j) => j.commit && j.delivery?.stage === "blocked") &&
			h`<span class="priority">${icon("branch", 13)}Delivery blocked</span>`,
		row.urgent && h`<span class="priority">${icon("urgent", 14)}Urgent</span>`,
		row.stale && h`<span>${icon("history", 13)}Inputs changed</span>`,
		row.blocked > 0 && h`<span>${icon("blocked", 13)}${row.blocked} blocked</span>`,
		row.deferred > 0 && h`<span>${icon("pause", 13)}${row.deferred} deferred</span>`,
		row.overlap && h`<span>${icon("branch", 13)}Possible overlap</span>`,
	].filter(Boolean);
	return notes.length > 0 && h`<span class="stream-notes">${notes}</span>`;
}

function laneCount(count: number, i: number) {
	const [label, glyph] = lanes[i];
	return h`<span class="lane-count lane${i} ${count ? "has-count" : ""}" title="${label}" aria-hidden="true">
	${count ? h`<span class="count-label">${icon(glyph, 13)}${label}</span><b>${count}</b>` : "–"}</span>`;
}

function streamRow(index: BoardIndex, row: Stream, open: boolean) {
	const { key, name, counts, items, jobs } = row;
	const totals = lanes.map(([label], i) => `${counts[i]} ${label}`).join(", ");
	return h`<section class="stream" data-stream="${key}">
	<div class="stream-heading">
	<button class="stream-summary" data-cmd="stream" data-key="${key}" aria-expanded="${String(open)}" aria-description="${totals}">
	<span class="stream-info">${icon("right", 15)}
	<span class="stream-name"><b title="${name}">${name}</b>${!open && warnings(row)}</span>
	${progress(counts[4], items.length)}</span>
	${!open && lanes.map((_, i) => laneCount(counts[i], i))}
	</button>
	${open && jobs.length > 0 && h`<div class="branches">${jobs.map((j) => h`<button data-cmd="inspect" data-key="${j.id}" title="${j.branch} · ${j.worktree?.reason ?? j.objective}">${icon("branch", 14)}<span>${j.commit && j.delivery ? `${j.delivery.number ? `#${j.delivery.number}` : j.branch} · ${title(j.delivery.stage)}` : j.branch}</span></button>`)}</div>`}
	</div>
	${
		open &&
		h`<div class="stream-body">
	${lanes.map(
		([label, ico], i) => h`<div class="cards lane${i} ${counts[i] ? "filled" : "vacant"}">
	<span class="card-lane">${icon(ico, 14)}${label}${counts[i] > 1 && h`<small>${counts[i]}</small>`}</span>
	${items.filter((item) => item.lane === i).map((item) => card(index, item))}
	</div>`,
	)}
	</div>`
	}</section>`;
}

function streams(index: BoardIndex, state: BoardState, rows: Stream[], busy: boolean) {
	const totals = lanes.map((_, i) => rows.reduce((sum, row) => sum + row.counts[i], 0));
	return h`<div class="work-grid ${index.compact ? "overview" : "expanded"}">
	<div class="lane-head">
	<h2 class="stream-total" aria-live="polite">Workstreams <small>${rows.length === index.rows.length ? rows.length : `${rows.length} of ${index.rows.length}`}</small></h2>
	${lanes.map(([label, ico], i) => h`<h2 class="lane${i}">${icon(ico, 15)}${label}<small>${totals[i]}</small></h2>`)}
	</div>
	${rows.map((row) => streamRow(index, row, state.isOpen(index, row)))}
	${!rows.length && h`<div class="no-streams">${index.rows.length ? h`${icon("search", 24)}<p>No matching workstreams.</p>${action("clear-streams", "Clear filters")}` : busy ? "The lead is planning the work…" : "No tasks yet."}</div>`}</div>`;
}

function filters(s: Snapshot, state: BoardState, rows: Stream[], index: BoardIndex) {
	const teams = new Set(s.roles.filter((r) => r.name !== "lead").map((r) => r.team ?? "Engineering"));
	for (const r of s.runs) teams.add(r.team ?? "Engineering");
	const filtered = !!(state.query || state.team || state.filter);
	return h`<label class="board-select ${state.filter && "applied"}">${icon("filter", 15)}
	<select id="stream-filter" aria-label="Filter workstreams">${streamFilters.map(([value, label]) => h`<option value="${value}" ${state.filter === value && "selected"}>${label}</option>`)}</select>${icon("down", 13)}</label>
	${(teams.size > 1 || state.team) && h`<label class="board-select ${state.team && "applied"}">${icon("team", 16)}<select id="team" aria-label="Filter team"><option value="">All teams</option>${[...teams].map((t) => h`<option ${state.team === t && "selected"}>${t}</option>`)}</select>${icon("down", 13)}</label>`}
	${filtered && action("clear-streams", "Reset", undefined, "", "quiet reset-filters")}
	<span class="spacer"></span>
	<div class="fold-actions" role="group" aria-label="Visible streams">
	<button data-cmd="expand-streams" title="Expand all" aria-label="Expand all" ${rows.every((r) => state.isOpen(index, r)) && "disabled"}>${icon("expand", 16)}</button>
	<button data-cmd="collapse-streams" title="Collapse all" aria-label="Collapse all" ${rows.every((r) => !state.isOpen(index, r)) && "disabled"}>${icon("collapse", 16)}</button>
	</div>`;
}
function preview(r: Run) {
	return h`<button class="monitor" data-cmd="inspect" data-key="${r.id}">
	<span class="row">${bot(r.profile)}<b>${title(r.profile)}</b><small>${status(r.status)}</small></span>
	<span class="mono">${icon("terminal", 14)} ${r.preview?.label ?? r.workspace} · ${r.id.slice(4, 8)}</span>
	<code>${r.question?.question ?? (r.ended ? r.summary : r.preview?.text) ?? r.objective}</code>
	<span class="row fine">${r.model.split("/").at(-1)}<small>${duration(r.elapsedMs)} · ${money(r.cost, r.priced)}</small></span>
	</button>`;
}
export function composer(s: Snapshot, large = false) {
	return h`<form class="composer ${large ? "big" : ""}" data-form="prompt">
	<textarea rows="${large ? 3 : 1}" data-draft="prompt" aria-label="Message the lead" placeholder="${large ? "Describe the outcome and how you’ll know it works…" : "Message the lead or add work…"}"></textarea>
	<div class="composer-foot">${large && h`<span class="row">${bot("lead")} ${sessionRole(s, "lead")?.model.split("/").at(-1)}</span>`}
	${s.busy && h`<select name="intent" aria-label="When to deliver"><option value="steer">Steer now</option><option value="followUp">Follow up</option></select>`}
	<button class="send" aria-label="Send to lead" title="Send to lead (Enter)">${icon("up")}</button></div></form>`;
}
function start(s: Snapshot) {
	return h`<div class="welcome"><div class="start">
	<div class="constellation"><div>${bot("lead")}</div><svg viewBox="0 0 228 29" aria-hidden="true"><path d="M114 0v29M13 29v-5q0-10 10-10h182q10 0 10 10v5M63 29V14m102 15V14"/></svg><div>${["scout", "worker", "domainLead", "reviewer", "writer"].map(bot)}</div></div>
	<h2>What should we build?</h2>
	<p>Give your lead a goal. It will plan the work, assign agents and bring product decisions back to you.</p>
	${composer(s, true)}
	<div class="starters">${["Investigate a bug", "Plan a feature", "Review a change"].map((t) => action("starter", t, undefined, t, "quiet"))}</div>
	</div></div>`;
}
function liveStrip(s: Snapshot, runs: Run[], open: boolean) {
	const previews = open
		? [...runs]
				.reverse()
				.sort((a, b) => Number(active(b)) - Number(active(a)))
				.slice(0, 16)
		: [];
	return h`<div class="row"><button data-cmd="live-strip" aria-expanded="${String(open)}">${icon("right", 14)} Agent activity <span class="fine">${runs.filter((r) => r.status === "running").length} running</span></button><div class="spacer"></div>${action("activity", "View all", "arrow", "", "quiet")}</div>
	${open && h`<div class="previews" data-scroll="previews">${previews.length ? previews.map(preview) : h`<button data-cmd="chat" class="lead-note">${bot("lead")}<span>${s.busy ? (s.preview?.text ?? "The lead is planning the next steps…") : (s.chat.at(-1)?.text ?? "No active agents in this team.")}</span>${icon("right")}</button>`}</div>`}`;
}

type Markup = ReturnType<typeof h>;
// The live client paints the parts separately. Static previews and tests use the identical full markup.
export function board(s: Snapshot, view: BoardState | string, parts?: Map<string, Markup>) {
	const state = typeof view === "string" ? Object.assign(new BoardState(), { team: view }) : view;
	const index = state.read(s);
	const rows = state.visible(index);
	const runs = s.runs.filter((r) => !state.team || (r.team ?? "Engineering") === state.team);
	const decisions = pending(s).length;
	const empty = !s.runs.length && !s.work.length && !decisions && !s.chat.length && !s.busy;
	const goal = index.rows.length === 1 && s.work.length <= 1 && s.chat.find((c) => c.label === "you")?.text;
	function part(name: string, content: Markup) {
		if (!parts) return content;
		parts.set(name, content);
		return h`<div class="board-part" data-part="${name}"></div>`;
	}
	return h`<div class="board-page"><div class="board-layout">
	${part(
		"heading",
		h`<div class="page-title"><h1>Work board</h1>
	${index.total > 1 && h`<span class="workload">${!index.compact && h`${index.rows.length} ${index.rows.length === 1 ? "stream" : "streams"} · `}${index.total} items</span>`}
	<div class="spacer"></div>
	<button class="btn ${decisions ? "attention" : ""}" data-cmd="inbox">${icon("inbox", 16)} Decisions <b>${decisions}</b></button>
	${action("new", "New task", "plus", "", "btn primary")}</div>`,
	)}
	${part("roster", teamList(s, runs, state.team))}
	<section class="workspace ${empty ? "empty" : ""}">
	${
		empty
			? part("welcome", start(s))
			: h`
	${part("goal", h`${goal && goal !== s.work[0]?.objective && h`<button class="goal" data-cmd="chat"><b>Goal</b><span>${goal}</span>${icon("chat", 16)}</button>`}`)}
	<div class="board-tools"><label class="board-search">${icon("search", 16)}<input id="stream-query" type="search" autocomplete="off" placeholder="Search workstreams" aria-label="Find a stream, task, agent or branch" aria-keyshortcuts="/"><kbd>/</kbd></label>
	${part("filters", filters(s, state, rows, index))}</div>
	<div class="lanes" data-scroll="lanes">${part("streams", streams(index, state, rows, s.busy))}</div>
	<section class="live">${part("activity", liveStrip(s, runs, state.activity))}</section>
	${part("composer", composer(s))}`
	}
	</section></div></div>`;
}

export function tree(s: Snapshot) {
	const byParent = Map.groupBy(s.runs, (r) => r.parent);
	function branch(id: string, r?: Run): ReturnType<typeof h> {
		const children = byParent.get(id) ?? [];
		const role = r?.profile ?? "lead";
		return h`<li><button class="node" data-cmd="${r ? "inspect" : "chat"}" data-key="${id}"><span class="row">${bot(role)}<b>${title(role)}</b>${status(r?.status ?? (s.busy ? "running" : "ready"))}</span>
		<span>${r?.objective ?? s.chat.find((c) => c.label === "you")?.text ?? "Coordinates the team"}</span>
		<small>${r?.model ?? sessionRole(s, "lead")?.model} · ${money(r?.cost ?? s.lead.cost, r?.priced ?? s.metrics.leadPriced)}</small></button>
		${children.length > 0 && h`<ul>${children.map((child) => branch(child.id, child))}</ul>`}</li>`;
	}
	return h`<div class="page-title"><h1>Agent tree</h1><span class="fine">${s.runs.length} assignments</span></div><div class="tree" data-scroll="tree"><ul>${branch("lead")}</ul></div>`;
}
export function activity(s: Snapshot, filter: string) {
	const runs = [...s.runs].reverse();
	const shown = runs.filter((r) => !filter || r.status === filter);
	const start = s.series.at(0)?.time ?? Date.now();
	const end = Math.max(start + 1, runs.some(active) ? Date.now() : (s.series.at(-1)?.time ?? start));
	const max = Math.max(1, s.peak);
	let count = 0,
		index = 0;
	const bars = Array.from({ length: 80 }, (_, i) => {
		let peak = count;
		while (index < s.series.length && s.series[index].time <= start + ((end - start) * (i + 1)) / 80) {
			count = s.series[index++].count;
			peak = Math.max(peak, count);
		}
		const height = Math.round((82 * peak) / max);
		return h`<rect x="${i * 10}" y="${84 - height}" width="7" height="${Math.max(2, height)}" rx="1"><title>${peak} running</title></rect>`;
	});
	return h`<div class="page-title"><h1>Activity</h1><span class="fine">Current chat</span><div class="spacer"></div>${action("metrics", "Export JSON", "download")}</div><div class="scroll-pad" data-scroll="activity">
	${performance(s)}
	<section class="chart"><div class="row"><h2>Concurrent agents</h2><small>${runs.filter((r) => r.status === "running").length} running · ${runs.filter((r) => r.status === "queued").length} queued · ${s.peak} peak${s.limit ? ` · ${s.limit} slots` : ""}</small></div><svg viewBox="0 0 800 88" preserveAspectRatio="none" role="img" aria-label="Peak concurrent agents per interval">${bars}</svg><div class="row fine">${date(start)}<div class="spacer"></div>${date(end)}</div></section>
	<div class="row"><h2>Runs</h2><small>${shown.length} of ${runs.length}</small><div class="spacer"></div><select id="filter" aria-label="Run status">${["", ...new Set(runs.map((r) => r.status))].map((f) => h`<option value="${f}" ${filter === f && "selected"}>${title(f) || "All statuses"}</option>`)}</select></div>
	<div class="matrix">${shown.map((r) => h`<button class="cell ${r.status}" title="${r.objective} · ${r.status}" aria-label="${r.objective}" data-cmd="inspect" data-key="${r.id}"></button>`)}</div>
	${shown.map((r) => h`<button class="run-row" data-cmd="inspect" data-key="${r.id}">${bot(r.profile)}<span>${r.objective}<small>${title(r.profile)} · ${r.model}</small></span>${status(r.status)}<small>${duration(r.elapsedMs)}</small><small>${num(r.tokens)} tokens</small><small>${money(r.cost, r.priced)}</small></button>`)}
	${!shown.length && h`<p>No matching runs yet.</p>`}<p class="fine">Includes the lead and its descendants once each. Providers may omit pricing.</p>
	</div>`;
}
