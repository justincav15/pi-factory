// Several workers try the same task. The first patch the harness sees pass wins.
import type { Outcome } from "../workflow.ts";
import { inTurn, judged, lesson, numbered, printed } from "./common.ts";
import type { Workflow } from "./define.ts";

/** Workers on one model tend to repeat each other's mistakes. A different first move spreads them out. */
const openings = [
	"Take the most direct route you can justify.",
	"Trace the failing check back to its cause before you edit anything.",
	"Write down two possible causes or designs. Rule one out with evidence, then build the other.",
	"Find code in this repository that already solves something similar, and start from it.",
	"Look for the smallest change that fixes the cause.",
];

export const race = {
	help: "One hard task with a check that fails now. Several agents try it and the first patch to pass wins. If none pass, a second round learns from the failures.",
	required: ["task", "check"],
	optional: ["attempts", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	async run(flow, { task, check, attempts = 3, role }) {
		flow.step("Checking the starting point");
		const before = await flow.check(check);
		if (before.passed)
			return {
				ok: false,
				summary: `${check} already passes, so it cannot tell a right patch from a wrong one. Use a check that fails now, or run write_tests to make one.`,
			};

		const tried: Outcome[] = [];
		const failures: string[] = [];
		const judge = inTurn();
		for (const round of [0, 1]) {
			flow.step(round ? "Trying again with the failures attached" : `Trying ${attempts} ways`);
			const evidence = [printed(check, before.output), ...numbered("Failed attempt", failures)];
			const lessons = failures.length ? ["Earlier attempts failed, as shown below. Do not repeat them."] : [];
			const stop = new AbortController();
			let winner: Outcome | undefined;
			await flow.parallel(Array.from({ length: attempts }), async (_, i) => {
				const opening = openings[(round * attempts + i) % openings.length];
				const constraints = [...judged(check), opening, ...lessons];
				const label = `Attempt ${round * attempts + i + 1}`;
				const attempt = await flow.agent({ role, label, objective: task, constraints, evidence }, stop.signal);
				tried.push(attempt);
				// Judge one at a time, so an attempt that finishes second never costs another check.
				await judge(async () => {
					if (winner) return;
					const problem = await flow.problem(attempt, check);
					if (problem) {
						failures.push(lesson(attempt, problem));
						await flow.discard(attempt.id, problem);
					} else {
						winner = attempt;
						stop.abort();
					}
				});
			});
			if (!winner) continue;

			const { id, summary, findings } = winner;
			for (const other of tried)
				if (other.id !== id) await flow.discard(other.id, "Another attempt passed the check first.");
			const conflict = await flow.merge(id);
			if (conflict) return { ok: false, summary: `The winning patch did not apply. ${conflict}` };
			await flow.verify(check);
			const unneeded = tried.length - failures.length - 1;
			return {
				ok: true,
				summary: `${summary}\n\nPassed ${check}. Other attempts: ${failures.length} failed, ${unneeded} not needed.`,
				findings,
			};
		}
		return {
			ok: false,
			summary: `No attempt passed ${check}. Reconsider the task, the check or the role before trying again.`,
			findings: failures,
		};
	},
} satisfies Workflow<"task" | "check">;
