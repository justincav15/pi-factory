// Connect the platform-neutral command layer to the user's Pi runtime.
import { existsSync } from "node:fs";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { memoryHome, projectKey } from "../config.ts";
import { runDue } from "../dreaming/coordinator.ts";
import type { Host } from "../host.ts";
import { Repository } from "../storage/repository.ts";
import { modelAdapter, selectedModel } from "./model.ts";
import { manageTimer } from "./scheduler.ts";

export function createHost(
	agentDir: string,
	cwd: string,
	registry: () => Promise<ModelRegistry>,
	launch: string[],
	session?: string,
): Host {
	const home = memoryHome(agentDir);
	const trust = new ProjectTrustStore(agentDir);
	return {
		home,
		session,
		project: projectKey(cwd),
		store: new Repository(home),
		complete: modelAdapter(registry),
		validateModel: async (name) => {
			selectedModel(await registry(), name);
		},
		timer: (enabled) => manageTimer(home, enabled ? launch : undefined),
		allowed: (episode) => existsSync(episode.cwd) && trust.get(episode.cwd) !== false,
	};
}

// A timer session has no chat, transcript, tool activation or interactive command loop.
export async function runWorker(agentDir: string, cwd: string, registry: () => Promise<ModelRegistry>) {
	const host = createHost(agentDir, cwd, registry, []);
	try {
		await runDue(host);
	} finally {
		host.store.close();
	}
}
