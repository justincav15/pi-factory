// Local Git plumbing. Only task worktrees own a branch. Child worktrees use detached HEAD.
// Every call is asynchronous: the lead and all children share one process and must keep streaming.
import { execFile } from "node:child_process";
import { existsSync, globSync, lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../core/contracts.ts";

interface GitOptions {
	input?: string | Buffer;
	index?: string;
	network?: boolean;
	signal?: AbortSignal;
}

export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
	return (await gitBytes(cwd, args, options)).toString("utf8").replace(/\n$/, "");
}

/** Patches carry file bytes verbatim. Decoding them as text would corrupt non-UTF-8 files. */
export function gitBytes(cwd: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
	// A launcher invoked from a Git hook can otherwise inherit the user's real checkout and index.
	const env = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
	if (options.index) env.GIT_INDEX_FILE = options.index;
	if (options.network) env.GIT_TERMINAL_PROMPT = "0";
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			["-C", cwd, ...args],
			{
				env,
				encoding: "buffer",
				maxBuffer: 256 * 1024 * 1024,
				signal: options.signal,
				timeout: options.network ? 120_000 : undefined,
			},
			(error, stdout) => {
				if (error) reject(error);
				else resolve(stdout);
			},
		);
		// Git may exit before reading all input. The exit status reports the real failure.
		child.stdin?.on("error", () => {});
		child.stdin?.end(options.input ?? "");
	});
}

export async function repository(cwd: string): Promise<string | undefined> {
	try {
		return await git(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		return undefined;
	}
}

export async function head(cwd: string) {
	try {
		return await git(cwd, ["rev-parse", "--verify", "HEAD"]);
	} catch {
		throw new Error(
			"A committed Git base is required. Get explicit approval before initializing a repository or making an initial commit.",
		);
	}
}

export async function initialize(cwd: string) {
	if (!(await repository(cwd))) await git(cwd, ["init", "--quiet"]);
	try {
		return await head(cwd);
	} catch {
		const empty = await git(cwd, ["mktree"], { input: "" });
		const initial = await commitTree(cwd, empty, "Initialize empty factory base");
		await git(cwd, ["update-ref", "HEAD", initial, "0".repeat(initial.length)]);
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

export async function withIndex<T>(fn: (index: string) => Promise<T>): Promise<T> {
	const temp = await mkdtemp(join(tmpdir(), "pi-factory-index-"));
	try {
		return await fn(join(temp, "index"));
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

async function names(cwd: string, args: string[]) {
	return (await git(cwd, args)).split("\0").filter(Boolean);
}

export function diffPaths(cwd: string, base: string, target: string) {
	return names(cwd, ["diff", "--no-renames", "--name-only", "-z", base, target, "--"]);
}

async function stage(cwd: string, paths: string[], index?: string) {
	if (!paths.length) return;
	await git(cwd, ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
		input: `${paths.join("\0")}\0`,
		index,
	});
}

// The real index belongs to the workspace. Include staged, unstaged and new files in a private Git tree.
export async function workingTree(cwd: string): Promise<string> {
	const base = await head(cwd);
	const changed = await names(cwd, ["diff", "--name-only", "--no-renames", "-z", base, "--"]);
	const added = await names(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
	if (!changed.length && !added.length) return git(cwd, ["rev-parse", "HEAD^{tree}"]);
	return withIndex(async (index) => {
		await git(cwd, ["read-tree", base], { index });
		await stage(cwd, [...new Set([...changed, ...added])], index);
		return git(cwd, ["write-tree"], { index });
	});
}

export async function snapshotCommit(cwd: string) {
	const base = await head(cwd);
	const current = await workingTree(cwd);
	return (await git(cwd, ["rev-parse", "HEAD^{tree}"])) === current
		? base
		: commitTree(cwd, current, "Factory assignment base", base);
}

/** Paths in the original checkout to link into a new worktree, such as installed dependencies. */
export interface SharedPaths {
	from: string;
	patterns: string[];
}

/** `unshared` lists matching paths that could not be linked because Git would track the link. */
export async function createWorktree(source: string, path: string, base: string, shared: SharedPaths, branch?: string) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	await git(source, ["worktree", "add", "--quiet", ...(branch ? ["-b", branch] : ["--detach"]), path, base]);
	const cwd = realpathSync(path);
	return { cwd, unshared: await linkShared(cwd, shared) };
}

/** Recreate a pruned task worktree. The branch, not the directory, holds the committed work. */
export async function restoreWorktree(repositoryRoot: string, path: string, branch: string, shared: SharedPaths) {
	// Factory release removes its registration. Never prune unrelated missing worktrees on a read.
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	await git(repositoryRoot, ["worktree", "add", "--quiet", path, branch]);
	await linkShared(realpathSync(path), shared);
}

// A link Git does not ignore would enter every patch. The pattern `node_modules/` matches directories only,
// not symlinks, so such paths are skipped and returned. Use `node_modules` in .gitignore to share them.
async function linkShared(cwd: string, { from, patterns }: SharedPaths) {
	const unshared: string[] = [];
	for (const pattern of patterns) {
		for (const match of globSync(pattern, { cwd: from })) {
			const link = join(cwd, match);
			if (!existsSync(dirname(link)) || lstatSync(link, { throwIfNoEntry: false })) continue;
			symlinkSync(join(from, match), link);
			if (await ignored(cwd, match)) continue;
			unlinkSync(link);
			unshared.push(match);
		}
	}
	return unshared;
}

export async function ignored(cwd: string, path: string) {
	try {
		await git(cwd, ["check-ignore", "--quiet", "--", path]);
		return true;
	} catch {
		return false;
	}
}

export async function assertWorkspace(path: string, branch?: string) {
	if (!existsSync(path) || (await repository(path)) !== realpathSync(path))
		throw new Error(`Missing worktree ${path}. Restore it or start a new job.`);
	if (branch && (await git(path, ["branch", "--show-current"])) !== branch)
		throw new Error(`Unexpected branch in ${path}`);
}

export async function commitVerifiedTree(cwd: string, branch: string, expected: string, title: string) {
	await assertWorkspace(cwd, branch);
	if ((await workingTree(cwd)) !== expected) throw new Error("Verification is stale. Verify the current tree first.");
	const paths = await diffPaths(cwd, "HEAD", expected);
	if (paths.length) {
		await stage(cwd, paths);
		if ((await git(cwd, ["write-tree"])) !== expected)
			throw new Error("Unexpected staged changes. Inspect the task index.");
		await git(cwd, ["commit", "--quiet", "-m", title]);
	}
	if ((await git(cwd, ["rev-parse", "HEAD^{tree}"])) !== expected || (await workingTree(cwd)) !== expected)
		throw new Error("The commit or worktree changed during finish. Verify again.");
	return head(cwd);
}

/** HEAD, current branch, and whether every file that Git does not ignore matches HEAD. */
export async function worktreeStatus(path: string) {
	await assertWorkspace(path);
	const commit = await head(path);
	return {
		head: commit,
		branch: await git(path, ["branch", "--show-current"]),
		clean: (await workingTree(path)) === (await git(path, ["rev-parse", `${commit}^{tree}`])),
	};
}

/** Delete a worktree directory, including ignored files and shared links. Link targets are untouched. */
export function removeWorktree(repositoryRoot: string, path: string) {
	return git(repositoryRoot, ["worktree", "remove", "--force", path]);
}

/** Forget worktrees whose directories no longer exist. */
export function forgetMissingWorktrees(repositoryRoot: string) {
	return git(repositoryRoot, ["worktree", "prune"]);
}

export function managedWorkspace(directory: string, id: string, cwd: string) {
	if (!/^(job|run)-[a-zA-Z0-9-]+$/.test(id)) return false;
	const parent = join(realpathSync(directory), "worktrees");
	return realpathSync(parent) === parent && join(parent, id) === cwd && realpathSync(cwd) === cwd;
}

/**
 * Remove a child worktree whose work is fully represented elsewhere: an integrated patch, or no changes at all.
 * Ignored files such as build output and shared links are disposable. Anything else stays for inspection.
 */
export async function releaseWorktree(repositoryRoot: string, directory: string, run: Run) {
	if (!run.base || !existsSync(run.cwd)) return;
	try {
		if (!managedWorkspace(directory, run.id, run.cwd) || run.pending) return;
		await assertWorkspace(run.cwd);
		// An unexpected staged version could otherwise disappear even if the visible files are unchanged.
		await git(run.cwd, ["diff", "--cached", "--quiet", "HEAD", "--"]);
		if ((await head(run.cwd)) !== run.base || (await git(run.cwd, ["branch", "--show-current"]))) return;
		const expected = run.candidate
			? run.integrated && run.candidate.tree
			: await git(run.cwd, ["rev-parse", "HEAD^{tree}"]);
		if (!expected || (await workingTree(run.cwd)) !== expected) return;
		await git(repositoryRoot, ["worktree", "remove", "--force", run.cwd]);
	} catch {
		// Cleanup is best effort. Its failure must not turn a recorded acceptance into another attempt.
	}
}

/** Remove the copy of a workflow attempt that was not kept. If it finished, its saved patch holds the work. */
export async function discardWorktree(repositoryRoot: string, directory: string, run: Run) {
	if (!run.base || !run.result || run.pending || !existsSync(run.cwd)) return;
	try {
		if (managedWorkspace(directory, run.id, run.cwd)) await removeWorktree(repositoryRoot, run.cwd);
	} catch {
		// Best effort, like releaseWorktree. /prune lists whatever is left.
	}
}

/** Keep even ignored data on committed branches, except for known links back to the checkout. */
export async function cleanupProblem(cwd: string, { from, patterns }: SharedPaths, commit: string, branch: string) {
	const status = await git(cwd, [
		"status",
		"--branch",
		"--porcelain=v2",
		"-z",
		"--untracked-files=all",
		"--ignored=matching",
	]);
	const entries = status.split("\0");
	if (!entries.includes(`# branch.oid ${commit}`) || !entries.includes(`# branch.head ${branch}`))
		return "HEAD or branch moved";
	const shared = new Set(patterns.flatMap((pattern) => globSync(pattern, { cwd: from })));
	for (const entry of entries) {
		if (!entry || entry.startsWith("# ")) continue;
		if (!entry.startsWith("! ")) return "uncommitted changes";
		const name = entry.slice(2);
		const link = join(cwd, name);
		if (
			!shared.has(name) ||
			!lstatSync(link).isSymbolicLink() ||
			realpathSync(link) !== realpathSync(join(from, name))
		)
			return "ignored files retained";
	}
}
