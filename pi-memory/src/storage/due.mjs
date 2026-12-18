// A systemd ExecCondition. Exit before starting Pi or touching credentials on an empty queue.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function hasDueWork(home) {
	const path = join(home, "memory.sqlite");
	if (!existsSync(path) || !existsSync(join(home, "config.json"))) return false;
	const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
	if (!config.dreamModel || config.scheduled === false) return false;
	const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
	try {
		const now = Date.now();
		const pending = db
			.prepare(`SELECT 1 FROM projects p WHERE disabled=0 AND expires<=?
    AND lastRun<=? AND EXISTS(SELECT 1 FROM episodes e WHERE e.project=p.project AND pending=1) LIMIT 1`)
			.get(now, now - (config.intervalHours ?? 6) * 3600000);
		return Boolean(pending);
	} finally {
		db.close();
	}
}
