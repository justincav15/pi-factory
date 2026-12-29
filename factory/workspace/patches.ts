// Prepare against a private index, journal the intended tree, then apply the exact bytes that were checked.
import type { Candidate, Integration } from "../core/contracts.ts";
import { diffPaths, git, gitBytes, withIndex, workingTree } from "./git.ts";
import { checkScope } from "./scope.ts";

/** A review snapshot and an editable child's candidate must describe the same bytes. */
export async function capturePatch(cwd: string, base: string, scope?: string[]) {
	const tree = await workingTree(cwd);
	const paths = await diffPaths(cwd, base, tree);
	checkScope(scope, paths);
	// Fixed prefixes keep the patch applicable with -p1 whatever diff.noprefix or diff.mnemonicPrefix say.
	const content = await gitBytes(cwd, [
		"diff",
		"--binary",
		"--full-index",
		"--no-ext-diff",
		"--no-textconv",
		"--no-renames",
		"--src-prefix=a/",
		"--dst-prefix=b/",
		base,
		tree,
		"--",
	]);
	return { tree, paths, content };
}

async function patchedTree(cwd: string, index: string, base: string, patch: string | Buffer) {
	await git(cwd, ["read-tree", base], { index });
	await git(cwd, ["apply", "--cached", "--whitespace=nowarn"], { input: patch, index });
	return git(cwd, ["write-tree"], { index });
}

export async function prepareIntegration(
	cwd: string,
	candidate: Candidate,
	patch: string | Buffer,
): Promise<Integration> {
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
export async function applyIntegration(cwd: string, patch: string | Buffer, { before, after }: Integration) {
	const current = await workingTree(cwd);
	if (current === after) return;
	if (current !== before)
		throw new Error("Worktree changed during integration. Inspect the pending candidate before recovery.");
	await git(cwd, ["apply", "--whitespace=nowarn"], { input: patch });
	if ((await workingTree(cwd)) !== after)
		throw new Error("Integration needs manual reconciliation. The worktree and candidate were retained.");
}

const testFile = /(^|\/)(__tests__|tests?|specs?|\.github\/workflows|ci)\/|[._-](test|spec)\.|(^|\/)test_/i;
const checkSettings =
	/(^|\/)\.?(check|verify|test|lint|pytest|conftest|vitest|jest|[jt]sconfig|biome|eslint(rc)?|ruff|mypy|pyright(config)?|golangci)([.-]|$)/i;

/** Whether a path looks like a test, a check script, or settings that decide what a check accepts. */
export function isCheckFile(path: string) {
	return testFile.test(path) || checkSettings.test(path);
}

/** Advisory only. A removed assertion or changed runner deserves inspection, even when the suite passes. */
export async function checkChanges(cwd: string, base: string, tree: string, paths: string[]) {
	const checks = new Set(paths.filter(isCheckFile));
	if (!checks.size) return;
	const stats = await gitBytes(cwd, [
		"diff",
		"--numstat",
		"-z",
		"--no-renames",
		"--no-ext-diff",
		"--no-textconv",
		base,
		tree,
		"--",
	]);
	return stats
		.toString("utf8")
		.split("\0")
		.flatMap((row) => {
			const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
			if (!match || !checks.has(match[3])) return [];
			return [{ path: match[3], added: Number(match[1]) || 0, removed: Number(match[2]) || 0 }];
		});
}
