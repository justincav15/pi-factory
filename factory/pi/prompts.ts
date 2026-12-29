// Model-facing text from roles/lead.md and prompts/. The callers decide which sections apply.
import { fill, readMarkdown } from "../core/markdown.ts";

const required = {
	lead: { path: "../roles/lead.md", keys: ["intro", "live", "requirements", "create", "finish"] },
	child: { path: "../prompts/child.md", keys: ["intro", "scope", "conduct", "finish"] },
	shared: { path: "../prompts/shared.md", keys: ["evidence", "workspace", "delegation", "workflows"] },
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
		],
	},
} as const;

type PromptFile = keyof typeof required;

// Load everything at startup so a missing file or section fails before any model call.
const loaded = {} as Record<PromptFile, Record<string, string>>;
for (const [file, { path, keys }] of Object.entries(required) as [PromptFile, (typeof required)[PromptFile]][]) {
	const url = new URL(path, import.meta.url);
	const { sections } = readMarkdown(url);
	for (const key of keys) if (!Object.hasOwn(sections, key)) throw new Error(`${url.pathname} needs ## ${key}.`);
	loaded[file] = sections;
}

export function prompt<F extends PromptFile>(
	file: F,
	key: (typeof required)[F]["keys"][number],
	values?: Record<string, string>,
) {
	return fill(loaded[file][key], values);
}
