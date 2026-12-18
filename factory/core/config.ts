// Configuration belongs to the launching user. Load profile defaults, user overrides and shared paths here.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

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
			"Own the outcome. Choose direct work or delegation based on uncertainty, cost and independent scope. Decide how much planning and review is useful. Keep decisions and acceptance criteria explicit.",
	},
	domainLead: {
		model: "openai/gpt-6.2-sol",
		thinking: "high",
		tools: [...workspaceToolNames],
		capabilities: [...capabilities],
		instructions:
			"Own this domain end to end. Settle interfaces and risks before splitting implementation. Plan, request a review, delegate, integrate or work directly as appropriate. Return one coherent result.",
	},
	scout: {
		model: "openai/gpt-6.1-terra",
		thinking: "low",
		tools: [...readTools],
		capabilities: [],
		instructions:
			"Investigate the assigned question. Return concrete evidence with file and symbol references, uncertainty and the smallest useful recommendation.",
	},
	worker: {
		model: "openai/gpt-6.1-sol",
		thinking: "medium",
		tools: [...workspaceToolNames],
		capabilities: ["edit", "verify"],
		instructions:
			"Implement the specified change in scope. Follow the supplied decisions, run relevant checks and record the assumptions you made.",
	},
	reviewer: {
		model: "openai/gpt-6.2-sol",
		thinking: "high",
		tools: [...readTools, "bash"],
		capabilities: ["verify"],
		instructions:
			"Independently assess the supplied revision against the original requirements. Review plans for assumptions, sequencing and failure modes or changes for concrete regressions. Give actionable findings with evidence and severity. State what you did not verify. Do not implement fixes.",
	},
};

export const defaultShared = ["node_modules"];

export function loadConfig(dir: string): FactoryConfig {
	const path = join(dir, "factory.json");
	const config: FactoryConfig = { profiles: structuredClone(defaultProfiles), shared: [...defaultShared] };
	if (!existsSync(path)) return config;

	const input: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(input)) throw new Error(`${path} must contain an object.`);
	for (const field of Object.keys(input)) {
		if (field !== "profiles" && field !== "shared") throw new Error(`Unknown field ${field} in ${path}`);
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
