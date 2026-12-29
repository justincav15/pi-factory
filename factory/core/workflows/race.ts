// Several workers try the same task. The first patch the harness sees pass wins.
import type { Outcome } from "../workflow.ts";
import { judged, tail } from "./common.ts";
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
	help: "One hard task with a check that fails now. Several workers try it, the first patch to pass wins and the rest stop. If none pass, a second round sees the failures.",
	required: ["task", "check"],
	optional: ["attempts", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	async run(flow, { task, check, attempts = 3, role }) {
		flow.step("Checking the starting point");
		if ((await flow.check(check)).passed)
			return {
				ok: false,
				summary: `${check} already passes, so it cannot tell a right patch from a wrong one. Use a check that fails now, or run write_tests to make one.`,
			};

		const tried: Outcome[] = [];
		const failures: Failure[] = [];
		for (const round of [0, 1]) {
			flow.step(round ? "Trying again with the failures attached" : `Trying ${attempts} ways`);
			const lessons = failures.length ? [`Earlier attempts failed. Do not repeat them.\n\n${report(failures)}`] : [];
			const stop = new AbortController();
			let winner: Outcome | undefined;
			let deciding = Promise.resolve();
			await flow.parallel(Array.from({ length: attempts }), async (_, i) => {
				const opening = openings[(round * attempts + i) % openings.length];
				const constraints = [...judged(check), opening, ...lessons];
				const attempt = await flow.agent({ role, objective: task, constraints }, stop.signal);
				tried.push(attempt);
				// Judge one at a time, so an attempt that finishes second never costs another check.
				deciding = deciding.then(async () => {
					if (winner) return;
					const problem = await flow.problem(attempt, check);
					if (problem) failures.push({ summary: tail(attempt.summary, 400), problem });
					else {
						winner = attempt;
						stop.abort();
					}
				});
				await deciding;
			});
			if (!winner) continue;

			const { id, summary, findings } = winner;
			for (const other of tried)
				if (other.id !== id) await flow.discard(other.id, "Another attempt passed the check.");
			const conflict = await flow.merge(id);
			if (conflict) return { ok: false, summary: `The winning patch did not apply. ${conflict}` };
			flow.step("Recording the check");
			await flow.verify(check);
			return {
				ok: true,
				summary: `${summary}\n\nPassed ${check}. Other attempts: ${failures.length} failed, ${tried.length - failures.length - 1} not needed.`,
				findings,
				// The first line names the saved output, which has the rest.
				decisions: failures.map(
					({ summary, problem }) => `Failed attempt: ${summary} ${problem.split("\n", 1)[0]}`,
				),
			};
		}
		return {
			ok: false,
			summary: `No attempt passed ${check}. Reconsider the task, the check or the role before trying again.`,
			findings: failures.map((failure) => report([failure])),
		};
	},
} satisfies Workflow<"task" | "check">;

interface Failure {
	summary: string;
	problem: string;
}

function report(failures: Failure[]) {
	return failures.map(({ summary, problem }) => `${summary}\n${problem}`).join("\n\n");
}
