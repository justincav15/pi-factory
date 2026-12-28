// Offline source, permission and operator revision tests against an isolated SQLite library and Pi files.
import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { type ExtensionToolContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { edit } from "../src/administration.ts";
import { prepareEpisode } from "../src/capture.ts";
import { projectKey } from "../src/config.ts";
import { readSource, sources, sourceText } from "../src/pi/sources.ts";
import { strata } from "../src/pi/strata.ts";
import { memoryTools } from "../src/pi/tools.ts";
import { readText } from "../src/recall.ts";
import { Repository } from "../src/storage/repository.ts";
import { localHost } from "./fixture.ts";

function setup(t: TestContext) {
	const host = localHost(t);
	const chat = SessionManager.create(host.home, join(host.home, "sessions"));
	const project = projectKey(host.home);
	host.project = project;
	host.session = chat.getSessionId();
	const start = chat.appendMessage({ role: "user", content: "uncapturedhistory", timestamp: 1 });
	chat.appendMessage({
		role: "user",
		content: `${"ordinary ".repeat(650)}tailkeyword password=secretmarker`,
		timestamp: 2,
	});
	chat.appendMessage({
		role: "toolResult",
		toolCallId: "t",
		toolName: "read",
		content: [{ type: "text", text: "tooloutputmarker" }],
		timestamp: 3,
		isError: false,
	});
	const assistant = fauxAssistantMessage("Successful reply");
	assistant.content.unshift({ type: "thinking", thinking: "hiddenmarker" });
	chat.appendMessage(assistant);
	const file = chat.getSessionFile()!;
	const episode = prepareEpisode(
		{ start, checks: [], used: new Set() },
		chat.getBranch(),
		host.session,
		file,
		host.home,
	)!;
	chat.appendMessage({ role: "user", content: "laterhistory", timestamp: 4 });
	chat.appendMessage(fauxAssistantMessage("Later reply"));
	// Pre-upgrade captures have only bounded excerpts. A search can index just these known ranges.
	assert.equal(host.store.capture(project, episode), true);
	return { host, chat, episode, project, file, store: host.store };
}

test("lazy source search reaches complete visible turns, preserves redaction and restricts child tools", async (t) => {
	const { host, project, episode, store } = setup(t);
	assert.doesNotMatch(episode.text, /tailkeyword/);
	const hits = sources(host, "tailkeyword");
	assert.deepEqual(
		hits.map((r) => r.id),
		[episode.id],
	);
	assert.equal(store.unindexed(project).length, 0);
	const source = readSource(host, episode.id)!;
	assert.equal(source.messages.length, 2);
	assert.match(source.messages[0].text, /tailkeyword password=\[redacted\]/);
	assert.equal(source.messages[1].text, "Successful reply");
	for (const term of ["uncapturedhistory", "laterhistory", "hiddenmarker", "tooloutputmarker", "secretmarker"]) {
		assert.equal(sources(host, term).length, 0);
		assert.ok(!JSON.stringify(source).includes(term));
	}
	const key = episode.id.replace("episode/", "source/");
	const first = sourceText(host, key);
	assert.match(first, /Continue at offset 4000/);
	assert.doesNotMatch(first, /tailkeyword/);
	assert.match(sourceText(host, key, 4000), /tailkeyword/);
	const query = async (child: boolean) => {
		const tools = memoryTools(
			() => ({ host, reader: { project, childIds: child ? new Set(["guide"]) : undefined }, used: new Set() }),
			child,
		);
		const ask = async (index: number, params: object) => {
			const result = await tools[index].execute(
				"id",
				params as never,
				undefined,
				undefined,
				{} as ExtensionToolContext,
			);
			return JSON.stringify(result.content);
		};
		return [await ask(0, { query: "tailkeyword", sources: true }), await ask(1, { id: key, offset: 4000 })];
	};
	const [search, read] = await query(false);
	assert.match(search, /source\//);
	assert.match(read, /tailkeyword/);
	assert.doesNotMatch((await query(true)).join(""), /source\/|tailkeyword/);
	assert.equal(readSource({ ...host, project: "other" }, episode.id), undefined);
	assert.equal(readSource({ ...host, allowed: () => false }, episode.id), undefined);
	assert.equal(readSource(host, episode.file), undefined);
	store.setChat(project, episode.session, false);
	assert.equal(store.episode(project, episode.id), undefined);
	assert.deepEqual(sources(host, "tailkeyword"), []);
	assert.equal(readSource(host, episode.id), undefined);
});

test("unavailable files, mismatched sessions and broken parent chains never expose neighboring turns", (t) => {
	const { host, episode, file } = setup(t);
	const raw = readFileSync(file, "utf8");
	const rows = raw
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	rows[0].id = "another-session";
	writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
	assert.equal(readSource(host, episode.id), undefined);
	rows[0].id = episode.session;
	rows.find((row) => row.id === episode.last).parentId = null;
	writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
	assert.equal(readSource(host, episode.id), undefined);
	writeFileSync(file, raw);
	assert.equal(readSource(host, episode.id)?.messages.length, 2);
	unlinkSync(file);
	assert.equal(readSource(host, episode.id), undefined);
	assert.deepEqual(sources(host, "tailkeyword"), []);
});

test("operator changes are revision checked, cite exact project evidence and honor forget", (t) => {
	const { host, episode, project, store } = setup(t);
	const id = "guide";
	store.write(() => {
		store.save({
			id,
			scope: project,
			revision: 1,
			summary: "File imports",
			knowledge: { kind: "topic", facts: ["Use the upload queue."] },
			status: "published",
			evidence: [episode.id],
			approved: false,
			basis: "user",
			updated: Date.now(),
		});
		store.prioritize(project, [id]);
	});
	const read = () => readText(store, { project }, id, new Set());
	assert.match(read(), /Sources · source\//);
	assert.doesNotMatch(readText(store, { project, childIds: new Set([id]) }, id, new Set()), /source\/|episode\//);
	const projected = strata(host, { section: "context" });
	assert.match(projected.primary ?? "", /upload queue/);
	assert.equal(projected.selected?.[0].id, id);
	const change = (operation: string, revision: number, text = "") =>
		strata(host, { section: "edit", id, operation, revision, text });
	assert.throws(() => change("correct", 1, " "), /Enter a fact/);
	change("approve", 1);
	assert.throws(() => change("retire", 1), /changed elsewhere/);
	change("correct", 2, "Use batch validation.");
	assert.match(read(), /batch validation/);
	change("retire", 3);
	assert.doesNotMatch(read(), /batch validation/);
	change("rollback", 4, "1");
	const history = strata(host, { section: "topics", id }).history;
	assert.equal(history?.length, 5);
	assert.deepEqual(history?.[0].evidence, [episode.id]);
	assert.match(read(), /upload queue/);
	assert.equal(sources(host, "tailkeyword").length, 1);
	edit(store, project, "forget", id, "");
	assert.equal(readSource(host, episode.id), undefined);
	assert.deepEqual(sources(host, "tailkeyword"), []);
	assert.equal(store.capture(project, episode), false);
});

test("upgrading a v1 library preserves its existing evidence, revisions and child context limits", (t) => {
	const { host, project, store, episode } = setup(t);
	edit(store, project, "remember", "imports", "Check imports with violet files.");
	edit(store, project, "remember", "personal/violet", "My private preference for violet.");
	// Remove the v2-only objects to reproduce a v1 file while preserving all legacy rows.
	const db = new DatabaseSync(join(host.home, "memory.sqlite"));
	db.exec("DROP TRIGGER clear_source; DROP TABLE source_search; DROP TABLE source_keys; PRAGMA user_version=1;");
	db.close();
	const upgraded = new Repository(host.home);
	try {
		const active = { ...host, store: upgraded };
		assert.equal(upgraded.current(project, "imports")?.revision, 1);
		assert.deepEqual(upgraded.episode(project, episode.id), episode);
		assert.equal(sources(active, "tailkeyword")[0]?.id, episode.id);
		const lead = strata(active, { section: "context" });
		assert.match(lead.primary ?? "", /private preference/);
		const child = strata(active, { section: "context", assignment: { objective: "Inspect imports", scope: [] } });
		assert.equal(child.budget, 192);
		assert.match(child.primary ?? "", /Check imports/);
		assert.doesNotMatch(JSON.stringify(child), /private preference/);
	} finally {
		upgraded.close();
	}
});
