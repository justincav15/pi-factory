// Local Git plumbing. Only task worktrees own a branch. Child worktrees use detached HEAD.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../core/contracts.ts";

interface GitOptions {
	input?: string;
	index?: string;
	raw?: boolean;
}

export function git(cwd: string, args: string[], options: GitOptions = {}): string {
	// A launcher invoked from a Git hook can otherwise inherit the user's real checkout and index.
	const env = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
	if (options.index) env.GIT_INDEX_FILE = options.index;
	const output = execFileSync("git", ["-C", cwd, ...args], {
		env,
		input: options.input,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
		maxBuffer: 256 * 1024 * 1024,
	});
	return options.raw ? output : output.replace(/\n$/, "");
}

export function repository(cwd: string): string | undefined {
	try {
		return git(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		return undefined;
	}
}

export function head(cwd: string) {
	try {
		return git(cwd, ["rev-parse", "--verify", "HEAD"]);
	} catch {
		throw new Error(
			"A committed Git base is required. Get explicit approval before initializing a repository or making an initial commit.",
		);
	}
}

export function initialize(cwd: string) {
	if (!repository(cwd)) git(cwd, ["init", "--quiet"]);
	try {
		return head(cwd);
	} catch {
		const empty = git(cwd, ["mktree"], { input: "" });
		const initial = commitTree(cwd, empty, "Initialize empty factory base");
		git(cwd, ["update-ref", "HEAD", initial, "0".repeat(initial.length)]);
		return initial;
	}
}

export function commitTree(cwd: string, tree: string, title: string, parent?: string) {
	return git(cwd, [
		"-c",
		"user.name=Pi Factory",
		"-c",
		"user.email=factory@localhost",
		"commit-tree",
		tree,
		...(parent ? ["-p", parent] : []),
		"-m",
		title,
	]);
}

export function withIndex<T>(fn: (index: string) => T): T {
	const temp = mkdtempSync(join(tmpdir(), "pi-factory-index-"));
	try {
		return fn(join(temp, "index"));
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

function names(cwd: string, args: string[]) {
	return git(cwd, args).split("\0").filter(Boolean);
}

export function diffPaths(cwd: string, base: string, target: string) {
	return names(cwd, ["diff", "--no-renames", "--name-only", "-z", base, target, "--"]);
}

function stage(cwd: string, paths: string[], index?: string) {
	if (!paths.length) return;
	git(cwd, ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
		input: `${paths.join("\0")}\0`,
		index,
	});
}

// The real index belongs to the workspace. Include staged, unstaged and new files in a private Git tree.
export function workingTree(cwd: string): string {
	const base = head(cwd);
	const changed = names(cwd, ["diff", "--name-only", "--no-renames", "-z", base, "--"]);
	const added = names(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
	if (!changed.length && !added.length) return git(cwd, ["rev-parse", "HEAD^{tree}"]);
	return withIndex((index) => {
		git(cwd, ["read-tree", base], { index });
		stage(cwd, [...new Set([...changed, ...added])], index);
		return git(cwd, ["write-tree"], { index });
	});
}

export function snapshotCommit(cwd: string) {
	const base = head(cwd);
	const current = workingTree(cwd);
	return git(cwd, ["rev-parse", "HEAD^{tree}"]) === current
		? base
		: commitTree(cwd, current, "Factory assignment base", base);
}

export function createWorktree(cwd: string, path: string, base: string, branch?: string) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	git(cwd, ["worktree", "add", "--quiet", ...(branch ? ["-b", branch] : ["--detach"]), path, base]);
	return realpathSync(path);
}

export function assertWorkspace(path: string, branch?: string) {
	if (!existsSync(path) || repository(path) !== realpathSync(path))
		throw new Error(`Missing worktree ${path}. Restore it or start a new job.`);
	if (branch && git(path, ["branch", "--show-current"]) !== branch) throw new Error(`Unexpected branch in ${path}`);
}

export function commitVerifiedTree(cwd: string, branch: string, expected: string, title: string) {
	assertWorkspace(cwd, branch);
	if (workingTree(cwd) !== expected) throw new Error("Verification is stale. Verify the current tree first.");
	const paths = diffPaths(cwd, "HEAD", expected);
	if (paths.length) {
		stage(cwd, paths);
		if (git(cwd, ["write-tree"]) !== expected) throw new Error("Unexpected staged changes. Inspect the task index.");
		git(cwd, ["commit", "--quiet", "-m", title]);
	}
	if (git(cwd, ["rev-parse", "HEAD^{tree}"]) !== expected || workingTree(cwd) !== expected)
		throw new Error("The commit or worktree changed during finish. Verify again.");
	return head(cwd);
}

/** Keep unexpected changes, staged files, ignored build output and moved HEADs for inspection. */
export function releaseWorktree(repositoryRoot: string, run: Run) {
	if (!run.base || !existsSync(run.cwd)) return;
	try {
		assertWorkspace(run.cwd);
		if (head(run.cwd) !== run.base || git(run.cwd, ["branch", "--show-current"])) return;
		if (git(run.cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) return;

		// Only the integrated, byte-for-byte candidate may be discarded with uncommitted changes.
		const matchesAcceptedPatch =
			run.integrated &&
			run.candidate &&
			workingTree(run.cwd) === run.candidate.tree &&
			!git(run.cwd, ["diff", "--cached", "--name-only", "-z"]);
		const flags = matchesAcceptedPatch ? ["--force"] : [];
		git(repositoryRoot, ["worktree", "remove", ...flags, run.cwd]);
	} catch {
		// Cleanup is best effort. Its failure must not turn a recorded acceptance into another attempt.
	}
}
