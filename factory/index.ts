// Pi owns the event loop. A new session or branch gets a fresh Factory and its own report queue.

import { resolve } from "node:path";
import type { SystemMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./core/config.ts";
import { LEAD } from "./core/contracts.ts";
import type { Factory } from "./core/factory.ts";
import { continuation, digest } from "./core/views.ts";
import { leadIdentity, leadPrompt, projectMessages } from "./pi/context.ts";
import { personalInstructions } from "./pi/instructions.ts";
import { prompt } from "./pi/prompts.ts";
import { startSession } from "./pi/session.ts";
import { registerCommands } from "./pi/terminal.ts";
import { buildTools } from "./pi/tools.ts";

// Escape in the legacy encoding or the kitty keyboard protocol.
const ESCAPE = /^\x1b(?:\[27(?:;1(?::\d)?)?u)?$/;

export default function factoryExtension(pi: ExtensionAPI) {
	registerFactory(pi);
}

export interface FactoryObserver {
	connect: (factory: Factory, pi: ExtensionAPI) => void;
	child: (id: string, event: AgentSessionEvent) => void;
	prompt?: (id: string, head: SystemMessage, files: { path: string; content: string }[]) => void;
	cleanup?: () => void;
}

export function registerFactory(pi: ExtensionAPI, observer?: FactoryObserver) {
	pi.registerFlag("factory-foreground", {
		type: "boolean",
		description: "Drain all work before the lead settles (legacy TUI and RPC).",
	});
	const agentDir = resolve(getAgentDir());
	const config = loadConfig(agentDir);
	const { profiles } = config;
	let session: ReturnType<typeof startSession>;

	// Pi registers tools once. Resolve the current branch when a tool is actually called.
	const getFactory = () => session.factory;
	const tools = buildTools(getFactory, LEAD, profiles.lead);
	const registered = new Set(tools.map((tool) => tool.name));
	for (const tool of tools) pi.registerTool(tool);
	registerCommands(pi, agentDir, getFactory);

	pi.on("session_start", (_event, ctx) => {
		session = startSession(pi, ctx, agentDir, config, registered, observer);
		observer?.connect(session.factory, pi);
	});
	pi.on("session_shutdown", async () => {
		await session?.close();
	});
	pi.on("agent_start", () => {
		session.factory.cleanup.started();
		session.notices?.started();
	});
	pi.on("message_end", (event) => {
		if (event.message.role === "custom" && event.message.customType === "factory.results")
			session.notices?.delivered(event.message.details);
	});
	pi.on("session_before_tree", (_event, ctx) => {
		if (!session.factory.runningCount) return;
		if (ctx.hasUI)
			ctx.ui.notify(
				"Wait for running factory assignments or cancel them before navigating the session tree.",
				"warning",
			);
		return { cancel: true };
	});
	pi.on("session_tree", async (_event, ctx) => {
		await session.close();
		session = startSession(pi, ctx, agentDir, config, registered, observer);
		observer?.connect(session.factory, pi);
	});

	pi.on("before_agent_start", (event, ctx) => {
		leadIdentity(event.systemPromptOptions, registered);
		event.systemPromptOptions.sections.factory = leadPrompt(
			profiles,
			session.live,
			ctx.isProjectTrusted() ? Object.keys(config.researchSources ?? {}) : [],
		);
		if (ctx.isProjectTrusted()) {
			const personal = personalInstructions(agentDir).text;
			if (personal) event.systemPromptOptions.sections.factory_personal = personal;
		}
		return { message: session.takeRestoredState() };
	});
	// Keep the projected prefix stable as new messages arrive.
	pi.on("context", (event) => ({ messages: projectMessages(event.messages) }));
	pi.on("session_compact", () => {
		pi.sendMessage({
			customType: "factory.state",
			content: prompt("followups", "compaction", { state: continuation(session.factory.state) }),
			display: false,
		});
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (session.live) return;
		if (event.outcome !== "completed") {
			await session.factory.cancelChildren(LEAD);
			return;
		}
		// Pi has no run signal at this boundary. Watch for the default interrupt key while children finish.
		const interrupt = new AbortController();
		const unsubscribe = ctx.hasUI
			? ctx.ui.onTerminalInput((data) => {
					if (ESCAPE.test(data)) interrupt.abort();
					return undefined;
				})
			: undefined;
		let results: Awaited<ReturnType<typeof session.factory.settle>>;
		try {
			results = await session.factory.settle(LEAD, interrupt.signal);
		} catch (error) {
			if (!interrupt.signal.aborted) throw error;
			await session.factory.cancelChildren(LEAD);
			return;
		} finally {
			unsubscribe?.();
		}
		if (!results.length) return;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "factory.results",
					display: false,
					content: prompt("followups", "settle-lead", { results: digest(results) }),
				},
			],
			continue: true,
		};
	});
	// The final reply's usage is available only after the agent settles.
	// An aborted run skips agent_before_settle, so stop its children here.
	pi.on("agent_settled", async (event, ctx) => {
		session.notices?.settled();
		if (event.aborted && !session.live) await session.factory.cancelChildren(LEAD);
		await session.flushReports(ctx);
		void session.factory.cleanup.settled();
	});
}
