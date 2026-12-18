// Route Pi's built-ins through the caller's current worktree without changing the host process cwd.
import { constants } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type EditOperations,
	type ToolDefinition,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { AgentProfile } from "../core/config.ts";
import { LEAD } from "../core/contracts.ts";
import type { Factory } from "../core/factory.ts";
import { allowedWorkspaceTools } from "../core/permissions.ts";
import { checkWorktreePath, checkWrite } from "../workspace/scope.ts";

export function workspaceTools(getFactory: () => Factory, actor: string, profile: AgentProfile) {
	const tools: ToolDefinition[] = [];
	const allowed = allowedWorkspaceTools(profile);
	// The SDK needs a default directory at registration. Each call supplies the selected worktree.
	const defaultCwd = process.cwd();

	// Pi has already resolved @, ~ and relative paths. Check the exact target it is about to write.
	async function writable(absolute: string) {
		const factory = getFactory();
		factory.requireCapability(actor, "edit");
		const scope = actor === LEAD ? undefined : factory.state.run(actor).assignment.scope;
		checkWrite(await factory.workspaceFor(actor, "write"), absolute, scope);
		return absolute;
	}
	// Parent directories of an in-scope file can lie outside the scope, but never outside the worktree.
	async function directory(absolute: string) {
		const factory = getFactory();
		factory.requireCapability(actor, "edit");
		checkWorktreePath(await factory.workspaceFor(actor, "write"), absolute);
		return absolute;
	}
	const writes: WriteOperations = {
		writeFile: async (path, content) => writeFile(await writable(path), content, "utf-8"),
		mkdir: async (dir) => {
			await mkdir(await directory(dir), { recursive: true });
		},
	};
	const edits: EditOperations = {
		readFile: (path) => readFile(path),
		writeFile: async (path, content) => writeFile(await writable(path), content, "utf-8"),
		access: (path) => access(path, constants.R_OK | constants.W_OK),
	};

	function route<P extends TSchema, D, S>(tool: ToolDefinition<P, D, S>, mode: "read" | "write") {
		if (!allowed.includes(tool.name)) return;
		tools.push(
			defineTool({
				...tool,
				async execute(callId, params, signal, update, ctx) {
					if (actor === LEAD && mode === "write" && getFactory().detachedLead)
						throw new Error("Delegate edits and shell commands to an assignment.");
					const cwd = await getFactory().workspaceFor(actor, mode);
					return tool.execute(callId, params, signal, update, { ...ctx, cwd });
				},
			}),
		);
	}

	route(createReadToolDefinition(defaultCwd), "read");
	route(createGrepToolDefinition(defaultCwd), "read");
	route(createFindToolDefinition(defaultCwd), "read");
	route(createLsToolDefinition(defaultCwd), "read");
	route(createBashToolDefinition(defaultCwd), "write");
	route(createEditToolDefinition(defaultCwd, { operations: edits }), "write");
	route(createWriteToolDefinition(defaultCwd, { operations: writes }), "write");
	return tools;
}
