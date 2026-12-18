// Coordinate scheduled and manual dreams. The queue owns leases, the passes own model input,
// and publication decides what a proposal may change.
import { loadSettings, type Settings } from "../config.ts";
import type { Episode } from "../domain.ts";
import type { DreamModel, Host } from "../host.ts";
import type { Claim } from "../storage/queue.ts";
import type { Repository } from "../storage/repository.ts";
import { curate, proposeChanges } from "./passes.ts";
import { decide } from "./publication.ts";
import { InvalidDream } from "./validation.ts";

export interface DreamOptions {
	settings: Settings;
	complete: DreamModel;
	scheduled?: boolean;
	allowed?: (episode: Episode) => boolean;
	now?: () => number;
}

export async function runDue(host: Pick<Host, "home" | "store" | "complete" | "allowed">) {
	const settings = loadSettings(host.home);
	if (!settings.dreamModel || settings.scheduled === false) return;
	const errors: unknown[] = [];
	for (const project of host.store.queue.projects()) {
		try {
			await runDream(host.store, project, {
				settings,
				complete: host.complete,
				scheduled: true,
				allowed: host.allowed,
			});
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length) throw new AggregateError(errors, `Failed to refine ${errors.length} projects. ${errors[0]}`);
}

const batchSize = 12;

export async function runDream(store: Repository, project: string, options: DreamOptions) {
	const { queue } = store;
	const now = options.now ?? Date.now;
	// Drain everything pending now. Freeze identities before the first await: arrivals wait for the next run.
	const snapshot = queue.pending(project, Number.POSITIVE_INFINITY, options.allowed);
	if (!snapshot.length && options.scheduled) store.write(() => queue.defer(project, now()));
	const results: string[] = [];
	for (let offset = 0; offset < snapshot.length; offset += batchSize) {
		const batch = snapshot.slice(offset, offset + batchSize);
		const interval = options.scheduled && offset === 0 ? options.settings.intervalHours * 3600000 : 0;
		const model = options.settings.dreamModel;
		if (!model) throw new Error("Select a dream model with /memory configure provider/model.");
		const claim = queue.claim(project, batch, now(), interval);
		if (!claim) break;
		results.push(await refineBatch(store, claim, batch, { ...options, model, now }));
	}
	return results.join("\n") || "No eligible pending evidence.";
}

interface BatchOptions extends Pick<DreamOptions, "complete" | "allowed"> {
	model: string;
	now: () => number;
}

async function refineBatch(store: Repository, claim: Claim, batch: Episode[], options: BatchOptions) {
	const { project } = claim;
	const { now, model, allowed } = options;
	const usage = { model, tokens: 0, cost: 0 };

	function assertFresh() {
		if (!store.queue.current(claim, now()) || (allowed && !batch.every(allowed))) {
			throw new Error("Memory changed during dreaming. Discarded stale output.");
		}
	}

	async function ask(prompt: string, input: unknown) {
		assertFresh();
		const result = await options.complete(model, prompt, input);
		usage.tokens += result.tokens;
		usage.cost += result.cost;
		return result.text;
	}

	try {
		const current = store.list(project);
		const proposals = await proposeChanges(current, batch, ask);
		const changes = proposals.changes.filter((change) => !store.forgotten(project, change.id));
		const updates = decide({ project, current, changes, batch, now: now() });
		const docs = [...new Map([...current, ...updates].map((doc) => [doc.id, doc])).values()];
		const fresh = new Set(updates.map((doc) => doc.id));
		const {
			essentials,
			retire,
			rejected = [],
		} = await curate(docs, fresh, store.essentials(project), store.reads(project), now(), ask);
		const retired = docs
			.filter((doc) => retire.includes(doc.id))
			.map((doc) => ({ ...doc, revision: doc.revision + 1, status: "retired" as const, updated: now() }));
		const dropped = proposals.rejected.length + rejected.length;
		const message = `Processed ${batch.length} episodes, ${updates.length} revisions, ${retired.length} retired, ${usage.tokens} tokens.${dropped ? ` Ignored ${dropped} invalid proposals: ${[...proposals.rejected, ...rejected].join(" ")}` : ""}`;
		store.write(() => {
			assertFresh();
			for (const doc of [...updates, ...retired]) store.save(doc);
			store.prioritize(project, essentials);
			store.queue.acknowledge(project, batch);
			store.queue.record(claim, now(), message, usage);
		});
		return message;
	} catch (error) {
		store.write(() => {
			// Only unusable output counts toward quarantine. Outages, expired leases and edits leave the batch pending.
			if (error instanceof InvalidDream) store.queue.fail(project, batch);
			store.queue.record(claim, now(), "Failed. Pending evidence retained.", usage);
		});
		throw error;
	}
}
