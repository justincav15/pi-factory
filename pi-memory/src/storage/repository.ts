// Readers are scoped at the database boundary. Administrative operations use an explicit project.
import type { DatabaseSync } from "node:sqlite";
import { type Document, type Episode, PERSONAL, type Reader, reference, target } from "../domain.ts";
import { renderDocument } from "../render.ts";
import { openDatabase, transaction } from "./database.ts";
import { DreamQueue } from "./queue.ts";

interface Stored {
	data: string;
}
function decode<T>(row: unknown): T {
	return JSON.parse((row as Stored).data) as T;
}

const stopWords = new Set(
	(
		"the a an and or but nor to of in on at by for from with into onto as is are was were be been being it its this " +
		"that these those so if then than not no do does did can could should would will shall may might must we you " +
		"he she they them our your their my me us i all any each some when what which who how why where there here"
	).split(" "),
);

export class Repository {
	private readonly db: DatabaseSync;
	readonly queue: DreamQueue;

	constructor(home: string) {
		this.db = openDatabase(home);
		this.queue = new DreamQueue(this.db);
	}

	close() {
		this.db.close();
	}

	/** Keep multi-record changes synchronous so a writer never waits on Pi or a provider. */
	write<T>(run: () => T): T {
		return transaction(this.db, run);
	}

	private ensure(project: string) {
		// The first scheduled batch also gets a full collection interval.
		this.db.prepare("INSERT OR IGNORE INTO projects(project,lastRun) VALUES (?,?)").run(project, Date.now());
	}

	enabled(project: string, session?: string) {
		return !this.db
			.prepare(
				"SELECT 1 FROM paused WHERE session=? UNION ALL SELECT 1 FROM projects WHERE project=? AND disabled=1",
			)
			.get(session ?? null, project);
	}

	setChat(project: string, session: string, enabled: boolean) {
		this.write(() => {
			this.ensure(project);
			if (enabled) {
				this.db.prepare("DELETE FROM paused WHERE session=?").run(session);
				return;
			}
			this.db.prepare("INSERT OR IGNORE INTO paused(session) VALUES (?)").run(session);
			this.db
				.prepare(
					"DELETE FROM search WHERE project=? AND id IN (SELECT id FROM episodes WHERE session=? AND pending<>0 AND project=?)",
				)
				.run(project, session, project);
			const removed = this.db
				.prepare("DELETE FROM episodes WHERE project=? AND session=? AND pending<>0")
				.run(project, session);
			// A dream in flight may cite these entries. Invalidate its snapshot only when something was discarded.
			if (removed.changes) this.invalidate(project);
		});
	}

	setProject(project: string, enabled: boolean) {
		this.ensure(project);
		this.db.prepare("UPDATE projects SET disabled=?,version=version+1 WHERE project=?").run(enabled ? 0 : 1, project);
	}

	private invalidate(project: string) {
		this.db.prepare("UPDATE projects SET version=version+1 WHERE project=?").run(project);
	}

	capture(project: string, episode: Episode, visibleText?: string) {
		return this.write(() => {
			if (!this.enabled(project, episode.session) || this.forgotten(project, episode.id)) return false;
			this.ensure(project);
			const result = this.db
				.prepare("INSERT OR IGNORE INTO episodes VALUES (?,?,?,1,?)")
				.run(project, episode.id, episode.session, JSON.stringify(episode));
			if (!result.changes) return false;
			this.db.prepare("INSERT INTO search VALUES (?,?,?)").run(project, episode.id, episode.text);
			if (visibleText !== undefined) this.indexSource(project, episode, visibleText);
			return true;
		});
	}

	episode(project: string, id: string) {
		const row = this.db.prepare("SELECT data FROM episodes WHERE project=? AND id=?").get(project, id);
		return row ? decode<Episode>(row) : undefined;
	}

	// Index only captured ranges. A concurrent forget, pause or project disable wins.
	indexSource(project: string, episode: Episode, text: string) {
		if (!this.enabled(project, episode.session)) return;
		const added = this.db
			.prepare(
				"INSERT OR IGNORE INTO source_keys(project,id) SELECT project,id FROM episodes WHERE project=? AND id=? AND session=?",
			)
			.run(project, episode.id, episode.session);
		if (added.changes)
			this.db.prepare("INSERT INTO source_search(rowid,content) VALUES (?,?)").run(added.lastInsertRowid, text);
	}

	unindexed(project: string) {
		return this.db
			.prepare(`SELECT e.data FROM episodes e LEFT JOIN source_keys k USING(project,id)
   WHERE e.project=? AND k.key IS NULL AND e.session NOT IN (SELECT session FROM paused)`)
			.all(project)
			.map(decode<Episode>);
	}

	sourceList(project: string, query: string, offset: number, limit: number, session?: string) {
		const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12);
		if (query && !terms?.length) return [];
		const search = terms?.map((t) => `"${t}"`).join(" AND ");
		return this.db
			.prepare(`SELECT e.data FROM episodes e
   ${search ? "JOIN source_keys k USING(project,id) JOIN source_search ON source_search.rowid=k.key" : ""}
   WHERE e.project=? AND e.session NOT IN (SELECT session FROM paused)
   ${session ? "AND e.session=?" : ""} ${search ? "AND source_search MATCH ?" : ""}
   ORDER BY e.rowid DESC LIMIT ? OFFSET ?`)
			.all(project, ...(session ? [session] : []), ...(search ? [search] : []), limit, offset)
			.map(decode<Episode>);
	}

	history(project: string, id: string) {
		return this.db
			.prepare("SELECT data FROM revisions WHERE project=? AND id=? ORDER BY revision DESC")
			.all(project, id)
			.map(decode<Document>);
	}

	current(project: string, id: string) {
		const row = this.db
			.prepare("SELECT data FROM revisions WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1")
			.get(project, id);
		return row ? decode<Document>(row) : undefined;
	}

	list(project: string) {
		return this.db
			.prepare("SELECT data FROM current WHERE project=? ORDER BY json_extract(data,'$.updated') DESC, id")
			.all(project)
			.map(decode<Document>);
	}

	essentials(project: string): string[] {
		const row = this.db.prepare("SELECT essentials FROM projects WHERE project=?").get(project);
		return row ? JSON.parse(String(row.essentials)) : [];
	}

	prioritize(project: string, ids: string[]) {
		this.ensure(project);
		this.db
			.prepare("UPDATE projects SET essentials=?, version=version+1 WHERE project=?")
			.run(JSON.stringify(ids), project);
	}

	/** Count recent lookups per document. Episodes record each read as reference@revision. */
	reads(project: string) {
		const counts = new Map<string, number>();
		const rows = this.db
			.prepare(`SELECT value FROM (SELECT data FROM episodes WHERE project=? ORDER BY rowid DESC LIMIT 500),
            json_each(data, '$.used')`)
			.all(project);
		for (const row of rows) {
			const id = String(row.value).replace(/@\d+$/, "");
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		return counts;
	}

	forgotten(project: string, id: string) {
		return Boolean(this.db.prepare("SELECT 1 FROM forgotten WHERE project=? AND id=?").get(project, id));
	}

	// Called inside the writer's transaction, alongside evidence and primary updates.
	save(doc: Document) {
		if (this.forgotten(doc.scope, doc.id)) throw new Error("This identifier was forgotten. Use a new identifier.");
		this.ensure(doc.scope);
		this.db
			.prepare("INSERT INTO revisions VALUES (?,?,?,?)")
			.run(doc.scope, doc.id, doc.revision, JSON.stringify(doc));
		this.db.prepare("DELETE FROM search WHERE project=? AND id=?").run(doc.scope, doc.id);
		if (doc.status === "published")
			this.db.prepare("INSERT INTO search VALUES (?,?,?)").run(doc.scope, doc.id, renderDocument(doc));
		this.invalidate(doc.scope);
	}

	erase(project: string, id: string) {
		this.db.prepare("INSERT OR IGNORE INTO forgotten VALUES (?,?)").run(project, id);
		this.db.prepare("DELETE FROM revisions WHERE project=? AND id=?").run(project, id);
		this.db.prepare("DELETE FROM episodes WHERE project=? AND id=?").run(project, id);
		this.db.prepare("DELETE FROM search WHERE project=? AND id=?").run(project, id);
		this.prioritize(
			project,
			this.essentials(project).filter((key) => key !== id),
		);
	}

	visible(reader: Reader) {
		if (reader.childIds)
			return [...reader.childIds].map((id) => this.read(reader, id)).filter((doc) => doc !== undefined);
		return [...this.list(PERSONAL), ...this.list(reader.project)].filter((doc) => doc.status === "published");
	}

	read(reader: Reader, id: string) {
		const key = target(reader.project, id);
		if (reader.childIds && (key.scope === PERSONAL || !reader.childIds.has(id))) return;
		const doc = this.current(key.scope, key.id);
		if (doc?.status === "published") return doc;
	}

	search(reader: Reader, query: string, kind: "documents" | "project" | "episodes" = "documents") {
		const episodes = kind === "episodes";
		// Terms are ORed, so a function word would match almost every document.
		const terms = query
			.match(/[\p{L}\p{N}_]+/gu)
			?.filter((word) => word.length > 1 && !stopWords.has(word.toLowerCase()))
			.slice(0, 12);
		if (!terms?.length || (reader.childIds && (episodes || !reader.childIds.size))) return [];
		const match = terms.map((word) => `"${word}"`).join(" OR ");
		const scope = reader.childIds || kind !== "documents" ? [reader.project] : [reader.project, PERSONAL];
		const ids = reader.childIds ? [...reader.childIds] : [];
		const rows = this.db
			.prepare(`SELECT project,id FROM search WHERE search MATCH ?
            AND project IN (${scope.map(() => "?").join(",")})
            AND id ${episodes ? "" : "NOT"} LIKE 'episode/%'
            ${ids.length ? `AND id IN (${ids.map(() => "?").join(",")})` : ""}
            ORDER BY rank LIMIT 12`)
			.all(match, ...scope, ...ids);
		return rows.map((row) => reference({ scope: String(row.project), id: String(row.id) }));
	}

	primary(reader: Reader) {
		const docs = this.visible(reader);
		const essentials = reader.childIds
			? []
			: this.essentials(PERSONAL).map((id) => reference({ scope: PERSONAL, id }));
		essentials.push(...this.essentials(reader.project));
		const selected = new Set(essentials);
		docs.sort((a, b) => Number(selected.has(reference(b))) - Number(selected.has(reference(a))));
		return { docs, essentials };
	}

	primaryVersion(reader: Reader) {
		const row = this.db
			.prepare("SELECT coalesce(sum(version),0) AS revision FROM projects WHERE project IN (?,?)")
			.get(reader.project, reader.childIds ? reader.project : PERSONAL);
		return Number(row?.revision);
	}
}
