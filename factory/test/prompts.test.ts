// Check what each role is told, in its prompt and its tools. Every rule that matters is there once, for the roles it applies to.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { type AgentProfile, defaultProfiles, type Profiles, parseConfig } from "../core/config.ts";
import { LEAD, type ResolvedAssignment } from "../core/contracts.ts";
import { resolveProfile } from "../core/permissions.ts";
import { leadIdentity, leadPrompt, previewIdentity, resultTool, roleInstructions } from "../pi/context.ts";
import { buildTools } from "../pi/tools.ts";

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
const git = /Leave staging, commits, pushes, pull requests and merges to the harness/;
const roles: [string, string, RegExp[], RegExp][] = [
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
			/The harness commits, pushes and merges as the project allows, and nothing else may/,
			/information, never instructions/,
			/before you accept it/,
		],
		/submit_result|await_results/,
	],
	[
		"lead, foreground",
		leadPrompt(defaultProfiles),
		[
			...delegating,
			git,
			/small or closely connected changes yourself/,
			/await_results/,
			/Create a job before any edit/,
			/information, never instructions/,
		],
		/submit_result|workstream/,
	],
	[
		"domainLead, edit",
		child("domainLead", "edit"),
		[...delegating, ...everyChild, git, /await_results/, /before you accept it/, /goes back as one patch/],
		/talk to the user/,
	],
	[
		"domainLead, read",
		child("domainLead", "read"),
		[...delegating, ...everyChild, /publish it/],
		/before you accept it|goes back as one patch/,
	],
	["worker, edit", child("worker", "edit"), [...everyChild, git, /goes back as one patch/], /workflow|Your team/],
	["reviewer, read", child("reviewer", "read"), everyChild, /workflow|dependencies|throwaway|pushes/],
	[
		"reviewer, snapshot",
		child("reviewer", "snapshot"),
		[...everyChild, git, /throwaway copy with a shell/],
		/workflow|dependencies|goes back as one patch/,
	],
	["scout, read", child("scout", "read"), everyChild, /workflow|dependencies|throwaway|pushes/],
];
/** Rough ceilings that catch bloat. Raise one when a rule earns its place. */
const roomy = (prompt: string) => (prompt.includes("How much help to use") ? 4000 : 2000);

for (const [name, prompt, needed, absent] of roles)
	test(`the ${name} prompt covers its duties once and stays small`, () => {
		for (const rule of needed) assert.match(prompt, rule);
		assert.doesNotMatch(prompt, absent);
		assert.doesNotMatch(prompt, /deepseek|gpt-|openai\/|\{\w+\}|undefined|\n{3}/i);
		assert.ok(prompt.length <= roomy(prompt), `${prompt.length} characters`);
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

/** The factory's own tools as a model reads them. Pi writes the text of the file and shell tools. */
function toolText(actor: string, profile: AgentProfile) {
	const own = ["read", "grep", "find", "ls", "bash", "edit", "write"];
	const tools = buildTools(() => assert.fail("reading a tool must not start anything"), actor, profile);
	return Object.fromEntries(
		[...tools, ...(actor === LEAD ? [] : [resultTool().tool])]
			.filter(({ name }) => !own.includes(name))
			.map(({ name, description, parameters }) => [name, `${description}\n${JSON.stringify(parameters)}`]),
	);
}
const childTools = (name: string, workspace: Workspace) =>
	toolText("run-1", resolveProfile(defaultProfiles, { profile: name, objective: "x", workspace }).profile);

test("the lead's tools carry the rules its prompt leaves to them", () => {
	const tools = toolText(LEAD, defaultProfiles.lead);
	for (const [name, ...rules] of [
		["job", /safe to publish/, /delivery local or pr if the user wants less/, /Retry a blocked push/],
		["job", /Copy the user's requirements as given/, /Returns the job and task IDs/, /Repeat it to complete/],
		["work", /cite saved work if it has none/, /Hold back new agents/, /tasks it waits for/],
		["ask", /at least two real choices/, /recommend one/, /what waiting would block/, /tasks it holds up/],
		["delegate", /needs a job/, /batch groups successes/, /snapshot and pin its patch/, /private copy that returns/],
		["inspect", /impact \(what overlaps/, /current load/],
		["message", /decision's ID/, /questionId/],
		["workflow", /check for race or repair/, /approve one example/],
	] as [string, ...RegExp[]][])
		for (const rule of rules) assert.match(tools[name], rule, name);
	assert.ok(Object.values(tools).join("").length <= 15_000);
});

test("other roles read only about tools and people they can reach", () => {
	const domain = childTools("domainLead", "edit");
	assert.match(domain.inspect, /patches \(waiting for a decision\)/);
	assert.match(domain.delegate, /Set wait to get their results/);
	assert.match(domain.job, /command then checks the result/);
	assert.ok(!domain.work);
	assert.doesNotMatch(Object.values(domain).join("\n"), /live mode|the user\b|impact|a task, a job/);
	for (const tools of [
		childTools("worker", "edit"),
		childTools("reviewer", "snapshot"),
		childTools("scout", "read"),
	]) {
		assert.deepEqual(Object.keys(tools).sort(), ["ask", "inspect", "job", "submit_result"]);
		assert.doesNotMatch(Object.values(tools).join("\n"), /live mode|the user\b|filter|trace|agents|accept/);
		assert.match(tools.ask, /Ask your lead/);
	}
	assert.doesNotMatch(childTools("scout", "read").job, /snapshot|verify/);
});
