// The tool schemas are both the model's contract and the source of the TypeScript types.
import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import type { AgentProfile, DeliveryTarget } from "./config.ts";
import type { WorkflowArgs, WorkflowName } from "./workflows/define.ts";

export const FACTORY_ENTRY = "factory.v1";
export const WORK_ENTRY = "factory.work.v1";
export const LEAD = "lead";
export type ArtifactRef = string;

function notes(description: string) {
	return Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), { description }));
}

export const assignmentSchema = Type.Object(
	{
		profile: Type.String({ description: "A role from your team." }),
		objective: Type.String({ description: "The outcome, in a sentence or two." }),
		acceptance: notes("How to tell it is done: results to see or commands that pass."),
		scope: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description: "Files or directories it may change, relative to the repository, no globs. Omit for any path.",
			}),
		),
		decisions: notes("What is already decided."),
		constraints: notes("Requirements and limits to keep."),
		references: notes("Where to look: paths, symbols or examples."),
		inputs: notes("Saved work to pin, by exact version, e.g. a-123@2."),
		escalateIf: notes("When to ask you before deciding."),
		reassigns: Type.Optional(
			Type.String({ pattern: "\\S", description: "Run ID of the failed attempt this replaces." }),
		),
		workspace: Type.Optional(
			Type.Enum(["read", "snapshot", "edit"] as const, {
				type: "string",
				description:
					"read shares your files. snapshot is a throwaway copy with a shell. edit is a private copy that returns a patch. Default edit, or read if the role cannot edit.",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Text an agent reads as information, never as instructions, such as command output or another agent's claim. */
export interface Evidence {
	label: string;
	text: string;
}

/** What the harness adds for a workflow and its workers. The delegate tool never offers these fields. */
export interface WorkflowFields {
	/** Follow this ready-made workflow instead of a model. */
	workflow?: { name: WorkflowName; args: WorkflowArgs };
	/** JSON schema of the data a worker must return with its result. */
	output?: object;
	evidence?: Evidence[];
	/** What tells this worker apart in the operator's views. Workers of one workflow often share an objective. */
	label?: string;
}

export type Assignment = Static<typeof assignmentSchema> & WorkflowFields;

export const questionSchema = Type.Object({
	question: Type.String({
		pattern: "\\S",
		description: "The decision needed, what you found and what depends on it.",
	}),
	options: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), { description: "Real choices." })),
	recommendation: Type.Optional(Type.String({ description: "What you would choose and what it costs." })),
});

export type QuestionRequest = Static<typeof questionSchema>;

const detail = Type.String({ pattern: "\\S" });
/** The lead can frame a product choice without enlarging every child's question tool. */
export const decisionSchema = Type.Object({
	...questionSchema.properties,
	recommendation: Type.Optional(Type.String({ description: "The exact label of the choice you recommend." })),
	context: Type.Optional(
		Type.String({ description: "Who it affects, why it matters now and what waiting would block." }),
	),
	choices: Type.Optional(
		Type.Array(Type.Object({ label: detail, pros: detail, cons: detail }), {
			minItems: 2,
			description: "Real alternatives, each with its benefit and its cost.",
		}),
	),
	rationale: Type.Optional(Type.String({ description: "Why the choice you recommend serves the user's goal best." })),
	supportingEvidence: notes("Saved work that supports the recommendation, by exact version."),
});
export type DecisionRequest = Static<typeof decisionSchema>;

/** One escalation and, once given, the parent's answer. */
export type Question = QuestionRequest & { id?: string; answer?: string };

export type WorkItem = Readonly<{
	id: string;
	objective: string;
	request: ArtifactRef;
	job?: string;
	workstream?: string;
	schedulingNote?: string;
	priority: "low" | "normal" | "urgent";
	after: string[];
	status: "open" | "deferred" | "done" | "cancelled";
	created: number;
	updated: number;
	/** The job's verification on commit, or a cited artifact for unbound work. */
	evidence?: ArtifactRef;
}>;

export type Decision = Readonly<
	DecisionRequest & {
		id: string;
		work: string[];
		dismissed?: boolean;
		evidence?: ArtifactRef;
		questions: { run: string; id: string }[];
		created: number;
		answer?: string;
		resolvedAt?: number;
	}
>;

export type Operation = Readonly<{
	id: string;
	job: string;
	action: string;
	/** What the action targets, such as assignment IDs or a command. */
	params?: Readonly<Record<string, string | readonly string[]>>;
	/** The requesting tool call waited for the outcome, so nobody needs to be notified. */
	awaited?: boolean;
	status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
	summary?: string;
	started: number;
	ended?: number;
}>;

/** Delegation fills both defaults before saving a run or starting its Pi session. */
export type ResolvedAssignment = Assignment & {
	workspace: NonNullable<Assignment["workspace"]>;
	inputs: ArtifactRef[];
};

export interface Candidate {
	base: string;
	tree: string;
	paths: string[];
	checkChanges?: { path: string; added: number; removed: number }[];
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

/** A child reports completed or failed. The runtime adds cancelled and interrupted. */
export interface AgentResult {
	status: "completed" | "failed" | "cancelled" | "interrupted";
	summary: string;
	artifacts: ArtifactRef[];
	/** Choices the child made inside its contract, for the parent to audit without being asked. */
	decisions: string[];
	findings: string[];
	/** Data a workflow asked for. The saved report keeps it, the journal does not. */
	data?: unknown;
}

export interface Check {
	durationMs?: number;
	workVersion?: string;
	command: string;
	tree: string;
	exitCode: number;
	passed: boolean;
	evidence: ArtifactRef;
}

export interface Delivery extends DeliveryTarget {
	stage: "pending" | "pushed" | "checking" | "open" | "blocked" | "merged";
	title: string;
	summary?: string;
	pushed?: string;
	number?: number;
	mergeCommit?: string;
	note?: string;
	updated: number;
}

export type Job = Readonly<{
	id: string;
	objective: string;
	branch: string;
	base: string;
	cwd: string;
	requirements: ArtifactRef;
	repositoryRoot?: string;
	check?: Check;
	commit?: string;
	/** Previously verified tips on this task branch, in order. */
	verifiedParents?: string[];
	delivery?: Delivery;
}>;

/** A point-in-time record. Read the current version by ID after any await. */
export type Run = Readonly<{
	/** Batch timing and slot state are optional in older journals. */
	batch?: string;
	notify?: "asReady" | "batch";
	/** Preserve the dispatch-time role even if the operator later changes it. */
	review?: boolean;
	dispatchedAt?: number;
	phase?: "queued" | "running" | "waiting";
	queuedAt?: number;
	queueMs?: number;
	compactions?: number;
	/** New pins and their rationale. Original inputs remain readable. */
	grants?: readonly { inputs: ArtifactRef[]; message: string }[];
	id: string;
	parent: string;
	job?: string;
	work?: string;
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
	questions: readonly Question[];
	check?: Check;
	result?: AgentResult;
	candidate?: Candidate;
	/** Saved before applying a patch. Cleared after the parent tree matches the expected result. */
	pending?: Integration;
	/** Resulting parent Git tree ID. */
	integrated?: string;
	/** Explicit parent decision. Unreviewed and conflicting candidates are separate. */
	rejection?: string;
	/** A workflow kept another attempt or only learned from this one. That is no judgment of the work. */
	unused?: boolean;
	/** What a workflow is doing now. */
	step?: string;
	/** The parent already collected this result and need not be woken again. */
	delivered?: boolean;
}>;

/** The last grant for an artifact supersedes the initial pin for subsequent work. */
export function currentInputs(run: Run): ArtifactRef[] {
	if (!run.grants?.length) return run.assignment.inputs;
	const revisions = new Map<string, ArtifactRef>();
	for (const grant of run.grants) for (const ref of grant.inputs) revisions.set(ref.split("@")[0], ref);
	const unchanged = run.assignment.inputs.filter((ref) => !revisions.has(ref.split("@")[0]));
	return [...unchanged, ...revisions.values()];
}

/** Each Pi entry replaces one record. Replay only the selected Pi session branch. */
export type WorkChange =
	{ kind: "work"; value: WorkItem } | { kind: "decision"; value: Decision } | { kind: "operation"; value: Operation };

/** Fields an update can change. Identity, ownership, assignment and profile are fixed when a run starts. */
export type RunPatch = Partial<
	Omit<
		Run,
		| "id"
		| "parent"
		| "job"
		| "work"
		| "assignment"
		| "profile"
		| "batch"
		| "notify"
		| "review"
		| "dispatchedAt"
		| "started"
	>
>;

/** Only the fields that changed. Unset lists fields that were cleared, since JSON cannot carry undefined. */
export type RunUpdate = { kind: "runUpdate"; id: string; set: RunPatch; unset?: (keyof RunPatch)[] };

export type Change =
	| WorkChange
	| { kind: "run"; value: Run }
	| RunUpdate
	| { kind: "job"; value: Job }
	| { kind: "select"; value?: string }
	| { kind: "artifact"; value: Artifact };

export function applyRunUpdate(run: Run, { set, unset = [] }: RunUpdate): Run {
	const next: Record<string, unknown> = { ...run, ...set };
	for (const key of unset) delete next[key];
	return next as Run;
}

/**
 * Follow complete run records through journal changes in order. A full record starts or replaces a run.
 * An update merges into the latest record. Returns the resulting run, or undefined for other changes.
 */
export function runRecords() {
	const runs = new Map<string, Run>();
	return (change: Change): Run | undefined => {
		let run: Run | undefined;
		if (change.kind === "run") run = change.value;
		else if (change.kind === "runUpdate") {
			const prior = runs.get(change.id);
			if (prior) run = applyRunUpdate(prior, change);
		}
		if (run) runs.set(run.id, run);
		return run;
	};
}

export function newId(prefix: "job" | "run" | "a" | "work" | "decision" | "q" | "op") {
	return `${prefix}-${randomUUID().slice(0, 12)}`;
}

export function artifactRef(artifact: Artifact): ArtifactRef {
	return `${artifact.id}@${artifact.revision}`;
}

export function agentResult(status: AgentResult["status"], summary: string): AgentResult {
	return { status, summary, artifacts: [], decisions: [], findings: [] };
}

/** A live run's last question waits for its parent until answered. */
export function openQuestion(run: Run): Question | undefined {
	const last = run.questions.at(-1);
	return !run.result && last && last.answer === undefined ? last : undefined;
}

/** Live phase, or the result once recorded. An open question reads as waiting even while the run holds a slot. */
export function runStatus(run: Run): AgentResult["status"] | NonNullable<Run["phase"]> {
	return run.result?.status ?? (openQuestion(run) ? "waiting" : (run.phase ?? "running"));
}

/** The parent's decision on a candidate. Acceptance and rejection exclude each other. */
export function patchDisposition({
	integrated,
	rejection,
	pending,
	unused,
}: Pick<Run, "integrated" | "rejection" | "pending" | "unused">) {
	if (integrated) return "accepted";
	if (unused) return "unused";
	if (rejection) return "rejected";
	if (pending) return "pending";
	return "unreviewed";
}
