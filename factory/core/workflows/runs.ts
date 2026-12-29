// Which runs work for a workflow, and what they have used. The limits and every view share these answers.
import { LEAD, type Run } from "../contracts.ts";
import type { SessionState } from "../state.ts";

/** Usage without a reported price still counts toward a limit, at ten cents per million tokens. */
const unpricedUsd = 0.1 / 1_000_000;

/** The workflow a run works for, however deep. Workflows never nest, so there is at most one. */
export function workflowFor(state: SessionState, run: Run): Run | undefined {
	for (let { parent } = run; parent !== LEAD; { parent } = state.run(parent))
		if (state.run(parent).assignment.workflow) return state.run(parent);
}

export function workflowWorkers(state: SessionState, id: string) {
	return [...state.runs.values()].filter((run) => workflowFor(state, run)?.id === id);
}

/** What one workflow has used, or every workflow in the session. Its own code costs nothing. */
export function workflowSpend(state: SessionState, id?: string) {
	let total = 0;
	for (const run of state.runs.values()) {
		const workflow = workflowFor(state, run);
		if (workflow && (!id || workflow.id === id)) total += run.cost || run.tokens * unpricedUsd;
	}
	return total;
}
