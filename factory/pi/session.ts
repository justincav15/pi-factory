// Bind one selected Pi branch to durable entries, live children, host effects and the terminal.
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type FactoryConfig, workspaceToolNames } from "../core/config.ts";
import { FACTORY_ENTRY } from "../core/contracts.ts";
import { Factory } from "../core/factory.ts";
import { SessionState } from "../core/state.ts";
import { continuation } from "../core/views.ts";
import { childRunner } from "./child-session.ts";
import { journal } from "./journal.ts";
import { showFinishedJob } from "./report.ts";
import { displayStatus } from "./terminal.ts";

export function startSession(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	agentDir: string,
	config: FactoryConfig,
	registered: ReadonlySet<string>,
) {
	const directory = join(agentDir, "factory", ctx.sessionManager.getSessionId());
	const finishedJobs = new Set<string>();
	let closed = false;
	let renderQueued = false;

	// SessionState calls this only for live writes. Replay cannot enqueue a report.
	const state = new SessionState(directory, journal(ctx.sessionManager.getBranch()), (change) => {
		pi.appendEntry(FACTORY_ENTRY, change);
		if (change.kind === "job") {
			if (change.value.commit) finishedJobs.add(change.value.id);
			else finishedJobs.delete(change.value.id);
		}
		queueStatus();
	});
	let restored = Boolean(state.jobs.size || state.runs.size || state.latest.size);
	const factory = new Factory(state, config, ctx.cwd, {
		execute: childRunner(
			agentDir,
			ctx.modelRegistry,
			ctx.isProjectTrusted(),
			(record) => {
				pi.appendUsage(record);
				queueStatus();
			},
			pi.events,
		),
		verify: (cwd, command, signal) =>
			pi.exec("bash", ["-o", "pipefail", "-c", command], {
				cwd,
				signal,
				timeout: config.verifyTimeoutMinutes * 60_000,
			}),
		onVerification: (result) => pi.events.emit("factory:verification", result),
	});

	// Pi's default tools must respect the lead profile. Leave other extensions' tools alone.
	const builtins = new Set([...workspaceToolNames, "powershell"]);
	const active = pi.getActiveTools();
	const filtered = active.filter((name) => !builtins.has(name) || registered.has(name));
	if (filtered.length !== active.length) pi.setActiveTools(filtered);
	displayStatus(ctx, state);

	return {
		factory,
		takeRestoredState() {
			if (!restored) return;
			restored = false;
			return {
				customType: "factory.state",
				content: `Restored factory state ${continuation(state)}`,
				display: false,
			};
		},
		async flushReports(current: ExtensionContext) {
			for (const id of finishedJobs) {
				finishedJobs.delete(id);
				await showFinishedJob(pi, current, state, id);
			}
		},
		async close() {
			closed = true;
			await factory.close();
		},
	};

	// Parallel runs can append several entries before the reducer finishes. Render once per tick.
	function queueStatus() {
		if (ctx.mode !== "tui" || renderQueued || closed) return;
		renderQueued = true;
		queueMicrotask(() => {
			renderQueued = false;
			if (!closed) displayStatus(ctx, state);
		});
	}
}
