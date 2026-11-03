import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { migrate } from "../state/db.ts";
import { VIA_META } from "../upstream/hub.ts";
import { toolId } from "./ids.ts";
import type { CatalogDiff, CatalogSearchHit, CatalogTool, ServerCatalogInfo, UpstreamTool } from "./types.ts";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
/** Column order of `catalog_fts`: name, server, params, description. A name match outranks the rest. */
const BM25_WEIGHTS = "10, 6, 3, 2";
const MAX_SCHEMA_DEPTH = 8;

const MIGRATIONS = [
	`create table catalog_tools (
		server text not null,
		name text not null,
		id text not null unique,
		title text,
		description text,
		input_schema text not null,
		output_schema text,
		annotations text,
		hash text not null,
		primary key (server, name)
	)`,
	`create table catalog_servers (
		server text primary key,
		tool_count integer not null,
		fetched_at integer not null,
		ttl_ms integer
	)`,
	// Plain (not external-content) FTS5 keyed by catalog_tools.rowid; the trigger keeps deletes in sync.
	`create virtual table catalog_fts using fts5(name, server, params, description, tokenize = 'unicode61 remove_diacritics 2')`,
	`create trigger catalog_tools_ad after delete on catalog_tools begin
		delete from catalog_fts where rowid = old.rowid;
	end`,
	// An unwrapped gateway's tool: the gateway tool to call and the inner tool's id (JSON).
	"alter table catalog_tools add column via text",
	// What the server says about itself (MCP instructions), shown with its code-mode tools.
	"alter table catalog_servers add column instructions text",
];

interface ToolRow {
	server: string;
	name: string;
	id: string;
	title: string | null;
	description: string | null;
	input_schema: string;
	output_schema: string | null;
	annotations: string | null;
	hash: string;
	via: string | null;
}

interface ServerRow {
	server: string;
	tool_count: number;
	fetched_at: number;
	ttl_ms: number | null;
	instructions: string | null;
}

/** Splits `snake_case`, `camelCase`, `kebab-case`, and dotted names into lowercase words. */
export function words(text: string): string[] {
	return text
		.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
		.replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean)
		.map((word) => word.toLowerCase());
}

/** JSON with keys sorted recursively, so equal schemas hash equally whatever order the server used. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function hashTool(tool: UpstreamTool): string {
	const { title, description, inputSchema, outputSchema, annotations } = tool;
	return createHash("sha256").update(canonicalJson({ title, description, inputSchema, outputSchema, annotations })).digest("hex");
}

/** Property names at any depth: top level, nested objects, array items, and `anyOf` branches. */
function propertyNames(schema: unknown, depth = 0, found: string[] = []): string[] {
	if (depth > MAX_SCHEMA_DEPTH || !schema || typeof schema !== "object") return found;
	if (Array.isArray(schema)) {
		for (const item of schema) propertyNames(item, depth + 1, found);
		return found;
	}
	const record = schema as Record<string, unknown>;
	const properties = record.properties;
	if (properties && typeof properties === "object" && !Array.isArray(properties)) found.push(...Object.keys(properties));
	for (const value of Object.values(record)) propertyNames(value, depth + 1, found);
	return found;
}

function parseJson<T>(text: string | null): T | undefined {
	return text === null ? undefined : (JSON.parse(text) as T);
}

function toCatalogTool(row: ToolRow): CatalogTool {
	const tool: CatalogTool = {
		server: row.server,
		name: row.name,
		id: row.id,
		inputSchema: JSON.parse(row.input_schema) as Record<string, unknown>,
		hash: row.hash,
	};
	if (row.title !== null) tool.title = row.title;
	if (row.description !== null) tool.description = row.description;
	const outputSchema = parseJson<Record<string, unknown>>(row.output_schema);
	if (outputSchema) tool.outputSchema = outputSchema;
	const annotations = parseJson<NonNullable<CatalogTool["annotations"]>>(row.annotations);
	if (annotations) tool.annotations = annotations;
	const via = parseJson<NonNullable<CatalogTool["via"]>>(row.via);
	if (via) tool.via = via;
	return tool;
}

/** Quoted prefix tokens joined by OR: no user text reaches FTS5 as syntax. */
/**
 * The words of a search as a full-text query: the first few distinct ones. SQLite runs a search on
 * the daemon's one thread, and a query of thousands of OR'd prefix terms took minutes, blocking every
 * agent; no tool search needs more than a few dozen words.
 */
const MAX_QUERY_CHARS = 2_000;
const MAX_QUERY_WORDS = 32;

function ftsQuery(query: string): string {
	return [...new Set(words(query.slice(0, MAX_QUERY_CHARS)))]
		.slice(0, MAX_QUERY_WORDS)
		.map((word) => `"${word}"*`)
		.join(" OR ");
}

/**
 * SQLite cache of every upstream server's `tools/list`, with full-text search, so agents can search
 * tools while the servers are asleep.
 */
export class Catalog {
	constructor(private readonly db: Database) {
		migrate(db, "catalog", MIGRATIONS);
	}

	/** Replaces one server's tools in a single transaction and reports what changed, by tool id. */
	replaceServerTools(server: string, tools: UpstreamTool[], meta: { fetchedAt: number; ttlMs?: number; instructions?: string }): CatalogDiff {
		return this.db.transaction(() => this.replace(server, tools, meta))();
	}

	removeServer(server: string): void {
		this.db.transaction(() => {
			this.db.run("delete from catalog_tools where server = ?", [server]);
			this.db.run("delete from catalog_servers where server = ?", [server]);
		})();
	}

	/** All tools, or one server's, sorted by server then id. */
	tools(server?: string): CatalogTool[] {
		const rows =
			server === undefined
				? this.db.query<ToolRow, []>("select * from catalog_tools order by server, id").all()
				: this.db.query<ToolRow, [string]>("select * from catalog_tools where server = ? order by server, id").all(server);
		return rows.map(toCatalogTool);
	}

	get(id: string): CatalogTool | undefined {
		const row = this.db.query<ToolRow, [string]>("select * from catalog_tools where id = ?").get(id);
		return row ? toCatalogTool(row) : undefined;
	}

	/** Looks a tool up by the upstream form: config server name plus the name the server uses. */
	find(server: string, name: string): CatalogTool | undefined {
		const row = this.db.query<ToolRow, [string, string]>("select * from catalog_tools where server = ? and name = ?").get(server, name);
		return row ? toCatalogTool(row) : undefined;
	}

	servers(): ServerCatalogInfo[] {
		return this.db
			.query<ServerRow, []>("select * from catalog_servers order by server")
			.all()
			.map((row) => {
				const info: ServerCatalogInfo = { server: row.server, toolCount: row.tool_count, fetchedAt: row.fetched_at };
				if (row.ttl_ms !== null) info.ttlMs = row.ttl_ms;
				if (row.instructions) info.instructions = row.instructions;
				return info;
			});
	}

	/** Best matches first. An empty query returns nothing; list with `tools()` instead. */
	search(query: string, options: { server?: string; limit?: number } = {}): CatalogSearchHit[] {
		const match = ftsQuery(query);
		if (!match) return [];
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
		const bind: (string | number)[] = [match];
		let filter = "";
		if (options.server !== undefined) {
			filter = "and t.server = ?";
			bind.push(options.server);
		}
		bind.push(limit);
		const rows = this.db
			.query<ToolRow & { score: number }, (string | number)[]>(
				`select t.*, -bm25(catalog_fts, ${BM25_WEIGHTS}) as score
				from catalog_fts join catalog_tools t on t.rowid = catalog_fts.rowid
				where catalog_fts match ? ${filter}
				order by score desc, t.server, t.id
				limit ?`,
			)
			.all(...bind);
		return rows.map((row) => ({ ...toCatalogTool(row), score: row.score }));
	}

	private replace(server: string, tools: UpstreamTool[], meta: { fetchedAt: number; ttlMs?: number; instructions?: string }): CatalogDiff {
		const byName = new Map<string, UpstreamTool>();
		for (const tool of tools) byName.set(tool.name, tool);

		const existing = new Map(
			this.db
				.query<{ name: string; id: string; hash: string }, [string]>("select name, id, hash from catalog_tools where server = ?")
				.all(server)
				.map((row) => [row.name, row]),
		);
		const removed = [...existing.values()].filter((row) => !byName.has(row.name)).map((row) => row.id);
		for (const row of existing.values()) {
			if (!byName.has(row.name)) this.db.run("delete from catalog_tools where server = ? and name = ?", [server, row.name]);
		}
		this.db.run("delete from catalog_fts where rowid in (select rowid from catalog_tools where server = ?)", [server]);

		const taken = new Set(
			this.db.query<{ id: string }, [string]>("select id from catalog_tools where server <> ?").all(server).map((row) => row.id),
		);
		const ids = this.assignIds(server, byName, existing, taken);

		const added: string[] = [];
		const changed: string[] = [];
		for (const [name, tool] of byName) {
			const id = ids.get(name) as string;
			const hash = hashTool(tool);
			const previous = existing.get(name);
			if (!previous) added.push(id);
			else if (previous.hash !== hash) changed.push(id);
			this.upsertTool(server, tool, id, hash);
		}

		this.db.run(
			`insert into catalog_servers (server, tool_count, fetched_at, ttl_ms, instructions) values (?, ?, ?, ?, ?)
			on conflict(server) do update set tool_count = excluded.tool_count, fetched_at = excluded.fetched_at, ttl_ms = excluded.ttl_ms, instructions = excluded.instructions`,
			[server, byName.size, meta.fetchedAt, meta.ttlMs ?? null, meta.instructions?.slice(0, 8_000) ?? null],
		);
		return { added, removed, changed };
	}

	/** Known tools keep their id; new tools get a fresh one that collides with nothing. */
	private assignIds(
		server: string,
		byName: ReadonlyMap<string, UpstreamTool>,
		existing: ReadonlyMap<string, { id: string }>,
		taken: Set<string>,
	): Map<string, string> {
		const ids = new Map<string, string>();
		for (const name of byName.keys()) {
			const known = existing.get(name);
			if (!known) continue;
			ids.set(name, known.id);
			taken.add(known.id);
		}
		for (const name of byName.keys()) {
			if (ids.has(name)) continue;
			const id = toolId(server, name, taken);
			ids.set(name, id);
			taken.add(id);
		}
		return ids;
	}

	private upsertTool(server: string, tool: UpstreamTool, id: string, hash: string): void {
		const row = this.db
			.query<{ rowid: number }, (string | null)[]>(
				`insert into catalog_tools (server, name, id, title, description, input_schema, output_schema, annotations, hash, via)
				values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				on conflict(server, name) do update set
					title = excluded.title, description = excluded.description, input_schema = excluded.input_schema,
					output_schema = excluded.output_schema, annotations = excluded.annotations, hash = excluded.hash, via = excluded.via
				returning rowid`,
			)
			.get(
				server,
				tool.name,
				id,
				tool.title ?? null,
				tool.description ?? null,
				JSON.stringify(tool.inputSchema ?? {}),
				tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
				tool.annotations ? JSON.stringify(tool.annotations) : null,
				hash,
				tool._meta?.[VIA_META] ? JSON.stringify(tool._meta[VIA_META]) : null,
			);
		const params = [...new Set(propertyNames(tool.inputSchema).flatMap(words))].join(" ");
		this.db.run("insert into catalog_fts (rowid, name, server, params, description) values (?, ?, ?, ?, ?)", [
			row?.rowid as number,
			words(tool.name).join(" "),
			words(server).join(" "),
			params,
			tool.description ?? "",
		]);
	}
}
