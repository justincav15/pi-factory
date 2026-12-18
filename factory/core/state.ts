// Own the current records and their indexes. Durable updates and Pi branch replay share a reducer.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Artifact,
	type ArtifactRef,
	agentResult,
	applyRunUpdate,
	artifactRef,
	type Change,
	type Decision,
	type Job,
	LEAD,
	newId,
	type Operation,
	type Run,
	type RunPatch,
	type WorkItem,
} from "./contracts.ts";

/** Recorded history in order: a state change, or the usage of one child inference. The host stores both. */
export type JournalEntry =
	{ kind: "change"; change: Change } | { kind: "usage"; run: string; tokens: number; cost: number };

export interface ArtifactDraft {
	owner: string;
	job?: string;
	kind: string;
	title: string;
	content: string | Buffer;
	summary: string;
	inputs?: ArtifactRef[];
	previous?: ArtifactRef;
	tree?: string;
}

// Run updates cannot reassign the parent, job or workspace. Usage arrives separately from Pi.
type RunChanges = Omit<RunPatch, "cwd" | "base" | "tokens" | "cost">;

export class SessionState {
	readonly directory: string;
	private readonly jobsById = new Map<string, Job>();
	private readonly runsById = new Map<string, Run>();
	private readonly artifactsByRef = new Map<ArtifactRef, Artifact>();
	private readonly latestById = new Map<string, Artifact>();
	private readonly workById = new Map<string, WorkItem>();
	private readonly decisionsById = new Map<string, Decision>();
	private readonly operationsById = new Map<string, Operation>();
	private selectedJobId?: string;

	// Views can iterate these indexes. Writers must keep history and the other indexes in sync.
	readonly jobs: ReadonlyMap<string, Job> = this.jobsById;
	readonly runs: ReadonlyMap<string, Run> = this.runsById;
	readonly artifacts: ReadonlyMap<ArtifactRef, Artifact> = this.artifactsByRef;
	readonly latest: ReadonlyMap<string, Artifact> = this.latestById;
	readonly work: ReadonlyMap<string, WorkItem> = this.workById;
	readonly decisions: ReadonlyMap<string, Decision> = this.decisionsById;
	readonly operations: ReadonlyMap<string, Operation> = this.operationsById;

	private readonly append: (change: Change) => void;
	private readonly listeners = new Set<(change: Change) => void>();
	private readonly childIds = new Map<string, string[]>();
	private readonly ownedRefs = new Map<string, ArtifactRef[]>();
	/** Usage totals as last journaled. Live totals run ahead between records. */
	private readonly recordedUsage = new Map<string, { tokens: number; cost: number }>();

	constructor(directory: string, entries: JournalEntry[], append: (change: Change) => void) {
		this.directory = directory;
		this.append = append;
		this.restore(entries);
	}

	private restore(entries: JournalEntry[]) {
		// Usage is persisted per inference. A crash may precede the final run record.
		const usage = new Map<string, { tokens: number; cost: number }>();
		for (const entry of entries) {
			if (entry.kind === "change") {
				this.reduce(structuredClone(entry.change));
				continue;
			}
			const total = usage.get(entry.run) ?? { tokens: 0, cost: 0 };
			total.tokens += entry.tokens;
			total.cost += entry.cost;
			usage.set(entry.run, total);
		}
		// A commit entry can reach disk before the follow-up work records.
		for (const item of this.workById.values()) {
			const job = item.job ? this.jobsById.get(item.job) : undefined;
			if (item.status === "open" && job?.commit && job.check?.passed)
				this.workById.set(item.id, { ...item, status: "done", evidence: job.check.evidence });
		}
		for (const op of this.operationsById.values()) {
			if (op.status === "queued" || op.status === "running")
				this.operationsById.set(op.id, {
					...op,
					status: "interrupted",
					summary: "Inspect the job and pending writes before retrying.",
				});
		}
		for (const run of this.runs.values()) {
			if (run.result) continue;
			this.interruptRun(
				run.id,
				"Previous session ended before completion. Inspect trace and worktree, then explicitly reassign if needed.",
				usage.get(run.id),
			);
		}
	}

	/** Replay and failed appends both leave an unfinished entry in Pi. Show it without writing more history. */
	interruptRun(id: string, reason: string, usage?: Pick<Run, "tokens" | "cost">) {
		this.runsById.set(id, {
			...this.run(id),
			...usage,
			result: agentResult("interrupted", reason),
			ended: Date.now(),
		});
	}

	private reduce(change: Change) {
		switch (change.kind) {
			case "work":
				this.workById.set(change.value.id, change.value);
				break;
			case "operation":
				this.operationsById.set(change.value.id, change.value);
				break;
			case "decision":
				this.decisionsById.set(change.value.id, change.value);
				break;
			case "select":
				this.selectedJobId = change.value;
				break;
			case "job":
				this.jobsById.set(change.value.id, change.value);
				break;
			case "run": {
				const run = change.value;
				if (!this.runs.has(run.id)) {
					const ids = this.childIds.get(run.parent) ?? [];
					ids.push(run.id);
					this.childIds.set(run.parent, ids);
				}
				this.runsById.set(run.id, run);
				this.recordedUsage.set(run.id, { tokens: run.tokens, cost: run.cost });
				break;
			}
			case "runUpdate": {
				const prior = this.runsById.get(change.id);
				if (!prior) break;
				const run = applyRunUpdate(prior, change);
				this.runsById.set(run.id, run);
				if (change.set.tokens !== undefined || change.set.cost !== undefined)
					this.recordedUsage.set(run.id, { tokens: run.tokens, cost: run.cost });
				break;
			}
			case "artifact": {
				const artifact = change.value;
				const key = artifactRef(artifact);
				const refs = this.ownedRefs.get(artifact.owner) ?? [];
				refs.push(key);
				this.ownedRefs.set(artifact.owner, refs);
				this.artifactsByRef.set(key, artifact);
				this.latestById.set(artifact.id, artifact);
				break;
			}
		}
	}

	private record(change: Change) {
		// Keep Pi history separate from the live objects returned to tool handlers.
		this.append(structuredClone(change));
		this.reduce(change);
		// The change is durable and applied. An observer must not make the writer believe it failed.
		let failure: { error: unknown } | undefined;
		for (const listener of this.listeners) {
			try {
				listener(change);
			} catch (error) {
				if (this.onObserverError) this.onObserverError(error);
				else failure ??= { error };
			}
		}
		if (failure) throw failure.error;
	}

	/** Report observer failures. Without a handler, the first one reaches the writer after every observer ran. */
	onObserverError?: (error: unknown) => void;

	/** Observe recorded changes after they are persisted and applied. Replay notifies nobody. */
	subscribe(listener: (change: Change) => void) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	saveWork(item: WorkItem) {
		this.record({ kind: "work", value: item });
	}

	saveDecision(decision: Decision) {
		this.record({ kind: "decision", value: decision });
	}

	saveOperation(operation: Operation) {
		this.record({ kind: "operation", value: operation });
	}

	bindWorkspace(id: string, cwd: string, base: string) {
		const run = this.run(id);
		if (run.base && run.base !== base) throw new Error("Assignment base changed.");
		if (run.cwd !== cwd || !run.base) this.patchRun(id, { cwd, base });
		return this.run(id);
	}

	startRun(run: Run) {
		this.record({ kind: "run", value: run });
	}

	/** Always merge into the latest record so independent updates cannot overwrite each other. */
	updateRun(id: string, changes: RunChanges): Run {
		this.patchRun(id, changes);
		return this.run(id);
	}

	/** Journal only what changed. Unjournaled usage rides along with the next update. */
	private patchRun(id: string, changes: RunPatch) {
		const prior = this.run(id);
		const set: Record<string, unknown> = {};
		const unset: string[] = [];
		for (const [key, value] of Object.entries(changes)) {
			if (value !== undefined) set[key] = value;
			else if (key in prior) unset.push(key);
		}
		const recorded = this.recordedUsage.get(id);
		if (recorded?.tokens !== prior.tokens || recorded?.cost !== prior.cost) {
			set.tokens = prior.tokens;
			set.cost = prior.cost;
		}
		this.record({
			kind: "runUpdate",
			id,
			set: set as RunPatch,
			...(unset.length && { unset: unset as (keyof RunPatch)[] }),
		});
	}

	// Pi persists each inference separately. The next run record will include the new totals.
	addUsage(id: string, tokens: number, cost: number) {
		const run = this.run(id);
		this.runsById.set(id, { ...run, tokens: run.tokens + tokens, cost: run.cost + cost });
	}

	saveJob(job: Job) {
		this.record({ kind: "job", value: job });
	}

	get activeJobId() {
		return this.selectedJobId;
	}

	selectJob(id?: string) {
		if (id !== undefined) this.job(id);
		this.record({ kind: "select", value: id });
	}

	job(id = this.activeJobId): Job {
		const job = id && this.jobs.get(id);
		if (!job) throw new Error(id ? `Unknown job ${id}` : "Create or select a job first.");
		return job;
	}

	item(id: string): WorkItem {
		const item = this.work.get(id);
		if (!item) throw new Error(`Unknown work item ${id}`);
		return item;
	}

	decision(id: string): Decision {
		const decision = this.decisions.get(id);
		if (!decision) throw new Error(`Unknown decision ${id}`);
		return decision;
	}

	operation(id: string): Operation {
		const operation = this.operations.get(id);
		if (!operation) throw new Error(`Unknown operation ${id}`);
		return operation;
	}

	run(id: string): Run {
		const run = this.runs.get(id);
		if (!run) throw new Error(`Unknown assignment ${id}`);
		return run;
	}

	children(parent: string): Run[] {
		return (this.childIds.get(parent) ?? []).map((id) => this.run(id));
	}

	/** A parent can steer and inspect its whole subtree, but can only integrate direct children. */
	child(parent: string, id: string, relation: "direct" | "descendant" = "direct"): Run {
		const run = this.run(id);
		let ancestor = run.parent;
		while (relation === "descendant" && ancestor !== parent && ancestor !== LEAD)
			ancestor = this.run(ancestor).parent;
		if (ancestor !== parent) throw new Error("Assignment belongs to a different parent.");
		return run;
	}

	artifactsOwnedBy(actor: string): ArtifactRef[] {
		return this.ownedRefs.get(actor)?.slice() ?? [];
	}

	/** The v1 journal stores a candidate's file path. Tools need its immutable public reference. */
	patchRef(run: Run) {
		const path = run.candidate?.patch;
		if (path) return run.result?.artifacts.find((key) => this.artifacts.get(key)?.reference === path);
	}

	artifact(key: ArtifactRef): Artifact {
		const artifact = this.artifacts.get(key);
		if (!artifact) throw new Error(`Unknown reference ${key}. Use an exact artifact reference such as a-123@1.`);
		return artifact;
	}

	/** Apply the same visibility rule to inspection, publication and delegation. */
	artifactFor(actor: string, key: ArtifactRef): Artifact {
		const artifact = this.artifact(key);
		if (
			actor === LEAD ||
			artifact.owner === actor ||
			this.run(actor).assignment.inputs.includes(key) ||
			this.run(actor).grants?.some((grant) => grant.inputs.includes(key))
		)
			return artifact;
		if (artifact.owner === LEAD) throw new Error(`Artifact ${key} was not assigned to this agent.`);
		this.child(actor, artifact.owner, "descendant");
		return artifact;
	}

	readArtifact(key: ArtifactRef): string {
		return this.readArtifactBytes(key).toString("utf8");
	}

	/** Patches must be applied from the stored bytes, not from their text rendering. */
	readArtifactBytes(key: ArtifactRef): Buffer {
		const artifact = this.artifact(key);
		const content = readFileSync(artifact.reference);
		if (createHash("sha256").update(content).digest("hex") !== artifact.digest)
			throw new Error(`Artifact integrity check failed for ${key}`);
		return content;
	}

	/** The latest revision of the artifact a reference names. */
	current(key: ArtifactRef): ArtifactRef {
		return artifactRef(this.latest.get(this.artifact(key).id)!);
	}

	staleInputs(inputs: ArtifactRef[]): ArtifactRef[] {
		const stale: ArtifactRef[] = [];
		const seen = new Set<ArtifactRef>();
		const remaining = [...inputs];
		for (const key of remaining) {
			if (seen.has(key)) continue;
			seen.add(key);
			const artifact = this.artifact(key);
			if (this.latest.get(artifact.id) !== artifact) stale.push(key);
			remaining.push(...artifact.inputs);
		}
		return stale;
	}

	publish(draft: ArtifactDraft): ArtifactRef {
		const { owner, job, kind, title, content, summary, inputs = [], previous, tree } = draft;
		for (const key of inputs) this.artifactFor(owner, key);
		const prior = previous ? this.artifact(previous) : undefined;
		if (
			prior &&
			(prior.owner !== owner || prior.job !== job || prior.kind !== kind || this.latest.get(prior.id) !== prior)
		) {
			throw new Error("Revise your own latest artifact in the same job.");
		}

		const id = prior?.id ?? newId("a");
		const revision = (prior?.revision ?? 0) + 1;
		const folder = join(this.directory, "artifacts");
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		// Separate Pi branches can both publish a second revision of the same logical artifact.
		const reference = join(folder, `${id}@${revision}-${randomUUID()}`);
		writeFileSync(reference, content, { flag: "wx", mode: 0o600 });
		const artifact: Artifact = {
			id,
			revision,
			kind,
			title,
			summary: summary.length > 600 ? `${summary.slice(0, 600)}…` : summary,
			reference,
			digest: createHash("sha256").update(content).digest("hex"),
			inputs,
			owner,
			job,
			tree,
		};
		this.record({ kind: "artifact", value: artifact });
		return artifactRef(artifact);
	}
}
