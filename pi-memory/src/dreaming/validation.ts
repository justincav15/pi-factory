// This is the model output boundary. Nothing here writes to the repository.

import { type Attribution, type Episode, type Knowledge, validId } from "../domain.ts";
import { redact } from "../redaction.ts";

/** Unusable model output. Repeated failures quarantine the batch instead of blocking the queue. */
export class InvalidDream extends Error {}

export type Change = { id: string; evidence: string[] } & (
	| ({ op: "upsert"; summary: string; knowledge: Knowledge } & Attribution)
	| { op: "review" | "retire" }
);

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidDream("Expected a dream object.");
	return value as Record<string, unknown>;
}

function line(value: unknown, limit = 280): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > limit ||
		/[\r\n]/.test(value) ||
		redact(value) !== value ||
		value.includes("[redacted]")
	)
		throw new InvalidDream("Invalid or sensitive memory field.");
	return value.trim();
}

function lines(value: unknown, max: number) {
	if (!Array.isArray(value) || !value.length || value.length > max)
		throw new InvalidDream("Expected bounded nonempty memory list.");
	return value.map((item) => line(item));
}

function knowledge(value: unknown): Knowledge {
	const data = object(value);
	if (data.kind === "topic") return { kind: "topic", facts: lines(data.facts, 10) };
	if (data.kind === "skill")
		return {
			kind: "skill",
			when: line(data.when),
			steps: lines(data.steps, 10),
			verify: line(data.verify),
			avoid: line(data.avoid),
		};
	throw new InvalidDream("Expected topic or skill.");
}

// Models often wrap the object in a fence or a sentence. Fall back to the outermost braces.
function parse(text: string) {
	const trimmed = text.trim();
	for (const candidate of [
		trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""),
		trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1),
	]) {
		try {
			return object(JSON.parse(candidate));
		} catch {}
	}
	throw new InvalidDream("Dream response was not a JSON object.");
}

// An omitted, null or empty optional field is absent, not an invalid one.
function optional(value: unknown) {
	return value === undefined || value === null || value === "" ? undefined : line(value);
}

// Attribution is checked against the cited source channel, never assistant prose or model-written summaries.
function attribution(data: Record<string, unknown>, value: Knowledge, sources: Episode[]): Attribution {
	const basis = data.basis ?? (value.kind === "skill" ? "approach" : "observation");
	if (
		basis !== "user" &&
		basis !== "check" &&
		basis !== "observation" &&
		basis !== "hypothesis" &&
		basis !== "approach"
	)
		throw new InvalidDream("Unknown memory basis.");
	if ((value.kind === "skill") !== (basis === "approach")) throw new InvalidDream("Expected an approach for a skill.");
	if (value.kind === "topic" && basis === "user") {
		const statements = sources.flatMap(
			(ep) => ep.userText?.split(/\n|(?<=[.!?])\s+/).map((part) => part.trim()) ?? [],
		);
		if (value.facts.some((fact) => !statements.includes(fact)))
			throw new InvalidDream("Unsubstantiated user statement.");
	}
	let check = value.kind === "skill" ? value.verify : undefined;
	if (value.kind === "topic" && basis === "check") {
		const result = sources
			.flatMap((ep) => ep.checks)
			.findLast((entry) => value.facts[0] === `Passed check: ${entry.command}`);
		if (value.facts.length !== 1 || !result?.passed) throw new InvalidDream("Unsubstantiated check result.");
		check = result.command;
	}
	return {
		basis,
		check,
		context: optional(data.context),
		alternative: optional(data.alternative),
	};
}

export interface Proposals {
	changes: Change[];
	// Reasons for individual changes that failed validation and were dropped.
	rejected: string[];
}

/** Drop invalid changes individually. Only a response with nothing usable counts as an invalid dream. */
export function parseChanges(text: string, batch: Episode[]): Proposals {
	const allowed = new Set(batch.map((ep) => ep.id));
	const { changes } = parse(text);
	if (!Array.isArray(changes)) throw new InvalidDream("Expected at most 12 changes.");
	const seen = new Set<string>();
	const valid: Change[] = [];
	const rejected = changes.length > 12 ? [`Ignored ${changes.length - 12} changes beyond the limit of 12.`] : [];
	for (const item of changes.slice(0, 12)) {
		try {
			const change = parseChange(item, batch, allowed, seen);
			seen.add(change.id);
			valid.push(change);
		} catch (error) {
			if (!(error instanceof InvalidDream)) throw error;
			rejected.push(error.message);
		}
	}
	if (rejected.length && !valid.length) throw new InvalidDream(rejected[0]);
	return { changes: valid, rejected };
}

function parseChange(item: unknown, batch: Episode[], allowed: Set<string>, seen: Set<string>): Change {
	const data = object(item);
	const id = line(data.id, 64);
	if (!validId(id) || seen.has(id)) throw new InvalidDream("Invalid or duplicate memory ID.");
	const evidence = [...new Set(lines(data.evidence, 12))];
	if (evidence.some((source) => !allowed.has(source)))
		throw new InvalidDream("The proposal cites evidence outside this batch.");
	const op = data.op;
	if (op === "review" || op === "retire") return { op, id, evidence };
	if (op !== "upsert") throw new InvalidDream("Unknown dream operation.");
	const value = knowledge(data.knowledge);
	const origin = attribution(
		data,
		value,
		batch.filter((ep) => evidence.includes(ep.id)),
	);
	return { op, id, evidence, summary: line(data.summary, 150), knowledge: value, ...origin };
}

export interface Curation {
	essentials: string[];
	retire: string[];
	rejected?: string[];
}

/** Essentials must be offered topics. Retirements must be offered documents, at most eight, never essential.
 * Invalid entries are dropped individually. An oversized retirement list retires nothing. */
export function parseCuration(text: string, topics: Set<string>, documents: Set<string>): Curation {
	const { essentials, retire = [] } = parse(text);
	if (!Array.isArray(essentials) || !Array.isArray(retire))
		throw new InvalidDream("Invalid primary memory selection.");
	const rejected: string[] = [];
	const ids = (values: unknown[]) =>
		values.flatMap((value) => {
			try {
				return [line(value, 64)];
			} catch (error) {
				rejected.push((error as Error).message);
				return [];
			}
		});
	const chosen = [...new Set(ids(essentials))];
	const unknown = chosen.filter((id) => !topics.has(id));
	if (unknown.length) rejected.push(`Ignored essentials that are not offered topics: ${unknown.join(", ")}.`);
	const selected = chosen.filter((id) => topics.has(id)).slice(0, 16);
	if (retire.length > 8) {
		rejected.push("Ignored a retirement list longer than 8.");
		return { essentials: selected, retire: [], rejected };
	}
	const retired = [...new Set(ids(retire))];
	const invalid = retired.filter((id) => !documents.has(id) || selected.includes(id));
	if (invalid.length)
		rejected.push(`Ignored retirements of documents not offered or kept essential: ${invalid.join(", ")}.`);
	return { essentials: selected, retire: retired.filter((id) => !invalid.includes(id)), rejected };
}
