// The same policy drives Pi's tool list and the checks before a job operation runs.

import type { AgentProfile, Capability, Profiles } from "./config.ts";
import { type Assignment, LEAD } from "./contracts.ts";

interface JobRule {
	leadOnly?: boolean;
	requires: readonly Capability[];
	fields: readonly string[];
	help: string;
}

// Share the action contract with the Pi adapter. The host still checks every invocation.
export const jobRules = {
	select: {
		leadOnly: true,
		requires: [],
		fields: ["id"],
		help: "Read from a job's branch. Without id, go back to the checkout.",
	},
	create: {
		leadOnly: true,
		requires: ["edit"],
		fields: ["objective", "requirements", "from", "work", "workstream", "schedulingNote"],
		help: "Start a task branch. Copy the user's requirements as given. from builds on another job, and work attaches a task you already track. Returns the job and task IDs that writable assignments need.",
	},
	reopen: { leadOnly: true, requires: ["edit"], fields: ["id"], help: "Continue a finished job on its branch." },
	finish: {
		leadOnly: true,
		requires: ["edit"],
		fields: ["title", "summary", "delivery"],
		help: "Commit verified work and deliver it as the project allows. Write a title and summary that are safe to publish. Use delivery local or pr if the user wants less.",
	},
	deliver: {
		leadOnly: true,
		requires: ["edit"],
		fields: ["jobId"],
		help: "Retry a blocked push, pull request or merge after fixing its cause.",
	},
	init: {
		leadOnly: true,
		requires: ["edit"],
		fields: [],
		help: "Create an empty first commit in a folder that has none. The user confirms.",
	},
	publish: {
		requires: [],
		fields: ["kind", "title", "content", "summary", "inputs", "previous"],
		help: "Save a plan, report or document that others can pin. previous revises an earlier version.",
	},
	snapshot: {
		requires: ["edit"],
		fields: ["title", "inputs", "previous"],
		help: "Save the current changes as a patch to review or test.",
	},
	accept: {
		requires: ["delegate", "edit"],
		fields: ["ids"],
		help: "Apply your agents' patches in order, up to the first conflict. Repeat it to complete an interrupted one.",
	},
	reject: { requires: ["delegate", "edit"], fields: ["id", "reason"], help: "Turn a patch down." },
	verify: {
		requires: ["verify"],
		fields: ["command"],
		help: "Run a command on the current files and record the result as evidence.",
	},
} as const satisfies Record<string, JobRule>;
export type JobAction = keyof typeof jobRules;

export function allowedJobActions(actor: string, profile: AgentProfile): JobAction[] {
	return (Object.keys(jobRules) as JobAction[]).filter((name) => {
		const rule: JobRule = jobRules[name];
		return (
			(!rule.leadOnly || actor === LEAD) &&
			rule.requires.every((capability) => profile.capabilities.includes(capability))
		);
	});
}

/** Listing a tool in factory.json cannot grant a missing capability. */
export function allowedWorkspaceTools(profile: AgentProfile) {
	const canEdit = profile.capabilities.includes("edit");
	return profile.tools.filter((name) => {
		if (name === "bash") return canEdit || profile.capabilities.includes("verify");
		if (name === "write" || name === "edit") return canEdit;
		return true;
	});
}

/** The root coordinates across teams. Untagged legacy profiles form a single team. */
export function mayCall(parent: AgentProfile | undefined, name: string, profile: AgentProfile) {
	return (
		name !== LEAD &&
		(!parent ||
			(parent.team ?? "Engineering") === (profile.team ?? "Engineering") ||
			parent.alsoCalls?.includes(name) === true)
	);
}

/** A workflow delegates for the role that starts it, so that role needs both capabilities. */
export function mayStartWorkflows({ capabilities }: AgentProfile) {
	return capabilities.includes("workflow") && capabilities.includes("delegate");
}

/** Workflow code acts for the lead that started it: same team, same callable roles. It has no model and no tools. */
function workflowProfile(profiles: Profiles, parent?: AgentProfile): AgentProfile {
	return {
		model: "factory/workflow",
		thinking: "off",
		instructions: "",
		tools: [],
		capabilities: ["delegate", "edit", "verify"],
		...(parent?.team && { team: parent.team }),
		alsoCalls: Object.keys(profiles).filter((name) => mayCall(parent, name, profiles[name])),
	};
}

/** Read-only assignments lose all write and shell capabilities, even for a lead profile. Writable ones lose research. */
export function resolveProfile(profiles: Profiles, assignment: Assignment, parent?: AgentProfile) {
	if (assignment.profile === LEAD) throw new Error("The lead profile is reserved for the root.");
	if ("model" in assignment || "thinking" in assignment)
		throw new Error("Choose a configured child profile. Assignment model and thinking overrides are unavailable.");
	if (!assignment.workflow && !Object.hasOwn(profiles, assignment.profile))
		throw new Error(`Unknown profile ${assignment.profile}.`);
	const profile = assignment.workflow
		? workflowProfile(profiles, parent)
		: structuredClone(profiles[assignment.profile]);
	const workspace = assignment.workspace ?? (profile.capabilities.includes("edit") ? "edit" : "read");
	if (workspace === "edit" && !profile.capabilities.includes("edit")) throw new Error("Profile cannot edit.");
	// External research is for read-only assignments, so it never mixes with a writable worktree.
	const dropped: Capability[] =
		workspace === "read" ? ["edit", "verify"] : workspace === "snapshot" ? ["edit", "research"] : ["research"];
	// A workflow lacks this capability, so nothing under it can start another one, however deep it delegates.
	if (parent && !parent.capabilities.includes("workflow")) dropped.push("workflow");
	profile.capabilities = profile.capabilities.filter((capability) => !dropped.includes(capability));
	return { profile, workspace };
}
