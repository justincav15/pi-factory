// This is the model output boundary. Nothing here writes to the repository.

import { type Knowledge, validId } from "../domain.ts";
import { redact } from "../redaction.ts";

export type Change = { id: string; evidence: string[] } & (
	| { op: "upsert"; summary: string; knowledge: Knowledge }
	| { op: "review" | "retire" }
);

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a dream object.");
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
		throw new Error("Invalid or sensitive memory field.");
	return value.trim();
}

function lines(value: unknown, max: number) {
	if (!Array.isArray(value) || !value.length || value.length > max)
		throw new Error("Expected bounded nonempty memory list.");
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
	throw new Error("Expected topic or skill.");
}

function parse(text: string) {
	try {
		return object(
			JSON.parse(
				text
					.trim()
					.replace(/^```(?:json)?\s*/i, "")
					.replace(/\s*```$/, ""),
			),
		);
	} catch {
		throw new Error("Dream response was not a JSON object.");
	}
}

export function parseChanges(text: string, allowed: Set<string>): Change[] {
	const { changes } = parse(text);
	if (!Array.isArray(changes) || changes.length > 12) throw new Error("Expected at most 12 changes.");
	const seen = new Set<string>();
	return changes.map((value) => {
		const data = object(value);
		const id = line(data.id, 64);
		if (!validId(id) || seen.has(id)) throw new Error("Invalid or duplicate memory ID.");
		seen.add(id);
		const evidence = [...new Set(lines(data.evidence, 12))];
		if (evidence.some((source) => !allowed.has(source)))
			throw new Error("The proposal cites evidence outside this batch.");
		const op = data.op;
		if (op === "review" || op === "retire") return { op, id, evidence };
		if (op !== "upsert") throw new Error("Unknown dream operation.");
		return { op, id, evidence, summary: line(data.summary, 150), knowledge: knowledge(data.knowledge) };
	});
}

export interface Curation {
	essentials: string[];
	retire: string[];
}

/** Essentials must be offered topics. Retirements must be offered documents, at most eight, never essential. */
export function parseCuration(text: string, topics: Set<string>, documents: Set<string>): Curation {
	const { essentials, retire = [] } = parse(text);
	if (!Array.isArray(essentials) || essentials.length > 16) throw new Error("Invalid primary memory selection.");
	if (!Array.isArray(retire) || retire.length > 8) throw new Error("Invalid retirement list.");
	const chosen = [...new Set(essentials.map((value) => line(value, 64)))];
	if (chosen.some((id) => !topics.has(id))) throw new Error("The dream selected an unpublished topic.");
	const retired = [...new Set(retire.map((value) => line(value, 64)))];
	if (retired.some((id) => !documents.has(id) || chosen.includes(id)))
		throw new Error("The dream retired a document it was not offered.");
	return { essentials: chosen, retire: retired };
}
