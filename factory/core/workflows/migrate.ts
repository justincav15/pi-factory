// Make the same change in many places. One approved example comes first, then small checked batches.
import { Type } from "typebox";
import type { Outcome, WorkflowRun } from "../workflow.ts";
import { count, judged, tail } from "./common.ts";
import type { Workflow } from "./define.ts";

const firstBatch = 3;
const maxExamples = 3;
const survey = Type.Object({
	places: Type.Array(
		Type.Object({
			name: Type.String({ pattern: "\\S" }),
			files: Type.Array(Type.String({ pattern: "\\S" }), {
				minItems: 1,
				description: "Every file this place needs changed, including its tests.",
			}),
			tricky: Type.Boolean({ description: "Whether it differs from the usual case." }),
			note: Type.String({ description: "What makes it differ, or empty." }),
		}),
	),
});
const methods = [
	"Search for the names, imports and patterns involved.",
	"Follow callers and configuration to places a text search would miss.",
];

interface Place {
	name: string;
	files: string[];
	tricky: boolean;
	note: string;
}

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
	help: "The same change in many places. Finds them (or takes items with a scope each), does one tricky case and asks you to approve it, then rolls out in small checked batches. Inspect the example's patch before you answer Approve, Stop, or what to change.",
	required: ["task", "check"],
	optional: ["items", "role", "scope", "inputs"],
	roles: ["worker"],
	workspace: "edit",
	async run(flow, { task, check, items, role }) {
		if (items?.some((item) => !item.scope))
			return { ok: false, summary: "Give every item the files it may change as its scope." };
		const listed = items?.map((item) => ({ name: item.task, files: item.scope ?? [], tricky: false, note: "" }));
		const { found: places, problems } = listed
			? { found: combinePlaces(listed), problems: [] }
			: await findPlaces(flow, task);
		if (!places.length) return { ok: false, summary: "Found no place to change.", findings: problems };
		if (places.length > flow.limits.workers)
			return {
				ok: false,
				summary: `Found ${places.length} places, over the limit of ${flow.limits.workers} workers. Migrate one area at a time.`,
			};

		const first = places.find((place) => place.tricky) ?? places[0];
		const rest = places.filter((place) => place !== first);
		const { example, guidance, stopped } = await proveExample(flow, {
			task,
			check,
			role,
			first,
			others: rest.length,
		});
		if (!example)
			return {
				ok: false,
				summary: `${stopped} None of the other ${count(rest.length, "place")} changed.`,
				findings: rest.map((place) => `Not covered: ${place.name}`),
			};

		let done = 1;
		let size = firstBatch;
		let failing = "";
		const findings: string[] = [];
		const unchanged: string[] = [];
		const queue = [...rest];
		while (queue.length && !failing) {
			const batch = queue.splice(0, size);
			size = flow.limits.workersAtOnce;
			flow.step(`Changing ${batch.length} more, ${done} of ${places.length} done`);
			const results = await flow.parallel(batch, async (place) => ({
				place,
				result: await flow.agent({
					role,
					objective: `${task}\n\nApply it to ${place.name}.`,
					scope: place.files,
					inputs: example.patch ? [example.patch] : [],
					constraints: [
						...(place.note ? [place.note] : []),
						"Follow the approved example patch in your inputs.",
						...guidance,
						"If this place does not fit the example, do not guess. Submit failed and say what differs.",
					],
				}),
			}));
			for (const { place, result } of results) {
				if (result.ok && !result.changed.length) {
					unchanged.push(`No change needed: ${place.name}. ${result.summary}`);
					done++;
					continue;
				}
				const problem = (await flow.problem(result)) ?? (await flow.merge(result.id));
				if (problem) findings.push(`Not covered: ${place.name}. ${problem}`);
				else done++;
			}
			failing = await checkBatch(flow, { task, check, role });
		}
		return {
			ok: true,
			summary: `Changed ${done} of ${count(places.length, "place")}. ${failing ? `The rollout stopped because this fails: ${check}` : `This passes: ${check}`}`,
			findings: [
				...problems,
				...(failing ? [`The check fails after the last batch:\n${failing}`] : []),
				...findings,
				...queue.map((place) => `Not covered: ${place.name}. The rollout stopped first.`),
			],
			decisions: [`Example: ${first.name}`, ...unchanged],
		};
	},
} satisfies Workflow<"task" | "check">;

async function findPlaces(flow: WorkflowRun, task: string) {
	flow.step("Finding every place");
	const { scope } = flow.run.assignment;
	const searches = await flow.parallel(methods, (method) =>
		flow.agent({
			role: "scout",
			workspace: "read",
			objective: `List every place that needs this change. Do not change anything.\n${task}`,
			constraints: [method, ...(scope ? [`Look only in ${scope.join(", ")}.`] : [])],
			output: survey,
		}),
	);
	return {
		found: combinePlaces(searches.flatMap(({ data }) => data?.places ?? [])),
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
	let stopped = "No example passed the check.";
	for (let tries = 0; tries < maxExamples; tries++) {
		flow.step(`Doing ${first.name} as the example`);
		const attempt: Outcome = await flow.agent({
			role,
			objective: `${task}\n\nDo only ${first.name}. Other workers will copy your patch as the example.`,
			scope: first.files,
			constraints: [...judged(check), ...(first.note ? [first.note] : []), ...guidance],
		});
		const problem = await flow.problem(attempt, check);
		if (problem) {
			stopped = `No example passed the check. ${problem}`;
			guidance.push(`An earlier example had this problem:\n${problem}`);
			await flow.discard(attempt.id, "The example did not pass.");
			continue;
		}
		if (others) {
			flow.step("Waiting for approval of the example");
			const answer = await flow.ask({
				question: `Approve this example before ${count(others, "more place")} copy it?\n${first.name}: ${attempt.summary}\nInspect ${attempt.patch}. It passes ${check}.`,
				options: ["Approve", "Stop", "Say what to change"],
			});
			if (!/^\W*(approved?|yes|ok)\b/i.test(answer)) {
				await flow.discard(attempt.id, "The lead did not approve this example.");
				stopped = `The example was not approved: ${answer}`;
				if (/^\W*stop\b/i.test(answer)) break;
				guidance.push(`The lead asked for this change: ${answer}`);
				continue;
			}
			// An approval can carry a note for the workers that follow.
			if (!/^\W*(approved?|yes|ok)\W*$/i.test(answer)) guidance.push(`The lead said: ${answer}`);
		}
		const conflict = await flow.merge(attempt.id);
		if (!conflict) {
			await flow.verify(check);
			return { example: attempt, guidance, stopped };
		}
		stopped = conflict;
	}
	return { example: undefined, guidance, stopped };
}

/** Returns what still fails after one repair, or nothing. */
async function checkBatch(flow: WorkflowRun, { task, check, role }: Pick<ExampleRequest, "task" | "check" | "role">) {
	const result = await flow.verify(check);
	if (result.passed) return "";
	flow.step("Repairing the last batch");
	const fix = await flow.agent({
		role,
		objective: `The last batch of this change broke a check. Fix the cause without undoing the change.\n${task}`,
		constraints: [...judged(check), `It prints:\n${tail(result.output, 6000)}`],
	});
	if ((await flow.problem(fix)) || (await flow.merge(fix.id))) return tail(result.output);
	const again = await flow.verify(check);
	return again.passed ? "" : tail(again.output);
}
