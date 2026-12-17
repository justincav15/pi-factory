// The Pi SDK boundary. Children share a model runtime and each gets a separate session and tool set.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	calculateContextTokens,
	createAgentSession,
	DefaultResourceLoader,
	type EventBus,
	type ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { agentResult, type Run } from "../core/contracts.ts";
import type { Factory, FactoryHost, RunControl } from "../core/factory.ts";
import { brief, digest } from "../core/views.ts";
import { assignmentPrompt, childInstructions, projectMessages, type ResultSubmission, resultTool } from "./context.ts";
import { buildTools } from "./tools.ts";

export function childRunner(
	agentDir: string,
	registry: ModelRegistry,
	trusted: boolean,
	events?: EventBus,
): FactoryHost["execute"] {
	let shared: Promise<ModelRuntime> | undefined;
	return async (factory, run, control) => {
		control.signal.throwIfAborted();
		shared ??= ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
		});
		const runtime = await shared;
		const model = resolveModel(runtime, registry, run.profile.model);
		const submission = resultTool();
		const customTools = [...buildTools(() => factory, run.id, run.profile), submission.tool];
		const instructions = [childInstructions(run, factory.profiles)];
		// Allow explicit, bounded contributions without initializing the parent's extensions in a child.
		if (trusted)
			events?.emit("factory:child", {
				objective: run.assignment.objective,
				scope: run.assignment.scope ?? [],
				add(tools: ToolDefinition[], text: string) {
					customTools.push(...tools);
					if (text) instructions.push(text);
				},
			});
		const sessionManager = SessionManager.create(run.cwd, join(factory.state.directory, "traces", run.id));
		// Pi's default retry policy absorbs transient provider errors such as rate limits.
		const settingsManager = SettingsManager.inMemory();
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: run.cwd,
			agentDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: run.profile.thinking,
			sessionManager,
			tools: customTools.map((tool) => tool.name),
			customTools,
			resourceLoader: await resources(run, agentDir, settingsManager, trusted, instructions.join("\n\n")),
			settingsManager,
		});
		const abort = () => {
			void session.abort();
		};
		try {
			if (modelFallbackMessage || session.model?.provider !== model.provider || session.model.id !== model.id) {
				throw new Error(modelFallbackMessage ?? `Requested model was not selected: ${run.profile.model}`);
			}
			control.signal.throwIfAborted();
			control.signal.addEventListener("abort", abort, { once: true });
			control.steer = async (message) => {
				await session.steer(message);
			};
			factory.state.updateRun(run.id, { trace: session.sessionFile });
			recordUsage(session, factory, run);
			return await promptUntilSettled(session, factory, run, control, submission);
		} finally {
			control.signal.removeEventListener("abort", abort);
			session.dispose();
		}
	};
}

function resolveModel(runtime: ModelRuntime, registry: ModelRegistry, name: string) {
	const split = name.indexOf("/");
	const provider = name.slice(0, split);
	const native = registry.getRegisteredNativeProvider(provider);
	const config = registry.getRegisteredProviderConfig(provider);
	if (native && runtime.getRegisteredNativeProvider(provider) !== native) runtime.registerNativeProvider(native);
	else if (config && !runtime.getRegisteredProviderConfig(provider)) runtime.registerProvider(provider, config);
	const model = runtime.getModel(provider, name.slice(split + 1));
	if (!model) throw new Error(`Unknown model ${name}. Configure the exact provider/model in factory.json.`);
	return model;
}

async function promptUntilSettled(
	session: AgentSession,
	factory: Factory,
	run: Run,
	control: RunControl,
	submission: ResultSubmission,
) {
	let prompt = assignmentPrompt(factory.state, run);
	let reminded = false;
	for (;;) {
		control.signal.throwIfAborted();
		await session.prompt(prompt);
		control.signal.throwIfAborted();
		const last = session.messages.findLast((message) => message.role === "assistant");
		if (last?.stopReason === "error" || last?.stopReason === "aborted")
			throw new Error(last.errorMessage || last.stopReason);
		const results = await factory.collect(run.id, { signal: control.signal });
		// A result submitted before its own children were collected cannot reflect their work.
		const submitted = submission.take();
		if (results.length) {
			prompt = `Uncollected child results. Resolve these, then call submit_result.\n${digest(results)}`;
			continue;
		}
		if (submitted) return submitted;
		if (reminded) {
			const text = brief(session.getLastAssistantText() ?? "", 1200);
			return agentResult("blocked", `No result was submitted. Inspect the trace before using: ${text}`);
		}
		reminded = true;
		prompt = "Finish by calling submit_result with your status, summary, findings and unresolved questions.";
	}
}

// Only the root appends usage. Counting a domain lead's descendants again would double-charge them.
function recordUsage(session: AgentSession, factory: Factory, run: Run) {
	function account(usage: Usage, provider: string, model: string) {
		factory.state.addUsage(run.id, calculateContextTokens(usage), usage.cost.total);
		factory.host.usage({ kind: "subagent", note: run.id, provider, model, usage });
	}
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant")
			account(event.message.usage, event.message.provider, event.message.model);
		if (event.type === "compaction_end" && event.result?.usage && session.model)
			account(event.result.usage, session.model.provider, session.model.id);
	});
}

// Loading the user's extensions here would start another root factory inside every child.
async function resources(
	run: Run,
	agentDir: string,
	settingsManager: SettingsManager,
	trusted: boolean,
	instructions: string,
) {
	const file = join(run.cwd, "AGENTS.md");
	const agentsFiles = trusted && existsSync(file) ? [{ path: file, content: readFileSync(file, "utf8") }] : [];
	const loader = new DefaultResourceLoader({
		cwd: run.cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			(api) => {
				api.on("context", (event) => ({ messages: projectMessages(event.messages) }));
			},
		],
		agentsFilesOverride: () => ({ agentsFiles }),
		systemPromptOverride: () => instructions,
		appendSystemPromptOverride: () => [],
	});
	await loader.reload();
	return loader;
}
