// Run a verification command in its own process group so a timeout or abort also stops what it started.
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { CommandResult } from "../core/factory.ts";

const forceKillMs = 3000;
const maxOutput = 16 * 1024 * 1024;

export function runCommand(
	cwd: string,
	command: string,
	options: { signal?: AbortSignal; timeout?: number } = {},
): Promise<CommandResult> {
	const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
	const child = spawn("bash", ["-o", "pipefail", "-c", command], {
		cwd,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	const output = { stdout: "", stderr: "" };
	let bytes = 0;
	let truncated = false;
	let killed = false;
	let forceKill: NodeJS.Timeout | undefined;

	// A negative PID signals the whole group: the shell, test runners and their workers.
	const signalGroup = (signal: NodeJS.Signals) => {
		try {
			if (child.pid) process.kill(-child.pid, signal);
		} catch {}
	};
	const stop = () => {
		if (killed) return;
		killed = true;
		signalGroup("SIGTERM");
		forceKill = setTimeout(() => {
			signalGroup("SIGKILL");
			// A process that left the group can still hold the pipes open. Stop waiting for it.
			child.stdout.destroy();
			child.stderr.destroy();
		}, forceKillMs);
	};
	const timer = options.timeout ? setTimeout(stop, options.timeout) : undefined;
	if (options.signal?.aborted) stop();
	options.signal?.addEventListener("abort", stop, { once: true });

	for (const name of ["stdout", "stderr"] as const) {
		child[name].on("data", (data: Buffer) => {
			if (truncated) return;
			const room = maxOutput - bytes;
			if (data.length > room) {
				truncated = true;
				data = data.subarray(0, room);
				stop();
			}
			bytes += data.length;
			output[name] += decoders[name].write(data);
		});
	}
	child.on("error", reject);
	child.on("close", (code) => {
		clearTimeout(timer);
		clearTimeout(forceKill);
		options.signal?.removeEventListener("abort", stop);
		// The shell is gone. Clean up anything it left running in its group.
		signalGroup("SIGKILL");
		resolve({
			code: code ?? 1,
			stdout: output.stdout + decoders.stdout.end(),
			stderr: output.stderr + decoders.stderr.end(),
			killed,
			truncated,
		});
	});
	return promise;
}
