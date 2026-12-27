import type { CatalogTool } from "../catalog/types.ts";
import { sqlInputOf } from "../policy/review.ts";
import { openEnvelope } from "./envelope.ts";

/**
 * A query that names a column or table that isn't there: the database says which name is wrong, and this finds
 * the names that are right, with one more read through the same tool. They go in front of the error, closest
 * first, because agents cut errors short.
 *
 * Columns that point to another table say so (`owner_id → member.id`). Without that, agents given only the
 * columns joined on a name that looked right and answered wrongly, where looking the schema up themselves would
 * have shown them the table in between (evals/RESULTS.md).
 *
 * Only for dialects with a catalog to ask: Postgres (pg_catalog, which every role can read) and ClickHouse
 * (system.columns).
 */

type Dialect = "postgres" | "clickhouse";

export interface MissingName {
	dialect: Dialect;
	kind: "column" | "table";
	/** The missing name, without its table or alias. */
	name: string;
	/** What it was written on: a table or an alias. */
	on?: string;
	/** The table the error itself names, as errors about writes do. */
	table?: string;
}

const MAX_TABLES = 3;
const MAX_COLUMNS = 60;
const MAX_CLOSE_TABLES = 6;
/** With no table alike, all of them are named, when there are no more than this. */
const FEW_TABLES = 30;
const POINTS_TO = " → ";

/** What a database error says is missing, or undefined when it says something else. */
export function missingName(error: string): MissingName | undefined {
	// The error may be JSON text, with its quotes escaped.
	const text = error.replaceAll('\\"', '"');
	const split = (full: string) => {
		const parts = full.replaceAll('"', "").split(".");
		return { name: parts.at(-1) as string, ...(parts.length > 1 ? { on: parts.at(-2) as string } : {}) };
	};
	const written = /column "([^"\n]+)" of relation "([^"\n]+)" does not exist/.exec(text);
	if (written) return { dialect: "postgres", kind: "column", name: written[1] as string, table: split(written[2] as string).name };
	const column = /column ((?:"[^"\n]+"|[\w$]+)(?:\.(?:"[^"\n]+"|[\w$]+))*) does not exist/.exec(text);
	if (column) return { dialect: "postgres", kind: "column", ...split(column[1] as string) };
	// Not `constraint "c" of relation "t" does not exist`: that table is there.
	const relation = /(?<!\b(?:of|for|on) )relation "([^"\n]+)" does not exist/.exec(text);
	if (relation) return { dialect: "postgres", kind: "table", name: split(relation[1] as string).name };
	const identifier = /Unknown (?:expression or function |expression |)identifier [`'"]([\w$.]+)[`'"]/.exec(text) ?? /Missing columns: '([\w$.]+)'/.exec(text);
	if (identifier) return { dialect: "clickhouse", kind: "column", ...split(identifier[1] as string) };
	const table = /Unknown table expression identifier [`'"]([\w$.]+)[`'"]/.exec(text) ?? /Table ([\w$.]+) (?:does not|doesn't) exist/.exec(text);
	if (table) return { dialect: "clickhouse", kind: "table", name: split(table[1] as string).name };
	return undefined;
}

/** The tables a query reads, by alias and by name; names it defines itself (WITH x AS) are left out. */
export function tablesOf(sql: string): Map<string, string> {
	const text = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
	const own = new Set([...text.matchAll(/([\w$]+)\s+as\s+(?:not\s+materialized\s+|materialized\s+)?\(\s*(?:select|with|values)\b/gi)].map((m) => (m[1] as string).toLowerCase()));
	const tables = new Map<string, string>();
	const NAME = '(?:"[^"]+"|[\\w$]+)';
	const from = new RegExp(`\\b(?:from|join)\\s+(${NAME}(?:\\.${NAME})?)(?:\\s+(?:as\\s+)?(${NAME}))?`, "gi");
	const listed = new RegExp(`^\\s*,\\s*(${NAME}(?:\\.${NAME})?)(?:\\s+(?:as\\s+)?(${NAME}))?`, "i");
	const add = (full: string, alias?: string) => {
		const name = full.split(".").at(-1)?.replaceAll('"', "") as string;
		// A function in FROM, a table of the query's own, or anything that isn't a plain name.
		if (own.has(name.toLowerCase()) || !/^[\w$]+$/.test(name)) return;
		tables.set(name, name);
		const short = alias?.replaceAll('"', "");
		if (short && !/^(?:on|using|where|group|order|limit|left|right|inner|outer|full|cross|join|natural|union|except|intersect|having|window|offset|fetch|for|final|sample|prewhere|array|lateral|tablesample|settings|format)$/i.test(short)) tables.set(short, name);
	};
	for (const match of text.matchAll(from)) {
		let end = match.index + match[0].length;
		if (/^\s*\(/.test(text.slice(end)) && !match[2]) continue;
		add(match[1] as string, match[2]);
		// from a, b x
		for (let next = listed.exec(text.slice(end)); next; next = listed.exec(text.slice(end))) {
			add(next[1] as string, next[2]);
			end += next[0].length;
		}
	}
	return tables;
}

function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0] as number;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const kept = row[j] as number;
			row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
			previous = kept;
		}
	}
	return row[b.length] as number;
}

/** How alike two names are, 0 to 1: the words they share count, then their spelling. */
export function alike(a: string, b: string): number {
	const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_\W]+/).filter(Boolean).map((word) => word.replace(/(?<=\w{3})s$/, ""));
	const [x, y] = [words(a), words(b)];
	const shared = x.filter((word) => y.some((other) => other === word || (word.length >= 3 && other.length >= 3 && (other.startsWith(word) || word.startsWith(other))))).length;
	const spelled = 1 - distance(a.toLowerCase(), b.toLowerCase()) / Math.max(a.length, b.length, 1);
	return Math.max(shared / Math.max(x.length, y.length, 1), spelled);
}

/** The catalog query for these tables, or for every table when none are given. Only plain names get in. */
export function lookupSql(dialect: Dialect, tables: readonly string[]): string {
	const list = tables.filter((name) => /^[\w$]+$/.test(name)).map((name) => `'${name}'`).join(", ");
	if (dialect === "clickhouse") return `select table as table_name, groupArray(name) as columns from system.columns where database not in ('system', 'INFORMATION_SCHEMA', 'information_schema')${list ? ` and table in (${list})` : ""} group by database, table order by table limit 1000`;
	// One row per table, so that no limit cuts off the tables late in the alphabet. Tables outside public carry their schema.
	return `select case when n.nspname = 'public' then t.relname else n.nspname || '.' || t.relname end as table_name,
string_agg(a.attname || case when rt.relname is null then '' else '${POINTS_TO}' || rt.relname || '.' || ra.attname end, ', ' order by a.attnum) as columns
from pg_catalog.pg_attribute a join pg_catalog.pg_class t on t.oid = a.attrelid join pg_catalog.pg_namespace n on n.oid = t.relnamespace
left join pg_catalog.pg_constraint k on k.conrelid = t.oid and k.contype = 'f' and k.conkey[1] = a.attnum and k.conkey[2] is null
left join pg_catalog.pg_class rt on rt.oid = k.confrelid left join pg_catalog.pg_attribute ra on ra.attrelid = k.confrelid and ra.attnum = k.confkey[1]
where a.attnum > 0 and not a.attisdropped and t.relkind in ('r', 'v', 'm', 'p', 'f') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')${list ? ` and t.relname in (${list})` : ""}
group by n.nspname, t.relname order by n.nspname <> 'public', t.relname limit 1000`;
}

/** The rows of the catalog query, whatever the tool wraps them in: table to columns, each with what it points to. */
export function columnsByTable(value: unknown): Map<string, string[]> {
	const opened = openEnvelope(value)?.data ?? value;
	const rows = findRows(opened, 0);
	const tables = new Map<string, string[]>();
	for (const row of rows) {
		const [table, columns] = Array.isArray(row) ? row : [(row as Record<string, unknown>).table_name, (row as Record<string, unknown>).columns];
		// Postgres sends the columns as text, ClickHouse as a list.
		const names = Array.isArray(columns) ? columns.filter((name): name is string => typeof name === "string") : typeof columns === "string" ? columns.split(", ").filter(Boolean) : undefined;
		if (typeof table !== "string" || !names) continue;
		tables.set(table, [...new Set([...(tables.get(table) ?? []), ...names])]);
	}
	return tables;
}

function findRows(value: unknown, depth: number): unknown[] {
	if (typeof value === "string" && /^\s*[[{]/.test(value)) {
		try {
			return findRows(JSON.parse(value), depth + 1);
		} catch {
			return [];
		}
	}
	if (value === null || typeof value !== "object" || depth > 4) return [];
	if (Array.isArray(value)) return value.some((row) => row !== null && typeof row === "object" && ("table_name" in row || (Array.isArray(row) && row.length === 2 && typeof row[0] === "string" && (typeof row[1] === "string" || Array.isArray(row[1]))))) ? value : [];
	for (const inner of Object.values(value)) {
		const rows = findRows(inner, depth + 1);
		if (rows.length) return rows;
	}
	return [];
}

/** What to say in front of the error, or undefined when the catalog has nothing that helps. */
export function describeNames(missing: MissingName, sql: string, tables: Map<string, string[]>): string | undefined {
	const bare = (name: string) => name.split(POINTS_TO)[0] as string;
	const closest = (names: readonly string[]) => [...names].sort((a, b) => alike(missing.name, bare(b)) - alike(missing.name, bare(a)));
	// A table of another schema is written schema.table; queries may name it either way.
	const last = (table: string) => table.split(".").at(-1) as string;
	const columnsOf = (table: string, columns: readonly string[]) => {
		const shown = closest(columns).slice(0, MAX_COLUMNS);
		return `${table} has: ${shown.join(", ")}${columns.length > shown.length ? `, and ${columns.length - shown.length} more` : ""}`;
	};
	if (missing.kind === "table") {
		const close = [...tables.keys()].filter((name) => alike(missing.name, last(name)) >= 0.5).sort((a, b) => alike(missing.name, last(b)) - alike(missing.name, last(a))).slice(0, MAX_CLOSE_TABLES);
		const best = close[0];
		if (!best) return tables.size && tables.size <= FEW_TABLES ? `There is no table ${missing.name}. The tables: ${[...tables.keys()].join(", ")}.` : undefined;
		return `There is no table ${missing.name}. ${close.length > 1 ? `Closest: ${close.join(", ")}. ` : ""}${columnsOf(best, tables.get(best) as string[])}.`;
	}
	const read = tablesOf(sql);
	const only = missing.on ? read.get(missing.on) : undefined;
	const wanted = missing.table ? [missing.table] : only ? [only] : [...new Set(read.values())];
	const named = wanted.flatMap((table) => [...tables.keys()].filter((name) => last(name) === table)).slice(0, MAX_TABLES);
	if (named.length === 0) return undefined;
	return `There is no column ${missing.name}. ${named.map((table) => columnsOf(table, tables.get(table) as string[])).join(". ")}.`;
}

/**
 * Whether a tool only runs the SQL it gets. Others keep it: a lookup sent to create_view or run_migration would
 * leave a view or a migration behind. An unfamiliar name counts as one of those.
 */
export function runsQueries(tool: Pick<CatalogTool, "name" | "annotations">): boolean {
	if (tool.annotations?.readOnlyHint === true) return true;
	return /^(?:execute|exec|run|query|select|read|sql|raw|db|database|postgres|pg|clickhouse)/i.test(tool.name) && !/migrat|schedul|sav|creat|add|appl|insert|updat|delet|deploy|job|view|export/i.test(tool.name);
}

/**
 * The names that are right, for a call whose SQL named a wrong one. `read` runs the catalog query as another
 * call of the same tool, so the user's rules, hooks, limits, and masks apply to it too; when it is refused or
 * fails, the error stays as it was.
 */
export async function rightNames(tool: CatalogTool, args: unknown, error: string, read: (args: Record<string, unknown>) => Promise<unknown>): Promise<string | undefined> {
	const input = runsQueries(tool) ? sqlInputOf(tool) : undefined;
	const sql = input && args !== null && typeof args === "object" ? (args as Record<string, unknown>)[input] : undefined;
	const missing = typeof sql === "string" ? missingName(error) : undefined;
	if (!input || !missing || typeof sql !== "string") return undefined;
	const tables = missing.kind === "table" ? [] : missing.table ? [missing.table] : [...new Set(tablesOf(sql).values())].slice(0, 12);
	if (missing.kind === "column" && tables.length === 0) return undefined;
	try {
		return describeNames(missing, sql, columnsByTable(await read({ ...(args as Record<string, unknown>), [input]: lookupSql(missing.dialect, tables) })));
	} catch {
		return undefined;
	}
}
