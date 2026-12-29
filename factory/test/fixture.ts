// Shared test setup. Git and Pi history are real, while the default executor writes a predictable file.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { SessionManager, type UsageRecord } from "@earendil-works/pi-coding-agent";
import {
	defaultProfiles,
	defaultVerifyTimeoutMinutes,
	defaultWorkflowLimits,
	type FactoryConfig,
	type WorkflowLimits,
} from "../core/config.ts";
import { agentResult, FACTORY_ENTRY } from "../core/contracts.ts";
import { type CommandResult, Factory, type FactoryHost } from "../core/factory.ts";
import { SessionState } from "../core/state.ts";
import { journal } from "../pi/journal.ts";
import { git } from "../workspace/git.ts";

export async function fixture(
	t: TestContext,
	shared: string[] = [],
	options: Pick<FactoryConfig, "maxConcurrentChildren" | "requiredChecks"> & {
		live?: boolean;
		workflowLimits?: Partial<WorkflowLimits>;
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "factory-test-"));
	const cwd = join(dir, "repo");
	mkdirSync(cwd);
	await git(cwd, ["init", "-q"]);
	await git(cwd, ["config", "user.name", "Factory Test"]);
	await git(cwd, ["config", "user.email", "test@example.org"]);
	writeFileSync(join(cwd, "example.txt"), "original\n");
	await git(cwd, ["add", "example.txt"]);
	await git(cwd, ["commit", "-qm", "initial"]);
	const session = SessionManager.inMemory(cwd);
	const records: UsageRecord[] = [];
	// Stands in for the Pi session's usage receipts, which replay reads after a crash.
	const recordUsage = (record: UsageRecord) => {
		records.push(record);
		session.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
	};
	const host: FactoryHost = {
		live: options.live,
		async execute(_factory, run) {
			if (run.assignment.workspace === "edit")
				writeFileSync(join(run.cwd, run.assignment.objective), `${run.id}  \n`);
			return agentResult("completed", "Done.");
		},
		verify: runCommand,
	};
	const config: FactoryConfig = {
		profiles: structuredClone(defaultProfiles),
		shared,
		verifyTimeoutMinutes: defaultVerifyTimeoutMinutes,
		...options,
		workflowLimits: { ...defaultWorkflowLimits, ...options.workflowLimits },
	};
	const { profiles } = config;
	const replay = () =>
		new Factory(
			new SessionState(join(dir, "store"), journal(session.getBranch()), (change) =>
				session.appendCustomEntry(FACTORY_ENTRY, change),
			),
			config,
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
	return { dir, cwd, factory, host, profiles, session, replay, records, recordUsage };
}

// Runs a check the way the Pi host does: bash with pipefail in the worktree.
function runCommand(cwd: string, command: string, signal?: AbortSignal): Promise<CommandResult> {
	return new Promise((resolve) => {
		execFile(
			"bash",
			["-o", "pipefail", "-c", command],
			{ cwd, signal, encoding: "utf8" },
			(error, stdout, stderr) => {
				const code = typeof error?.code === "number" ? error.code : error ? 1 : 0;
				resolve({ code, stdout, stderr, killed: Boolean(error?.killed || signal?.aborted), truncated: false });
			},
		);
	});
}
