// Serialize background Git actions per branch. Only the owning live session can execute a queued operation.
import { newId, type Operation } from "./contracts.ts";
import type { SessionState } from "./state.ts";

export class JobOperations {
	private readonly state: SessionState;
	private readonly tails = new Map<string, Promise<boolean>>();
	private readonly failed?: (error: unknown) => void;
	private readonly live = new Map<string, AbortController>();
	private readonly committing = new Set<string>();
	private readonly current = new Map<string, string>();
	private readonly ended = new Map<string, Promise<Operation>>();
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

	/** The operation executing on a job branch. At most one runs per branch. */
	running(job: string) {
		return this.current.get(job);
	}

	/**
	 * Each action checks its own preconditions when it starts. Verification compares requests and decisions after
	 * the command and finish requires a current check, so an unrelated amendment never fails a queued accept.
	 * A predecessor that ran and failed stops queued successors. One cancelled before it started does not.
	 */
	enqueue(
		job: string,
		action: string,
		execute: (signal: AbortSignal) => Promise<unknown>,
		{ params, awaited }: Pick<Operation, "params" | "awaited"> = {},
	) {
		this.assertMutable(job);
		this.state.job(job);
		const op: Operation = {
			id: newId("op"),
			job,
			action,
			...(params && { params }),
			...(awaited && { awaited }),
			status: "queued",
			started: Date.now(),
		};
		const controller = new AbortController();
		this.state.saveOperation(op);
		this.live.set(op.id, controller);
		const ready = this.tails.get(job) ?? Promise.resolve(true);
		const run = ready
			.then(async (previousSucceeded) => {
				let status: Operation["status"] = "completed";
				let summary: string;
				let started = false;
				try {
					controller.signal.throwIfAborted();
					if (!previousSucceeded)
						throw new Error("Earlier operation failed. Inspect the branch before retrying queued actions.");
					started = true;
					this.current.set(job, op.id);
					this.state.saveOperation({ ...op, status: "running" });
					summary = JSON.stringify(await execute(controller.signal)) ?? "Done";
				} catch (error) {
					status = controller.signal.aborted ? "cancelled" : "failed";
					summary = String(error);
				} finally {
					if (this.current.get(job) === op.id) this.current.delete(job);
				}
				this.state.saveOperation({ ...op, status, ended: Date.now(), summary });
				// Skipped actions pass the previous outcome on.
				return started ? status === "completed" : previousSucceeded;
			})
			.finally(() => {
				this.live.delete(op.id);
				this.ended.delete(op.id);
				if (this.tails.get(job) === run) this.tails.delete(job);
			});
		this.tails.set(job, run);
		this.ended.set(
			op.id,
			run.then(
				() => this.state.operation(op.id),
				() => this.state.operation(op.id),
			),
		);
		// A persistence failure must not cause an unhandled rejection or run subsequent queued mutations.
		void run.catch((error) => {
			if (this.closed) return;
			this.closed = true;
			this.failed?.(error);
		});
		return op;
	}

	/** Whether actions are queued or running on this branch. */
	busy(job: string) {
		return this.tails.has(job);
	}

	/** The recorded outcome once the operation ends. */
	async settled(id: string) {
		return (await this.ended.get(id)) ?? this.state.operation(id);
	}

	cancel(id: string) {
		const op = this.live.get(id);
		if (!op) throw new Error("Operation is no longer active.");
		if (this.committing.has(this.state.operation(id).job)) throw new Error("Cannot interrupt a commit.");
		op.abort();
	}

	/** A journal failure was already reported through failed. Waiting must not throw it again. */
	async idle() {
		await Promise.allSettled(this.tails.values());
	}
	async close() {
		this.closed = true;
		for (const op of this.live.values()) op.abort();
		await this.idle();
	}
}
