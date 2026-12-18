// Scope is repository-relative. Check Pi edits before writing and all changed paths before accepting a patch.
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export function normalizeScope(scope: string[] | undefined): string[] | undefined {
	if (!scope) return;
	// An empty list would forbid every write. Omitting scope is how an assignment allows any path.
	if (!scope.length) throw new Error("Omit scope to allow any path, or list at least one path.");
	return scope.map((path) => {
		if (!path || isAbsolute(path) || path.split(/[\\/]/).includes("..") || path.includes("\0"))
			throw new Error("Use repository-relative scope paths.");
		return relative("/", resolve("/", path)) || ".";
	});
}

export function outsideScope(scope: string[] | undefined, paths: string[]) {
	if (!scope) return [];
	return paths.filter(
		(path) => !scope.some((prefix) => prefix === "." || path === prefix || path.startsWith(`${prefix}/`)),
	);
}

export function checkScope(scope: string[] | undefined, paths: string[]) {
	const outside = outsideScope(scope, paths);
	if (outside.length) throw new Error(`Out of scope: ${outside.join(", ")}`);
}

/** A file write must target an in-scope file inside the worktree. */
export function checkWrite(cwd: string, absolute: string, scope?: string[]) {
	const file = checkWorktreePath(cwd, absolute);
	if (!file) throw new Error(`Write outside the assigned worktree: ${absolute}`);
	checkScope(scope, [file]);
}

/** Return the worktree-relative path. Refuse escapes, Git metadata and writes through a symlink. */
export function checkWorktreePath(cwd: string, absolute: string) {
	const file = relative(cwd, absolute);
	if (file === ".." || file.startsWith(`..${sep}`) || isAbsolute(file) || file.split(sep).includes(".git"))
		throw new Error(`Write outside the assigned worktree: ${absolute}`);
	let current = cwd;
	for (const part of file ? file.split(sep) : []) {
		current = join(current, part);
		if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`Refusing write through a symlink: ${absolute}`);
	}
	return file;
}
