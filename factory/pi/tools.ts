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
	Type.Array(Type.String({ pattern: "\\S" }), { description: "Saved work to pin, by exact version, e.g. a-123@2." }),
);

/** Resolve the current factory at call time because Pi can switch sessions without re-registering tools. */
export function buildTools(getFactory: GetFactory, actor: string, profile: AgentProfile): ToolDefinition[] {
	const tools = workspaceTools(getFactory, actor, profile);
	tools.push(inspectTool(getFactory, actor, profile), askTool(getFactory, actor));
	if (profile.capabilities.includes("delegate")) {
		tools.push(...delegationTools(getFactory, actor));
		if (mayStartWorkflows(profile)) tools.push(workflowTool(getFactory, actor));
		if (actor === LEAD)
			tools.push(
				defineTool({
					name: "work",
					label: "Work",
					executionMode: "sequential",
					description: [
						"Track what the user asked for. Delegate with the task's ID.",
						"create(request, workstream, priority, after, schedulingNote, jobId): Record a request that has no branch yet.",
						"update(id, request, workstream, priority, after, schedulingNote, jobId): Change its order or grouping. request adds requirements and tells its agents.",
						"defer(id), resume(id): Hold back new agents, or let them start again.",
						"cancel(id): Stop the task and its agents.",
						"complete(id, evidence): Close it once its branch is verified, or cite saved work if it has none.",
					].join("\n"),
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

const filters = {
	active: "still running",
	attention: "problems and questions",
	patches: "waiting for a decision",
	stale: "built on older inputs",
	work: "open tasks and decisions",
	impact: "what overlaps with paths or an id",
	all: "everything",
};

/** Only a role that delegates has agents to look over, and only the lead has tasks. */
function inspectTool(getFactory: GetFactory, actor: string, { capabilities }: AgentProfile) {
	const lead = actor === LEAD;
	const delegates = lead || capabilities.includes("delegate");
	const offered = Object.entries(filters).filter(([name]) => lead || (name !== "work" && name !== "impact"));
	const page = {
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1 })),
	};
	const overview = {
		filter: Type.Optional(Type.Enum(offered.map(([name]) => name) as (keyof typeof filters)[], { type: "string" })),
		trace: Type.Optional(Type.Boolean()),
		...(lead ? { paths: Type.Optional(Type.Array(Type.String())) } : {}),
	};
	return defineTool({
		name: "inspect",
		label: "Inspect",
		description: [
			delegates
				? `Read one thing in full by id: an agent, ${lead ? "a task, a job, a decision, an operation " : ""}or saved work such as a-123@2. trace shows what an agent did.`
				: "Read pinned or saved work in full by id, such as a-123@2.",
			"toolCallId brings back a tool result that was shortened.",
			delegates &&
				`Without an id it shows the current load and what is open. filter picks what to list: ${offered.map(([name, what]) => `${name} (${what})`).join(", ")}.`,
			"Long text comes in pages, with offset and limit in characters.",
		]
			.filter(Boolean)
			.join(" "),
		parameters: Type.Object({
			id: optionalString,
			toolCallId: optionalString,
			...(delegates ? overview : {}),
			...page,
		}),
		async execute(_id, input, _signal, _update, ctx) {
			const params = input as typeof input & {
				filter?: keyof typeof filters;
				trace?: boolean;
				paths?: string[];
			};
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
	const lead = actor === LEAD;
	return [
		defineTool({
			name: "delegate",
			label: "Delegate",
			description: [
				"Start one or more agents at the same time. Give each its own outcome, and pin what they share in inputs. Returns a run ID or an error for each.",
				lead
					? "Writable work needs a job, and in live mode the task ID that job create returns."
					: "Set wait to get their results in this call.",
				"To have a change tested, use workspace snapshot and pin its patch.",
			].join(" "),
			parameters: Type.Object({
				inputs: inputRefs,
				...(lead
					? {
							work: Type.Optional(Type.String({ description: "Task ID." })),
							jobId: optionalString,
							notify: Type.Optional(
								Type.Enum(["asReady", "batch"] as const, {
									type: "string",
									description:
										"batch groups successes that belong together, for up to 30 seconds. Problems and questions never wait. Default asReady.",
								}),
							),
						}
					: {}),
				assignments: Type.Array(assignmentSchema, { minItems: 1 }),
				wait: Type.Optional(
					Type.Boolean(lead ? { description: "Return the results here. Has no effect in live mode." } : {}),
				),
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
			description: lead
				? "Collect results. In live mode they reach you anyway, and this returns what is ready without waiting. Otherwise it waits, and any returns at the first one."
				: "Wait for the agents you started and get their results. any returns at the first one. A question from an agent returns early with status waiting.",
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
			description: [
				"Send a running agent a correction or a new detail. With questionId, answer its question.",
				lead && "With a decision's ID as id, record what the user answered.",
				"inputs gives an agent you started newer versions of saved work.",
			]
				.filter(Boolean)
				.join(" "),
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
			description: `Stop ${lead ? "a task, a background operation, or " : ""}an agent and everything under it. Changes you already accepted stay.`,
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

// The lead describes each choice in full, so it needs no second list of plain options.
const { options: _, ...leadDecision } = decisionSchema.properties;

function askTool(getFactory: GetFactory, actor: string) {
	return defineTool({
		name: "ask",
		label: "Ask",
		description:
			actor === LEAD
				? "Put a decision to the user. Give at least two real choices with what each costs, and recommend one. work lists the tasks it holds up, and ids the agents waiting on it. In live mode the answer comes later."
				: "Ask your lead to settle something you should not decide alone. You keep your place and continue once the answer comes.",
		parameters:
			actor === LEAD
				? Type.Object({
						...leadDecision,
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
