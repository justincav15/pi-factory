// Split different work across workers, then merge the patches or combine the findings.
import type { Outcome } from "../workflow.ts";
import { count, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

export const fan_out = {
	help: "Many different pieces of work. One worker per item, then one merged patch with a combined check, or one combined report.",
	required: ["items"],
	optional: ["task", "check", "role", "workspace", "scope", "inputs"],
	roles: ["worker"],
	workspace: ({ workspace }, role) => workspace ?? (role.capabilities.includes("edit") ? "edit" : "read"),
	async run(flow, { items, task, check, role }) {
		const goal = task ? [`This is one piece of a larger goal: ${task}`] : [];
		const missed: string[] = [];
		const pieces: { item: (typeof items)[number]; done: Outcome }[] = [];
		flow.step(`Working on ${count(items.length, "piece")}`);
		await flow.parallel(items, async (item) => {
			const { scope, inputs } = item;
			const done = await flow.agent({ role, objective: item.task, scope, inputs, constraints: goal });
			if (done.ok) pieces.push({ item, done });
			else missed.push(`Not covered: ${item.task}. ${done.summary}`);
		});
		if (!pieces.length) return { ok: false, summary: "No piece was finished.", findings: missed };
		// Workers finish in any order. Merge and report in the order the lead gave.
		pieces.sort((a, b) => items.indexOf(a.item) - items.indexOf(b.item));
		const covered = `${pieces.length} of ${count(items.length, "piece")}`;
		const notes = pieces.flatMap(({ done }) => done.findings);

		if (flow.run.assignment.workspace !== "edit") {
			if (pieces.length === 1) return { ok: true, summary: pieces[0].done.summary, findings: [...notes, ...missed] };
			flow.step("Combining the findings");
			const combined = await flow.agent({
				role,
				objective: `Combine these reports into one answer.${task ? ` The question was: ${task}` : ""}`,
				inputs: pieces.flatMap(({ done }) => done.report ?? []),
				constraints: ["Settle contradictions against the source, and say what stays uncertain."],
			});
			const summary = combined.ok
				? combined.summary
				: pieces.map(({ item, done }) => `${item.task}\n${done.summary}`).join("\n\n");
			return {
				ok: true,
				summary: `${summary}\n\nCovers ${covered}.`,
				findings: [...(combined.ok ? combined.findings : [...notes, "The reports were not combined."]), ...missed],
			};
		}

		flow.step("Merging the patches");
		const unchanged: string[] = [];
		for (const { item, done } of pieces) {
			if (!done.changed.length) {
				unchanged.push(`No change needed: ${item.task}. ${done.summary}`);
				continue;
			}
			let problem = await flow.merge(done.id);
			if (problem) {
				// The overlap only shows once the other patch is in. Redo this piece on top of it.
				await flow.discard(done.id, "Redone on top of overlapping work.");
				const again = await flow.agent({
					role,
					objective: item.task,
					scope: item.scope,
					inputs: item.inputs,
					constraints: [...goal, "Other pieces are already merged in your workspace. Keep them working."],
				});
				if (!again.ok) problem = again.summary;
				else problem = again.changed.length ? await flow.merge(again.id) : undefined;
			}
			if (problem) missed.push(`Not covered: ${item.task}. ${problem}`);
		}
		if (!check)
			return { ok: true, summary: `Merged ${covered}.`, findings: [...notes, ...missed], decisions: unchanged };

		flow.step("Checking the combined work");
		let result = await flow.verify(check);
		if (!result.passed) {
			flow.step("Repairing the combined work");
			const fix = await flow.agent({
				role,
				objective: `Separately built pieces are merged here and this command fails: ${check}. Fix the cause.`,
				constraints: [...goal, `It prints:\n${tail(result.output, 6000)}`],
			});
			if (!(await flow.problem(fix)) && !(await flow.merge(fix.id))) result = await flow.verify(check);
		}
		return {
			ok: true,
			summary: `Merged ${covered}. The combined check ${result.passed ? "passes" : "still fails"}: ${check}`,
			findings: [...(result.passed ? [] : [`Combined check fails:\n${tail(result.output)}`]), ...notes, ...missed],
			decisions: unchanged,
		};
	},
} satisfies Workflow<"items">;
