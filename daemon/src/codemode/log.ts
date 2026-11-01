import type { Database } from "bun:sqlite";
import { migrate } from "../state/db.ts";

/** One tool call inside a run. */
export interface CallRecord {
	id: string;
	ok: boolean;
	ms: number;
	/** What went wrong, cut to 300 characters. */
	error?: string;
	/** Size of the tool's result in bytes (JSON). */
	bytes?: number;
	/** A fingerprint of the arguments: the same call repeated has the same one. */
	args?: string;
}

/** One code-mode run or direct call, for `plug log`, insights, and the app's Activity view. */
export interface ExecutionRecord {
	id: string;
	kind: "execute" | "call";
	/** Which agent ran it, from the MCP client info (or "cli"). */
	client: string;
	code: string;
	ok: boolean;
	error?: string;
	calls: CallRecord[];
	startedAt: number;
	durationMs: number;
	/** The first 2 KB of what the model saw. */
	outputPreview: string;
	/** How much the model saw, in characters. */
	outputChars?: number;
	/** The output was too large and the model got an overview instead (the full value is under a result_ref). */
	cut?: boolean;
	/** OpenTelemetry trace id: `plug trace show <id>`. */
	traceId?: string;
}

const KEEP_DAYS = 14;

type Row = {
	id: string;
	kind: "execute" | "call";
	client: string;
	code: string;
	ok: number;
	error: string | null;
	calls: string;
	started_at: number;
	duration_ms: number;
	output_preview: string;
	trace_id: string | null;
	output_chars: number | null;
	cut: number | null;
};

function toRecord(row: Row): ExecutionRecord {
	return {
		id: row.id,
		kind: row.kind,
		client: row.client,
		code: row.code,
		ok: row.ok === 1,
		...(row.error ? { error: row.error } : {}),
		calls: JSON.parse(row.calls),
		startedAt: row.started_at,
		durationMs: row.duration_ms,
		outputPreview: row.output_preview,
		...(row.output_chars !== null ? { outputChars: row.output_chars } : {}),
		...(row.cut ? { cut: true } : {}),
		...(row.trace_id ? { traceId: row.trace_id } : {}),
	};
}

export class ExecutionLog {
	constructor(private readonly db: Database) {
		migrate(db, "executions", [
			`create table executions (
				id text primary key, kind text not null, client text not null, code text not null,
				ok integer not null, error text, calls text not null, started_at integer not null,
				duration_ms integer not null, output_preview text not null
			)`,
			"create index executions_started on executions (started_at desc)",
			"alter table executions add column trace_id text",
			"alter table executions add column output_chars integer",
			"alter table executions add column cut integer",
		]);
	}

	add(record: ExecutionRecord): void {
		this.db.run(
			"insert into executions (id, kind, client, code, ok, error, calls, started_at, duration_ms, output_preview, trace_id, output_chars, cut) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				record.id,
				record.kind,
				record.client,
				record.code,
				record.ok ? 1 : 0,
				record.error ?? null,
				JSON.stringify(record.calls),
				record.startedAt,
				record.durationMs,
				record.outputPreview.slice(0, 2048),
				record.traceId ?? null,
				record.outputChars ?? null,
				record.cut ? 1 : 0,
			],
		);
		this.db.run("delete from executions where started_at < ?", [Date.now() - KEEP_DAYS * 86_400_000]);
	}

	recent(limit = 20): ExecutionRecord[] {
		return this.db.query<Row, [number]>("select * from executions order by started_at desc limit ?").all(limit).map(toRecord);
	}

	/** Runs since a time, oldest first (insights read these). Past `limit`, the newest are kept. */
	since(epochMs: number, limit = 20_000): ExecutionRecord[] {
		return this.db.query<Row, [number, number]>("select * from executions where started_at >= ? order by started_at desc limit ?").all(epochMs, limit).map(toRecord).reverse();
	}

	get(id: string): ExecutionRecord | undefined {
		const row = this.db.query<Row, [string]>("select * from executions where id = ?").get(id);
		return row ? toRecord(row) : undefined;
	}
}
