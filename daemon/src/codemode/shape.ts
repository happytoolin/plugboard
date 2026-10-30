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

export class ShapeStore {
	constructor(private readonly db: Database) {
		migrate(db, "shapes", [
			"create table observed_shapes (tool_id text primary key, shape text not null, tool_hash text not null, updated_at integer not null)",
		]);
	}

	/** Record a result's shape. A schema change (new tool hash) replaces the old observation. */
	record(toolId: string, toolHash: string, value: unknown): void {
		this.db.run(
			`insert into observed_shapes (tool_id, shape, tool_hash, updated_at) values (?, ?, ?, ?)
			 on conflict(tool_id) do update set shape = excluded.shape, tool_hash = excluded.tool_hash, updated_at = excluded.updated_at`,
			[toolId, inferShape(value), toolHash, Date.now()],
		);
	}

	get(toolId: string, toolHash: string): string | undefined {
		const row = this.db.query<{ shape: string; tool_hash: string }, [string]>("select shape, tool_hash from observed_shapes where tool_id = ?").get(toolId);
		return row && row.tool_hash === toolHash ? row.shape : undefined;
	}
}
