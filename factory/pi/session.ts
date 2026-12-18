// Bind one selected Pi branch to durable entries, live children, host effects and the terminal.
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { type FactoryConfig, workspaceToolNames } from "../core/config.ts";
import { FACTORY_ENTRY, WORK_ENTRY } from "../core/contracts.ts";
import { Factory } from "../core/factory.ts";
import { SessionState } from "../core/state.ts";
import { continuation } from "../core/views.ts";
import { childRunner } from "./child-session.ts";
import { runCommand } from "./command.ts";
import { journal } from "./journal.ts";
import { notifications } from "./notifications.ts";
import { showFinishedJob } from "./report.ts";
import { displayStatus } from "./terminal.ts";

export function startSession(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	agentDir: string,
	config: FactoryConfig,
	registered: ReadonlySet<string>,
) {
	const live = (ctx.mode === "tui" || ctx.mode === "rpc") && !pi.getFlag("factory-foreground");
	const directory = join(agentDir, "factory", ctx.sessionManager.getSessionId());
	const finishedJobs = new Set<string>();
	let closed = false;
	let renderQueued = false;

	// SessionState calls this only for live writes. Replay cannot enqueue a report.
	const state = new SessionState(directory, journal(ctx.sessionManager.getBranch()), (change) => {
		pi.appendEntry(
			change.kind === "work" || change.kind === "decision" || change.kind === "operation"
				? WORK_ENTRY
				: FACTORY_ENTRY,
			change,
		);
		notices?.changed(change);
		if (live && change.kind === "operation" && change.value.status !== "running")
			pi.events.emit("factory:operation", {
				id: change.value.id,
				job: change.value.job,
				status: change.value.status,
			});
		if (change.kind === "job") {
			if (change.value.commit) finishedJobs.add(change.value.id);
			else finishedJobs.delete(change.value.id);
		}
		queueStatus();
	});
	const notices = live ? notifications(pi, state) : undefined;
	let restored = Boolean(
		state.jobs.size || state.runs.size || state.latest.size || state.work.size || state.decisions.size,
	);
	const factory = new Factory(state, config, ctx.cwd, {
		live,
		onJournalError: (error) =>
			ctx.ui.notify(
				`Factory stopped background operations after a journal failure. Inspect the task branch before retrying. ${error}`,
				"error",
			),
		execute: childRunner(
			agentDir,
			ctx.modelRegistry,
			ctx.isProjectTrusted(),
			(record) => {
				pi.appendUsage(record);
				queueStatus();
			},
			pi.events,
			ctx.isProjectTrusted() ? SettingsManager.create(ctx.cwd, agentDir).getSettings().compaction : undefined,
		),
		verify: (cwd, command, signal) =>
			runCommand(cwd, command, { signal, timeout: config.verifyTimeoutMinutes * 60_000 }),
		onVerification: (result) => {
			if (!live) return pi.events.emit("factory:verification", result);
			const op = [...state.operations.values()].find((o) => o.job === result.job && o.status === "running");
			pi.events.emit("factory:verification", {
				...result,
				live: true,
				operation: op?.id,
				entry: ctx.sessionManager.getLeafId(),
			});
		},
	});

	// Pi's default tools must respect the lead profile. Leave other extensions' tools alone.
	const builtins = new Set([...workspaceToolNames, "powershell"]);
	const active = pi.getActiveTools();
	const hidden = new Set(live ? ["bash", "powershell", "write", "edit"] : ["work"]);
	const filtered = active.filter((name) => !hidden.has(name) && (!builtins.has(name) || registered.has(name)));
	if (filtered.length !== active.length) pi.setActiveTools(filtered);
	displayStatus(ctx, state);

	return {
		factory,
		live,
		notices,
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
			notices?.close();
			await factory.close();
		},
	};

	// Parallel runs can append several entries before the reducer finishes. Render once per tick.
	function queueStatus() {
		if ((ctx.mode !== "tui" && ctx.mode !== "rpc") || renderQueued || closed) return;
		renderQueued = true;
		queueMicrotask(() => {
			renderQueued = false;
			if (!closed) displayStatus(ctx, state);
		});
	}
}
