// Own one live Pi session at a time and route operator actions through the existing Factory.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type AgentSessionEvent,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionAPI,
	type ExtensionFactory,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../core/config.ts";
import { LEAD } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { exportMetrics } from "../core/report.ts";
import { registerFactory } from "../index.ts";
import { saveInstructions } from "../pi/instructions.ts";
import { measureLead } from "../pi/report.ts";
import { answerDecision } from "../pi/terminal.ts";
import { projectOrigin } from "../workspace/remote.ts";
import { contextView, memoryRequest, type Observation, observation } from "./context.ts";
import { artifact, type Line, preview, snapshot, trace, transcript } from "./projection.ts";
import { saveSettings, settings } from "./settings.ts";

type Options = { cwd: string; notify: () => void; extension?: ExtensionFactory; noMemory?: boolean };
export async function openWorkspace(options: Options, file?: string) {
	const { cwd, notify } = options;
	const agentDir = resolve(getAgentDir());
	const live = new Map<string, Line>();
	let factory!: Factory;
	let pi!: ExtensionAPI;
	let trustedProject = false;
	const observed = new Map<string, Observation>();
	let error: string | undefined;
	function observe(id: string, event: AgentSessionEvent) {
		if (event.type === "message_start") live.delete(id);
		const line = preview(event, live.get(id));
		if (line) live.set(id, line);
		if (
			line ||
			event.type === "agent_start" ||
			event.type === "agent_settled" ||
			event.type === "message_end" ||
			event.type === "queue_update" ||
			event.type === "entry_appended"
		)
			notify();
	}
	const manager = file ? SessionManager.open(file) : SessionManager.create(cwd);
	const config = loadConfig(agentDir);
	const { lead } = config.profiles;
	const runtime = await createAgentSessionRuntime(
		async ({ sessionManager, sessionStartEvent }) => {
			const modelRuntime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
				allowModelNetwork: false,
			});
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
			const trusted =
				new ProjectTrustStore(agentDir).get(cwd) ??
				(!hasTrustRequiringProjectResources(cwd) || settingsManager.getDefaultProjectTrust() === "always");
			settingsManager.setProjectTrusted(trusted);
			trustedProject = trusted;
			const memory = resolve(import.meta.dirname, "../../pi-memory/index.ts");
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				settingsManager,
				modelRuntime,
				extensionFlagValues: options.noMemory ? new Map([["no-memory", true]]) : undefined,
				resourceLoaderReloadOptions: { resolveProjectTrust: async () => trusted },
				resourceLoaderOptions: {
					additionalExtensionPaths: existsSync(memory) ? [memory] : [],
					extensionFactories: [
						(api) =>
							registerFactory(api, {
								connect(f, extension) {
									factory = f;
									pi = extension;
									factory.state.subscribe(notify);
									observed.clear();
								},
								cleanup: notify,
								prompt(id, head, files) {
									observed.set(id, observation(head, files));
									// Keep a bounded in-memory view even for long-running factories.
									if (observed.size > 128) {
										const oldest = [...observed.keys()].find(
											(k) => k !== LEAD && factory.state.runs.get(k)?.result,
										);
										if (oldest) observed.delete(oldest);
									}
								},
								child: observe,
							}),
						...(options.extension ? [options.extension] : []),
						(api) =>
							api.on("context_with_system", (event) => {
								const head = event.messages[0];
								if (head?.role === "system")
									observed.set(LEAD, observation(head, session.resourceLoader.getAgentsFiles().agentsFiles));
							}),
					],
				},
			});
			const split = lead.model.indexOf("/");
			const model = modelRuntime.getModel(lead.model.slice(0, split), lead.model.slice(split + 1));
			if (!model) throw new Error(`Unknown lead model ${lead.model}. Check factory.json.`);
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model,
				thinkingLevel: lead.thinking,
			});
			if (
				result.modelFallbackMessage ||
				result.session.model?.id !== model.id ||
				result.session.model.provider !== model.provider
			) {
				result.session.dispose();
				throw new Error(result.modelFallbackMessage ?? "Configured lead model is unavailable.");
			}
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd, agentDir, sessionManager: manager },
	);
	const { session } = runtime;
	try {
		await session.bindExtensions({
			mode: "rpc",
			onError: (e) => {
				error = e.error;
				notify();
			},
		});
		if (!factory?.tracksWork) throw new Error(error ?? "Could not start the live Factory extension.");
	} catch (e) {
		await runtime.dispose();
		throw e;
	}
	const unsubscribe = session.subscribe((event) => observe(LEAD, event));
	const id = session.sessionId;
	const initial = session.systemPrompt;
	const submitting = new Set<{ text: string }>();
	const failures: { text: string; error: string }[] = [];
	function prompt(text: string, followUp: boolean) {
		error = undefined;
		const request = { text };
		submitting.add(request);
		notify();
		void session
			.prompt(text, {
				streamingBehavior: followUp ? "followUp" : "steer",
				expandPromptTemplates: false,
				preflightResult() {
					submitting.delete(request);
					notify();
				},
			})
			.catch((e) => {
				error = String(e);
				if (submitting.has(request)) {
					failures.push({ text, error });
					if (failures.length > 10) failures.shift();
				}
			})
			.finally(() => {
				submitting.delete(request);
				notify();
			});
	}
	async function project() {
		if (!trustedProject) return;
		const root = await factory.repositoryRoot();
		const origin = await projectOrigin(root);
		if (origin) return { root, ...origin };
	}
	const busy = () => !!submitting.size || !session.isIdle;
	return {
		id,
		busy: () => busy() || !!factory.runningCount,
		state: () =>
			snapshot(factory, manager.getBranch(), id, cwd, busy(), live, error, [
				...failures.map(({ text, error }) => ({ text, status: "Failed", error })),
				...session.getSteeringMessages().map((text) => ({ text, status: "Queued for next turn" })),
				...session.getFollowUpMessages().map((text) => ({ text, status: "Queued as follow-up" })),
				...[...submitting].map(({ text }) => ({ text, status: "Sending" })),
			]),
		metrics: () => {
			const now = Date.now();
			return exportMetrics(factory.state, measureLead(manager.getBranch(), undefined, now, factory.state), now);
		},
		artifact: (key: string) => artifact(factory, key),
		trace: (key: string) => (key === LEAD ? transcript(manager.getBranch()) : trace(factory, key)),
		settings: async () => settings(agentDir, session.modelRuntime, await project()),
		context: (key: string, previous: boolean) =>
			contextView(factory, session, pi, agentDir, trustedProject, initial, observed, key, previous),
		strata: (request: object) => memoryRequest(pi, request),
		instructions: (revision: string, text: string) => {
			if (!trustedProject) throw new Error("Personal instructions require a trusted project.");
			return saveInstructions(agentDir, revision, text);
		},
		save: async (body: Parameters<typeof saveSettings>[1]) =>
			saveSettings(agentDir, body, session.modelRuntime, await project()),
		async command(action: string, key: string, text: string) {
			if (["prompt", "steer", "followUp", "message", "answer"].includes(action) && !text.trim())
				throw new Error("Enter a message.");
			switch (action) {
				case "prompt":
				case "steer":
				case "followUp":
					return prompt(text, action === "followUp");
				case "answer":
					return answerDecision(factory, pi, key, text);
				case "message":
					return factory.message(LEAD, key, text);
				case "cancel":
					return factory.cancelTarget(LEAD, key);
				case "abort":
					return session.abort();
				default:
					throw new Error("Unknown action.");
			}
		},
		async close() {
			unsubscribe();
			await runtime.dispose();
		},
	};
}

export async function sessions(cwd: string) {
	return (await SessionManager.list(cwd))
		.filter((info) => info.cwd === cwd)
		.map(({ id, name, firstMessage, modified, path }) => ({
			id,
			name: name || firstMessage.slice(0, 100) || "Untitled session",
			modified,
			path,
		}));
}
