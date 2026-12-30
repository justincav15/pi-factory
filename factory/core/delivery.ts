// Deliver a verified live job under the operator's project grant. The journal owns progress, the host owns I/O.
import { setTimeout as delay } from "node:timers/promises";
import { git } from "../workspace/git.ts";
import type { DeliveryTarget, FactoryConfig } from "./config.ts";
import { type Delivery, type Job, LEAD } from "./contracts.ts";
import type { Factory } from "./factory.ts";
import { verifyIntegration } from "./integration.ts";

export type FinishOptions = { limit?: "local" | "pr"; summary?: string; signal?: AbortSignal };

export interface PullRequest {
	number: number;
	head: string;
	state: "ready" | "waiting" | "blocked" | "merged" | "closed";
	reason?: string;
	mergeCommit?: string;
}

export interface Remote {
	read(): Promise<{ base: string; head?: string; pr?: PullRequest }>;
	fetchBase(): Promise<void>;
	push(commit: string): Promise<void>;
	create(title: string, body: string): Promise<number>;
	merge(number: number, expectedHead: string): Promise<string>;
}

export interface DeliveryService {
	current(): FactoryConfig;
	connect(root: string, target: DeliveryTarget, branch: string, signal?: AbortSignal): Promise<Remote>;
	/** Tests can advance the polling interval without a real timer. */
	wait?: (signal?: AbortSignal) => Promise<void>;
}

export function targetFor(factory: Factory, root: string) {
	if (factory.detachedLead && factory.host.delivery) return factory.config.delivery?.[root];
}

export function prepareDelivery(
	factory: Factory,
	job: Job,
	title: string | undefined,
	options: FinishOptions,
): Delivery | undefined {
	const target = job.repositoryRoot && targetFor(factory, job.repositoryRoot);
	if (!target || options.limit === "local") return;
	const previous = job.delivery;
	// Reopening local-only work must not publish its earlier commits as a side effect.
	if (!previous && job.verifiedParents?.length) return;
	if (previous && (previous.repository !== target.repository || previous.base !== target.base))
		throw new Error("Delivery target changed. Use a new job for another destination.");
	return {
		...target,
		mode: options.limit === "pr" || previous?.mode === "pr" ? "pr" : target.mode,
		stage: "pending",
		title: title?.trim().split("\n")[0].slice(0, 200) || `Verified change on ${job.branch}`,
		summary: options.summary?.trim().slice(0, 3000),
		number: previous?.number,
		pushed: previous?.pushed,
		updated: Date.now(),
	};
}

// A commit with the right final tree can still have unrelated or unpublished commits in its history.
async function verifyTip(root: string, job: Job, commit: string) {
	const tips = [...new Set([job.base, ...(job.verifiedParents ?? []), commit])];
	const history = await git(root, ["log", "--format=%H %P", `--max-count=${tips.length}`, `${job.base}..${commit}`]);
	const expected = tips
		.slice(1)
		.map((tip, i) => `${tip} ${tips[i]}`)
		.reverse()
		.join("\n");
	if (!expected || history !== expected || (await git(root, ["rev-parse", `${commit}^{tree}`])) !== job.check?.tree)
		throw new Error("The task history or tree differs from its verified commits. Inspect before publishing.");
}

/** Every retry reconciles remote state first, including a lost response to create or merge. */
export async function deliver(factory: Factory, jobId: string, signal?: AbortSignal): Promise<Job> {
	factory.requireJobAction(LEAD, "deliver");
	const { state, host } = factory;
	const job = state.job(jobId);
	const { commit, repositoryRoot: root, check, delivery: intent } = job;
	const service = host.delivery;
	if (!factory.detachedLead || !service || !root || !commit || !check?.passed || !intent)
		throw new Error("No authorized, verified delivery for this job.");
	if (intent.stage === "merged") return job;
	let current = job;
	let record = intent;
	function save(stage: Delivery["stage"], fields: Partial<Delivery> = {}) {
		if (state.job(jobId) !== current) throw new Error("Job changed during delivery.");
		record = { ...record, stage, note: undefined, ...fields, updated: Date.now() };
		current = { ...current, delivery: record };
		state.saveJob(current);
		return current;
	}
	// A saved job can narrow the session grant. Neither a replay nor a settings change can extend it.
	const permits = (config: FactoryConfig) => {
		const target = config.delivery?.[root];
		const required = config.requiredChecks?.[root];
		return (
			target?.repository === record.repository &&
			target.base === record.base &&
			(record.mode === "pr" || target.mode === "merge") &&
			(!required || required === check.command)
		);
	};
	const authorize = async () => {
		signal?.throwIfAborted();
		if (!permits(factory.config) || !permits(service.current()))
			throw new Error("Delivery permission or the required check changed. Review project settings.");
		if ((await git(root, ["rev-parse", `refs/heads/${job.branch}`])) !== commit)
			throw new Error("Local task branch moved. Inspect it before delivery.");
		if (state.job(jobId) !== current) throw new Error("Job changed during delivery.");
		signal?.throwIfAborted();
	};
	try {
		if (root !== (await factory.repositoryRoot()) || !job.branch.startsWith("factory/") || job.branch === intent.base)
			throw new Error("Delivery requires this project's distinct Factory task branch.");
		await authorize();
		await verifyTip(root, job, commit);
		const remote = await service.connect(root, intent, job.branch, signal);
		let view = await remote.read();
		const checkIdentity = () => {
			if (record.number && view.pr?.number !== record.number)
				throw new Error("The recorded pull request is unavailable.");
			if (view.pr?.state === "closed") throw new Error("The pull request was closed. Leave it closed.");
			if (view.pr && view.pr.head !== commit && view.pr.head !== record.pushed)
				throw new Error("The pull request head changed outside Factory.");
			if (view.pr?.state === "merged" && view.pr.head !== commit)
				throw new Error("An earlier revision was merged. Start a follow-up job.");
		};
		checkIdentity();
		if (view.pr?.state === "merged")
			return save("merged", { number: view.pr.number, mergeCommit: view.pr.mergeCommit });
		if (view.head !== commit && (view.head !== record.pushed || (view.pr && view.pr.head !== view.head)))
			throw new Error("The remote task branch moved. Inspect it before retrying.");
		let knownBase = job.base;
		const confirmBase = async (base: string) => {
			if (base === knownBase) return;
			await remote.fetchBase();
			await git(root, ["merge-base", "--is-ancestor", knownBase, base]).catch(() => {
				throw new Error("The base was rewritten or the task starts from unpublished work. Inspect its history.");
			});
			knownBase = base;
		};
		await confirmBase(view.base);
		if (view.head !== commit) {
			await authorize();
			await remote.push(commit);
		}
		save("pushed", { pushed: commit });
		const created = !view.pr;
		if (!view.pr) {
			await authorize();
			const proof = `Verified locally at \`${commit}\`.`;
			const number = await remote.create(record.title, [record.summary, proof].filter(Boolean).join("\n\n"));
			save("open", { number });
		} else save("open", { number: view.pr.number });
		if (record.mode === "pr") return current;
		// Require a second clean observation so a just-created PR can register its checks.
		let readyBase: string | undefined;
		for (let attempt = 0; attempt < 61; attempt++) {
			if (attempt) {
				if (service.wait) await service.wait(signal);
				else await delay(15_000, undefined, { signal });
			}
			await authorize();
			view = await remote.read();
			// REST creation can precede GraphQL visibility. Wait briefly without issuing another write.
			if (created && !view.pr && attempt < 2) {
				readyBase = undefined;
				save("checking", { note: "Waiting for the new pull request to appear." });
				continue;
			}
			checkIdentity();
			const pr = view.pr;
			if (pr?.state === "merged") return save("merged", { mergeCommit: pr.mergeCommit });
			if (!pr || view.head !== commit || pr.head !== commit)
				throw new Error("Expected the verified PR head. Inspect the remote branch.");
			if (pr.state === "blocked") throw new Error(pr.reason || "The pull request is blocked.");
			if (pr.state === "ready" && readyBase === view.base) {
				await authorize();
				const mergeCommit = await remote.merge(pr.number, commit);
				return save("merged", { mergeCommit });
			}
			const note = pr.reason ?? "Confirming the base and checks before merge.";
			if (record.stage !== "checking" || record.note !== note) save("checking", { note });
			if (pr.state === "ready") {
				await confirmBase(view.base);
				if (view.base !== job.base) await verifyIntegration(factory, job, view.base, signal);
			}
			readyBase = pr.state === "ready" ? view.base : undefined;
		}
		throw new Error(`Still waiting. ${record.note} Retry job deliver after the PR changes.`);
	} catch (error) {
		const note = signal?.aborted
			? "Delivery interrupted. Reconcile remote state with job deliver."
			: error instanceof Error
				? error.message.slice(0, 450)
				: "Delivery failed. Inspect the task branch.";
		save("blocked", { note });
		signal?.throwIfAborted();
		return current;
	}
}

export function deliveryText(d: Delivery) {
	const link = d.number ? `https://github.com/${d.repository}/pull/${d.number}` : d.repository;
	return [link, d.stage, d.mergeCommit?.slice(0, 12), d.note].filter(Boolean).join(" · ");
}
