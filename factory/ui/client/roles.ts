// Edit inherited Factory profiles as a draft, keeping unchanged settings inherited.
import type { AgentProfile, Capability } from "../../core/config.ts";
import type { Settings } from "../settings.ts";
import { action, bot, fold, h, icon, title } from "./common.ts";

/** What each permission lets a role do, in the operator's words. */
const abilities: Record<Capability, [string, string]> = {
	delegate: ["Lead agents", "Start other agents and decide on their work"],
	workflow: ["Start workflows", "Run ready-made steps with several agents"],
	edit: ["Edit files", "Change files in its own copy of the project"],
	verify: ["Run checks", "Run a command and record the result as evidence"],
	research: ["Research", "Query the sources you approved"],
};
const toolHelp: Record<string, string> = {
	read: "Open files",
	grep: "Search inside files",
	find: "Find files by name",
	ls: "List folders",
	edit: "Change part of a file",
	write: "Create or replace a file",
	bash: "Run shell commands",
};
const deliveryModes = [
	["local", "Keep verified commits local", "Local commits"],
	["pr", "Push and open a pull request", "Opens pull requests"],
	["merge", "Open a pull request and merge when ready", "Merges when ready"],
];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class RoleEditor {
	data: Settings;
	name = "lead";
	/** The settings every role shares, shown in place of one role. */
	team = false;
	dirty = false;
	saved = false;
	constructor(settings: Settings) {
		this.data = settings;
	}
	names() {
		return [...new Set(["lead", ...Object.keys(this.data.defaults), ...Object.keys(this.data.overrides)])];
	}
	/** What a role starts from. A custom role never takes over the description of the role it extends. */
	private inherited(name: string) {
		const extended = this.data.overrides[name]?.extends ?? name;
		const base = this.data.defaults[extended];
		return extended === name ? base : { ...base, purpose: undefined };
	}
	profile(name: string) {
		return { ...this.inherited(name), ...this.data.overrides[name] };
	}
	change() {
		this.saved = false;
		this.dirty = true;
	}
	select(name: string) {
		this.name = name;
		this.team = false;
	}
	add(name: string, base: string) {
		if (!/^[a-zA-Z][\w-]*$/.test(name) || this.names().includes(name) || Object.hasOwn(Object.prototype, name))
			throw new Error(
				"Choose a unique role ID starting with a letter. Use letters, digits, hyphens or underscores.",
			);
		this.data.overrides[name] = { extends: base, model: this.profile(base).model };
		this.select(name);
		this.change();
	}
	preset() {
		const profiles = this.data.overrides;
		if (!this.names().includes("fastReviewer"))
			profiles.fastReviewer = {
				extends: "reviewer",
				model: "deepseek/deepseek-flash",
				purpose: "Reviews a routine change with fresh eyes. Use reviewer when the judgment is hard.",
			};
		for (const [name, base, purpose, instructions] of [
			[
				"researchLead",
				"domainLead",
				"Runs a research question. Splits it between agents and returns one cited answer.",
				"Split the question into parts that can be answered on their own and give each to an agent. Settle contradictions against the sources. Return one answer with its citations.",
			],
			[
				"researcher",
				"scout",
				"Answers one narrow question from approved sources, with citations.",
				"Answer one narrow question. Publish what you find with its sources, and say what you could not confirm.",
			],
			[
				"writer",
				"scout",
				"Writes a clear draft from the evidence you pin.",
				"Write only from the pinned evidence. Publish the draft as a document and list every claim you could not support.",
			],
			[
				"editor",
				"reviewer",
				"Challenges a draft. Finds unsupported claims, gaps and unclear writing.",
				"Check each claim against its evidence. Point to the exact passage that is unsupported, missing something or unclear.",
			],
		]) {
			if (!this.names().includes(name))
				profiles[name] = {
					extends: base,
					model: this.profile(base).model,
					team: "Research & writing",
					purpose,
					instructions,
					tools: ["read", "grep", "find", "ls"],
					capabilities: name === "researchLead" ? ["delegate"] : name === "researcher" ? ["research"] : [],
				};
		}
		for (const name of ["scout", "worker", "researcher", "writer"]) {
			profiles[name] = { ...profiles[name], model: "deepseek/deepseek-flash" };
		}
		this.select("worker");
		this.change();
	}
	update(form: HTMLFormElement) {
		this.apply(new FormData(form), (name) => form.elements.namedItem(name) !== null);
	}
	/** Take only the settings the form shows. An unchecked box is a choice, but a missing field is not. */
	apply(values: FormData, shows: (name: string) => boolean) {
		const text = (key: string) => String(values.get(key) ?? "").trim();
		const list = (key: string) => values.getAll(key).map(String);
		if (shows("limit")) this.data.limit = text("limit") ? Number(text("limit")) : null;
		if (shows("delivery") && this.data.delivery) this.data.delivery.mode = text("delivery");
		const fields: { [K in keyof AgentProfile]?: () => AgentProfile[K] } = {
			model: () => text("model"),
			thinking: () => text("thinking") as AgentProfile["thinking"],
			purpose: () => text("purpose") || undefined,
			team: () => text("team") || undefined,
			instructions: () => text("instructions"),
			tools: () => list("tools"),
			capabilities: () => list("capabilities") as Capability[],
			alsoCalls: () => (list("alsoCalls").length ? list("alsoCalls") : undefined),
		};
		const base = this.inherited(this.name);
		const current = this.profile(this.name);
		for (const [key, read] of Object.entries(fields) as [keyof AgentProfile, () => unknown][]) {
			if (!shows(key)) continue;
			const value = read();
			if (same(current[key], value)) continue;
			this.data.overrides[this.name] ??= {};
			const spec = this.data.overrides[this.name];
			if (same(base[key], value)) delete spec[key];
			else Object.assign(spec, { [key]: value });
		}
		this.change();
	}
	remove() {
		if (this.data.defaults[this.name]) throw new Error("Built-in profiles cannot be removed.");
		for (const spec of Object.values(this.data.overrides)) {
			if (spec.alsoCalls?.includes(this.name)) spec.alsoCalls = spec.alsoCalls.filter((n) => n !== this.name);
		}
		delete this.data.overrides[this.name];
		this.select("lead");
		this.change();
	}
	view() {
		const { limit, delivery } = this.data;
		const shared = [
			limit ? `${limit} at once` : "No agent limit",
			deliveryModes.find(([mode]) => mode === (delivery?.mode ?? "local"))?.[2],
		];
		return h`<div class="page-title"><h1>Roles</h1><div class="spacer"></div>${action("hybrid", "Hybrid preset", "spark")}${action("add-role", "New role", "plus", "", "btn primary")}</div>
		<div class="role-layout"><div class="role-list" data-scroll="roles">
		<button data-cmd="team-settings" class="person shared ${this.team && "selected"}"><span class="bot">${icon("settings", 18)}</span><span>Team settings<small>${shared.join(" · ")}</small></span></button>
		${this.names().map((n) => h`<button data-cmd="role" data-key="${n}" class="person ${!this.team && n === this.name && "selected"}">${bot(n)}<span>${title(n)}<small>${this.profile(n).model.split("/").at(-1)}</small></span></button>`)}</div>
		<form data-form="roles" id="profile" data-scroll="profile-${this.team ? "" : this.name}">
		${this.team ? this.sharedFields() : this.roleFields()}
		<div class="save-bar"><span>${this.saved ? "Saved. Start or reopen a session to apply." : this.dirty ? "Unsaved changes · applies next session" : "Shared with the CLI · applies next session"}</span><button type="button" data-cmd="discard" class="quiet" ${!this.dirty && "hidden"}>Discard</button><button class="btn primary">${icon("check", 16)} Save changes</button></div>
		</form></div>`;
	}
	private sharedFields() {
		const { limit, delivery } = this.data;
		return h`<div class="row"><h2>Team settings</h2></div><p class="fine">These apply to every role.</p>
		<label>Agents working at once<input name="limit" type="number" min="1" step="1" value="${limit}" placeholder="No limit · the lead manages the queue"></label>
		${
			delivery
				? h`<label>Project delivery<select name="delivery">${deliveryModes.map(([mode, label]) => h`<option value="${mode}" ${delivery.mode === mode && "selected"}>${label}</option>`)}</select></label><p class="fine">${delivery.repository} → ${delivery.base} · Applies to this checkout. Merge requires passing checks and reviews.</p>`
				: h`<h3>Project delivery</h3><p class="fine">Verified work stays in local commits. A trusted project with a GitHub origin can also open pull requests.</p>`
		}`;
	}
	private roleFields() {
		const { data, name } = this;
		const lead = name === "lead";
		const p = this.profile(name);
		const names = this.names();
		const teams = [...new Set(names.map((n) => this.profile(n).team ?? "Engineering"))];
		const ready = data.models.some((m) => m.key === p.model && m.ready);
		const checks = (field: string, options: [string, string, string?][], checked: readonly string[]) =>
			h`<div class="checks">${options.map(([value, label, help]) => h`<label><input type="checkbox" name="${field}" value="${value}" ${checked.includes(value) && "checked"}><span>${label}${help && h`<small>${help}</small>`}</span></label>`)}</div>`;
		const can = data.capabilities.filter((c) => p.capabilities.includes(c)).map((c) => abilities[c][0].toLowerCase());
		return h`<div class="row">${bot(name)}<h2>${title(name)}</h2><span class="mono">${name}</span><div class="spacer"></div>${!data.defaults[name] && action("remove-role", "Remove", undefined, "", "quiet danger")}</div>
		<div class="field-pair"><label>Model<input required name="model" list="models" value="${p.model}" autocomplete="off"></label>
		<datalist id="models">${data.models.filter((m) => m.ready || m.key === p.model).map((m) => h`<option value="${m.key}">${m.ready ? "Configured" : "Requires authentication"}</option>`)}</datalist>
		<label>Thinking<select name="thinking">${data.levels.map((level) => h`<option ${p.thinking === level && "selected"}>${level}</option>`)}</select></label></div>
		<p id="model-note" class="fine">${ready ? "Provider configured in Pi." : "Check this provider’s credentials in Pi before dispatch."} Enter any registered provider/model.</p>
		${!lead && h`<label>When to use it<input name="purpose" value="${p.purpose}" maxlength="120" placeholder="Leads see this line when they choose a role"></label>`}
		<label>Instructions<textarea name="instructions" rows="5">${p.instructions}</textarea></label>
		<div class="folds">${fold(
			"role-permissions",
			"Permissions",
			can.length ? can.join(", ") : "read only",
			h`<h4>What it may do</h4>${checks(
				"capabilities",
				data.capabilities.map((c) => [c, ...abilities[c]]),
				p.capabilities,
			)}
			<h4>Tools it gets</h4>${checks(
				"tools",
				data.tools.map((tool) => [tool, tool, toolHelp[tool]]),
				p.tools,
			)}
			<p class="fine">A read-only assignment never gets the edit or shell tools. The live lead delegates edits and commands.</p>`,
		)}
		${
			!lead &&
			fold(
				"role-team",
				"Team",
				p.team ?? "Engineering",
				h`<label>Team name<input name="team" list="teams" placeholder="Engineering" value="${p.team}" maxlength="120"></label>
			<datalist id="teams">${teams.map((team) => h`<option>${team}</option>`)}</datalist>
			<h4>Roles it can also call</h4><p class="fine">A role that leads agents can call its own team and these.</p>${checks(
				"alsoCalls",
				names.filter((n) => n !== "lead" && n !== name).map((n) => [n, title(n)]),
				p.alsoCalls ?? [],
			)}`,
			)
		}</div>`;
	}
}
