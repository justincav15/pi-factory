// Serve the local browser workspace and notify authenticated tabs when the live Pi branch changes.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { openWorkspace, sessions } from "./workspace.ts";

const assets = new Map<string, { type: string; body: string | Buffer }>();
function asset(path: string) {
	const name = path === "/" ? "index.html" : path.slice(1);
	if (!/^(index\.html|latin\.woff2|OFL\.txt|[a-z-]+\.(css|ts))$/.test(name)) throw new Error("Unknown asset.");
	if (!assets.has(name)) {
		const source = readFileSync(join(import.meta.dirname, "client", name));
		if (name === "latin.woff2") assets.set(name, { type: "font/woff2", body: source });
		else {
			const script = name.endsWith(".ts");
			const type = script ? "javascript" : name.endsWith(".css") ? "css" : name === "OFL.txt" ? "plain" : "html";
			const text = source.toString("utf8");
			assets.set(name, { type: `text/${type}; charset=utf-8`, body: script ? stripTypeScriptTypes(text) : text });
		}
	}
	return assets.get(name)!;
}

async function payload(req: IncomingMessage) {
	if (req.headers["content-type"] !== "application/json") throw new Error("Expected JSON.");
	let size = 0;
	const data: Buffer[] = [];
	for await (const chunk of req) {
		size += chunk.length;
		if (size > 1024 * 1024) throw new Error("Request exceeds 1 MiB.");
		data.push(chunk);
	}
	return JSON.parse(Buffer.concat(data).toString("utf8"));
}

export async function serve({
	cwd = process.cwd(),
	port = 0,
	extension,
	noMemory,
	continuing = false,
}: {
	cwd?: string;
	port?: number;
	extension?: ExtensionFactory;
	noMemory?: boolean;
	continuing?: boolean;
} = {}) {
	const token = randomBytes(32).toString("hex");
	const clients = new Set<ServerResponse>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	function notify() {
		timer ??= setTimeout(() => {
			timer = undefined;
			for (const client of clients) if (!client.writableNeedDrain) client.write("data: refresh\n\n");
		}, 120);
	}
	const options = { cwd, notify, extension, noMemory };
	let app: Awaited<ReturnType<typeof openWorkspace>>;
	let switching = false;
	async function switchTo(key: string) {
		if (app.busy()) throw new Error("Finish or cancel active work before switching sessions.");
		switching = true;
		try {
			const file = key ? (await sessions(cwd)).find((s) => s.id === key)?.path : undefined;
			if (key && !file) throw new Error("Unknown session.");
			if (app.busy()) throw new Error("The lead has new work. Try again when idle.");
			const next = await openWorkspace(options, file);
			const previous = app;
			app = next;
			await previous.close();
			return { id: app.id };
		} finally {
			switching = false;
			notify();
		}
	}
	let host = "";
	const server = createServer(async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'; img-src 'self' data:",
		);
		function json(value: unknown, status = 200) {
			res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(value ?? {}));
		}
		try {
			if (!host || req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`))
				return json({ error: "Forbidden origin." }, 403);
			const { pathname, searchParams } = new URL(req.url ?? "/", `http://${host}`);
			if (!pathname.startsWith("/api/")) {
				try {
					const file = asset(pathname);
					res.writeHead(200, { "Content-Type": file.type });
					res.end(file.body);
				} catch {
					return json({ error: "Not found." }, 404);
				}
				return;
			}
			if (req.headers.authorization !== `Bearer ${token}`)
				return json({ error: "Open the private URL printed by pi-factory ui." }, 401);
			const key = searchParams.get("id") ?? "";
			if (req.method === "GET") {
				switch (pathname) {
					case "/api/metrics":
						if (switching || searchParams.get("session") !== app.id)
							return json({ error: "Session changed. Refresh and try again." }, 409);
						return json(app.metrics());
					case "/api/context":
					case "/api/strata": {
						if (switching || searchParams.get("session") !== app.id)
							return json({ error: "Session changed. Refresh and try again." }, 409);
						if (pathname === "/api/context") return json(app.context(key, searchParams.get("previous") === "1"));
						return json(
							app.strata({
								section: searchParams.get("section"),
								id: key,
								query: searchParams.get("q") ?? "",
								offset: Number(searchParams.get("offset")),
								sessionFilter: searchParams.get("chat") || undefined,
							}),
						);
					}
					case "/api/state":
						return json(app.state());
					case "/api/sessions":
						return json((await sessions(cwd)).map(({ id, name, modified }) => ({ id, name, modified })));
					case "/api/settings":
						return json(await app.settings());
					case "/api/artifact":
						return json({ text: app.artifact(key) });
					case "/api/trace":
						return json(app.trace(key));
					case "/api/events":
						res.writeHead(200, { "Content-Type": "text/event-stream" });
						res.write("data: connected\n\n");
						clients.add(res);
						res.on("close", () => clients.delete(res));
						res.on("drain", notify);
						return;
				}
			}
			if (req.method === "POST" && pathname === "/api/command") {
				const body = await payload(req);
				if (switching || body.session !== app.id)
					return json({ error: "Session changed. Refresh and try again." }, 409);
				const { action, id = "", text = "" } = body;
				if (typeof id !== "string" || typeof text !== "string") throw new Error("Invalid command.");
				if (action === "instructions") return json(app.instructions(body.revision, text));
				if (action === "curate") {
					const result = app.strata({
						section: "edit",
						id,
						operation: body.operation,
						text,
						revision: body.revision,
					});
					if (result.enabled === false) throw new Error("Memory is off.");
					return json(result);
				}
				if (action === "open") return json(await switchTo(id));
				if (action === "save") {
					await app.save(body);
					return json(await app.settings());
				}
				return json(await app.command(action, id, text));
			}
			json({ error: "Not found." }, 404);
		} catch (e) {
			json({ error: e instanceof Error ? e.message : String(e) }, 400);
		}
	});
	function stopListening() {
		for (const client of clients) client.end();
		server.close();
		server.closeAllConnections();
		clearTimeout(timer);
	}
	// Resuming with --no-memory persists a chat opt-out. Reserve the port before touching the session.
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No loopback port.");
		app = await openWorkspace(options, continuing ? (await sessions(cwd))[0]?.path : undefined);
		host = `127.0.0.1:${address.port}`;
	} catch (error) {
		stopListening();
		throw error;
	}
	return {
		url: `http://${host}/#${token}`,
		async close() {
			stopListening();
			await app.close();
		},
	};
}

const usage = `pi-factory [--agent-dir PATH] ui [--continue] [--port NUMBER] [--no-memory]

Open the printed private URL and keep the process running. Press Ctrl+C to stop.
  --continue    Reopen the latest session in this directory if one exists.
  --port        Use a loopback port from 1 to 65535. Omit it or use 0 for an available port.
  --no-memory   Disable recall and capture for chats opened here, including on resume.`;

async function main() {
	const { values } = parseArgs({
		options: {
			port: { type: "string" },
			continue: { type: "boolean" },
			"no-memory": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	const port = values.port ?? "0";
	if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("Use a whole number from 0 to 65535 for --port.");
	const server = await serve({
		port: Number(port),
		continuing: values.continue,
		noMemory: values["no-memory"],
	});
	console.log(`Pi Factory  ${server.url}\nKeep this URL private. Press Ctrl+C to stop the session.`);
	process.once("SIGINT", () => void server.close());
	process.once("SIGTERM", () => void server.close());
}

if (import.meta.main) {
	main().catch((error) => {
		const message =
			error.code === "EADDRINUSE" ? "Port in use. Omit --port to select an available port." : error.message;
		console.error(`pi-factory ui: ${message}\n${usage.split("\n")[0]}`);
		process.exitCode = 1;
	});
}
