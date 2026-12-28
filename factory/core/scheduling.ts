// Priority admission across the whole tree. Waiting parents and blocked requests consume no slots.

import { LEAD } from "./contracts.ts";
import type { SessionState } from "./state.ts";
import { blockers } from "./work.ts";

/**
 * Each live child moves through these phases on its Run record:
 * - Tracked live work and capped assignments start queued until eligibility is checked.
 * - enter: queued while every slot is taken, then running once a slot is granted.
 * - wait: running to waiting while the child blocks on its parent or its own children, then enter again.
 * - Factory.execute clears the phase when it records the result.
 */
export class ChildSlots {
	readonly limit?: number;
	private readonly state: SessionState;
	private readonly running = new Set<string>();
	private readonly queued = new Map<string, () => void>();

	private rescheduling = false;

	constructor(state: SessionState, limit?: number) {
		this.state = state;
		this.limit = limit;
		// Priority, dependencies, decisions and commits change eligibility. Admit once per burst of changes.
		state.subscribe((change) => {
			if (this.rescheduling || !this.queued.size) return;
			if (change.kind !== "work" && change.kind !== "decision" && change.kind !== "job") return;
			this.rescheduling = true;
			queueMicrotask(() => {
				this.rescheduling = false;
				this.schedule();
			});
		});
	}

	get full() {
		return this.limit !== undefined && this.running.size >= this.limit;
	}

	async enter(id: string, signal: AbortSignal) {
		signal.throwIfAborted();
		if (this.full || !this.eligible(id)) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const abort = () => {
				this.queued.delete(id);
				reject(signal.reason);
			};
			const run = this.state.run(id);
			if (run.phase !== "queued") this.state.updateRun(id, { phase: "queued", queuedAt: Date.now() });
			this.queued.set(id, resolve);
			signal.addEventListener("abort", abort, { once: true });
			try {
				await promise;
			} finally {
				signal.removeEventListener("abort", abort);
			}
		} else this.running.add(id);
		signal.throwIfAborted();
		const run = this.state.run(id);
		if (run.phase !== "running")
			this.state.updateRun(id, {
				phase: "running",
				queueMs: (run.queueMs ?? 0) + (run.queuedAt === undefined ? 0 : Math.max(0, Date.now() - run.queuedAt)),
				queuedAt: undefined,
			});
	}

	private eligible(id: string) {
		const run = this.state.run(id);
		if (!run.work) return true;
		const item = this.state.item(run.work);
		// A delegated question can require the parent to run before the work becomes unblocked.
		return (
			item.status === "open" &&
			item.after.every((key) => this.state.item(key).status === "done") &&
			(run.parent !== LEAD || !blockers(this.state, item).length)
		);
	}

	private score(id: string, now: number) {
		const run = this.state.run(id);
		const item = run.work && this.state.item(run.work);
		const boost = item && [...this.state.work.values()].some((w) => w.status === "open" && w.after.includes(item.id));
		return (
			(item ? { low: 0, normal: 2, urgent: 4 }[item.priority] : 2) +
			(boost ? 1 : 0) +
			Math.floor((now - (run.queuedAt ?? now)) / 30000)
		);
	}

	schedule() {
		const now = Date.now();
		// With no cap, every eligible assignment can resume in one pass.
		if (this.limit === undefined) {
			for (const [id, resume] of this.queued) {
				if (!this.eligible(id)) continue;
				this.queued.delete(id);
				this.running.add(id);
				resume();
			}
			return;
		}
		while (!this.full && this.queued.size) {
			let best: string | undefined;
			let score = -Infinity;
			for (const id of this.queued.keys()) {
				if (!this.eligible(id)) continue;
				const value = this.score(id, now);
				if (value > score) {
					score = value;
					best = id;
				}
			}
			if (!best) return;
			const resume = this.queued.get(best)!;
			this.queued.delete(best);
			this.running.add(best);
			resume();
		}
	}

	leave(id: string) {
		if (this.running.delete(id)) this.schedule();
	}

	// Waiting parents must never hold the last slot their children need.
	// Only cancellation may skip re-entry. A child that resumed without a slot would exceed the limit.
	async wait<T>(id: string, waiting: Promise<T>, signal: AbortSignal): Promise<T> {
		if (id === LEAD || !this.running.has(id)) return waiting;
		this.state.updateRun(id, { phase: "waiting" });
		this.leave(id);
		try {
			return await waiting;
		} finally {
			if (!signal.aborted) await this.enter(id, signal);
		}
	}
}
