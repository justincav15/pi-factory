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

export function parseChanges(text: string, batch: Episode[]): Change[] {
	const allowed = new Set(batch.map((ep) => ep.id));
	const { changes } = parse(text);
	if (!Array.isArray(changes) || changes.length > 12) throw new InvalidDream("Expected at most 12 changes.");
	const seen = new Set<string>();
	return changes.map((item) => {
		const data = object(item);
		const id = line(data.id, 64);
		if (!validId(id) || seen.has(id)) throw new InvalidDream("Invalid or duplicate memory ID.");
		seen.add(id);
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
	});
}

export interface Curation {
	essentials: string[];
	retire: string[];
}

/** Essentials must be offered topics. Retirements must be offered documents, at most eight, never essential. */
export function parseCuration(text: string, topics: Set<string>, documents: Set<string>): Curation {
	const { essentials, retire = [] } = parse(text);
	if (!Array.isArray(essentials) || essentials.length > 16)
		throw new InvalidDream("Invalid primary memory selection.");
	if (!Array.isArray(retire) || retire.length > 8) throw new InvalidDream("Invalid retirement list.");
	const chosen = [...new Set(essentials.map((value) => line(value, 64)))];
	if (chosen.some((id) => !topics.has(id))) throw new InvalidDream("The dream selected an unpublished topic.");
	const retired = [...new Set(retire.map((value) => line(value, 64)))];
	if (retired.some((id) => !documents.has(id) || chosen.includes(id)))
		throw new InvalidDream("The dream retired a document it was not offered.");
	return { essentials: chosen, retire: retired };
}
