// Define what each model sees and how a child returns its final answer.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { AgentProfile, Profiles } from "../core/config.ts";
import { type AgentResult, agentResult, currentInputs, LEAD, type Run } from "../core/contracts.ts";
import { allowedJobActions, mayCall } from "../core/permissions.ts";
import type { SessionState } from "../core/state.ts";
import { brief } from "../core/views.ts";
import { prompt } from "./prompts.ts";

function delegationGuidance(profiles: Profiles, sources: string[] = [], parent?: AgentProfile) {
	const available = Object.entries(profiles)
		.filter(([name, profile]) => mayCall(parent, name, profile))
		.map(([name, profile]) => (profile.purpose ? `${name} (${profile.purpose})` : name))
		.join(", ");
	const delegation = prompt("shared", "delegation", { profiles: available });
	return sources.length
		? `${delegation} Read-only assignments with research (scout by default) can query ${sources.join(", ")} with public terms. Keep project data private.`
		: delegation;
}

/** A workflow delegates, so a role needs both capabilities. */
export function canStartWorkflows({ capabilities }: AgentProfile) {
	return capabilities.includes("workflow") && capabilities.includes("delegate");
}

function workflowGuidance(role: AgentProfile) {
	return canStartWorkflows(role) ? prompt("shared", "workflows") : "";
}

export function leadPrompt(profiles: Profiles, live = false, sources: string[] = []) {
	const { lead } = profiles;
	const actions = allowedJobActions(LEAD, lead);
	if (live)
		return [
			prompt("lead", "live", { instructions: lead.instructions }),
			lead.capabilities.includes("delegate") ? delegationGuidance(profiles, sources) : "",
			workflowGuidance(lead),
			prompt("lead", "requirements"),
			prompt("shared", "evidence"),
		]
			.filter(Boolean)
			.join("\n");
	return [
		prompt("lead", "intro", { instructions: lead.instructions }),
		lead.capabilities.includes("delegate") ? delegationGuidance(profiles, sources) : "",
		workflowGuidance(lead),
		prompt("lead", "requirements"),
		prompt("shared", "evidence"),
		actions.includes("create") ? prompt("lead", "create", { workspaceRules: prompt("shared", "workspace") }) : "",
		actions.includes("finish") ? prompt("lead", "finish") : "",
	]
		.filter(Boolean)
		.join("\n");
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
	return [
		prompt("child", "intro", { profile, workspace, instructions: role.instructions }),
		role.capabilities.includes("delegate") ? delegationGuidance(profiles, sources, role) : "",
		workflowGuidance(role),
		workspace !== "read" ? prompt("child", "scope", { workspaceRules: prompt("shared", "workspace") }) : "",
		prompt("child", "conduct"),
		prompt("shared", "evidence"),
		prompt("child", "finish"),
	]
		.filter(Boolean)
		.join("\n");
}

/** Keep the shared introduction and show the worker where its own part starts in a long plan. */
function planExcerpt(text: string, limit: number, run: Run) {
	if (text.length <= limit || limit < 240) return text.slice(0, limit);
	const anchors = [...(run.assignment.scope ?? []), ...(run.assignment.references ?? [])]
		.map((s) => s.trim())
		.filter((s) => s.length >= 3);
	const index = anchors.map((s) => text.indexOf(s)).find((i) => i >= limit);
	if (index === undefined) return text.slice(0, limit);
	const intro = Math.floor(limit / 3);
	const start = Math.max(intro, index - Math.min(120, Math.floor(limit / 6)));
	const gap = `\n[… offset ${start}]\n`;
	return text.slice(0, intro) + gap + text.slice(start, start + limit - intro - gap.length);
}

/** One preview allowance per child. Keep every exact reference retrievable, even when the preview runs out. */
export function assignmentPrompt(state: SessionState, run: Run) {
	const pins = currentInputs(run);
	const priority = (kind: string) => (kind === "plan" ? 0 : kind === "requirements" ? 1 : 2);
	const artifacts = pins
		.map((id) => ({ id, artifact: state.artifactFor(run.id, id) }))
		.sort((a, b) => priority(a.artifact.kind) - priority(b.artifact.kind));
	let remaining = 4500;
	const inputs = artifacts.map(({ id, artifact: { kind, title, summary } }, index) => {
		const allowance = Math.floor(remaining / (artifacts.length - index));
		const text = allowance ? state.readArtifact(id) : "";
		const content = kind === "plan" ? planExcerpt(text, allowance, run) : text.slice(0, allowance);
		remaining -= content.length;
		return {
			id,
			kind,
			title: brief(title, 120),
			summary: brief(summary, 160),
			content,
			truncated: !allowance || content.length < text.length || undefined,
		};
	});
	// submit_result already carries the requested format.
	const { output: _, ...assignment } = run.assignment;
	return JSON.stringify({ assignment: { ...assignment, inputs: pins }, inputs });
}

export interface ResultSubmission {
	tool: ToolDefinition;
	/** Return the latest submission once. A later prompt needs a fresh one. */
	take(): AgentResult | undefined;
}

const resultSchema = Type.Object({
	status: Type.Enum(["completed", "failed"] as const, { type: "string" }),
	summary: Type.String({ pattern: "\\S" }),
	decisions: Type.Optional(
		Type.Array(Type.String(), { description: "Choices you made inside your contract, for your parent to audit." }),
	),
	findings: Type.Optional(Type.Array(Type.String())),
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
		description: "Finish the assignment after all work and checks. Call it alone.",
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
