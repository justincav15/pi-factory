// The same policy drives Pi's tool list and the checks before a job operation runs.
import { type Assignment, LEAD } from "./contracts.ts";
import { type AgentProfile, type Capability, isModelName, type Profiles } from "./profiles.ts";

interface JobRule {
	action: string;
	leadOnly: boolean;
	requires: readonly Capability[];
}

// A domain lead has its own worktree. Only the root can switch jobs or commit a task branch.
const jobRules = [
	{ action: "select", leadOnly: true, requires: [] },
	{ action: "leave", leadOnly: true, requires: [] },
	{ action: "create", leadOnly: true, requires: ["edit"] },
	{ action: "reopen", leadOnly: true, requires: ["edit"] },
	{ action: "finish", leadOnly: true, requires: ["edit"] },
	{ action: "init", leadOnly: true, requires: ["edit"] },
	{ action: "publish", leadOnly: false, requires: ["publish"] },
	{ action: "snapshot", leadOnly: false, requires: ["publish", "edit"] },
	{ action: "accept", leadOnly: false, requires: ["integrate", "edit"] },
	{ action: "reject", leadOnly: false, requires: ["integrate", "edit"] },
	{ action: "verify", leadOnly: false, requires: ["verify"] },
] as const satisfies readonly JobRule[];

export type JobAction = (typeof jobRules)[number]["action"];

export function allowedJobActions(actor: string, profile: AgentProfile): JobAction[] {
	return jobRules
		.filter((rule) => !rule.leadOnly || actor === LEAD)
		.filter((rule) => rule.requires.every((capability) => profile.capabilities.includes(capability)))
		.map((rule) => rule.action);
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

/** Read-only assignments lose all write and shell capabilities, even for a lead profile. */
export function resolveProfile(profiles: Profiles, assignment: Assignment) {
	if (!Object.hasOwn(profiles, assignment.profile)) throw new Error(`Unknown profile ${assignment.profile}.`);
	const profile = structuredClone(profiles[assignment.profile]);
	if (assignment.model !== undefined && !isModelName(assignment.model))
		throw new Error("Use provider/model for a model override.");
	profile.model = assignment.model ?? profile.model;
	profile.thinking = assignment.thinking ?? profile.thinking;
	const workspace = assignment.workspace ?? (profile.capabilities.includes("edit") ? "edit" : "read");
	if (workspace === "edit" && !profile.capabilities.includes("edit")) throw new Error("Profile cannot edit.");
	if (workspace !== "edit") {
		profile.capabilities = profile.capabilities.filter(
			(capability) => capability !== "edit" && capability !== "integrate",
		);
	}
	if (workspace === "read")
		profile.capabilities = profile.capabilities.filter((capability) => capability !== "verify");
	return { profile, workspace };
}
