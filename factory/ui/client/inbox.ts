// Only explicit lead escalations reach this queue. Agent questions stay in the run inspector.
import { action, type Decision, date, fold, h, icon, inspect, pending, plural, type Snapshot } from "./common.ts";

export function inbox(s: Snapshot, selected: string, history: boolean, choices: Map<string, string>) {
	const open = pending(s);
	const priority = (d: Decision) => (s.work.some((w) => d.work.includes(w.id) && w.priority === "urgent") ? 1 : 0);
	const decisions = history
		? s.decisions.filter((d) => d.answer || d.dismissed).reverse()
		: open.sort((a, b) => priority(b) - priority(a) || a.created - b.created);
	const d = decisions.find((item) => item.id === selected) ?? decisions[0];
	return h`<div class="page-title"><h1>Decision inbox</h1><span class="count">${open.length}</span><div class="spacer"></div>
	<div class="segmented">${action("inbox", "Pending", undefined, "", history ? "" : "selected")}${action("resolved", "History", undefined, "", history ? "selected" : "")}</div></div>
	<div class="inbox-layout ${selected ? "reading" : ""}"><div class="queue" data-scroll="queue">${decisions.map(
		(
			item,
		) => h`<button class="request ${d.id === item.id ? "selected" : ""}" data-cmd="decision" data-key="${item.id}">
	<div class="row fine">${!history && h`<i class="dot waiting"></i>`}${history ? (item.answer ? "Answered" : "Dismissed") : priority(item) ? "Urgent" : "Product decision"}<small>${date(item.created)}</small></div>
	<strong>${item.question}</strong>
	<span>${item.answer ?? item.context ?? item.recommendation}</span>
	${item.work.length > 0 && h`<div class="fine">${icon("branch", 13)} ${plural(item.work.length, "linked task")}</div>`}
	</button>`,
	)}
	${!d && h`<p class="muted">${history ? "No past decisions" : "No pending decisions"}</p>`}</div>
	<section class="reading-pane" data-scroll="decision-${d?.id}">
	${d ? detail(s, d, choices.get(d.id) ?? "") : h`<div class="center-empty">${icon(history ? "history" : "done", 38)}<h2>${history ? "No decision history yet" : "You’re all caught up"}</h2><p>${history ? "Answered and dismissed decisions will appear here." : "The lead handles implementation details. Product tradeoffs and requests for permission will appear here."}</p>${action("board", "Back to board", "board")}</div>`}
	</section></div>`;
}
function detail(s: Snapshot, d: Decision, choice: string) {
	const choices = d.choices ?? d.options?.map((label) => ({ label, pros: "", cons: "" })) ?? [];
	const closed = d.answer || d.dismissed;
	const proof = d.supportingEvidence ?? [];
	const tasks = s.work.filter((w) => d.work.includes(w.id));
	const agents = d.questions.flatMap((q) => s.runs.find((r) => r.id === q.run && !r.work) ?? []);
	const affected = [...tasks, ...agents];
	// The reason belongs on the option it argues for. Without a matching option it stands on its own.
	const matched = choices.some((c) => c.label === d.recommendation);
	return h`<article class="decision">
	${action(closed ? "resolved" : "inbox", "All decisions", "back", "", "mobile-back quiet")}
	<div class="row meta">${icon("inbox", 17)} ${closed ? "Decision history" : "Needs your decision"} <span>·</span> ${date(d.created)}</div>
	<h2>${d.question}</h2>
	${d.context && h`<p class="context">${d.context}</p>`}
	${closed && h`<section class="recommend"><div>${icon("done")}<b>${d.answer ? "Your decision" : "Dismissed"}</b></div><p class="context">${d.answer}</p>${d.evidence && inspect(d.evidence, "View recorded answer", "file")}</section>`}
	${d.recommendation && !matched && h`<section class="recommend"><div>${icon("spark")}<b>Lead recommendation</b></div><h3>${d.recommendation}</h3>${d.rationale && h`<p>${d.rationale}</p>`}</section>`}
	<form data-form="answer" data-key="${d.id}">
	${
		choices.length > 0 &&
		h`<div class="row"><h3>${closed ? "The options" : "Compare options"}</h3><div class="spacer"></div>${choice && !closed && action("clear-choice", "Clear selection", undefined, d.id, "quiet")}</div><div class="choices">${choices.map(
			(c, i) => h`<label class="choice ${c.label === d.recommendation && "recommended"}">
		<div class="row">${!closed && h`<input type="radio" name="answer" value="${i}" ${choice === String(i) && "checked"}>`}<b>${c.label}</b>${c.label === d.recommendation && h`<small>${icon("spark", 13)} Recommended</small>`}</div>
		${c.pros && h`<div class="trade"><span class="positive">${icon("plus", 15)} Pro</span><span>${c.pros}</span></div>`}
		${c.cons && h`<div class="trade"><span class="negative">${icon("minus", 15)} Con</span><span>${c.cons}</span></div>`}
		${c.label === d.recommendation && d.rationale && h`<p class="why">${d.rationale}</p>`}
	</label>`,
		)}</div>`
	}
	<div class="folds">${
		proof.length > 0 &&
		fold(
			"decision-evidence",
			"Supporting evidence",
			plural(proof.length, "file"),
			proof.map((ref) => {
				const a = s.artifacts.find((item) => item.key === ref);
				return inspect(ref, a ? `${a.title}${a.stale.length ? " · inputs changed" : ""}` : ref, "file");
			}),
		)
	}
	${
		affected.length > 0 &&
		fold(
			"decision-work",
			"Affected work",
			affected.length > 1 ? plural(affected.length, "item") : affected[0].objective,
			affected.map((item) => inspect(item.id, item.objective)),
		)
	}</div>
	${
		!closed &&
		h`<div class="decision-action">
	<textarea rows="1" aria-label="Your answer or note" data-draft="answer-${d.id}" placeholder="${choice ? "Add an optional note for the lead…" : "Write your own answer…"}"></textarea>
	<button class="btn primary">Send decision ${icon("arrow", 16)}</button></div>`
	}
	</form></article>`;
}
