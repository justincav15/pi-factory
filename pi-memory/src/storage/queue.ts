// Own pending episodes, per-project leases and the audit trail. No model call holds a SQLite lock.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Episode } from "../domain.ts";
import { transaction } from "./database.ts";

export interface Claim {
	project: string;
	lease: string;
	version: number;
}

export interface DreamUsage {
	model: string;
	tokens: number;
	cost: number;
}

const leaseDurationMs = 10 * 60 * 1000;
const maxAttempts = 3;

export class DreamQueue {
	private readonly db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.db = db;
	}

	projects() {
		return this.db
			.prepare("SELECT DISTINCT project FROM episodes WHERE pending=1")
			.all()
			.map((row) => String(row.project));
	}

	status(project: string) {
		const counts = this.db
			.prepare(
				"SELECT count(*) FILTER (WHERE pending=1) AS pending, count(*) FILTER (WHERE pending=2) AS quarantined FROM episodes WHERE project=?",
			)
			.get(project);
		const recent = this.db.prepare("SELECT * FROM dreams WHERE project=? ORDER BY rowid DESC LIMIT 1").get(project);
		return { pending: Number(counts?.pending), quarantined: Number(counts?.quarantined), recent };
	}

	/** Freeze a finite set of eligible episodes. An inaccessible worktree cannot block its siblings. */
	pending(project: string, limit: number, allowed?: (episode: Episode) => boolean) {
		const rows = this.db.prepare("SELECT data FROM episodes WHERE project=? AND pending=1 ORDER BY rowid");
		const selected: Episode[] = [];
		for (const row of rows.iterate(project)) {
			const episode = JSON.parse(String(row.data)) as Episode;
			if (allowed && !allowed(episode)) continue;
			selected.push(episode);
			if (selected.length === limit) break;
		}
		return selected;
	}

	/** A competing worker may have consumed some of the snapshot before this claim. */
	claim(project: string, batch: Episode[], now: number, intervalMs: number): Claim | undefined {
		return transaction(this.db, () => {
			const row = this.db.prepare("SELECT * FROM projects WHERE project=?").get(project);
			if (!row || row.disabled || Number(row.expires) > now) return;
			if (intervalMs && Number(row.lastRun) > now - intervalMs) return;
			const pending = this.db.prepare("SELECT 1 FROM episodes WHERE project=? AND id=? AND pending=1");
			if (!batch.every((episode) => pending.get(project, episode.id))) return;
			const lease = randomUUID();
			this.db
				.prepare("UPDATE projects SET lease=?,expires=? WHERE project=?")
				.run(lease, now + leaseDurationMs, project);
			return { project, lease, version: Number(row.version) };
		});
	}

	current({ project, lease, version }: Claim, now: number) {
		return Boolean(
			this.db
				.prepare("SELECT 1 FROM projects WHERE project=? AND lease=? AND version=? AND disabled=0 AND expires>?")
				.get(project, lease, version, now),
		);
	}

	/** The caller saves document revisions and acknowledges their input in the same transaction. */
	acknowledge(project: string, batch: Episode[]) {
		const finish = this.db.prepare("UPDATE episodes SET pending=0 WHERE project=? AND id=?");
		for (const episode of batch) finish.run(project, episode.id);
	}

	/**
	 * Count unusable model output against each episode in the batch. Quarantine (pending=2) a batch that keeps failing,
	 * so the next run reaches later evidence instead of paying for the same failure every interval.
	 */
	fail(project: string, batch: Episode[]) {
		const attempt = this.db.prepare(
			`UPDATE episodes SET data=json_set(data,'$.attempts',coalesce(json_extract(data,'$.attempts'),0)+1),
            pending=CASE WHEN coalesce(json_extract(data,'$.attempts'),0)+1>=? THEN 2 ELSE pending END
            WHERE project=? AND id=? AND pending=1`,
		);
		for (const episode of batch) attempt.run(maxAttempts, project, episode.id);
	}

	/** Return quarantined evidence to the queue with a fresh attempt count, for example after changing the model. */
	requeue(project: string) {
		return Number(
			this.db
				.prepare("UPDATE episodes SET pending=1,data=json_set(data,'$.attempts',0) WHERE project=? AND pending=2")
				.run(project).changes,
		);
	}

	/** Pending evidence nobody may read yet still starts a new interval, so the timer does not start Pi every check. */
	defer(project: string, now: number) {
		this.db.prepare("UPDATE projects SET lastRun=? WHERE project=? AND expires<=?").run(now, project, now);
	}

	/** Failures also start a new interval so a provider outage cannot trigger a paid retry loop. */
	record({ project, lease }: Claim, now: number, result: string, usage: DreamUsage) {
		this.db
			.prepare("INSERT INTO dreams VALUES (?,?,?,?,?,?)")
			.run(project, now, usage.model, result, usage.tokens, usage.cost);
		// A late completion must never release a newer worker's lease.
		this.db
			.prepare("UPDATE projects SET lease=NULL,expires=0,lastRun=? WHERE project=? AND lease=?")
			.run(now, project, lease);
	}
}
