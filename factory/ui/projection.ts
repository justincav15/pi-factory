// Project the active branch and bounded, displayable SDK output without adding model context.
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AgentSessionEvent, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { worktreeInfo } from "../core/cleanup.ts";
import { artifactRef, currentInputs, LEAD, type Run } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { overlaps } from "../core/impact.ts";
import { reportTotals } from "../core/report.ts";
import { brief, summarizeRun, workView } from "../core/views.ts";
import { workflowFor } from "../core/workflows/runs.ts";
import { measureLead } from "../pi/report.ts";

export interface Line {
	label: string;
	text: string;
	time: number;
	error?: boolean;
}
function lines(message: AgentMessage, includeCalls = true): Line[] {
	if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
	const time = message.timestamp;
	const content = message.content;
	const text =
		typeof content === "string"
			? content
			: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	if (message.role === "assistant") {
		const calls = includeCalls
			? message.content.flatMap((p) =>
					p.type === "toolCall"
						? [{ time, label: p.name, text: brief(JSON.stringify(p.arguments, null, 2), 12000) }]
						: [],
				)
			: [];
		return [
			...(text || message.errorMessage
				? [
						{
							time,
							label: "lead",
							text: brief(text || message.errorMessage || "", 32000),
							error: !!message.errorMessage,
						},
					]
				: []),
			...calls,
		];
	}
	return [
		{
			time,
			label: message.role === "user" ? "you" : message.toolName,
			text: brief(text, 12000),
			error: message.role === "toolResult" && message.isError,
		},
	];
}
export function transcript(entries: SessionEntry[]) {
	return entries.flatMap((entry) => (entry.type === "message" ? lines(entry.message) : []));
}

function within(folder: string, path: string) {
	if (!realpathSync(path).startsWith(realpathSync(folder) + sep)) throw new Error("File outside this session.");
}
export function trace(factory: Factory, id: string) {
	const run = factory.state.run(id);
	if (!run.trace) return [];
	within(join(factory.state.directory, "traces", id), run.trace);
	const entries = parseSessionEntries(readFileSync(run.trace, "utf8"));
	return transcript(entries.filter((e): e is SessionEntry => e.type !== "session")).map((l) => ({
		...l,
		label: l.label === "lead" ? run.assignment.profile : l.label === "you" ? "Assignment" : l.label,
	}));
}
export function artifact(factory: Factory, key: string) {
	const { state } = factory;
	const item = state.artifactFor(LEAD, key);
	within(join(state.directory, "artifacts"), item.reference);
	return state.readArtifact(key);
}

export function preview(event: AgentSessionEvent, previous?: Line): Line | undefined {
	const time = Date.now();
	if (event.type === "tool_execution_start")
		return { label: event.toolName, time, text: brief(JSON.stringify(event.args, null, 2), 700) };
	if (event.type === "tool_execution_end" || event.type === "tool_execution_update") {
		const value = event.type === "tool_execution_end" ? event.result : event.partialResult;
		const text = value?.content
			?.filter((p: { type: string }) => p.type === "text")
			.map((p: { text: string }) => p.text)
			.join("\n");
		if (text)
			return {
				label: event.toolName,
				time,
				text: text.slice(-700),
				error: event.type === "tool_execution_end" && event.isError,
			};
	}
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
		return {
			label: "Writing",
			time,
			text: ((previous?.label === "Writing" ? previous.text : "") + event.assistantMessageEvent.delta).slice(-700),
		};
	}
	if (event.type === "message_end" && event.message.role === "assistant") {
		const last = lines(event.message).at(-1);
		if (last) return { ...last, label: last.label === "lead" ? "Reply" : last.label, text: brief(last.text, 700) };
	}
	return undefined;
}

export function snapshot(
	factory: Factory,
	entries: SessionEntry[],
	id: string,
	cwd: string,
	busy: boolean,
	live: Map<string, Line>,
	error?: string,
	submissions: { status: string; text: string; error?: string }[] = [],
) {
	const { state, profiles } = factory;
	const now = Date.now();
	const measure = measureLead(entries, undefined, now, state);
	const report = reportTotals(state, measure, undefined, now);
	const stats = new Map(report.agents.map((r) => [r.id, r]));
	const current = new Map(workView(state).map((w) => [w.id, w]));
	const conflicts = overlaps(state);
	const runs = [...state.runs.values()].map((run) => {
		const summary = summarizeRun(state, run);
		const data = stats.get(run.id)!;
		return {
			...summary,
			// Stopping an attempt that another one beat is no failure.
			status: run.unused && summary.status === "cancelled" ? "unused" : summary.status,
			/** The workflow this run works for. */
			within: workflowFor(state, run)?.id,
			overlaps: conflicts.get(run.id) ?? [],
			worktree: worktreeInfo(factory, run),
			review: data.review,
			notify: data.notify,
			priced: data.priced,
			executionMs: data.executionMs,
			queueMs: data.queueMs,
			team: run.profile.team,
			started: run.started,
			ended: run.ended,
			thinking: run.profile.thinking,
			workspace: run.assignment.workspace,
			scope: run.assignment.scope,
			inputs: currentInputs(run),
			guidance: [...(run.assignment.decisions ?? []), ...(run.assignment.constraints ?? [])],
			references: run.assignment.references,
			escalateIf: run.assignment.escalateIf,
			// The agent's activity has the full text. Keep every refresh small.
			notes: run.assignment.evidence?.map(({ label, text }) => ({ label, text: brief(text) })),
			acceptance: run.assignment.acceptance,
			...described(run),
			check: run.check,
			preview: live.get(run.id),
			trace: !!run.trace,
		};
	});
	const chat = entries.flatMap((e) =>
		e.type === "message" && (e.message.role === "user" || e.message.role === "assistant")
			? lines(e.message, false)
			: [],
	);
	return {
		id,
		project: basename(cwd),
		cwd,
		busy,
		submissions,
		metrics: {
			...report.metrics,
			verifiedOutcomes: report.verifiedOutcomes,
			costPerVerifiedOutcome: report.costPerVerifiedOutcome,
			reassignments: report.reassignments,
			queueMs: report.queueMs,
			verificationFailures: report.verificationFailures,
			failedCost: report.failedCost,
			verifiedPerHour: report.verifiedPerHour,
		},
		error,
		workflows: report.workflows,
		limit: factory.slots.limit,
		active: state.activeJobId,
		roles: Object.entries(profiles).map(([name, p]) => ({
			name,
			team: p.team,
			model: p.model,
			purpose: p.purpose,
			thinking: p.thinking,
		})),
		lead: measure.lead,
		peak: measure.peakConcurrency,
		series: measure.samples.concurrency,
		preview: live.get(LEAD),
		chat,
		runs,
		work: [...state.work.values()].map((item) => ({
			...item,
			phase: current.get(item.id)?.phase ?? item.status,
			blocked: current.get(item.id)?.blocked ?? [],
			stale: current.get(item.id)?.requirementsChanged,
		})),
		decisions: [...state.decisions.values()],
		operations: [...state.operations.values()],
		jobs: [...state.jobs.values()].map((job) => ({ ...job, worktree: worktreeInfo(factory, job) })),
		artifacts: [...state.artifacts.values()].map((a) => ({
			key: artifactRef(a),
			kind: a.kind,
			job: a.job,
			title: a.title,
			owner: a.owner,
			inputs: a.inputs,
			stale: state.staleInputs([artifactRef(a)]),
		})),
	};
}
export type Snapshot = ReturnType<typeof snapshot>;

/** A line that tells this agent apart, and the full objective when it says more. */
function described({ assignment: { objective, label } }: Run) {
	const headline = objective.split(/\n\s*\n/)[0].replace(/\s+/g, " ");
	return {
		objective: label ? `${label}: ${headline}` : headline,
		goal: headline === objective ? undefined : brief(objective, 4000),
	};
}
