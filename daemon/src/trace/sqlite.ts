import type { Database, Statement } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@opentelemetry/api";
import { hrTimeToMicroseconds } from "@opentelemetry/core";
import type { Resource } from "@opentelemetry/resources";
import type { LogRecordProcessor, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import { stateDir } from "../paths.ts";
import { migrate, openStateDb } from "../state/db.ts";
import { ATTR_ERROR_TYPE, ATTR_GEN_AI_TOOL_NAME, ATTR_PROCESS_PID, PB } from "./semconv.ts";

/**
 * traces.db: OpenTelemetry spans and log records from every Plugboard process (the daemon, `plug mcp`,
 * CLI commands), kept on this Mac for debugging. The tables follow the OTLP data model (ids, kind,
 * status codes, attributes, events, links, resource, scope) with times in microseconds, so standard
 * tooling maps onto them; a few attributes are copied into indexed columns for fast queries.
 *
 * Spans are written when they start and again when they end. A hang shows up as a span that never
 * ended; a crash as one whose process is gone. WAL mode lets every process write at once.
 */

export function tracesPath(): string {
	return join(stateDir(), "traces.db");
}

const MIGRATIONS = [
	"create table resources (id integer primary key, hash text not null unique, attributes text not null)",
	`create table spans (
		span_id text primary key,
		trace_id text not null,
		parent_span_id text,
		name text not null,
		kind integer not null,
		start_us integer not null,
		end_us integer,
		duration_us integer,
		status_code integer not null default 0,
		status_message text,
		attributes text not null default '{}',
		events text not null default '[]',
		links text not null default '[]',
		scope text not null,
		resource_id integer not null,
		pid integer,
		role text,
		seq integer,
		server text,
		tool text,
		client text,
		execution_id text,
		error_type text
	)`,
	"create index spans_trace on spans (trace_id, start_us)",
	"create index spans_start on spans (start_us desc)",
	"create index spans_root on spans (parent_span_id, start_us desc)",
	"create index spans_server on spans (server, start_us desc)",
	"create index spans_tool on spans (tool, start_us desc)",
	"create index spans_execution on spans (execution_id)",
	"create index spans_open on spans (start_us) where end_us is null",
	`create table logs (
		id integer primary key autoincrement,
		time_us integer not null,
		observed_us integer not null,
		trace_id text,
		span_id text,
		severity_number integer,
		severity_text text,
		event_name text,
		body text,
		attributes text not null default '{}',
		scope text not null,
		resource_id integer not null,
		pid integer,
		role text,
		server text
	)`,
	"create index logs_time on logs (time_us desc)",
	"create index logs_trace on logs (trace_id, time_us)",
	"create index logs_server on logs (server, time_us desc)",
	"create table meta (key text primary key, value text not null)",
];

const FLUSH_EVERY_MS = 100;
const FLUSH_AT = 256;
const PRUNE_EVERY_MS = 60 * 60_000;
const MAX_SPANS = 500_000;
const MAX_LOGS = 500_000;

type Row = Record<string, string | number | null>;

const json = (value: unknown) => JSON.stringify(value ?? {});
/** Whole microseconds: the integer columns stay integers, and comparisons stay exact. */
const us = (time: Parameters<typeof hrTimeToMicroseconds>[0]) => Math.round(hrTimeToMicroseconds(time));
const asText = (value: unknown) => (typeof value === "string" ? value : value === undefined ? null : String(value));

/** The SQLite side: a write queue flushed in batches, and pruning. */
export class TraceDb {
	readonly db: Database;
	private spanQueue: Row[] = [];
	private logQueue: Row[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private resourceIds = new Map<string, number>();
	private statements: { span: Statement; log: Statement; resource: Statement; resourceId: Statement } | undefined;

	constructor(
		file = tracesPath(),
		private readonly retentionDays = 7,
	) {
		const fresh = file !== ":memory:" && !existsSync(file);
		this.db = openStateDb(file);
		if (fresh) chmodSync(file, 0o600);
		migrate(this.db, "traces", MIGRATIONS);
		this.pruneIfDue();
	}

	resourceId(resource: Resource): number {
		const attributes = json(resource.attributes);
		const cached = this.resourceIds.get(attributes);
		if (cached !== undefined) return cached;
		const s = this.prepared();
		s.resource.run(attributes, attributes);
		const id = (s.resourceId.get(attributes) as { id: number }).id;
		this.resourceIds.set(attributes, id);
		return id;
	}

	span(span: ReadableSpan, ended: boolean): void {
		const context = span.spanContext();
		const attrs = span.attributes;
		const resourceAttrs = span.resource.attributes;
		this.spanQueue.push({
			span_id: context.spanId,
			trace_id: context.traceId,
			parent_span_id: span.parentSpanContext?.spanId ?? null,
			name: span.name,
			kind: span.kind,
			start_us: us(span.startTime),
			end_us: ended ? us(span.endTime) : null,
			duration_us: ended ? us(span.duration) : null,
			status_code: span.status.code,
			status_message: span.status.message ?? null,
			attributes: json(attrs),
			events: json(span.events.map((e) => ({ name: e.name, time_us: us(e.time), attributes: e.attributes ?? {} }))),
			links: json(span.links.map((l) => ({ trace_id: l.context.traceId, span_id: l.context.spanId, attributes: l.attributes ?? {} }))),
			scope: span.instrumentationScope.name,
			resource_id: this.resourceId(span.resource),
			pid: Number(resourceAttrs[ATTR_PROCESS_PID] ?? process.pid),
			role: asText(resourceAttrs[PB.role]),
			seq: typeof attrs[PB.seq] === "number" ? (attrs[PB.seq] as number) : null,
			server: asText(attrs[PB.server]),
			tool: asText(attrs[PB.toolId] ?? attrs[ATTR_GEN_AI_TOOL_NAME]),
			client: asText(attrs[PB.client]),
			execution_id: asText(attrs[PB.executionId]),
			error_type: asText(attrs[ATTR_ERROR_TYPE]),
		});
		this.schedule(this.spanQueue.length);
	}

	log(record: ReadableLogRecord): void {
		const resourceAttrs = record.resource.attributes;
		this.logQueue.push({
			time_us: us(record.hrTime),
			observed_us: us(record.hrTimeObserved),
			trace_id: record.spanContext?.traceId ?? null,
			span_id: record.spanContext?.spanId ?? null,
			severity_number: record.severityNumber ?? null,
			severity_text: record.severityText ?? null,
			event_name: record.eventName ?? null,
			body: record.body === undefined ? null : json(record.body),
			attributes: json(record.attributes),
			scope: record.instrumentationScope.name,
			resource_id: this.resourceId(record.resource),
			pid: Number(resourceAttrs[ATTR_PROCESS_PID] ?? process.pid),
			role: asText(resourceAttrs[PB.role]),
			server: asText(record.attributes[PB.server]),
		});
		this.schedule(this.logQueue.length);
	}

	/** Write what is queued, in one transaction. Synchronous, so it works in an exit handler. */
	flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.spanQueue.length === 0 && this.logQueue.length === 0) return;
		const spans = this.spanQueue;
		const logs = this.logQueue;
		this.spanQueue = [];
		this.logQueue = [];
		const s = this.prepared();
		try {
			this.db.transaction(() => {
				for (const row of spans) s.span.run(row);
				for (const row of logs) s.log.run(row);
			}).immediate();
		} catch (error) {
			// Tracing must never break the work it observes.
			process.stderr.write(`plugboard: could not write traces: ${error instanceof Error ? error.message : error}\n`);
		}
	}

	close(): void {
		this.flush();
		this.db.close();
	}

	/** Delete what is older than the retention period, and cap the row counts. */
	prune(): void {
		const cutoff = (Date.now() - this.retentionDays * 86_400_000) * 1000;
		// Includes spans that never ended: after this long their process is long gone.
		this.db.run("delete from spans where start_us < ?", [cutoff]);
		this.db.run("delete from logs where time_us < ?", [cutoff]);
		this.db.run(`delete from spans where rowid in (select rowid from spans order by start_us desc limit -1 offset ${MAX_SPANS})`);
		this.db.run(`delete from logs where id in (select id from logs order by time_us desc limit -1 offset ${MAX_LOGS})`);
		this.db.run("insert into meta (key, value) values ('last_prune', ?) on conflict(key) do update set value = excluded.value", [String(Date.now())]);
	}

	private pruneIfDue(): void {
		const row = this.db.query<{ value: string }, []>("select value from meta where key = 'last_prune'").get();
		if (!row || Date.now() - Number(row.value) > PRUNE_EVERY_MS) this.prune();
	}

	private schedule(queued: number): void {
		if (queued >= FLUSH_AT) this.flush();
		else if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), FLUSH_EVERY_MS);
			this.timer.unref?.();
		}
	}

	private prepared() {
		this.statements ??= {
			// Started spans are inserted, ended ones replace that row with the full span.
			span: this.db.prepare(
				`insert into spans (span_id, trace_id, parent_span_id, name, kind, start_us, end_us, duration_us, status_code, status_message,
					attributes, events, links, scope, resource_id, pid, role, seq, server, tool, client, execution_id, error_type)
				 values ($span_id, $trace_id, $parent_span_id, $name, $kind, $start_us, $end_us, $duration_us, $status_code, $status_message,
					$attributes, $events, $links, $scope, $resource_id, $pid, $role, $seq, $server, $tool, $client, $execution_id, $error_type)
				 on conflict(span_id) do update set end_us = excluded.end_us, duration_us = excluded.duration_us, name = excluded.name,
					status_code = excluded.status_code, status_message = excluded.status_message, attributes = excluded.attributes,
					events = excluded.events, links = excluded.links, server = excluded.server, tool = excluded.tool, client = excluded.client,
					execution_id = excluded.execution_id, error_type = excluded.error_type`,
			),
			log: this.db.prepare(
				`insert into logs (time_us, observed_us, trace_id, span_id, severity_number, severity_text, event_name, body, attributes, scope, resource_id, pid, role, server)
				 values ($time_us, $observed_us, $trace_id, $span_id, $severity_number, $severity_text, $event_name, $body, $attributes, $scope, $resource_id, $pid, $role, $server)`,
			),
			resource: this.db.prepare("insert into resources (hash, attributes) values (?, ?) on conflict(hash) do nothing"),
			resourceId: this.db.prepare("select id from resources where hash = ?"),
		};
		return this.statements;
	}
}

/** A SpanProcessor that records every span in traces.db, when it starts and when it ends. */
export class SqliteSpanProcessor implements SpanProcessor {
	private seq = 0;

	constructor(private readonly store: TraceDb) {}

	onStart(span: Span, _parentContext: Context): void {
		span.setAttribute(PB.seq, ++this.seq);
		this.store.span(span as unknown as ReadableSpan, false);
	}

	onEnd(span: ReadableSpan): void {
		this.store.span(span, true);
	}

	async forceFlush(): Promise<void> {
		this.store.flush();
	}

	async shutdown(): Promise<void> {
		this.store.flush();
	}
}

/** A LogRecordProcessor that records every log record (events) in traces.db. */
export class SqliteLogRecordProcessor implements LogRecordProcessor {
	constructor(private readonly store: TraceDb) {}

	onEmit(record: ReadableLogRecord): void {
		this.store.log(record);
	}

	async forceFlush(): Promise<void> {
		this.store.flush();
	}

	async shutdown(): Promise<void> {
		this.store.flush();
	}
}
