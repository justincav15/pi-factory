// On-demand context, revision and citation reader. A refresh of the board never replaces a memory draft.
import { action, date, h, type Icon, icon, type Snapshot, title } from "./common.ts";

type Item = {
	id: string;
	summary: string;
	time: number;
	revision?: number;
	kind?: string;
	personal?: boolean;
	status?: string;
	session?: string;
};
interface Revision extends Item {
	revision: number;
	approved: boolean;
	basis?: string;
	context?: string;
	alternative?: string;
	check?: string;
	knowledge:
		| { kind: "topic"; facts: string[] }
		| { kind: "skill"; when: string; steps: string[]; verify: string; avoid: string };
	evidence: string[];
}
type FileSource = { path: string; content: string };
interface Projection {
	lead: boolean;
	trusted: boolean;
	previous: boolean;
	observedAt?: number;
	system: string;
	systemSource?: string;
	append: FileSource[];
	files: FileSource[];
	role: string;
	primary: string;
	budget?: number;
	selected?: Item[];
	personal?: { revision: string; text: string };
	observedPersonal?: string;
}
interface Page {
	enabled: boolean;
	items?: Item[];
	more?: boolean;
	history?: Revision[];
	citations?: Item[];
	source?: {
		session: string;
		first: string;
		last: string;
		time: number;
		messages: { id: string; role: string; text: string; time: number }[];
	};
}
type Fetch = (path: string) => Promise<Page & Projection>;
const sections: [string, string, Icon][] = [
	["context", "Context", "strata"],
	["topics", "Topics", "folder"],
	["skills", "Skills", "terminal"],
	["sources", "Source chats", "chat"],
];
const stateText = (item: Item) =>
	item.session
		? `Chat ${item.session.slice(0, 8)}`
		: `${item.personal ? "Personal" : "Project"} · ${item.status} · v${item.revision}`;
function block(label: string, text: string, path?: string) {
	return h`<details class="prompt-block" data-fold="prompt-${path ?? label}"><summary>${icon("right", 14)}<span>${label}</span><small>${text.length.toLocaleString()} chars</small></summary>${path && h`<small>${path}</small>`}<pre>${text}</pre></details>`;
}
function marked(text: string, query: string) {
	const words = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12);
	if (!words?.length) return text;
	return text.split(new RegExp(`(${words.join("|")})`, "giu")).map((s, i) => (i % 2 ? h`<mark>${s}</mark>` : s));
}

export class Strata {
	section = "context";
	id = "";
	agent = "lead";
	previous = false;
	query = "";
	offset = 0;
	chat = "";
	revision = 0;
	editing = false;
	opened = false;
	private page?: Page & Projection;
	private generation = 0;
	private back?: { section: string; id: string; revision: number; query: string; offset: number };
	private get: Fetch;
	constructor(get: Fetch) {
		this.get = get;
	}
	async load(s: Snapshot) {
		const version = ++this.generation;
		const path = (id: string) =>
			this.section === "context"
				? `context?${new URLSearchParams({ session: s.id, id: this.agent, previous: this.previous ? "1" : "0" })}`
				: `strata?${new URLSearchParams({ session: s.id, section: this.section, id, offset: String(this.offset), q: this.query, chat: this.chat })}`;
		let page = await this.get(path(this.id));
		if (version !== this.generation) return;
		if (!this.id && page.items?.length && !matchMedia("(max-width:850px)").matches) {
			this.id = page.items[0].id;
			page = await this.get(path(this.id));
		}
		if (version === this.generation) this.page = page;
	}
	private reset() {
		this.id = "";
		this.revision = 0;
		this.editing = false;
		this.opened = false;
	}
	async go(s: Snapshot, cmd: string, key: string) {
		switch (cmd) {
			case "layer":
				this.section = key;
				this.chat = "";
				this.query = "";
				this.offset = 0;
				this.back = undefined;
				this.reset();
				break;
			case "source":
				this.back = {
					section: this.section,
					id: this.id,
					revision: this.revision,
					query: this.query,
					offset: this.offset,
				};
				this.section = "sources";
				this.query = "";
				this.chat = "";
				this.offset = 0;
				this.reset();
				this.id = key;
				this.opened = true;
				break;
			case "return":
				if (this.back) {
					Object.assign(this, this.back);
					this.back = undefined;
					this.chat = "";
					this.opened = true;
				} else this.opened = false;
				break;
			case "document":
				this.section = "topics";
				this.query = "";
				this.chat = "";
				this.offset = 0;
				this.reset();
				this.id = key;
				this.opened = true;
				break;
			case "entry":
				this.reset();
				this.id = key;
				this.opened = true;
				break;
			case "list":
				this.opened = false;
				return;
			case "chat":
				this.chat = key;
				this.query = "";
				this.offset = 0;
				this.reset();
				break;
			case "find":
				this.query = key;
				this.offset = 0;
				this.reset();
				break;
			case "page":
				this.offset = Math.max(0, this.offset + Number(key));
				this.reset();
				break;
			case "agent":
				this.agent = key;
				this.previous = key.startsWith("run-");
				break;
			case "observe":
				this.previous = key === "last";
				break;
			case "rev":
				this.revision = Number(key);
				this.editing = false;
				return;
			case "edit":
				this.editing = !this.editing;
				return;
			case "refresh":
				this.revision = 0;
				this.editing = false;
				break;
		}
		await this.load(s);
	}
	get current() {
		return this.page?.history?.[0];
	}
	get personal() {
		return this.page?.personal;
	}
	get draft() {
		return `curate-${this.id}-${this.current?.revision}`;
	}
	view(s: Snapshot) {
		const page = this.page;
		if (!page || (this.section === "context" && !page.append)) return h`<p>Loading Strata…</p>`;
		return h`<div class="page-title"><h1>Strata</h1><span class="fine">${page.enabled ? "Memory on" : "Memory off"}</span><div class="spacer"></div>${action("mem-refresh", "Refresh", "history", "", "quiet")}</div>
  <div class="strata ${this.section === "context" || !page.enabled ? "context-view" : "library"} ${this.opened ? "reading" : ""}">
  <aside class="layers">${sections.map(([id, label, ico]) => action("mem-layer", label, ico, id, `quiet ${this.section === id ? "selected" : ""}`))}</aside>
  ${this.section === "context" ? this.context(s, page) : !page.enabled ? h`<div class="strata-pane"><h2>Memory is off</h2><p>This chat has no access to stored topics, skills or source chats. Trusted Factory leads can still use personal instructions.</p></div>` : this.library(page)}
  </div>`;
	}
	private context(s: Snapshot, p: Page & Projection) {
		return h`<div class="reader" data-scroll="context"><div class="strata-pane context-body">
  <div class="row context-select"><h2>Conversation context</h2><div class="spacer"></div>
  <select id="memory-agent" aria-label="Agent context"><optgroup label="Roles">${s.roles.map((r) => h`<option value="${r.name}" ${this.agent === r.name && "selected"}>${r.name === "lead" ? "Factory lead" : title(r.name)}</option>`)}</optgroup>
  ${s.runs.length > 0 && h`<optgroup label="Assignments">${[...s.runs].reverse().map((r) => !r.workflow && h`<option value="${r.id}" ${this.agent === r.id && "selected"}>${title(r.profile)} · ${r.id.slice(4, 8)} · ${r.objective.slice(0, 50)}</option>`)}</optgroup>`}</select></div>
  <div class="row context-mode">${p.observedAt ? h`<div class="segmented">${action("mem-observe", "Current preview", undefined, "current", p.previous ? "quiet" : "quiet selected")}${action("mem-observe", "Last observed", undefined, "last", p.previous ? "quiet selected" : "quiet")}</div>${p.previous && h`<small>${date(p.observedAt)}</small>`}` : h`<small>Current preview · No observed request in this runtime</small>`}</div>
  <section><h3>System instructions</h3>
  ${p.lead || p.previous ? block("Pi system prompt", p.system, p.systemSource) : ""}
  ${(p.lead || !p.previous || p.system !== p.role) && block(p.lead ? "Factory role" : "Factory role · system prompt", p.role)}
  ${p.append.map((source) => block("Appended system prompt", source.content, source.path))}
  ${p.files.map((file) => block(file.path.split("/").at(-1) ?? "Context file", file.content, file.path))}
  ${!p.lead && h`<p class="fine">Children use their own role and the trusted workspace’s AGENTS.md. Lead prompt additions are excluded.</p>`}
  </section>
  <section><div class="row"><h3>Core memory</h3>${p.budget && h`<small>${Math.ceil(p.primary.length / 4)} / ${p.budget} estimated tokens</small>`}</div>
  ${p.primary ? h`<pre class="memory-text">${p.primary}</pre>` : h`<p class="fine">${!p.enabled ? "Memory is off for this chat." : !p.lead && !p.previous ? "Selected at dispatch from published project memory matching the assignment." : "No core memory was selected."}</p>`}
  ${p.selected?.map((item) => action("mem-document", `${item.id} · v${item.revision}`, "file", item.id, "quiet citation"))}
  </section>
  <section><h3>Personal instructions</h3>${
		p.personal
			? h`<p class="fine">Applies to the main lead from the next turn in every trusted Factory project, including chats with memory off.</p>
  <form data-form="instructions"><textarea rows="4" maxlength="2400" aria-label="Personal instructions" placeholder="Add preferences for how the lead should work…" data-draft="personal-${p.personal.revision}">${p.personal.text}</textarea><div class="row end"><button class="btn primary">Save instructions</button></div></form>`
			: p.observedPersonal
				? h`<pre>${p.observedPersonal}</pre>`
				: h`<p class="fine">${!p.lead ? "Excluded from child assignments." : !p.trusted ? "Personal instructions require a trusted project." : "No personal instructions were included."}</p>`
  }
  </section>
  </div></div>`;
	}
	private library(page: Page) {
		const sources = this.section === "sources";
		const items = page.items ?? [];
		return h`<div class="memory-list"><form data-form="find-memory"><input type="search" aria-label="Search this layer" maxlength="200" placeholder="Search ${sources ? "source chats" : this.section}" name="query" value="${this.query}"><button aria-label="Search layer" class="icon-only">${icon("search", 16)}</button></form>
  ${this.chat && action("mem-chat", "All source chats", "back", "", "quiet")}
  <div class="memory-items" data-scroll="mem-${this.section}-${this.offset}">${items.map((item) => h`<button class="memory-item ${item.id === this.id ? "selected" : ""}" data-cmd="mem-entry" data-key="${item.id}"><span>${item.summary || item.id}</span><small>${stateText(item)}</small><small>${date(item.time)}</small></button>`)}
  ${!items.length && h`<p class="fine">${this.query ? "No matching entries." : sources ? "No captured turns in this view." : "No saved entries in this layer."}</p>`}</div>
  ${(this.offset > 0 || page.more) && h`<div class="row pages">${this.offset > 0 && action("mem-page", "Previous", "back", "-30", "quiet")}<div class="spacer"></div>${page.more && action("mem-page", "Next", "arrow", "30", "quiet")}</div>`}</div>
  <div class="reader" data-scroll="read-${this.id}-${this.revision}"><div class="strata-pane">
  ${action("mem-list", "All entries", "back", "", "quiet list-back")}
  ${this.back && action("mem-return", "Back to memory", "back", "", "quiet")}
  ${!this.id ? h`<p>Select ${sources ? "a captured turn" : "an entry"} to read it here.</p>` : sources ? this.source(page) : this.document(page)}
  </div></div>`;
	}
	private source(page: Page) {
		const source = page.source;
		if (!source)
			return h`<h2>Source unavailable</h2><p>The recorded session range could not be verified, is missing or is no longer accessible.</p>`;
		return h`<div class="row source-head"><h2>Chat · ${source.session.slice(0, 8)}</h2>${action("mem-chat", "Show this chat", "chat", source.session, "quiet")}</div>
  <p class="fine">${date(source.time)} · ${source.first} to ${source.last}</p>
  ${source.messages.map((m) => h`<section class="source-message"><div class="row"><b>${m.role === "user" ? "You" : title(m.role)}</b><small>${m.id}</small></div><p class="prose">${marked(m.text, this.query)}</p></section>`)}`;
	}
	private document(page: Page) {
		const current = this.current;
		const doc = page.history?.find((d) => d.revision === this.revision) ?? current;
		if (!current || !doc) return h`<p>This revision is unavailable.</p>`;
		const k = doc.knowledge;
		const latest = current.revision === doc.revision;
		return h`<div class="row revision"><span class="fine">${doc.id} · ${doc.personal ? "Personal" : "Project"}</span><div class="spacer"></div>
  <select id="memory-revision" aria-label="Revision history">${page.history?.map((r) => h`<option value="${r.revision}" ${r === doc && "selected"}>v${r.revision} · ${r.status}${r === current ? " · latest" : ""}</option>`)}</select></div>
  <h2>${doc.summary}</h2><p class="fine">${doc.approved ? "Operator approved" : title(doc.basis ?? "Legacy")} · ${date(doc.time)}</p>
  ${k.kind === "topic" ? h`<ul>${k.facts.map((f) => h`<li>${marked(f, this.query)}</li>`)}</ul>` : h`<h3>When to use</h3><p>${k.when}</p><ol>${k.steps.map((step) => h`<li>${marked(step, this.query)}</li>`)}</ol><h3>Verify</h3><p>${k.verify}</p><h3>Avoid</h3><p>${k.avoid}</p>`}
  ${doc.context && h`<h3>Context</h3><p>${doc.context}</p>`}${doc.check && h`<pre>${doc.check}</pre>`}
  ${doc.alternative && h`<h3>Alternative</h3><p>${doc.alternative}</p>`}
  <h3>Sources</h3>${
		doc.evidence.length
			? doc.evidence.map((id) => {
					const citation = page.citations?.find((item) => item.id === id);
					return h`<button class="source-link" data-cmd="mem-source" data-key="${id}" title="${id}">${icon("chat", 16)}<span>${citation?.summary ?? "Source unavailable"}<small>${citation ? `${stateText(citation)} · ${date(citation.time)}` : id}</small></span>${icon("right", 15)}</button>`;
				})
			: h`<p class="fine">No linked sources for this revision.</p>`
  }
  <div class="row memory-actions">${
		latest
			? h`${action("mem-edit", this.editing ? "Close editor" : "Correct")}
  ${(!doc.approved || doc.status !== "published") && action("mem-confirm", "Approve", undefined, "approve")}
  ${doc.status !== "retired" && action("mem-confirm", "Retire", undefined, "retire", "quiet danger")}`
			: action("mem-confirm", `Restore v${doc.revision}`, "history", "rollback")
  }</div>
  ${
		this.editing &&
		latest &&
		h`<form data-form="correction"><label>Replace ${k.kind === "topic" ? "facts" : "steps"} with an operator correction
  <textarea rows="5" required maxlength="1200" data-draft="${this.draft}">${(k.kind === "topic" ? k.facts : k.steps).join("\n")}</textarea></label>
  <p class="fine">Publishes a new revision. Prior evidence stays with the original revision.</p><button class="btn primary">Review correction</button></form>`
  }`;
	}
}
