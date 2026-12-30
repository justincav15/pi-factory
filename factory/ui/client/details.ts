// Show what matters first for one agent, task or branch. Everything else is one click away under a labeled row.
import type { Line } from "../projection.ts";
import { composer } from "./board.ts";
import {
	action,
	active,
	bot,
	type Decision,
	date,
	duration,
	fold,
	h,
	icon,
	inspect,
	money,
	num,
	pending,
	plural,
	type Run,
	type Snapshot,
	standing,
	status,
	tally,
	time,
	title,
	type Work,
} from "./common.ts";
import { undelivered } from "./workstreams.ts";

type Job = Snapshot["jobs"][number];

export function drawer(name: string, body: ReturnType<typeof h>, back = false) {
	return h`<div class="drawer-head">${back && action("back", "Back", "back", "", "icon-only")}<h2 id="drawer-title">${name}</h2><div class="spacer"></div>${action("close", "Close", "close", "", "icon-only")}</div>${body}`;
}
function lines(entries: Line[], receipt = false) {
	return entries.map(
		(l) =>
			h`<div class="entry ${l.error ? "failure" : ""}"><div class="row fine">${l.label === "lead" && bot("lead")} ${title(l.label)} ${receipt && l.label === "you" && "· Delivered"} <small>${date(l.time)}</small></div><div class="prose">${l.text}</div></div>`,
	);
}
export function chat(s: Snapshot) {
	return drawer(
		"Lead conversation",
		h`<div class="chat-log" data-scroll="chat">${lines(s.chat, true)}
	${s.busy && h`<div class="entry"><div class="row">${bot("lead")} ${s.preview?.label ?? "Working…"}</div><pre>${s.preview?.text}</pre></div>`}
	${s.submissions.map((item) => h`<div class="entry" role="status"><div class="row fine ${item.error ? "failure" : "amber"}">You · ${item.status}</div><div class="prose">${item.text}</div>${item.error && h`<small class="failure">${item.error}</small>`}</div>`)}
	${!s.chat.length && !s.busy && h`<p>Tell the lead what you want to accomplish. Add requests here while work is running.</p>`}
	${s.error && h`<p class="failure">${s.error}</p>`}
	${pending(s).map(decisionLink)}
	</div><div class="chat-foot"><div class="row">${action("trace", "Lead activity", "terminal", "lead", "quiet")}<div class="spacer"></div>${s.busy && action("abort", "Stop lead turn", "stop", "", "quiet")}</div>${composer(s)}</div>`,
	);
}
export function log(entries: Line[]) {
	return h`<div class="detail-scroll" data-scroll="trace">${entries.length ? lines(entries) : h`<p>No recorded messages yet.</p>`}</div>`;
}
export function history(s: Snapshot, items: { name: string; id: string; modified: string }[]) {
	return drawer(
		"Sessions",
		h`<div class="detail-scroll"><p>Saved in ${s.project}. Finish active work before switching.</p>${action("session", "New session", "plus")}${items.map(
			(i) => h`
	<button class="link-row" data-cmd="session" data-key="${i.id}"><span>${i.name}<small>${date(i.modified)} ${i.id === s.id ? " · Current" : ""}</small></span>${icon("right")}</button>`,
		)}
	${!items.length && h`<p>No saved sessions for this project yet.</p>`}</div>`,
	);
}

export function decisionLink(d: Decision) {
	const open = !d.answer && !d.dismissed;
	return h`<button class="link-row ${open && "amber"}" data-cmd="decision" data-key="${d.id}">${icon("inbox")}<span>${d.question}</span>${icon("right", 15)}</button>`;
}
/** Working agents come first. */
export function runLinks(runs: Run[]) {
	return [...runs]
		.sort((a, b) => Number(active(b)) - Number(active(a)))
		.map(
			(r) =>
				h`<button class="link-row" data-cmd="inspect" data-key="${r.id}">${bot(r.profile)}<span>${r.objective}<small>${title(r.profile)} · ${standing(r)} · ${money(r.cost, r.priced)}</small></span>${icon("right", 15)}</button>`,
		);
}
const unique = (refs: (string | undefined)[]) => [...new Set(refs)].filter((ref): ref is string => !!ref);
function fileLinks(s: Snapshot, refs: string[]) {
	return refs.map((ref) => {
		const a = s.artifacts.find((item) => item.key === ref);
		return inspect(
			ref,
			a ? `${title(a.kind)} · ${a.title}${a.stale.length ? " · inputs changed" : ""}` : ref,
			"file",
		);
	});
}
function evidence(s: Snapshot, refs: (string | undefined)[], label = "Evidence") {
	const files = unique(refs);
	return files.length > 0 && fold("inspect-evidence", label, plural(files.length, "file"), fileLinks(s, files));
}

/** Something the operator should not miss. It is never folded away. */
function alert(label: string, body: unknown, tone: "amber" | "red" | "" = "amber") {
	return h`<section class="alert ${tone}"><h3>${label}</h3>${body}</section>`;
}
function heading(who: unknown, now: string, name: string) {
	return h`<div class="row fine">${who}<div class="spacer"></div>${status(now)}</div><h2>${name}</h2>`;
}
function facts(rows: [string, unknown][]) {
	return h`<dl class="facts">${rows.filter(([, value]) => value).map(([name, value]) => h`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>`;
}
function bullets(items: readonly string[]) {
	return h`<ul>${items.map((item) => h`<li>${item}</li>`)}</ul>`;
}
function list(label: string, items: readonly string[] | undefined) {
	return !!items?.length && h`<h4>${label}</h4>${bullets(items)}`;
}

/** A failed or outdated check needs attention. One that passes is a single line of proof. */
function checked(check: Run["check"] | Job["check"], stale: boolean | undefined) {
	if (!check) return;
	const link = inspect(check.evidence, check.command, "file");
	if (stale) return alert("Check needs updating", h`<p>The work changed after this last ran.</p>${link}`);
	if (!check.passed) return alert("Check failed", link, "red");
	return h`<button class="link-row proof" data-cmd="inspect" data-key="${check.evidence}">${icon("done", 16)}<span>Passed <code>${check.command}</code></span>${icon("right", 15)}</button>`;
}
function inputAlerts(s: Snapshot, runs: Run[]) {
	const stale = unique(
		runs.flatMap((r) => (active(r) || (r.patchRef && !r.integrated && !r.rejection) ? r.stale : [])),
	);
	const conflicts = new Set(runs.flatMap((r) => r.overlaps));
	return [
		stale.length > 0 &&
			alert("Inputs changed", h`<p>These were revised after the work started.</p>${fileLinks(s, stale)}`),
		conflicts.size > 0 &&
			alert(
				"Possible overlap",
				h`<p>These agents may change the same files. The lead decides the order.</p>${runLinks(s.runs.filter((r) => conflicts.has(r.id)))}`,
			),
	];
}

function agentView(s: Snapshot, r: Run) {
	const task = s.work.find((w) => w.id === r.work);
	const lead = s.runs.find((v) => v.id === r.parent);
	const workers = s.runs.filter((v) => v.parent === r.id);
	const decisions = s.decisions.filter((d) => d.questions.some((q) => q.run === r.id));
	const asked = pending(s).filter((d) => decisions.includes(d));
	const owned = s.artifacts.filter((a) => a.owner === r.id && a.key !== r.patchRef).map((a) => a.key);
	const crumb = (key: string, label: string, ico: ReturnType<typeof h>) =>
		h`<button class="crumb" data-cmd="inspect" data-key="${key}">${ico}<span>${label}</span></button>`;
	return h`${heading(h`${bot(r.profile)}${title(r.profile)}`, standing(r), r.objective)}
	${(task || lead) && h`<div class="crumbs">${task && crumb(task.id, task.objective, icon("board", 14))}${lead && crumb(lead.id, `Started by ${title(lead.profile)}`, bot(lead.profile))}</div>`}
	${
		asked.length > 0
			? alert("Waiting for your decision", asked.map(decisionLink))
			: r.question && alert("Waiting for its lead", h`<p>${r.question.question}</p>`)
	}
	${r.rejection && alert(r.unused ? "Not used" : "Patch rejected", h`<p>${r.rejection}</p>`, r.unused ? "" : "red")}
	${inputAlerts(s, [r])}
	${
		!!r.checkChanges?.length &&
		alert(
			"Verification files changed",
			h`<ul class="paths">${r.checkChanges.map((c) => h`<li>${c.path} · +${c.added} −${c.removed}</li>`)}</ul>${r.patchRef && inspect(r.patchRef, "Inspect the patch", "file")}`,
		)
	}
	${active(r) ? progress(r) : outcome(r)}
	${checked(r.check, r.verification?.stale)}
	<div class="folds">
	${changes(s, r)}
	${workers.length > 0 && fold("inspect-agents", "Agents", tally(workers), runLinks(workers))}
	${!!r.decisions?.length && fold("inspect-choices", "Choices it made", r.decisions.length, bullets(r.decisions))}
	${assignment(s, r)}
	${evidence(s, owned)}
	${fold("inspect-details", "Details", usage(r), runDetails(s, r, decisions))}</div>`;
}

function progress(r: Run) {
	// The alert above says what it is waiting for.
	if (r.question) return;
	if (r.status === "queued") return h`<p class="fine">Waiting for a free slot · ${duration(r.queueMs)}</p>`;
	if (r.workflow) return h`<h3>Now</h3><p>${r.workflow.step ?? "Starting…"}</p>`;
	if (r.status === "waiting") return h`<h3>Now</h3><p>Waiting for its agents to finish.</p>`;
	if (r.preview)
		return h`<h3>Now <small>${r.preview.label} · ${time(r.preview.time)}</small></h3><pre class="live">${r.preview.text}</pre>`;
	return h`<h3>Now</h3><p>Starting…</p>`;
}
const outcomes: Record<string, string> = {
	completed: "Result",
	unused: "Result",
	failed: "Why it failed",
};
function outcome(r: Run) {
	const stopped = r.workflow?.step && r.status !== "completed";
	return h`${r.summary && h`<h3>${outcomes[r.status] ?? "Why it stopped"}</h3><p class="prose">${r.summary}</p>`}
	${stopped && h`<p class="fine">Stopped at · ${r.workflow?.step}</p>`}
	${!!r.findings?.length && h`<h3>Findings</h3>${bullets(r.findings)}`}`;
}
function changes(s: Snapshot, r: Run) {
	const { changed = [], changedCount } = r;
	if (!changedCount) return;
	const verdict = r.integrated || r.unused ? standing(r) : r.rejection ? "rejected" : "waiting for review";
	const more = changedCount - changed.length;
	return fold(
		"inspect-changes",
		"Changes",
		`${plural(changedCount, "file")}, ${verdict}`,
		h`<ul class="paths">${changed.map((path) => h`<li>${path}</li>`)}${more > 0 && h`<li>and ${more} more</li>`}</ul>${r.patchRef && fileLinks(s, [r.patchRef])}`,
	);
}
/** What the agent was told. Its activity has the exact text. */
function assignment(s: Snapshot, r: Run) {
	const inputs = unique(r.inputs);
	const rules = r.guidance.length + (r.escalateIf?.length ?? 0);
	const hint = [
		r.acceptance?.length && plural(r.acceptance.length, "goal"),
		rules && plural(rules, "rule"),
		r.scope?.length && plural(r.scope.length, "path"),
		inputs.length && plural(inputs.length, "input"),
	];
	const body = [
		r.goal && h`<p class="prose">${r.goal}</p>`,
		list("Done when", r.acceptance),
		list("Rules and choices already made", r.guidance),
		list("Ask before deciding", r.escalateIf),
		list(r.workspace === "edit" ? "Files it may change" : "Area to cover", r.scope),
		list("Where to look", r.references),
		inputs.length > 0 && h`<h4>Inputs</h4>${fileLinks(s, inputs)}`,
		!!r.notes?.length &&
			h`<h4>For information</h4>${r.notes.map((note) => h`<p class="fine">${note.label}</p><pre>${note.text}</pre>`)}`,
	].filter(Boolean);
	return body.length > 0 && fold("inspect-assignment", "Assignment", hint.filter(Boolean).join(", "), body);
}
/** A workflow uses no model itself, so it shows what its agents used. */
function usage(r: Run) {
	const { cost } = r.workflow ?? r;
	const model = !r.workflow && r.model.split("/").at(-1);
	return [model, duration(r.elapsedMs), money(cost, r.priced)].filter(Boolean).join(" · ");
}
function runDetails(s: Snapshot, r: Run, decisions: Decision[]) {
	const job = s.jobs.find((j) => j.id === r.job);
	const priced = r.workflow ? s.runs.every((v) => v.within !== r.id || v.priced) : r.priced;
	return h`${facts([
		["Model", !r.workflow && `${r.model} · ${r.thinking}`],
		["Agents", r.workflow && `${r.workflow.workers}, ${r.workflow.active} running`],
		["Started", date(r.started)],
		["Time", `${duration(r.queueMs)} queued · ${duration(r.executionMs)} running`],
		["Tokens", num((r.workflow ?? r).tokens)],
		["Cost", money((r.workflow ?? r).cost, priced)],
		["Results", r.notify === "batch" && "Grouped with related agents"],
		["Workspace", r.worktree && h`${r.worktree.reason}<code>${r.worktree.path}</code>`],
		["ID", h`<code>${r.id}</code>`],
	])}
	${job && inspect(job.id, job.branch, "branch")}
	${r.reassigns && inspect(r.reassigns, "Previous attempt")}
	${decisions.filter((d) => d.answer || d.dismissed).map(decisionLink)}`;
}

/** Where verified work went. A blocked delivery is an alert, and a pull request is always in view. */
function delivery(j: Job | undefined) {
	const d = j?.commit && j.delivery;
	if (!d) return;
	const link =
		d.number &&
		h`<a class="link" href="https://github.com/${d.repository}/pull/${d.number}" target="_blank" rel="noopener noreferrer">PR #${d.number}</a> · `;
	const body = h`<p>${link}${d.repository} → ${d.base}</p>${d.note && h`<p class="fine">${d.note}</p>`}${d.mergeCommit && h`<pre>${d.mergeCommit}</pre>`}`;
	return d.stage === "blocked"
		? alert("Delivery blocked", body, "red")
		: h`<h3>Delivery · ${title(d.stage)}</h3>${body}`;
}
/** The agents at the top of this work. Each one lists those it started. */
function agentSections(runs: Run[]) {
	const direct = runs.filter((r) => !runs.some((v) => v.id === r.parent));
	const live = direct.filter(active);
	const ended = direct.filter((r) => !active(r));
	return h`${live.length > 0 && h`<h3>Working now</h3>${runLinks(live)}`}
	${ended.length > 0 && fold("inspect-agents", live.length ? "Finished agents" : "Agents", tally(ended), runLinks(ended))}`;
}

function taskView(s: Snapshot, w: Work) {
	const runs = s.runs.filter((r) => r.work === w.id);
	const job = s.jobs.find((j) => j.id === w.job);
	const open = pending(s);
	const decisions = s.decisions.filter((d) => d.work.includes(w.id));
	const last = runs.findLast((r) => !r.within && !active(r) && r.summary);
	const criteria = unique(runs.flatMap((r) => r.acceptance ?? []));
	const link = (id: string) => inspect(id, s.work.find((v) => v.id === id)?.objective ?? id, "board");
	const waiting = w.blocked.map((id) => id.split(":")[0]).filter((id) => s.work.some((v) => v.id === id));
	const asked = decisions.filter((d) => open.includes(d));
	const group = [w.workstream ?? "No workstream", w.priority !== "normal" && `${title(w.priority)} priority`];
	const phase = (w.status === "done" && job && undelivered(job)?.stage) || w.phase;
	return h`${heading(group.filter(Boolean).join(" · "), phase, w.objective)}
	${w.schedulingNote && h`<p>${w.schedulingNote}</p>`}
	${asked.length > 0 && alert("Waiting for your decision", asked.map(decisionLink))}
	${waiting.length > 0 && alert("Waiting on", waiting.map(link), "")}
	${inputAlerts(s, runs)}
	${last && h`<h3>${w.status === "done" ? "Result" : "Latest result"} <small>${title(last.profile)}</small></h3><p class="prose">${last.summary}</p>`}
	${checked(job?.check, w.stale)}
	${delivery(job)}
	<div class="folds">${agentSections(runs)}
	${criteria.length > 0 && fold("inspect-criteria", "Done when", criteria.length, bullets(criteria))}
	${evidence(s, [w.request, w.evidence, ...runs.map((r) => r.patchRef)])}
	${fold(
		"inspect-details",
		"Details",
		job?.branch,
		h`${facts([
			["Created", date(w.created)],
			["ID", h`<code>${w.id}</code>`],
		])}${job && inspect(job.id, job.branch, "branch")}
		${w.after.length > 0 && h`<h4>Comes after</h4>${w.after.map(link)}`}
		${decisions.filter((d) => !open.includes(d)).map(decisionLink)}`,
	)}</div>`;
}

function branchView(s: Snapshot, j: Job) {
	const runs = s.runs.filter((r) => r.job === j.id);
	const tasks = s.work.filter((w) => w.job === j.id);
	const operations = s.operations.filter((o) => o.job === j.id);
	const running = operations.filter((o) => !o.ended);
	const row = (o: (typeof operations)[number]) =>
		h`<div class="row op">${title(o.action)} ${status(o.status)}<div class="spacer"></div>${!o.ended && action("cancel", "Cancel", "stop", o.id, "quiet")}</div>`;
	const phase = undelivered(j)?.stage ?? (j.commit ? "done" : "open");
	return h`${heading(h`${icon("branch", 16)} <code>${j.branch}</code>`, phase, j.objective)}
	${running.map(row)}
	${inputAlerts(s, runs)}
	${checked(
		j.check,
		tasks.some((w) => w.stale),
	)}
	${delivery(j)}
	${tasks.length > 0 && h`<h3>Tasks</h3>${tasks.map((w) => inspect(w.id, w.objective, "board"))}`}
	<div class="folds">${agentSections(runs)}
	${evidence(
		s,
		s.artifacts.filter((a) => a.job === j.id).map((a) => a.key),
	)}
	${
		operations.length > running.length &&
		fold(
			"inspect-operations",
			"Past operations",
			operations.length - running.length,
			operations.filter((o) => o.ended).map(row),
		)
	}
	${fold(
		"inspect-details",
		"Details",
		j.commit ? "committed" : "no commit yet",
		facts([
			["Commit", j.commit && h`<code>${j.commit}</code>`],
			["Workspace", j.worktree && h`${j.worktree.reason}<code>${j.cwd}</code>`],
			["ID", h`<code>${j.id}</code>`],
		]),
	)}</div>`;
}

/** What a record is called in the panel's title. */
export function kindOf(s: Snapshot, id: string) {
	if (s.artifacts.some((a) => a.key === id)) return "File";
	const r = s.runs.find((item) => item.id === id);
	if (r) return r.workflow ? "Workflow" : "Agent";
	return s.work.some((w) => w.id === id) ? "Task" : "Branch";
}
export function inspector(s: Snapshot, id: string, text?: string) {
	const a = s.artifacts.find((item) => item.key === id);
	if (a) {
		const inputs = unique(a.inputs);
		return h`<div class="detail-scroll" data-scroll="${id}"><div class="row fine">${title(a.kind)}<div class="spacer"></div>${action("download", "Download", "download", id)}</div><h2>${a.title}</h2>
	${a.stale.length > 0 && alert("Inputs changed", fileLinks(s, a.stale))}<pre class="artifact">${text ?? "Loading…"}</pre>
	<div class="folds">${inputs.length > 0 && fold("inspect-inputs", "Based on", plural(inputs.length, "file"), fileLinks(s, inputs))}</div><p class="fine">${id}</p></div>`;
	}
	const r = s.runs.find((item) => item.id === id);
	const w = s.work.find((item) => item.id === id);
	const j = s.jobs.find((item) => item.id === id);
	if (!r && !w && !j) return h`<p>This record is unavailable.</p>`;
	const body = r ? agentView(s, r) : w ? taskView(s, w) : j && branchView(s, j);
	const controls = [
		r && !r.workflow && action("trace", "View activity", "terminal", id),
		r && active(r) && steering(id),
		r && active(r) && action("cancel", `Stop ${r.workflow ? "workflow" : "agent"}`, "stop", id, "btn danger"),
		w && ["open", "deferred"].includes(w.status) && action("cancel", "Cancel task", "stop", id, "btn danger"),
	].filter(Boolean);
	return h`<div class="detail-scroll" data-scroll="${id}">${body}</div>${controls.length > 0 && h`<div class="detail-foot">${controls}</div>`}`;
}
function steering(id: string) {
	return h`<details class="steer" data-fold="steer-${id}"><summary class="btn">${icon("chat", 17)}Give guidance</summary><form data-form="message" data-key="${id}"><textarea rows="2" data-draft="message-${id}" aria-label="Guidance for this agent" placeholder="Give a correction or new detail…"></textarea><button class="btn primary">Send</button></form></details>`;
}
