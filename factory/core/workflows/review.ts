// Attack a patch or plan from several sides, then make each concern survive a second look.
import { Type } from "typebox";
import { count, tail, unrunnable, verdict } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxChecked = 12;
const concerns = Type.Object({
	concerns: Type.Array(
		Type.Object({
			title: Type.String({ pattern: "\\S" }),
			where: Type.String({ description: "path:line, or the part of the plan." }),
			why: Type.String({ description: "What goes wrong, and which requirement or rule it breaks." }),
			command: Type.Optional(Type.String({ description: "Command that fails in your copy because of this." })),
		}),
	),
});
const patchAngles = [
	"Find behavior it gets wrong. Prove each case with a command that fails in your copy. You can add a test there through the shell.",
	"Compare it with AGENTS.md, the original requirements and nearby code. Cite the exact rule each time.",
	"Compare the tests before and after. Look for removed, skipped or weakened checks, and changed behavior that no test covers.",
];
const planAngles = [
	"Find a realistic case where following it gives the wrong result. Prove it in your copy if you can.",
	"Compare it with AGENTS.md, the original requirements and the current code. Cite each contradiction.",
	"Find decisions it leaves open, hidden dependencies, and acceptance criteria nobody could check.",
];

export const review = {
	help: "A patch or plan is risky. Workers try to break it, check project rules and look for weakened tests, then others try to disprove each concern. Failures the harness recorded are listed apart from unproven concerns.",
	required: ["target"],
	optional: ["task", "role", "inputs"],
	// The hybrid preset adds a cheaper reviewer for routine checks. The lead can still name the stronger one.
	roles: ["fastReviewer", "reviewer"],
	workspace: "snapshot",
	async run(flow, { target, task, role }) {
		const angles = [...(flow.kind(target) === "patch" ? patchAngles : planAngles), ...(task ? [task] : [])];
		flow.step("Looking for problems");
		const reviews = await flow.parallel(angles, (angle) =>
			flow.agent({
				role,
				objective: `Review ${target}. ${angle}`,
				constraints: ["Report only problems you can point at. An empty list is a good answer."],
				output: concerns,
			}),
		);
		const finished = reviews.filter(({ ok }) => ok);
		if (!finished.length)
			return { ok: false, summary: "No reviewer finished.", findings: reviews.map((r) => r.summary) };

		const raised = new Map<string, { title: string; where: string; why: string; command?: string; by: string }>();
		for (const { id, data } of finished)
			for (const concern of data?.concerns ?? []) {
				const key = `${concern.where}\n${concern.title}`.toLowerCase();
				if (!raised.get(key)?.command) raised.set(key, { ...concern, by: id });
			}
		// Look first at what can be proven.
		const queue = [...raised.values()].sort((a, b) => Number(!!b.command) - Number(!!a.command));
		flow.step(`Checking ${count(Math.min(queue.length, maxChecked), "concern")}`);
		const proven: string[] = [];
		const unproven: string[] = [];
		const dropped: string[] = [];
		await flow.parallel(queue.slice(0, maxChecked), async ({ title, where, why, command, by }) => {
			const run = command ? await flow.check(command, by) : undefined;
			const failure = run && !run.passed && !unrunnable(run.exitCode) ? run : undefined;
			const second = await flow.agent({
				role,
				objective: `Try to disprove this concern about ${target}.\n${title} (${where}). ${why}`,
				constraints: failure
					? [
							`The harness saw this fail: ${command}\n${tail(failure.output)}`,
							"Decide whether that failure breaks a real requirement or only a wrong expectation.",
						]
					: [],
				output: verdict,
			});
			const text = `${title} (${where}). ${why}`;
			if (second.data?.real === false) dropped.push(`Dropped: ${title} (${where}). ${second.data.reason}`);
			else if (failure) proven.push(`Proven: ${text} Fails with ${command} (${failure.evidence}).`);
			else unproven.push(`Unproven: ${text}${second.ok ? "" : " Nobody finished checking it."}`);
		});
		for (const { title, where, why } of queue.slice(maxChecked))
			unproven.push(`Unproven: ${title} (${where}). ${why} Not checked, because the list was too long.`);
		// Reviewers can leave experiments in their copies. The harness has recorded what they showed.
		for (const { id } of reviews) await flow.discard(id, "Review copy.");
		const missing = reviews.length - finished.length;
		return {
			ok: true,
			summary: `${proven.length} proven, ${unproven.length} unproven and ${dropped.length} dropped, from ${count(finished.length, "reviewer")} of ${target}.`,
			findings: [...proven, ...unproven, ...(missing ? [`${count(missing, "reviewer")} did not finish.`] : [])],
			decisions: dropped,
		};
	},
} satisfies Workflow<"target">;
