// Deterministic, local provider for CLI, JSON and terminal smoke tests. Loaded only by explicit -e.
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function hasMessage({ messages }: TranscriptContext, ...parts: string[]) {
	return messages.some((message) => {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		return parts.every((part) => text.includes(part));
	});
}

function text(message: TranscriptContext["messages"][number] | undefined) {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

export default function scriptedProvider(pi: ExtensionAPI) {
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	pi.registerProvider(faux.provider);
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	const mode = process.env.FACTORY_TEST_CASE;
	if (mode === "direct" || mode === "compact") {
		let checks = 0;
		pi.events.on("factory:verification", () => checks++);
		faux.setResponses([
			call("job", { action: "create", objective: "Smoke test" }),
			call("write", { path: "smoke.txt", content: "factory works\n" }),
			call("job", { action: "verify", command: "grep -qx 'factory works' smoke.txt" }),
			call("job", { action: "finish", title: "Add smoke file" }),
			() => fauxAssistantMessage(checks === 1 ? "Factory direct reply." : `Unexpected verification count ${checks}`),
			fauxAssistantMessage("Compacted prior messages."),
			(ctx) =>
				fauxAssistantMessage(
					hasMessage(ctx, "After compaction, inspect exact evidence", "factory/smoke-test-")
						? "Branch preserved after compaction."
						: "Missing compaction state.",
				),
		]);
	} else if (mode === "delegate") {
		// The parent and its scout can request their next responses in either order.
		const reply: FauxResponseFactory = (ctx) =>
			hasMessage(ctx, '"assignment":', "Confirm the smoke test")
				? call("submit_result", { status: "completed", summary: "scout finished" })
				: fauxAssistantMessage("Waiting.");
		faux.setResponses([
			call("delegate", {
				assignments: [{ profile: "scout", objective: "Confirm the smoke test" }],
			}),
			reply,
			reply,
			(ctx) =>
				fauxAssistantMessage(
					hasMessage(ctx, "uncollected results", "scout finished") &&
						getCurrentSystemPrompt(ctx.messages)?.split("Factory lead.").length === 2
						? "Collected scout reply."
						: "Missing scout reply.",
				),
		]);
	} else if (mode === "ask") {
		faux.setResponses([
			call("ask", { question: "Rename the public API?", options: ["yes", "no"] }),
			call("job", { action: "init" }),
			(ctx) =>
				fauxAssistantMessage(
					hasMessage(ctx, "No answer from the user") && hasMessage(ctx, "did not authorize")
						? "Decided without the user."
						: "Unexpected user channel.",
				),
		]);
	} else if (mode === "escalate") {
		// A scout asks, the lead forwards the question to the user and relays the answer. Either may ask next.
		const step: FauxResponseFactory = (ctx) => {
			const calls = ctx.messages.flatMap((message) =>
				message.role === "assistant"
					? message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []))
					: [],
			);
			const result = text(ctx.messages.findLast((message) => message.role === "toolResult"));
			if (hasMessage(ctx, '"assignment":', "Choose a palette"))
				return calls.includes("ask")
					? call("submit_result", { status: "completed", summary: `Used ${result}` })
					: call("ask", { question: "Blue or green palette?", options: ["blue", "green"] });
			const last = calls.at(-1);
			if (!last)
				return call("delegate", {
					assignments: [{ profile: "scout", objective: "Choose a palette" }],
				});
			if (last === "delegate" || last === "message") return call("await_results", {});
			if (last === "ask")
				return call("message", {
					id: /run-[\w-]+/.exec(text(ctx.messages.find((m) => m.role === "toolResult")))?.[0] ?? "",
					text: result,
				});
			const question = /"question":\{"question":"([^"]*)"/.exec(result)?.[1];
			if (question) return call("ask", { question: `The scout asks: ${question}`, options: ["blue", "green"] });
			return fauxAssistantMessage(`Scout reported: ${/"summary":"([^"]*)"/.exec(result)?.[1]}`);
		};
		faux.setResponses(Array.from({ length: 12 }, () => step));
	} else if (mode === "resume") {
		faux.setResponses([
			(ctx) =>
				fauxAssistantMessage(
					hasMessage(ctx, "Restored factory state", "factory/smoke-test-")
						? "Resumed factory branch."
						: "Missing branch.",
				),
		]);
	} else {
		faux.setResponses([fauxAssistantMessage("Factory offline test reply.")]);
	}
}
