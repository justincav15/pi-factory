// Memory owns its configuration and storage. No project file can choose the dream provider.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export interface Settings {
	dreamModel?: string;
	scheduled?: boolean;
	intervalHours: number;
	primaryTokenBudget: number;
}

export function memoryHome(agentDir: string) {
	return join(resolve(agentDir), "memory");
}

export function projectKey(cwd: string): string {
	try {
		// A Pi session started by a Git hook can inherit another repository's identity.
		const env = { ...process.env };
		for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
		const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			env,
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2500,
		}).trim();
		return realpathSync(common);
	} catch {
		return realpathSync(cwd);
	}
}

export function loadSettings(home: string): Settings {
	const path = join(home, "config.json");
	if (!existsSync(path)) return { intervalHours: 6, primaryTokenBudget: 512 };
	const value: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!value || typeof value !== "object") throw new Error("Expected a memory configuration object.");
	const model = "dreamModel" in value ? value.dreamModel : undefined;
	const hours = "intervalHours" in value ? value.intervalHours : 6;
	const budget = "primaryTokenBudget" in value ? value.primaryTokenBudget : 512;
	const config = settings(model, hours, budget);
	if ("scheduled" in value) {
		if (typeof value.scheduled !== "boolean") throw new Error("Expected a boolean scheduled setting.");
		config.scheduled = value.scheduled;
	}
	return config;
}

const loaded = new Map<string, { version: string; settings: Settings }>();

/** Recall runs on every model request. Reparse only after the file is replaced, including by another process. */
export function currentSettings(home: string): Settings {
	// saveSettings renames a new file into place, so the inode changes even within one clock tick.
	const stat = statSync(join(home, "config.json"), { throwIfNoEntry: false });
	const version = stat ? `${stat.ino}:${stat.mtimeMs}` : "";
	const cached = loaded.get(home);
	if (cached?.version === version) return cached.settings;
	const settings = loadSettings(home);
	loaded.set(home, { version, settings });
	return settings;
}

/** Support both chat shorthand and named CLI options. Reject typos before touching a timer. */
export function configuration(args: string[], previous: Settings) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			model: { type: "string" },
			"interval-hours": { type: "string" },
			manual: { type: "boolean" },
		},
	});
	const model = values.model ?? positionals.shift();
	if (!model) throw new Error("Specify provider/model.");
	const hours = values["interval-hours"] ?? positionals.shift();
	if (positionals.length) throw new Error("Provide one model and at most one interval.");
	const config = settings(
		model,
		hours === undefined ? previous.intervalHours : Number(hours),
		previous.primaryTokenBudget,
	);
	return { ...config, dreamModel: model, scheduled: !values.manual };
}

function settings(model: unknown, hours: unknown, budget: unknown): Settings {
	if (model !== undefined && (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model)))
		throw new Error("Choose an exact provider/model for dreaming.");
	if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 8760)
		throw new Error("Dream interval must be 1 to 8760 whole hours.");
	if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 128 || budget > 8192)
		throw new Error("Primary budget must be 128 to 8192 estimated tokens.");
	return { dreamModel: model, intervalHours: hours, primaryTokenBudget: budget };
}

export function saveSettings(home: string, config: Settings): void {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const temp = join(home, `config.${process.pid}.tmp`);
	writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, join(home, "config.json"));
}
