// Prepare against a private index, journal the intended tree, then apply the exact bytes that were checked.
import type { Candidate, Integration } from "../core/contracts.ts";
import { diffPaths, git, withIndex, workingTree } from "./git.ts";
import { checkScope } from "./scope.ts";

/** A review snapshot and an editable child's candidate must describe the same bytes. */
export async function capturePatch(cwd: string, base: string, scope?: string[]) {
	const tree = await workingTree(cwd);
	const paths = await diffPaths(cwd, base, tree);
	checkScope(scope, paths);
	const content = await git(
		cwd,
		["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, tree, "--"],
		{ raw: true },
	);
	return { tree, paths, content };
}

async function patchedTree(cwd: string, index: string, base: string, patch: string) {
	await git(cwd, ["read-tree", base], { index });
	await git(cwd, ["apply", "--cached", "--whitespace=nowarn"], { input: patch, index });
	return git(cwd, ["write-tree"], { index });
}

export async function prepareIntegration(cwd: string, candidate: Candidate, patch: string): Promise<Integration> {
	const before = await workingTree(cwd);
	const touched = new Set(await diffPaths(cwd, candidate.base, before));
	const overlap = candidate.paths.filter((path) => touched.has(path));
	if (overlap.length)
		throw new Error(
			`Overlapping changes since delegation: ${overlap.join(", ")}. Reassign against current work or reconcile deliberately.`,
		);

	const after = await withIndex(async (index) => {
		if ((await patchedTree(cwd, index, candidate.base, patch)) !== candidate.tree)
			throw new Error("Candidate patch no longer matches its recorded tree.");
		return patchedTree(cwd, index, before, patch);
	});
	await git(cwd, ["apply", "--check", "--whitespace=nowarn"], { input: patch });
	return { before, after };
}

/** Replaying a pending acceptance can encounter either side of the write. Any third tree needs human judgment. */
export async function applyIntegration(cwd: string, patch: string, { before, after }: Integration) {
	const current = await workingTree(cwd);
	if (current === after) return;
	if (current !== before)
		throw new Error("Worktree changed during integration. Inspect the pending candidate before recovery.");
	await git(cwd, ["apply", "--whitespace=nowarn"], { input: patch });
	if ((await workingTree(cwd)) !== after)
		throw new Error("Integration needs manual reconciliation. The worktree and candidate were retained.");
}
