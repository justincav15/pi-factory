// Prepare against a private index, journal the intended tree, then apply the exact bytes that were checked.
import type { Candidate, Integration } from "../core/contracts.ts";
import { diffPaths, git, withIndex, workingTree } from "./git.ts";
import { checkScope } from "./scope.ts";

/** A review snapshot and an editable child's candidate must describe the same bytes. */
export function capturePatch(cwd: string, base: string, scope?: string[]) {
	const tree = workingTree(cwd);
	const paths = diffPaths(cwd, base, tree);
	checkScope(scope, paths);
	const content = git(
		cwd,
		["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, tree, "--"],
		{ raw: true },
	);
	return { tree, paths, content };
}

function patchedTree(cwd: string, index: string, base: string, patch: string) {
	git(cwd, ["read-tree", base], { index });
	git(cwd, ["apply", "--cached", "--whitespace=nowarn"], { input: patch, index });
	return git(cwd, ["write-tree"], { index });
}

export function prepareIntegration(cwd: string, candidate: Candidate, patch: string): Integration {
	const before = workingTree(cwd);
	const touched = new Set(diffPaths(cwd, candidate.base, before));
	const overlap = candidate.paths.filter((path) => touched.has(path));
	if (overlap.length)
		throw new Error(
			`Overlapping changes since delegation: ${overlap.join(", ")}. Reassign against current work or reconcile deliberately.`,
		);

	const after = withIndex((index) => {
		if (patchedTree(cwd, index, candidate.base, patch) !== candidate.tree)
			throw new Error("Candidate patch no longer matches its recorded tree.");
		return patchedTree(cwd, index, before, patch);
	});
	git(cwd, ["apply", "--check", "--whitespace=nowarn"], { input: patch });
	return { before, after };
}

/** Replaying a pending acceptance can encounter either side of the write. Any third tree needs human judgment. */
export function applyIntegration(cwd: string, patch: string, { before, after }: Integration) {
	const current = workingTree(cwd);
	if (current === after) return;
	if (current !== before)
		throw new Error("Worktree changed during integration. Inspect the pending candidate before recovery.");
	git(cwd, ["apply", "--whitespace=nowarn"], { input: patch });
	if (workingTree(cwd) !== after)
		throw new Error("Integration needs manual reconciliation. The worktree and candidate were retained.");
}
