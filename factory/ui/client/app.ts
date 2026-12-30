// Keep navigation, drafts and focus local while the server owns all Factory state.

import { activity } from "./activity.ts";
import { BoardView } from "./board-view.ts";
import { action, cost, h, type Icon, icon, money, pending, type Snapshot } from "./common.ts";
import { chat, drawer, history, inspector, kindOf, log } from "./details.ts";
import { inbox } from "./inbox.ts";
import { RoleEditor } from "./roles.ts";
import { search } from "./search.ts";
import { Strata } from "./strata.ts";
import { tree } from "./tree.ts";

const get = (id: string) => document.getElementById(id)!;
const panel = get("drawer") as HTMLDialogElement;
const popup = get("popup") as HTMLDialogElement;
const main = get("main");
const token = location.hash.slice(1) || sessionStorage.getItem("pi-token") || "";
if (location.hash) {
	sessionStorage.setItem("pi-token", token);
	window.history.replaceState(null, "", location.pathname);
}
const headers = { Authorization: `Bearer ${token}` };
async function api(path: string, body?: object) {
	const res = await fetch(
		`/api/${path}`,
		body
			? { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) }
			: { headers },
	);
	const data = await res.json();
	if (!res.ok) throw new Error(data.error || res.statusText);
	return data;
}
let s: Snapshot;
let view = "board",
	filter = "",
	selected = "",
	resolved = false,
	connected = false;
let board = new BoardView();
let editor: RoleEditor | undefined;
let strata = new Strata(api);
let pendingEdit: { operation: string; id: string; revision: number; text: string; draft: string } | undefined;
let stack: string[] = [];
const cache = new Map<string, string>();
const folds = new Map<string, boolean>();
matchMedia("(min-width:821px)").addEventListener("change", (e) => {
	folds.set("agents", e.matches);
	const roster = main.querySelector<HTMLDetailsElement>(".people");
	if (roster) roster.open = e.matches;
});
const drafts = new Map<string, string>();
const choices = new Map<string, string>();
let timer: number;
function notify(error: unknown) {
	const el = get("notice");
	el.textContent = error instanceof Error ? error.message : String(error);
	el.showPopover();
	window.clearTimeout(timer);
	timer = window.setTimeout(() => {
		el.hidePopover();
	}, 6000);
}
function command(action: string, id = "", text = "", options?: object) {
	return api("command", { action, id, text, session: s.id, ...options });
}
function showPopup(content: ReturnType<typeof h>) {
	popup.innerHTML = action("close-popup", "Close", "close", "", "close-popup icon-only").value + content.value;
	popup.showModal();
	popup.querySelector("input")?.focus();
}
function confirmAction(label: string, description: string, cmd: string, key = "") {
	showPopup(
		h`<h2 id="popup-title">${label}</h2><p>${description}</p><div class="row end">${action("close-popup", "Go back")}${action(cmd, label, undefined, key, "btn primary")}</div>`,
	);
}
const nav: [string, string, string, Icon][] = [
	["board", "Work board", "Board", "board"],
	["inbox", "Decision inbox", "Decisions", "inbox"],
	["chat", "Lead conversation", "Chat", "chat"],
	["tree", "Agent tree", "Agents", "tree"],
	["activity", "Activity", "Activity", "chart"],
	["strata", "Strata", "Strata", "strata"],
	["history", "Session history", "History", "history"],
	["roles", "Configure roles", "Roles", "settings"],
];
const searchShortcut = navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K";
function chrome() {
	const count = pending(s).length;
	paint(
		get("rail"),
		h`<button class="logo" data-cmd="board" title="Pi Factory" aria-label="Pi Factory"><svg viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M4 9 16 2l12 7-12 7zm0 4 12 7 12-7v5l-12 7-12-7zm0 9 9 5v4l-9-5z"/></svg></button>
	${nav.map(([cmd, label, short, ico], i) => h`${i === 6 && h`<div class="spacer"></div>`}<button class="nav-item ${view === cmd && "selected"}" aria-label="${label}" title="${label}" data-cmd="${cmd}">${icon(ico, 20)}<span>${short}</span>${cmd === "inbox" && count > 0 && h`<b>${count}</b>`}</button>`)}`,
	);
	paint(
		get("bar"),
		h`<b>Pi Factory</b><span class="divider"></span><button data-cmd="history" class="project" title="${s.cwd}">${icon("folder", 16)}<span>${s.project}</span>${icon("down", 13)}</button>
	<button data-cmd="search" class="search" aria-label="Search session" aria-keyshortcuts="Control+K Meta+K">${icon("search", 16)}<span>Search session</span><kbd>${searchShortcut}</kbd></button>
	<div class="spacer"></div><span class="connection ${connected ? "" : "offline"}"><i class="dot"></i>${connected ? "Live" : "Reconnecting"}</span>
	<button class="cost" data-cmd="activity" title="Reported session cost, including the lead">${money(cost(s), s.metrics.pricing === "reported")}</button>${action("chat", "Chat with lead", "chat", "", "icon-only")}`,
	);
	document.title = `${(count ? `(${count}) ` : "") + s.project} · Pi Factory`;
}

// A worker finishing can reorder every button. Restore the actual control, never its old index.
function controlKey(el: HTMLElement) {
	if (el.id) return `id:${el.id}`;
	if (el.dataset.draft) return `draft:${el.dataset.draft}`;
	if (el.dataset.card) return `card:${el.dataset.card}`;
	if (el.dataset.cmd)
		return JSON.stringify([el.dataset.cmd, el.dataset.key, el.closest<HTMLElement>("[data-stream]")?.dataset.stream]);
	if (el instanceof HTMLInputElement && el.type === "radio")
		return JSON.stringify([el.form?.dataset.key, el.name, el.value]);
	if (el instanceof HTMLSelectElement || el instanceof HTMLInputElement) return `field:${el.name}`;
	if (el.tagName === "SUMMARY") return el.parentElement?.dataset.fold;
	return el.closest<HTMLElement>("form")?.dataset.form;
}

const rendered = new WeakMap<HTMLElement, string>();
function paint(el: HTMLElement, content: ReturnType<typeof h>, force = false) {
	if (!force && rendered.get(el) === content.value) {
		for (const field of el.querySelectorAll<HTMLTextAreaElement>("textarea[data-draft]")) {
			const text = drafts.get(field.dataset.draft!) ?? field.defaultValue;
			if (field.value !== text) field.value = text;
		}
		return;
	}
	rendered.set(el, content.value);
	const intent = el.querySelector<HTMLSelectElement>("select[name=intent]")?.value;
	const scroll = new Map(
		[...el.querySelectorAll<HTMLElement>("[data-scroll]")].map((n) => [
			n.dataset.scroll,
			[n.scrollLeft, n.scrollTop],
		]),
	);
	const active = document.activeElement;
	const focus = active instanceof HTMLElement && el.contains(active) ? controlKey(active) : undefined;
	const input = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : undefined;
	const chatEl = el.querySelector(".chat-log");
	const bottom = !chatEl || chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 65;
	el.innerHTML = content.value;
	for (const detail of el.querySelectorAll<HTMLDetailsElement>("details[data-fold]")) {
		const open = folds.get(detail.dataset.fold!);
		if (open !== undefined) detail.open = open;
	}
	const delivery = el.querySelector<HTMLSelectElement>("select[name=intent]");
	if (intent && delivery) delivery.value = intent;
	for (const ta of el.querySelectorAll<HTMLTextAreaElement>("textarea[data-draft]"))
		ta.value = drafts.get(ta.dataset.draft!) ?? ta.defaultValue;
	if (focus) {
		const replacement = [...el.querySelectorAll<HTMLElement>("button,input,select,textarea,summary")].find(
			(n) => controlKey(n) === focus,
		);
		replacement?.focus({ preventScroll: true });
		if (
			input &&
			input.selectionStart !== null &&
			(replacement instanceof HTMLInputElement || replacement instanceof HTMLTextAreaElement)
		)
			replacement.setSelectionRange(input.selectionStart, input.selectionEnd);
	}
	for (const area of el.querySelectorAll<HTMLElement>("[data-scroll]")) {
		const xy = scroll.get(area.dataset.scroll);
		if (xy) area.scrollTo(xy[0], xy[1]);
		else if (area.dataset.scroll === "tree") area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
		if (area.dataset.scroll === "chat" && bottom) area.scrollTop = area.scrollHeight;
	}
}
function render(force = false) {
	chrome();
	if (view === "board") {
		board.paint(main, s, paint);
		if (panel.open) board.highlight(main, s, stack.at(-1));
	}
	if (view === "tree") paint(main, tree(s, folds));
	if (view === "activity") paint(main, activity(s, filter));
	if (view === "inbox") paint(main, inbox(s, selected, resolved, choices));
	if (view === "strata" && force) paint(main, strata.view(s), true);
	if (view === "roles" && force && editor) paint(main, editor.view(), true);
	if (panel.open) drawPanel();
}
function drawPanel() {
	const key = stack.at(-1);
	if (!key) return;
	if (key === "chat") paint(panel, chat(s));
	else if (key === "history" || key.startsWith("trace/")) return;
	else paint(panel, drawer(kindOf(s, key), inspector(s, key, cache.get(key)), stack.length > 1));
}
panel.addEventListener("close", () => board.highlight(main, s));
async function show(key: string) {
	if (view === "board" && board.state.reveal(board.state.read(s), key)) {
		board.paint(main, s, paint);
		board.highlight(main, s, key, true);
	}
	if (!panel.open) {
		stack = [];
		panel.showModal();
	}
	if (stack.at(-1) !== key) stack.push(key);
	if (key === "history" || key.startsWith("trace/")) {
		rendered.delete(panel);
		panel.textContent = "Loading…";
		const loaded =
			key === "history"
				? history(s, await api("sessions"))
				: drawer(
						"Recorded activity",
						log(await api(`trace?id=${encodeURIComponent(key.slice(6))}`)),
						stack.length > 1,
					);
		if (stack.at(-1) === key) paint(panel, loaded);
		return;
	}
	drawPanel();
	if (s.artifacts.some((a) => a.key === key) && !cache.has(key)) {
		const result = await api(`artifact?id=${encodeURIComponent(key)}`);
		cache.set(key, result.text);
		if (stack.at(-1) === key) drawPanel();
	}
}
function navigate(next: string) {
	if (view === "board" && next !== view) board.leave(main);
	if (panel.open) panel.close();
	view = next;
	render(true);
}
function focusComposer() {
	const el = (panel.open ? panel : main).querySelector<HTMLTextAreaElement>("[data-draft=prompt]");
	el?.focus();
	if (el) el.selectionStart = el.selectionEnd = el.value.length;
}
/** Open or close finished agents in the tree. The button stays under the pointer while the tree around it moves. */
function toggleBranch(id: string) {
	const find = () => main.querySelector<HTMLElement>(`[data-cmd=branch][data-key="${CSS.escape(id)}"]`);
	const before = find()?.getBoundingClientRect();
	folds.set(`tree-${id}`, find()?.ariaExpanded !== "true");
	render();
	const after = find()?.getBoundingClientRect();
	if (before && after) main.querySelector(".tree")?.scrollBy(after.left - before.left, after.top - before.top);
}
let refreshId = 0;
async function refresh() {
	const request = ++refreshId;
	const next: Snapshot = await api("state");
	if (request !== refreshId) return;
	if (s && s.id !== next.id) {
		panel.close();
		popup.close();
		drafts.clear();
		strata = new Strata(api);
		pendingEdit = undefined;
		folds.clear();
		choices.clear();
		cache.clear();
		main.replaceChildren();
		rendered.delete(main);
		board = new BoardView();
		filter = "";
		selected = "";
		editor = undefined;
		view = "board";
	}
	if (next.error && next.error !== s?.error) notify(next.error);
	if (next.chat.at(-1)?.error && next.chat.at(-1)?.time !== s?.chat.at(-1)?.time) notify(next.chat.at(-1)?.text);
	s = next;
	render();
}
async function connect() {
	for (;;) {
		try {
			const res = await fetch("/api/events", { headers });
			if (!res.ok || !res.body) {
				get("main").textContent = "Open the private URL printed by pi-factory ui to connect.";
				if (res.status === 401 || res.status === 403) return;
				throw new Error("Connection failed.");
			}
			connected = true;
			const reader = res.body.getReader();
			try {
				while (!(await reader.read()).done) await refresh();
			} finally {
				await reader.cancel();
			}
		} catch (e) {
			if (!s) notify(e);
		}
		connected = false;
		if (s) chrome();
		await new Promise((r) => setTimeout(r, 1500));
	}
}
function confirmMemory(operation: string, text = "") {
	const doc = strata.current;
	if (!doc) return;
	pendingEdit = {
		operation,
		id: doc.id,
		revision: doc.revision,
		text: operation === "rollback" ? String(strata.revision) : text,
		draft: strata.draft,
	};
	const label =
		operation === "correct"
			? "Publish correction"
			: operation === "retire"
				? "Retire memory"
				: operation === "approve"
					? "Approve memory"
					: `Restore v${strata.revision}`;
	const scope = doc.personal ? "all projects" : "this project";
	const detail =
		operation === "retire"
			? "Remove it from recall and keep its revision history."
			: "Publish a new revision for recall.";
	confirmAction(label, `${doc.id} · ${scope}. ${detail}${text ? `\n\n${text}` : ""}`, "mem-apply");
}
async function route(cmd: string, key: string) {
	const fromSearch = popup.open && !!get("query");
	if (popup.open) popup.close();
	if (fromSearch && cmd === "inspect" && view !== "board" && board.state.read(s).targets.has(key)) navigate("board");
	if (view === "board" && board.change(s, cmd, key)) {
		render();
		if (cmd === "clear-streams") {
			main.querySelector(".lanes")?.scrollTo(0, 0);
			get("stream-query").focus();
		}
		return;
	}
	if (cmd === "strata") {
		const viewer = strata;
		await viewer.load(s);
		if (viewer === strata) navigate("strata");
	} else if (cmd === "mem-confirm") confirmMemory(key);
	else if (cmd === "mem-apply" && pendingEdit) {
		const change = pendingEdit;
		pendingEdit = undefined;
		const result = await command("curate", change.id, change.text, {
			revision: change.revision,
			operation: change.operation,
		});
		if (change.operation === "correct") drafts.delete(change.draft);
		notify(result.message);
		await strata.go(s, "refresh", "");
		render(true);
	} else if (cmd.startsWith("mem-")) {
		await strata.go(s, cmd.slice(4), key);
		render(true);
	} else if (["board", "tree", "activity"].includes(cmd)) navigate(cmd);
	else if (cmd === "branch") toggleBranch(key);
	else if (cmd === "inbox" || cmd === "resolved" || cmd === "decision") {
		const item = s.decisions.find((d) => d.id === key);
		resolved = cmd === "resolved" || !!item?.answer || !!item?.dismissed;
		selected = key;
		navigate("inbox");
	} else if (cmd === "clear-choice") {
		choices.delete(key);
		render();
	} else if (cmd === "new" || cmd === "chat") {
		await show("chat");
		focusComposer();
	} else if (cmd === "starter") {
		const starts: Record<string, string> = {
			"Investigate a bug": "Investigate this bug and report the cause and evidence before making changes.\n\n",
			"Plan a feature": "Plan this feature and identify the product decisions that need my input.\n\n",
			"Review a change": "Review this change for regressions and gaps in verification.\n\n",
		};
		if (!drafts.get("prompt")) drafts.set("prompt", starts[key]);
		render();
		focusComposer();
	} else if (cmd === "inspect") await show(key);
	else if (cmd === "trace") await show(`trace/${key}`);
	else if (cmd === "history") await show("history");
	else if (cmd === "close") panel.close();
	else if (cmd === "back") {
		stack.pop();
		await show(stack.at(-1)!);
	} else if (cmd === "search") {
		showPopup(search(s, ""));
		get("query").focus();
	} else if (cmd === "download" || cmd === "metrics") {
		const metrics = cmd === "metrics";
		const data = metrics
			? JSON.stringify(await api(`metrics?session=${encodeURIComponent(s.id)}`), null, 2)
			: (cache.get(key) ?? "");
		const url = URL.createObjectURL(new Blob([data], { type: metrics ? "application/json" : "text/plain" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = metrics
			? "factory-metrics.json"
			: key + (s.artifacts.find((a) => a.key === key)?.kind === "patch" ? ".patch" : ".txt");
		a.click();
		URL.revokeObjectURL(url);
	} else if (cmd === "session") {
		if (editor?.dirty) throw new Error("Save or discard role changes before switching.");
		confirmAction(
			key ? "Open session" : "Start session",
			"The current conversation stays in History. Saved role settings apply when a session opens.",
			"open",
			key,
		);
	} else if (cmd === "open") {
		await command("open", key);
		panel.close();
		editor = undefined;
		view = "board";
		await refresh();
	} else if (cmd === "cancel")
		confirmAction(
			"Stop this work",
			"Every agent under it stops too. Changes that were already accepted stay.",
			"stop",
			key,
		);
	else if (cmd === "stop" || cmd === "abort") {
		await command(cmd === "stop" ? "cancel" : "abort", key);
		notify("Stop requested.");
	} else if (cmd === "role" || cmd === "roles" || cmd === "team-settings") {
		if (!editor) editor = new RoleEditor(await api("settings"));
		if (cmd === "team-settings") editor.team = true;
		else if (editor.names().includes(key)) editor.select(key);
		navigate("roles");
	} else if (cmd === "hybrid")
		confirmAction(
			"Preview hybrid preset",
			"Keep the lead and escalation reviewer. Add a DeepSeek Flash reviewer for routine checks. Use Flash for scouts, workers, researchers and writers. Review the draft before saving.",
			"preset",
		);
	else if (cmd === "preset") {
		editor?.preset();
		render(true);
	} else if (cmd === "remove-role") {
		editor?.remove();
		render(true);
	} else if (cmd === "discard") {
		editor = undefined;
		await route("roles", "");
	} else if (cmd === "add-role" && editor) {
		showPopup(
			h`<h2 id="popup-title">New role</h2><form data-form="add"><label>Role ID<input name="id" required placeholder="apiReviewer" autocomplete="off"></label><label>Built-in role to extend<select name="base">${Object.keys(
				editor.data.defaults,
			)
				.filter((n) => n !== "lead")
				.map(
					(n) => h`<option ${n === "worker" && "selected"}>${n}</option>`,
				)}</select></label><button class="btn primary">Add to draft</button></form>`,
		);
	}
}
async function submit(form: HTMLFormElement) {
	const action = form.dataset.form!;
	const key = form.dataset.key ?? "";
	const input = form.querySelector("textarea");
	const draft = input?.dataset.draft;
	const body = input?.value.trim() ?? "";
	if (action === "instructions" && strata.personal) {
		const result = await command("instructions", "", body, { revision: strata.personal.revision });
		if (draft) drafts.delete(draft);
		await strata.load(s);
		render(true);
		notify(result.text ? "Instructions saved for the next lead turn." : "Personal instructions cleared.");
		return;
	}
	if (action === "correction") {
		if (!body) throw new Error("Enter a correction.");
		confirmMemory("correct", body);
		return;
	}
	if (action === "find-memory") {
		await strata.go(s, "find", String(new FormData(form).get("query") ?? "").trim());
		render(true);
		return;
	}
	if (action === "roles" && editor) {
		editor.update(form);
		const { overrides, limit, revision, delivery } = editor.data;
		const result = await command("save", "", "", { overrides, limit, revision, delivery });
		editor.data = result;
		editor.saved = true;
		editor.dirty = false;
		render(true);
		return;
	}
	if (action === "add" && editor) {
		const values = new FormData(form);
		editor.add(String(values.get("id")), String(values.get("base")));
		popup.close();
		render(true);
		return;
	}
	const chosen = choices.get(key);
	const label = chosen !== undefined ? s.decisions.find((d) => d.id === key)?.options?.[Number(chosen)] : undefined;
	const answer = [label, body].filter(Boolean).join("\n\n");
	if (!answer)
		throw new Error(action === "answer" ? "Choose an option or enter an answer." : "Enter a message first.");
	const result = await command(
		action === "prompt" ? String(new FormData(form).get("intent") ?? "prompt") : action,
		key,
		answer,
	);
	if (draft && drafts.get(draft)?.trim() === body) drafts.delete(draft);
	if (action === "answer") {
		choices.delete(key);
		selected = "";
		notify(
			result.missed?.length ? "Decision recorded. The lead will reconcile interrupted work." : "Decision recorded.",
		);
	} else if (action === "prompt") {
		await show("chat");
		focusComposer();
	} else notify("Guidance sent.");
	await refresh();
}
/** Remember a choice on the click. The toggle event comes later, and a live update can repaint in between. */
function remember(section: HTMLDetailsElement) {
	const opening = !section.open;
	if (section.dataset.fold) folds.set(section.dataset.fold, opening);
	if (opening && section.matches(".steer"))
		requestAnimationFrame(() => panel.querySelector<HTMLElement>(".steer textarea")?.focus());
}
document.addEventListener("click", (e) => {
	const target = e.target as Element;
	const el = target.closest<HTMLElement>("[data-cmd]");
	if (el) void route(el.dataset.cmd!, el.dataset.key ?? "").catch(notify);
	else {
		const section = target.closest("summary")?.parentElement;
		if (section instanceof HTMLDetailsElement) remember(section);
	}
});
document.addEventListener("input", (e) => {
	const el = e.target as HTMLInputElement;
	if (el.dataset.draft) drafts.set(el.dataset.draft, el.value);
	if (el.id === "stream-query") {
		board.state.query = el.value;
		render();
		main.querySelector(".lanes")?.scrollTo(0, 0);
	}
	if (el.id === "query") {
		const template = document.createElement("template");
		template.innerHTML = search(s, el.value).value;
		get("results").replaceWith(template.content.querySelector("#results")!);
	}
	if (el.form?.id === "profile" && editor) {
		editor.update(el.form);
		el.form.querySelector(".save-bar span")!.textContent = "Unsaved changes · applies next session";
		el.form.querySelector<HTMLElement>("[data-cmd=discard]")!.hidden = false;
		if (el.name === "model")
			get("model-note").textContent = editor.data.models.some((m) => m.ready && m.key === el.value)
				? "Provider configured in Pi."
				: "Check this provider’s credentials in Pi before dispatch.";
	}
});
document.addEventListener("change", (e) => {
	const el = e.target as HTMLInputElement;
	if (el.id === "memory-agent" || el.id === "memory-revision")
		void route(el.id === "memory-agent" ? "mem-agent" : "mem-rev", el.value).catch(notify);
	if (el.id === "team" || el.id === "stream-filter") {
		if (el.id === "team") board.state.team = el.value;
		else board.state.filter = el.value;
		render();
		main.querySelector(".lanes")?.scrollTo(0, 0);
	}
	if (el.id === "filter") {
		filter = el.value;
		render();
	}
	if (el.name === "answer") {
		const id = el.form!.dataset.key!;
		selected = id;
		choices.set(id, el.value);
		render();
	}
});
const sending = new Set<string>();
document.addEventListener("submit", (e) => {
	e.preventDefault();
	const form = e.target as HTMLFormElement;
	const key = `${form.dataset.form}:${form.dataset.key}`;
	if (sending.has(key)) return;
	sending.add(key);
	void submit(form)
		.catch((e) => {
			if (popup.open) {
				let error = popup.querySelector("p");
				if (!error) error = popup.appendChild(document.createElement("p"));
				error.textContent = String(e);
			} else notify(e);
		})
		.finally(() => sending.delete(key));
});
document.addEventListener("keydown", (e) => {
	if (
		e.key === "/" &&
		!e.metaKey &&
		!e.ctrlKey &&
		!e.altKey &&
		!e.isComposing &&
		view === "board" &&
		!panel.open &&
		!popup.open &&
		!(e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]"))
	) {
		const search = main.querySelector<HTMLInputElement>("#stream-query");
		if (search) {
			e.preventDefault();
			search.select();
		}
	}
	if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
		e.preventDefault();
		void route("search", "");
	}
	if (
		e.target instanceof HTMLTextAreaElement &&
		e.target.dataset.draft === "prompt" &&
		e.key === "Enter" &&
		!e.shiftKey &&
		!e.isComposing
	) {
		e.preventDefault();
		e.target.form?.requestSubmit();
	}
});
for (const dialog of [popup, panel])
	dialog.addEventListener("click", (e) => {
		if (e.target === dialog) {
			const rect = dialog.getBoundingClientRect();
			if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
				dialog.close();
		}
	});
void connect();
