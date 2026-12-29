// Show only recorded evidence, decisions and public activity for the selected item.
import type { Line } from "../projection.ts";
import { composer } from "./board.ts";
import {
	action,
	active,
	bot,
	date,
	duration,
	h,
	icon,
	inspect,
	money,
	num,
	pending,
	type Run,
	type Snapshot,
	status,
	time,
	title,
} from "./common.ts";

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
	${pending(s).map((d) => h`<button class="link-row amber" data-cmd="decision" data-key="${d.id}">${icon("inbox")} ${d.question} ${icon("right")}</button>`)}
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
function evidence(s: Snapshot, refs: (string | undefined)[], label = "Evidence & artifacts") {
	const unique = Array.from(new Set(refs)).filter((key): key is string => !!key);
	return (
		unique.length > 0 &&
		h`<h3>${label}</h3>${unique.map((ref) => {
			const artifact = s.artifacts.find((a) => a.key === ref);
			return inspect(
				ref,
				artifact
					? `${title(artifact.kind)} · ${artifact.title}${artifact.stale.length ? " · stale inputs" : ""}`
					: ref,
				"file",
			);
		})}`
	);
}
function runLinks(runs: Run[]) {
	return runs.map((r) => {
		// A workflow's workers often share one objective. What became of each tells them apart.
		const outcome = r.within && (r.integrated ? "kept" : r.unused && "unused");
		return h`<button class="link-row" data-cmd="inspect" data-key="${r.id}">${bot(r.profile)}<span>${r.objective}<small>${title(r.profile)} · ${outcome || r.status} · ${money(r.cost, r.priced)}</small></span>${icon("right", 15)}</button>`;
	});
}
function usage(s: Snapshot, r: Run) {
	const { workflow } = r;
	if (!workflow)
		return h`<p class="fine">${r.model} · ${r.thinking} · ${duration(r.elapsedMs)} · ${num(r.tokens)} tokens · ${money(r.cost, r.priced)}</p>
	<p class="fine">${duration(r.queueMs)} queued · ${duration(r.executionMs)} running${r.notify === "batch" ? " · Grouped results" : ""}</p>`;
	// It uses no model itself, so show what its workers cost and where it is or stopped.
	const priced = s.runs.every((v) => v.within !== r.id || v.priced);
	return h`<p class="fine">Workflow · ${workflow.workers} ${workflow.workers === 1 ? "worker" : "workers"} · ${duration(r.elapsedMs)} · ${num(workflow.tokens)} tokens · ${money(workflow.cost, priced)}</p>
	${workflow.step && r.status !== "completed" && h`<p class="fine">${active(r) ? "Now" : "Stopped at"} · ${workflow.step}</p>`}`;
}
export function inspector(s: Snapshot, id: string, text?: string) {
	const a = s.artifacts.find((a) => a.key === id);
	if (a)
		return h`<div class="detail-scroll" data-scroll="${id}"><div class="row fine">${title(a.kind)} · ${id}<div class="spacer"></div>${action("download", "Download", "download", id)}</div><h2>${a.title}</h2>
	${a.stale.length > 0 && h`<p class="amber">Stale inputs · ${a.stale.join(", ")}</p>`}<pre class="artifact">${text ?? "Loading…"}</pre>${evidence(s, a.inputs)}</div>`;
	const r = s.runs.find((r) => r.id === id);
	const w = s.work.find((w) => w.id === id);
	const j = s.jobs.find((j) => j.id === (w?.job ?? r?.job ?? id));
	if (!r && !w && !j) return h`<p>This record is unavailable.</p>`;
	const assignments = s.runs.filter((v) => (r ? v.parent === r.id : w ? v.work === w.id : v.job === j?.id));
	const criteria = [...new Set((r ? [r] : assignments).flatMap((v) => v.acceptance ?? []))];
	const relevant = r ? [r] : assignments;
	const conflicts = new Set(relevant.flatMap((v) => v.overlaps));
	const stale = relevant.flatMap((v) =>
		v.stale.length && (active(v) || (v.patchRef && !v.integrated && !v.rejection)) ? v.stale : [],
	);
	const related = s.decisions.filter((d) => (w ? d.work.includes(w.id) : d.questions.some((q) => q.run === id)));
	const check = r ? r.check : j?.check;
	const delivery = j?.commit && j.delivery;
	const artifacts = s.artifacts.filter((a) => (r ? a.owner === id : j && a.job === j.id));
	const controls = r ? active(r) : w && ["open", "deferred"].includes(w.status);
	return h`<div class="detail-scroll" data-scroll="${id}">
	<div class="row fine">${r && bot(r.profile)}${r ? title(r.profile) : w ? "Task" : "Job"} · ${id}<div class="spacer"></div>${status(r?.status ?? w?.phase ?? (j?.commit ? "done" : "open"))}</div>
	<h2>${r?.objective ?? w?.objective ?? j?.objective}</h2>
	${
		r &&
		h`${usage(s, r)}
	${r.reassigns && inspect(r.reassigns, "Previous attempt")}
	${r.work && inspect(r.work, "Parent task")}${r.parent !== "lead" && inspect(r.parent, `Delegated by ${r.parent}`)}
	${!!r.scope?.length && h`<h3>Scope</h3><pre>${r.scope.join("\n")}</pre>`}`
	}
	${criteria.length > 0 && h`<h3>Done when</h3><ul>${criteria.map((c) => h`<li>${c}</li>`)}</ul>`}
	${!!r?.guidance?.length && h`<h3>Assignment guidance</h3><ul>${r.guidance.map((c) => h`<li>${c}</li>`)}</ul>`}
	${r && evidence(s, r.inputs, "Pinned inputs")}
	${!!stale.length && evidence(s, stale, "Inputs since revised")}
	${conflicts.size > 0 && h`<h3 class="amber">Possible overlap</h3><p class="fine">These assignments share a write scope or a pending patch path. The lead controls their order.</p>${runLinks(s.runs.filter((v) => conflicts.has(v.id)))}`}
	${
		r?.checkChanges?.length &&
		h`<h3 class="amber">Verification files changed</h3>
	${r.checkChanges.map((c) => h`<p class="mono">${c.path} · +${c.added} −${c.removed}</p>`)}
	${r.patchRef && inspect(r.patchRef, "Inspect the patch", "file")}`
	}
	${w && h`<p>${w.workstream && h`<b>${w.workstream}</b> · `}${title(w.priority)} priority · Created ${date(w.created)}</p>${w.schedulingNote && h`<h3>Scheduling</h3><p>${w.schedulingNote}</p>`}${w.blocked.length > 0 && h`<p>Blocked by ${w.blocked.join(", ")}</p>`}${w.after.length > 0 && h`<h3>Depends on</h3>${w.after.map((k) => inspect(k, s.work.find((v) => v.id === k)?.objective ?? k))}`}`}
	${r?.question && h`<h3>Waiting for parent</h3><p>${r.question.question}</p>`}
	${related.map((d) => h`<button class="link-row amber" data-cmd="decision" data-key="${d.id}">${icon("inbox")}${d.question}${icon("right")}</button>`)}
	${r?.summary && h`<h3>Result</h3><p class="prose">${r.summary}</p>`}
	${r?.findings?.map((f) => h`<p>${f}</p>`)}
	${!!r?.decisions?.length && h`<h3>Agent decisions</h3>${r.decisions.map((d) => h`<p>${d}</p>`)}`}
	${r?.preview && active(r) && h`<h3>${r.preview.label} · ${time(r.preview.time)}</h3><pre>${r.preview.text}</pre>`}
	${r && !r.workflow && action("trace", "View activity", "terminal", id)}
	${assignments.length > 0 && h`<h3>Assignments</h3>${runLinks(assignments)}`}
	${j && h`<h3>Task branch</h3>${j.id !== id && inspect(j.id, j.objective, "branch")}<pre>${j.branch}\n${j.commit ?? "Open"}</pre>${j.worktree && h`<p class="fine">${j.worktree.reason}</p><pre>${j.cwd}</pre>`}${j.id === id && s.work.filter((item) => item.job === j.id).map((item) => inspect(item.id, item.objective))}`}
	${
		delivery &&
		h`<h3>Delivery · ${title(delivery.stage)}</h3>
	<p>${delivery.number && h`<a class="link" href="https://github.com/${delivery.repository}/pull/${delivery.number}" target="_blank" rel="noopener noreferrer">PR #${delivery.number}</a> · `}${delivery.repository} → ${delivery.base}</p>
	${delivery.note && h`<p class="fine">${delivery.note}</p>`}${delivery.mergeCommit && h`<pre>${delivery.mergeCommit}</pre>`}`
	}
	${r?.worktree && h`<h3>Assignment workspace</h3><p>${r.worktree.reason}</p><pre>${r.worktree.path}</pre>`}\n ${!!r?.changedCount && h`<h3>${r.integrated ? "Accepted" : r.unused ? "Unused" : r.rejection ? "Rejected" : "Proposed"} patch</h3><pre>${r.rejection ?? ""}\n${r.changed?.join("\n")}</pre>`}
	${check && h`<h3>Last check · ${w?.stale || r?.verification?.stale ? "Stale" : check.passed ? "Passed" : "Failed"}</h3><pre>${check.command}</pre>`}
	${!r && j && s.operations.filter((o) => o.job === j.id).map((o) => h`<div class="row op">${title(o.action)} ${status(o.status)} ${!o.ended && action("cancel", "Cancel", "stop", o.id, "quiet")}</div>`)}
	${evidence(s, [w?.request, w?.evidence, check?.evidence, ...artifacts.map((a) => a.key)])}
	${r && active(r) && h`<form class="steering" data-form="message" data-key="${id}"><h3>Steer this agent</h3><textarea rows="2" data-draft="message-${id}" aria-label="Steering message" placeholder="Give a correction or new detail…"></textarea><button class="btn">Send guidance</button></form>`}
	${controls && action("cancel", r ? "Cancel assignment" : "Cancel task", "stop", id, "btn danger")}</div>`;
}
export function search(s: Snapshot, query: string) {
	const match = (...parts: (string | undefined)[]) =>
		parts.join(" ").toLowerCase().includes(query.trim().toLowerCase());
	return h`<h2 id="popup-title">Search session</h2><input type="search" id="query" placeholder="Tasks, agents, decisions, jobs or artifacts" aria-label="Search session" value="${query}">
	<div id="results">${s.decisions.filter((d) => match(d.id, d.question, d.answer)).map((d) => h`<button class="link-row" data-cmd="decision" data-key="${d.id}">${icon("inbox")}${d.question}</button>`)}
	${s.work.filter((w) => match(w.id, w.objective, w.workstream, w.schedulingNote)).map((w) => inspect(w.id, w.objective, "board"))}
	${runLinks(s.runs.filter((r) => match(r.profile, r.objective, r.id, r.model)))}
	${s.jobs.filter((j) => match(j.id, j.objective, j.branch)).map((j) => inspect(j.id, j.branch, "branch"))}
	${s.artifacts.filter((a) => match(a.key, a.title, a.kind)).map((a) => inspect(a.key, a.title, "file"))}</div>`;
}
