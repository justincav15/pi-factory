// Wording and small helpers that several workflows share.
import { Type } from "typebox";
import type { Evidence } from "../contracts.ts";
import type { CheckOutcome } from "../jobs.ts";
import { brief } from "../views.ts";
import type { Outcome, WorkflowRun } from "../workflow.ts";

/** How much of a failing command's output a worker gets. */
export const outputShown = 6000;

/** The end of a long output, where test runners put their failures. */
export function tail(text: string, limit = 1500) {
	const trimmed = text.trim();
	return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
}

export function count(number: number, noun: string) {
	return `${number} ${noun}${number === 1 ? "" : "s"}`;
}

/** Run tasks one at a time, in the order they arrive. A task that fails does not stop the next. */
export function inTurn() {
	let last: Promise<unknown> = Promise.resolve();
	return <T>(task: () => Promise<T>): Promise<T> => {
		const result = last.then(task);
		last = result.catch(() => {});
		return result;
	};
}

/** What a worker needs to know when a command will judge its work. */
export function judged(check: string) {
	return [
		`The harness will judge your result with this command. Run it before you submit: ${check}`,
		"Fix the cause. Leave tests, check settings and that command unchanged, and describe any test you would add.",
	];
}

export function printed(command: string, output: string, limit = outputShown): Evidence {
	return { label: `Output of ${command}`, text: tail(output, limit) || "(no output)" };
}

export function numbered(label: string, texts: readonly string[]): Evidence[] {
	return texts.map((text, i) => ({ label: `${label} ${i + 1}`, text }));
}

/** What an attempt did and why it was not kept, for the next worker to learn from. */
export function lesson({ ok, summary }: Outcome, problem: string) {
	// A worker that gave up has its reason as the problem already.
	return ok ? `${brief(summary, 400)}\n${problem}` : problem;
}

/** Check the combined work. One worker may repair a failure before the lead hears of it. */
export async function checkCombined(
	flow: WorkflowRun,
	{ check, role, objective }: { check: string; role: string; objective: string },
) {
	flow.step("Checking the combined work");
	const result = await flow.verify(check);
	if (result.passed) return result;
	flow.step("Repairing the combined work");
	const evidence = [printed(check, result.output)];
	const fix = await flow.agent({ role, objective, constraints: judged(check), evidence });
	if ((await flow.problem(fix)) || (await flow.merge(fix.id))) return result;
	return flow.verify(check);
}

/** A second worker's view of a claim. Finding a reason to drop it is as useful as confirming it. */
export const verdict = Type.Object({
	real: Type.Boolean({ description: "False if you found a reason to drop it." }),
	reason: Type.String({ description: "The evidence that decided it." }),
});

/** The shell could not run the command, or it was stopped before it ended. Neither says anything about the work. */
export function inconclusive({ exitCode, killed }: CheckOutcome) {
	return killed || exitCode === 126 || exitCode === 127;
}
