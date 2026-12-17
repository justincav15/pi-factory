// Check configured defaults, the effective role in each workspace, and the surface Pi advertises.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LEAD } from "../core/contracts.ts";
import * as jobs from "../core/jobs.ts";
import { allowedJobActions, allowedWorkspaceTools, resolveProfile } from "../core/permissions.ts";
import { defaultProfiles, loadProfiles } from "../core/profiles.ts";
import { childInstructions, leadPrompt } from "../pi/context.ts";
import { jobTool } from "../pi/job-tool.ts";
import { fixture } from "./fixture.ts";

test("profiles inherit from built-ins and reject invalid permissions", (t) => {
	const { dir } = fixture(t);
	const path = join(dir, "factory.json");
	writeFileSync(
		path,
		JSON.stringify({
			profiles: { docs: { extends: "scout", instructions: "Read docs." }, worker: { thinking: "high" } },
		}),
	);
	const profiles = loadProfiles(dir);
	assert.equal(profiles.docs.model, defaultProfiles.scout.model);
	assert.equal(profiles.worker.thinking, "high");
	profiles.docs.tools.length = 0;
	profiles.worker.capabilities.length = 0;
	assert.ok(defaultProfiles.scout.tools.includes("read"));
	assert.ok(defaultProfiles.worker.capabilities.includes("edit"));
	writeFileSync(path, JSON.stringify({ profiles: { docs: { extends: ["scout"] } } }));
	assert.throws(() => loadProfiles(dir), /extends/);
	writeFileSync(path, JSON.stringify({ profiles: { worker: { capabilities: ["fire"] } } }));
	assert.throws(() => loadProfiles(dir), /Invalid/);
});

test("the released catalog contains all default models", async (t) => {
	const { dir } = fixture(t);
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
	for (const profile of Object.values(defaultProfiles)) {
		const [provider, model] = profile.model.split("/");
		assert.ok(runtime.getModel(provider, model), profile.model);
	}
});

test("the example installed by setup specifies the same models and thinking levels as the defaults", (t) => {
	const { dir } = fixture(t);
	const example = readFileSync(join(import.meta.dirname, "../factory.example.json"), "utf8");
	writeFileSync(join(dir, "factory.json"), example);
	assert.deepEqual(loadProfiles(dir), defaultProfiles);
});

test("a domain lead can manage its own changes but only the root can own a branch", () => {
	const domain = defaultProfiles.domainLead;
	assert.deepEqual(allowedJobActions("run-1", domain), ["publish", "snapshot", "accept", "reject", "verify"]);
	assert.deepEqual(allowedJobActions("run-1", defaultProfiles.lead), allowedJobActions("run-1", domain));
	assert.ok(allowedJobActions(LEAD, domain).includes("finish"));
	const { profile } = resolveProfile(defaultProfiles, { profile: "domainLead", workspace: "read", objective: "Plan" });
	assert.deepEqual(allowedJobActions("run-1", profile), ["publish"]);
	assert.deepEqual(allowedWorkspaceTools(profile), ["read", "grep", "find", "ls"]);
	assert.ok(profile.capabilities.includes("delegate"));
});

test("a one-off model selection validates before launch and leaves profile defaults intact", (t) => {
	const { factory, profiles } = fixture(t);
	const scout = { profile: "scout", objective: "Inspect" };
	assert.throws(() => factory.delegate(LEAD, { ...scout, model: "unknown" }), /provider\/model/);
	assert.equal(factory.state.runs.size, 0);
	const { profile } = resolveProfile(profiles, { ...scout, model: "other/vendor/model", thinking: "high" });
	assert.equal(profile.model, "other/vendor/model");
	assert.equal(profile.thinking, "high");
	assert.deepEqual(profiles.scout, defaultProfiles.scout);
});

test("a snapshot reviewer can verify, a read-only reviewer cannot run commands", () => {
	const assignment = { profile: "reviewer", objective: "Review" };
	const reader = resolveProfile(defaultProfiles, assignment).profile;
	const reviewer = resolveProfile(defaultProfiles, { ...assignment, workspace: "snapshot" }).profile;
	assert.deepEqual(allowedJobActions("run-1", reader), []);
	assert.ok(!allowedWorkspaceTools(reader).includes("bash"));
	assert.deepEqual(allowedJobActions("run-2", reviewer), ["verify"]);
	assert.ok(allowedWorkspaceTools(reviewer).includes("bash"));
	assert.ok(!allowedWorkspaceTools(reviewer).includes("write"));
});

test("the worker's job schema exposes only verification and the core enforces the same limits", async (t) => {
	const { factory } = fixture(t);
	jobs.create(factory, { objective: "Check permissions" });
	const id = factory.delegate(LEAD, { profile: "worker", objective: "code.txt" });
	const actions = allowedJobActions(id, factory.state.run(id).profile);
	const tool = jobTool(() => factory, id, actions);
	assert.deepEqual(tool.parameters.properties.action.enum, ["verify"]);
	assert.deepEqual(Object.keys(tool.parameters.properties), ["action", "command"]);
	assert.throws(() => jobs.select(factory, id), /leave is unavailable/);
	assert.throws(() => jobs.select(factory, id, "unknown"), /select is unavailable/);
	assert.throws(() => jobs.snapshot(factory, id), /snapshot is unavailable/);
	assert.throws(() => jobs.accept(factory, id, "another"), /accept is unavailable/);
	assert.throws(() => jobs.reject(factory, id, "another", "Reason"), /reject is unavailable/);
	await factory.collect(LEAD);
	await assert.rejects(jobs.verify(factory, id, "true"), /Assignment stopped/);
});

test("planning instructions respect read-only and non-delegating profiles", async (t) => {
	const { factory, profiles } = fixture(t);
	const id = factory.delegate(LEAD, { profile: "domainLead", workspace: "read", objective: "Plan only" });
	const instructions = childInstructions(factory.state.run(id), profiles);
	assert.match(instructions, /publish a plan/);
	assert.doesNotMatch(instructions, /accept or reject direct patches/);
	await factory.collect(LEAD);

	profiles.lead.capabilities = [];
	const prompt = leadPrompt(profiles);
	assert.doesNotMatch(prompt, /job create|job verify|job finish|await_results/);
	assert.match(prompt, /Use inspect/);
});
