// Live work belongs to one enabled chat, independent of the lead's current turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { edit } from "../src/administration.ts";
import { type Turn, verificationEpisode } from "../src/capture.ts";
import { connectFactory, type LiveChat } from "../src/pi/factory.ts";
import { localHost } from "./fixture.ts";

test("late checks have their own evidence and live child recall expires on opt-out or chat change", (t) => {
	const host = localHost(t);
	const events = createEventBus();
	let chat: LiveChat | undefined = { host, file: "chat.jsonl", cwd: host.home };
	const turn: Turn = { start: null, checks: [], used: new Set() };
	let active = false;
	connectFactory(
		events,
		() => (active ? { host, turn } : undefined),
		() => chat,
	);
	edit(host.store, host.project, "remember", "deployment", "Release with violet markers.");
	let context: () => string = () => "";
	events.emit("factory:child", {
		live: true,
		objective: "Release deployment",
		scope: [],
		add: (_tools: unknown, text: () => string) => {
			context = text;
		},
	});
	assert.match(context(), /violet markers/);
	const op = { id: "op-a", job: "job-a", status: "queued" };
	events.emit("factory:operation", op);
	events.emit("factory:operation", { ...op, status: "running", ended: false });
	const check = { live: true, job: op.job, operation: op.id, command: "./check.sh", passed: true, entry: "leaf" };
	active = true;
	events.emit("factory:verification", check);
	assert.deepEqual(turn.checks, []);
	const expected = verificationEpisode(
		{ attempt: op.job, command: check.command, passed: true },
		"leaf",
		host.session!,
		chat.file,
		chat.cwd,
	)!;
	const episode = host.store.episode(host.project, expected.id);
	assert.deepEqual(episode?.checks, expected.checks);
	assert.equal(episode?.userText, undefined);
	assert.equal(episode?.first, "leaf");
	assert.match(context(), /violet markers/);
	events.emit("factory:verification", { job: "foreground", command: "npm test", passed: false });
	assert.equal(turn.checks.length, 1);
	const initial = chat;
	chat = undefined;
	assert.equal(context(), "");
	chat = { ...initial };
	assert.equal(context(), "");
	events.emit("factory:verification", { ...check, entry: "another" });
	const stale = verificationEpisode(expected.checks[0], "another", host.session!, chat.file, chat.cwd)!;
	assert.equal(host.store.episode(host.project, stale.id), undefined);
	assert.equal(
		verificationEpisode(
			{ ...expected.checks[0], command: "test password=abcdefghi" },
			"secret",
			host.session!,
			chat.file,
			chat.cwd,
		),
		undefined,
	);
});
