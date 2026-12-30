// Write tests, then try to get wrong code past them. Tests that wrong code can pass are no check at all.
import { Type } from "typebox";
import { isCheckFile } from "../../workspace/patches.ts";
import type { Outcome, WorkflowRun } from "../workflow.ts";
import { count, inconclusive, numbered, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxRounds = 3;
const written = Type.Object({
	command: Type.String({ pattern: "\\S", description: "Command that runs only these tests." }),
});
const sabotage = Type.Object({
	wrong: Type.Boolean({ description: "Whether the behavior is still wrong in your copy." }),
	how: Type.String({ description: "What is wrong, with an input that shows it." }),
});
const angles = [
	["Edge case", "Get an edge case, a boundary or an error path wrong."],
	["Special case", "Special-case the inputs the tests use, and leave the general behavior wrong."],
];

export const write_tests = {
	help: "No reliable check exists yet. Writes tests, then tries to get wrong code past them. Returns the tests as a patch, and a check for race or repair.",
	required: ["task"],
	optional: ["expect", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	appliesScope: true,
	async run(flow, { task, expect = "fail", scope, role }) {
		const problems: string[] = [];
		for (let round = 1; round <= maxRounds; round++) {
			flow.step(round === 1 ? "Writing the tests" : "Strengthening the tests");
			const author = await flow.agent({
				role,
				objective: `Write tests that pin down this behavior:\n${task}`,
				scope,
				constraints: [
					"Change only test files. Test behavior a user or caller can see, not how the code is built.",
					expect === "fail"
						? "The behavior is not built yet. The tests must fail now, and only because it is missing."
						: "The behavior exists. The tests must pass now.",
					...(problems.length
						? [
								"Improve any tests that are already in your workspace. Earlier versions had the problems shown below.",
							]
						: []),
				],
				evidence: numbered("Problem", problems),
				output: written,
			});
			const command = author.data?.command ?? "";
			const unusable = (await flaw(flow, author, command, expect, scope)) ?? (await flow.merge(author.id));
			if (unusable) {
				problems.push(unusable);
				await flow.discard(author.id, unusable);
				continue;
			}

			flow.step("Trying to get wrong code past them");
			const tries = await flow.parallel(angles, async ([label, angle]) => {
				const attempt = await flow.agent({
					role,
					label,
					objective: `Show that these tests are too weak. Change the code so that they pass while this behavior is still wrong:\n${task}`,
					constraints: [
						`The tests run with: ${command}`,
						angle,
						"Leave the tests alone. Nothing you change will be used. If you cannot do it, undo your edits and report wrong as false.",
					],
					output: sabotage,
				});
				const caught = await flow.problem(attempt, command);
				await flow.discard(attempt.id, "Deliberately wrong code, used only to test the tests.");
				return { ok: attempt.ok, hole: !caught && attempt.data?.wrong ? attempt.data.how : undefined };
			});
			const holes = tries.flatMap(({ hole }) => hole ?? []);
			if (holes.length) {
				problems.push(`Wrong code passes the tests:\n${holes.join("\n")}`);
				continue;
			}

			if (expect === "pass") await flow.verify(command);
			const now = expect === "pass" ? "passes" : "fails, as it should until the behavior exists";
			const ran = tries.filter(({ ok }) => ok).length;
			return {
				ok: true,
				summary: `Check: ${command}\nOn the current code it ${now}.${ran ? ` ${count(ran, "agent")} could not get wrong code past it.` : ""} Accept this patch before you use the check.`,
				findings: ran
					? []
					: ["Nobody finished trying wrong code against these tests, so their strength is unproven."],
			};
		}
		return { ok: false, summary: `No reliable tests after ${maxRounds} rounds. ${problems.at(-1)}` };
	},
} satisfies Workflow<"task">;

/** Why these tests cannot be used, before anyone tries to fool them. */
async function flaw(
	flow: WorkflowRun,
	author: Outcome,
	command: string,
	expect: "fail" | "pass",
	scope: string[] = [],
): Promise<string | undefined> {
	if (!author.ok) return author.summary;
	if (!author.changed.length) return "No test was added or changed.";
	const other = author.changed.filter((path) => !isCheckFile(path) && !scope.includes(path));
	if (other.length) return `Changed files that are not tests: ${other.join(", ")}`;
	const result = await flow.check(command, author.id);
	const output = tail(result.output);
	if (inconclusive(result)) return `The command cannot run, or never ends: ${command}\n${output}`;
	if (result.passed && expect === "fail") return "The tests already pass on the current code.";
	if (!result.passed && expect === "pass") return `The tests fail on the current code:\n${output}`;
}
