// Batch actionable events into one lead turn. Journal entries remain authoritative if a wake is interrupted.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Change, LEAD, openQuestion } from "../core/contracts.ts";
import type { SessionState } from "../core/state.ts";
import { brief, resultView, summarizeRun } from "../core/views.ts";

export function notifications(pi: ExtensionAPI, state: SessionState) {
	const pending = new Map<string, string>();
	const sent = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let busy = false;

	function schedule() {
		if (!busy && !closed && pending.size) timer ??= setTimeout(flush, 75);
	}

	function changed(change: Change) {
		if (closed) return;
		let key: string | undefined;
		// The lead already saw an awaited outcome in its own tool result.
		if (change.kind === "operation" && change.value.ended && !change.value.awaited) key = change.value.id;
		let id: string | undefined;
		if (change.kind === "operation") id = change.value.id;
		// Observers run after the reducer, so an update can be read as the complete current run.
		const run = change.kind === "run" ? change.value : change.kind === "runUpdate" ? state.run(change.id) : undefined;
		if (run?.parent === LEAD) {
			id = run.id;
			const question = openQuestion(run);
			if (question) key = question.id;
			else if (run.result && !run.delivered) key = run.id;
		}
		if (!key || !id || sent.has(key)) return;
		pending.set(key, id);
		schedule();
	}

	function flush() {
		timer = undefined;
		if (closed || busy) return;
		const runs = [];
		const operations = [];
		for (const [key, id] of pending) {
			const op = state.operations.get(id);
			if (op) operations.push({ ...op, summary: brief(op.summary ?? "", 900) });
			else {
				const run = state.run(id);
				if (run.delivered || (key !== run.id && openQuestion(run)?.id !== key)) continue;
				if ([...state.decisions.values()].some((d) => d.questions.some((q) => q.id === key))) continue;
				runs.push(summarizeRun(state, run));
			}
			sent.add(key);
		}
		pending.clear();
		if (!operations.length && !runs.length) return;
		pi.sendMessage(
			{
				customType: "factory.results",
				display: false,
				content:
					"Factory update. Resolve affected work or questions. Inspect IDs for evidence. " +
					JSON.stringify({ results: resultView(runs), operations }),
				details: { runs: runs.filter((r) => r.status !== "waiting").map((r) => r.id) },
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}
	return {
		changed,
		// Results arriving across a long lead turn should require at most one follow-up.
		started() {
			busy = true;
			clearTimeout(timer);
			timer = undefined;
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
