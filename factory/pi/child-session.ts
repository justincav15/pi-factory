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
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { type AgentResult, agentResult, type Run } from "../core/contracts.ts";
import type { Factory, FactoryHost, RunControl } from "../core/factory.ts";
import { brief, digest } from "../core/views.ts";
import type { FactoryObserver } from "../index.ts";
import * as git from "../workspace/git.ts";
import { outsideScope } from "../workspace/scope.ts";
import { assignmentPrompt } from "./brief.ts";
import { childInstructions, projectMessages, type ResultSubmission, resultTool } from "./context.ts";
import { prompt as text } from "./prompts.ts";
import { researchTool } from "./research.ts";
import { buildTools } from "./tools.ts";

export function childRunner(
	agentDir: string,
	registry: ModelRegistry,
	trusted: boolean,
	usage: (record: UsageRecord) => void,
	events?: EventBus,
	compaction?: ReturnType<SettingsManager["getSettings"]>["compaction"],
	observe?: FactoryObserver["child"],
	observePrompt?: FactoryObserver["prompt"],
): FactoryHost["execute"] {
	let shared: Promise<ModelRuntime> | undefined;
	return async (factory, run, control) => {
		control.signal.throwIfAborted();
		// A failed start must not fail every later child in this session.
		shared ??= ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
		}).catch((error) => {
			shared = undefined;
			throw error;
		});
		const runtime = await shared;
		const model = resolveModel(runtime, registry, run.profile.model);
		// The lead's --api-key lives only in its own runtime. Children read auth.json, so pass the key on.
		if (registry.getProviderAuthStatus(model.provider).source === "runtime") {
			const key = await registry.getApiKeyForProvider(model.provider);
			if (key) await runtime.setRuntimeApiKey(model.provider, key);
		}
		const submission = resultTool(run.assignment.output);
		const customTools = [...buildTools(() => factory, run.id, run.profile), submission.tool];
		const research = researchTool(factory, run, trusted);
		if (research) customTools.push(research);
		const instructions = childInstructions(
			run,
			factory.profiles,
			trusted ? Object.keys(factory.config.researchSources ?? {}) : [],
		);
		const extra: (string | (() => string))[] = [];
		// Allow explicit, bounded contributions without initializing the parent's extensions in a child.
		if (trusted)
			events?.emit("factory:child", {
				live: factory.host.live,
				objective: run.assignment.objective,
				scope: run.assignment.scope ?? [],
				add(tools: ToolDefinition[], text: string | (() => string)) {
					customTools.push(...tools);
					if (text) extra.push(text);
				},
			});
		const sessionManager = SessionManager.create(run.cwd, join(factory.state.directory, "traces", run.id));
		// Pi's default retries absorb rate limits during wide fan-out before a failure reaches the parent.
		const settingsManager = SettingsManager.inMemory(compaction ? { compaction } : {});
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: run.cwd,
			agentDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: run.profile.thinking,
			sessionManager,
			tools: customTools.map((tool) => tool.name),
			customTools,
			resourceLoader: await resources(
				factory,
				run,
				agentDir,
				settingsManager,
				trusted,
				instructions,
				extra,
				observePrompt,
			),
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
			for (const message of control.steering.splice(0)) await session.steer(message);
			factory.state.updateRun(run.id, { trace: session.sessionFile });
			recordUsage(session, factory, run, usage);
			if (observe) session.subscribe((event) => observe(run.id, event));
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

// Questions and results from children are progress and always resolved. Repairs are capped:
// a missing result or an out-of-scope edit goes back to this child, not to the more expensive parent.
const repairs = 2;

async function promptUntilSettled(
	session: AgentSession,
	factory: Factory,
	run: Run,
	control: RunControl,
	submission: ResultSubmission,
) {
	let prompt = assignmentPrompt(factory.state, run);
	let attempts = 0;
	for (;;) {
		control.signal.throwIfAborted();
		await session.prompt(prompt);
		control.signal.throwIfAborted();
		const last = session.messages.findLast((message) => message.role === "assistant");
		if (last?.stopReason === "error" || last?.stopReason === "aborted")
			throw new Error(last.errorMessage || last.stopReason);
		const children = await factory.settle(run.id, control.signal);
		// A result submitted before its own children were resolved cannot reflect their work.
		const submitted = submission.take();
		if (children.length) {
			prompt = text("followups", "settle-child", { results: digest(children) });
			continue;
		}
		const problem = submitted && (await outOfScope(run, submitted));
		// A parent can steer while this child waits on its own children or the scope check. An idle session would
		// keep that text queued forever, so deliver it before accepting a result. Nothing awaits after this drain.
		const { steering, followUp } = session.clearQueue();
		const queued = [...steering, ...followUp];
		if (queued.length) {
			prompt = text("followups", "steered", { messages: queued.join("\n") });
			continue;
		}
		if (submitted) {
			// After the last repair, capturing the candidate rejects remaining out-of-scope changes.
			if (!problem || attempts >= repairs) return submitted;
			prompt = problem;
		} else {
			if (attempts >= repairs) {
				const reply = brief(session.getLastAssistantText() ?? "", 1200);
				return agentResult("failed", text("followups", "no-result", { text: reply }));
			}
			prompt = text("followups", "submit");
		}
		attempts++;
	}
}

async function outOfScope(run: Run, result: AgentResult) {
	if (result.status !== "completed" || !run.base || run.assignment.workspace !== "edit" || !run.assignment.scope)
		return;
	const paths = await git.diffPaths(run.cwd, run.base, await git.workingTree(run.cwd));
	const outside = outsideScope(run.assignment.scope, paths);
	if (outside.length) return text("followups", "out-of-scope", { paths: outside.join(", ") });
}

// Only the root appends usage. Counting a domain lead's descendants again would double-charge them.
function recordUsage(session: AgentSession, factory: Factory, run: Run, record: (usage: UsageRecord) => void) {
	function account(usage: Usage, provider: string, model: string) {
		factory.state.addUsage(run.id, calculateContextTokens(usage), usage.cost.total);
		record({ kind: "subagent", note: run.id, provider, model, usage });
	}
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant")
			account(event.message.usage, event.message.provider, event.message.model);
		if (event.type === "compaction_end" && event.result) {
			factory.state.updateRun(run.id, { compactions: (factory.state.run(run.id).compactions ?? 0) + 1 });
			if (event.result.usage && session.model) account(event.result.usage, session.model.provider, session.model.id);
		}
	});
}

// Loading the user's extensions here would start another root factory inside every child.
// In-memory settings keep package resolution from installing anything for a child.
async function resources(
	factory: Factory,
	run: Run,
	agentDir: string,
	settingsManager: SettingsManager,
	trusted: boolean,
	instructions: string,
	extra: (string | (() => string))[],
	observePrompt?: FactoryObserver["prompt"],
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
		// agentsFilesOverride supplies the only context file. Skip the directory walk it would discard.
		noContextFiles: true,
		extensionFactories: [
			(api) => {
				// Project contributed context only on outgoing requests, never into the saved trace.
				if (extra.length || observePrompt)
					api.on("context_with_system", (event) => {
						const primary = extra
							.map((item) => (typeof item === "function" ? item() : item))
							.filter(Boolean)
							.join("\n\n");
						const [head, ...rest] = event.messages;
						if (head?.role === "system")
							observePrompt?.(
								run.id,
								{ ...head, sections: { ...head.sections, ...(primary ? { factory_context: primary } : {}) } },
								agentsFiles,
							);
						if (!primary) return;
						if (head?.role === "system")
							return {
								messages: [{ ...head, sections: { ...head.sections, factory_context: primary } }, ...rest],
							};
					});
				api.on("session_compact", () => {
					const current = factory.state.run(run.id);
					const children = factory.state
						.children(run.id)
						.filter((r) => !r.delivered)
						.map((r) => r.id);
					api.sendMessage({
						customType: "factory.assignment",
						display: false,
						content: text("followups", "resume", {
							agents: children.length ? ` Agents you have not collected: ${children.join(", ")}.` : "",
							assignment: assignmentPrompt(factory.state, current),
						}),
					});
				});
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
