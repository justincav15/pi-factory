// Make the same change in many places. One approved example comes first, then small checked batches.
import { type Static, Type } from "typebox";
import { brief } from "../views.ts";
import type { WorkflowRun } from "../workflow.ts";
import { checkCombined, count, judged, lesson, numbered, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

const firstBatch = 3;
const maxExamples = 3;
const place = Type.Object({
	name: Type.String({ pattern: "\\S" }),
	files: Type.Array(Type.String({ pattern: "\\S" }), {
		minItems: 1,
		description: "Every file this place needs changed, including its tests.",
	}),
	tricky: Type.Boolean({ description: "Whether it differs from the usual case." }),
	note: Type.String({ description: "What makes it differ, or empty." }),
});
type Place = Static<typeof place>;
const survey = Type.Object({ places: Type.Array(place) });
const methods = [
	["By name", "Search for the names, imports and patterns involved."],
	["By calls", "Follow callers and configuration to places a text search would miss."],
];

/** Places that share a file become one, so no two workers edit the same file. */
export function combinePlaces(places: Place[]) {
	const combined: Place[] = [];
	for (const place of places) {
		let next = { ...place, files: [...new Set(place.files.map((file) => file.replace(/^\.\//, "")))] };
		for (const other of combined.filter((p) => p.files.some((file) => next.files.includes(file)))) {
			combined.splice(combined.indexOf(other), 1);
			next = {
				name: other.name === next.name ? next.name : `${other.name}, ${next.name}`,
				files: [...new Set([...other.files, ...next.files])],
				tricky: other.tricky || next.tricky,
				note: [...new Set([other.note, next.note])].filter(Boolean).join(" "),
			};
		}
		combined.push(next);
	}
	return combined;
}

export const migrate = {
	help: "The same change in many places. Finds them, or takes items with a scope each. Asks you to approve one example, then rolls out in small checked batches.",
	required: ["task", "check"],
	optional: ["items", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	refuse: ({ items }) =>
		items?.some((item) => !item.scope) ? "Give every item the files it may change as its scope." : undefined,
	async run(flow, { task, check, items, role }) {
		const listed = items?.map(({ task: name, scope = [] }) => ({ name, files: scope, tricky: false, note: "" }));
		const { found, problems } = listed ? { found: listed, problems: [] } : await findPlaces(flow, task);
		const places = combinePlaces(found);
		if (!places.length) return { ok: false, summary: "Found no place to change.", findings: problems };
		if (places.length > flow.limits.workers)
			return {
				ok: false,
				summary: `Found ${places.length} places, over the limit of ${flow.limits.workers} workers. Migrate them in groups by sending items.`,
				findings: places.map((place) => notCovered(place)),
			};

		const first = places.find(({ tricky }) => tricky) ?? places[0];
		const queue = places.filter((place) => place !== first);
		const { patch, guidance, stopped } = await proveExample(flow, { task, check, role, first, others: queue.length });
		if (!patch)
			return {
				ok: false,
				summary: `Nothing changed. ${stopped}`,
				findings: [...problems, ...places.map((place) => notCovered(place))],
			};

		let done = 1;
		let size = firstBatch;
		let failing = "";
		const missed: string[] = [];
		const unchanged: string[] = [];
		while (queue.length && !failing) {
			const batch = queue.splice(0, size);
			size = flow.limits.workersAtOnce;
			flow.step(`Changing ${batch.length} more, ${done} of ${places.length} done`);
			const results = await flow.parallel(batch, async (place) => ({
				place,
				result: await flow.agent({
					role,
					label: place.name,
					objective: `${task}\n\nApply it to ${place.name}.`,
					scope: place.files,
					inputs: [patch],
					constraints: [
						`The lead approved ${patch} as the example. Follow it.`,
						...guidance,
						"If this place does not fit the example, do not guess. Submit failed and say what differs.",
					],
					evidence: noted(place),
				}),
			}));
			for (const { place, result } of results) {
				const untouched = result.ok && !result.changed.length;
				const problem = untouched ? undefined : ((await flow.problem(result)) ?? (await flow.merge(result.id)));
				if (problem) missed.push(notCovered(place, problem));
				else done++;
				if (untouched) unchanged.push(`No change needed: ${place.name}. ${result.summary}`);
			}
			const { passed, output } = await checkCombined(flow, {
				check,
				role,
				objective: `The last batch of this change broke a check. Fix the cause without undoing the change.\n${task}`,
			});
			if (!passed) failing = tail(output);
		}
		return {
			ok: true,
			summary: `Changed ${done} of ${count(places.length, "place")}. ${failing ? `The rollout stopped because this fails: ${check}` : `This passes: ${check}`}`,
			findings: [
				...(failing ? [`The check fails after the last batch:\n${failing}`] : []),
				...missed,
				...queue.map((place) => notCovered(place, "The rollout stopped first.")),
				...problems,
			],
			decisions: [`Example: ${first.name}`, ...unchanged],
		};
	},
} satisfies Workflow<"task" | "check">;

/** Name the files too, so the lead can send what is left as items without another search. */
function notCovered({ name, files }: Place, reason?: string) {
	return [`Not covered: ${name}.`, reason, `Files: ${files.join(", ")}`].filter(Boolean).join(" ");
}

/** A search described this place. The worker checks it against the code. */
function noted({ note }: Place) {
	return note ? [{ label: "What the search noted here", text: note }] : [];
}

async function findPlaces(flow: WorkflowRun, task: string) {
	flow.step("Finding every place");
	const { scope } = flow.run.assignment;
	const searches = await flow.parallel(methods, ([label, method]) =>
		flow.agent({
			role: "scout",
			label,
			workspace: "read",
			objective: `List every place that needs this change. Do not change anything.\n${task}`,
			constraints: [method, ...(scope ? [`Look only in ${scope.join(", ")}.`] : [])],
			output: survey,
		}),
	);
	return {
		found: searches.flatMap(({ data }) => data?.places ?? []),
		problems: searches.flatMap(({ ok, summary }) => (ok ? [] : [`A search did not finish. ${summary}`])),
	};
}

interface ExampleRequest {
	task: string;
	check: string;
	role: string;
	first: Place;
	others: number;
}

/** One wrong assumption would spread to every place, so the lead sees the example before anything copies it. */
async function proveExample(flow: WorkflowRun, { task, check, role, first, others }: ExampleRequest) {
	const guidance: string[] = [];
	const failures: string[] = [];
	let stopped = "";
	for (let tries = 0; tries < maxExamples; tries++) {
		flow.step(`Doing ${first.name} as the example`);
		const attempt = await flow.agent({
			role,
			label: first.name,
			objective: `${task}\n\nApply it to ${first.name}.`,
			scope: first.files,
			constraints: [
				...judged(check),
				"Do only this place. Other agents will copy your patch as the example.",
				...guidance,
			],
			evidence: [...noted(first), ...numbered("Problem with an earlier example", failures)],
		});
		const problem = await flow.problem(attempt, check);
		if (problem) {
			const reason = lesson(attempt, problem);
			stopped = `No example passed the check. ${reason}`;
			failures.push(reason);
			await flow.discard(attempt.id, problem);
			continue;
		}
		if (others) {
			flow.step("Waiting for approval of the example");
			const answer = await flow.ask({
				question: `Approve this example before ${count(others, "more place")} copy it?\n${first.name}: ${brief(attempt.summary)}\nInspect ${attempt.patch}. It passes ${check}.`,
				options: ["Approve", "Stop", "Say what to change"],
			});
			if (!/^\W*(approved?|yes|ok(ay)?)\b/i.test(answer)) {
				stopped = `The example was not approved: ${answer}`;
				await flow.discard(attempt.id, stopped);
				if (/^\W*stop\b/i.test(answer)) break;
				guidance.push(`The lead asked for this change: ${answer}`);
				continue;
			}
			// An approval can carry a note for the workers that follow.
			if (!/^\W*(approved?|yes|ok(ay)?)\W*$/i.test(answer)) guidance.push(`The lead said: ${answer}`);
		}
		const conflict = await flow.merge(attempt.id);
		if (!conflict) {
			await flow.verify(check);
			return { patch: attempt.patch, guidance, stopped };
		}
		stopped = conflict;
	}
	return { patch: undefined, guidance, stopped };
}
