// The model-facing tools. Translate tool arguments here and keep workflow decisions in core/.
import { defineTool, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentProfile } from "../core/config.ts";
import { assignmentSchema, type DecisionRequest, decisionSchema, LEAD, questionSchema } from "../core/contracts.ts";
import { targetFor } from "../core/delivery.ts";
import type { Factory } from "../core/factory.ts";
import { allowedJobActions, mayStartWorkflows } from "../core/permissions.ts";
import { inspect, loadView, resultView } from "../core/views.ts";
import { workSchema } from "../core/work.ts";
import { delivery, toolOutput } from "./context.ts";
import { jobTool } from "./job-tool.ts";
import { prompt } from "./prompts.ts";
import { workflowTool } from "./workflow-tool.ts";
import { workspaceTools } from "./workspace-tools.ts";

type GetFactory = () => Factory;
const optionalString = Type.Optional(Type.String());
const inputRefs = Type.Optional(
	Type.Array(Type.String({ pattern: "\\S" }), { description: "Exact artifact revisions, e.g. a-123@2." }),
);

/** Resolve the current factory at call time because Pi can switch sessions without re-registering tools. */
export function buildTools(getFactory: GetFactory, actor: string, profile: AgentProfile): ToolDefinition[] {
	const tools = workspaceTools(getFactory, actor, profile);
	tools.push(inspectTool(getFactory, actor), askTool(getFactory, actor));
	if (profile.capabilities.includes("delegate")) {
		tools.push(...delegationTools(getFactory, actor));
		if (mayStartWorkflows(profile)) tools.push(workflowTool(getFactory, actor));
		if (actor === LEAD)
			tools.push(
				defineTool({
					name: "work",
					label: "Work",
					executionMode: "sequential",
					description:
						"Create a task with request. Update workstream, schedulingNote, priority or after without revising the request. Amend requirements with request or bind jobId. Defer or resume admission, cancel its runs, complete with evidence. Delegate with the returned work ID.",
					parameters: workSchema,
					async execute(_id, params) {
						const factory = getFactory();
						if (!factory.tracksWork) throw new Error("The work queue is available in live mode.");
						return toolOutput(await factory.work.apply(params));
					},
				}),
			);
	}
	const actions = allowedJobActions(actor, profile);
	if (actions.length) tools.push(jobTool(getFactory, actor, actions));
	return tools;
}

function inspectTool(getFactory: GetFactory, actor: string) {
	return defineTool({
		name: "inspect",
		label: "Inspect",
		description:
			"Inspect load, agents, an ID, artifact@revision, child trace or toolCallId. work lists open outcomes and decisions. Before dispatch use impact with paths, work ID or artifact for overlaps, pending patches, stale inputs and dependents. all lists everything. Offset and limit are characters.",
		parameters: Type.Object({
			id: optionalString,
			filter: Type.Optional(
				Type.Enum(["active", "stale", "patches", "attention", "work", "impact", "all"] as const, {
					type: "string",
				}),
			),
			paths: Type.Optional(Type.Array(Type.String())),
			trace: Type.Optional(Type.Boolean()),
			toolCallId: optionalString,
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			if (params.toolCallId) {
				for (const entry of ctx.sessionManager.getBranch()) {
					if (
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === params.toolCallId
					)
						return toolOutput(entry.message.content, params.offset, params.limit);
				}
				throw new Error("Tool result was not found in this session branch.");
			}
			const factory = getFactory();
			const view = inspect(factory.state, actor, params.id, params.trace, params.filter, params.paths);
			if (params.id) return toolOutput(view, params.offset, params.limit);
			return toolOutput(
				{
					load: loadView(factory.state, actor, factory.slots.limit),
					verifyTimeoutMinutes: factory.config.verifyTimeoutMinutes,
					requiredCheck: actor === LEAD ? await factory.requiredCheck() : undefined,
					delivery: actor === LEAD ? (targetFor(factory, await factory.repositoryRoot()) ?? "local") : undefined,
					inventory: view,
				},
				params.offset,
				params.limit,
			);
		},
	});
}

function delegationTools(getFactory: GetFactory, actor: string): ToolDefinition[] {
	return [
		defineTool({
			name: "delegate",
			label: "Delegate",
			description:
				"Start fresh parallel assignments. Pin kickoff artifacts in inputs. Target work or jobId at the lead. Live lead always returns immediately, other parents can wait. Edits need a job and, in live mode, a tracked task. Use snapshot with one patch for isolated review tests.",
			parameters: Type.Object({
				inputs: inputRefs,
				...(actor === LEAD
					? {
							work: optionalString,
							jobId: optionalString,
							notify: Type.Optional(
								Type.Enum(["asReady", "batch"] as const, {
									type: "string",
									description:
										"Live lead. Default asReady for critical results. Use batch for independent successes, held up to 30s. Problems bypass batching.",
								}),
							),
						}
					: {}),
				assignments: Type.Array(assignmentSchema, { minItems: 1 }),
				wait: Type.Optional(Type.Boolean()),
			}),
			executionMode: "sequential",
			async execute(_id, params, signal) {
				const factory = getFactory();
				const started = await factory.dispatch(actor, params.assignments, params.inputs, signal, {
					work: params.work as string | undefined,
					jobId: params.jobId as string | undefined,
					notify: params.notify as "asReady" | "batch" | undefined,
				});
				if ((factory.detachedLead && actor === LEAD) || !params.wait || started.some((item) => "error" in item))
					return delivery(started);
				const ids = started.flatMap((item) => ("id" in item ? [item.id] : []));
				const results = await factory.collect(actor, { ids, signal });
				const finished = new Set(results.filter((r) => r.status !== "waiting").map((r) => r.id));
				return delivery({
					results: resultView(results),
					outstanding: ids.filter((id) => !finished.has(id)),
				});
			},
		}),
		defineTool({
			name: "await_results",
			label: "Await results",
			description:
				"Poll at the live lead, otherwise collect child summaries and evidence references. Defaults to all uncollected direct children. Set any to wake on the first result. Returns early with status waiting when a child asks a question.",
			parameters: Type.Object({ ids: Type.Optional(Type.Array(Type.String())), any: Type.Optional(Type.Boolean()) }),
			executionMode: "sequential",
			async execute(_id, params, signal) {
				const factory = getFactory();
				return delivery(
					resultView(
						await factory.collect(actor, { ...params, signal, poll: factory.detachedLead && actor === LEAD }),
					),
				);
			},
		}),
		defineTool({
			name: "message",
			label: "Message",
			description:
				"Steer a descendant. Supply questionId to answer a direct child explicitly. Use a decision ID as id to record the user’s answer. Grant revisions only to direct children.",
			parameters: Type.Object({
				questionId: optionalString,
				inputs: inputRefs,
				id: Type.String(),
				text: Type.String({ pattern: "\\S" }),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const factory = getFactory();
				if (actor === LEAD && factory.state.decisions.has(params.id))
					return toolOutput(await factory.work.answer(params.id, params.text));
				const outcome = await factory.message(actor, params.id, params.text, params.inputs, params.questionId);
				return toolOutput(outcome === "answered" ? "Answered. The child continues." : "Steering queued.");
			},
		}),
		defineTool({
			name: "cancel",
			label: "Cancel",
			description:
				"Stop an assignment subtree, a work item or a background operation. Accepted changes remain on the task branch.",
			parameters: Type.Object({ id: Type.String() }),
			executionMode: "sequential",
			async execute(_id, params) {
				const factory = getFactory();
				await factory.cancelTarget(actor, params.id);
				return toolOutput(
					factory.state.operations.has(params.id)
						? "Cancellation requested. Inspect the operation for the outcome."
						: "Stopped.",
				);
			},
		}),
	];
}

function askTool(getFactory: GetFactory, actor: string) {
	return defineTool({
		name: "ask",
		label: "Ask",
		description:
			actor === LEAD
				? "Escalate only material product or authorization decisions. Give context, choices with pros and cons, recommendation (exact label), rationale, affected work and waiting direct run IDs. Resolve implementation details yourself."
				: "Ask your parent to resolve a boundary or reconsider a design. Waits without losing work.",
		parameters:
			actor === LEAD
				? Type.Object({
						...decisionSchema.properties,
						work: Type.Optional(Type.Array(Type.String())),
						ids: Type.Optional(Type.Array(Type.String())),
					})
				: questionSchema,
		executionMode: "sequential",
		async execute(_id, params, signal, _update, ctx) {
			const factory = getFactory();
			if (actor === LEAD && factory.tracksWork) {
				const { work, ids, question, context, choices, recommendation, rationale, supportingEvidence } =
					params as DecisionRequest & {
						work?: string[];
						ids?: string[];
					};
				if (!choices)
					throw new Error(
						"Give context, at least two choices with pros and cons, an exact recommended label and rationale.",
					);
				const decision = factory.work.raise(
					{ question, context, choices, recommendation, rationale, supportingEvidence },
					work,
					ids,
				);
				return toolOutput({ id: decision.id, work: decision.work, questions: decision.questions });
			}
			const answer = actor === LEAD ? await askUser(ctx, params) : await getFactory().ask(actor, params, signal);
			return toolOutput(answer);
		},
	});
}

const noAnswer = prompt("followups", "no-answer");
const other = "Other (type an answer)";

/** The user is the root's parent. Without a dialog-capable interface, the root decides alone. */
export async function askUser(
	ctx: ExtensionContext,
	{ question, context, choices, options, recommendation, rationale }: DecisionRequest,
) {
	if (!ctx.hasUI) return noAnswer;
	options = choices?.map((choice) => choice.label) ?? options;
	const title = [
		question,
		context,
		...(choices ?? []).map((c) => `${c.label}  + ${c.pros}  − ${c.cons}`),
		recommendation && `Recommended: ${recommendation}`,
		rationale,
	]
		.filter(Boolean)
		.join("\n");
	let answer = options?.length ? await ctx.ui.select(title, [...options, other]) : undefined;
	if (!options?.length || answer === other) answer = await ctx.ui.input(title, recommendation);
	return answer?.trim() ? answer : noAnswer;
}
