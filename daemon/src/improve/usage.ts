import type { Database } from "bun:sqlite";
import { migrate } from "../state/db.ts";
import { validPath } from "./fields.ts";

/**
 * Counts for insights, kept in state.db: which fields of each tool's results scripts read, and what
 * agents searched for. Like the rest of state.db, losing it loses nothing that matters.
 */

const KEEP_DAYS = 30;
const MAX_TOOLS = 50;
const MAX_PATHS = 400;
/** Fields kept per tool: the most read. */
const MAX_ROWS_PER_TOOL = 500;

export interface FieldUse {
	path: string;
	/** Scripts that read this field. */
	scripts: number;
	lastSeen: number;
}

export interface SearchRecord {
	at: number;
	client: string;
	query: string;
	server?: string;
	hits: number;
}

export class UsageStore {
	constructor(private readonly db: Database) {
		migrate(db, "usage", [
			"create table field_usage (tool_id text not null, path text not null, scripts integer not null, last_seen integer not null, primary key (tool_id, path))",
			"create table search_log (at integer not null, client text not null, query text not null, server text, hits integer not null)",
			"create index search_log_at on search_log (at desc)",
		]);
	}

	/**
	 * Fields one script read, by tool id. The sandbox reports them, so the input is checked: known
	 * tools only, well-formed paths, and a cap on how many.
	 */
	recordFields(fields: unknown, known: (toolId: string) => boolean): void {
		if (!fields || typeof fields !== "object" || Array.isArray(fields)) return;
		const now = Date.now();
		const upsert = this.db.prepare(
			`insert into field_usage (tool_id, path, scripts, last_seen) values (?, ?, 1, ?)
			 on conflict (tool_id, path) do update set scripts = scripts + 1, last_seen = excluded.last_seen`,
		);
		this.db.transaction(() => {
			for (const [toolId, paths] of Object.entries(fields as Record<string, unknown>).slice(0, MAX_TOOLS)) {
				if (!known(toolId) || !Array.isArray(paths)) continue;
				for (const path of new Set(paths.slice(0, MAX_PATHS))) if (typeof path === "string" && validPath(path)) upsert.run(toolId, path, now);
				this.db.run(
					`delete from field_usage where tool_id = ?1 and rowid not in
					 (select rowid from field_usage where tool_id = ?1 order by scripts desc, last_seen desc limit ${MAX_ROWS_PER_TOOL})`,
					[toolId],
				);
			}
			this.db.run("delete from field_usage where last_seen < ?", [now - KEEP_DAYS * 86_400_000]);
		}).immediate();
	}

	fields(toolId: string): FieldUse[] {
		return this.db
			.query<{ path: string; scripts: number; last_seen: number }, [string]>("select path, scripts, last_seen from field_usage where tool_id = ? order by scripts desc, path")
			.all(toolId)
			.map((row) => ({ path: row.path, scripts: row.scripts, lastSeen: row.last_seen }));
	}

	recordSearch(record: Omit<SearchRecord, "at">): void {
		const now = Date.now();
		this.db.run("insert into search_log (at, client, query, server, hits) values (?, ?, ?, ?, ?)", [now, record.client, record.query.slice(0, 300), record.server ?? null, record.hits]);
		// Pruned now and then, not on every search.
		if (Math.random() < 0.02) this.db.run("delete from search_log where at < ?", [now - KEEP_DAYS * 86_400_000]);
	}

	searches(since: number): SearchRecord[] {
		return this.db
			.query<{ at: number; client: string; query: string; server: string | null; hits: number }, [number]>("select * from search_log where at >= ? order by at desc limit 5000")
			.all(since)
			.map((row) => ({ at: row.at, client: row.client, query: row.query, ...(row.server ? { server: row.server } : {}), hits: row.hits }));
	}
}
