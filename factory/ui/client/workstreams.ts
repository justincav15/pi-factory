// Group the current snapshot once. Search, folds and ordering only affect the operator's view.
import { active, type Decision, pending, type Run, type Snapshot, title, type Work } from "./common.ts";

export const lanes = [
	["To do", "todo"],
	["Working", "working"],
	["Checking", "checking"],
	["Needs you", "inbox"],
	["Done", "done"],
] as const;

export const streamFilters = [
	["", "All streams"],
	["active", "Active"],
	["decision", "Needs you"],
	["blocked", "Blocked"],
	["completed", "Completed"],
] as const;

type Lane = 0 | 1 | 2 | 3 | 4;
export interface BoardItem {
	id: string;
	lane: Lane;
	work?: Work;
	job?: string;
	decision?: Decision;
	runs: Run[];
	/** When it finished, for ordering the Done lane. */
	ended: number;
}
/** Finished cards a stream shows before the rest fold away. */
export const doneShown = 3;

function dependencies(s: Snapshot) {
	const decisions = new Map<string, Decision>();
	for (const d of pending(s)) for (const id of d.work) if (!decisions.has(id)) decisions.set(id, d);
	const checking = new Set(
		s.operations
			.filter((op) => !op.ended && ["verify", "accept", "finish", "deliver"].includes(op.action))
			.map((op) => op.job),
	);
	const deliveries = new Map<string, NonNullable<Job["delivery"]>>();
	for (const job of s.jobs) {
		const delivery = undelivered(job);
		if (delivery) deliveries.set(job.id, delivery);
	}
	return { decisions, checking, deliveries };
}

/** Committed work that is still on its way or stuck. A pull request left for the user to merge has arrived. */
export function undelivered({ commit, delivery }: Job) {
	if (!commit || !delivery || delivery.stage === "merged") return;
	return delivery.mode === "pr" && delivery.stage === "open" ? undefined : delivery;
}

export function laneFor(s: Snapshot, w: Work, runs: Run[], index = dependencies(s)): Lane {
	if (w.status === "done") return w.job && index.deliveries.has(w.job) ? 2 : 4;
	if (index.decisions.has(w.id)) return 3;
	if (w.phase === "blocked" || w.status === "deferred") return 0;
	if (
		w.phase === "review" ||
		(w.job && index.checking.has(w.job)) ||
		runs.some((r) => r.status === "running" && r.review)
	)
		return 2;
	return runs.some((r) => r.status === "running" || r.status === "waiting") ? 1 : 0;
}

export function changedInputs(r: Run) {
	return r.stale.length > 0 && (active(r) || (!!r.patchRef && !r.integrated && !r.rejection));
}

const priority = { urgent: 0, normal: 1, low: 2 };
type Job = Snapshot["jobs"][number];
function stream(key: string, items: BoardItem[], jobsById: Map<string, Job>) {
	const jobIds = new Set(items.flatMap((i) => i.job ?? []));
	const jobs = [...jobIds].map((id) => jobsById.get(id)).filter((j) => !!j);
	const name = items[0].work?.workstream ?? jobs[0]?.objective ?? "General";
	const counts = lanes.map(() => 0);
	const teams = new Set<string>();
	const words = [
		name,
		...jobs.flatMap((j) => [
			j.branch,
			j.objective,
			j.id,
			j.delivery?.stage ?? "",
			j.delivery?.number ? `#${j.delivery.number}` : "",
		]),
	];
	for (const { id, lane, work, runs, decision } of items) {
		counts[lane]++;
		words.push(id, work?.objective ?? "", work?.schedulingNote ?? "", decision?.question ?? "");
		for (const r of runs) {
			teams.add(r.team ?? "Engineering");
			words.push(r.id, r.objective, r.profile, title(r.profile), r.model);
		}
	}
	const open = items.filter((i) => i.lane !== 4);
	const urgent = open.some((i) => i.work?.priority === "urgent");
	const blocked = open.filter(
		(i) => i.work?.blocked.some((k) => k.startsWith("work-")) || (!i.decision && i.work?.phase === "blocked"),
	).length;
	const deferred = open.filter((i) => i.work?.status === "deferred").length;
	const stale = open.some((i) => i.runs.some(changedInputs));
	const overlap = open.some((i) => i.runs.some((r) => r.overlaps.length));
	const stalled = jobs.filter((j) => j.commit && j.delivery?.stage === "blocked");
	const flags = {
		decision: counts[3] > 0,
		active: open.some((i) => i.lane === 1 || (i.lane === 2 && !stalled.some((j) => j.id === i.job))),
		blocked: blocked > 0 || stalled.length > 0,
		completed: !open.length,
	};
	const rank = flags.decision ? 0 : urgent ? 1 : flags.active ? 2 : flags.completed ? 4 : 3;
	items.sort((a, b) => priority[a.work?.priority ?? "normal"] - priority[b.work?.priority ?? "normal"]);
	return {
		key,
		name,
		items,
		jobs,
		counts,
		flags,
		urgent,
		stale,
		overlap,
		blocked,
		deferred,
		rank,
		teams,
		search: words.join(" ").toLowerCase(),
	};
}
export type Stream = ReturnType<typeof stream>;

export function indexBoard(s: Snapshot) {
	const index = dependencies(s);
	const byWork = Map.groupBy(s.runs, (r) => r.work);
	const jobs = new Map(s.jobs.map((j) => [j.id, j]));
	const work = new Map(s.work.map((w) => [w.id, w]));
	const items: BoardItem[] = [];
	for (const w of s.work) {
		if (w.status === "cancelled") continue;
		const runs = byWork.get(w.id) ?? [];
		items.push({
			id: w.id,
			work: w,
			job: w.job,
			runs,
			decision: index.decisions.get(w.id),
			lane: laneFor(s, w, runs, index),
			ended: w.updated,
		});
	}
	// Standalone subtrees share one card, including when its owner forwards a decision.
	const unbound = byWork.get(undefined) ?? [];
	const descendants = Map.groupBy(unbound, (r) => r.parent);
	const unboundById = new Map(unbound.map((r) => [r.id, r]));
	function subtree(root: Run) {
		const runs = [root];
		for (const run of runs) runs.push(...(descendants.get(run.id) ?? []));
		return runs;
	}
	const forwarded = new Set<string>();
	for (const decision of pending(s)) {
		if (decision.work.length) continue;
		for (const q of decision.questions) forwarded.add(q.run);
		const runs = decision.questions.flatMap((q) => {
			const root = unboundById.get(q.run);
			return root ? subtree(root) : [];
		});
		items.push({ id: decision.id, decision, lane: 3, runs, ended: 0 });
	}
	for (const r of unbound) {
		if (r.parent !== "lead" || forwarded.has(r.id)) continue;
		const lane =
			r.status === "completed"
				? 4
				: r.status === "running" && r.review
					? 2
					: active(r) && r.status !== "queued"
						? 1
						: 0;
		items.push({ id: r.id, job: r.job, lane, runs: subtree(r), ended: r.ended ?? 0 });
	}
	const groups = Map.groupBy(items, (i) =>
		i.work?.workstream ? `named:${i.work.workstream}` : i.job ? `job:${i.job}` : "general",
	);
	// Stable sort preserves creation order within each priority band during live updates.
	const rows = [...groups].map(([key, group]) => stream(key, group, jobs)).sort((a, b) => a.rank - b.rank);
	const compact = rows.filter((r) => !r.flags.completed).length > 5;
	const targets = new Map<string, { row: Stream; card: string }>();
	for (const row of rows) {
		for (const job of row.jobs) if (!targets.has(job.id)) targets.set(job.id, { row, card: job.id });
		for (const item of row.items) {
			const target = { row, card: item.id };
			targets.set(item.id, target);
			for (const r of item.runs) targets.set(r.id, target);
			if (item.decision)
				for (const q of item.decision.questions) if (!targets.has(q.run)) targets.set(q.run, target);
		}
	}
	return { rows, compact, work, targets, deliveries: index.deliveries, total: items.length };
}
export type BoardIndex = ReturnType<typeof indexBoard>;

export class BoardState {
	team = "";
	query = "";
	filter = "";
	activity = false;
	readonly expanded = new Map<string, boolean>();
	/** Streams that show every finished card. */
	readonly allDone = new Set<string>();
	private snapshot?: Snapshot;
	private index?: BoardIndex;

	read(s: Snapshot) {
		if (!this.index || this.snapshot !== s) {
			this.index = indexBoard(s);
			this.snapshot = s;
		}
		return this.index;
	}

	isOpen(index: BoardIndex, row: Stream) {
		return this.expanded.get(row.key) ?? (!index.compact && (!row.flags.completed || index.rows.length === 1));
	}

	visible(index: BoardIndex) {
		const query = this.query.trim().toLowerCase();
		const filter = streamFilters.find(([key]) => key === this.filter)?.[0];
		return index.rows.filter(
			(r) => (!this.team || r.teams.has(this.team)) && (!filter || r.flags[filter]) && r.search.includes(query),
		);
	}

	/** Newest first. A search shows them all, because the match may be an old one. */
	finished(row: Stream) {
		const done = row.items.filter((item) => item.lane === 4).reverse();
		done.sort((a, b) => b.ended - a.ended);
		return this.query || this.allDone.has(row.key) ? done : done.slice(0, doneShown);
	}

	clear() {
		this.team = this.query = this.filter = "";
	}

	reveal(index: BoardIndex, id: string) {
		const target = index.targets.get(id);
		if (!target) return;
		if (!this.visible(index).includes(target.row)) this.clear();
		this.expanded.set(target.row.key, true);
		// A finished card can sit behind the newest few.
		const done = target.row.items.find((item) => item.id === target.card)?.lane === 4;
		if (done && !this.finished(target.row).some((item) => item.id === target.card)) this.allDone.add(target.row.key);
		return target;
	}
}
