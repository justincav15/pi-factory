// Outcome and coordination measures for the current conversation, independent of the run filter.
import { cost, duration, fold, h, money, num, plural, type Snapshot, title } from "./common.ts";

function group(name: string, rows: [string, number | string][]) {
	return h`<section><h3>${name}</h3><dl>${rows.map(
		([label, value]) => h`<div><dt>${label}</dt><dd>${value}</dd></div>`,
	)}</dl></section>`;
}

function measured(ms: number | null) {
	if (ms === null) return "—";
	return ms > 0 && ms < 1000 ? "<1s" : duration(ms);
}
const missing = "—";

/** The four numbers that say whether the work holds up and what it costs. */
export function headlines(s: Snapshot) {
	const { metrics: m } = s;
	const charges = m.pricing === "reported";
	return h`<div class="stats">${[
		["Verified tasks", m.verifiedOutcomes],
		["Passed first check", m.firstChecks ? `${m.firstPassed} / ${m.firstChecks}` : missing],
		["Cost per verified task", m.costPerVerifiedOutcome === null ? missing : money(m.costPerVerifiedOutcome)],
		["Total cost", money(cost(s), charges)],
	].map(([label, value]) => h`<div>${label}<strong>${value}</strong></div>`)}</div>
	${!charges && h`<p class="fine amber">${m.pricing === "unavailable" ? "Pricing unavailable for this chat." : "Some usage has no confirmed price. Totals include reported charges only."}</p>`}`;
}

export function measures(s: Snapshot) {
	const { metrics: m, lead, runs } = s;
	const delegated = runs.reduce((n, r) => n + r.cost, 0);
	const tokens = lead.tokens + runs.reduce((n, r) => n + r.tokens, 0);
	const workflows = Object.entries(s.workflows);
	return fold(
		"measures",
		"More numbers",
		"Usage, coordination, speed and quality",
		h`<div class="performance">
	${group("Usage", [
		["Lead", money(lead.cost, m.leadPriced)],
		[
			"Other agents",
			money(
				delegated,
				runs.every((r) => r.priced),
			),
		],
		["Total tokens", num(tokens)],
		["Largest lead context", lead.peakContextTokens === null ? missing : `${num(lead.peakContextTokens)} tokens`],
	])}
	${group("Coordination", [
		["Lead turns", lead.turns],
		["Results per wake", m.wakes ? `${(m.results / m.wakes).toFixed(1)} · ${m.wakes} wakes` : missing],
		["Decisions", `${m.decisions} · ${m.openDecisions} open`],
		["Decision wait", measured(m.decisionMs)],
	])}
	${group("Throughput", [
		["Verified tasks per hour", m.verifiedPerHour?.toFixed(2) ?? missing],
		["Time queued", measured(m.queueMs)],
		["Agent runtime", measured(m.executionMs)],
		["Verification", measured(m.verificationMs)],
	])}
	${group("Quality", [
		["Reviews · findings", `${m.reviews} · ${m.findings}`],
		["Failed checks", `${m.verificationFailures} · ${m.failuresAfterReview} after review`],
		["Reassignments", `${m.reassignments} · ${money(m.reworkCost, m.reworkPriced)}`],
		["Unsuccessful runs", money(m.failedCost, m.failedPriced)],
	])}
	${
		workflows.length > 0 &&
		group(
			"Workflows",
			workflows.map(([name, w]) => [
				title(name),
				`${w.completed} / ${w.runs} completed · ${plural(w.workers, "agent")}, ${w.unused} unused · ${money(w.cost, w.priced)}`,
			]),
		)
	}</div>
	<h4>How these are measured</h4>
	<p>Each verified task counts once. Splitting one request into more tasks can lower the cost per task without reducing total spend. A verified legacy job counts once. First checks cover distinct job requirements. Cost includes planning, reviews and retries. Failed and replacement runs can overlap.</p>
	<p>Agent and decision times are summed, including parallel work. Check time can overlap agent runtime. Later failures are reported for the same job and may concern a different change. Totals include the lead and every agent once, and providers may omit pricing.</p>
	<p>Export includes IDs, roles, models, timings, usage, revisions and counts. Messages, commands and file contents stay here.</p>`,
	);
}
