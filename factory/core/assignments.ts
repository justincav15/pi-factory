// Prepare one dispatch against a fixed parent job, snapshot and validated set of input revisions.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { checkScope, normalizeScope } from "../workspace/scope.ts";
import { type Assignment, LEAD, newId, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import { resolveProfile } from "./permissions.ts";

export function assignmentBatch(factory: Factory, parent: string, sharedInputs: string[] = []) {
	const batch = randomUUID();
	const dispatchedAt = Date.now();
	const job = factory.jobIdFor(parent);
	const owner = parent === LEAD ? undefined : factory.state.run(parent);
	const requirements = job ? [factory.state.job(job).requirements] : [];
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

	return async (assignment: Assignment): Promise<Run> => {
		factory.requireCapability(parent, "delegate");
		if (!assignment.objective.trim()) throw new Error("Specify a concrete objective.");
		const { profile, workspace } = resolveProfile(factory.profiles, assignment);
		if (workspace === "edit") factory.requireCapability(parent, "edit");
		const scope = normalizeScope(assignment.scope) ?? owner?.assignment.scope;
		if (scope) checkScope(owner?.assignment.scope, scope);
		if (assignment.reassigns !== undefined && factory.state.child(parent, assignment.reassigns).job !== job)
			throw new Error("Reassign a direct child in the same job.");
		const inputs = [...new Set([...requirements, ...sharedInputs, ...(assignment.inputs ?? [])])];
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
		const base = await baseFor(source, workspace, inputs);
		let cwd = source;
		if (base) {
			shared ??= factory.shared();
			// The job reported unlinked shared paths when it was created. Children use the same patterns.
			({ cwd } = await git.createWorktree(
				source,
				join(factory.state.directory, "worktrees", id),
				base,
				await shared,
			));
		}
		return {
			id,
			parent,
			job,
			batch,
			dispatchedAt,
			assignment: { ...assignment, scope, inputs, workspace },
			profile,
			cwd,
			base,
			started: Date.now(),
			tokens: 0,
			cost: 0,
			questions: [],
		};
	};
}
