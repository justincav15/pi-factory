// Standalone Pi extension. A chat's setting survives resume and tree navigation, never /new.
import { resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { prepareEpisode, type Turn } from "./src/capture.ts";
import { command, parseChatArgs } from "./src/commands.ts";
import type { Host } from "./src/host.ts";
import { connectFactory, type LiveChat } from "./src/pi/factory.ts";
import { createHost, runWorker } from "./src/pi/runtime.ts";
import { piWorker } from "./src/pi/scheduler.ts";
import { indexText } from "./src/pi/sources.ts";
import { connectStrata } from "./src/pi/strata.ts";
import { type Lookup, memoryTools, toolNames } from "./src/pi/tools.ts";
import { primaryText } from "./src/recall.ts";

export default function memoryExtension(pi: ExtensionAPI) {
	// Factory can explicitly load a second copy of a package the user installed in plain Pi.
	// The event bus belongs to this Pi runtime, so another chat in the same process remains independent.
	let registered = false;
	pi.events.emit("pi-memory:registered", () => {
		registered = true;
	});
	if (registered) return;
	pi.events.on("pi-memory:registered", (acknowledge) => {
		if (typeof acknowledge === "function") acknowledge();
	});
	let host: Host | undefined;
	let live: LiveChat | undefined;
	// The lookup scope and pending evidence expire together at the end of a turn.
	let active: { turn: Turn; lookup: Lookup } | undefined;
	let hiddenTools: string[] = [];

	function enabled() {
		return Boolean(host?.session && host.store.enabled(host.project, host.session));
	}

	function closeChat() {
		live = undefined;
		active = undefined;
		host?.store.close();
		host = undefined;
	}

	function syncTools(ctx: ExtensionContext) {
		const tools = pi.getActiveTools();
		const on = enabled();
		const file = ctx.sessionManager.getSessionFile();
		live = host && on && file ? { host, file, cwd: ctx.cwd } : undefined;
		// Restore only tools this extension hid. Preserve Pi's --tools selection.
		if (on && hiddenTools.length) {
			pi.setActiveTools([...new Set([...tools, ...hiddenTools])]);
			hiddenTools = [];
		} else if (!on) {
			const visible = tools.filter((name) => toolNames.includes(name));
			if (visible.length) {
				hiddenTools = [...new Set([...hiddenTools, ...visible])];
				pi.setActiveTools(tools.filter((name) => !toolNames.includes(name)));
			}
		}
		if (ctx.mode === "tui") ctx.ui.setStatus("pi-memory", on ? undefined : "memory off");
	}

	pi.registerFlag("no-memory", {
		type: "boolean",
		description: "Turn memory off for this chat, including on resume.",
	});
	pi.registerFlag("memory-run-due", {
		type: "boolean",
		description: "Process due memory batches in a temporary worker session.",
	});
	for (const tool of memoryTools(() => (active && enabled() ? active.lookup : undefined))) pi.registerTool(tool);
	connectStrata(pi.events, () => (enabled() ? host : undefined));
	connectFactory(
		pi.events,
		() => (host && active && enabled() ? { host, turn: active.turn } : undefined),
		() => (live && enabled() ? live : undefined),
	);

	pi.on("session_start", async (event, ctx) => {
		closeChat();
		hiddenTools = [];
		const agentDir = resolve(getAgentDir());
		const registry = async () => ctx.modelRegistry;
		const worker =
			pi.getFlag("memory-run-due") === true && ctx.mode === "print" && !ctx.sessionManager.getSessionFile();
		if (worker) {
			try {
				await runWorker(agentDir, ctx.cwd, registry);
			} catch (error) {
				console.error(String(error));
				process.exitCode = 1;
			}
			return;
		}
		if (ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile()) {
			const session = ctx.sessionManager.getSessionId();
			host = createHost(agentDir, ctx.cwd, registry, piWorker(agentDir), session);
			if (event.reason === "startup" && pi.getFlag("no-memory") === true)
				host.store.setChat(host.project, session, false);
		}
		syncTools(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		active = undefined;
		syncTools(ctx);
	});
	pi.on("session_shutdown", closeChat);

	// Primary memory is part of every turn's system prompt. Lookups stay in the transcript until compaction.
	pi.on("before_agent_start", (_event, ctx) => {
		active = undefined;
		if (!host || !enabled()) return;
		const turn: Turn = { start: ctx.sessionManager.getLeafId(), checks: [], used: new Set() };
		const reader = { project: host.project };
		active = { turn, lookup: { host, reader, used: turn.used } };
	});
	pi.on("context_with_system", (event) => {
		if (!host || !active || !enabled()) return;
		const primary = primaryText(host, active.lookup.reader);
		const [head, ...rest] = event.messages;
		if (primary && head?.role === "system")
			return { messages: [{ ...head, sections: { ...head.sections, memory: primary } }, ...rest] };
	});
	pi.on("agent_settled", (event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		const finished = active?.turn;
		active = undefined;
		if (!host?.session || !finished || event.aborted || !file || !enabled()) return;
		const branch = ctx.sessionManager.getBranch();
		const episode = prepareEpisode(finished, branch, host.session, file, ctx.cwd);
		if (episode) host.store.capture(host.project, episode, indexText(episode, branch));
	});

	pi.registerCommand("memory", {
		description: "Manage this chat's memory. Use /memory on, off, status or help.",
		handler: async (args, ctx) => {
			if (!host) return report(ctx, "Memory is unavailable in untrusted or temporary chats.");
			const wasEnabled = enabled();
			try {
				const result = await command(host, parseChatArgs(args));
				if (wasEnabled !== enabled()) {
					active = undefined;
					syncTools(ctx);
				}
				report(ctx, result);
			} catch (error) {
				report(ctx, String(error), "error");
			}
		},
	});
}

function report(ctx: ExtensionContext, result: string, level: "info" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(result, level);
	else if (ctx.mode === "print") console.log(result);
	else console.error(result);
}
