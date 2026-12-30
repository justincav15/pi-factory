// Deliver actionable events to an idle lead, optionally grouping routine successes by dispatch.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Change, LEAD, openQuestion, type Run } from "../core/contracts.ts";
import type { SessionState } from "../core/state.ts";
import { brief, needsAttention, resultView, summarizeRun } from "../core/views.ts";
import { blockers } from "../core/work.ts";

const coalesceMs = 75;
const maxHoldMs = 30_000;

function heldBatches(state: SessionState, pending: Map<string, string>) {
	const active = new Set<string>();
	const urgent = new Set<string>();
	for (const run of state.children(LEAD)) {
		if (!run.batch || run.notify !== "batch") continue;
		if (!run.result) {
			active.add(run.batch);
			if (openQuestion(run) || (run.work && blockers(state, state.item(run.work)).length)) urgent.add(run.batch);
		} else if (pending.has(run.id) && needsAttention(summarizeRun(state, run))) urgent.add(run.batch);
	}
	for (const batch of urgent) active.delete(batch);
	return active;
}

export function notifications(pi: ExtensionAPI, state: SessionState) {
	const pending = new Map<string, string>();
	const sent = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let scheduled = Infinity;
	let closed = false;
	let busy = false;

	function schedule(delay = coalesceMs) {
		if (busy || closed || !pending.size) return;
		const due = Date.now() + delay;
		if (scheduled <= due) return;
		clearTimeout(timer);
		scheduled = due;
		timer = setTimeout(flush, delay);
	}

	function enqueue(key: string, id: string) {
		if (sent.has(key)) return;
		pending.set(key, id);
		schedule();
	}

	function changed(change: Change) {
		if (closed) return;
		if (change.kind === "operation" && change.value.ended && !change.value.awaited)
			enqueue(change.value.id, change.value.id);
		if (change.kind === "work" || change.kind === "decision" || change.kind === "artifact") schedule();
		const run = change.kind === "run" ? change.value : change.kind === "runUpdate" ? state.run(change.id) : undefined;
		if (run?.parent !== LEAD) return;
		const question = openQuestion(run);
		if (question?.id) enqueue(question.id, run.id);
		else if (run.result && !run.delivered) enqueue(run.id, run.id);
		else if (run.result) schedule();
	}

	function current(run: Run, key: string) {
		if (run.delivered) return false;
		if (key === run.id) return !!run.result;
		return (
			openQuestion(run)?.id === key &&
			![...state.decisions.values()].some((d) => d.questions.some((q) => q.id === key))
		);
	}

	function flush() {
		scheduled = Infinity;
		if (closed || busy) return;
		const runs = [];
		const operations = [];
		const held = heldBatches(state, pending);
		const now = Date.now();
		// The oldest undelivered success bounds the wait for its entire group.
		const deadlines = new Map<string, number>();
		for (const [key, id] of pending) {
			const run = state.runs.get(id);
			if (run?.batch && held.has(run.batch) && key === id && current(run, key))
				deadlines.set(run.batch, Math.min(deadlines.get(run.batch) ?? Infinity, (run.ended ?? now) + maxHoldMs));
		}
		for (const [key, id] of pending) {
			const op = state.operations.get(id);
			if (op) operations.push({ ...op, summary: brief(op.summary ?? "", 900) });
			else {
				const run = state.run(id);
				if (!current(run, key)) {
					pending.delete(key);
					continue;
				}
				const deadline = run.batch && deadlines.get(run.batch);
				if (deadline && deadline > now) {
					schedule(deadline - now);
					continue;
				}
				runs.push(summarizeRun(state, run));
			}
			pending.delete(key);
			sent.add(key);
		}
		if (!operations.length && !runs.length) return;
		pi.sendMessage(
			{
				customType: "factory.results",
				display: false,
				content:
					"Factory update. Answer questions first, then deal with the results. Use inspect with an ID for the full evidence. " +
					JSON.stringify({ results: resultView(runs), operations }),
				details: {
					runs: runs.filter((r) => r.status !== "waiting").map((r) => r.id),
					questions: runs.flatMap((r) => r.question?.id ?? []),
					operations: operations.map((o) => o.id),
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}
	return {
		changed,
		started() {
			busy = true;
			clearTimeout(timer);
			scheduled = Infinity;
		},
		settled() {
			busy = false;
			schedule();
		},
		delivered(details: unknown) {
			if (closed || !details || typeof details !== "object" || !("runs" in details) || !Array.isArray(details.runs))
				return;
			for (const id of details.runs) {
				const run = state.runs.get(id);
				if (run?.parent === LEAD && run.result && !run.delivered) state.updateRun(id, { delivered: true });
			}
		},
		close() {
			closed = true;
			clearTimeout(timer);
			pending.clear();
		},
	};
}
