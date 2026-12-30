// Write an assignment as a readable brief. What binds the agent stays apart from what only informs it.
import { createHash } from "node:crypto";
import { type Artifact, currentInputs, LEAD, type Run } from "../core/contracts.ts";
import type { SessionState } from "../core/state.ts";
import { brief } from "../core/views.ts";

/** One preview allowance per agent. Every exact reference stays readable with inspect when it runs out. */
const previewChars = 4500;
const directive = new Set(["requirements", "request", "plan", "decision"]);

/** Keep the shared introduction and show the agent where its own part starts in a long plan. */
function planExcerpt(text: string, limit: number, run: Run) {
	if (text.length <= limit || limit < 240) return text.slice(0, limit);
	const anchors = [...(run.assignment.scope ?? []), ...(run.assignment.references ?? [])]
		.map((s) => s.trim())
		.filter((s) => s.length >= 3);
	const index = anchors.map((s) => text.indexOf(s)).find((i) => i >= limit);
	if (index === undefined) return text.slice(0, limit);
	const intro = Math.floor(limit / 3);
	const start = Math.max(intro, index - Math.min(120, Math.floor(limit / 6)));
	const gap = `\n[… offset ${start}]\n`;
	return text.slice(0, intro) + gap + text.slice(start, start + limit - intro - gap.length);
}

/** Requirements and plans bind an agent when a lead wrote them. Any other agent can only suggest. */
function binds(state: SessionState, { kind, owner }: Artifact) {
	return directive.has(kind) && (owner === LEAD || state.run(owner).profile.capabilities.includes("delegate"));
}

/** The agent's current pins, each with its share of the preview. Plans and requirements come first. */
export function pinnedInputs(state: SessionState, run: Run) {
	const priority = (kind: string) => (kind === "plan" ? 0 : kind === "requirements" ? 1 : 2);
	const pins = currentInputs(run)
		.map((ref) => ({ ref, artifact: state.artifactFor(run.id, ref) }))
		.sort((a, b) => priority(a.artifact.kind) - priority(b.artifact.kind));
	let remaining = previewChars;
	return pins.map(({ ref, artifact }, index) => {
		const allowance = Math.floor(remaining / (pins.length - index));
		const text = allowance ? state.readArtifact(ref) : "";
		const content = artifact.kind === "plan" ? planExcerpt(text, allowance, run) : text.slice(0, allowance);
		remaining -= content.length;
		return {
			ref,
			artifact,
			content,
			partial: !allowance || content.length < text.length,
			binding: binds(state, artifact),
		};
	});
}

/** The tag carries a hash of the text, so nothing inside the text can close it. */
function sealed(name: string, text: string, labels: Record<string, string | undefined>) {
	const tag = `${name}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
	const attributes = Object.entries(labels)
		.filter(([, value]) => value)
		.map(([key, value]) => ` ${key}="${brief(value!.replace(/[\s"<>]+/g, " ").trim(), 160)}"`);
	return `<${tag}${attributes.join("")}>\n${text}\n</${tag}>`;
}

function list(title: string, items: readonly string[] = []) {
	return items.length ? `## ${title}\n${items.map((item) => `- ${item.replace(/\n/g, "\n  ")}`).join("\n")}` : "";
}

export function assignmentPrompt(state: SessionState, run: Run) {
	const { objective, workspace, scope, acceptance, decisions, constraints, references, escalateIf, evidence } =
		run.assignment;
	const pins = pinnedInputs(state, run).map(
		({ ref, artifact: { kind, title, summary }, content, partial, binding }) => ({
			binding,
			text: sealed("input", content, {
				ref,
				kind,
				title,
				summary: partial ? summary : undefined,
				shown: partial ? "in part" : undefined,
			}),
		}),
	);
	const follow = pins.filter((pin) => pin.binding).map((pin) => pin.text);
	const inform = [
		...pins.filter((pin) => !pin.binding).map((pin) => pin.text),
		...(evidence ?? []).map(({ label, text }) => sealed("note", text, { label })),
	];
	return [
		`# Assignment\n${objective}`,
		list(workspace === "edit" ? "Files you may change" : "Area to cover", scope),
		list("Done when", acceptance),
		list("Already decided", decisions),
		list("Keep to", constraints),
		list("Where to look", references),
		list("Ask before deciding", escalateIf),
		follow.length
			? `# Requirements and plans\nThey cover the whole job. The assignment above is your part.\n\n${follow.join("\n\n")}`
			: "",
		inform.length ? `# For information\n${inform.join("\n\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
}
