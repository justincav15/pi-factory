// Resolve a single approved GitHub origin and transfer only the pinned base or verified task ref.
import { validRepository } from "../core/config.ts";
import { git } from "./git.ts";

export function githubRepository(url: string) {
	const name = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)\/?$/i
		.exec(url)?.[1]
		.replace(/\.git$/i, "");
	return name && validRepository(name) ? name : undefined;
}

async function origin(root: string) {
	const fetch = await git(root, ["remote", "get-url", "--all", "origin"]);
	const push = await git(root, ["remote", "get-url", "--push", "--all", "origin"]);
	const repository = githubRepository(fetch);
	if (!repository || repository.toLowerCase() !== githubRepository(push)?.toLowerCase())
		throw new Error("Use one matching GitHub fetch and push origin.");
	return { repository, fetch, push };
}

export async function projectOrigin(root: string) {
	const remote = await origin(root).catch(() => undefined);
	if (!remote) return;
	const ref = await git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "");
	return { repository: remote.repository, base: ref.replace(/^refs\/remotes\/origin\//, "") };
}

export async function transfer(root: string, repository: string, signal?: AbortSignal) {
	const remote = await origin(root);
	if (remote.repository.toLowerCase() !== repository.toLowerCase())
		throw new Error("GitHub origin differs from the authorized repository.");
	// Explicit destinations avoid configured push refspecs, mirrors and extra tags.
	const run = async (args: string[]) => {
		signal?.throwIfAborted();
		try {
			await git(root, args, { network: true, signal });
		} catch {
			throw new Error("Git transfer failed. Check origin access, branch history and network availability.");
		}
	};
	return {
		fetch: (base: string) =>
			run([
				"fetch",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-write-fetch-head",
				remote.fetch,
				`refs/heads/${base}`,
			]),
		push: (branch: string, commit: string) =>
			run(["push", "--no-follow-tags", "--recurse-submodules=no", remote.push, `${commit}:refs/heads/${branch}`]),
	};
}
