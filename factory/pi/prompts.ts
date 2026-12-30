// Model-facing text from roles/lead.md and prompts/. The callers decide which sections apply.
import { fill, readMarkdown } from "../core/markdown.ts";

const modules = {
	lead: {
		path: "../roles/lead.md",
		keys: ["identity", "live", "foreground", "requests", "results", "asking", "deliver", "finish", "limits"],
	},
	child: {
		path: "../prompts/child.md",
		keys: ["intro", "read", "snapshot", "edit", "deciding", "evidence", "result"],
	},
	shared: {
		path: "../prompts/shared.md",
		keys: [
			"effort",
			"workflows",
			"setbacks",
			"team",
			"research",
			"assignments",
			"results",
			"review",
			"revise",
			"git",
		],
	},
	followups: {
		path: "../prompts/followups.md",
		keys: [
			"settle-lead",
			"settle-child",
			"steered",
			"submit",
			"no-result",
			"out-of-scope",
			"no-answer",
			"compaction",
			"resume",
		],
	},
} as const;

type PromptFile = keyof typeof modules;

/** A stray one-word heading would start a new section, and its text would silently leave the prompt. */
export function checkSections(path: string, sections: Record<string, string>, keys: readonly string[]) {
	for (const key of keys) if (!Object.hasOwn(sections, key)) throw new Error(`${path} needs ## ${key}.`);
	for (const key of Object.keys(sections)) if (!keys.includes(key)) throw new Error(`${path} has unknown ## ${key}.`);
}

// Load everything at startup so a missing file or section fails before any model call.
const loaded = {} as Record<PromptFile, Record<string, string>>;
for (const [file, { path, keys }] of Object.entries(modules) as [PromptFile, (typeof modules)[PromptFile]][]) {
	const url = new URL(path, import.meta.url);
	const { sections } = readMarkdown(url);
	checkSections(url.pathname, sections, keys);
	loaded[file] = sections;
}

export function prompt<F extends PromptFile>(
	file: F,
	key: (typeof modules)[F]["keys"][number],
	values?: Record<string, string>,
) {
	return fill(loaded[file][key], values);
}
