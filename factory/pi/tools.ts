// The model-facing tools. Translate tool arguments here and keep workflow decisions in core/.
import { defineTool, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentProfile } from "../core/config.ts";
import { assignmentSchema, LEAD, type QuestionRequest, questionSchema } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { allowedJobActions } from "../core/permissions.ts";
import { digest, inspect } from "../core/views.ts";
import { toolOutput } from "./context.ts";
import { jobTool } from "./job-tool.ts";
import { workspaceTools } from "./workspace-tools.ts";

type GetFactory = () => Factory;
const optionalString = Type.Optional(Type.String());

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
			"List jobs, agents and artifacts, or inspect one ID, artifact@revision, child trace, or earlier tool result by call ID. Offset and limit are characters.",
		parameters: Type.Object({
			id: optionalString,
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
			return toolOutput(inspect(getFactory().state, actor, params.id, params.trace), params.offset, params.limit);
		},
	});
}

function delegationTools(getFactory: GetFactory, actor: string): ToolDefinition[] {
	return [
		defineTool({
			name: "delegate",
			label: "Delegate",
			description:
				"Start one assignment or a parallel batch and return IDs immediately. For workers include settled decisions, references, scope, acceptance and escalateIf. Pin shared evidence via inputs. Scouts and reviewers default to read-only. Use snapshot for isolated review tests. Edits need an open job.",
			parameters: Type.Object({ assignments: Type.Array(assignmentSchema, { minItems: 1 }) }),
			executionMode: "sequential",
			async execute(_id, params) {
				const started = [];
				for (const assignment of params.assignments) {
					try {
						started.push({ id: await getFactory().delegate(actor, assignment), profile: assignment.profile });
					} catch (error) {
						started.push({ profile: assignment.profile, error: String(error) });
					}
				}
				return toolOutput(started);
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
				return toolOutput(digest(await getFactory().collect(actor, { ...params, signal })));
			},
		}),
		defineTool({
			name: "message",
			label: "Message",
			description: "Answer a waiting direct child's question, or send a correction to any running descendant.",
			parameters: Type.Object({ id: Type.String(), text: Type.String({ pattern: "\\S" }) }),
			executionMode: "sequential",
			async execute(_id, params) {
				const outcome = await getFactory().message(actor, params.id, params.text);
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
				: "Ask your parent for a decision outside your contract. Waits for the answer and keeps your work.",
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
