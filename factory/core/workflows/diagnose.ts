// Collect possible causes from different evidence, then test each one in its own copy.
import { Type } from "typebox";
import type { Evidence } from "../contracts.ts";
import { count, printed } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxTested = 6;
const causes = Type.Object({
	causes: Type.Array(
		Type.Object({
			cause: Type.String({ pattern: "\\S" }),
			evidence: Type.String(),
			experiment: Type.String({ description: "What would happen if this were not the cause." }),
		}),
	),
});
const trial = Type.Object({
	verdict: Type.Enum(["confirmed", "ruled_out", "unclear"] as const, { type: "string" }),
	evidence: Type.String({ description: "What you ran and what it showed." }),
});
const sources = [
	["Code", "Read the failing code path and everything it calls."],
	["History", "Look at what changed recently, using git log, git blame and git diff."],
	["Surroundings", "Look outside the code path: configuration, data, environment, timing and the tests themselves."],
];

export const diagnose = {
	help: "A bug with no known cause. Agents propose causes from different evidence, then others test each one. Returns the causes that survive, without a patch. A check that fails now helps reproduce it.",
	required: ["task"],
	optional: ["check", "role", "inputs"],
	roles: ["worker"],
	workspace: "snapshot",
	async run(flow, { task, check, role }) {
		const problem = `The problem: ${task}`;
		const seen: Evidence[] = [];
		const notes: string[] = [];
		if (check) {
			flow.step("Reproducing it");
			const { passed, output } = await flow.check(check);
			if (passed) notes.push(`${check} passed, so it does not reproduce the problem every time.`);
			else seen.push(printed(check, output, 4000));
		}
		flow.step("Collecting possible causes");
		const ideas = await flow.parallel(sources, ([label, source]) =>
			flow.agent({
				role,
				label,
				objective: `Propose the likeliest causes of a problem. ${source}\n\n${problem}`,
				constraints: ["Name causes, not fixes. Two or three with evidence beat a long list."],
				evidence: seen,
				output: causes,
			}),
		);
		let list = ideas.flatMap(({ data }) => data?.causes ?? []);
		if (!list.length)
			return { ok: false, summary: "Nobody proposed a cause.", findings: ideas.map((idea) => idea.summary) };
		if (list.length > 1) {
			const merged = await flow.agent({
				role,
				objective: `Merge the duplicates in a list of possible causes. Keep every distinct one, likeliest first.\n\n${problem}`,
				evidence: [{ label: "The list", text: JSON.stringify(list, null, 1) }],
				output: causes,
			});
			if (merged.data?.causes.length) list = merged.data.causes;
		}

		flow.step(`Testing ${count(Math.min(list.length, maxTested), "cause")}`);
		const confirmed: string[] = [];
		const open: string[] = [];
		const ruledOut: string[] = [];
		await flow.parallel(list.slice(0, maxTested), async ({ cause, evidence, experiment }, i) => {
			const test = await flow.agent({
				role,
				label: cause,
				objective: `Try to rule out possible cause ${i + 1} with an experiment.\n\n${problem}`,
				constraints: ["Confirm it only if removing the cause removes the problem."],
				evidence: [
					{ label: "The possible cause", text: cause },
					{ label: "Evidence so far", text: evidence },
					{ label: "Suggested experiment", text: experiment },
					...seen,
				],
				output: trial,
			});
			const text = `${cause}. ${test.data?.evidence ?? evidence}${test.patch ? ` The experiment is in ${test.patch}.` : ""}`;
			if (test.data?.verdict === "confirmed") confirmed.push(text);
			else if (test.data?.verdict === "ruled_out") ruledOut.push(`Ruled out: ${text}`);
			else open.push(`Still possible: ${text}`);
		});
		for (const { cause } of list.slice(maxTested)) open.push(`Not tested: ${cause}`);
		const survivors = confirmed.length + open.length;
		return {
			ok: survivors > 0,
			summary: confirmed.length
				? `Confirmed: ${confirmed.join("\n")}`
				: `No cause confirmed. ${survivors ? `${survivors} still possible.` : "Every proposed cause was ruled out."}`,
			findings: [...notes, ...open],
			decisions: ruledOut,
		};
	},
} satisfies Workflow<"task">;
