// Read-only memory tools. Results are ordinary tool output and stay in context until compaction.
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Reader } from "../domain.ts";
import type { Host } from "../host.ts";
import { readText, searchText } from "../recall.ts";
import { sources, sourceText } from "./sources.ts";

export const toolNames = ["memory_search", "memory_read"];

/** What one turn may look up. Reads are recorded in the turn's episode. */
export interface Lookup {
	host: Host;
	reader: Reader;
	used: Set<string>;
}

/** The tools resolve the current turn's lookup at call time. Without one, memory is off. */
export function memoryTools(current: () => Lookup | undefined, child = false): ToolDefinition[] {
	function lookup() {
		const active = current();
		if (!active) throw new Error("Memory is off.");
		return active;
	}
	return [
		defineTool({
			name: "memory_search",
			label: "Search memory",
			description: child
				? "Search what is remembered about the area of your assignment, by keyword. Returns IDs for memory_read."
				: "Search what earlier sessions learned about this project, by keyword. Returns IDs for memory_read. episodes searches short excerpts of past turns instead, and sources searches their full text.",
			parameters: Type.Object({
				query: Type.String({ minLength: 1, maxLength: 200 }),
				...(child
					? {}
					: {
							episodes: Type.Optional(Type.Boolean()),
							sources: Type.Optional(Type.Boolean()),
							offset: Type.Optional(Type.Integer({ minimum: 0 })),
						}),
			}),
			async execute(_call, params) {
				const { host, reader } = lookup();
				if (!child && !reader.childIds && params.sources) {
					const hits = sources(host, params.query, Number(params.offset ?? 0), 12);
					return text(
						hits.map((e) => `${e.id.replace("episode/", "source/")} — ${e.summary}`).join("\n") ||
							"No matching sources.",
					);
				}
				return text(searchText(host.store, reader, params.query, params.episodes ? "episodes" : "documents"));
			},
		}),
		defineTool({
			name: "memory_read",
			label: "Read memory",
			description: child
				? "Read one remembered topic or procedure in full, by its exact ID."
				: "Read one remembered topic, procedure or excerpt in full, by its exact ID. A source/ ID comes in pages of 4000 characters. offset picks where to start.",
			parameters: Type.Object({
				id: Type.String({ minLength: 1, maxLength: 100 }),
				...(child ? {} : { offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
			}),
			async execute(_call, params) {
				const { host, reader, used } = lookup();
				if (!child && !reader.childIds && params.id.startsWith("source/"))
					return text(sourceText(host, params.id, Number(params.offset ?? 0)));
				return text(readText(host.store, reader, params.id, used));
			},
		}),
	];
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}
