// Configuration belongs to the launching user. Load profile defaults, user overrides and shared paths here.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readMarkdown } from "./markdown.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const workspaceToolNames = ["read", "grep", "find", "ls", "edit", "write", "bash"];
export const capabilities = ["delegate", "edit", "verify", "research", "workflow"] as const;
export type Capability = (typeof capabilities)[number];

export interface AgentProfile {
	team?: string;
	/** Explicit exceptions to a team lead's own group. */
	alsoCalls?: string[];
	purpose?: string;
	model: string;
	thinking: ThinkingLevel;
	instructions: string;
	tools: string[];
	capabilities: Capability[];
}

export type Profiles = Record<string, AgentProfile>;

export interface DeliveryTarget {
	repository: string;
	base: string;
	mode: "pr" | "merge";
}

/** Workflows stop starting workers at any of these. The last one covers every workflow in the session. */
export interface WorkflowLimits {
	workersAtOnce: number;
	workers: number;
	costUsd: number;
	sessionCostUsd: number;
}

export interface FactoryConfig {
	profiles: Profiles;
	workflowLimits: WorkflowLimits;
	/** Standing operator grants, pinned to a checkout, GitHub repository and target branch. */
	delivery?: Record<string, DeliveryTarget>;
	maxConcurrentChildren?: number;
	/** User-approved HTTPS search endpoints for trusted read-only scouts. */
	researchSources?: Record<string, string>;
	/** A verification command that runs longer is killed and fails. */
	verifyTimeoutMinutes: number;
	/** Exact commands keyed by canonical original checkout root, never loaded from the project. */
	requiredChecks?: Record<string, string>;
	/** Ignored repository paths, as globs, linked from the original checkout into every worktree. */
	shared: string[];
}

const profileFields = ["model", "thinking", "instructions", "tools", "capabilities", "team", "alsoCalls", "purpose"];

/** One markdown file per role: settings in frontmatter, then instructions. Only the lead's file adds `##` prompt sections. */
export function loadRoles(dir: string): Profiles {
	const profiles: Profiles = {};
	for (const file of readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.sort()) {
		const name = file.slice(0, -3);
		const path = join(dir, file);
		if (!/^[a-zA-Z][\w-]*$/.test(name)) throw new Error(`Invalid role file name ${path}`);
		const { frontmatter, body, sections } = readMarkdown(path);
		if ("instructions" in frontmatter) throw new Error(`Write ${name} instructions as the body of ${path}`);
		const [stray] = name === "lead" ? [] : Object.keys(sections);
		if (stray) throw new Error(`${path} has unknown ## ${stray}. Its text would not reach the agent.`);
		profiles[name] = validateProfile(name, { ...frontmatter, instructions: body }, path);
	}
	return profiles;
}

export const defaultProfiles = loadRoles(fileURLToPath(new URL("../roles", import.meta.url)));

export const defaultShared = ["node_modules"];
export const defaultVerifyTimeoutMinutes = 30;
export const defaultWorkflowLimits: WorkflowLimits = {
	workersAtOnce: 12,
	workers: 100,
	costUsd: 5,
	sessionCostUsd: 20,
};

export function loadConfig(dir: string): FactoryConfig {
	const path = join(dir, "factory.json");
	if (!existsSync(path)) return parseConfig({}, path);
	let input: unknown;
	try {
		input = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		// JSON.parse can quote private settings in its error message.
		if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${path}.`);
		throw error;
	}
	return parseConfig(input, path);
}

export function parseConfig(input: unknown, path = "factory.json"): FactoryConfig {
	const config: FactoryConfig = {
		profiles: structuredClone(defaultProfiles),
		shared: [...defaultShared],
		verifyTimeoutMinutes: defaultVerifyTimeoutMinutes,
		workflowLimits: { ...defaultWorkflowLimits },
	};
	if (!isRecord(input)) throw new Error(`${path} must contain an object.`);
	for (const field of Object.keys(input)) {
		if (
			![
				"profiles",
				"shared",
				"maxConcurrentChildren",
				"researchSources",
				"requiredChecks",
				"delivery",
				"verifyTimeoutMinutes",
				"workflowLimits",
			].includes(field)
		)
			throw new Error(`Unknown field ${field} in ${path}`);
	}
	if (input.maxConcurrentChildren !== undefined)
		config.maxConcurrentChildren = positiveInteger(path, "maxConcurrentChildren", input.maxConcurrentChildren);
	if (input.verifyTimeoutMinutes !== undefined)
		config.verifyTimeoutMinutes = positiveInteger(path, "verifyTimeoutMinutes", input.verifyTimeoutMinutes);
	if (input.workflowLimits !== undefined) config.workflowLimits = parseWorkflowLimits(path, input.workflowLimits);
	if (input.delivery !== undefined) {
		if (!isRecord(input.delivery)) throw new Error(`${path} delivery must be an object.`);
		config.delivery = {};
		for (const [root, target] of Object.entries(input.delivery)) {
			if (!isAbsolute(root) || !isRecord(target)) throw new Error(`${path} delivery needs absolute checkout roots.`);
			const { repository, base, mode } = target;
			const key = existsSync(root) ? realpathSync(root) : resolve(root);
			if (
				Object.hasOwn(config.delivery, key) ||
				Object.keys(target).some((k) => !["repository", "base", "mode"].includes(k)) ||
				typeof repository !== "string" ||
				!validRepository(repository) ||
				typeof base !== "string" ||
				!/^[\w][\w./-]*$/.test(base) ||
				base.includes("..") ||
				base.includes("/.") ||
				base.includes("//") ||
				/[./]$|\.lock(\/|$)/.test(base) ||
				(mode !== "pr" && mode !== "merge")
			)
				throw new Error(`${path} delivery for ${root} needs one owner/repo, base branch and mode pr or merge.`);
			config.delivery[key] = { repository, base, mode };
		}
	}
	if (input.researchSources !== undefined) {
		const sources = input.researchSources;
		if (!isRecord(sources)) throw new Error(`${path} researchSources must be an object.`);
		config.researchSources = {};
		for (const [name, template] of Object.entries(sources)) {
			if (!/^[A-Za-z][\w-]*$/.test(name) || typeof template !== "string")
				throw new Error("Invalid research source.");
			const url = new URL(template);
			if (
				url.protocol !== "https:" ||
				url.username ||
				url.password ||
				url.hash ||
				template.split("{query}").length !== 2 ||
				![...url.searchParams.values()].includes("{query}")
			)
				throw new Error(`Use an HTTPS search endpoint with one {query} parameter for ${name}.`);
			config.researchSources[name] = template;
		}
	}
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
			config.profiles[name] = parseProfile(name, spec, path);
		}
	}
	for (const [name, profile] of Object.entries(config.profiles)) {
		for (const target of profile.alsoCalls ?? []) {
			if (target === "lead" || !Object.hasOwn(config.profiles, target))
				throw new Error(`Invalid assignment target ${target} for ${name}.`);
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

export function validRepository(name: string) {
	return /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[\w.-]+$/.test(name) && !/\/\.{1,2}$/.test(name);
}

/** Any limit left out keeps its default. */
function parseWorkflowLimits(path: string, value: unknown): WorkflowLimits {
	if (!isRecord(value)) throw new Error(`${path} workflowLimits must be an object.`);
	const limits = { ...defaultWorkflowLimits };
	for (const [field, limit] of Object.entries(value)) {
		const name = `workflowLimits.${field}`;
		if (field === "workersAtOnce" || field === "workers") limits[field] = positiveInteger(path, name, limit);
		else if (field === "costUsd" || field === "sessionCostUsd") limits[field] = positiveDollars(path, name, limit);
		else throw new Error(`Unknown field ${name} in ${path}`);
	}
	return limits;
}

function positiveDollars(path: string, field: string, value: unknown) {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
		throw new Error(`${path} ${field} must be a positive amount in dollars.`);
	return value;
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

function parseProfile(name: string, spec: Record<string, unknown>, path: string): AgentProfile {
	const { extends: base = name, ...overrides } = spec;
	if (typeof base !== "string" || !Object.hasOwn(defaultProfiles, base)) {
		throw new Error(`Set extends to a built-in profile for ${name}.`);
	}
	// Two roles with one description would look the same to the lead that chooses between them.
	const inherited = base === name ? defaultProfiles[base] : { ...defaultProfiles[base], purpose: undefined };
	return validateProfile(name, { ...inherited, ...overrides }, path);
}

function validateProfile(name: string, fields: Record<string, unknown>, path: string): AgentProfile {
	for (const field of Object.keys(fields)) {
		if (!profileFields.includes(field)) throw new Error(`Unknown profile field ${name}.${field} in ${path}`);
	}
	const { model, thinking, instructions, tools, capabilities: granted, team, alsoCalls, purpose } = fields;
	for (const key of ["team", "purpose"]) {
		const value = fields[key];
		if (
			value !== undefined &&
			(typeof value !== "string" || !value.trim() || value.length > 120 || /[\r\n]/.test(value))
		)
			throw new Error(`Invalid ${name}.${key} in ${path}`);
	}
	if (alsoCalls !== undefined && (!Array.isArray(alsoCalls) || !alsoCalls.every((v) => typeof v === "string")))
		throw new Error(`Invalid ${name}.alsoCalls in ${path}`);
	if (typeof model !== "string" || !isModelName(model))
		throw new Error(`Invalid ${name}.model in ${path}. Use provider/model.`);
	if (!isChoice(thinking, THINKING_LEVELS)) throw new Error(`Invalid ${name}.thinking in ${path}`);
	if (typeof instructions !== "string") throw new Error(`Invalid ${name}.instructions in ${path}`);
	if (!Array.isArray(tools) || !tools.every((tool) => isChoice(tool, workspaceToolNames)))
		throw new Error(`Invalid ${name}.tools in ${path}`);
	if (!Array.isArray(granted) || !granted.every((item) => isChoice(item, capabilities)))
		throw new Error(`Invalid ${name}.capabilities in ${path}`);
	return {
		model,
		thinking,
		instructions,
		tools: [...tools],
		capabilities: [...granted],
		...(typeof team === "string" && { team }),
		...(typeof purpose === "string" && { purpose }),
		...(alsoCalls && { alsoCalls: [...alsoCalls] }),
	};
}
