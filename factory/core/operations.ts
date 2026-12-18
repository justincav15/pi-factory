// Serialize background Git actions per branch. Only the owning live session can execute a queued operation.
import { newId, type Operation } from "./contracts.ts";
import type { SessionState } from "./state.ts";
import { workVersion } from "./work.ts";

export class JobOperations {
	private readonly state: SessionState;
	private readonly tails = new Map<string, Promise<boolean>>();
	private readonly failed?: (error: unknown) => void;
	private readonly live = new Map<string, AbortController>();
	private readonly committing = new Set<string>();
	private closed = false;

	constructor(state: SessionState, failed?: (error: unknown) => void) {
		this.failed = failed;
		this.state = state;
	}
	get size() {
		return this.live.size;
	}

	assertMutable(job: string) {
		if (this.closed) throw new Error("Session stopped.");
		if (this.committing.has(job))
			throw new Error("Commit in progress. Record this as a follow-up and reopen the job afterwards.");
	}

	async commit<T>(job: string, fn: () => Promise<T>) {
		this.assertMutable(job);
		this.committing.add(job);
		try {
			return await fn();
		} finally {
			this.committing.delete(job);
		}
	}

	enqueue(job: string, action: string, execute: (signal: AbortSignal) => Promise<unknown>) {
		this.assertMutable(job);
		this.state.job(job);
		const version = workVersion(this.state, job);
		const op: Operation = { id: newId("op"), job, action, status: "queued", started: Date.now() };
		const controller = new AbortController();
		this.state.save({ kind: "operation", value: op });
		this.live.set(op.id, controller);
		const ready = this.tails.get(job) ?? Promise.resolve(true);
		const run = ready
			.then(async (previousSucceeded) => {
				let status: Operation["status"] = "completed";
				let summary: string;
				try {
					controller.signal.throwIfAborted();
					if (!previousSucceeded)
						throw new Error("Earlier operation failed. Inspect the branch before retrying queued actions.");
					if (workVersion(this.state, job) !== version)
						throw new Error("Work changed while queued. Inspect and retry.");
					this.state.save({ kind: "operation", value: { ...op, status: "running" } });
					summary = JSON.stringify(await execute(controller.signal)) ?? "Done";
				} catch (error) {
					status = controller.signal.aborted ? "cancelled" : "failed";
					summary = String(error);
				}
				this.state.save({ kind: "operation", value: { ...op, status, ended: Date.now(), summary } });
				return status === "completed";
			})
			.finally(() => {
				this.live.delete(op.id);
				if (this.tails.get(job) === run) this.tails.delete(job);
			});
		this.tails.set(job, run);
		// A persistence failure must not cause an unhandled rejection or run subsequent queued mutations.
		void run.catch((error) => {
			if (this.closed) return;
			this.closed = true;
			this.failed?.(error);
		});
		return op;
	}

	cancel(id: string) {
		const op = this.live.get(id);
		if (!op) throw new Error("Operation is no longer active.");
		if (this.committing.has(this.state.operations.get(id)!.job)) throw new Error("Cannot interrupt a commit.");
		op.abort();
	}

	async idle() {
		await Promise.all(this.tails.values());
	}
	async close() {
		this.closed = true;
		for (const op of this.live.values()) op.abort();
		await this.idle();
	}
}
