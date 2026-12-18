// Shape exactly what each model call can see. Validate each response before it reaches publication.
import { type Document, type Episode, primaryEligible } from "../domain.ts";
import { consolidate, curation } from "./prompts.ts";
import { type Curation, InvalidDream, parseChanges, parseCuration } from "./validation.ts";

type Ask = (prompt: string, input: unknown) => Promise<string>;

/** Omit transcript paths, session IDs, job IDs and personal references. */
export async function proposeChanges(current: Document[], batch: Episode[], ask: Ask) {
	const proposal = await ask(consolidate, {
		episodes: batch.map(({ id, text, userText, checks, used }) => ({
			id,
			userText,
			// Older episodes lacking separate user text can only support observations.
			assistantText: userText === undefined ? text : text.slice(`User\n${userText}\nResponse\n`.length),
			checks: checks.map(({ command, passed }) => ({ command, passed })),
			used: used.filter((ref) => !ref.startsWith("personal/")),
		})),
		documents: related(current, batch),
	});
	return parseChanges(proposal, batch);
}

// Include recent matching documents, bounded independently of the size of the library.
function related(docs: Document[], batch: Episode[]) {
	const words = new Set(batch.flatMap((ep) => ep.text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []));
	const checks = new Set(batch.flatMap((ep) => ep.checks.map((check) => check.command)));
	return docs
		.filter((doc) => doc.status === "published" || doc.status === "candidate")
		.map((doc) => {
			const terms = `${doc.id} ${doc.summary}`.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
			const score = (doc.check && checks.has(doc.check) ? 100 : 0) + terms.filter((t) => words.has(t)).length;
			return { doc, score };
		})
		.sort((a, b) => b.score - a.score)
		.slice(0, 12)
		.map(({ doc }) => ({
			id: doc.id,
			summary: doc.summary,
			knowledge: doc.knowledge,
			basis: doc.basis,
			context: doc.context,
			alternative: doc.alternative,
			status: doc.status,
			approved: doc.approved,
		}));
}

const offered = 64;
const dayMs = 24 * 3600 * 1000;

/** Choose primary topics and retirements among automatic documents. Manual topics stay pinned and are never offered. */
export async function curate(
	docs: Document[],
	fresh: Set<string>,
	previous: string[],
	reads: Map<string, number>,
	now: number,
	ask: Ask,
): Promise<Curation> {
	const published = docs.filter((doc) => doc.status === "published");
	const pinned = published.filter((doc) => doc.approved && doc.knowledge.kind === "topic").map((doc) => doc.id);
	const automatic = published
		.filter((doc) => !doc.approved)
		.sort(
			(a, b) =>
				Number(b.basis === "user") - Number(a.basis === "user") ||
				Number(previous.includes(b.id)) - Number(previous.includes(a.id)) ||
				(reads.get(b.id) ?? 0) - (reads.get(a.id) ?? 0) ||
				b.updated - a.updated,
		)
		.slice(0, offered);
	if (!automatic.length) return { essentials: pinned, retire: [] };
	const response = await ask(curation, {
		documents: automatic.map((doc) => ({
			id: doc.id,
			kind: doc.knowledge.kind,
			summary: doc.summary,
			knowledge: doc.knowledge,
			basis: doc.basis,
			context: doc.context,
			alternative: doc.alternative,
			ageDays: Math.floor((now - doc.updated) / dayMs),
			reads: reads.get(doc.id) ?? 0,
			essential: previous.includes(doc.id),
		})),
	});
	const topics = new Set(automatic.filter((doc) => doc.knowledge.kind === "topic").map((doc) => doc.id));
	let curated: Curation;
	try {
		curated = parseCuration(response, topics, new Set(automatic.map((doc) => doc.id)));
	} catch (error) {
		if (!(error instanceof InvalidDream)) throw error;
		// Unusable curation must not discard the batch's proposals. Keep the current selection and retire nothing.
		curated = { essentials: previous.filter((id) => topics.has(id)), retire: [], rejected: [error.message] };
	}
	const { essentials, retire } = curated;
	// Knowledge learned in this batch has not been tried yet. A later dream can still retire it.
	const eligible = new Map(automatic.filter(primaryEligible).map((doc) => [doc.id, doc.basis]));
	const selected = essentials
		.filter((id) => eligible.has(id))
		.sort((a, b) => Number(eligible.get(b) === "user") - Number(eligible.get(a) === "user"));
	return {
		essentials: [...pinned, ...selected],
		retire: retire.filter((id) => !fresh.has(id)),
		rejected: curated.rejected,
	};
}
