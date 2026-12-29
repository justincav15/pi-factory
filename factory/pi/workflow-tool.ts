// Let a lead start a ready-made workflow. The definitions supply the help, so the two cannot drift apart.
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { LEAD } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { startWorkflow } from "../core/workflow.ts";
import { workflowFields, workflowNames } from "../core/workflows/define.ts";
import { workflows } from "../core/workflows/index.ts";
import { delivery } from "./context.ts";

export function workflowTool(getFactory: () => Factory, actor: string) {
	return defineTool({
		name: "workflow",
		label: "Workflow",
		executionMode: "sequential",
		description: [
			"Run several workers through a ready-made workflow. Returns its run ID at once, and the result arrives like any assignment's. inspect, message and cancel take that ID.",
			...workflowNames.map((name) => {
				const { help, required, optional } = workflows[name];
				return `${name}: ${help} Needs ${required.join(" and ")}. Optional ${optional.join(", ")}.`;
			}),
		].join("\n"),
		parameters: Type.Object({
			name: Type.Enum([...workflowNames], { type: "string" }),
			...workflowFields,
			...(actor === LEAD ? { work: Type.Optional(Type.String()), jobId: Type.Optional(Type.String()) } : {}),
		}),
		async execute(_id, params, signal) {
			const { work, jobId, ...request } = params as typeof params & { work?: string; jobId?: string };
			const target = actor === LEAD ? { work, jobId } : undefined;
			return delivery(await startWorkflow(getFactory(), actor, request, target, signal));
		},
	});
}
