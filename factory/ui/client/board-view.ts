// Keep board interactions local to one chat and repaint the independent regions that changed.
import { board } from "./board.ts";
import type { h, Snapshot } from "./common.ts";
import { BoardState } from "./workstreams.ts";

type Markup = ReturnType<typeof h>;
type Paint = (el: HTMLElement, content: Markup) => void;

function position(area: HTMLElement) {
	const top = area.getBoundingClientRect().top;
	const edge = top + (area.querySelector(".lane-head")?.clientHeight ?? 0);
	const focused = document.activeElement?.closest<HTMLElement>("[data-stream]");
	const rect = focused?.getBoundingClientRect();
	const inView = rect && rect.bottom > edge && rect.top < top + area.clientHeight;
	const first = inView
		? focused
		: area.scrollTop > 0 &&
			[...area.querySelectorAll<HTMLElement>("[data-stream]")].find(
				(row) => row.getBoundingClientRect().bottom > edge,
			);
	return {
		scroll: area.scrollTop,
		key: first ? first.dataset.stream : undefined,
		offset: first ? first.getBoundingClientRect().top - top : 0,
	};
}

function restore(area: HTMLElement, anchor: ReturnType<typeof position>) {
	const row = anchor.key && area.querySelector<HTMLElement>(`[data-stream="${CSS.escape(anchor.key)}"]`);
	if (row) area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - anchor.offset;
	else area.scrollTop = anchor.scroll;
}

export class BoardView {
	readonly state = new BoardState();
	private anchor?: ReturnType<typeof position>;
	private lastRows?: string;

	leave(main: HTMLElement) {
		const area = main.querySelector<HTMLElement>(".lanes");
		if (area) this.anchor = position(area);
	}

	paint(main: HTMLElement, s: Snapshot, paint: Paint) {
		const parts = new Map<string, Markup>();
		const frame = board(s, this.state, parts);
		const previous = main.querySelector<HTMLElement>(".lanes");
		const rows = parts.get("streams")?.value;
		const moved = !previous || rows !== this.lastRows;
		if (previous && moved) this.anchor = position(previous);
		paint(main, frame);
		for (const el of main.querySelectorAll<HTMLElement>("[data-part]")) paint(el, parts.get(el.dataset.part!)!);
		// Keep the search input mounted during typing, including IME composition.
		const search = main.querySelector<HTMLInputElement>("#stream-query");
		if (search && search.value !== this.state.query) search.value = this.state.query;
		const area = main.querySelector<HTMLElement>(".lanes");
		if (area && moved && this.anchor) restore(area, this.anchor);
		this.lastRows = rows;
	}

	change(s: Snapshot, cmd: string, key: string) {
		const state = this.state;
		const index = state.read(s);
		if (cmd === "live-strip") state.activity = !state.activity;
		else if (cmd === "stream") {
			const row = index.rows.find((r) => r.key === key);
			if (row) state.expanded.set(key, !state.isOpen(index, row));
		} else if (cmd === "done") {
			if (!state.allDone.delete(key)) state.allDone.add(key);
		} else if (cmd === "clear-streams") state.clear();
		else if (cmd === "expand-streams" || cmd === "collapse-streams") {
			for (const row of state.visible(index)) state.expanded.set(row.key, cmd === "expand-streams");
		} else return false;
		return true;
	}

	highlight(main: HTMLElement, s: Snapshot, key?: string, scroll = false) {
		main.querySelector(".stream.focused")?.classList.remove("focused");
		if (!key) return;
		const target = this.state.read(s).targets.get(key);
		if (!target) return;
		const stream = main.querySelector<HTMLElement>(`[data-stream="${CSS.escape(target.row.key)}"]`);
		if (!stream) return;
		stream.classList.add("focused");
		if (!scroll) return;
		if (matchMedia("(max-width:820px)").matches) {
			const list = main.querySelector<HTMLDetailsElement>(".people");
			if (list) list.open = false;
		}
		const id = CSS.escape(target.card);
		const el = stream.querySelector<HTMLElement>(`[data-card="${id}"],.branches [data-key="${id}"]`);
		(el ?? stream).scrollIntoView({ block: "nearest", inline: "nearest" });
	}
}
