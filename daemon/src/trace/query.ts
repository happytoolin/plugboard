import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { tracesPath } from "./sqlite.ts";

/** Reading traces.db: shared by `plug trace` and the daemon's /api/traces for the app. */

export interface SpanRow {
	span_id: string;
	trace_id: string;
	parent_span_id: string | null;
	name: string;
	kind: number;
	start_us: number;
	end_us: number | null;
	duration_us: number | null;
	status_code: number;
	status_message: string | null;
	attributes: string;
	events: string;
	pid: number | null;
	role: string | null;
	seq: number | null;
	server: string | null;
	tool: string | null;
	client: string | null;
	execution_id: string | null;
	error_type: string | null;
}

export interface LogRow {
	id: number;
	time_us: number;
	trace_id: string | null;
	span_id: string | null;
	severity_number: number | null;
	severity_text: string | null;
	event_name: string | null;
	body: string | null;
	attributes: string;
	pid: number | null;
	role: string | null;
	server: string | null;
}

/** traces.db opened read-only, or undefined before anything was traced. */
export function openTraces(file = tracesPath()): Database | undefined {
	if (!existsSync(file)) return undefined;
	const db = new Database(file, { readonly: true });
	db.run("pragma busy_timeout = 5000");
	return db;
}

/**
 * The trace an id belongs to: a trace id, span id, or execution id, or a unique prefix of a trace or
 * span id. Throws with a reason when there is none or the prefix is ambiguous.
 */
export function resolveTrace(db: Database, id: string): string {
	const hit = db
		.query<{ trace_id: string }, [string, string, string]>("select trace_id from spans where execution_id = ? or span_id = ? or trace_id = ? limit 1")
		.get(id, id, id);
	if (hit) return hit.trace_id;
	if (!/^[0-9a-f]{4,32}$/.test(id)) throw new TraceNotFoundError(`No trace, span, or execution with id ${id}`);
	const matches = db
		.query<{ trace_id: string }, [string, string]>("select distinct trace_id from spans where trace_id like ? or span_id like ? limit 5")
		.all(`${id}%`, `${id}%`);
	if (matches.length === 0) throw new TraceNotFoundError(`No trace or span starts with ${id}`);
	if (matches.length > 1) throw new TraceNotFoundError(`${id} matches several traces (${matches.map((m) => m.trace_id.slice(0, 12)).join(", ")}…). Use more characters.`);
	return (matches[0] as { trace_id: string }).trace_id;
}

export class TraceNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TraceNotFoundError";
	}
}

export function loadTrace(db: Database, traceId: string): { spans: SpanRow[]; logs: LogRow[] } {
	return {
		spans: db.query<SpanRow, [string]>("select * from spans where trace_id = ? order by start_us, seq").all(traceId),
		logs: db.query<LogRow, [string]>("select * from logs where trace_id = ? order by time_us, id").all(traceId),
	};
}

const parse = (text: string | null): unknown => {
	if (text === null) return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
};

/** A trace as JSON, with attributes and events parsed: `plug trace show --json` and /api/traces. */
export function traceJson(traceId: string, spans: SpanRow[], logs: LogRow[]) {
	return {
		traceId,
		spans: spans.map((s) => ({ ...s, attributes: parse(s.attributes), events: parse(s.events) })),
		events: logs.map((l) => ({ ...l, attributes: parse(l.attributes), body: parse(l.body) })),
	};
}
