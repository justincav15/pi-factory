// Bind one selected Pi branch to durable entries, live children, host effects and the terminal.
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { type FactoryConfig, loadConfig, workspaceToolNames } from "../core/config.ts";
import { FACTORY_ENTRY, WORK_ENTRY } from "../core/contracts.ts";
import { Factory } from "../core/factory.ts";
import { SessionState } from "../core/state.ts";
import { continuation } from "../core/views.ts";
import type { FactoryObserver } from "../index.ts";
import { github } from "../workspace/github.ts";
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
	observe?: FactoryObserver,
) {
	const live = (ctx.mode === "tui" || ctx.mode === "rpc") && !pi.getFlag("factory-foreground");
	const directory = join(agentDir, "factory", ctx.sessionManager.getSessionId());
	const finishedJobs = new Set<string>();
	let closed = false;
	let renderQueued = false;

	// SessionState calls this only for live writes. Replay cannot enqueue a report.
	const state = new SessionState(directory, journal(ctx.sessionManager.getBranch()), (change) =>
		pi.appendEntry(
			change.kind === "work" || change.kind === "decision" || change.kind === "operation"
				? WORK_ENTRY
				: FACTORY_ENTRY,
			change,
		),
	);
	state.onObserverError = (error) => {
		if (ctx.hasUI) ctx.ui.notify(`Factory status update failed. Work continues. ${error}`, "warning");
	};
	const notices = live ? notifications(pi, state) : undefined;
	if (notices) state.subscribe(notices.changed);
	state.subscribe((change) => {
		if (live && !closed && (change.kind === "select" || (change.kind === "operation" && change.value.ended))) {
			void factory.cleanup.request();
		}
		if (live && change.kind === "operation") {
			const { id, job, status, ended } = change.value;
			pi.events.emit("factory:operation", { id, job, status, ended: ended !== undefined });
		}
		if (change.kind === "job") {
			if (change.value.commit && !["pending", "pushed", "checking"].includes(change.value.delivery?.stage ?? ""))
				finishedJobs.add(change.value.id);
			else finishedJobs.delete(change.value.id);
		}
		queueStatus();
	});
	let restored = Boolean(
		state.jobs.size || state.runs.size || state.latest.size || state.work.size || state.decisions.size,
	);
	const factory = new Factory(state, config, ctx.cwd, {
		live,
		delivery: live && ctx.isProjectTrusted() ? { current: () => loadConfig(agentDir), connect: github } : undefined,
		onCleanup: observe?.cleanup,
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
			observe?.child,
			observe?.prompt,
		),
		verify: (cwd, command, signal) =>
			runCommand(cwd, command, { signal, timeout: config.verifyTimeoutMinutes * 60_000 }),
		onVerification: (result) => {
			if (!live) return pi.events.emit("factory:verification", result);
			pi.events.emit("factory:verification", { ...result, live: true, entry: ctx.sessionManager.getLeafId() });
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
