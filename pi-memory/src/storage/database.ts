// SQLite owns the queue, complete revisions and their derived full-text index.
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(home: string) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const file = join(home, "memory.sqlite");
	closeSync(openSync(file, "a", 0o600));
	const db = new DatabaseSync(file);
	db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
	transaction(db, () => {
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (version === 2) return;
		if (version === 1) return sourceIndex(db);
		if (version !== 0) throw new Error("Memory database is newer than this extension.");
		db.exec(`
            CREATE TABLE projects (
                project TEXT PRIMARY KEY, disabled INTEGER DEFAULT 0,
                version INTEGER DEFAULT 0, essentials TEXT DEFAULT '[]',
                lease TEXT, expires INTEGER DEFAULT 0, lastRun INTEGER DEFAULT 0
            );
            CREATE TABLE paused (session TEXT PRIMARY KEY);
            CREATE TABLE episodes (
                project TEXT, id TEXT, session TEXT, pending INTEGER, data TEXT,
                PRIMARY KEY(project,id)
            );
            CREATE INDEX queue ON episodes(project,pending);
            CREATE INDEX chat ON episodes(session,pending);
            CREATE TABLE revisions (
                project TEXT, id TEXT, revision INTEGER, data TEXT,
                PRIMARY KEY(project,id,revision)
            );
            CREATE VIEW current AS
                SELECT r.* FROM revisions r
                WHERE revision=(SELECT max(revision) FROM revisions WHERE project=r.project AND id=r.id);
            CREATE TABLE forgotten (project TEXT, id TEXT, PRIMARY KEY(project,id));
            CREATE VIRTUAL TABLE search USING fts5(project UNINDEXED,id UNINDEXED,content);
            CREATE TABLE dreams (
                project TEXT, timestamp INTEGER, model TEXT, result TEXT, tokens INTEGER, cost REAL
            );

        `);
		sourceIndex(db);
	});
	return db;
}

// Never hold this lock over a model call.
export function transaction<T>(db: DatabaseSync, run: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = run();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

// FTS stores postings only. The full chat stays in Pi's session file. Stable keys survive VACUUM.
function sourceIndex(db: DatabaseSync) {
	db.exec(`
 CREATE TABLE source_keys (
  key INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL, UNIQUE(project,id),
  FOREIGN KEY(project,id) REFERENCES episodes(project,id) ON DELETE CASCADE
 );
 CREATE VIRTUAL TABLE source_search USING fts5(content, content='', contentless_delete=1);
 CREATE TRIGGER clear_source AFTER DELETE ON source_keys BEGIN
  DELETE FROM source_search WHERE rowid=old.key;
 END;
 PRAGMA user_version=2;
 `);
}
