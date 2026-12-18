// Job actions share one Pi tool. Each role sees help and fields only for the actions it can use.
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { LEAD } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import * as jobs from "../core/jobs.ts";
import { type JobAction, jobRules } from "../core/permissions.ts";
import { delivery, toolOutput } from "./context.ts";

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

const argumentsSchema = Type.Object(fields);
type JobRequest = Static<typeof argumentsSchema> & { action: JobAction };

function parameters(allowed: JobAction[]) {
	const keys = new Set(allowed.flatMap((name) => jobRules[name].fields));
	const selected = Type.Pick(argumentsSchema, [...keys]);
	return Type.Object({ action: Type.Enum(allowed, { type: "string" }), ...selected.properties });
}

export function jobTool(getFactory: () => Factory, actor: string, allowed: JobAction[]) {
	return defineTool({
		name: "job",
		label: "Job",
		executionMode: "sequential",
		description: [
			...allowed.map((name) => jobRules[name].help),
			...(allowed.includes("accept") && allowed.includes("verify")
				? ["Supply command on accept to verify after the whole batch succeeds."]
				: []),
		].join(" "),
		parameters: parameters(allowed),
		async execute(_id, params, signal, _update, ctx) {
			if (!allowed.includes(params.action)) throw new Error("Action unavailable.");
			const factory = getFactory();
			const result = await executeJob(factory, actor, params, ctx, signal);
			if (ctx.hasUI && typeof result === "object" && "warning" in result && typeof result.warning === "string")
				ctx.ui.notify(result.warning, "warning");
			if (actor === LEAD && typeof result === "object" && "branch" in result)
				return toolOutput({ ...result, requiredCheck: await factory.requiredCheck(result) });
			return params.action === "accept" ? delivery(result) : toolOutput(result);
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
		case "accept": {
			const ids = params.ids ?? [];
			if (params.command !== undefined)
				return jobs.acceptAndVerify(factory, actor, ids, required(params.command, "command"), signal);
			// Report the IDs a conflict left unattempted, as acceptance with a check does.
			const patches = await jobs.acceptAll(factory, actor, ids, signal);
			return { patches, pending: ids.slice(patches.length) };
		}
		case "reject":
			return jobs.reject(factory, actor, required(id, "assignment id"), required(params.reason, "reason"));
		case "verify":
			return jobs.verify(factory, actor, params.command, signal);
		case "finish":
			return jobs.finish(factory, title);
	}
}

function required(value: string | undefined, name: string) {
	if (!value?.trim()) throw new Error(`Specify ${name}.`);
	return value;
}
