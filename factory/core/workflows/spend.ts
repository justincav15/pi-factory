// What workflows have used. The limits and the views read the same totals.
import type { Run } from "../contracts.ts";
import type { SessionState } from "../state.ts";

/** Usage without a reported price still counts toward a limit, at ten cents per million tokens. */
const unpricedUsd = 0.1 / 1_000_000;

/** One workflow and everything under it, or the runs of every workflow in the session. */
export function workflowRuns(state: SessionState, id?: string): Run[] {
	const inside = new Set<string>();
	const runs: Run[] = [];
	// Runs are recorded parent first.
	for (const run of state.runs.values()) {
		const root = id ? run.id === id : run.assignment.workflow !== undefined;
		if (!root && !inside.has(run.parent)) continue;
		inside.add(run.id);
		runs.push(run);
	}
	return runs;
}

export function workflowSpend(state: SessionState, id?: string) {
	return workflowRuns(state, id).reduce((total, run) => total + (run.cost || run.tokens * unpricedUsd), 0);
}
