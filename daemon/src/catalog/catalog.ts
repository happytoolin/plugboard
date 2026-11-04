import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { migrate } from "../state/db.ts";
import { VIA_META } from "../upstream/hub.ts";
import { toolId } from "./ids.ts";
import type { CatalogDiff, CatalogSearchHit, CatalogTool, ServerCatalogInfo, UpstreamTool } from "./types.ts";
import { canonicalJson } from "../canonical.ts";
import { queryWords, rankScore, stem, synonyms } from "./rank.ts";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
/** Column order of `catalog_fts`: name, server, params, description. A name match outranks the rest. */
const BM25_WEIGHTS = "10, 6, 3, 2";
const MAX_SCHEMA_DEPTH = 8;
/** How many full-text candidates the rerank looks at, at least. */
const RERANK_POOL = 60;
/** How much of a description the rerank reads: the start says what a tool is for. */
const RANK_DESCRIPTION_CHARS = 600;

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

/** Most values a top-level enum may have to be searchable: a `method` names actions; a long list of fields is noise. */
const MAX_ACTION_VALUES = 12;

/**
 * The values of short top-level string enums: tools that bundle actions behind one argument
 * (GitHub's pull_request_read takes `method: "get_diff" | "get_files" | …`) are found by those actions.
 */
function actionValues(schema: unknown): string[] {
	const properties = (schema as { properties?: unknown } | undefined)?.properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
	return Object.values(properties as Record<string, { enum?: unknown }>).flatMap((property) =>
		Array.isArray(property?.enum) && property.enum.length <= MAX_ACTION_VALUES && property.enum.every((value) => typeof value === "string") ? (property.enum as string[]) : [],
	);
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

/** The query's words, capped: what both the full-text query and the reranking use. */
function searchWords(query: string): string[] {
	return queryWords([...new Set(words(query.slice(0, MAX_QUERY_CHARS)))].slice(0, MAX_QUERY_WORDS));
}

/** Each word as a prefix, its singular too ("issues" finds "issue"), and its synonyms for recall. */
function ftsQuery(query: readonly string[]): string {
	const terms = new Set<string>();
	for (const word of query) {
		terms.add(word);
		terms.add(stem(word));
		for (const synonym of synonyms(word)) terms.add(synonym);
	}
	return [...terms].map((term) => `"${term}"*`).join(" OR ");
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
		// Immediate: it reads, then writes. A deferred one fails at once (no busy wait) when another process wrote in between.
		return this.db.transaction(() => this.replace(server, tools, meta)).immediate();
	}

	removeServer(server: string): void {
		this.db.transaction(() => {
			this.db.run("delete from catalog_tools where server = ?", [server]);
			this.db.run("delete from catalog_servers where server = ?", [server]);
		}).immediate();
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
		const asked = searchWords(query);
		const match = ftsQuery(asked);
		if (!match) return [];
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
		const bind: (string | number)[] = [match];
		let filter = "";
		if (options.server !== undefined) {
			filter = "and t.server = ?";
			bind.push(options.server);
		}
		// BM25 picks the candidates; the rerank orders them (see rank.ts).
		bind.push(Math.max(limit * 4, RERANK_POOL));
		const rows = this.db
			.query<ToolRow & { score: number; f_name: string; f_server: string; f_params: string }, (string | number)[]>(
				`select t.*, -bm25(catalog_fts, ${BM25_WEIGHTS}) as score,
					catalog_fts.name as f_name, catalog_fts.server as f_server, catalog_fts.params as f_params
				from catalog_fts join catalog_tools t on t.rowid = catalog_fts.rowid
				where catalog_fts match ? ${filter}
				order by score desc, t.server, t.id
				limit ?`,
			)
			.all(...bind);
		const top = rows[0]?.score ?? 0;
		return rows
			.map((row) => {
				const fields = {
					name: row.f_name.split(" ").filter(Boolean),
					server: row.f_server.split(" ").filter(Boolean),
					params: row.f_params.split(" ").filter(Boolean),
					description: words((row.description ?? "").slice(0, RANK_DESCRIPTION_CHARS)),
				};
				const { f_name: _n, f_server: _s, f_params: _p, ...tool } = row;
				return { ...toCatalogTool(tool), score: rankScore(asked, fields, row.score, top) };
			})
			.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.id.localeCompare(b.id))
			.slice(0, limit);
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
		const params = [...new Set([...propertyNames(tool.inputSchema), ...actionValues(tool.inputSchema)].flatMap(words))].join(" ");
		this.db.run("insert into catalog_fts (rowid, name, server, params, description) values (?, ?, ?, ?, ?)", [
			row?.rowid as number,
			words(tool.name).join(" "),
			words(server).join(" "),
			params,
			tool.description ?? "",
		]);
	}
}
