// Prepare one dispatch against a fixed parent job, snapshot and validated set of input revisions.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { checkScope, normalizeScope } from "../workspace/scope.ts";
import { type Assignment, LEAD, newId, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import { mayCall, resolveProfile } from "./permissions.ts";
import { blockers, decisionRefs, jobWork } from "./work.ts";

export interface Target {
	work?: string;
	jobId?: string;
	notify?: Run["notify"];
}
export interface Prepared {
	run: Run;
	open?: () => Promise<Run>;
}

export function assignmentBatch(factory: Factory, parent: string, sharedInputs: string[] = [], target: Target = {}) {
	const batch = randomUUID();
	const dispatchedAt = Date.now();
	const owner = parent === LEAD ? undefined : factory.state.run(parent);
	if (owner && (target.work || target.jobId)) throw new Error("Children inherit their job and work.");
	const selected = target.jobId ?? factory.jobIdFor(parent);
	// A job with exactly one open item needs no work ID. Deferred work is never picked implicitly.
	const unfinished =
		parent === LEAD && !target.work && selected && factory.tracksWork
			? jobWork(factory.state, selected).filter((w) => w.status === "open" || w.status === "deferred")
			: [];
	if (unfinished.length > 1) throw new Error("Choose the work ID for this shared job.");
	if (unfinished[0]?.status === "deferred")
		throw new Error(`Work ${unfinished[0].id} is deferred. Resume it or create new work for this job.`);
	const work = owner?.work ?? target.work ?? unfinished[0]?.id;
	const item = work ? factory.state.item(work) : undefined;
	const job = item ? item.job : (target.jobId ?? factory.jobIdFor(parent));
	if (item && target.jobId && target.jobId !== job) throw new Error("Wrong job for work.");
	if (item && ["done", "cancelled"].includes(item.status)) throw new Error("Work is closed.");
	if (item && !factory.tracksWork && blockers(factory.state, item).length)
		throw new Error("Resolve work blockers in a live session before foreground dispatch.");
	// Tracked work may revise the job's requirements. Pin the latest revision once.
	const requirements = job ? [factory.state.current(factory.state.job(job).requirements)] : [];
	const validated = new Set<string>();
	const sources: Partial<Record<"read" | "write", Promise<string>>> = {};
	let snapshot: Promise<string> | undefined;
	let shared: Promise<git.SharedPaths> | undefined;
	const patchBases = new Map<string, Promise<string>>();

	function baseFor(source: string, mode: Assignment["workspace"], inputs: string[]) {
		if (mode === "read") return;
		if (mode === "snapshot") {
			const patches = inputs
				.map((key) => factory.state.artifact(key))
				.filter((artifact) => artifact.kind === "patch");
			if (patches.length > 1) throw new Error("Choose one patch per test snapshot.");
			if (patches.length) {
				const tree = patches[0].tree;
				if (!tree) throw new Error("This patch has no Git tree. Use job snapshot to capture a testable revision.");
				if (!patchBases.has(tree))
					patchBases.set(
						tree,
						git.head(source).then((head) => git.commitTree(source, tree, "Factory review snapshot", head)),
					);
				return patchBases.get(tree);
			}
		}
		// Dirty files in the original checkout never become an assignment base.
		snapshot ??= job || owner?.base ? git.snapshotCommit(source) : git.head(source);
		return snapshot;
	}

	return async (assignment: Assignment): Promise<Prepared> => {
		factory.requireCapability(parent, "delegate");
		if (assignment.workflow) factory.requireCapability(parent, "workflow");
		if (!assignment.objective.trim()) throw new Error("Specify a concrete objective.");
		const { profile, workspace } = resolveProfile(factory.profiles, assignment, owner?.profile);
		// A workflow lacks this capability, so nothing under it can start another one, however deep it delegates.
		if (owner && !owner.profile.capabilities.includes("workflow"))
			profile.capabilities = profile.capabilities.filter((capability) => capability !== "workflow");
		if (!mayCall(owner?.profile, assignment.profile, profile))
			throw new Error("This role belongs to another team. Ask the main lead to coordinate.");
		if (workspace === "edit") {
			factory.requireCapability(parent, "edit");
			if (factory.tracksWork && !work)
				throw new Error("Live edits require a tracked task. Create work bound to a job first.");
		}
		if (owner?.assignment.workspace === "read" && workspace !== "read")
			throw new Error("Read-only assignments can delegate only read-only work.");
		if (job && parent === LEAD) factory.assertJobOpen(job, { allowFinished: true });
		const scope = normalizeScope(assignment.scope) ?? owner?.assignment.scope;
		if (scope) checkScope(owner?.assignment.scope, scope);
		if (assignment.reassigns !== undefined && factory.state.child(parent, assignment.reassigns).job !== job)
			throw new Error("Reassign a direct child in the same job.");
		const inputs = [
			...new Set([
				...requirements,
				...(item && !owner ? [item.request, ...decisionRefs(factory.state, item.id)] : []),
				...sharedInputs,
				...(assignment.inputs ?? []),
			]),
		];
		for (const key of inputs) {
			if (validated.has(key)) continue;
			factory.state.artifactFor(parent, key);
			factory.state.readArtifact(key);
			validated.add(key);
		}
		const id = newId("run");
		const access = workspace === "edit" ? "write" : "read";
		sources[access] ??= factory.workspaceFor(parent, access, job ?? null);
		const source = await sources[access];
		if (work && factory.state.item(work) !== item)
			throw new Error("Work changed while preparing. Inspect before retrying.");
		if (job && parent === LEAD) factory.assertJobOpen(job, { allowFinished: true });
		const deferred = item && blockers(factory.state, item).length;
		// A live edit may spend minutes waiting on dependencies. Share the batch snapshot from first admission.
		const base =
			deferred || (factory.baseAtAdmission && workspace === "edit")
				? undefined
				: await baseFor(source, workspace, inputs);
		// A workflow's own workers review. Its code never does.
		const capabilities = assignment.workflow ? undefined : factory.profiles[assignment.profile].capabilities;
		const run: Run = {
			work,
			id,
			parent,
			job,
			batch,
			notify: parent === LEAD && factory.detachedLead ? target.notify : undefined,
			review:
				capabilities !== undefined &&
				(workspace === "snapshot" || (capabilities.includes("verify") && !capabilities.includes("edit"))),
			dispatchedAt,
			assignment: { ...assignment, scope, inputs, workspace },
			profile,
			cwd: workspace === "read" ? source : join(factory.state.directory, "worktrees", id),
			base,
			started: Date.now(),
			tokens: 0,
			cost: 0,
			questions: [],
		};
		if (workspace === "read") return { run };
		if (!deferred && factory.slots.limit === undefined && base) {
			shared ??= factory.shared();
			const { cwd } = await git.createWorktree(source, run.cwd, base, await shared);
			return { run: { ...run, cwd } };
		}
		return {
			run,
			open: async () => {
				const pinned = base ?? (await baseFor(source, workspace, inputs));
				if (!pinned) throw new Error("Missing assignment base.");
				shared ??= factory.shared();
				const { cwd } = await git.createWorktree(source, run.cwd, pinned, await shared);
				return factory.state.bindWorkspace(id, cwd, pinned);
			},
		};
	};
}
