// Search in rounds until two in a row find nothing new. A second worker tries to disprove each finding.
import { Type } from "typebox";
import { count, verdict } from "./common.ts";
import type { Workflow } from "./define.ts";

const maxRounds = 6;
const cases = Type.Object({
	cases: Type.Array(
		Type.Object({
			where: Type.String({ pattern: "\\S", description: "path:line" }),
			what: Type.String(),
			why: Type.String({ description: "Why it is a case of what was asked." }),
		}),
	),
});
const methods = [
	["By name", "Search by names, text and patterns, including other spellings."],
	["By calls", "Start at the entry points and follow calls and data."],
	["By file", "Read file by file through the directories where it is most likely."],
];

/** Two workers rarely word a finding alike, but they point at the same line. */
function place(where: string) {
	const [, path = where, line = ""] = /^(?:\.\/)?([^\s:]+)(?::(\d+))?/.exec(where.trim()) ?? [];
	return `${path}:${line}`;
}

export const sweep = {
	help: "Every case of something must be found. Searches until two rounds find nothing new, and double-checks each case.",
	required: ["task"],
	optional: ["role", "scope", "inputs"],
	roles: ["scout"],
	workspace: "read",
	async run(flow, { task, scope, role }) {
		const seen = new Set<string>();
		const confirmed: string[] = [];
		const dropped: string[] = [];
		const unchecked: string[] = [];
		let round = 0;
		/** Rounds in a row that found nothing new, and how many of those every search finished. */
		let quiet = 0;
		let certain = 0;
		while (quiet < 2 && round < maxRounds) {
			flow.step(`Round ${++round}, ${confirmed.length} confirmed`);
			const searches = await flow.parallel(methods, ([label, method]) =>
				flow.agent({
					role,
					label,
					objective: `Find every case of this: ${task}`,
					constraints: [
						method,
						"Give an exact path and line for each.",
						...(scope ? [`Look only in ${scope.join(", ")}.`] : []),
						...(seen.size ? [`These are known. Report only others:\n${[...seen].join("\n")}`] : []),
					],
					output: cases,
				}),
			);
			const fresh = searches
				.flatMap(({ data }) => data?.cases ?? [])
				.filter(({ where }) => !seen.has(place(where)) && seen.add(place(where)));
			quiet = fresh.length ? 0 : quiet + 1;
			certain = fresh.length || !searches.every(({ ok }) => ok) ? 0 : certain + 1;
			await flow.parallel(fresh, async ({ where, what, why }) => {
				const second = await flow.agent({
					role,
					label: what,
					objective: `Try to disprove the finding at ${place(where)}.\n\nIt should be a case of: ${task}`,
					evidence: [{ label: "The finding", text: `${where}: ${what}. ${why}` }],
					output: verdict,
				});
				const text = `${where}: ${what}`;
				if (!second.data) unchecked.push(`Not double-checked: ${text}`);
				else if (second.data.real) confirmed.push(text);
				else dropped.push(`Dropped: ${text}. ${second.data.reason}`);
			});
		}
		// A search that did not finish says nothing about what is left.
		const complete = certain === 2;
		if (!seen.size && !complete) return { ok: false, summary: "The search stopped before it found anything." };
		return {
			ok: true,
			summary: `${count(confirmed.length, "confirmed case")} after ${count(round, "round")}. ${complete ? "The last two rounds found nothing new." : "The search stopped early, so there may be more."}`,
			findings: [...confirmed, ...unchecked],
			decisions: dropped,
		};
	},
} satisfies Workflow<"task">;
