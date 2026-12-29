// Predict contention from scopes and exact pending paths. These advisories never gate admission.
import { artifactRef, currentInputs, LEAD, patchDisposition, type Run, runStatus } from "./contracts.ts";
import type { SessionState } from "./state.ts";
import { blockers } from "./work.ts";

function pathsFor(run: Run) {
	return run.candidate?.paths ?? run.assignment.scope ?? ["."];
}

function intersects(left: string[], right: string[]) {
	return left.some((a) =>
		right.some((b) => a === "." || b === "." || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)),
	);
}

function unsettled(state: SessionState) {
	return [...state.runs.values()].filter((r) => !r.result || (r.candidate && !r.rejection && !r.integrated));
}

function ancestors(state: SessionState, run: Run) {
	const parents = new Set<string>();
	for (let id = run.parent; id !== LEAD; id = state.run(id).parent) parents.add(id);
	return parents;
}

/** Index exact scopes once. Only owners of a path or one of its parent directories can overlap. */
export function overlaps(state: SessionState) {
	const paths = new Map<string, Set<string>>();
	const parents = new Map<string, Set<string>>();
	for (const run of unsettled(state)) {
		if (run.assignment.workspace !== "edit") continue;
		parents.set(run.id, ancestors(state, run));
		for (const path of pathsFor(run)) {
			const owners = paths.get(path) ?? new Set<string>();
			owners.add(run.id);
			paths.set(path, owners);
		}
	}
	// A workflow merges or discards its own workers' patches, so their shared paths are no surprise to the lead.
	const sameWorkflow = (id: string, other: string) => {
		const { parent } = state.run(id);
		return parent === state.run(other).parent && parent !== LEAD && !!state.run(parent).assignment.workflow;
	};
	const matches = new Map<string, Set<string>>();
	function add(id: string, other: string) {
		const peers = matches.get(id) ?? new Set<string>();
		peers.add(other);
		matches.set(id, peers);
	}
	for (const [path, owners] of paths) {
		let prefix = path;
		while (true) {
			const peers = paths.get(prefix);
			if (peers)
				for (const id of owners)
					for (const other of peers) {
						if (prefix === path && id >= other) continue;
						if (id === other || parents.get(id)?.has(other) || parents.get(other)?.has(id)) continue;
						if (sameWorkflow(id, other)) continue;
						add(id, other);
						add(other, id);
					}
			if (prefix === ".") break;
			const slash = prefix.lastIndexOf("/");
			prefix = slash < 0 ? "." : prefix.slice(0, slash);
		}
	}
	return new Map([...matches].map(([id, peers]) => [id, [...peers]]));
}

export function impact(state: SessionState, paths: string[], key?: string) {
	const item = key ? state.work.get(key) : undefined;
	const ref = item?.request ?? key;
	const uses = (inputs: string[]) => {
		if (!ref) return false;
		const remaining = new Set(inputs);
		for (const input of remaining) {
			if (input.split("@")[0] === ref.split("@")[0]) return true;
			for (const other of state.artifact(input).inputs) remaining.add(other);
		}
		return false;
	};
	const related = new Set<string>();
	if (item) {
		related.add(item.id);
		const edges = Map.groupBy(
			[...state.work.values()].flatMap((w) => w.after.map((parent) => ({ parent, id: w.id }))),
			(edge) => edge.parent,
		);
		for (const id of related) for (const edge of edges.get(id) ?? []) related.add(edge.id);
	}
	const conflicts = overlaps(state);
	const runs = unsettled(state);
	const relevant = runs.filter(
		(r) =>
			(r.work && related.has(r.work)) ||
			uses(currentInputs(r)) ||
			(!paths.length && !key) ||
			(paths.length && r.assignment.workspace === "edit" && intersects(paths, pathsFor(r))),
	);
	const peers = new Set(relevant.flatMap((r) => conflicts.get(r.id) ?? []));
	const included = new Set(relevant);
	return {
		runs: runs
			.filter((r) => included.has(r) || peers.has(r.id))
			.map((r) => ({
				id: r.id,
				work: r.work,
				job: r.job,
				parent: r.parent,
				scope: r.assignment.scope,
				changed: r.candidate?.paths,
				patch: state.patchRef(r),
				disposition: r.candidate && patchDisposition(r),
				checkChanges: r.candidate?.checkChanges,
				inputs: currentInputs(r),
				stale: state.staleInputs(currentInputs(r)),
				overlaps: conflicts.get(r.id),
				status: runStatus(r),
				blocked: r.work && blockers(state, state.item(r.work)),
			})),
		artifacts: [...state.latest.values()].filter((a) => uses(a.inputs)).map(artifactRef),
		dependents: [...related].filter((id) => id !== key),
	};
}
