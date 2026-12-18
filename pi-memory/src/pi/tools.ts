// Read-only memory tools. Results are ordinary tool output and stay in context until compaction.
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Reader } from "../domain.ts";
import type { Host } from "../host.ts";
import { readText, searchText } from "../recall.ts";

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
				? "Search assignment memory by keyword."
				: "Search remembered topics and skills by keyword. The lead may set episodes=true for past session excerpts.",
			parameters: Type.Object({
				query: Type.String({ minLength: 1, maxLength: 200 }),
				...(child ? {} : { episodes: Type.Optional(Type.Boolean()) }),
			}),
			async execute(_call, params) {
				const { host, reader } = lookup();
				return text(searchText(host.store, reader, params.query, params.episodes ? "episodes" : "documents"));
			},
		}),
		defineTool({
			name: "memory_read",
			label: "Read memory",
			description: child
				? "Read assignment memory by exact ID."
				: "Read a remembered topic, playbook or authorized episode excerpt by its exact ID.",
			parameters: Type.Object({ id: Type.String({ minLength: 1, maxLength: 100 }) }),
			async execute(_call, params) {
				const { host, reader, used } = lookup();
				return text(readText(host.store, reader, params.id, used));
			},
		}),
	];
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}
