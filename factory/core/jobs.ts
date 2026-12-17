// A job owns a local branch. Only the lead can finish it, after verifying the combined tree.
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { applyIntegration, capturePatch, prepareIntegration } from "../workspace/patches.ts";
import { checkScope } from "../workspace/scope.ts";
import { type Candidate, type Job, LEAD, newId, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import type { ArtifactDraft } from "./state.ts";

export function initialize(factory: Factory, confirmed = false) {
	factory.requireJobAction(LEAD, "init");
	if (!confirmed) throw new Error("Only use confirmed=true after the user explicitly authorizes initialization.");
	return git.initialize(factory.repositoryRoot);
}

interface NewJob {
	objective: string;
	requirements?: string;
	from?: string;
}

export function create(factory: Factory, { objective, requirements = objective, from }: NewJob): Job {
	factory.requireJobAction(LEAD, "create");
	if (!objective.trim()) throw new Error("Specify the job objective.");
	const { state, repositoryRoot } = factory;
	const base = startingCommit(factory, from);
	const id = newId("job");
	const slug = objective
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/-$/, "");
	const branch = `factory/${slug || "task"}-${id.slice(4)}`;
	const cwd = git.createWorktree(repositoryRoot, join(state.directory, "worktrees", id), base, branch);
	const original = state.publish({
		owner: LEAD,
		job: id,
		kind: "requirements",
		title: "Original requirements",
		content: requirements,
		summary: objective,
	});
	const job: Job = { id, objective, requirements: original, branch, cwd, base };
	state.saveJob(job);
	state.selectJob(id);
	return job;
}

function startingCommit(factory: Factory, from?: string): string {
	if (!from) return git.head(factory.repositoryRoot);
	const parent = factory.state.job(from);
	if (parent.commit) return parent.commit;
	git.assertWorkspace(parent.cwd, parent.branch);
	return git.snapshotCommit(parent.cwd);
}

/** Selection changes the lead's workspace only. Descendants keep their assigned job. */
export function select(factory: Factory, actor: string, id?: string) {
	factory.requireJobAction(actor, id === undefined ? "leave" : "select");
	factory.state.selectJob(id);
	return id === undefined ? "No job selected." : factory.state.job(id);
}

export function reopen(factory: Factory, id: string): Job {
	factory.requireJobAction(LEAD, "reopen");
	const job = factory.state.job(id);
	git.assertWorkspace(job.cwd, job.branch);
	if (job.commit && git.head(job.cwd) !== job.commit)
		throw new Error("Finished branch moved. Inspect before continuing.");
	const reopened = { ...job, commit: undefined, check: undefined };
	factory.state.saveJob(reopened);
	factory.state.selectJob(id);
	return reopened;
}

type Publication = Omit<ArtifactDraft, "owner" | "job" | "tree">;

export function publish(factory: Factory, actor: string, draft: Publication) {
	factory.requireJobAction(actor, "publish");
	const inherited = actor === LEAD ? [] : factory.state.run(actor).assignment.inputs;
	return factory.state.publish({
		...draft,
		owner: actor,
		job: factory.jobIdFor(actor),
		inputs: draft.inputs ?? inherited,
	});
}

interface SnapshotOptions {
	title?: string;
	previous?: string;
	inputs?: string[];
}

/** A lead can publish a reviewable combined diff at any point in implementation. */
export function snapshot(factory: Factory, actor: string, options: SnapshotOptions = {}) {
	factory.requireJobAction(actor, "snapshot");
	const cwd = factory.workspaceFor(actor, "write");
	const job = factory.state.job(factory.jobIdFor(actor));
	const run = actor === LEAD ? undefined : factory.state.run(actor);
	const base = run ? run.base : job.base;
	if (!base) throw new Error("No editable worktree.");
	const { tree, paths, content } = capturePatch(cwd, base, run?.assignment.scope);
	const ref = factory.state.publish({
		owner: actor,
		job: job.id,
		kind: "patch",
		title: options.title || job.objective,
		content,
		summary: paths.join(", "),
		tree,
		inputs: options.inputs ?? run?.assignment.inputs ?? [job.requirements],
		previous: options.previous,
	});
	return { ref, tree, files: paths.length };
}

/** Only an editable assignment with in-scope changes can offer a patch for acceptance. */
export function captureCandidate(factory: Factory, run: Run): Candidate | undefined {
	if (!run.base || run.assignment.workspace !== "edit") return;
	assertIntegrationsSettled(factory, run.id, run.job);
	git.assertWorkspace(run.cwd);
	const { tree, paths, content } = capturePatch(run.cwd, run.base, run.assignment.scope);
	if (!paths.length) return;
	const ref = factory.state.publish({
		owner: run.id,
		job: run.job,
		kind: "patch",
		title: run.assignment.objective,
		content,
		summary: paths.join(", "),
		tree,
		inputs: run.assignment.inputs,
	});
	return { base: run.base, tree, paths, patch: factory.state.artifact(ref).reference };
}

function completedCandidate(factory: Factory, actor: string, runId: string) {
	const run = factory.state.child(actor, runId);
	const { candidate, result } = run;
	if (!candidate || result?.status !== "completed" || run.job !== factory.jobIdFor(actor)) {
		throw new Error("Choose a completed direct candidate in the selected job.");
	}
	return { run, candidate, result };
}

/** Rejecting records a decision without applying the patch or deleting the worker's files. */
export function reject(factory: Factory, actor: string, runId: string, reason: string) {
	factory.requireJobAction(actor, "reject");
	const { run } = completedCandidate(factory, actor, runId);
	if (run.pending || run.integrated) throw new Error("Cannot reject a pending or accepted patch.");
	if (!reason.trim()) throw new Error("Specify why the patch was rejected.");
	if (!run.rejection) factory.state.updateRun(run.id, { rejection: reason.trim() });
	return { id: run.id, rejection: run.rejection ?? reason.trim() };
}

export function accept(factory: Factory, actor: string, runId: string) {
	factory.requireJobAction(actor, "accept");
	const { state } = factory;
	const { run, candidate, result } = completedCandidate(factory, actor, runId);
	if (run.rejection) throw new Error("Patch was rejected. Reassign the work with the required correction.");
	if (run.integrated) return run.integrated;

	const cwd = factory.workspaceFor(actor, "write");
	checkScope(run.assignment.scope, candidate.paths);
	const patchKey = result.artifacts.find((key) => state.artifact(key).reference === candidate.patch);
	if (!patchKey) throw new Error("Candidate patch metadata missing.");
	const patch = state.readArtifact(patchKey);

	// Persist intent before the only worktree mutation. A restart can then distinguish both possible outcomes.
	const pending = run.pending ?? prepareIntegration(cwd, candidate, patch);
	if (!run.pending) state.updateRun(run.id, { pending });
	applyIntegration(cwd, patch, pending);
	const accepted = state.updateRun(run.id, { pending: undefined, integrated: pending.after });
	git.releaseWorktree(factory.repositoryRoot, accepted);
	return pending.after;
}

export async function verify(factory: Factory, actor: string, command: string, signal?: AbortSignal) {
	factory.requireJobAction(actor, "verify");
	if (!command.trim()) throw new Error("Specify a verification command.");
	const { state } = factory;
	// Hold this identity across the await. A different job can be active when the check returns.
	const job = factory.jobIdFor(actor);
	const cwd = factory.workspaceFor(actor, "write");
	// Invalidate the previous pass first. A cancelled command, failed spawn or crash must
	// never let finish rely on the check that this attempt superseded.
	if (actor === LEAD) {
		const current = state.job(job);
		if (current.check) state.saveJob({ ...current, check: undefined });
	} else if (state.run(actor).check) {
		state.updateRun(actor, { check: undefined });
	}
	const before = git.workingTree(cwd);
	const { code, stdout, stderr, killed, truncated } = await factory.verifyWorkspace(cwd, command, signal);
	const after = git.workingTree(cwd);
	const passed = !killed && !signal?.aborted && code === 0 && before === after;
	const summary = JSON.stringify({ command, exitCode: code, passed, before, after, truncated });
	const evidence = state.publish({
		owner: actor,
		job,
		kind: "verification",
		title: command,
		content: `${summary}\n${stdout}\n${stderr}`,
		summary,
		tree: before,
	});
	const check = { command, tree: before, exitCode: code, passed, evidence };
	if (actor === LEAD) {
		const current = state.job(job);
		state.saveJob({ ...current, check });
		factory.host.onVerification?.({ job: current.id, command, passed });
	} else {
		state.updateRun(actor, { check });
	}
	return { ...check, tail: `${stdout}\n${stderr}`.slice(-1200) };
}

export function finish(factory: Factory, title?: string): Job {
	factory.requireJobAction(LEAD, "finish");
	const { state } = factory;
	const job = state.job();
	if (job.commit) return job;
	if (!job.check?.passed) throw new Error("A successful job verification is required before finishing.");
	assertIntegrationsSettled(factory, LEAD, job.id);
	const commit = git.commitVerifiedTree(job.cwd, job.branch, job.check.tree, title || job.objective);
	const finished = { ...job, commit };
	state.saveJob(finished);
	return finished;
}

// A pending write belongs to the direct parent's worktree. An interrupted domain's private
// worktree cannot be reconciled by the root and has never touched the job branch.
function assertIntegrationsSettled(factory: Factory, actor: string, jobId?: string) {
	for (const child of factory.state.children(actor)) {
		if (child.job === jobId && (!child.result || child.pending))
			throw new Error("Resolve running assignments and pending integrations first.");
	}
}
