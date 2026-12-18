// Use the host's authenticated registry. Resolve the selected provider only after claiming work.
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { InvalidDream } from "../dreaming/validation.ts";
import type { DreamModel } from "../host.ts";

export function selectedModel(registry: ModelRegistry, name: string) {
	const slash = name.indexOf("/");
	const model = registry.find(name.slice(0, slash), name.slice(slash + 1));
	if (!model || model.provider !== name.slice(0, slash) || model.id !== name.slice(slash + 1))
		throw new Error(`Dream model unavailable: ${name}. No fallback was used.`);
	return model;
}

export function modelAdapter(registry: () => Promise<ModelRegistry>): DreamModel {
	return async (name, instructions, input) => {
		const models = await registry();
		const model = selectedModel(models, name);
		const response = await models.complete(
			model,
			{
				systemPrompt: instructions,
				messages: [{ role: "user", content: JSON.stringify(input), timestamp: Date.now() }],
			},
			// complete() sends maxTokens verbatim. Stay within the model's own output limit.
			{ signal: AbortSignal.timeout(180000), maxTokens: Math.min(16384, model.maxTokens || 16384) },
		);
		// A truncated answer is unusable output. Provider failures stay ordinary errors and never quarantine evidence.
		if (response.stopReason === "length") throw new InvalidDream("Dream response exceeded the output limit.");
		if (response.stopReason !== "stop")
			throw new Error(
				`Dream model stopped: ${response.stopReason}${response.errorMessage ? ` (${response.errorMessage})` : ""}. Check the model, credentials and context limit.`,
			);
		return {
			text: response.content
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join(""),
			tokens: response.usage.totalTokens,
			cost: response.usage.cost.total,
		};
	};
}
