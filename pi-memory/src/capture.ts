// Only the new, settled branch range is evidence. The session file remains the raw record.
import { createHash } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Check, Episode } from "./domain.ts";
import { redact } from "./redaction.ts";

export interface Turn {
	start: string | null;
	checks: Check[];
	used: Set<string>;
}

export function prepareEpisode(
	turn: Turn,
	branch: SessionEntry[],
	session: string,
	file: string,
	cwd: string,
): Episode | undefined {
	const start = turn.start;
	const offset = start === null ? 0 : branch.findIndex((entry) => entry.id === start) + 1;
	if (start !== null && !offset) return;
	const entries = branch.slice(offset);
	const first = entries[0];
	const last = entries.at(-1);
	if (!first || !last) return;
	const excerpt = readMessages(entries, session);
	if (!excerpt) return;
	const { questions, responses, checks } = excerpt;
	for (const check of turn.checks) {
		if (!safeToStore(check.command)) continue;
		// Repeated identical checks from one job provide only one observation.
		const last = checks.at(-1);
		if (last?.attempt === check.attempt && last.command === check.command && last.passed === check.passed) continue;
		checks.push(check);
	}
	const userText = questions.join("\n").slice(-1600);
	const text = ["User", userText, "Response", responses.join("\n").slice(-1600)].join("\n");

	return {
		id: episodeId(session, first.id),
		session,
		file,
		cwd,
		first: first.id,
		last: last.id,
		timestamp: Date.now(),
		text,
		userText,
		checks: checks.slice(-10),
		used: [...turn.used],
	};
}

// Ignore hidden context and tool output. Pair a bash result with its own assistant tool call.
function readMessages(entries: SessionEntry[], session: string) {
	const checks: Check[] = [];
	const commands = new Map<string, string>();
	const questions: string[] = [];
	const responses: string[] = [];
	// Pi keeps a retried attempt in the branch behind a context edit. Only a failed final reply voids the turn.
	let failed = false;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((b) => b.type === "text")
							.map((b) => b.text)
							.join("\n");
			questions.push(excerpt(text));
		} else if (msg.role === "assistant") {
			failed = msg.stopReason === "error" || msg.stopReason === "aborted";
			if (failed) continue;
			for (const block of msg.content) {
				if (block.type === "text") responses.push(excerpt(block.text));
				if (block.type === "toolCall" && block.name === "bash") {
					const command = block.arguments.command;
					if (typeof command === "string" && testCommand(command)) commands.set(block.id, command);
				}
			}
		} else if (msg.role === "toolResult" && msg.toolName === "bash") {
			const command = commands.get(msg.toolCallId);
			if (command) checks.push({ command, attempt: session, passed: !msg.isError });
		}
	}
	if (!questions.length || failed) return;
	return { questions, responses, checks };
}

// Bound the redaction input as well as the stored excerpt. Pasted blobs can be very large.
function excerpt(text: string) {
	return redact(text.slice(0, 4000)).slice(0, 1500);
}

function safeToStore(command: string) {
	return command.length <= 250 && redact(command) === command;
}

// Plain Pi supplies arbitrary shell calls. Only recognize single test commands with simple arguments.
// Factory supplies its own tree verification events, which do not use this allowlist.
const testRunners = [
	/^(?:npm|pnpm|yarn) (?:run )?(?:test|check|lint|typecheck)(?: |$)/,
	/^(?:python3? -m )?pytest(?: |$)/,
	/^(?:cargo test|go test|node --test|git diff --check)(?: |$)/,
	/^[\w./-]*(?:check|test)\.sh(?: |$)/,
];

function testCommand(command: string) {
	return (
		safeToStore(command) &&
		/^[\w.:/@=-]+(?: [\w.:/@=-]+)*$/.test(command) &&
		testRunners.some((pattern) => pattern.test(command))
	);
}

function episodeId(session: string, entry: string) {
	const key = createHash("sha256").update(session).update("/").update(entry).digest("hex").slice(0, 24);
	return `episode/${key}`;
}

// Background checks have their own journal range. A concurrent chat turn is never evidence for the check.
export function verificationEpisode(
	check: Check,
	entry: string,
	session: string,
	file: string,
	cwd: string,
): Episode | undefined {
	if (!safeToStore(check.command)) return;
	return {
		id: episodeId(session, `verification/${entry}`),
		session,
		file,
		cwd,
		first: entry,
		last: entry,
		timestamp: Date.now(),
		text: `Factory verification for job ${check.attempt}`,
		checks: [check],
		used: [],
	};
}
