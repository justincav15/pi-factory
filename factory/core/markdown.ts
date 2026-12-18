// Read role and prompt files: YAML frontmatter, a leading body and `## key` sections with `{name}` placeholders.
import { readFileSync } from "node:fs";
import { parse } from "yaml";

export interface Markdown {
	frontmatter: Record<string, unknown>;
	/** Text before the first section heading. */
	body: string;
	sections: Record<string, string>;
}

export function readMarkdown(path: string | URL): Markdown {
	const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
	const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
	const frontmatter: unknown = header ? (parse(header[1]) ?? {}) : {};
	if (typeof frontmatter !== "object" || frontmatter === null || Array.isArray(frontmatter))
		throw new Error(`${path} frontmatter must be a mapping.`);
	const [body, ...parts] = text.slice(header?.[0].length ?? 0).split(/^## +(\S+)[ \t]*$/m);
	const sections: Record<string, string> = {};
	for (let i = 0; i < parts.length; i += 2) {
		if (Object.hasOwn(sections, parts[i])) throw new Error(`${path} repeats section ${parts[i]}.`);
		sections[parts[i]] = parts[i + 1].trim();
	}
	return { frontmatter: frontmatter as Record<string, unknown>, body: body.trim(), sections };
}

/** Every placeholder needs a value and every value a placeholder, so a renamed one cannot drop text silently. */
export function fill(template: string, values: Record<string, string> = {}) {
	const unused = new Set(Object.keys(values));
	const text = template.replace(/\{(\w+)\}/g, (_, name: string) => {
		if (!Object.hasOwn(values, name)) throw new Error(`Missing prompt value ${name}.`);
		unused.delete(name);
		return values[name];
	});
	if (unused.size) throw new Error(`Unused prompt values: ${[...unused].join(", ")}.`);
	return text;
}
