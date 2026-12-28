// Reduce observed phase transitions, unique checks and delivered wakes without retaining any message content.
import { type Check, type Run, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export function isReview(run: Run) {
	return run.review ?? (run.assignment.workspace === "snapshot" || run.assignment.profile === "reviewer");
}

interface CheckSample {
	job?: string;
	run?: string;
	at: number;
	evidence: string;
	tree: string;
	workVersion?: string;
	passed: boolean;
	durationMs?: number;
}

export interface Wake {
	at: number;
	results: number;
	questions: number;
	operations: number;
}

export class Measurements {
	readonly checks = new Map<string, CheckSample>();
	readonly wakes: Wake[] = [];
	readonly concurrency: { time: number; count: number }[] = [];
	peakConcurrency = 0;
	readonly unpriced = new Set<string>();
	private readonly active = new Map<string, number>();
	private readonly elapsed = new Map<string, number>();
	private readonly reviewed = new Set<string>();
	private readonly first = new Map<string, boolean>();
	private failuresAfterReview = 0;

	run(run: Run, at: number) {
		const before = this.active.size;
		const start = this.active.get(run.id);
		if (runStatus(run) === "running") {
			if (start === undefined) this.active.set(run.id, at);
		} else if (start !== undefined) {
			this.elapsed.set(run.id, (this.elapsed.get(run.id) ?? 0) + Math.max(0, at - start));
			this.active.delete(run.id);
		}
		if (before !== this.active.size) {
			this.concurrency.push({ time: at, count: this.active.size });
			this.peakConcurrency = Math.max(this.peakConcurrency, this.active.size);
		}
		if (run.job && isReview(run) && run.result?.status === "completed") this.reviewed.add(run.job);
		if (run.check) this.check(run.check, at, run.job, run.id);
	}

	check(check: Check, at: number, job?: string, run?: string) {
		if (this.checks.has(check.evidence)) return;
		const { evidence, tree, workVersion, passed, durationMs } = check;
		this.checks.set(evidence, { at, job, run, evidence, tree, workVersion, passed, durationMs });
		if (!job || run) return;
		// A revised request deserves a new first attempt. A repeated check on the same request does not.
		const key = `${job}/${workVersion ?? ""}`;
		if (!this.first.has(key)) this.first.set(key, passed);
		if (!passed && this.reviewed.has(job)) this.failuresAfterReview++;
	}

	summary(state: SessionState, jobId: string | undefined, now: number) {
		const checks = [...this.checks.values()];
		const timed = checks.filter((c) => c.durationMs !== undefined);
		const execution = new Map(this.elapsed);
		for (const [id, start] of this.active) {
			if (state.runs.get(id)?.result?.status === "interrupted") continue;
			execution.set(id, (execution.get(id) ?? 0) + Math.max(0, now - start));
		}
		const decisions = [...state.decisions.values()].filter(
			(d) =>
				!jobId ||
				d.work.some((id) => state.item(id).job === jobId) ||
				d.questions.some((q) => state.run(q.run).job === jobId),
		);
		const waits = decisions.flatMap((d) => {
			const end = d.resolvedAt ?? (!d.answer && !d.dismissed ? now : undefined);
			return end === undefined ? [] : [Math.max(0, end - d.created)];
		});
		return {
			checks,
			wakes: this.wakes,
			concurrency: this.concurrency,
			execution,
			unpriced: this.unpriced,
			stats: {
				firstChecks: this.first.size,
				firstPassed: [...this.first.values()].filter(Boolean).length,
				checks: checks.length,
				verificationMs: timed.length === checks.length ? timed.reduce((n, c) => n + (c.durationMs ?? 0), 0) : null,
				failuresAfterReview: this.failuresAfterReview,
				wakes: this.wakes.length,
				results: this.wakes.reduce((n, w) => n + w.results, 0),
				decisions: decisions.length,
				openDecisions: decisions.filter((d) => !d.answer && !d.dismissed).length,
				decisionMs: waits.length === decisions.length ? waits.reduce((sum, ms) => sum + ms, 0) : null,
			},
		};
	}
}
