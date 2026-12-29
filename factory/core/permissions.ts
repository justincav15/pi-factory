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
	select: { leadOnly: true, requires: [], fields: ["id"], help: "Select job id or omit to return to checkout." },
	create: {
		leadOnly: true,
		requires: ["edit"],
		fields: ["objective", "requirements", "from"],
		help: "Create task branch with objective, original requirements and optional from job id.",
	},
	reopen: { leadOnly: true, requires: ["edit"], fields: ["id"], help: "Reopen finished job id." },
	finish: {
		leadOnly: true,
		requires: ["edit"],
		fields: ["title", "summary", "delivery"],
		help: "Finish commits verified work. Supply a public-safe title and PR summary. Live project settings govern delivery. Restrict to local or pr when requested.",
	},
	deliver: {
		leadOnly: true,
		requires: ["edit"],
		fields: [],
		help: "Deliver retries the recorded push, PR and eligible merge for a verified jobId. Inspect blockers first.",
	},
	init: { leadOnly: true, requires: ["edit"], fields: [], help: "Init empty Git base with user confirmation." },
	publish: {
		requires: [],
		fields: ["kind", "title", "content", "summary", "inputs", "previous"],
		help: "Publish kind, title, content, optional summary and inputs. Revise via previous id@revision.",
	},
	snapshot: {
		requires: ["edit"],
		fields: ["title", "inputs", "previous"],
		help: "Snapshot diff and tree for review. Can revise previous.",
	},
	accept: {
		requires: ["delegate", "edit"],
		fields: ["ids"],
		help: "Accept direct patches by ids in order until conflict. Retry pending writes.",
	},
	reject: { requires: ["delegate", "edit"], fields: ["id", "reason"], help: "Reject patch id with reason." },
	verify: { requires: ["verify"], fields: ["command"], help: "Verify current tree with command and save evidence." },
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
