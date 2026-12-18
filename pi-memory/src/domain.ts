// Domain values have no dependency on Pi, SQLite or the model.
export const PERSONAL = "@personal";

export function validId(id: string) {
	return /^[a-z][a-z0-9-]{0,63}$/.test(id);
}

export interface Check {
	// Replaying the same job must never count as independent verification.
	attempt: string;
	command: string;
	passed: boolean;
}

export interface Episode {
	id: string;
	session: string;
	file: string;
	cwd: string;
	first: string;
	last: string;
	timestamp: number;
	text: string;
	// Keep user statements distinct from assistant prose, which cannot corroborate a fact.
	userText?: string;
	checks: Check[];
	used: string[];
}

export type Knowledge =
	| { kind: "topic"; facts: string[] }
	| { kind: "skill"; when: string; steps: string[]; verify: string; avoid: string };

export type Status = "candidate" | "published" | "review" | "retired";

// Older automatic revisions have no attribution and stay available through explicit lookup.
export type Basis = "user" | "check" | "observation" | "approach" | "hypothesis";

export interface Attribution {
	basis: Basis;
	context?: string;
	alternative?: string;
	// The literal command behind a pass, or the procedure's verification command.
	check?: string;
}

export interface Document extends Partial<Attribution> {
	id: string;
	scope: string;
	revision: number;
	summary: string;
	knowledge: Knowledge;
	status: Status;
	evidence: string[];
	approved: boolean;
	updated: number;
}

export function primaryEligible(doc: Document) {
	return doc.knowledge.kind === "topic" && (doc.approved || doc.basis === "user" || doc.basis === "check");
}

export interface Primary {
	docs: Document[];
	// Use references so a correction, revocation or deletion immediately changes the projection.
	essentials: string[];
}

export interface Reader {
	project: string;
	// An empty allowlist is deliberately different from a lead with no restriction.
	childIds?: ReadonlySet<string>;
}

const personalPrefix = "personal/";

export function target(project: string, ref: string) {
	return ref.startsWith(personalPrefix)
		? { scope: PERSONAL, id: ref.slice(personalPrefix.length) }
		: { scope: project, id: ref };
}

export function reference(doc: Pick<Document, "id" | "scope">): string {
	return doc.scope === PERSONAL ? `${personalPrefix}${doc.id}` : doc.id;
}
