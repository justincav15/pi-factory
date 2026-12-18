// Exercise the external scout adapter with in-memory responses and no network or credentials.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../core/config.ts";
import { agentResult, LEAD } from "../core/contracts.ts";
import { researchTool } from "../pi/research.ts";
import { fixture } from "./fixture.ts";

test("research is opt-in, scoped to trusted read-only scouts and saves bounded cited evidence", async (t) => {
	const { factory, host, dir } = await fixture(t);
	const config = (endpoint: string) => {
		writeFileSync(join(dir, "factory.json"), JSON.stringify({ researchSources: { docs: endpoint } }));
		return loadConfig(dir);
	};
	for (const url of [
		"http://docs.example/?q={query}",
		"https://{query}.example/",
		"https://name:password@docs.example/?q={query}",
		"https://docs.example/{query}",
		"https://docs.example/?q={query}&b={query}",
	])
		assert.throws(() => config(url));
	host.execute = async (f, run) => {
		assert.equal(researchTool(f, run, true), undefined);
		f.config.researchSources = config("https://docs.example/search?q={query}").researchSources;
		assert.equal(researchTool(f, run, false), undefined);
		assert.equal(researchTool(f, { ...run, profile: { ...run.profile, capabilities: [] } }, true), undefined);
		assert.ok(researchTool(f, { ...run, assignment: { ...run.assignment, profile: "librarian" } }, true));
		const tool = researchTool(f, run, true, async (url, init) => {
			assert.equal(url, "https://docs.example/search?q=one%26two%3Dthree");
			assert.equal(init?.redirect, "error");
			assert.equal(init?.credentials, "omit");
			return new Response("a".repeat(90000), { headers: { "Content-Type": "text/plain" } });
		})!;
		const invoke = (source: string) =>
			tool.execute("call", { source, query: "one&two=three" }, undefined, undefined, {} as ExtensionToolContext);
		await assert.rejects(invoke("other"), /Unknown/);
		const output = await invoke("docs");
		const text = output.content[0].type === "text" ? output.content[0].text : "";
		assert.ok(text.length < 6000 && text.includes("Inspect"), text.slice(0, 200));
		return agentResult("completed", "See evidence");
	};
	const id = await factory.delegate(LEAD, { profile: "scout", objective: "Research" });
	const [result] = await factory.collect(LEAD);
	assert.equal(result.status, "completed", result.summary);
	const ref = factory.state.artifactsOwnedBy(id).find((key) => factory.state.artifact(key).kind === "research")!;
	const evidence = JSON.parse(factory.state.readArtifact(ref));
	assert.equal(evidence.source, "docs");
	assert.match(evidence.url, /docs.example/);
	assert.equal(evidence.truncated, true);
	assert.equal(evidence.untrustedText.length, 65536);
});
