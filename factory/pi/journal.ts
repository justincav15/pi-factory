// Factory history lives in the selected Pi session branch. Translate Pi entries for replay.
import { calculateContextTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Change, FACTORY_ENTRY, WORK_ENTRY } from "../core/contracts.ts";
import type { JournalEntry } from "../core/state.ts";

/** The custom entry name versions Pi's otherwise untyped payload. */
export function factoryChange(entry: SessionEntry): Change | undefined {
	if (entry.type === "custom" && (entry.customType === FACTORY_ENTRY || entry.customType === WORK_ENTRY))
		return entry.data as Change;
	return undefined;
}

/** Factory changes and per-inference child usage, in branch order. */
export function journal(entries: SessionEntry[]): JournalEntry[] {
	return entries.flatMap((entry): JournalEntry[] => {
		const change = factoryChange(entry);
		if (change) return [{ kind: "change", change }];
		if (entry.type !== "usage" || entry.kind !== "subagent" || !entry.note) return [];
		const { usage } = entry;
		return [{ kind: "usage", run: entry.note, tokens: calculateContextTokens(usage), cost: usage.cost.total }];
	});
}
