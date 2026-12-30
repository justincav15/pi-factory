// Let a lead start a ready-made workflow. The definitions supply the help, so the two cannot drift apart.
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { LEAD } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { startWorkflow } from "../core/workflow.ts";
import { workflowFields, workflowNames } from "../core/workflows/define.ts";
import { workflows } from "../core/workflows/index.ts";
import { delivery } from "./context.ts";

/** Every workflow takes these, so the description says so once. */
const common = (["role", "inputs"] as const).filter((field) =>
	workflowNames.every((name) => workflows[name].optional.includes(field)),
);

export function workflowTool(getFactory: () => Factory, actor: string) {
	return defineTool({
		name: "workflow",
		label: "Workflow",
		executionMode: "sequential",
		description: [
			`Run several agents through fixed steps, with the harness running every check. Returns a run ID, and the result arrives like any agent's. inspect, message and cancel take that ID. All take ${common.join(" and ")}.`,
			...workflowNames.map((name) => {
				const { help, required, optional } = workflows[name];
				const extra = optional.filter((field) => !common.some((shared) => shared === field));
				return `${name}(${[...required, ...extra.map((field) => `${field}?`)].join(", ")}): ${help}`;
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
