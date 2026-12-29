// Dispatch private memory commands before loading Pi chat defaults or Factory profiles.
import { existsSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function option(name) {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}
const dir = resolve(
	(option("--agent-dir") || process.env.PI_CODING_AGENT_DIR || "~/.pi/agent").replace(/^~(?=\/|$)/, homedir()),
);
const memory = resolve(import.meta.dirname, "../pi-memory");
const commandIndex = args[0] === "--agent-dir" ? 2 : 0;
const help = args.length === commandIndex + 1 && ["-h", "--help"].includes(args[commandIndex]);
if (help) {
	// execve replaces the process, so flush the launcher commands before Pi prints its own help.
	writeSync(
		1,
		`Pi Factory

  pi-factory                   Start a terminal session in this project
  pi-factory ui                Open a local browser workspace via a private URL
  pi-factory ui --continue     Resume the latest session in this directory
  pi-factory ui --help         Show browser options
  pi-factory memory --help     Show memory management commands

Put --agent-dir PATH before the command to use a separate Pi directory.
The Pi commands and options below apply to the terminal launcher.

`,
	);
}
if (args[commandIndex] === "ui") {
	process.env.PI_CODING_AGENT_DIR = dir;
	process.execve(
		process.execPath,
		[process.execPath, join(import.meta.dirname, "ui/server.ts"), ...args.slice(commandIndex + 1)],
		process.env,
	);
}
if (args[commandIndex] === "memory") {
	// Management commands may contain private notes. Never fall through to the chat prompt.
	if (!existsSync(join(memory, "cli.ts"))) {
		console.error("Pi Memory is unavailable. Install the sibling pi-memory package to use this command.");
		process.exit(1);
	}
	process.execve(
		process.execPath,
		[process.execPath, join(memory, "cli.ts"), ...args.slice(0, commandIndex), ...args.slice(commandIndex + 1)],
		process.env,
	);
}
async function addChatDefaults(cli) {
	const { loadConfig, THINKING_LEVELS } = await import("./core/config.ts");
	let lead;
	try {
		lead = loadConfig(dir).profiles.lead;
	} catch (error) {
		writeSync(2, `pi-factory: ${error.message}\n`);
		// Pi can still show its help, but never start a chat without the configured roles.
		if (help) return;
		process.exit(1);
	}
	cli.push("-e", join(import.meta.dirname, "index.ts"));
	// The package is optional. Loading the Factory extension directly never loads siblings.
	if (existsSync(join(memory, "index.ts"))) cli.push("-e", join(memory, "index.ts"));
	if (!args.includes("--model")) cli.push("--model", lead.model);
	const model = option("--model");
	const hasThinkingSuffix = THINKING_LEVELS.some((level) => model?.endsWith(`:${level}`));
	if (!args.includes("--thinking") && !hasThinkingSuffix) cli.push("--thinking", lead.thinking);
}

// Resolve pinned Pi only for the terminal. Administrative commands do not need Factory settings.
const cli = [join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js")];
const commands = ["auth", "install", "remove", "update", "list", "config", "mcp"];
if (!commands.includes(args[commandIndex])) await addChatDefaults(cli);
process.execve(process.execPath, [process.execPath, ...cli, ...args], process.env);
