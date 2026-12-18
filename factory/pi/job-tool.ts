// Job actions share one Pi tool. Each role sees help and fields only for the actions it can use.
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { Factory } from "../core/factory.ts";
import * as jobs from "../core/jobs.ts";
import type { JobAction } from "../core/permissions.ts";
import { toolOutput } from "./context.ts";

const optionalString = Type.Optional(Type.String());
const fields = {
	id: optionalString,
	ids: Type.Optional(Type.Array(Type.String())),
	objective: optionalString,
	requirements: optionalString,
	from: optionalString,
	kind: optionalString,
	title: optionalString,
	content: optionalString,
	summary: optionalString,
	previous: optionalString,
	inputs: Type.Optional(Type.Array(Type.String())),
	command: optionalString,
	reason: optionalString,
};

interface ActionHelp {
	help: string;
	fields: (keyof typeof fields)[];
}

const actions: Record<JobAction, ActionHelp> = {
	select: { help: "Select a job by id, or omit id to read the original checkout.", fields: ["id"] },
	create: {
		help: "Create a task branch with objective and original requirements, from HEAD or another job via from.",
		fields: ["objective", "requirements", "from"],
	},
	reopen: { help: "Reopen a finished job by id.", fields: ["id"] },
	finish: { help: "Finish commits verified work locally with an optional title.", fields: ["title"] },
	init: { help: "Init creates an empty Git base after the user confirms.", fields: [] },
	publish: {
		help: "Publish kind, title, content, summary and inputs. Supply previous artifact@revision to revise.",
		fields: ["kind", "title", "content", "summary", "inputs", "previous"],
	},
	snapshot: {
		help: "Snapshot the current diff and tree for review, optionally revising previous.",
		fields: ["title", "inputs", "previous"],
	},
	accept: {
		help: "Accept direct children's patches by ids, in order, stopping at the first conflict. Repeat to reconcile a pending integration.",
		fields: ["ids"],
	},
	reject: { help: "Reject a direct child's patch by id with a reason. Files are retained.", fields: ["id", "reason"] },
	verify: { help: "Verify with command and store evidence for the current tree.", fields: ["command"] },
};

const argumentsSchema = Type.Object(fields);
type JobRequest = Static<typeof argumentsSchema> & { action: JobAction };

function parameters(allowed: JobAction[]) {
	const keys = new Set(allowed.flatMap((name) => actions[name].fields));
	const selected = Type.Pick(argumentsSchema, [...keys]);
	return Type.Object({ action: Type.Enum(allowed, { type: "string" }), ...selected.properties });
}

export function jobTool(getFactory: () => Factory, actor: string, allowed: JobAction[]) {
	return defineTool({
		name: "job",
		label: "Job",
		executionMode: "sequential",
		description: allowed.map((name) => actions[name].help).join(" "),
		parameters: parameters(allowed),
		async execute(_id, params, signal, _update, ctx) {
			if (!allowed.includes(params.action)) throw new Error("Action unavailable.");
			return toolOutput(await executeJob(getFactory(), actor, params, ctx, signal));
		},
	});
}

async function executeJob(
	factory: Factory,
	actor: string,
	params: JobRequest,
	ctx: ExtensionContext,
	signal?: AbortSignal,
) {
	const { id, title, inputs, previous } = params;
	switch (params.action) {
		case "create":
			return jobs.create(factory, {
				objective: required(params.objective, "objective"),
				from: params.from,
				requirements: params.requirements,
			});
		case "init": {
			const message = "Initialize Git with an empty base commit? Existing files stay untracked.";
			if (!ctx.hasUI || !(await ctx.ui.confirm("Initialize Git", message)))
				throw new Error("The user did not authorize initializing Git.");
			return jobs.initialize(factory);
		}
		case "select":
			return jobs.select(factory, actor, id);
		case "reopen":
			return jobs.reopen(factory, required(id, "job id"));
		case "snapshot":
			return jobs.snapshot(factory, actor, { title, previous, inputs });
		case "publish": {
			const artifactTitle = required(title, "title");
			return jobs.publish(factory, actor, {
				kind: required(params.kind, "kind"),
				title: artifactTitle,
				content: required(params.content, "content"),
				summary: params.summary ?? artifactTitle,
				inputs,
				previous,
			});
		}
		case "accept":
			return acceptAll(factory, actor, params.ids ?? []);
		case "reject":
			return jobs.reject(factory, actor, required(id, "assignment id"), required(params.reason, "reason"));
		case "verify":
			return jobs.verify(factory, actor, required(params.command, "command"), signal);
		case "finish":
			return jobs.finish(factory, title);
	}
}

// One call integrates a batch, saving the lead a turn per patch. Later patches wait for a resolved conflict.
export async function acceptAll(factory: Factory, actor: string, ids: string[]) {
	if (!ids.length) throw new Error("Specify assignment ids.");
	const accepted: { id: string; tree?: string; error?: string }[] = [];
	for (const id of ids) {
		try {
			accepted.push({ id, tree: await jobs.accept(factory, actor, id) });
		} catch (error) {
			accepted.push({ id, error: String(error) });
			break;
		}
	}
	return accepted;
}

function required(value: string | undefined, name: string) {
	if (!value?.trim()) throw new Error(`Specify ${name}.`);
	return value;
}
