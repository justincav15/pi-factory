// The CLI and slash commands must agree on permissions, explicit edits and timer settings.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { command, parseChatArgs } from "../src/commands.ts";
import { loadSettings } from "../src/config.ts";
import { localHost } from "./fixture.ts";

test("manual configuration and disabling a project never run a timer or a provider", async (t) => {
	const host = localHost(t);
	await command(host, ["configure", "provider/model", "4", "--manual"]);
	assert.deepEqual(loadSettings(host.home), {
		dreamModel: "provider/model",
		intervalHours: 4,
		primaryTokenBudget: 1500,
		scheduled: false,
	});
	await assert.rejects(command(host, ["configure", "provider/model", "0", "--manual"]), /interval/);
	await command(host, ["disable", "--project"]);
	await assert.rejects(command(host, ["core"]), /off/);
	await command(host, ["enable", "--project"]);
	assert.match(await command(host, ["dream"]), /No eligible/);
});

test("malformed configuration cannot start a timer, validate a provider or save settings", async (t) => {
	const host = localHost(t);
	let validations = 0;
	host.validateModel = async () => {
		validations++;
	};
	for (const args of [
		["provider/model", "--manul"],
		["--model", "provider/model", "--interval-hours"],
		["--model"],
		["provider/model", "6", "8"],
		["provider/model", "6", "--interval-hours", "1"],
	]) {
		await assert.rejects(command(host, ["configure", ...args]));
	}
	assert.equal(validations, 0);
	assert.equal(existsSync(join(host.home, "config.json")), false);
});

test("named CLI options match shorthand and timer failure leaves a manual model", async (t) => {
	const host = localHost(t);
	const args = ["configure", "--model", "provider/model", "--interval-hours", "3"];
	await command(host, [...args, "--manual"]);
	const manual = loadSettings(host.home);
	assert.equal(manual.intervalHours, 3);
	assert.equal(manual.scheduled, false);
	host.timer = () => {
		throw new Error("No systemd");
	};
	await assert.rejects(command(host, args), /No systemd/);
	assert.deepEqual(loadSettings(host.home), manual);
});

test("a project pause also covers commands without a chat, while a chat opt-out stays local", async (t) => {
	const host = localHost(t);
	const cli = { ...host, session: undefined };
	await command(host, ["remember", "route", "Private route"]);
	await command(host, ["off"]);
	assert.match(await command(cli, ["core"]), /Private route/);
	await command(cli, ["disable", "--project"]);
	for (const request of [["core"], ["show", "route"], ["dream"], ["forget", "route"]])
		await assert.rejects(command(cli, request), /off/);
	assert.match(await command(cli, ["status"]), /project off/);
	await command(cli, ["enable", "--project"]);
	await assert.rejects(command(host, ["core"]), /off/);
	assert.match(await command(cli, ["core"]), /Private route/);
});

test("typing a correction preserves significant whitespace and updates every view", async (t) => {
	const host = localHost(t);
	await command(host, parseChatArgs("remember route original"));
	await command(host, parseChatArgs("correct route Keep  two  spaces."));
	for (const args of [["core"], ["list"], ["show", "route"], ["search", "spaces"]]) {
		const output = await command(host, args);
		assert.match(output, /Keep {2}two {2}spaces/);
		assert.doesNotMatch(output, /original/);
	}
	assert.match(await command(host, ["history", "route"]), /original/);
});
