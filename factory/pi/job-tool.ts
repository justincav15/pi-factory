// Job actions share one Pi tool. Each role sees help and fields only for the actions it can use.
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { LEAD } from "../core/contracts.ts";
import { deliver, deliveryText } from "../core/delivery.ts";
import type { Factory } from "../core/factory.ts";
import * as jobs from "../core/jobs.ts";
import { type JobAction, jobRules } from "../core/permissions.ts";
import { grouping } from "../core/work.ts";
import { delivery, toolOutput } from "./context.ts";

const optionalString = Type.Optional(Type.String());
const fields = {
	...grouping,
	jobId: optionalString,
	work: optionalString,
	id: optionalString,
	ids: Type.Optional(Type.Array(Type.String())),
	objective: optionalString,
	requirements: optionalString,
	from: optionalString,
	kind: Type.Optional(Type.String({ description: "plan, report, document or another short name." })),
	title: optionalString,
	content: optionalString,
	summary: optionalString,
	delivery: Type.Optional(Type.Enum(["local", "pr"] as const, { type: "string" })),
	previous: Type.Optional(Type.String({ description: "Exact version, e.g. a-123@1." })),
	inputs: Type.Optional(Type.Array(Type.String(), { description: "Saved work it builds on, by exact version." })),
	command: optionalString,
	reason: optionalString,
};

const argumentsSchema = Type.Object(fields);
type JobRequest = Static<typeof argumentsSchema> & { action: JobAction };

function parameters(allowed: JobAction[], root: boolean) {
	const keys = new Set<keyof typeof fields>(allowed.flatMap((name) => jobRules[name].fields));
	if (root) keys.add("jobId");
	const selected = Type.Pick(argumentsSchema, [...keys]);
	return Type.Object({ action: Type.Enum(allowed, { type: "string" }), ...selected.properties });
}

export function jobTool(getFactory: () => Factory, actor: string, allowed: JobAction[]) {
	return defineTool({
		name: "job",
		label: "Job",
		executionMode: "sequential",
		description: [
			actor === LEAD
				? "Manage task branches and saved work. jobId names a job other than the selected one. In live mode slow actions report back later."
				: "Save work and evidence.",
			...allowed.map((name) => {
				// Checking after a batch needs both permissions, so it is not part of either rule.
				const checks = name === "accept" && allowed.includes("verify");
				const fields = [...jobRules[name].fields, ...(checks ? ["command"] : [])];
				return `${name}(${fields.join(", ")}): ${jobRules[name].help}${checks ? " command then checks the result." : ""}`;
			}),
		].join("\n"),
		parameters: parameters(allowed, actor === LEAD),
		async execute(_id, params, signal, _update, ctx) {
			if (!allowed.includes(params.action)) throw new Error("Action unavailable.");
			const factory = getFactory();
			if (actor === LEAD && factory.detachedLead && background.has(params.action)) {
				const request: JobRequest = params;
				const jobId = required(
					params.action === "reopen"
						? request.id
						: params.action === "deliver"
							? request.jobId
							: (request.jobId ?? factory.state.activeJobId),
					"jobId",
				);
				// Quick actions on an idle branch answer in this turn. Anything else reports back when it ends.
				const awaited = quick.has(params.action) && !factory.operations.busy(jobId);
				let output: Awaited<ReturnType<typeof executeJob>> | undefined;
				const op = factory.operations.enqueue(
					jobId,
					params.action,
					async (opSignal) => {
						output = await executeJob(factory, actor, { ...params, jobId }, ctx, opSignal);
						// Keep the outcome and any blocker in the notification, even with a long PR summary.
						if (typeof output === "object" && "delivery" in output && output.delivery && output.commit) {
							const result = {
								job: output.id,
								branch: output.branch,
								commit: output.commit,
								evidence: output.check?.evidence,
								delivery: deliveryText(output.delivery),
							};
							if (output.delivery.stage === "blocked") throw new Error(JSON.stringify(result));
							return result;
						}
						if (operationFailed(output)) throw new Error(JSON.stringify(output));
						return output;
					},
					{ awaited, params: operationParams(request) },
				);
				if (!awaited) return toolOutput(op);
				const ended = await factory.operations.settled(op.id);
				return toolOutput(output ?? ended);
			}
			const result = await executeJob(factory, actor, params, ctx, signal);
			if (ctx.hasUI && typeof result === "object" && "warning" in result && typeof result.warning === "string")
				ctx.ui.notify(result.warning, "warning");
			if (actor === LEAD && typeof result === "object" && "branch" in result)
				return toolOutput({ ...result, requiredCheck: await factory.requiredCheck(result) });
			return params.action === "accept" ? delivery(result) : toolOutput(result);
		},
	});
}

// A detached lead runs these on the job's serial queue. Quick ones return inline when nothing is ahead of them.
const background = new Set<JobAction>(["accept", "reject", "verify", "finish", "deliver", "snapshot", "reopen"]);
const quick = new Set<JobAction>(["reject", "snapshot"]);

/** What the operation targets, for inspection. Content stays in the artifact it produces. */
function operationParams({ id, ids, command, title, reason }: JobRequest) {
	return Object.fromEntries(
		Object.entries({ id, ids, command, title, reason }).filter(([, value]) => value !== undefined),
	) as Record<string, string | string[]>;
}

// Conflict and check failures return useful evidence even when a command did not throw.
function operationFailed(output: Awaited<ReturnType<typeof executeJob>>) {
	if (typeof output !== "object") return false;
	if ("passed" in output) return !output.passed;
	if (!("patches" in output)) return false;
	if (output.patches.some((p) => p.error)) return true;
	if ("error" in output && output.error) return true;
	return "verification" in output && !output.verification?.passed;
}

async function executeJob(
	factory: Factory,
	actor: string,
	params: JobRequest,
	ctx: ExtensionContext,
	signal?: AbortSignal,
) {
	const { id, title, inputs, previous, jobId } = params;
	switch (params.action) {
		case "create": {
			const group = { workstream: params.workstream, schedulingNote: params.schedulingNote };
			const item = params.work ? factory.state.item(params.work) : undefined;
			if (
				item &&
				(item.job ||
					item.status !== "open" ||
					factory.state.children(LEAD).some((r) => r.work === item.id && !r.result))
			)
				throw new Error("Choose open, unbound work without active runs.");
			// Tracked work and its job share one requirements artifact, so children read the request once.
			const created = await jobs.create(factory, {
				objective: required(params.objective, "objective"),
				from: params.from,
				requirements: params.requirements,
				requirementsRef: item && !params.requirements ? item.request : undefined,
			});
			if (item) return { ...created, work: (await factory.work.amend(item.id, { ...group, jobId: created.id })).id };
			if (factory.tracksWork)
				return {
					...created,
					work: factory.work.create({ ...group, requestRef: created.requirements, jobId: created.id }).id,
				};
			return created;
		}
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
			return jobs.snapshot(factory, actor, { title, previous, inputs }, jobId);
		case "publish": {
			const artifactTitle = required(title, "title");
			return jobs.publish(
				factory,
				actor,
				{
					kind: required(params.kind, "kind"),
					title: artifactTitle,
					content: required(params.content, "content"),
					summary: params.summary ?? artifactTitle,
					inputs,
					previous,
				},
				jobId,
			);
		}
		case "accept": {
			const ids = params.ids ?? [];
			if (params.command !== undefined)
				return jobs.acceptAndVerify(factory, actor, ids, required(params.command, "command"), signal, jobId);
			// Report the IDs a conflict left unattempted, as acceptance with a check does.
			const patches = await jobs.acceptAll(factory, actor, ids, signal, jobId);
			return { patches, pending: ids.slice(patches.length) };
		}
		case "reject":
			return jobs.reject(factory, actor, required(id, "assignment id"), required(params.reason, "reason"), jobId);
		case "verify":
			return jobs.verify(factory, actor, params.command, signal, jobId);
		case "finish":
			return jobs.finish(factory, title, jobId, { limit: params.delivery, summary: params.summary, signal });
		case "deliver":
			return deliver(factory, required(jobId, "jobId"), signal);
	}
}

function required(value: string | undefined, name: string) {
	if (!value?.trim()) throw new Error(`Specify ${name}.`);
	return value;
}
