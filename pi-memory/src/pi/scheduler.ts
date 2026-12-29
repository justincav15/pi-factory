// A separate timer per Pi agent directory. Unit files contain executable paths, never credentials.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function quote(value: string) {
	if (/[\n\r\0]/.test(value)) throw new Error("Invalid systemd path.");
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;
}

export function timerName(home: string) {
	return `pi-memory-${createHash("sha256").update(home).digest("hex").slice(0, 12)}`;
}

export function units(home: string, launch: string[]) {
	if (/[\r\n\0]/.test(home)) throw new Error("Invalid memory directory.");
	const condition = [process.execPath, fileURLToPath(new URL("./due.mjs", import.meta.url)), home];
	return {
		service: `[Unit]
Description=Refine queued Pi memories
[Service]
Type=oneshot
UMask=0077
WorkingDirectory=${home.replaceAll("%", "%%")}
ExecCondition=${condition.map(quote).join(" ")}
ExecStart=${launch.map(quote).join(" ")}
`,
		timer: `[Unit]
Description=Check for due Pi memory batches
[Timer]
OnCalendar=*-*-* *:00/15:00
Persistent=true
[Install]
WantedBy=timers.target
`,
	};
}

// A plain Pi installation supplies peer modules through its extension loader.
// Re-enter only this package in a noninteractive, temporary session with no prompt.
export function piWorker(agentDir: string) {
	const argv = [process.execPath];
	const preload = process.execArgv.indexOf("--import");
	if (preload >= 0 && process.execArgv[preload + 1]?.endsWith("/source-resolver.ts"))
		argv.push("--import", process.execArgv[preload + 1]);
	return [
		...argv,
		resolve(process.argv[1] ?? process.execPath),
		"--agent-dir",
		agentDir,
		"--offline",
		"--no-extensions",
		"-e",
		fileURLToPath(new URL("../../index.ts", import.meta.url)),
		"--no-tools",
		"--no-skills",
		"--no-session",
		"--memory-run-due",
		"-p",
	];
}

export function manageTimer(home: string, launch?: string[]) {
	const name = timerName(home);
	const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
	const service = join(dir, `${name}.service`);
	const timer = join(dir, `${name}.timer`);
	const systemctl = (...args: string[]) =>
		execFileSync("systemctl", ["--user", ...args], { stdio: "pipe", timeout: 15000 });
	if (launch) {
		const contents = units(home, launch);
		mkdirSync(dir, { recursive: true });
		writeFileSync(service, contents.service, { mode: 0o600 });
		writeFileSync(timer, contents.timer, { mode: 0o600 });
		systemctl("daemon-reload");
		systemctl("enable", "--now", `${name}.timer`);
	} else {
		// Manual-only installations have no units and may not have systemd at all.
		if (!existsSync(timer) && !existsSync(service)) return;
		systemctl("disable", "--now", `${name}.timer`);
		rmSync(timer, { force: true });
		rmSync(service, { force: true });
		systemctl("daemon-reload");
	}
}
