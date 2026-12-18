// Pi owns the event loop. A new session or branch gets a fresh Factory and its own report queue.
import { resolve } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./core/config.ts";
import { LEAD } from "./core/contracts.ts";
import { continuation, digest } from "./core/views.ts";
import { leadPrompt, projectMessages } from "./pi/context.ts";
import { startSession } from "./pi/session.ts";
import { registerCommands } from "./pi/terminal.ts";
import { buildTools } from "./pi/tools.ts";

export default function factoryExtension(pi: ExtensionAPI) {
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
		session = startSession(pi, ctx, agentDir, config, registered);
	});
	pi.on("session_shutdown", async () => {
		await session?.close();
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
		session = startSession(pi, ctx, agentDir, config, registered);
	});

	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections.factory = leadPrompt(profiles);
		return { message: session.takeRestoredState() };
	});
	// The lead is the most expensive context. Keep only its last few turns of large output in full.
	pi.on("context", (event) => ({ messages: projectMessages(event.messages, 3) }));
	pi.on("session_compact", () => {
		pi.sendMessage({
			customType: "factory.state",
			content: `After compaction, inspect exact evidence as needed. ${continuation(session.factory.state)}`,
			display: false,
		});
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") {
			await session.factory.cancelChildren(LEAD);
			return;
		}
		const results = await session.factory.settle(LEAD, ctx.signal);
		if (!results.length) return;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "factory.results",
					display: false,
					content: `Child questions or uncollected results. Answer waiting children with message, forward with ask, then resolve results before finishing.\n${digest(results)}`,
				},
			],
			continue: true,
		};
	});
	// The final reply's usage is available only after the agent settles.
	pi.on("agent_settled", (_event, ctx) => session.flushReports(ctx));
}
