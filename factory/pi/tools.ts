// The model-facing tools. Translate tool arguments here and keep workflow decisions in core/.
import { defineTool, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentProfile } from "../core/config.ts";
import { assignmentSchema, LEAD, type QuestionRequest, questionSchema } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { allowedJobActions } from "../core/permissions.ts";
import { inspect, loadView, resultView } from "../core/views.ts";
import { delivery, toolOutput } from "./context.ts";
import { jobTool } from "./job-tool.ts";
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
	if (profile.capabilities.includes("delegate")) tools.push(...delegationTools(getFactory, actor));
	const actions = allowedJobActions(actor, profile);
	if (actions.length) tools.push(jobTool(getFactory, actor, actions));
	return tools;
}

function inspectTool(getFactory: GetFactory, actor: string) {
	return defineTool({
		name: "inspect",
		label: "Inspect",
		description:
			"Inspect load and inventory, filtered agents, one ID, artifact@revision, child trace or toolCallId. Offset and limit are characters.",
		parameters: Type.Object({
			id: optionalString,
			filter: Type.Optional(Type.Enum(["active", "stale", "patches", "attention"] as const, { type: "string" })),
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
			const view = inspect(factory.state, actor, params.id, params.trace, params.filter);
			if (params.id) return toolOutput(view, params.offset, params.limit);
			return toolOutput(
				{
					load: loadView(factory.state, actor, factory.slots.limit),
					requiredCheck: actor === LEAD ? await factory.requiredCheck() : undefined,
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
				"Start parallel assignments. Shared inputs apply to all. Set wait to collect until done, a question or launch error. Edits need a job. Use snapshot with one patch for isolated review tests.",
			parameters: Type.Object({
				inputs: inputRefs,
				assignments: Type.Array(assignmentSchema, { minItems: 1 }),
				wait: Type.Optional(Type.Boolean()),
			}),
			executionMode: "sequential",
			async execute(_id, params, signal) {
				const factory = getFactory();
				const started = await factory.dispatch(actor, params.assignments, params.inputs, signal);
				if (!params.wait || started.some((item) => "error" in item)) return delivery(started);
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
				"Collect child summaries and evidence references. Defaults to all uncollected direct children. Set any to wake on the first result. Returns early with status waiting when a child asks a question.",
			parameters: Type.Object({ ids: Type.Optional(Type.Array(Type.String())), any: Type.Optional(Type.Boolean()) }),
			executionMode: "sequential",
			async execute(_id, params, signal) {
				return delivery(resultView(await getFactory().collect(actor, { ...params, signal })));
			},
		}),
		defineTool({
			name: "message",
			label: "Message",
			description: "Answer or steer a child. Grant revised inputs to direct children only.",
			parameters: Type.Object({ inputs: inputRefs, id: Type.String(), text: Type.String({ pattern: "\\S" }) }),
			executionMode: "sequential",
			async execute(_id, params) {
				const outcome = await getFactory().message(actor, params.id, params.text, params.inputs);
				return toolOutput(outcome === "answered" ? "Answered. The child continues." : "Steering queued.");
			},
		}),
		defineTool({
			name: "cancel",
			label: "Cancel",
			description: "Stop this assignment and its descendants, retaining evidence.",
			parameters: Type.Object({ id: Type.String() }),
			executionMode: "sequential",
			async execute(_id, params) {
				await getFactory().cancel(actor, params.id);
				return toolOutput("Stopped.");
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
				? "Ask the user for a decision that changes the original requirements. Waits for the answer."
				: "Ask your parent to resolve a boundary or reconsider a design. Waits without losing work.",
		parameters: questionSchema,
		executionMode: "sequential",
		async execute(_id, params, signal, _update, ctx) {
			const answer = actor === LEAD ? await askUser(ctx, params) : await getFactory().ask(actor, params, signal);
			return toolOutput(answer);
		},
	});
}

const noAnswer = "No answer from the user. Decide within the original requirements and report the assumption.";
const other = "Other (type an answer)";

/** The user is the root's parent. Without a dialog-capable interface, the root decides alone. */
export async function askUser(ctx: ExtensionContext, { question, options, recommendation }: QuestionRequest) {
	if (!ctx.hasUI) return noAnswer;
	const title = recommendation ? `${question}\nRecommended: ${recommendation}` : question;
	let answer = options?.length ? await ctx.ui.select(title, [...options, other]) : undefined;
	if (!options?.length || answer === other) answer = await ctx.ui.input(title, recommendation);
	return answer?.trim() ? answer : noAnswer;
}
