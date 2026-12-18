// Optional event bridge. This package never imports Factory or opens a child's transcript.
import type { EventBus, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Turn } from "../capture.ts";
import type { Host } from "../host.ts";
import { primaryText } from "../recall.ts";
import { memoryTools } from "./tools.ts";

interface Child {
	objective: string;
	scope: string[];
	add: (tools: ToolDefinition[], instructions: () => string) => void;
}

// Event bus payloads are untyped. Check the shape Factory emits before using it.
function isChild(value: unknown): value is Child {
	return Boolean(
		value &&
			typeof value === "object" &&
			"objective" in value &&
			typeof value.objective === "string" &&
			"scope" in value &&
			Array.isArray(value.scope) &&
			value.scope.every((path) => typeof path === "string") &&
			"add" in value &&
			typeof value.add === "function",
	);
}

export function connectFactory(events: EventBus, active: () => { host: Host; turn: Turn } | undefined) {
	events.on("factory:verification", (data) => {
		const chat = active();
		if (
			!chat ||
			!data ||
			typeof data !== "object" ||
			!("job" in data) ||
			typeof data.job !== "string" ||
			!("command" in data) ||
			typeof data.command !== "string" ||
			!("passed" in data) ||
			typeof data.passed !== "boolean"
		)
			return;
		chat.turn.checks.push({ attempt: data.job, command: data.command, passed: data.passed });
	});
	// A child sees only published project documents matching its assignment, never personal memory or episodes.
	events.on("factory:child", (data) => {
		const chat = active();
		if (!chat || !isChild(data)) return;
		const { project, store } = chat.host;
		// Keep both objective and paths represented in the twelve-term FTS query.
		const terms = (value: string) => [...new Set(value.toLowerCase().match(/[\p{L}\p{N}_]+/gu))];
		const objective = terms(data.objective);
		const query = [...new Set([...objective.slice(0, 8), ...terms(data.scope.join(" ")), ...objective.slice(8)])];
		const keys = store.search({ project }, query.join(" "), "project");
		if (!keys.length) return;
		const lookup = { host: chat.host, reader: { project, childIds: new Set(keys) }, used: chat.turn.used };
		const current = () => (active()?.turn === chat.turn ? lookup : undefined);
		data.add(memoryTools(current, true), () => (current() ? primaryText(chat.host, lookup.reader) : ""));
	});
}
