// Fix, rerun and repeat until a command passes or two rounds in a row get no closer.
import { count, judged, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxRounds = 8;
const problem = /\b(errors?|fail(ed|ures?|ing|s)?|not ok|panic(ked)?|exceptions?)\b|[✖✗✘]/i;

/** A rough distance from passing. Compilers, linters and test runners all print a line per problem. */
export function problemLines(output: string) {
	return Math.max(1, output.split("\n").filter((line) => problem.test(line)).length);
}

export const repair = {
	help: "A command keeps failing, such as type errors or a broken suite. Workers fix and rerun it until it passes or two rounds make no progress.",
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
		let stale = 0;
		let misses: string[] = [];
		for (let round = 1; round <= maxRounds && stale < 2 && !latest.passed; round++) {
			flow.step(`Round ${round}, ${count(left, "failing line")} left`);
			const attempt = await flow.agent({
				role,
				objective: `${task ? `${task}\n\n` : ""}Get this command to pass: ${check}`,
				constraints: [
					...judged(check),
					"Do not silence it with ignores, skips or deleted behavior. Fixing part of it is useful.",
					`It prints:\n${tail(latest.output, 6000)}`,
					...misses,
				],
			});
			const invalid = await flow.problem(attempt);
			const result = invalid ? undefined : await flow.check(check, attempt.id);
			const now = result?.passed ? 0 : result ? problemLines(result.output) : left;
			// Never merge a round that leaves more to fix than it found.
			const conflict = result && now < left ? await flow.merge(attempt.id) : "It got no closer to passing.";
			if (result && !conflict) {
				latest = result;
				left = now;
				merged++;
				stale = 0;
				misses = [];
				continue;
			}
			stale++;
			misses.push(`This did not help: ${tail(attempt.summary, 400)}\n${invalid ?? conflict}`);
			await flow.discard(attempt.id, "It got no closer to passing.");
		}
		if (!merged) return { ok: false, summary: `No round got ${check} closer to passing.`, findings: misses };
		flow.step("Recording the check");
		const { passed, output } = await flow.verify(check);
		return passed
			? { ok: true, summary: `${check} passes after ${count(merged, "repair")}.` }
			: {
					ok: true,
					summary: `${check} still fails, with ${left} of ${count(before, "failing line")} left after ${count(merged, "repair")}.`,
					findings: [`Still failing:\n${tail(output)}`, ...misses],
				};
	},
} satisfies Workflow<"check">;
