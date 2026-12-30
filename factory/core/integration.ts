// When another PR lands first, verify the prospective merge tree without moving either branch.
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { type Job, LEAD, newId } from "./contracts.ts";
import type { Factory } from "./factory.ts";

export async function verifyIntegration(factory: Factory, job: Job, base: string, signal?: AbortSignal) {
	const { commit, check, repositoryRoot: root } = job;
	if (!commit || !check?.passed || !root) throw new Error("Missing verified commit.");
	const tree = await git.git(root, ["merge-tree", "--write-tree", base, commit]).catch(() => {
		throw new Error(
			"Cannot combine the latest base with this revision. Check for conflicts and Git merge-tree support.",
		);
	});
	if (tree === check.tree) return;
	signal?.throwIfAborted();
	const shared = await factory.shared();
	const snapshot = await git.commitTree(root, tree, "Verify proposed integration", base);
	const path = join(factory.state.directory, "worktrees", newId("run"));
	const { cwd } = await git.createWorktree(root, path, snapshot, shared);
	try {
		signal?.throwIfAborted();
		if ((await git.workingTree(cwd)) !== tree) throw new Error("Integration tree changed before verification.");
		const result = await factory.host.verify(cwd, check.command, signal);
		const passed = !signal?.aborted && !result.killed && result.code === 0 && (await git.workingTree(cwd)) === tree;
		const summary = JSON.stringify({
			base,
			commit,
			tree,
			cwd,
			passed,
			exitCode: result.code,
			command: check.command,
		});
		const evidence = factory.state.publish({
			owner: LEAD,
			job: job.id,
			kind: "integration",
			title: "Verification against updated base",
			summary,
			content: `${summary}\n${result.stdout}\n${result.stderr}`,
			tree,
			inputs: [check.evidence],
		});
		if (!passed) throw new Error(`Integration with the latest base failed verification. Inspect ${evidence}.`);
	} finally {
		// Keep evidence of unexpected files or mutations. Never force-remove a changed checkout.
		const issue = await git.cleanupProblem(cwd, shared, snapshot, "(detached)").catch(() => "unknown");
		if (!issue) await git.git(root, ["worktree", "remove", cwd]).catch(() => undefined);
	}
}
