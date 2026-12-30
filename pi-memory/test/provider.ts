// Scripted local Pi provider. Observations come from actual provider requests, not extension state.
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function observe(ctx: TranscriptContext) {
	const tools = new Set(getCurrentTools(ctx.messages)?.map((tool) => tool.name));
	const text = getCurrentSystemPrompt(ctx.messages) ?? "";
	return fauxAssistantMessage(
		`primary=${text.split("Remembered information is fallible").length - 1} available=${tools.has("memory_read")} recalled=${text.includes("lilac-moon")} personal=${text.includes("alpine-snow")}`,
	);
}

export default function provider(pi: ExtensionAPI) {
	const faux = fauxProvider({ tokensPerSecond: 100000 });
	pi.registerProvider(faux.provider);
	if (process.env.SCENARIO === "read") {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("memory_read", { id: "routing" }), { stopReason: "toolUse" }),
			(ctx) =>
				fauxAssistantMessage(
					ctx.messages.some(
						(msg) =>
							msg.role === "toolResult" &&
							msg.content.some((block) => block.type === "text" && block.text.includes("lilac-moon")),
					)
						? "read succeeded"
						: "read failed",
				),
		]);
	} else if (process.env.SCENARIO === "child") {
		function answer(ctx: TranscriptContext) {
			const text = JSON.stringify(ctx.messages);
			if (text.includes("# Assignment\\n")) {
				const scoped =
					getCurrentSystemPrompt(ctx.messages)?.includes("lilac-moon") &&
					!text.includes("alpine-snow") &&
					!text.includes("yellow-flower") &&
					!getCurrentTools(ctx.messages)?.some(
						(tool) => tool.name === "memory_search" && JSON.stringify(tool.parameters).includes('"episodes"'),
					);
				return fauxAssistantMessage(
					fauxToolCall("submit_result", {
						status: "completed",
						summary: scoped ? "scoped lookup" : "failed scope",
					}),
					{ stopReason: "toolUse" },
				);
			}
			if (text.includes("scoped lookup")) return fauxAssistantMessage("scoped lookup");
			if (text.includes("failed scope")) return fauxAssistantMessage("failed scope");
			return fauxAssistantMessage(fauxToolCall("await_results", {}), { stopReason: "toolUse" });
		}
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("delegate", {
					assignments: [
						{
							profile: "scout",
							objective: "Inspect routing",
							scope: ["one/two/three/four/five/six/seven/eight/nine/ten/eleven/twelve"],
						},
					],
				}),
				{ stopReason: "toolUse" },
			),
			answer,
			answer,
			answer,
			answer,
		]);
	} else if (process.env.SCENARIO === "learn") {
		faux.setResponses([
			(ctx) => {
				const message = ctx.messages.find((msg) => msg.role === "user");
				const input = message?.content;
				const text = typeof input === "string" ? input : input?.find((block) => block.type === "text")?.text;
				const batch = JSON.parse(text ?? "{}") as { episodes: { id: string }[] };
				return fauxAssistantMessage(
					JSON.stringify({
						changes: [
							{
								op: "upsert",
								id: "deployment",
								basis: "user",
								summary: "Deployment destination",
								knowledge: { kind: "topic", facts: ["We moved staging to lilac-moon last week."] },
								evidence: batch.episodes.map((ep) => ep.id),
							},
						],
					}),
				);
			},
			fauxAssistantMessage('{"essentials":["deployment"]}'),
		]);
	} else if (process.env.SCENARIO === "dream") {
		faux.setResponses([fauxAssistantMessage('{"changes":[]}')]);
	} else {
		faux.setResponses(Array.from({ length: 6 }, () => observe));
	}
}
