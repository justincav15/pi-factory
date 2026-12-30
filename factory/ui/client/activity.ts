// Show how the session is going at a glance. Each task's agents and the other measures open on request.
import {
	action,
	active,
	bot,
	date,
	duration,
	fold,
	h,
	money,
	num,
	type Run,
	type Snapshot,
	standing,
	status,
	tally,
	title,
} from "./common.ts";
import { headlines, measures } from "./performance.ts";

function chart(s: Snapshot) {
	const start = s.series.at(0)?.time ?? Date.now();
	const end = Math.max(start + 1, s.runs.some(active) ? Date.now() : (s.series.at(-1)?.time ?? start));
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
	const now = (name: string) => s.runs.filter((r) => r.status === name).length;
	return h`<section class="chart"><div class="row"><h2>Concurrent agents</h2><small>${now("running")} running · ${now("queued")} queued · ${s.peak} peak${s.limit ? ` · ${s.limit} slots` : ""}</small></div><svg viewBox="0 0 800 88" preserveAspectRatio="none" role="img" aria-label="Peak concurrent agents per interval">${bars}</svg><div class="row fine">${date(start)}<div class="spacer"></div>${date(end)}</div></section>`;
}

function row(r: Run) {
	return h`<button class="run-row" data-cmd="inspect" data-key="${r.id}">${bot(r.profile)}<span>${r.objective}<small>${title(r.profile)}${!r.workflow && ` · ${r.model}`}</small></span>${status(standing(r))}<small>${duration(r.elapsedMs)}</small><small>${num(r.tokens)} tokens</small><small>${money(r.cost, r.priced)}</small></button>`;
}

export function activity(s: Snapshot, filter: string) {
	const states = [...new Set(s.runs.map(standing))];
	const shown = s.runs.filter((r) => !filter || standing(r) === filter);
	const names = new Map(s.work.map((w) => [w.id, w.objective]));
	const busy = (runs: Run[]) => runs.some(active);
	const latest = (runs: Run[]) => Math.max(...runs.map((r) => r.started));
	const tasks = [...Map.groupBy(shown, (r) => r.work ?? "")].sort(
		([, a], [, b]) => Number(busy(b)) - Number(busy(a)) || latest(b) - latest(a),
	);
	return h`<div class="page-title"><h1>Activity</h1><span class="fine">Current chat</span><div class="spacer"></div>${action("metrics", "Export JSON", "download")}</div><div class="scroll-pad" data-scroll="activity">
	${headlines(s)}
	${chart(s)}
	<div class="row runs-head"><h2>Agents by task</h2><small>${filter ? `${shown.length} of ${s.runs.length}` : s.runs.length}</small><div class="spacer"></div><select id="filter" aria-label="Agent status"><option value="">All statuses</option>${states.map((name) => h`<option value="${name}" ${filter === name && "selected"}>${title(name)}</option>`)}</select></div>
	${tasks.map(([id, runs]) => {
		const cost = runs.reduce((sum, r) => sum + r.cost, 0);
		const hint = h`${tally(runs)} · ${money(
			cost,
			runs.every((r) => r.priced),
		)}`;
		return fold(`runs-${id}`, names.get(id) ?? "Not part of a task", hint, [...runs].reverse().map(row), !!filter);
	})}
	${!shown.length && h`<p>${s.runs.length ? "No agent has this status." : "No agents have run yet."}</p>`}
	${measures(s)}
	</div>`;
}
