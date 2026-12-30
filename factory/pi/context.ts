// Define what each model sees and how a child returns its final answer.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	defineTool,
	type NormalizedBuildSystemPromptOptions,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { AgentProfile, Profiles } from "../core/config.ts";
import { type AgentResult, agentResult, LEAD, type Run } from "../core/contracts.ts";
import { allowedJobActions, mayCall, mayStartWorkflows } from "../core/permissions.ts";
import { prompt } from "./prompts.ts";

type Part = string | false | undefined;

/** Leave out the modules that do not apply. */
function join(parts: Part[], separator = "\n\n") {
	return parts.filter(Boolean).join(separator);
}

/** A role without a description still needs more than a name for its parent to choose it well. */
function describeRole({ purpose, capabilities }: AgentProfile) {
	if (purpose) return purpose;
	const can = [
		capabilities.includes("edit") && "edit files",
		capabilities.includes("verify") && "run commands",
		capabilities.includes("delegate") && "lead other agents",
	].filter(Boolean);
	return can.length ? `Can ${can.join(", ")}.` : "Can only read.";
}

/** What every role that delegates needs. `collecting` says how results reach it. */
function delegation(profiles: Profiles, role: AgentProfile, sources: string[], collecting: string, root = false) {
	if (!role.capabilities.includes("delegate")) return [];
	const roster = Object.entries(profiles)
		.filter(([name, profile]) => mayCall(root ? undefined : role, name, profile))
		.map(([name, profile]) => `- ${name}: ${describeRole(profile)}`);
	return [
		join(
			[
				prompt("shared", "effort"),
				mayStartWorkflows(role) && prompt("shared", "workflows"),
				prompt("shared", "setbacks"),
			],
			"\n",
		),
		join(
			[
				prompt("shared", "team", { roster: roster.join("\n") }),
				sources.length > 0 && prompt("shared", "research", { sources: sources.join(", ") }),
			],
			" ",
		),
		prompt("shared", "assignments"),
		join(
			[collecting, role.capabilities.includes("edit") && prompt("shared", "review"), prompt("shared", "revise")],
			" ",
		),
	];
}

export function leadPrompt(profiles: Profiles, live = false, sources: string[] = []) {
	const { lead } = profiles;
	const finishes = allowedJobActions(LEAD, lead).includes("finish");
	return join([
		prompt("lead", live ? "live" : "foreground", { instructions: lead.instructions }),
		live && prompt("lead", "requests"),
		...delegation(profiles, lead, sources, live ? prompt("lead", "results") : prompt("shared", "results"), true),
		live && prompt("lead", "asking"),
		finishes && (live ? prompt("lead", "deliver") : join([prompt("lead", "finish"), prompt("shared", "git")], " ")),
		prompt("lead", "limits"),
	]);
}

/**
 * Pi opens with a solo coding assistant and a guide to its own docs, which contradicts a lead that delegates.
 * Give the lead one identity instead, and carry over the rules other extensions attach to their tools.
 */
export function leadIdentity(options: NormalizedBuildSystemPromptOptions, own: ReadonlySet<string>) {
	// The user's own system prompt wins.
	if (options.customPrompt) return;
	options.customPrompt = prompt("lead", "identity");
	const rules = [
		...options.selectedTools
			.filter((name) => !own.has(name) && !options.hiddenTools.includes(name))
			.flatMap((name) => options.toolGuidelines[name] ?? []),
		...options.promptGuidelines,
	];
	if (rules.length) options.sections.rules = [...new Set(rules)].map((rule) => `- ${rule}`).join("\n");
}

/** Pi's default prompt as `leadIdentity` leaves it, for a preview before the first turn. */
export function previewIdentity(system: string) {
	const rest = system.replace(/<(tools|rules|docs)>[\s\S]*?<\/\1>\s*/g, "");
	return rest.replace(/^[^<]*/, `${prompt("lead", "identity")}\n\n`);
}

// Project routine output identically on every request. Pi keeps the exact result for inspect.
const previewTools = new Set(["read", "grep", "find", "ls", "bash"]);
export function projectMessages(messages: AgentMessage[]): AgentMessage[] {
	let result: AgentMessage[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (
			message.role !== "toolResult" ||
			message.isError ||
			!previewTools.has(message.toolName) ||
			message.content.some((c) => c.type !== "text")
		)
			continue;
		const text = message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		if (text.length <= 8000) continue;
		result ??= messages.slice();
		result[index] = {
			...message,
			content: [
				{
					type: "text",
					text: `${text.slice(0, 3600)}\n[… ${text.length - 4400} characters omitted. Inspect toolCallId=${message.toolCallId} for exact output.]\n${text.slice(-800)}`,
				},
			],
		};
	}
	return result ?? messages;
}

export function childInstructions(run: Run, profiles: Profiles, sources: string[] = []) {
	return roleInstructions(run.assignment.profile, run.assignment.workspace, run.profile, profiles, sources);
}
export function roleInstructions(
	profile: string,
	workspace: Run["assignment"]["workspace"],
	role: AgentProfile,
	profiles: Profiles,
	sources: string[] = [],
) {
	return join([
		prompt("child", "intro", { profile, instructions: role.instructions }),
		...delegation(profiles, role, sources, prompt("shared", "results")),
		join([prompt("child", workspace), workspace !== "read" && prompt("shared", "git")], " "),
		prompt("child", "deciding"),
		prompt("child", "evidence"),
		prompt("child", "result"),
	]);
}

export interface ResultSubmission {
	tool: ToolDefinition;
	/** Return the latest submission once. A later prompt needs a fresh one. */
	take(): AgentResult | undefined;
}

const resultSchema = Type.Object({
	status: Type.Enum(["completed", "failed"] as const, {
		type: "string",
		description: "completed only if the outcome was reached.",
	}),
	summary: Type.String({ pattern: "\\S", description: "The outcome, what proves it and what is left." }),
	decisions: Type.Optional(Type.Array(Type.String(), { description: "Choices your lead should know about." })),
	findings: Type.Optional(
		Type.Array(Type.String(), { description: "Problems or facts your lead should act on, one each." }),
	),
});

/**
 * A schema-checked final answer replaces parsing the child's last message. Submitting ends the child's turn.
 * A workflow can also ask for data in its own format, which Pi checks before this runs.
 */
export function resultTool(output?: object): ResultSubmission {
	let submitted: AgentResult | undefined;
	const data = Type.Optional(
		Type.Unsafe<unknown>({ ...output, description: "What this assignment asks for. Required when completed." }),
	);
	const tool = defineTool({
		name: "submit_result",
		label: "Submit result",
		description:
			"Hand your result to your lead and end the assignment. Call it by itself, after all work and checks.",
		parameters: Type.Object({ ...resultSchema.properties, ...(output ? { data } : {}) }),
		async execute(_id, params: Static<typeof resultSchema> & { data?: unknown }) {
			if (output && params.status === "completed" && params.data === undefined)
				throw new Error("Include data in the requested format, or submit failed and say why.");
			submitted = {
				...agentResult(params.status, params.summary),
				decisions: params.decisions ?? [],
				findings: params.findings ?? [],
				...(output && { data: params.data }),
			};
			return { content: [{ type: "text", text: "Result recorded." }], details: {}, terminate: true };
		},
	});
	return {
		tool,
		take() {
			const result = submitted;
			submitted = undefined;
			return result;
		},
	};
}

// A one-time reply must preserve every ID, question and outcome. Page evidence separately via inspect.
export function delivery(value: unknown) {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return toolOutput(text, 0, text.length);
}

/** Page large tool responses so the model can retrieve evidence in pieces. */
export function toolOutput(value: unknown, offset = 0, limit = 12000) {
	const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	const end = offset + limit;
	return {
		content: [
			{
				type: "text" as const,
				text:
					text.slice(offset, end) + (text.length > end ? `\n[More available. Inspect with offset ${end}.]` : ""),
			},
		],
		details: { length: text.length },
	};
}
