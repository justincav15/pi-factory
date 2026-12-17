// An isolated SQLite library. Any unexpected provider call or timer change fails the test.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Host } from "../src/host.ts";
import { Repository } from "../src/storage/repository.ts";

export function localHost(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-memory-boundary-"));
	const store = new Repository(home);
	t.after(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});
	const host: Host = {
		home,
		project: "one",
		session: "chat",
		store,
		validateModel: async () => {},
		complete: async () => assert.fail("Unexpected model call"),
		timer: () => assert.fail("Unexpected timer"),
		allowed: () => true,
	};
	return host;
}
