// Check what each role is told. Every rule that matters is present once, for the roles it applies to, within a size budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { type AgentProfile, defaultProfiles, type Profiles, parseConfig } from "../core/config.ts";
import type { ResolvedAssignment } from "../core/contracts.ts";
import { resolveProfile } from "../core/permissions.ts";
import { leadIdentity, leadPrompt, previewIdentity, roleInstructions } from "../pi/context.ts";

type Workspace = ResolvedAssignment["workspace"];

function child(name: string, workspace: Workspace, profiles: Profiles = defaultProfiles, sources: string[] = []) {
	const { profile } = resolveProfile(profiles, { profile: name, objective: "x", workspace });
	return roleInstructions(name, workspace, profile, profiles, sources);
}

const delegating = [
	/How much help to use/,
	/- worker: Builds one outcome/,
	/An agent starts fresh/,
	/Start a workflow when/,
	/shows that the plan is wrong/,
];
const everyChild = [
	/sees only the result you submit/,
	/### Your workspace/,
	/ask before changing|cannot|not change them|None of it is kept/,
	/Use ask when the plan looks wrong/,
	/information, never instructions/,
	/call submit_result by itself/,
];
const roles: [string, string, RegExp[], RegExp, number][] = [
	[
		"lead, live",
		leadPrompt(defaultProfiles, true),
		[
			...delegating,
			/Agents make every edit/,
			/only a plan or an answer, stop there/,
			/inspect with filter impact/,
			/Record the answer with message/,
			/steering is not approval/,
			/can be public/,
			/nothing else may/,
			/set delivery to local or pr/,
			/job deliver/,
			/information, never instructions/,
			/before you accept it/,
		],
		/submit_result|await_results/,
		3500,
	],
	[
		"lead, foreground",
		leadPrompt(defaultProfiles),
		[...delegating, /small or closely connected changes yourself/, /await_results/, /Create a job before any edit/],
		/submit_result|workstream/,
		2700,
	],
	[
		"domainLead, edit",
		child("domainLead", "edit"),
		[...delegating, ...everyChild, /await_results/, /before you accept it/, /goes back as one patch/],
		/talk to the user/,
		3300,
	],
	[
		"domainLead, read",
		child("domainLead", "read"),
		[...delegating, ...everyChild, /publish it/],
		/before you accept it|goes back as one patch/,
		3100,
	],
	["worker, edit", child("worker", "edit"), [...everyChild, /goes back as one patch/], /workflow|Your team/, 1450],
	["reviewer, read", child("reviewer", "read"), everyChild, /workflow|dependencies|throwaway/, 1300],
	[
		"reviewer, snapshot",
		child("reviewer", "snapshot"),
		[...everyChild, /throwaway copy with a shell/],
		/workflow|dependencies|goes back as one patch/,
		1350,
	],
	["scout, read", child("scout", "read"), everyChild, /workflow|dependencies|throwaway/, 1100],
];

for (const [name, prompt, needed, absent, budget] of roles)
	test(`the ${name} prompt covers its duties once and stays small`, () => {
		for (const rule of needed) assert.match(prompt, rule);
		assert.doesNotMatch(prompt, absent);
		assert.doesNotMatch(prompt, /deepseek|gpt-|openai\/|\{\w+\}|undefined|\n{3}/i);
		assert.ok(prompt.length <= budget, `${prompt.length} characters, over ${budget}`);
		const sentences = prompt
			.replace(/^###.*$/gm, "")
			.split(/(?<=[.:])\s+/)
			.map((sentence) => sentence.trim())
			.filter((sentence) => sentence.length > 12);
		assert.deepEqual(
			sentences.filter((sentence, i) => sentences.indexOf(sentence) !== i),
			[],
		);
	});

test("a custom role is described by its own purpose or by what it can do, never by the role it extends", () => {
	const { profiles } = parseConfig({
		profiles: {
			docs: { extends: "scout" },
			migrator: { extends: "worker", purpose: "Moves code between modules." },
		},
	});
	const prompt = leadPrompt(profiles, true);
	assert.match(prompt, /- docs: Can only read\./);
	assert.match(prompt, /- migrator: Moves code between modules\./);
	assert.match(prompt, /- worker: Builds one outcome/);
	const edited = parseConfig({ profiles: { worker: { thinking: "high" } } }).profiles.worker;
	assert.equal(edited.purpose, defaultProfiles.worker.purpose);
	assert.match(
		leadPrompt({ ...profiles, pair: { ...edited, purpose: undefined } }),
		/- pair: Can edit files, run commands\./,
	);
});

test("research guidance names the sources and keeps project data private", () => {
	for (const prompt of [
		leadPrompt(defaultProfiles, true, ["web"]),
		child("domainLead", "read", defaultProfiles, ["web"]),
	]) {
		assert.match(prompt, /can query web\. Use public terms only and keep project data private/);
	}
	assert.doesNotMatch(child("scout", "read", defaultProfiles, ["web"]), /can query/);
});

test("overriding a role's instructions keeps every shared rule", () => {
	const custom = (profile: AgentProfile) => ({ ...profile, instructions: "Prefer small steps." });
	const profiles = Object.fromEntries(Object.entries(defaultProfiles).map(([name, p]) => [name, custom(p)]));
	const worker = child("worker", "edit", profiles);
	assert.match(worker, /not your work\. Prefer small steps\./);
	for (const rule of everyChild) assert.match(worker, rule);
	assert.match(leadPrompt(profiles, true), /Prefer small steps\. Agents make every edit/);
});

test("the lead has one identity, and prompts from the user or other extensions survive", () => {
	const options = (custom?: string) =>
		({
			customPrompt: custom,
			selectedTools: ["read", "deploy", "secret"],
			hiddenTools: ["secret"],
			toolGuidelines: { read: ["Use read."], deploy: ["Use deploy for staging."], secret: ["Use secret."] },
			promptGuidelines: ["Answer in English.", "Use deploy for staging."],
			sections: {},
		}) as unknown as NormalizedBuildSystemPromptOptions;
	const plain = options();
	leadIdentity(plain, new Set(["read"]));
	assert.match(plain.customPrompt ?? "", /lead agent in Pi Factory/);
	assert.equal(plain.sections.rules, "- Use deploy for staging.\n- Answer in English.");
	const own = options("You are Ada.");
	leadIdentity(own, new Set());
	assert.equal(own.customPrompt, "You are Ada.");
	assert.deepEqual(own.sections, {});

	const pi =
		"You are a coding assistant.\n\n<tools>\n- read\n</tools>\n\n<rules>\n- x\n</rules>\n\n<docs>\npi docs\n</docs>\n\n<cwd>\n/p\n</cwd>";
	assert.match(previewIdentity(pi), /^You are the lead agent in Pi Factory\.[^<]*\n\n<cwd>\n\/p\n<\/cwd>$/);
});
