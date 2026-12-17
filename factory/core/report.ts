// Derive a job or whole-branch report from Pi history and the latest state of each run.
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { assertWorkspace, workingTree } from "../workspace/git.ts";
import type { Job, Run } from "./contracts.ts";
import { factoryChange, type SessionState } from "./state.ts";

export type FactoryReport = ReturnType<typeof buildReport>;

/** An omitted job ID includes planning and investigation outside a job on the selected Pi branch. */
export function buildReport(state: SessionState, entries: SessionEntry[], jobId?: string, now = Date.now()) {
	const job = jobId ? state.job(jobId) : undefined;
	const { lead, elapsedMs } = measureLead(entries, jobId, now);
	const agents = [];
	const patches = { accepted: 0, rejected: 0, pending: 0, unreviewed: 0 };
	let delegatedTokens = 0;
	let delegatedCost = 0;
	let reassignments = 0;

	// Each run already contains its own usage, excluding descendants. Never add the Pi receipts again.
	for (const run of state.runs.values()) {
		if (jobId && run.job !== jobId) continue;
		delegatedTokens += run.tokens;
		delegatedCost += run.cost;
		if (run.assignment.reassigns) reassignments++;
		const patch = patchStatus(run);
		if (patch) patches[patch]++;
		agents.push({
			id: run.id,
			parent: run.parent,
			job: run.job,
			profile: run.assignment.profile,
			model: run.profile.model,
			thinking: run.profile.thinking,
			status: run.result?.status ?? "running",
			elapsedMs: run.result?.status === "interrupted" ? null : Math.max(0, (run.ended ?? now) - run.started),
			tokens: run.tokens,
			cost: run.cost,
			patch,
			reassigns: run.assignment.reassigns,
		});
	}

	const tokens = lead.tokens + delegatedTokens;
	return {
		job: job && { id: job.id, objective: job.objective, branch: job.branch, commit: job.commit },
		elapsedMs,
		lead,
		agents,
		tokens,
		cost: lead.cost + delegatedCost,
		delegatedTokens,
		delegatedCost,
		delegatedTokenShare: tokens ? delegatedTokens / tokens : null,
		reassignments,
		patches,
		verification: job && { status: verificationStatus(job), evidence: job.check?.evidence, tree: job.check?.tree },
	};
}

function patchStatus(run: Run) {
	if (!run.candidate) return undefined;
	if (run.integrated) return "accepted";
	if (run.rejection) return "rejected";
	if (run.pending) return "pending";
	return "unreviewed";
}

function verificationStatus(job: Job) {
	if (!job.check) return "not verified";
	if (!job.check.passed) return "failed";
	if (job.commit) return "passed";
	try {
		assertWorkspace(job.cwd, job.branch);
		return workingTree(job.cwd) === job.check.tree ? "passed" : "stale";
	} catch {
		return "worktree unavailable";
	}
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
function measureLead(entries: SessionEntry[], jobId: string | undefined, now: number) {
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

	function account(usage: Usage) {
		tokens += calculateContextTokens(usage);
		cost += usage.cost.total;
	}

	function flush() {
		if (!pending) return;
		if (!jobId || selected === jobId) {
			account(pending.usage);
			models.add(`${pending.provider}/${pending.responseModel ?? pending.model}`);
			peakContextTokens = Math.max(peakContextTokens, calculateContextTokens(pending.usage));
			if (pending.durationMs !== undefined) {
				hasTiming = true;
				inferenceMs += pending.durationMs;
			}
		}
		pending = undefined;
	}

	for (const entry of entries) {
		const change = factoryChange(entry);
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
				if (!requestsJobSelection(pending)) flush();
			}
		}
		if (jobId && selected !== jobId) continue;
		if (entry.type === "usage" && entry.kind !== "subagent") account(entry.usage);
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) account(entry.usage);
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage)
			account(entry.message.usage);
	}
	flush();
	if (!jobId && entries.length) started = Date.parse(entries[0].timestamp);
	return {
		elapsedMs: started === undefined ? null : Math.max(0, (finished ?? now) - started),
		lead: {
			models: [...models],
			tokens,
			cost,
			peakContextTokens: peakContextTokens || null,
			inferenceMs: hasTiming ? inferenceMs : null,
		},
	};
}
