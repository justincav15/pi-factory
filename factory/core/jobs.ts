// A job owns a local branch. Only the lead can finish it, after verifying the combined tree.
import { join } from "node:path";
import * as git from "../workspace/git.ts";
import { applyIntegration, capturePatch, prepareIntegration } from "../workspace/patches.ts";
import { checkScope } from "../workspace/scope.ts";
import { type Candidate, currentInputs, type Job, LEAD, newId, type Run } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import type { ArtifactDraft } from "./state.ts";

/** The Pi adapter confirms with the user before calling this. */
export async function initialize(factory: Factory) {
	factory.requireJobAction(LEAD, "init");
	return git.initialize(await factory.repositoryRoot());
}

interface NewJob {
	objective: string;
	requirements?: string;
	from?: string;
}

/** The job, plus a warning for the operator when configured shared paths could not be linked. */
export async function create(
	factory: Factory,
	{ objective, requirements = objective, from }: NewJob,
): Promise<Job & { warning?: string }> {
	factory.requireJobAction(LEAD, "create");
	if (!objective.trim()) throw new Error("Specify the job objective.");
	const { state } = factory;
	const repositoryRoot = await factory.repositoryRoot();
	const base = await startingCommit(factory, from);
	const id = newId("job");
	const slug = objective
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/-$/, "");
	const branch = `factory/${slug || "task"}-${id.slice(4)}`;
	const { cwd, unshared } = await git.createWorktree(
		repositoryRoot,
		join(state.directory, "worktrees", id),
		base,
		await factory.shared(),
		branch,
	);
	const original = state.publish({
		owner: LEAD,
		job: id,
		kind: "requirements",
		title: "Original requirements",
		content: requirements,
		summary: objective,
	});
	const job: Job = { id, objective, requirements: original, repositoryRoot, branch, cwd, base };
	state.saveJob(job);
	state.selectJob(id);
	return unshared.length ? { ...job, warning: unsharedWarning(unshared) } : job;
}

function unsharedWarning(paths: string[]) {
	const [first] = paths;
	return `Not linked from the checkout: ${paths.join(", ")}. Git would track these links, so they stay out of every worktree and checks there may lack them. Ignore each path as a file too, for example ${first} rather than ${first}/ in .gitignore or .git/info/exclude.`;
}

async function startingCommit(factory: Factory, from?: string): Promise<string> {
	if (!from) return git.head(await factory.repositoryRoot());
	const parent = factory.state.job(from);
	if (parent.commit) return parent.commit;
	await git.assertWorkspace(parent.cwd, parent.branch);
	return git.snapshotCommit(parent.cwd);
}

/** Selection changes the lead's workspace only. Descendants keep their assigned job. */
export function select(factory: Factory, actor: string, id?: string) {
	factory.requireJobAction(actor, "select");
	factory.state.selectJob(id);
	return id === undefined ? "No job selected." : factory.state.job(id);
}

export async function reopen(factory: Factory, id: string): Promise<Job> {
	factory.requireJobAction(LEAD, "reopen");
	const job = factory.state.job(id);
	// An open job only needs selecting. Its verification still describes its tree.
	if (!job.commit) {
		factory.state.selectJob(id);
		return job;
	}
	// A pruned worktree is restored from its branch here.
	await factory.workspaceFor(LEAD, "read", id);
	if ((await git.head(job.cwd)) !== job.commit) throw new Error("Finished branch moved. Inspect before continuing.");
	const reopened = { ...job, commit: undefined, check: undefined };
	factory.state.saveJob(reopened);
	factory.state.selectJob(id);
	return reopened;
}

type Publication = Omit<ArtifactDraft, "owner" | "job" | "tree">;

export function publish(factory: Factory, actor: string, draft: Publication) {
	factory.requireJobAction(actor, "publish");
	const inherited = actor === LEAD ? [] : currentInputs(factory.state.run(actor));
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
export async function snapshot(factory: Factory, actor: string, options: SnapshotOptions = {}) {
	factory.requireJobAction(actor, "snapshot");
	// Pin the selected job before Git yields. The lead can select another branch while we wait.
	const job = factory.state.job(factory.jobIdFor(actor));
	const cwd = await factory.workspaceFor(actor, "write");
	const run = actor === LEAD ? undefined : factory.state.run(actor);
	const base = run ? run.base : job.base;
	if (!base) throw new Error("No editable worktree.");
	const { tree, paths, content } = await capturePatch(cwd, base, run?.assignment.scope);
	const ref = factory.state.publish({
		owner: actor,
		job: job.id,
		kind: "patch",
		title: options.title || job.objective,
		content,
		summary: paths.join(", "),
		tree,
		inputs: options.inputs ?? (run ? currentInputs(run) : [job.requirements]),
		previous: options.previous,
	});
	return { ref, tree, files: paths.length };
}

/** Only an editable assignment with in-scope changes can offer a patch for acceptance. */
export async function captureCandidate(factory: Factory, run: Run): Promise<Candidate | undefined> {
	if (!run.base || run.assignment.workspace !== "edit") return;
	assertIntegrationsSettled(factory, run.id, run.job);
	await git.assertWorkspace(run.cwd);
	const { tree, paths, content } = await capturePatch(run.cwd, run.base, run.assignment.scope);
	if (!paths.length) return;
	const ref = factory.state.publish({
		owner: run.id,
		job: run.job,
		kind: "patch",
		title: run.assignment.objective,
		content,
		summary: paths.join(", "),
		tree,
		inputs: currentInputs(factory.state.run(run.id)),
	});
	return { base: run.base, tree, paths, patch: factory.state.artifact(ref).reference };
}

function completedCandidate(factory: Factory, actor: string, runId: string) {
	const run = factory.state.child(actor, runId);
	const { candidate, result } = run;
	if (!candidate || result?.status !== "completed" || run.job !== factory.jobIdFor(actor)) {
		throw new Error("Choose a completed direct candidate in the selected job.");
	}
	return { run, candidate };
}

/** Rejecting records a decision without applying the patch or deleting the worker's files. */
export async function reject(factory: Factory, actor: string, runId: string, reason: string) {
	factory.requireJobAction(actor, "reject");
	const { run } = completedCandidate(factory, actor, runId);
	if (run.integrated) throw new Error("Cannot reject an accepted patch.");
	if (!reason.trim()) throw new Error("Specify why the patch was rejected.");
	if (run.pending) {
		// The only way out of a pending write whose parent tree diverged. Files stay as they are for inspection.
		const cwd = await factory.workspaceFor(actor, "write");
		if ((await git.workingTree(cwd)) === run.pending.after)
			throw new Error("The patch is already applied. Repeat accept to record it.");
		factory.state.updateRun(run.id, { pending: undefined, rejection: reason.trim() });
		return {
			id: run.id,
			rejection: reason.trim(),
			abandoned: "Pending write abandoned. The worktree was left as is.",
		};
	}
	if (!run.rejection) factory.state.updateRun(run.id, { rejection: reason.trim() });
	return { id: run.id, rejection: run.rejection ?? reason.trim() };
}

export async function accept(factory: Factory, actor: string, runId: string) {
	factory.requireJobAction(actor, "accept");
	const { state } = factory;
	const { run, candidate } = completedCandidate(factory, actor, runId);
	if (run.rejection) throw new Error("Patch was rejected. Reassign the work with the required correction.");
	if (run.integrated) return run.integrated;

	const cwd = await factory.workspaceFor(actor, "write");
	checkScope(run.assignment.scope, candidate.paths);
	const patchKey = state.patchRef(run);
	if (!patchKey) throw new Error("Candidate patch metadata missing.");
	const patch = state.readArtifactBytes(patchKey);

	// Persist intent before the only worktree mutation. A restart can then distinguish both possible outcomes.
	const pending = run.pending ?? (await prepareIntegration(cwd, candidate, patch));
	if (!run.pending) state.updateRun(run.id, { pending });
	await applyIntegration(cwd, patch, pending);
	const accepted = state.updateRun(run.id, { pending: undefined, integrated: pending.after });
	await git.releaseWorktree(await factory.repositoryRoot(), accepted);
	return pending.after;
}

/** Ordered, recoverable acceptance. A partial batch never runs the requested combined check. */
export async function acceptAll(factory: Factory, actor: string, ids: string[], signal?: AbortSignal) {
	if (!ids.length) throw new Error("Specify assignment ids.");
	const job = factory.jobIdFor(actor);
	const accepted: { id: string; tree?: string; error?: string }[] = [];
	for (const id of ids) {
		signal?.throwIfAborted();
		try {
			if (factory.jobIdFor(actor) !== job) throw new Error("Job changed during batch acceptance.");
			accepted.push({ id, tree: await accept(factory, actor, id) });
		} catch (error) {
			accepted.push({ id, error: String(error) });
			break;
		}
	}
	return accepted;
}

export async function acceptAndVerify(
	factory: Factory,
	actor: string,
	ids: string[],
	command: string,
	signal?: AbortSignal,
) {
	factory.requireJobAction(actor, "verify");
	if (!command.trim()) throw new Error("Specify a verification command.");
	const job = factory.jobIdFor(actor);
	const patches = await acceptAll(factory, actor, ids, signal);
	const pending = ids.slice(patches.length);
	if (patches.some((patch) => patch.error)) return { patches, pending };
	if (factory.jobIdFor(actor) !== job) return { patches, error: "Job changed before verification." };
	signal?.throwIfAborted();
	try {
		return { patches, verification: await verify(factory, actor, command, signal) };
	} catch (error) {
		signal?.throwIfAborted();
		return { patches, error: String(error) };
	}
}

export async function verify(factory: Factory, actor: string, command?: string, signal?: AbortSignal) {
	if (command !== undefined && !command.trim()) throw new Error("Specify a verification command.");
	return factory.withVerification(actor, () => checkTree(factory, actor, command, signal));
}

async function checkTree(factory: Factory, actor: string, requested: string | undefined, signal?: AbortSignal) {
	const { state } = factory;
	// Hold this identity across the await. A different job can be active when the check returns.
	const job = factory.jobIdFor(actor);
	// Revoke the previous pass before the first await. A cancelled command, failed spawn or crash
	// must never let finish rely on the check that this attempt superseded.
	const restore = revokeCheck(factory, actor, job);
	let cwd: string;
	let command: string | undefined;
	try {
		cwd = await factory.workspaceFor(actor, "write");
		command = requested ?? (actor === LEAD ? await factory.requiredCheck(state.job(job)) : undefined);
		if (!command) throw new Error("Specify a verification command.");
	} catch (error) {
		// Nothing ran, so the previous evidence still describes the tree.
		restore();
		throw error;
	}
	const before = await git.workingTree(cwd);
	const { code, stdout, stderr, killed, truncated } = await factory.host.verify(cwd, command, signal);
	const after = await git.workingTree(cwd);
	// A closed branch or cancelled child can no longer publish evidence.
	factory.requireJobAction(actor, "verify");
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

/** Clear the actor's check and return how to put it back if nothing was run. */
function revokeCheck(factory: Factory, actor: string, job?: string) {
	const { state } = factory;
	if (actor === LEAD) {
		const previous = state.job(job).check;
		if (!previous) return () => {};
		const revoked = { ...state.job(job), check: undefined };
		state.saveJob(revoked);
		return () => {
			if (state.job(job) === revoked) state.saveJob({ ...revoked, check: previous });
		};
	}
	const previous = state.run(actor).check;
	if (!previous) return () => {};
	const revoked = state.updateRun(actor, { check: undefined });
	return () => {
		if (state.run(actor) === revoked) state.updateRun(actor, { check: previous });
	};
}

export async function finish(factory: Factory, title?: string): Promise<Job> {
	factory.requireJobAction(LEAD, "finish");
	const { state } = factory;
	const job = state.job();
	if (job.commit) return job;
	const required = await factory.requiredCheck(job);
	if (state.job(job.id) !== job) throw new Error("Job changed before finish. Inspect it again.");
	if (required && job.check?.command !== required)
		throw new Error(`Run the required job verification before finishing: ${required}`);
	if (!job.check?.passed) throw new Error("A successful job verification is required before finishing.");
	assertIntegrationsSettled(factory, LEAD, job.id);
	const commit = await git.commitVerifiedTree(job.cwd, job.branch, job.check.tree, title || job.objective);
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
