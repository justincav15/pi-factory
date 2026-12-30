// Fix, rerun and repeat until a command passes or two rounds in a row get no closer.
import { count, judged, lesson, numbered, printed, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxRounds = 8;
const complaint = /\b(errors?|fail(ed|ures?|ing|s)?|not ok|panic(ked)?|exceptions?)\b|[✖✗✘]/i;

/** A rough distance from passing. Compilers, linters and test runners all print a line per problem. */
export function problemLines(output: string) {
	return Math.max(1, output.split("\n").filter((line) => complaint.test(line)).length);
}

export const repair = {
	help: "A command keeps failing, such as type errors or a broken suite. Agents fix and rerun it until it passes or stops improving.",
	required: ["check"],
	optional: ["task", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	async run(flow, { check, task, role }) {
		flow.step("Running the check");
		let latest = await flow.verify(check);
		if (latest.passed) return { ok: true, summary: `${check} already passes. Nothing to repair.` };
		const before = problemLines(latest.output);
		let left = before;
		let merged = 0;
		/** Rounds since the last one that helped. */
		let misses: string[] = [];
		for (let round = 1; round <= maxRounds && misses.length < 2 && !latest.passed; round++) {
			flow.step(`Round ${round}, ${count(left, "failing line")} left`);
			const attempt = await flow.agent({
				role,
				label: `Round ${round}`,
				objective: `${task ? `${task}\n\n` : ""}Get this command to pass: ${check}`,
				constraints: [
					...judged(check),
					"Do not silence it with ignores, skips or deleted behavior. Fixing part of it is useful.",
				],
				evidence: [printed(check, latest.output), ...numbered("Attempt that did not help", misses)],
			});
			let problem = await flow.problem(attempt);
			if (!problem) {
				const result = await flow.check(check, attempt.id);
				const now = result.passed ? 0 : problemLines(result.output);
				// Never merge a round that leaves as much to fix as it found.
				problem = now < left ? await flow.merge(attempt.id) : "It got no closer to passing.";
				if (!problem) {
					latest = result;
					left = now;
					merged++;
					misses = [];
					continue;
				}
			}
			misses.push(lesson(attempt, problem));
			await flow.discard(attempt.id, problem);
		}
		if (!merged) return { ok: false, summary: `No round got ${check} closer to passing.`, findings: misses };
		const { passed, output } = await flow.verify(check);
		if (passed) return { ok: true, summary: `${check} passes after ${count(merged, "repair")}.` };
		return {
			ok: true,
			summary: `${check} still fails, with ${left} of ${count(before, "failing line")} left after ${count(merged, "repair")}.`,
			findings: [`Still failing:\n${tail(output)}`, ...misses],
		};
	},
} satisfies Workflow<"check">;
