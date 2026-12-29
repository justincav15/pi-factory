// Validate and atomically update role settings and the current checkout’s delivery grant.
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
interface Project {
	root: string;
	repository: string;
	base: string;
}
function projectDelivery(project: Project | undefined, config: ReturnType<typeof parseConfig>) {
	if (!project) return;
	const grant = config.delivery?.[project.root];
	if (grant && grant.repository !== project.repository) return;
	const base = grant?.base ?? project.base;
	if (base) return { repository: project.repository, base, mode: grant?.mode ?? "local" };
}

export function settings(dir: string, runtime: ModelRuntime, project?: Project) {
	const { revision, json, config } = read(dir);
	const models = runtime
		.getModels()
		.map((m) => ({ key: `${m.provider}/${m.id}`, ready: runtime.hasConfiguredAuth(m.provider) }));
	return {
		revision,
		delivery: projectDelivery(project, config),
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
	body: { revision: string; overrides: Overrides; limit: number | null; delivery?: Settings["delivery"] },
	runtime: ModelRuntime,
	project?: Project,
) {
	const { path, revision, json, config } = read(dir);
	if (revision !== body.revision) throw new Error("Settings changed elsewhere. Reload before saving.");
	if (!body.overrides || body.limit === undefined) throw new Error("Missing settings.");
	const next = { ...json, profiles: body.overrides, maxConcurrentChildren: body.limit ?? undefined };
	if (body.delivery !== undefined) {
		const allowed = projectDelivery(project, config);
		if (
			!project ||
			!allowed ||
			!body.delivery ||
			body.delivery.repository !== allowed.repository ||
			body.delivery.base !== allowed.base
		)
			throw new Error("Project delivery target changed or is unavailable. Reload settings.");
		if (body.delivery.mode !== allowed.mode) {
			next.delivery = { ...config.delivery };
			if (body.delivery.mode === "local") delete next.delivery[project.root];
			else next.delivery[project.root] = { ...allowed, mode: body.delivery.mode };
		}
	}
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
