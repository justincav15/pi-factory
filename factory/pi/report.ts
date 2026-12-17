// Reports go to the operator. Never send these views back through the model's message history.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LEAD } from "../core/contracts.ts";
import { buildReport, type FactoryReport } from "../core/report.ts";
import type { SessionState } from "../core/state.ts";
import { brief } from "../core/views.ts";

export const REPORT_ENTRY = "factory.report.v1";
const pageSize = 16;

export function showFinishedJob(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionState, id: string) {
	const report = buildReport(state, ctx.sessionManager.getBranch(), id);
	if (ctx.mode === "tui") ctx.ui.notify(formatReport(report), "info");
	else if (ctx.mode === "print") process.stderr.write(`\n${formatReport(report)}\n`);
	else pi.appendEntry(REPORT_ENTRY, report);
}

export function reportCommand(state: SessionState, ctx: ExtensionContext, args: string) {
	const [target, page = "1", extra] = args.split(/\s+/);
	if (extra || !/^[1-9]\d*$/.test(page)) throw new Error("Usage: /report [job-id|session] [page]");
	const jobId = target === "session" ? undefined : target || state.activeJobId;
	return formatReport(buildReport(state, ctx.sessionManager.getBranch(), jobId), Number(page));
}

export function formatReport(report: FactoryReport, page = 1): string {
	const { job, lead, agents, verification, patches, delegatedTokenShare } = report;
	const pages = Math.max(1, Math.ceil(agents.length / pageSize));
	if (page > pages) throw new Error(`Report has ${pages} page(s).`);
	const models = lead.models.join(", ") || "no recorded model";
	const timing = lead.inferenceMs === null ? "" : ` · ${duration(lead.inferenceMs)} inference`;
	const lines = [
		job ? `${job.id} · ${brief(job.objective.replace(/\s+/g, " "), 90)}` : "Factory session · selected Pi branch",
		`Elapsed ${duration(report.elapsedMs)} · ${tokens(report.tokens)} tokens · reported cost ${money(report.cost)}`,
		`Peak lead context ${lead.peakContextTokens ? tokens(lead.peakContextTokens) : "n/a"}${timing}`,
	];
	if (verification)
		lines.push(`Verification ${verification.status}${verification.evidence ? ` · ${verification.evidence}` : ""}`);
	if (job) lines.push(`${job.branch} · ${job.commit?.slice(0, 12) ?? "open"}`);
	if (!agents.length) return [...lines, `Lead · ${models}`].join("\n");

	const share = delegatedTokenShare === null ? "n/a" : `${(100 * delegatedTokenShare).toFixed(1)}%`;
	lines.push(
		`Delegated ${tokens(report.delegatedTokens)} tokens (${share}) · ${money(report.delegatedCost)} · reassignments ${report.reassignments}`,
		`Patches ${patches.accepted} accepted, ${patches.rejected} rejected, ${patches.unreviewed} unreviewed, ${patches.pending} pending`,
		`Lead · ${models} · ${tokens(lead.tokens)} tokens · ${money(lead.cost)}`,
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
				lines.push(
					`${label} · ${agent.model} · ${duration(agent.elapsedMs)} · ${tokens(agent.tokens)} tokens · ${money(agent.cost)} · ${status} · ${agent.id}`,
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

function money(cost: number) {
	return cost > 0 && cost < 0.0001 ? "<$0.0001" : `$${cost.toFixed(4)}`;
}
