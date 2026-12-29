// Reports go to the operator. Never send these views back through the model's message history.
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { LEAD, runRecords } from "../core/contracts.ts";
import { deliveryText } from "../core/delivery.ts";
import { Measurements } from "../core/measurements.ts";
import { buildReport, type FactoryReport, type LeadMeasure } from "../core/report.ts";
import type { SessionState } from "../core/state.ts";
import { brief } from "../core/views.ts";
import { factoryChange } from "./journal.ts";

export const REPORT_ENTRY = "factory.report.v1";
const pageSize = 16;

export async function showFinishedJob(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionState, id: string) {
	const report = await reportFor(state, ctx.sessionManager.getBranch(), id);
	if (ctx.mode === "tui") ctx.ui.notify(formatReport(report), "info");
	else if (ctx.mode === "print") process.stderr.write(`\n${formatReport(report)}\n`);
	else pi.appendEntry(REPORT_ENTRY, report);
}

export async function reportCommand(state: SessionState, ctx: ExtensionContext, args: string) {
	const [target, page = "1", extra] = args.split(/\s+/);
	if (extra || !/^[1-9]\d*$/.test(page)) throw new Error("Usage: /report [job-id|session] [page]");
	const jobId = target === "session" ? undefined : target || state.activeJobId;
	return formatReport(await reportFor(state, ctx.sessionManager.getBranch(), jobId), Number(page));
}

/** Measure the lead from the selected Pi branch, then build the report. */
export function reportFor(state: SessionState, entries: SessionEntry[], jobId?: string, now = Date.now()) {
	return buildReport(state, measureLead(entries, jobId, now, state), jobId, now);
}

export function formatReport(report: FactoryReport, page = 1): string {
	const { job, lead, agents, verification, patches, delegatedTokenShare } = report;
	const pages = Math.max(1, Math.ceil(agents.length / pageSize));
	if (page > pages) throw new Error(`Report has ${pages} page(s).`);
	const models = lead.models.join(", ") || "no recorded model";
	const timing = lead.inferenceMs === null ? "" : ` · ${duration(lead.inferenceMs)} inference`;
	const lines = [
		job ? `${job.id} · ${brief(job.objective.replace(/\s+/g, " "), 90)}` : "Factory session · selected Pi branch",
		`Elapsed ${duration(report.elapsedMs)} · ${tokens(report.tokens)} tokens · reported cost ${money(report.cost, report.metrics.pricing === "reported")}`,
		`Peak lead context ${lead.peakContextTokens ? tokens(lead.peakContextTokens) : "n/a"}${timing} · ${lead.turns} lead turns`,
	];
	const { usage, metrics } = report;
	if (metrics.pricing !== "reported") lines.push(`Pricing ${metrics.pricing}. Totals include only reported charges.`);
	lines.push(
		`Cache read ${tokens(usage.cacheRead)} · write ${tokens(usage.cacheWrite)} · ${usage.compactions} compactions`,
		`Read-only assignments ${money(report.readOnlyCost)} · unsuccessful runs ${money(report.failedCost, metrics.failedPriced)}`,
	);
	if (report.sharedLead) lines.push("Shared lead usage is in /report session.");
	if (report.verifiedOutcomes)
		lines.push(
			`${report.verifiedOutcomes} verified ${report.verifiedOutcomes === 1 ? "task" : "tasks"} · ${report.costPerVerifiedOutcome === null ? "n/a" : money(report.costPerVerifiedOutcome)} per verified task${report.verifiedPerHour === null ? "" : ` · ${report.verifiedPerHour.toFixed(2)} verified tasks per hour`}`,
		);
	if (metrics.checks)
		lines.push(
			`Verification ${duration(metrics.verificationMs)} · ${metrics.firstPassed}/${metrics.firstChecks} job revisions passed first check`,
		);
	if (metrics.reviews)
		lines.push(
			`${metrics.reviews} reviews · ${metrics.findings} findings · ${metrics.failuresAfterReview} later job check failures`,
		);
	if (metrics.wakes)
		lines.push(
			`${metrics.results} results in ${metrics.wakes} lead wakes · ${(metrics.results / metrics.wakes).toFixed(1)} per wake`,
		);
	if (metrics.decisions)
		lines.push(
			`${metrics.decisions} decisions · ${metrics.openDecisions} pending · ${duration(metrics.decisionMs)} total wait`,
		);
	for (const item of report.work.slice(0, 8))
		lines.push(
			`${item.id} ${item.status} · ${item.runs} runs · ${money(item.cost)} · ${brief(item.objective.replace(/\s+/g, " "), 60)}`,
		);
	if (report.work.length > 8) lines.push(`${report.work.length - 8} more work items`);
	if (report.verificationFailures) lines.push(`Failed checks ${report.verificationFailures}`);
	if (report.questions.children || report.questions.user)
		lines.push(`Questions ${report.questions.children} from children · ${report.questions.user} to the user`);
	if (verification)
		lines.push(`Verification ${verification.status}${verification.evidence ? ` · ${verification.evidence}` : ""}`);
	if (job) lines.push(`${job.branch} · ${job.commit?.slice(0, 12) ?? "open"}`);
	if (job?.delivery) lines.push(deliveryText(job.delivery));
	if (!agents.length) return [...lines, `Lead · ${models}`].join("\n");

	const share = delegatedTokenShare === null ? "n/a" : `${(100 * delegatedTokenShare).toFixed(1)}%`;
	lines.push(
		`Delegated ${tokens(report.delegatedTokens)} tokens (${share}) · ${money(
			report.delegatedCost,
			agents.every((a) => a.priced),
		)} · ${duration(metrics.executionMs)} running · reassignments ${report.reassignments} (${money(metrics.reworkCost, metrics.reworkPriced)})`,
		`Peak concurrency ${report.peakConcurrency} · ${duration(report.dispatchMs)} dispatch · ${duration(report.queueMs)} queued · ${lead.turnsAfterDelegation} lead turns after delegation`,
		...Object.entries(report.profiles)
			.filter(([name]) => name !== LEAD)
			.map(([name, total]) => `${name} · ${tokens(total.tokens)} tokens · ${money(total.cost)}`),
		...Object.entries(report.workflows).map(
			([name, total]) =>
				`Workflow ${name} · ${total.completed} of ${total.runs} completed · ${total.workers} workers, ${total.unused} set aside · ${money(total.cost, total.priced)}`,
		),
		`Patches ${patches.accepted} accepted, ${patches.rejected} rejected, ${patches.unreviewed} unreviewed, ${patches.pending} pending`,
		`Lead · ${models} · ${tokens(lead.tokens)} tokens · ${money(lead.cost, metrics.leadPriced)}`,
		...agentRows(agents, (page - 1) * pageSize),
	);
	if (pages > 1) {
		const next = page < pages ? page + 1 : 1;
		lines.push(`Page ${page}/${pages} · /report ${job?.id ?? "session"} ${next}`);
	}
	return lines.join("\n");
}

function agentRows(agents: FactoryReport["agents"], start: number) {
	const lines: string[] = [];
	const children = new Map<string, typeof agents>();
	for (const agent of agents) {
		const siblings = children.get(agent.parent) ?? [];
		siblings.push(agent);
		children.set(agent.parent, siblings);
	}
	let index = 0;
	function walk(parent: string, prefix: string) {
		const group = children.get(parent) ?? [];
		for (const [i, agent] of group.entries()) {
			const last = i === group.length - 1;
			if (index >= start && index < start + pageSize) {
				const label = `${prefix}${last ? "└─" : "├─"} ${agent.profile}`;
				const status = agent.patch ?? agent.status;
				const asked = agent.questions ? ` · ${agent.questions} asked` : "";
				lines.push(
					`${label} · ${agent.model} · ${duration(agent.elapsedMs)} · ${tokens(agent.tokens)} tokens · ${agent.priced ? money(agent.cost) : "pricing incomplete"} · ${status}${asked} · ${agent.id}`,
				);
			}
			index++;
			if (index >= start + pageSize) return;
			walk(agent.id, prefix + (last ? "   " : "│  "));
		}
	}
	walk(LEAD, "");
	return lines;
}

function duration(ms: number | null) {
	if (ms === null) return "n/a";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = Math.floor(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function tokens(count: number) {
	return count.toLocaleString("en-US");
}

function money(cost: number, priced = true) {
	if (!priced) return cost ? `≥$${cost.toFixed(4)}` : "n/a";
	return cost > 0 && cost < 0.0001 ? "<$0.0001" : `$${cost.toFixed(4)}`;
}

function requestsJobSelection(message: AssistantMessage) {
	return message.content.some(
		(part) =>
			part.type === "toolCall" &&
			part.name === "job" &&
			(part.arguments.action === "create" ||
				part.arguments.action === "select" ||
				part.arguments.action === "reopen"),
	);
}

// A selection changes inside a tool call, after Pi has recorded the assistant request that made it.
// Hold that request until the next message so creating or selecting a job charges the destination.
export function measureLead(
	entries: SessionEntry[],
	jobId: string | undefined,
	now: number,
	state: SessionState,
): LeadMeasure {
	const sharedLead = !!jobId && [...state.work.values()].some((w) => w.job === jobId);
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, compactions: 0 };
	const includes = (run: { job?: string; work?: string }) =>
		!jobId || (run.job ?? (run.work && state.item(run.work).job)) === jobId;
	const samples = new Measurements();
	function count(value: Usage, actor = LEAD) {
		// Public Pi usage receipts also use zero when the provider supplies no rates.
		if (calculateContextTokens(value) > 0 && value.cost.total === 0) samples.unpriced.add(actor);
		usage.input += value.input;
		usage.output += value.output;
		usage.cacheRead += value.cacheRead;
		usage.cacheWrite += value.cacheWrite;
	}
	let selected: string | undefined;
	let started: number | undefined;
	let finished: number | undefined;
	let pending: AssistantMessage | undefined;
	const models = new Set<string>();
	let tokens = 0;
	let cost = 0;
	let peakContextTokens = 0;
	let inferenceMs = 0;
	let hasTiming = false;
	let turns = 0;
	let userQuestions = 0;
	let delegated = false;
	let pendingAfterDelegation = false;
	let turnsAfterDelegation = 0;

	function account(usage: Usage) {
		count(usage);
		tokens += calculateContextTokens(usage);
		cost += usage.cost.total;
	}

	function flush() {
		if (!pending) return;
		if (!sharedLead && (!jobId || selected === jobId)) {
			account(pending.usage);
			turns++;
			if (pendingAfterDelegation) turnsAfterDelegation++;
			userQuestions += pending.content.filter((part) => part.type === "toolCall" && part.name === "ask").length;
			models.add(`${pending.provider}/${pending.responseModel ?? pending.model}`);
			peakContextTokens = Math.max(peakContextTokens, calculateContextTokens(pending.usage));
			if (pending.durationMs !== undefined) {
				hasTiming = true;
				inferenceMs += pending.durationMs;
			}
		}
		pending = undefined;
	}

	const runRecord = runRecords();
	for (const entry of entries) {
		const change = factoryChange(entry);
		const changedRun = change && runRecord(change);
		if (!jobId && entry.type === "custom_message" && entry.customType === "factory.results") {
			const details = entry.details as
				| { runs?: unknown[]; questions?: unknown[]; operations?: unknown[] }
				| undefined;
			if (Array.isArray(details?.runs))
				samples.wakes.push({
					at: Date.parse(entry.timestamp),
					results: details.runs.length,
					questions: Array.isArray(details.questions) ? details.questions.length : 0,
					operations: Array.isArray(details.operations) ? details.operations.length : 0,
				});
		}
		if (entry.type === "usage" && entry.kind === "subagent" && entry.note) {
			const run = state.runs.get(entry.note);
			if (run && includes(run)) count(entry.usage, run.id);
		}
		if (change?.kind === "work" && jobId && state.item(change.value.id).job === jobId)
			started ??= Date.parse(entry.timestamp);
		if (changedRun && includes(changedRun)) {
			const run = changedRun;
			samples.run(run, Date.parse(entry.timestamp));
			if (run.parent === LEAD) delegated = true;
		}
		if (change?.kind === "job" && (!jobId || change.value.id === jobId) && change.value.check) {
			samples.check(change.value.check, Date.parse(entry.timestamp), change.value.id);
		}
		if (change?.kind === "select") {
			if (!change.value) flush();
			selected = change.value;
		}
		if (change?.kind === "job" && change.value.id === jobId) {
			started ??= Date.parse(entry.timestamp);
			finished = change.value.commit ? Date.parse(entry.timestamp) : undefined;
		}
		if (entry.type === "message") {
			flush();
			// Keep the final reply that explains a commit. A later conversation is separate.
			if (entry.message.role === "user" && finished !== undefined && selected === jobId) selected = undefined;
			if (entry.message.role === "assistant") {
				pending = entry.message;
				pendingAfterDelegation = delegated;
				if (!requestsJobSelection(pending)) flush();
			}
		}
		if (sharedLead || (jobId && selected !== jobId)) continue;
		if (entry.type === "compaction") usage.compactions++;
		if (entry.type === "usage" && entry.kind !== "subagent") account(entry.usage);
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) account(entry.usage);
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage)
			account(entry.message.usage);
	}
	flush();
	if (!jobId && entries.length) started = Date.parse(entries[0].timestamp);
	return {
		samples: samples.summary(state, jobId, now),
		usage,
		sharedLead,
		peakConcurrency: samples.peakConcurrency,
		verificationFailures: [...samples.checks.values()].filter((c) => !c.passed).length,
		elapsedMs: started === undefined ? null : Math.max(0, (finished ?? now) - started),
		lead: {
			models: [...models],
			tokens,
			cost,
			peakContextTokens: peakContextTokens || null,
			inferenceMs: hasTiming ? inferenceMs : null,
			turns,
			turnsAfterDelegation,
			userQuestions,
		},
	};
}
