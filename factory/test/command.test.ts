// Verification commands stop with everything they started.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runCommand } from "../pi/command.ts";

test("a timeout stops the command's descendants, not only the shell", { timeout: 20000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "factory-command-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// The grandchild writes a file after the timeout unless the whole group is stopped.
	const result = await runCommand(dir, "bash -c 'sleep 2; touch late' & wait", { timeout: 300 });
	assert.equal(result.killed, true);
	await sleep(2500);
	assert.ok(!existsSync(join(dir, "late")));
});

test("output, exit codes and aborts are reported", async () => {
	const ok = await runCommand(tmpdir(), "echo out; echo err >&2; exit 3");
	assert.deepEqual(ok, { code: 3, stdout: "out\n", stderr: "err\n", killed: false, truncated: false });
	assert.equal((await runCommand(tmpdir(), "false | true")).code, 1);
	const controller = new AbortController();
	const pending = runCommand(tmpdir(), "sleep 30", { signal: controller.signal });
	controller.abort();
	assert.equal((await pending).killed, true);
});
