// FIFO execution slots shared by every level of one live Factory.
import { LEAD } from "./contracts.ts";
import type { SessionState } from "./state.ts";

/**
 * Each live child moves through these phases on its Run record:
 * - Factory.start records "queued" when a limit applies, otherwise "running".
 * - enter: queued while every slot is taken, then running once a slot is granted.
 * - wait: running to waiting while the child blocks on its parent or its own children, then enter again.
 * - Factory.execute clears the phase when it records the result.
 */
export class ChildSlots {
	readonly limit?: number;
	private readonly state: SessionState;
	private readonly running = new Set<string>();
	private readonly queued = new Map<string, () => void>();

	constructor(state: SessionState, limit?: number) {
		this.state = state;
		this.limit = limit;
	}

	get full() {
		return this.limit !== undefined && this.running.size >= this.limit;
	}

	async enter(id: string, signal: AbortSignal) {
		signal.throwIfAborted();
		if (this.full) {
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

	leave(id: string) {
		if (!this.running.delete(id)) return;
		const next = this.queued.entries().next().value;
		if (next) {
			const [child, resume] = next;
			this.queued.delete(child);
			this.running.add(child);
			resume();
		}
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
