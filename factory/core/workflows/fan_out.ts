// Split different work across workers, then merge the patches or combine the findings.
import { brief } from "../views.ts";
import type { Outcome, WorkflowRun } from "../workflow.ts";
import { checkCombined, count, tail } from "./common.ts";
import type { Workflow, WorkflowItem } from "./define.ts";

interface Piece {
	item: WorkflowItem;
	done: Outcome;
}

export const fan_out = {
	help: "Many different pieces of work. One worker per item, then one merged patch with a combined check, or one combined report.",
	required: ["items"],
	optional: ["task", "check", "role", "workspace", "scope", "inputs"],
	roles: ["worker"],
	workspace: ({ workspace }, role) => workspace ?? (role.capabilities.includes("edit") ? "edit" : "read"),
	async run(flow, { items, task, check, role }) {
		const goal = task ? [`This is one piece of a larger goal: ${task}`] : [];
		const start = ({ task: objective, scope, inputs }: WorkflowItem, constraints = goal) =>
			flow.agent({ role, objective, scope, inputs, constraints });
		flow.step(`Working on ${count(items.length, "piece")}`);
		const results = await flow.parallel(items, async (item) => ({ item, done: await start(item) }));
		const pieces = results.filter(({ done }) => done.ok);
		// The lead sees the first findings first. Lead with what is missing.
		const missed = results.flatMap(({ item, done }) => (done.ok ? [] : [notCovered(item, done.summary)]));
		if (!pieces.length) return { ok: false, summary: "No piece was finished.", findings: missed };
		const covered = () => `Covered ${items.length - missed.length} of ${count(items.length, "piece")}.`;

		if (flow.run.assignment.workspace !== "edit") {
			const { summary, findings } = await combine(flow, pieces, role, task);
			return { ok: true, summary: `${summary}\n\n${covered()}`, findings: [...missed, ...findings] };
		}

		flow.step("Merging the patches");
		const unchanged: string[] = [];
		for (const { item, done } of pieces) {
			if (!done.changed.length) {
				unchanged.push(`No change needed: ${brief(item.task, 100)}. ${done.summary}`);
				continue;
			}
			let problem = await flow.merge(done.id);
			if (problem) {
				// An overlap only shows once the other patch is in. Redo this piece on top of it.
				await flow.discard(done.id, problem);
				const again = await start(item, [
					...goal,
					"Other pieces are already merged in your workspace. Keep them working.",
				]);
				if (!again.ok) problem = again.summary;
				else problem = again.changed.length ? await flow.merge(again.id) : undefined;
			}
			if (problem) missed.push(notCovered(item, problem));
		}
		const notes = pieces.flatMap(({ done }) => done.findings);
		if (missed.length === items.length) return { ok: false, summary: "No piece could be merged.", findings: missed };
		if (!check)
			return {
				ok: true,
				summary: `${covered()} Nothing checked them together.`,
				findings: [...missed, ...notes],
				decisions: unchanged,
			};

		const { passed, output } = await checkCombined(flow, {
			check,
			role,
			objective: `Separately built pieces are merged in your workspace, and a check on the whole fails. Fix the cause.${task ? `\nThe goal is: ${task}` : ""}`,
		});
		return {
			ok: true,
			summary: `${covered()} The combined check ${passed ? "passes" : "still fails"}: ${check}`,
			findings: [...(passed ? [] : [`Combined check fails:\n${tail(output)}`]), ...missed, ...notes],
			decisions: unchanged,
		};
	},
} satisfies Workflow<"items">;

function notCovered({ task }: WorkflowItem, reason: string) {
	return `Not covered: ${brief(task, 100)}. ${reason}`;
}

/** One answer from several reports. If nobody can combine them, the lead still gets each one. */
async function combine(flow: WorkflowRun, pieces: Piece[], role: string, question?: string) {
	const findings = pieces.flatMap(({ done }) => done.findings);
	if (pieces.length === 1) return { summary: pieces[0].done.summary, findings };
	flow.step("Combining the findings");
	const combined = await flow.agent({
		role,
		objective: `Combine these reports into one answer.${question ? ` The question was: ${question}` : ""}`,
		inputs: pieces.flatMap(({ done }) => done.report ?? []),
		constraints: ["Settle contradictions against the source, and say what stays uncertain."],
	});
	if (combined.ok) return combined;
	return {
		summary: pieces.map(({ item, done }) => `${item.task}\n${done.summary}`).join("\n\n"),
		findings: ["The reports were not combined.", ...findings],
	};
}
