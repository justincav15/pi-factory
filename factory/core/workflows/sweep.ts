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
	"Search by names, text and patterns, including other spellings.",
	"Start at the entry points and follow calls and data.",
	"Read file by file through the directories where it is most likely.",
];

/** Two workers rarely word a finding alike, but they point at the same line. */
function place(where: string) {
	const [, path = where, line = ""] = /^(?:\.\/)?([^\s:]+)(?::(\d+))?/.exec(where.trim()) ?? [];
	return `${path}:${line}`;
}

export const sweep = {
	help: "Every case of something must be found. Workers search in rounds until two find nothing new, and others try to disprove each case.",
	required: ["task"],
	optional: ["role", "scope", "inputs"],
	roles: ["scout"],
	workspace: "read",
	async run(flow, { task, scope, role }) {
		const seen = new Set<string>();
		const confirmed: string[] = [];
		const dropped: string[] = [];
		const unchecked: string[] = [];
		let quiet = 0;
		let round = 0;
		let cut = false;
		while (quiet < 2 && round < maxRounds && !cut) {
			flow.step(`Round ${++round}, ${confirmed.length} confirmed`);
			const known = [...seen];
			const searches = await flow.parallel(methods, (method) =>
				flow.agent({
					role,
					objective: `Find every case of this: ${task}`,
					constraints: [
						method,
						"Give an exact path and line for each.",
						...(scope ? [`Look only in ${scope.join(", ")}.`] : []),
						...(known.length ? [`These are known. Report only others:\n${known.join("\n")}`] : []),
					],
					output: cases,
				}),
			);
			// A round nobody finished says nothing about whether cases are left.
			if (!searches.some(({ ok }) => ok)) cut = true;
			const fresh = searches
				.flatMap(({ data }) => data?.cases ?? [])
				.filter(({ where }) => !seen.has(place(where)) && seen.add(place(where)));
			quiet = fresh.length ? 0 : quiet + 1;
			await flow.parallel(fresh, async ({ where, what, why }) => {
				const second = await flow.agent({
					role,
					objective: `Try to disprove this finding.\n${where}: ${what}. ${why}`,
					constraints: [`It should be a case of: ${task}`],
					output: verdict,
				});
				const text = `${where}: ${what}`;
				if (!second.data) unchecked.push(`Not double-checked: ${text}`);
				else if (second.data.real) confirmed.push(text);
				else dropped.push(`Dropped: ${text}. ${second.data.reason}`);
			});
		}
		const complete = quiet >= 2;
		if (!seen.size && !complete) return { ok: false, summary: "No search finished." };
		return {
			ok: true,
			summary: `${count(confirmed.length, "confirmed case")} after ${count(round, "round")}. ${complete ? "The last two rounds found nothing new." : "The search stopped early, so there may be more."}`,
			findings: [...(complete ? [] : ["The search stopped before two quiet rounds."]), ...confirmed, ...unchecked],
			decisions: dropped,
		};
	},
} satisfies Workflow<"task">;
