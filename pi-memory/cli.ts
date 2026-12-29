// Optional checkout entry point. Standalone Pi users have the same controls via /memory.
import { join, resolve } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { cliHelp, command } from "./src/commands.ts";
import { createHost, runWorker } from "./src/pi/runtime.ts";

async function main(args: string[]) {
	const option = args.indexOf("--agent-dir");
	if (option >= 0) {
		const directory = args.splice(option, 2)[1];
		if (!directory || directory.startsWith("--") || args.includes("--agent-dir"))
			throw new Error("Specify a single path for --agent-dir.");
		process.env.PI_CODING_AGENT_DIR = directory;
	}
	if (["help", "--help", "-h"].includes(args[0])) return console.log(cliHelp);
	const agentDir = resolve(getAgentDir());
	const cwd = process.cwd();
	// Reading status or editing memory needs no model runtime, credentials or network.
	let modelRegistry: ModelRegistry | undefined;
	async function registry() {
		modelRegistry ??= new ModelRegistry(
			await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
				allowModelNetwork: false,
			}),
		);
		return modelRegistry;
	}

	if (args[0] === "run-due") return runWorker(agentDir, cwd, registry);
	if (new ProjectTrustStore(agentDir).get(cwd) === false) throw new Error("This project is untrusted.");
	const launch = [process.execPath, ...process.execArgv, process.argv[1], "run-due", "--agent-dir", agentDir];
	const host = createHost(agentDir, cwd, registry, launch);
	try {
		console.log(await command(host, args));
	} finally {
		host.store.close();
	}
}

main(process.argv.slice(2)).catch((error) => {
	console.error(String(error));
	process.exitCode = 1;
});
