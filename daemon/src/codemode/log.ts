import type { Database } from "bun:sqlite";
import { migrate } from "../state/db.ts";

/** One code-mode run or direct call, for `plug log` and the app's Activity view. */
export interface ExecutionRecord {
	id: string;
	kind: "execute" | "call";
	/** Which agent ran it, from the MCP client info (or "cli"). */
	client: string;
	code: string;
	ok: boolean;
	error?: string;
	calls: { id: string; ok: boolean; ms: number }[];
	startedAt: number;
	durationMs: number;
	/** The first 2 KB of what the model saw. */
	outputPreview: string;
	/** OpenTelemetry trace id: `plug trace show <id>`. */
	traceId?: string;
}

const KEEP_DAYS = 14;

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
		]);
	}

	add(record: ExecutionRecord): void {
		this.db.run(
			"insert into executions (id, kind, client, code, ok, error, calls, started_at, duration_ms, output_preview, trace_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[record.id, record.kind, record.client, record.code, record.ok ? 1 : 0, record.error ?? null, JSON.stringify(record.calls), record.startedAt, record.durationMs, record.outputPreview.slice(0, 2048), record.traceId ?? null],
		);
		this.db.run("delete from executions where started_at < ?", [Date.now() - KEEP_DAYS * 86_400_000]);
	}

	recent(limit = 20): ExecutionRecord[] {
		type Row = { id: string; kind: "execute" | "call"; client: string; code: string; ok: number; error: string | null; calls: string; started_at: number; duration_ms: number; output_preview: string; trace_id: string | null };
		return this.db
			.query<Row, [number]>("select * from executions order by started_at desc limit ?")
			.all(limit)
			.map((row) => ({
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
				...(row.trace_id ? { traceId: row.trace_id } : {}),
			}));
	}
}
