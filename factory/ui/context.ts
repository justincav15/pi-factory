// Project the current prompt configuration or the last observed system message, never a conversation payload.
import { getCurrentSystemPrompt, type SystemMessage } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Factory } from "../core/factory.ts";
import { resolveProfile } from "../core/permissions.ts";
import { leadPrompt, previewIdentity, roleInstructions } from "../pi/context.ts";
import { personalInstructions } from "../pi/instructions.ts";

type Source = { path: string; content: string };
export function observation(head: SystemMessage, files: Source[]) {
	const { factory, factory_personal, memory, factory_context, ...sections } = head.sections ?? {};
	const base = { ...head, sections };
	return {
		system: getCurrentSystemPrompt([base]),
		role: factory,
		personal: factory_personal,
		primary: memory ?? factory_context,
		files,
		time: Date.now(),
	};
}
export type Observation = ReturnType<typeof observation>;

export function memoryRequest(pi: ExtensionAPI, request: object) {
	let result:
		| { enabled?: boolean; error?: string; primary?: string; budget?: number; selected?: unknown[] }
		| undefined;
	pi.events.emit("pi-memory:strata", {
		request,
		respond: (data: typeof result) => {
			result = data;
		},
	});
	if (result?.error) throw new Error(result.error);
	return result ?? { enabled: false };
}

export function contextView(
	factory: Factory,
	session: AgentSession,
	pi: ExtensionAPI,
	dir: string,
	trusted: boolean,
	initial: string,
	observed: Map<string, Observation>,
	key: string,
	previous: boolean,
) {
	const run = factory.state.runs.get(key);
	const name = run?.assignment.profile ?? (key || "lead");
	const lead = name === "lead";
	const loader = session.resourceLoader;
	const sources = trusted ? Object.keys(factory.config.researchSources ?? {}) : [];
	const record = observed.get(run?.id ?? name);
	const last = previous ? record : undefined;
	const resolved = lead
		? undefined
		: run
			? { profile: run.profile, workspace: run.assignment.workspace }
			: resolveProfile(factory.profiles, { profile: name, objective: "" });
	const role = resolved
		? roleInstructions(name, resolved.workspace, resolved.profile, factory.profiles, sources)
		: leadPrompt(factory.profiles, true, sources);
	const memory = memoryRequest(pi, {
		section: "context",
		assignment: lead ? undefined : { objective: run?.assignment.objective ?? "", scope: run?.assignment.scope ?? [] },
	});
	const personal = trusted && lead ? personalInstructions(dir) : undefined;
	const append = loader.getAppendSystemPromptSources();
	const opening = loader.getSystemPrompt() ? initial : previewIdentity(initial);
	const primary = !memory.enabled ? "" : last ? (last.primary ?? "") : (memory.primary ?? "");
	return {
		name,
		lead,
		trusted,
		observedAt: record?.time,
		previous: !!last,
		system: last?.system ?? (lead ? opening : role),
		role: last?.role ?? role,
		files: last?.files ?? (lead ? loader.getAgentsFiles().agentsFiles : (record?.files ?? [])),
		systemSource: lead ? loader.getSystemPromptSource()?.path : undefined,
		append: lead
			? loader
					.getAppendSystemPrompt()
					.map((content, i) => ({ path: append[i]?.path ?? "Appended instructions", content }))
			: [],
		enabled: !!memory.enabled,
		primary,
		selected: primary === memory.primary ? memory.selected : [],
		budget: memory.budget,
		personal: last ? undefined : personal,
		observedPersonal: last?.personal,
	};
}
