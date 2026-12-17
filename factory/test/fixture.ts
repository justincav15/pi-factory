// Shared test setup. Git and Pi history are real, while the default executor writes a predictable file.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type ExecResult, SessionManager, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { agentResult, FACTORY_ENTRY } from "../core/contracts.ts";
import { Factory, type FactoryHost } from "../core/factory.ts";
import { defaultProfiles } from "../core/profiles.ts";
import { SessionState } from "../core/state.ts";
import { git } from "../workspace/git.ts";

export function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "factory-test-"));
	const cwd = join(dir, "repo");
	mkdirSync(cwd);
	git(cwd, ["init", "-q"]);
	git(cwd, ["config", "user.name", "Factory Test"]);
	git(cwd, ["config", "user.email", "test@example.org"]);
	writeFileSync(join(cwd, "example.txt"), "original\n");
	git(cwd, ["add", "example.txt"]);
	git(cwd, ["commit", "-qm", "initial"]);
	const session = SessionManager.inMemory(cwd);
	const records: UsageRecord[] = [];
	const host: FactoryHost = {
		async execute(_factory, run) {
			if (run.assignment.workspace === "edit")
				writeFileSync(join(run.cwd, run.assignment.objective), `${run.id}  \n`);
			return agentResult("completed", "Done.");
		},
		verify: (cwd, command, signal) => run("bash", ["-o", "pipefail", "-c", command], cwd, signal),
		usage: (record) => {
			records.push(record);
			session.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
		},
	};
	const profiles = structuredClone(defaultProfiles);
	const replay = () =>
		new Factory(
			new SessionState(join(dir, "store"), session.getBranch(), (change) =>
				session.appendCustomEntry(FACTORY_ENTRY, change),
			),
			profiles,
			cwd,
			host,
		);
	const factory = replay();
	t.after(async () => {
		try {
			await factory.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	return { dir, cwd, factory, host, profiles, session, replay, records };
}

// Mirror Pi's exec result for verification commands without depending on its internals.
function run(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<ExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, signal, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			if (error.name !== "AbortError") reject(error);
		});
		child.on("close", (code, killSignal) => {
			const killed = Boolean(signal?.aborted || killSignal);
			resolve({ stdout, stderr, code: code ?? 143, killed, truncated: false });
		});
	});
}
