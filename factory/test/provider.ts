// Deterministic, local provider for CLI, JSON and terminal smoke tests. Loaded only by explicit -e.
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
				assignments: [
					{ profile: "scout", objective: "Confirm the smoke test", model: "faux/faux-1", thinking: "off" },
				],
			}),
			reply,
			reply,
			(ctx) =>
				fauxAssistantMessage(
					hasMessage(ctx, "Uncollected results", "scout finished")
						? "Collected scout reply."
						: "Missing scout reply.",
				),
		]);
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
