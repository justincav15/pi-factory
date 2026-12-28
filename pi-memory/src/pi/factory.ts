// Optional event bridge. This package never imports Factory or opens a child's transcript.
import type { EventBus, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Turn, verificationEpisode } from "../capture.ts";
import type { Host } from "../host.ts";
import { primaryText } from "../recall.ts";
import { memoryTools } from "./tools.ts";

interface Child {
	live?: boolean;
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

export interface LiveChat {
	host: Host;
	file: string;
	cwd: string;
}

export function connectFactory(
	events: EventBus,
	active: () => { host: Host; turn: Turn } | undefined,
	session: () => LiveChat | undefined = () => undefined,
) {
	const operations = new Map<string, { chat: LiveChat; job: string }>();
	events.on("factory:operation", (data) => {
		if (
			!data ||
			typeof data !== "object" ||
			!("id" in data) ||
			typeof data.id !== "string" ||
			!("job" in data) ||
			typeof data.job !== "string" ||
			!("status" in data)
		)
			return;
		// Remember the chat that queued the action until the action ends. Intermediate statuses keep it.
		if ("ended" in data && data.ended) operations.delete(data.id);
		else if (data.status === "queued") {
			const chat = session();
			if (chat) operations.set(data.id, { chat, job: data.job });
		}
	});
	events.on("factory:verification", (data) => {
		if (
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
		const check = { attempt: data.job, command: data.command, passed: data.passed };
		if ("live" in data && data.live) {
			if (
				!("operation" in data) ||
				typeof data.operation !== "string" ||
				!("entry" in data) ||
				typeof data.entry !== "string"
			)
				return;
			const origin = operations.get(data.operation);
			if (!origin || origin.chat !== session() || origin.job !== check.attempt) return;
			const { host, file, cwd } = origin.chat;
			if (!host.session) return;
			const episode = verificationEpisode(check, data.entry, host.session, file, cwd);
			if (episode) host.store.capture(host.project, episode);
			return;
		}
		active()?.turn.checks.push(check);
	});
	// A child sees only published project documents matching its assignment, never personal memory or episodes.
	events.on("factory:child", (data) => {
		if (!isChild(data)) return;
		const live = data.live ? session() : undefined;
		const chat = data.live ? undefined : active();
		const host = live?.host ?? chat?.host;
		if (!host) return;
		const reader = assignmentReader(host, data);
		if (!reader.childIds.size) return;
		const lookup = { host, reader, used: chat?.turn.used ?? new Set<string>() };
		const current = () => ((live ? session() === live : chat && active()?.turn === chat.turn) ? lookup : undefined);
		data.add(memoryTools(current, true), () => (current() ? primaryText(host, lookup.reader) : ""));
	});
}

// The operator preview and dispatch must select the same bounded set of project publications.
export function assignmentReader({ project, store }: Host, data: Pick<Child, "objective" | "scope">) {
	const terms = (value: string) => [...new Set(value.toLowerCase().match(/[\p{L}\p{N}_]+/gu))];
	const objective = terms(data.objective);
	const query = [...new Set([...objective.slice(0, 8), ...terms(data.scope.join(" ")), ...objective.slice(8)])];
	return { project, childIds: new Set(store.search({ project }, query.join(" "), "project")) };
}
