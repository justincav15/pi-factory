// Check configured defaults, the effective role in each workspace, and the surface Pi advertises.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultProfiles, loadConfig, loadRoles } from "../core/config.ts";
import { agentResult, LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { fill } from "../core/markdown.ts";
import { allowedJobActions, allowedWorkspaceTools, resolveProfile } from "../core/permissions.ts";
import { childInstructions, leadPrompt } from "../pi/context.ts";
import { jobTool } from "../pi/job-tool.ts";
import { checkSections } from "../pi/prompts.ts";
import { buildTools } from "../pi/tools.ts";
import { fixture } from "./fixture.ts";

test("profiles inherit from built-ins and reject invalid permissions", async (t) => {
	const { dir } = await fixture(t);
	const path = join(dir, "factory.json");
	writeFileSync(
		path,
		JSON.stringify({
			profiles: { docs: { extends: "scout", instructions: "Read docs." }, worker: { thinking: "high" } },
		}),
	);
	const { profiles, shared } = loadConfig(dir);
	assert.deepEqual(shared, ["node_modules"]);
	assert.equal(profiles.docs.model, defaultProfiles.scout.model);
	assert.equal(profiles.worker.thinking, "high");
	profiles.docs.tools.length = 0;
	profiles.worker.capabilities.length = 0;
	assert.ok(defaultProfiles.scout.tools.includes("read"));
	assert.ok(defaultProfiles.worker.capabilities.includes("edit"));
	writeFileSync(path, JSON.stringify({ profiles: { docs: { extends: ["scout"] } } }));
	assert.throws(() => loadConfig(dir), /extends/);
	writeFileSync(path, JSON.stringify({ profiles: { worker: { capabilities: ["integrate"] } } }));
	assert.throws(() => loadConfig(dir), /Invalid/);
	writeFileSync(path, JSON.stringify({ shared: ["../outside"] }));
	assert.throws(() => loadConfig(dir), /repository-relative/);
	writeFileSync(path, JSON.stringify({ sharde: [] }));
	assert.throws(() => loadConfig(dir), /Unknown field/);
});

test("role files are validated like factory.json profiles and prompt placeholders must match", async (t) => {
	const { dir } = await fixture(t);
	const roles = join(dir, "roles");
	mkdirSync(roles);
	const role = (fields: string) =>
		`---\n${fields}\ntools: [read]\ncapabilities: []\n---\nRead.\n\n### Style\nBriefly.\n`;
	writeFileSync(join(roles, "docs.md"), role("model: openai/gpt-6.1-terra\nthinking: off"));
	assert.deepEqual(loadRoles(roles), {
		docs: {
			model: "openai/gpt-6.1-terra",
			thinking: "off",
			instructions: "Read.\n\n### Style\nBriefly.",
			tools: ["read"],
			capabilities: [],
		},
	});
	writeFileSync(join(roles, "docs.md"), role("model: openai/gpt-6.1-terra\nthinking: low\ncolor: red"));
	assert.throws(() => loadRoles(roles), /Unknown profile field docs.color in .*docs\.md/);
	writeFileSync(join(roles, "docs.md"), role("model: gpt\nthinking: low"));
	assert.throws(() => loadRoles(roles), /Invalid docs.model/);
	writeFileSync(join(roles, "docs.md"), role("model: openai/gpt-6.1-terra\nthinking: low\ninstructions: Hi"));
	assert.throws(() => loadRoles(roles), /body/);
	writeFileSync(
		join(roles, "docs.md"),
		`${role("model: openai/gpt-6.1-terra\nthinking: low")}## Limits\nStay brief.\n`,
	);
	assert.throws(() => loadRoles(roles), /unknown ## Limits.*would not reach/);
	assert.throws(() => checkSections("a.md", { live: "", Requests: "" }, ["live"]), /a\.md has unknown ## Requests/);
	assert.throws(() => checkSections("a.md", {}, ["live"]), /a\.md needs ## live/);

	assert.equal(fill("A {x} {y}.", { x: "1", y: "{z}" }), "A 1 {z}.");
	assert.throws(() => fill("A {x}."), /Missing prompt value x/);
	assert.throws(() => fill("A.", { x: "1" }), /Unused prompt values: x/);
});

test("the released catalog contains all default models", async (t) => {
	const { dir } = await fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	for (const profile of Object.values(defaultProfiles)) {
		const [provider, model] = profile.model.split("/");
		assert.ok(runtime.getModel(provider, model), profile.model);
	}
});

test("the example installed by setup specifies the same models and thinking levels as the defaults", async (t) => {
	const { dir } = await fixture(t);
	const example = readFileSync(join(import.meta.dirname, "../factory.example.json"), "utf8");
	writeFileSync(join(dir, "factory.json"), example);
	assert.deepEqual(loadConfig(dir).profiles, defaultProfiles);
});

test("a domain lead can manage its own changes but only the root can own a branch", async () => {
	const domain = defaultProfiles.domainLead;
	assert.deepEqual(allowedJobActions("run-1", domain), ["publish", "snapshot", "accept", "reject", "verify"]);
	assert.deepEqual(allowedJobActions("run-1", defaultProfiles.lead), allowedJobActions("run-1", domain));
	assert.ok(allowedJobActions(LEAD, domain).includes("finish"));
	const { profile } = resolveProfile(defaultProfiles, { profile: "domainLead", workspace: "read", objective: "Plan" });
	assert.deepEqual(allowedJobActions("run-1", profile), ["publish"]);
	assert.deepEqual(allowedWorkspaceTools(profile), ["read", "grep", "find", "ls"]);
	assert.ok(profile.capabilities.includes("delegate"));
});

test("only configured child profiles can be dispatched", async (t) => {
	const { factory, profiles } = await fixture(t);
	const scout = { profile: "scout", objective: "Inspect" };
	for (const override of [{ model: "other/vendor/model" }, { thinking: "max" }, { profile: LEAD }])
		await assert.rejects(factory.delegate(LEAD, { ...scout, ...override }), /overrides|reserved/);
	assert.equal(factory.state.runs.size, 0);
	profiles.scout.model = "other/vendor/model";
	assert.equal(resolveProfile(profiles, scout).profile.model, "other/vendor/model");
	assert.notEqual(profiles.scout.model, defaultProfiles.scout.model);
});

test("team delegation and the advertised roster use the same exceptions", async (t) => {
	const { factory, host, profiles } = await fixture(t);
	profiles.researcher = { ...profiles.scout, team: "Research", purpose: "Find sources" };
	profiles.writer = { ...profiles.scout, team: "Research" };
	profiles.domainLead.alsoCalls = ["researcher"];
	profiles.scout.team = "Engineering";
	host.execute = async (f, run) => {
		if (run.assignment.profile === "domainLead") {
			const guidance = childInstructions(run, profiles);
			assert.match(guidance, /- researcher: Find sources/);
			assert.doesNotMatch(guidance, /- writer:/);
			await assert.rejects(f.delegate(run.id, { profile: "writer", objective: "Draft" }), /another team/);
			for (const profile of ["researcher", "scout"])
				await f.delegate(run.id, { profile, objective: "Find references" });
			await f.collect(run.id);
		}
		return agentResult("completed", "Done");
	};
	await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Plan" });
	await factory.delegate(LEAD, { profile: "writer", objective: "Draft" });
	const results = await factory.collect(LEAD);
	for (const result of results) assert.equal(result.status, "completed", result.summary);
	assert.equal(factory.state.runs.size, 4);
});

test("a snapshot reviewer can verify, a read-only reviewer cannot run commands", async () => {
	const assignment = { profile: "reviewer", objective: "Review" };
	const reader = resolveProfile(defaultProfiles, assignment).profile;
	const reviewer = resolveProfile(defaultProfiles, { ...assignment, workspace: "snapshot" }).profile;
	assert.deepEqual(allowedJobActions("run-1", reader), ["publish"]);
	assert.ok(!allowedWorkspaceTools(reader).includes("bash"));
	assert.deepEqual(allowedJobActions("run-2", reviewer), ["publish", "verify"]);
	assert.ok(allowedWorkspaceTools(reviewer).includes("bash"));
	assert.ok(!allowedWorkspaceTools(reviewer).includes("write"));
});

test("a worker can publish, snapshot and verify but cannot select or integrate jobs", async (t) => {
	const { factory } = await fixture(t);
	await jobs.create(factory, { objective: "Check permissions" });
	const id = await factory.delegate(LEAD, { profile: "worker", objective: "code.txt" });
	const actions = allowedJobActions(id, factory.state.run(id).profile);
	const tool = jobTool(() => factory, id, actions);
	assert.deepEqual(tool.parameters.properties.action.enum, ["publish", "snapshot", "verify"]);
	assert.ok(!Object.keys(tool.parameters.properties).some((field) => field === "id" || field === "ids"));
	assert.throws(() => jobs.select(factory, id), /select is unavailable/);
	await assert.rejects(async () => jobs.accept(factory, id, "another"), /accept is unavailable/);
	await assert.rejects(async () => jobs.reject(factory, id, "another", "Reason"), /reject is unavailable/);
	await factory.collect(LEAD);
	await assert.rejects(jobs.verify(factory, id, "true"), /Assignment stopped/);
});

test("planning instructions respect read-only and non-delegating profiles", async (t) => {
	const { factory, profiles } = await fixture(t);
	const id = await factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Plan only" });
	const instructions = childInstructions(factory.state.run(id), profiles);
	assert.match(instructions, /publish it once as a plan/);
	assert.doesNotMatch(instructions, /before you accept it/);
	assert.doesNotMatch(instructions, /accept or reject direct patches/);
	await factory.collect(LEAD);

	profiles.lead.capabilities = [];
	const prompt = leadPrompt(profiles);
	assert.doesNotMatch(prompt, /job create|job verify|job finish|await_results/);
	assert.match(prompt, /Use inspect/);
	assert.doesNotMatch(prompt, /Your team|### Finishing/);
});

test("every role can ask its parent, and only delegating roles can answer", async (t) => {
	const { factory, profiles } = await fixture(t);
	for (const [name, profile] of Object.entries(profiles)) {
		const names = buildTools(() => factory, name === "lead" ? LEAD : "run-1", profile).map((tool) => tool.name);
		assert.ok(names.includes("ask"), name);
		assert.equal(names.includes("message"), profile.capabilities.includes("delegate"), name);
	}
	assert.match(leadPrompt(profiles), /Stay within what was asked and allowed/);
	await assert.rejects(factory.ask(LEAD, { question: "Root?" }), /user/);
});
