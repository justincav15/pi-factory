// Configuration belongs to the launching user. Load profile defaults, user overrides and shared paths here.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const readTools = ["read", "grep", "find", "ls"];
export const workspaceToolNames = [...readTools, "edit", "write", "bash"];
const capabilities = ["delegate", "edit", "verify"] as const;
export type Capability = (typeof capabilities)[number];

export interface AgentProfile {
	model: string;
	thinking: ThinkingLevel;
	instructions: string;
	tools: string[];
	capabilities: Capability[];
}

export type Profiles = Record<string, AgentProfile>;

export interface FactoryConfig {
	profiles: Profiles;
	maxConcurrentChildren?: number;
	/** A verification command that runs longer is killed and fails. */
	verifyTimeoutMinutes: number;
	/** Exact commands keyed by canonical original checkout root, never loaded from the project. */
	requiredChecks?: Record<string, string>;
	/** Ignored repository paths, as globs, linked from the original checkout into every worktree. */
	shared: string[];
}

export const defaultProfiles: Profiles = {
	lead: {
		model: "openai/gpt-6.3-astra",
		thinking: "high",
		tools: [...workspaceToolNames],
		capabilities: [...capabilities],
		instructions:
			"Own the user's outcome. Resolve design questions and favor parallel workers for substantial implementation. Handle small or tightly coupled changes directly. Group related requests by ownership and account for every item.",
	},
	domainLead: {
		model: "openai/gpt-6.2-sol",
		thinking: "high",
		tools: [...workspaceToolNames],
		capabilities: [...capabilities],
		instructions:
			"Own this domain. Resolve its design questions, delegate independent implementation to workers and return one coherent result.",
	},
	scout: {
		model: "openai/gpt-6.1-terra",
		thinking: "low",
		tools: [...readTools],
		capabilities: [],
		instructions: "Investigate the question. Cite files and symbols, gaps and any useful recommendation.",
	},
	worker: {
		model: "openai/gpt-6.1-sol",
		thinking: "medium",
		tools: [...workspaceToolNames],
		capabilities: ["edit", "verify"],
		instructions: "Implement the assigned outcome. Choose local details, check acceptance and fix failures in scope.",
	},
	reviewer: {
		model: "openai/gpt-6.2-sol",
		thinking: "high",
		tools: [...readTools, "bash"],
		capabilities: ["verify"],
		instructions:
			"Independently assess the revision against requirements. Report concrete risks, regressions and unverified assumptions with evidence and severity.",
	},
};

export const defaultShared = ["node_modules"];
export const defaultVerifyTimeoutMinutes = 30;

export function loadConfig(dir: string): FactoryConfig {
	const path = join(dir, "factory.json");
	const config: FactoryConfig = {
		profiles: structuredClone(defaultProfiles),
		shared: [...defaultShared],
		verifyTimeoutMinutes: defaultVerifyTimeoutMinutes,
	};
	if (!existsSync(path)) return config;

	const input: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(input)) throw new Error(`${path} must contain an object.`);
	for (const field of Object.keys(input)) {
		if (!["profiles", "shared", "maxConcurrentChildren", "requiredChecks", "verifyTimeoutMinutes"].includes(field))
			throw new Error(`Unknown field ${field} in ${path}`);
	}
	if (input.maxConcurrentChildren !== undefined)
		config.maxConcurrentChildren = positiveInteger(path, "maxConcurrentChildren", input.maxConcurrentChildren);
	if (input.verifyTimeoutMinutes !== undefined)
		config.verifyTimeoutMinutes = positiveInteger(path, "verifyTimeoutMinutes", input.verifyTimeoutMinutes);
	if (input.requiredChecks !== undefined) {
		if (!isRecord(input.requiredChecks)) throw new Error(`${path} requiredChecks must be an object.`);
		config.requiredChecks = {};
		for (const [root, command] of Object.entries(input.requiredChecks)) {
			if (!isAbsolute(root) || typeof command !== "string" || !command.trim())
				throw new Error(`${path} requiredChecks needs absolute repository roots and nonempty commands.`);
			const key = existsSync(root) ? realpathSync(root) : resolve(root);
			if (Object.hasOwn(config.requiredChecks, key))
				throw new Error(`${path} has duplicate requiredChecks for ${key}.`);
			config.requiredChecks[key] = command;
		}
	}
	if (input.profiles !== undefined) {
		if (!isRecord(input.profiles)) throw new Error(`${path} profiles must be an object.`);
		for (const [name, spec] of Object.entries(input.profiles)) {
			if (!/^[a-zA-Z][\w-]*$/.test(name) || Object.hasOwn(Object.prototype, name) || !isRecord(spec)) {
				throw new Error(`Invalid profile ${name} in ${path}`);
			}
			config.profiles[name] = parseProfile(name, spec);
		}
	}
	if (input.shared !== undefined) {
		const { shared } = input;
		if (!Array.isArray(shared) || !shared.every((item) => typeof item === "string" && isRelative(item)))
			throw new Error(`${path} shared must list repository-relative paths.`);
		config.shared = [...shared];
	}
	return config;
}

function positiveInteger(path: string, field: string, value: unknown) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error(`${path} ${field} must be a positive integer.`);
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRelative(path: string) {
	return Boolean(path.trim()) && !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
}

function isChoice<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	return allowed.some((option) => option === value);
}

export function isModelName(name: string) {
	return /^[^/\s]+\/\S+$/.test(name);
}

function parseProfile(name: string, spec: Record<string, unknown>): AgentProfile {
	const { extends: base = name, ...overrides } = spec;
	if (typeof base !== "string" || !Object.hasOwn(defaultProfiles, base)) {
		throw new Error(`Set extends to a built-in profile for ${name}.`);
	}
	const inherited = defaultProfiles[base];
	for (const field of Object.keys(overrides)) {
		if (!Object.hasOwn(inherited, field)) throw new Error(`Unknown profile field ${name}.${field}`);
	}
	const fields: Record<string, unknown> = { ...inherited, ...overrides };
	const { model, thinking, instructions, tools } = fields;
	if (typeof model !== "string" || !isModelName(model)) throw new Error(`Invalid ${name}.model. Use provider/model.`);
	if (!isChoice(thinking, THINKING_LEVELS)) throw new Error(`Invalid ${name}.thinking`);
	if (typeof instructions !== "string") throw new Error(`Invalid ${name}.instructions`);
	if (!Array.isArray(tools) || !tools.every((tool) => isChoice(tool, workspaceToolNames)))
		throw new Error(`Invalid ${name}.tools`);
	if (!Array.isArray(fields.capabilities) || !fields.capabilities.every((item) => isChoice(item, capabilities)))
		throw new Error(`Invalid ${name}.capabilities`);
	return { model, thinking, instructions, tools: [...tools], capabilities: [...fields.capabilities] };
}
