// Interactive commands and status rendering. Print and JSON mode use Pi's native output.

import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { planPrune, prune, type Worktree } from "../core/cleanup.ts";
import { LEAD, openQuestion, runStatus } from "../core/contracts.ts";
import { deliveryText } from "../core/delivery.ts";
import type { Factory } from "../core/factory.ts";
import type { SessionState } from "../core/state.ts";
import { artifactList, brief, inspect, loadView, pendingDecisions, workView } from "../core/views.ts";
import { reportCommand } from "./report.ts";

export function displayStatus(ctx: ExtensionContext, state: SessionState) {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
	const job = state.activeJobId ? state.job() : undefined;
	const runs = [...state.runs.values()];
	const live = runs.filter((run) => !run.result);
	const { running, queued, waiting, cost } = loadView(state, LEAD);
	const open = workView(state);
	const phase = (name: string) => open.filter((w) => w.phase === name).length;
	// Attention: user decisions, unanswered direct questions and candidates waiting for review.
	const questions = state.children(LEAD).filter((run) => openQuestion(run)).length;
	const attention = pendingDecisions(state).length + questions + phase("review");
	const activeOps = [...state.operations.values()].filter(
		(op) => op.status === "queued" || op.status === "running",
	).length;
	const count = (value: number, label: string) => (value ? [`${value} ${label}`] : []);
	const stats = [
		"factory",
		job?.branch ?? "no job",
		`${running} running`,
		...count(phase("ready"), "ready"),
		...count(phase("blocked"), "blocked"),
		...count(attention, "attention"),
		...count(queued, "queued"),
		...count(waiting, "waiting"),
		...count(activeOps, activeOps === 1 ? "operation" : "operations"),
		`$${cost.toFixed(4)} delegated`,
	];
	ctx.ui.setStatus("factory", stats.join(" · "));
	const lines = live
		.slice(0, 4)
		.map(
			(run) =>
				`  ${run.id} ${run.assignment.profile}  ${brief((run.step ?? run.assignment.objective).replace(/\s+/g, " "), 60)}`,
		);
	if (live.length > 4) lines.push(`  ${live.length - 4} more · /agents`);
	ctx.ui.setWidget("factory", lines.length ? lines : undefined);
}

export function registerCommands(pi: ExtensionAPI, agentDir: string, getFactory: () => Factory) {
	function command(
		name: string,
		description: string,
		run: (factory: Factory, args: string, ctx: ExtensionContext) => unknown,
	) {
		pi.registerCommand(name, {
			description,
			async handler(args, ctx) {
				try {
					const result = await run(getFactory(), args.trim(), ctx);
					const message = typeof result === "string" ? result : JSON.stringify(result, null, 2);
					ctx.ui.notify(brief(message, 6000), "info");
				} catch (error) {
					ctx.ui.notify(String(error), "error");
				}
			},
		});
	}

	command("factory", "Show factory configuration, session and commands", async (factory) =>
		[
			`Factory · ${join(agentDir, "factory.json")}`,
			...Object.entries(factory.profiles).map(([name, profile]) => `${name}  ${profile.model}  ${profile.thinking}`),
			"/report [job-id|session] [page]  /jobs  /agents  /artifacts  /inspect <id>",
			factory.detachedLead
				? "Live · /work  /decisions  /answer <decision-id> <text>"
				: "Foreground · waits for all assignments",
			"/message <id> <text>  /cancel <id>  /prune [--yes]",
			`Concurrent children: ${factory.slots.limit ?? "unlimited"} · Required check: ${(await factory.requiredCheck()) ?? "agent choice"}`,
			`Shared from checkout: ${factory.sharedPatterns.join(", ") || "none"}`,
			`Session data ${factory.state.directory}`,
			"Trusted local worktrees. Shell commands can access the host.",
		].join("\n"),
	);
	command(
		"report",
		"Show model costs, time, verification and the agent tree for a job or session",
		(factory, args, ctx) => reportCommand(factory.state, ctx, args),
	);
	command("work", "List open work, owners, dependencies and operations", ({ state }, id) => {
		if (id) return inspect(state, LEAD, id);
		const lines = workView(state).map((w) =>
			[
				w.id,
				w.workstream,
				w.phase,
				w.priority,
				w.job,
				w.schedulingNote,
				...w.owners,
				...w.blocked,
				brief(w.objective.replace(/\s+/g, " "), 80),
			]
				.filter(Boolean)
				.join("  "),
		);
		for (const op of state.operations.values())
			if (!op.ended) lines.push(`${op.id}  ${op.status}  ${op.action}  ${op.job}`);
		for (const d of pendingDecisions(state)) lines.push(`${d.id}  ${brief(d.question, 96)}`);
		return lines.join("\n") || "No open work.";
	});
	command(
		"decisions",
		"Show outstanding design questions",
		({ state }) =>
			pendingDecisions(state)
				.map((d) =>
					[
						`${d.id}  ${d.work.join(" ")}`,
						d.question,
						d.context,
						...(d.choices?.map((c) => `${c.label}  + ${c.pros}  − ${c.cons}`) ?? [d.options?.join(" / ")]),
						d.recommendation && `Recommended · ${d.recommendation}`,
						d.rationale,
						...(d.supportingEvidence ?? []).map((ref) => `Evidence · ${ref} · ${state.artifact(ref).title}`),
					]
						.filter(Boolean)
						.join("\n"),
				)
				.join("\n\n") || "No pending decisions.",
	);
	command("answer", "Answer a grouped decision", async (factory, args) => {
		const [id, text] = splitFirst(args);
		await answerDecision(factory, pi, id, text);
		return `Answered ${id}`;
	});
	command("jobs", "List task branches, verification and pull requests", (factory) => listJobs(factory.state));
	command("agents", "Show the delegation tree and individual model costs", (factory) => listAgents(factory.state));
	command("artifacts", "List latest artifacts and stale dependencies", (factory) => artifactList(factory.state));
	command("inspect", "Inspect a job, assignment or exact artifact version", (factory, id) =>
		inspect(factory.state, LEAD, id || undefined),
	);
	command("message", "Steer a live assignment. Use /answer for pending decisions", async (factory, args) => {
		const [id, text] = splitFirst(args);
		if (!text) throw new Error("Usage: /message <id> <text>");
		const outcome = await factory.message(LEAD, id, text);
		return outcome === "answered" ? `Answered ${id}` : "Steering queued.";
	});
	command("cancel", "Cancel a work item, operation or assignment subtree", async (factory, id) => {
		await factory.cancelTarget(LEAD, id);
		return factory.state.operations.has(id) ? `Cancellation requested for ${id}` : `Stopped ${id}`;
	});
	command("prune", "Remove worktrees of committed jobs and settled assignments", async (factory, args, ctx) => {
		if (args && args !== "--yes") throw new Error("Usage: /prune [--yes]");
		const plan = await planPrune(factory);
		const kept = plan.keep.length ? `\nKept:\n${rows(plan.keep)}` : "";
		if (!plan.remove.length) return `No worktrees to remove.${kept}`;
		if (args !== "--yes") {
			const message = `${rows(plan.remove)}\nBranches, artifacts and traces stay.`;
			if (!ctx.hasUI) throw new Error(`Run /prune --yes to remove:\n${message}`);
			if (!(await ctx.ui.confirm(`Remove ${count(plan.remove)}?`, message))) return "Nothing removed.";
		}
		const result = await prune(factory, plan);
		const left = result.kept.length ? `\nKept:\n${rows(result.kept)}` : "";
		return `Removed ${count(result.removed)}:\n${rows(result.removed)}${left}`;
	});
}

/** The leading ID, then the rest verbatim so multi-line answers keep their formatting. */
function splitFirst(args: string) {
	const id = args.split(/\s/, 1)[0];
	return [id, args.slice(id.length).trim()] as const;
}

function count(items: Worktree[]) {
	return `${items.length} worktree${items.length === 1 ? "" : "s"}`;
}

function rows(items: Worktree[]) {
	return items.map((item) => `  ${item.id} · ${item.reason}`).join("\n");
}

function listJobs(state: SessionState) {
	const lines = [];
	for (const job of state.jobs.values()) {
		const marker = job.id === state.activeJobId ? "*" : " ";
		let status = "open";
		if (job.check) status = `last check ${job.check.passed ? "passed" : "failed"} at ${job.check.tree.slice(0, 10)}`;
		lines.push(`${marker} ${job.id}  ${job.branch}  ${job.commit ?? status}\n  ${job.cwd}`);
		if (job.delivery) lines.push(`  ${deliveryText(job.delivery)}`);
	}
	return lines.join("\n") || "No jobs.";
}

function listAgents(state: SessionState) {
	const lines: string[] = [];
	function walk(parent: string, padding: string) {
		for (const run of state.children(parent)) {
			const status = run.unused ? "unused" : run.rejection ? "rejected" : runStatus(run);
			const cost = run.cost.toFixed(4);
			lines.push(
				`${padding}${run.id} ${run.assignment.profile} ${status} ${Math.round(((run.ended ?? Date.now()) - run.started) / 1000)}s ${run.tokens} tokens $${cost} ${brief(run.assignment.objective, 60)}`,
			);
			walk(run.id, `${padding}  `);
		}
	}
	walk(LEAD, "");
	return lines.join("\n") || "No assignments.";
}

/** Answer in the owning session, waking the lead only if a child cannot resume. */
export async function answerDecision(factory: Factory, pi: ExtensionAPI, id: string, text: string) {
	const result = await factory.work.answer(id, text);
	pi.sendMessage(
		{
			customType: "factory.answer",
			content: `User answered ${id}. Continue affected work. ${JSON.stringify(result)}`,
			display: false,
		},
		{ triggerTurn: !result.resumed.length || !!result.missed.length, deliverAs: "followUp" },
	);
	return result;
}
