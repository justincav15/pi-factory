// What a lead can ask a workflow for, and the shape every ready-made workflow follows.
import { type Static, Type } from "typebox";
import type { AgentProfile } from "../config.ts";
import type { ResolvedAssignment } from "../contracts.ts";
import type { WorkflowRun } from "../workflow.ts";

export const workflowNames = [
	"fan_out",
	"migrate",
	"race",
	"repair",
	"write_tests",
	"review",
	"sweep",
	"diagnose",
] as const;
export type WorkflowName = (typeof workflowNames)[number];

function text(description: string) {
	return Type.Optional(Type.String({ pattern: "\\S", description }));
}
function list(description: string) {
	return Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), { minItems: 1, description }));
}

const item = Type.Object(
	{
		task: Type.String({ pattern: "\\S" }),
		scope: list("Files or directories this one may change."),
		inputs: list("Saved work for this one."),
	},
	{ additionalProperties: false },
);
export type WorkflowItem = Static<typeof item>;

export const workflowFields = {
	task: text("The outcome, with what is already decided."),
	items: Type.Optional(Type.Array(item, { minItems: 1, description: "One entry per piece of work." })),
	check: text("Command that passes only when the work is right. It runs for each attempt, so keep it focused."),
	target: text("Patch or plan to review, e.g. a-123@2."),
	expect: Type.Optional(
		Type.Enum(["fail", "pass"] as const, {
			type: "string",
			description: "What new tests do on today's code. Default fail, for behavior not built yet.",
		}),
	),
	attempts: Type.Optional(Type.Integer({ minimum: 2, maximum: 5, description: "Workers per round. Default 3." })),
	role: text("Role for the main agents, if not the usual one."),
	workspace: Type.Optional(
		Type.Enum(["read", "edit"] as const, { type: "string", description: "Default edit if the role can edit." }),
	),
	scope: list("Files or directories it may change. Tests and check settings stay protected unless you name them."),
	inputs: list("Saved work every agent gets, by exact version, e.g. a-123@2."),
};

const workflowArgs = Type.Object(workflowFields);
export type WorkflowArgs = Static<typeof workflowArgs>;
export type WorkflowField = keyof WorkflowArgs;

export interface WorkflowResult {
	/** Whether the lead gets something to use. A failed workflow keeps every worktree for inspection. */
	ok: boolean;
	summary: string;
	/** What the lead must look at. */
	findings?: string[];
	/** What the workflow chose along the way. */
	decisions?: string[];
}

type Workspace = ResolvedAssignment["workspace"];

export interface Workflow<Needs extends WorkflowField = WorkflowField> {
	/** When to pick it and what it does. The tool description shows this. */
	help: string;
	required: readonly Needs[];
	optional: readonly WorkflowField[];
	/** Roles for the main workers unless the lead names one. The first that the lead can call is used. */
	roles: readonly string[];
	/** Why a request cannot work, when its fields alone do not show it. */
	refuse?(args: WorkflowArgs): string | undefined;
	/** Set when some workers must edit outside the lead's scope. The workflow then limits each worker itself. */
	appliesScope?: boolean;
	/** Where the workflow works. Its workers default to the same. */
	workspace: Workspace | ((args: WorkflowArgs, role: AgentProfile) => Workspace);
	run(
		flow: WorkflowRun,
		args: WorkflowArgs & { [Field in Needs]-?: NonNullable<WorkflowArgs[Field]> } & { role: string },
	): Promise<WorkflowResult>;
}
