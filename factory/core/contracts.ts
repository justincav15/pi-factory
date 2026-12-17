// The assignment schema is both the model's tool contract and the source of the TypeScript type.
import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { type AgentProfile, THINKING_LEVELS } from "./profiles.ts";

export const FACTORY_ENTRY = "factory.v1";
export const LEAD = "lead";
export type ArtifactRef = string;

function notes(description: string) {
	return Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), { description }));
}

export const assignmentSchema = Type.Object({
	profile: Type.String(),
	objective: Type.String(),
	specialization: Type.Optional(Type.String()),
	inputs: notes("Exact artifact revisions to share, e.g. a-123@2."),
	decisions: notes("Settled choices to implement."),
	references: notes("Relevant paths, symbols or examples. Does not grant write access."),
	constraints: notes("Requirements and boundaries to preserve."),
	acceptance: notes("Observable outcomes or commands to check."),
	escalateIf: notes("When to return blocked and ask the parent for a decision."),
	reassigns: Type.Optional(
		Type.String({ pattern: "\\S", description: "Previous direct run ID this assignment replaces." }),
	),
	scope: Type.Optional(
		Type.Array(Type.String(), { description: "Allowed repository-relative files or directories, no globs." }),
	),
	workspace: Type.Optional(Type.Enum(["read", "snapshot", "edit"] as const, { type: "string" })),
	model: Type.Optional(
		Type.String({ description: "One-off provider/model override. Omit to use the profile default." }),
	),
	thinking: Type.Optional(Type.Enum(THINKING_LEVELS, { type: "string" })),
});

export type Assignment = Static<typeof assignmentSchema>;

/** Delegation fills both defaults before saving a run or starting its Pi session. */
export type ResolvedAssignment = Assignment & {
	workspace: NonNullable<Assignment["workspace"]>;
	inputs: ArtifactRef[];
};

export interface Candidate {
	base: string;
	tree: string;
	paths: string[];
	/** Path of the immutable patch artifact, recorded in the v1 session format. */
	patch: string;
}

export interface Integration {
	before: string;
	after: string;
}

/** A reference such as a-123@2 identifies a revision. The reference field holds its file path. */
export type Artifact = Readonly<{
	id: string;
	revision: number;
	kind: string;
	title: string;
	summary: string;
	reference: string;
	digest: string;
	inputs: ArtifactRef[];
	owner: string;
	job?: string;
	tree?: string;
}>;

export interface AgentResult {
	status: "completed" | "blocked" | "failed" | "cancelled" | "interrupted";
	summary: string;
	artifacts: ArtifactRef[];
	findings: string[];
	unresolvedQuestions: string[];
}

export interface Check {
	command: string;
	tree: string;
	exitCode: number;
	passed: boolean;
	evidence: ArtifactRef;
}

export type Job = Readonly<{
	id: string;
	objective: string;
	branch: string;
	base: string;
	cwd: string;
	requirements: ArtifactRef;
	check?: Check;
	commit?: string;
}>;

/** A point-in-time record. Read the current version by ID after any await. */
export type Run = Readonly<{
	id: string;
	parent: string;
	job?: string;
	assignment: ResolvedAssignment;
	profile: AgentProfile;
	cwd: string;
	/** Private worktree's base commit. Absent when sharing the parent's directory for reading. */
	base?: string;
	trace?: string;
	started: number;
	ended?: number;
	tokens: number;
	cost: number;
	check?: Check;
	result?: AgentResult;
	candidate?: Candidate;
	/** Saved before applying a patch. Cleared after the parent tree matches the expected result. */
	pending?: Integration;
	/** Resulting parent Git tree ID. */
	integrated?: string;
	/** Explicit parent decision. Unreviewed and conflicting candidates are separate. */
	rejection?: string;
	/** The parent already collected this result and need not be woken again. */
	delivered?: boolean;
}>;

/** Each Pi entry replaces one record. Replay only the selected Pi session branch. */
export type Change =
	| { kind: "run"; value: Run }
	| { kind: "job"; value: Job }
	| { kind: "select"; value?: string }
	| { kind: "artifact"; value: Artifact };

export function newId(prefix: "job" | "run" | "a") {
	return `${prefix}-${randomUUID().slice(0, 12)}`;
}

export function artifactRef(artifact: Artifact): ArtifactRef {
	return `${artifact.id}@${artifact.revision}`;
}

export function agentResult(status: AgentResult["status"], summary: string): AgentResult {
	return { status, summary, artifacts: [], findings: [], unresolvedQuestions: [] };
}
