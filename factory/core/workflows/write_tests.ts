// Write tests, then try to get wrong code past them. Tests that wrong code can pass are no check at all.
import { Type } from "typebox";
import { isCheckFile } from "../../workspace/patches.ts";
import type { Outcome, WorkflowRun } from "../workflow.ts";
import { count, tail, unrunnable } from "./common.ts";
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
	"Get an edge case, a boundary or an error path wrong.",
	"Special-case the inputs the tests use, and leave the general behavior wrong.",
];

export const write_tests = {
	help: "There is no reliable check yet. A worker writes tests, then others try to get wrong code past them. Returns a tests-only patch and the command to use as a check for race or repair.",
	required: ["task"],
	optional: ["expect", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	appliesScope: true,
	async run(flow, { task, expect = "fail", scope, role }) {
		let feedback: string[] = [];
		let problem = "";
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
					...feedback,
				],
				output: written,
			});
			const command = author.data?.command ?? "";
			problem = await unusable(flow, author, command, expect, scope);
			if (!problem) problem = (await flow.merge(author.id)) ?? "";
			if (problem) {
				await flow.discard(author.id, "The tests were not usable.");
				feedback = [`An earlier version had this problem:\n${problem}`];
				continue;
			}

			flow.step("Trying to get wrong code past them");
			const tries = await flow.parallel(angles, async (angle) => {
				const attempt = await flow.agent({
					role,
					objective: `Show that these tests are too weak. Change the code so that they pass while this behavior is still wrong:\n${task}`,
					constraints: [
						`The tests run with: ${command}`,
						angle,
						"Leave the tests alone. Your change is thrown away. If you cannot do it, undo your edits and report wrong as false.",
					],
					output: sabotage,
				});
				const caught = await flow.problem(attempt, command);
				await flow.discard(attempt.id, "Deliberately wrong code, used only to test the tests.");
				return { ok: attempt.ok, hole: !caught && attempt.data?.wrong ? attempt.data.how : undefined };
			});
			const holes = tries.flatMap(({ hole }) => hole ?? []);
			if (!holes.length) {
				if (expect === "pass") await flow.verify(command);
				const ran = tries.filter(({ ok }) => ok).length;
				return {
					ok: true,
					summary: `Check: ${command}\nIt ${expect === "fail" ? "fails on the current code, as it should until the behavior exists" : "passes on the current code"}. ${ran ? `${count(ran, "worker")} could not get wrong code past it.` : ""}`,
					findings: ran
						? []
						: ["No worker finished trying wrong code against these tests, so their strength is unproven."],
				};
			}
			problem = `Wrong code passes these tests:\n${holes.join("\n")}`;
			feedback = [`${problem}\nThe current tests are in your workspace. Strengthen them so that this fails.`];
		}
		return { ok: false, summary: `No reliable tests after ${maxRounds} rounds. ${problem}`, findings: [problem] };
	},
} satisfies Workflow<"task">;

async function unusable(
	flow: WorkflowRun,
	author: Outcome,
	command: string,
	expect: "fail" | "pass",
	scope: string[] = [],
) {
	if (!author.ok) return author.summary;
	if (!author.changed.length) return "No test was written.";
	const other = author.changed.filter((path) => !isCheckFile(path) && !scope.includes(path));
	if (other.length) return `Changed files that are not tests: ${other.join(", ")}`;
	const { passed, exitCode, output } = await flow.check(command, author.id);
	if (unrunnable(exitCode)) return `The command cannot run: ${command}\n${tail(output)}`;
	if (passed === (expect === "pass")) return "";
	return passed
		? "The tests already pass on the current code."
		: `The tests fail on the current code:\n${tail(output)}`;
}
