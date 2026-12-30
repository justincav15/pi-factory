// Attack a patch or plan from several sides, then make each concern survive a second look.
import { type Static, Type } from "typebox";
import { count, inconclusive, printed, verdict } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxChecked = 12;
const concern = Type.Object({
	title: Type.String({ pattern: "\\S" }),
	where: Type.String({ description: "path:line, or the part of the plan." }),
	why: Type.String({ description: "What goes wrong, and which requirement or rule it breaks." }),
	command: Type.Optional(Type.String({ description: "Command that fails in your copy because of this." })),
});
const concerns = Type.Object({ concerns: Type.Array(concern) });
const patchAngles = [
	[
		"Behavior",
		"Find behavior it gets wrong. Prove each case with a command that fails in your copy, adding a test there if you need one.",
	],
	["Rules", "Compare it with AGENTS.md, the original requirements and nearby code. Cite the exact rule each time."],
	[
		"Tests",
		"Compare the tests before and after. Look for removed, skipped or weakened checks, and changed behavior that no test covers.",
	],
];
const planAngles = [
	["Outcome", "Find a realistic case where following it gives the wrong result. Prove it in your copy if you can."],
	["Rules", "Compare it with AGENTS.md, the original requirements and the current code. Cite each contradiction."],
	["Gaps", "Find decisions it leaves open, hidden dependencies, and acceptance criteria nobody could check."],
];

export const review = {
	help: "A risky patch or plan. Agents try to break it, compare it with project rules and look for weakened tests, then others try to disprove each concern. task adds something to look for.",
	required: ["target"],
	optional: ["task", "role", "inputs"],
	// The hybrid preset adds a cheaper reviewer for routine checks. The lead can still name the stronger one.
	roles: ["fastReviewer", "reviewer"],
	workspace: "snapshot",
	async run(flow, { target, task, role }) {
		const angles = [
			...(flow.kind(target) === "patch" ? patchAngles : planAngles),
			...(task ? [["Request", task]] : []),
		];
		flow.step("Looking for problems");
		const reviews = await flow.parallel(angles, ([label, angle]) =>
			flow.agent({
				role,
				label,
				objective: `Review ${target}. ${angle}`,
				constraints: ["Report only problems you can point at. An empty list is a good answer."],
				output: concerns,
			}),
		);
		const finished = reviews.filter(({ ok }) => ok);
		if (!finished.length)
			return { ok: false, summary: "No reviewer finished.", findings: reviews.map((r) => r.summary) };

		const raised = new Map<string, Static<typeof concern> & { by: (typeof finished)[number] }>();
		for (const by of finished)
			for (const found of by.data?.concerns ?? []) {
				const key = `${found.where}\n${found.title}`.toLowerCase();
				if (!raised.get(key)?.command) raised.set(key, { ...found, by });
			}
		// Look first at what can be proven.
		const queue = [...raised.values()].sort((a, b) => Number(!!b.command) - Number(!!a.command));
		if (queue.length) flow.step(`Checking ${count(Math.min(queue.length, maxChecked), "concern")}`);
		const proven: string[] = [];
		const unproven: string[] = [];
		const dropped: string[] = [];
		await flow.parallel(queue.slice(0, maxChecked), async ({ title, where, why, command, by }, i) => {
			const run = command ? await flow.check(command, by.id) : undefined;
			const failure = run && !run.passed && !inconclusive(run) ? run : undefined;
			const second = await flow.agent({
				role,
				label: title,
				objective: `Try to disprove concern ${i + 1} about ${target}.`,
				constraints: failure
					? [
							"The harness ran the command that should prove it, and saw it fail. Decide whether that breaks a real requirement or only a wrong expectation.",
						]
					: [],
				evidence: [
					{ label: "The concern", text: `${title} (${where}). ${why}` },
					...(failure && command ? [printed(command, failure.output, 1500)] : []),
				],
				output: verdict,
			});
			const label = `${title} (${where}).`;
			if (second.data?.real === false) dropped.push(`Dropped: ${label} ${second.data.reason}`);
			else if (failure) {
				// The reviewer's copy goes away, so point to the saved files the command needs.
				const files = by.patch ? `, with the files in ${by.patch}` : "";
				proven.push(`Proven: ${label} Fails with ${command} (${failure.evidence}${files}). ${why}`);
			} else unproven.push(`Unproven: ${label} ${why}${second.ok ? "" : " Nobody finished checking it."}`);
		});
		for (const { title, where, why } of queue.slice(maxChecked))
			unproven.push(`Unproven: ${title} (${where}). ${why} Not checked, because the list was too long.`);
		const missing = reviews.length - finished.length;
		return {
			ok: true,
			summary: `${proven.length} proven, ${unproven.length} unproven and ${dropped.length} dropped, from ${count(finished.length, "reviewer")} of ${target}.`,
			findings: [...proven, ...unproven, ...(missing ? [`${count(missing, "reviewer")} did not finish.`] : [])],
			decisions: dropped,
		};
	},
} satisfies Workflow<"target">;
