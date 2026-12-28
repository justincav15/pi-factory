// Validate and atomically update only the user's profile overrides and optional execution limit.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	type AgentProfile,
	capabilities,
	defaultProfiles,
	parseConfig,
	THINKING_LEVELS,
	workspaceToolNames,
} from "../core/config.ts";

export type Overrides = Record<string, Partial<AgentProfile> & { extends?: string }>;
function read(dir: string) {
	const path = join(dir, "factory.json");
	const raw = existsSync(path) ? readFileSync(path, "utf8") : "{}";
	const revision = createHash("sha256").update(raw).digest("hex");
	const json = JSON.parse(raw);
	const config = parseConfig(json, path);
	return { path, json, revision, config };
}
export function settings(dir: string, runtime: ModelRuntime) {
	const { revision, json, config } = read(dir);
	const models = runtime
		.getModels()
		.map((m) => ({ key: `${m.provider}/${m.id}`, ready: runtime.hasConfiguredAuth(m.provider) }));
	return {
		revision,
		overrides: (json.profiles ?? {}) as Overrides,
		limit: config.maxConcurrentChildren ?? null,
		defaults: defaultProfiles,
		levels: THINKING_LEVELS,
		tools: workspaceToolNames,
		capabilities,
		models,
	};
}
export type Settings = ReturnType<typeof settings>;
export function saveSettings(
	dir: string,
	body: { revision: string; overrides: Overrides; limit: number | null },
	runtime: ModelRuntime,
) {
	const { path, revision, json, config } = read(dir);
	if (revision !== body.revision) throw new Error("Settings changed elsewhere. Reload before saving.");
	if (!body.overrides || body.limit === undefined) throw new Error("Missing settings.");
	const next = { ...json, profiles: body.overrides, maxConcurrentChildren: body.limit ?? undefined };
	const { profiles } = parseConfig(next, path);
	for (const [name, { model }] of Object.entries(profiles)) {
		if (config.profiles[name]?.model === model) continue;
		const split = model.indexOf("/");
		if (!runtime.getModel(model.slice(0, split), model.slice(split + 1)))
			throw new Error(`Unknown model ${model} for ${name}. Choose a model registered in Pi.`);
	}
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}
