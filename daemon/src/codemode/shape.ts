import type { Database } from "bun:sqlite";
import { migrate } from "../state/db.ts";

/**
 * Observed output shapes: for tools without an `outputSchema`, a TypeScript-like description of what
 * they actually returned, learned from real calls. M0 showed why: AWS and DeepWiki return
 * `{content: {result: [...]}}` and `{result: string}`, which no model would guess.
 */

const MAX_DEPTH = 4;
const MAX_KEYS = 24;
const MAX_CHARS = 1_500;

function typeOf(value: unknown, depth: number): string {
	if (value === null) return "null";
	if (Array.isArray(value)) {
		if (value.length === 0) return "unknown[]";
		if (depth >= MAX_DEPTH) return "unknown[]";
		const items = [...new Set(value.slice(0, 5).map((item) => typeOf(item, depth + 1)))];
		const item = items.length === 1 ? (items[0] as string) : `(${items.join(" | ")})`;
		return `${item}[]`;
	}
	if (typeof value === "object") {
		if (depth >= MAX_DEPTH) return "object";
		const entries = Object.entries(value as Record<string, unknown>);
		const shown = entries.slice(0, MAX_KEYS).map(([key, v]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${typeOf(v, depth + 1)}`);
		if (entries.length > MAX_KEYS) shown.push(`/* +${entries.length - MAX_KEYS} more */`);
		return `{ ${shown.join("; ")} }`;
	}
	return typeof value;
}

export function inferShape(value: unknown): string {
	const shape = typeOf(value, 0);
	return shape.length > MAX_CHARS ? `${shape.slice(0, MAX_CHARS - 1)}…` : shape;
}

type Schema = Record<string, unknown>;

const SCHEMA_DEPTH = 6;
const SCHEMA_KEYS = 40;
const MAX_SCHEMA_CHARS = 8_000;

/** A JSON Schema for a value: what scripts get typed as, for tools that declare no output schema. */
export function inferSchema(value: unknown, depth = 0): Schema {
	if (value === null) return { type: "null" };
	if (Array.isArray(value)) {
		if (value.length === 0 || depth >= SCHEMA_DEPTH) return { type: "array" };
		return { type: "array", items: value.slice(0, 10).map((item) => inferSchema(item, depth + 1)).reduce(mergeSchemas) };
	}
	if (typeof value === "object") {
		if (depth >= SCHEMA_DEPTH) return { type: "object" };
		const entries = Object.entries(value as Record<string, unknown>).slice(0, SCHEMA_KEYS);
		return { type: "object", properties: Object.fromEntries(entries.map(([key, item]) => [key, inferSchema(item, depth + 1)])), required: entries.map(([key]) => key) };
	}
	return { type: typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string" };
}

/**
 * Two observations of the same place in a result: fields seen in only one become optional, lists
 * merge their items, and different types become a union.
 */
export function mergeSchemas(a: Schema, b: Schema): Schema {
	if (JSON.stringify(a) === JSON.stringify(b)) return a;
	if (a.type === "object" && b.type === "object") {
		const ap = (a.properties ?? {}) as Record<string, Schema>;
		const bp = (b.properties ?? {}) as Record<string, Schema>;
		const keys = [...new Set([...Object.keys(ap), ...Object.keys(bp)])].slice(0, SCHEMA_KEYS);
		const properties = Object.fromEntries(keys.map((key) => [key, ap[key] && bp[key] ? mergeSchemas(ap[key], bp[key]) : (ap[key] ?? bp[key]) as Schema]));
		const required = ((a.required ?? []) as string[]).filter((key) => ((b.required ?? []) as string[]).includes(key));
		return { type: "object", properties, required };
	}
	if (a.type === "array" && b.type === "array") {
		if (!a.items) return b;
		if (!b.items) return a;
		return { type: "array", items: mergeSchemas(a.items as Schema, b.items as Schema) };
	}
	const options = [...((a.anyOf as Schema[] | undefined) ?? [a]), ...((b.anyOf as Schema[] | undefined) ?? [b])];
	const unique = [...new Map(options.map((option) => [JSON.stringify(option), option])).values()].slice(0, 6);
	return unique.length === 1 ? (unique[0] as Schema) : { anyOf: unique };
}

export class ShapeStore {
	constructor(private readonly db: Database) {
		migrate(db, "shapes", [
			"create table observed_shapes (tool_id text primary key, shape text not null, tool_hash text not null, updated_at integer not null)",
			"alter table observed_shapes add column schema text",
		]);
	}

	/**
	 * Record a result's shape. Its schema merges with earlier ones, so fields that are sometimes
	 * missing become optional. A change to the tool (new hash) starts over.
	 */
	record(toolId: string, toolHash: string, value: unknown): void {
		const previous = this.db.query<{ schema: string | null; tool_hash: string }, [string]>("select schema, tool_hash from observed_shapes where tool_id = ?").get(toolId);
		let schema = inferSchema(value);
		if (previous?.schema && previous.tool_hash === toolHash) {
			try {
				schema = mergeSchemas(JSON.parse(previous.schema) as Schema, schema);
			} catch {}
		}
		const json = JSON.stringify(schema);
		this.db.run(
			`insert into observed_shapes (tool_id, shape, tool_hash, updated_at, schema) values (?, ?, ?, ?, ?)
			 on conflict(tool_id) do update set shape = excluded.shape, tool_hash = excluded.tool_hash, updated_at = excluded.updated_at, schema = excluded.schema`,
			[toolId, inferShape(value), toolHash, Date.now(), json.length <= MAX_SCHEMA_CHARS ? json : null],
		);
	}

	get(toolId: string, toolHash: string): string | undefined {
		const row = this.db.query<{ shape: string; tool_hash: string }, [string]>("select shape, tool_hash from observed_shapes where tool_id = ?").get(toolId);
		return row && row.tool_hash === toolHash ? row.shape : undefined;
	}

	/** The result schema learned from calls, for a tool that declares none. */
	schema(toolId: string, toolHash: string): Schema | undefined {
		const row = this.db.query<{ schema: string | null; tool_hash: string }, [string]>("select schema, tool_hash from observed_shapes where tool_id = ?").get(toolId);
		if (!row?.schema || row.tool_hash !== toolHash) return undefined;
		try {
			return JSON.parse(row.schema) as Schema;
		} catch {
			return undefined;
		}
	}
}
