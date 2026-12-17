// Resolve an assignment before it goes live. A rejected request must never start a child session.
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { checkScope, normalizeScope } from "../workspace/scope.ts";
import { type Assignment, LEAD, newId, type ResolvedAssignment, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import { resolveProfile } from "./permissions.ts";

export function prepareRun(factory: Factory, parent: string, assignment: Assignment): Run {
	if (!assignment.objective.trim()) throw new Error("Specify a concrete objective.");
	const { profile, workspace } = resolveProfile(factory.profiles, assignment);
	if (workspace === "edit") factory.requireCapability(parent, "edit");
	const owner = parent === LEAD ? undefined : factory.state.run(parent);
	const scope = normalizeScope(assignment.scope) ?? owner?.assignment.scope;
	if (scope) checkScope(owner?.assignment.scope, scope);

	const job = factory.jobIdFor(parent);
	if (assignment.reassigns !== undefined) {
		const previous = factory.state.child(parent, assignment.reassigns);
		if (previous.job !== job || !previous.result || previous.pending || previous.integrated) {
			throw new Error("Reassign a finished, unintegrated direct child in the same job.");
		}
	}
	const requirements = job ? [factory.state.job(job).requirements] : [];
	const inputs = [...new Set([...requirements, ...(assignment.inputs ?? [])])];
	for (const key of inputs) {
		factory.state.artifactFor(parent, key);
		factory.state.readArtifact(key);
	}

	const id = newId("run");
	const source = factory.workspaceFor(parent, workspace === "edit" ? "write" : "read");
	const includeLocalChanges = Boolean(job || owner?.base);
	const base = assignmentBase(factory, source, workspace, inputs, includeLocalChanges);
	const cwd = base ? git.createWorktree(source, join(factory.state.directory, "worktrees", id), base) : source;
	return {
		id,
		parent,
		job,
		assignment: { ...assignment, scope, inputs, workspace },
		profile,
		cwd,
		base,
		started: Date.now(),
		tokens: 0,
		cost: 0,
	};
}

function assignmentBase(
	factory: Factory,
	source: string,
	workspace: ResolvedAssignment["workspace"],
	inputs: string[],
	includeLocalChanges: boolean,
) {
	if (workspace === "read") return undefined;
	if (workspace === "snapshot") {
		const patches = inputs.map((key) => factory.state.artifact(key)).filter((artifact) => artifact.kind === "patch");
		if (patches.length > 1) throw new Error("Choose one patch per test snapshot.");
		if (patches.length) {
			const tree = patches[0].tree;
			if (!tree) throw new Error("This patch has no Git tree. Use job snapshot to capture a testable revision.");
			return git.commitTree(source, tree, "Factory review snapshot", git.head(source));
		}
	}
	// Never copy dirty files from the original repository into a new worktree.
	return includeLocalChanges ? git.snapshotCommit(source) : git.head(source);
}
