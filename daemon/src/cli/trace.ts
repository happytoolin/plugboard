import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { parseDuration } from "../config/validate.ts";
import { tracesPath } from "../trace/sqlite.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { emit, table } from "./output.ts";

/**
 * `plug trace`: read traces.db, the OpenTelemetry spans and events every Plugboard process records.
 * Everything here is read-only except `clear`. For anything not covered, `plug trace sql` or
 * `sqlite3 "$(plug trace path)"`.
 */

const USAGE = `Usage:
  plug trace [ls]                 recent traces (--server, --tool, --client, --errors, --slow 2s, --since 1h, -n 20)
  plug trace show <id>            one trace as a tree: a trace id, span id, or execution id (x_…); a prefix works
  plug trace events [-f]          events such as health changes, approvals, reloads (--server, --level warn, --since, -n)
  plug trace stats                calls, errors, and latency per tool (--since 24h, --server)
  plug trace inflight             spans that have not ended, and whether their process is still alive
  plug trace timeline             starts, ends, and events from every process in time order (--since 5m, --server, --trace ID)
  plug trace sql "<query>"        run a read-only SQL query (tables: spans, logs, resources)
  plug trace path                 print the traces.db path
  plug trace clear                delete all traces`;

interface SpanRow {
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

interface LogRow {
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

export async function traceCommand(ctx: Context, argv: string[]): Promise<number> {
	// `plug trace --errors` is `plug trace ls --errors`.
	const [sub = "ls", ...rest] = argv[0]?.startsWith("-") && argv[0] !== "-h" && argv[0] !== "--help" ? ["ls", ...argv] : argv;
	if (sub === "help" || sub === "--help" || sub === "-h") {
		console.log(USAGE);
		return 0;
	}
	if (sub === "path") {
		emit(ctx, tracesPath(), { path: tracesPath() });
		return 0;
	}
	const file = tracesPath();
	if (!existsSync(file)) {
		emit(ctx, `No traces yet. They are written to ${file} once a Plugboard command or the daemon runs (config: trace.enabled).`, []);
		return 0;
	}
	const handlers: Record<string, (ctx: Context, db: Database, argv: string[]) => Promise<number> | number> = {
		ls: lsTraces,
		show: showTrace,
		events: listEvents,
		stats: toolStats,
		inflight: inflight,
		timeline: timeline,
		sql: runSql,
		clear: clearTraces,
	};
	const handler = handlers[sub];
	if (!handler) throw new UsageError(`Unknown subcommand: plug trace ${sub}\n\n${USAGE}`);
	const db = new Database(file, sub === "clear" ? {} : { readonly: true });
	db.run("pragma busy_timeout = 5000");
	try {
		return await handler(ctx, db, rest);
	} finally {
		db.close();
	}
}

// --- ls -------------------------------------------------------------------------------------------

function lsTraces(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv, { values: ["server", "tool", "client", "slow", "since", "limit"], aliases: { n: "limit" } });
	const where: string[] = ["start_us >= $since"];
	const params: Record<string, string | number> = { $since: sinceUs(flag(args, "since"), "7d") };
	for (const column of ["server", "tool", "client"] as const) {
		const value = flag(args, column);
		if (value === undefined) continue;
		where.push(`trace_id in (select trace_id from spans where ${column} = $${column})`);
		params[`$${column}`] = value;
	}
	const having: string[] = [];
	if (args.booleans.has("errors")) having.push("errors > 0");
	const slow = flag(args, "slow");
	if (slow !== undefined) {
		having.push("(last_us - first_us) >= $slow");
		params.$slow = durationMs(slow, "--slow") * 1000;
	}
	params.$limit = limit(args, 20);
	const rows = db
		.query<
			{ trace_id: string; first_us: number; last_us: number; spans: number; errors: number; open: number; servers: string | null; clients: string | null; roles: string | null },
			Record<string, string | number>
		>(
			`select trace_id, min(start_us) first_us, max(coalesce(end_us, start_us)) last_us, count(*) spans,
				sum(status_code = ${SpanStatusCode.ERROR}) errors, sum(end_us is null) open,
				group_concat(distinct server) servers, group_concat(distinct client) clients, group_concat(distinct role) roles
			 from spans where ${where.join(" and ")} group by trace_id
			 ${having.length ? `having ${having.join(" and ")}` : ""}
			 order by first_us desc limit $limit`,
		)
		.all(params);
	const rootName = db.query<{ name: string }, [string]>("select name from spans where trace_id = ? order by start_us, seq limit 1");
	const traces = rows.map((row) => ({
		traceId: row.trace_id,
		root: rootName.get(row.trace_id)?.name ?? "",
		startedAt: Math.round(row.first_us / 1000),
		durationMs: Math.round((row.last_us - row.first_us) / 1000),
		spans: row.spans,
		errors: row.errors,
		open: row.open,
		servers: split(row.servers),
		clients: split(row.clients),
		processes: split(row.roles),
	}));
	emit(
		ctx,
		() =>
			traces.length
				? table(
						traces.map((t) => [
							clock(t.startedAt),
							t.traceId.slice(0, 8),
							t.root,
							t.open ? `${fmtUs(t.durationMs * 1000)}+ (open)` : fmtUs(t.durationMs * 1000),
							String(t.spans),
							t.errors ? `${t.errors} ✗` : "",
							t.servers.join(","),
							t.clients.join(","),
						]),
						["WHEN", "TRACE", "ROOT", "TIME", "SPANS", "ERRORS", "SERVERS", "CLIENT"],
					) + "\n\nplug trace show <TRACE> for the tree."
				: "No traces match.",
		traces,
	);
	return 0;
}

// --- show -----------------------------------------------------------------------------------------

function showTrace(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv);
	const id = args.positionals[0];
	if (!id) throw new UsageError("Usage: plug trace show <trace id | span id | execution id> [--attrs]");
	const traceId = resolveTrace(db, id);
	const spans = db.query<SpanRow, [string]>("select * from spans where trace_id = ? order by start_us, seq").all(traceId);
	const logs = db.query<LogRow, [string]>("select * from logs where trace_id = ? order by time_us, id").all(traceId);
	const withAttrs = args.booleans.has("attrs");
	if (ctx.json) {
		emit(ctx, "", {
			traceId,
			spans: spans.map((s) => ({ ...s, attributes: parse(s.attributes), events: parse(s.events) })),
			events: logs.map((l) => ({ ...l, attributes: parse(l.attributes), body: l.body === null ? null : parse(l.body) })),
		});
		return 0;
	}
	console.log(renderTree(traceId, spans, logs, withAttrs));
	return 0;
}

function resolveTrace(db: Database, id: string): string {
	const hit = db
		.query<{ trace_id: string }, [string, string, string]>("select trace_id from spans where execution_id = ? or span_id = ? or trace_id = ? limit 1")
		.get(id, id, id);
	if (hit) return hit.trace_id;
	if (!/^[0-9a-f]{4,32}$/.test(id)) throw new UsageError(`No trace, span, or execution with id ${id}`);
	const matches = db
		.query<{ trace_id: string }, [string, string]>(
			"select distinct trace_id from spans where trace_id like ? or span_id like ? limit 5",
		)
		.all(`${id}%`, `${id}%`);
	if (matches.length === 0) throw new UsageError(`No trace or span starts with ${id}`);
	if (matches.length > 1) throw new UsageError(`${id} matches several traces (${matches.map((m) => m.trace_id.slice(0, 12)).join(", ")}…). Use more characters.`);
	return (matches[0] as { trace_id: string }).trace_id;
}

const BAR = 24;

export function renderTree(traceId: string, spans: SpanRow[], logs: LogRow[], withAttrs = false): string {
	if (spans.length === 0) return `Trace ${traceId} has no spans.`;
	const ids = new Set(spans.map((s) => s.span_id));
	const children = new Map<string | null, SpanRow[]>();
	for (const span of spans) {
		// A parent from outside traces.db (the agent's own span) makes this a root here.
		const parent = span.parent_span_id && ids.has(span.parent_span_id) ? span.parent_span_id : null;
		children.set(parent, [...(children.get(parent) ?? []), span]);
	}
	const logsBySpan = new Map<string | null, LogRow[]>();
	for (const log of logs) {
		const key = log.span_id && ids.has(log.span_id) ? log.span_id : null;
		logsBySpan.set(key, [...(logsBySpan.get(key) ?? []), log]);
	}
	const start = Math.min(...spans.map((s) => s.start_us), ...logs.map((l) => l.time_us));
	const nowUs = Date.now() * 1000;
	const end = Math.max(...spans.map((s) => s.end_us ?? nowUs), ...logs.map((l) => l.time_us));
	const total = Math.max(1, end - start);
	const alive = new Map<number, boolean>();
	const isAlive = (pid: number | null) => {
		if (pid === null) return true;
		if (!alive.has(pid)) alive.set(pid, pidAlive(pid));
		return alive.get(pid) as boolean;
	};

	const errors = spans.filter((s) => s.status_code === SpanStatusCode.ERROR).length;
	const open = spans.filter((s) => s.end_us === null).length;
	const processes = [...new Set(spans.map((s) => `${s.role ?? "?"}:${s.pid ?? "?"}`))];
	const lines = [
		`trace ${traceId}  ${fmtUs(end - start)}  ${spans.length} span${spans.length === 1 ? "" : "s"}${errors ? `  ${errors} error${errors === 1 ? "" : "s"}` : ""}${open ? `  ${open} open` : ""}`,
		`started ${new Date(start / 1000).toLocaleString()}  processes ${processes.join(", ")}`,
		"",
	];

	const eventLine = (prefix: string, time: number, name: string, attrs: Record<string, unknown>, level?: string | null) =>
		`${pad(fmtUs(time - start), 8)}  ${" ".repeat(8)}  ${" ".repeat(BAR)}  ${prefix}• ${name}${level && level !== "INFO" ? ` [${level.toLowerCase()}]` : ""}${describeAttrs(attrs)}`;

	const walk = (span: SpanRow, depth: number) => {
		const prefix = "  ".repeat(depth);
		const from = Math.floor(((span.start_us - start) / total) * BAR);
		const width = Math.max(1, Math.round((((span.end_us ?? nowUs) - span.start_us) / total) * BAR));
		const bar = `${" ".repeat(from)}${(span.end_us === null ? "░" : "█").repeat(Math.min(width, BAR - from))}`.padEnd(BAR);
		const status =
			span.end_us === null
				? isAlive(span.pid)
					? "  (still running)"
					: "  (never ended: its process is gone)"
				: span.status_code === SpanStatusCode.ERROR
					? `  ✗ ${span.error_type ?? "error"}${span.status_message ? `: ${oneLine(span.status_message, 100)}` : ""}`
					: "";
		const where = [span.role && span.pid ? `${span.role}:${span.pid}` : "", span.server ? `server=${span.server}` : "", span.client ? `client=${span.client}` : ""]
			.filter(Boolean)
			.join(" ");
		const duration = span.end_us === null ? `${fmtUs(nowUs - span.start_us)}+` : fmtUs(span.duration_us ?? 0);
		lines.push(`${pad(fmtUs(span.start_us - start), 8)}  ${pad(duration, 8)}  ${bar}  ${prefix}${span.name}${kindMark(span.kind)}  ${where}${status}`);
		const attrs = parse(span.attributes) as Record<string, unknown>;
		if (withAttrs) {
			for (const [key, value] of Object.entries(attrs)) lines.push(`${" ".repeat(8 + 2 + 8 + 2 + BAR + 2)}${prefix}  ${key} = ${oneLine(String(typeof value === "string" ? value : JSON.stringify(value)), 160)}`);
		}
		const items: { time: number; line: string; span?: SpanRow }[] = [];
		for (const event of parse(span.events) as { name: string; time_us: number; attributes: Record<string, unknown> }[]) {
			items.push({ time: event.time_us, line: eventLine(`${prefix}  `, event.time_us, event.name, event.attributes) });
		}
		for (const log of logsBySpan.get(span.span_id) ?? []) {
			items.push({ time: log.time_us, line: eventLine(`${prefix}  `, log.time_us, log.event_name ?? "log", parse(log.attributes) as Record<string, unknown>, log.severity_text) });
		}
		for (const child of children.get(span.span_id) ?? []) items.push({ time: child.start_us, line: "", span: child });
		items.sort((a, b) => a.time - b.time);
		for (const item of items) {
			if (item.span) walk(item.span, depth + 1);
			else lines.push(item.line);
		}
	};
	for (const root of children.get(null) ?? []) walk(root, 0);
	for (const log of logsBySpan.get(null) ?? []) {
		lines.push(eventLine("", log.time_us, log.event_name ?? "log", parse(log.attributes) as Record<string, unknown>, log.severity_text));
	}
	if (!withAttrs) lines.push("", "--attrs shows every attribute (arguments and results when trace.payloads allows).");
	return lines.join("\n");
}

// --- events ---------------------------------------------------------------------------------------

async function listEvents(ctx: Context, db: Database, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["server", "level", "since", "limit"], aliases: { n: "limit" } });
	const where = ["time_us >= $since"];
	const params: Record<string, string | number> = { $since: sinceUs(flag(args, "since"), "7d") };
	const server = flag(args, "server");
	if (server) {
		where.push("server = $server");
		params.$server = server;
	}
	const level = flag(args, "level");
	if (level) {
		const min = { debug: 5, info: 9, warn: 13, error: 17 }[level];
		if (min === undefined) throw new UsageError("--level is debug, info, warn, or error");
		where.push("severity_number >= $level");
		params.$level = min;
	}
	const query = db.query<LogRow, Record<string, string | number>>(
		`select * from (select * from logs where ${where.join(" and ")} and id > $after order by id desc limit $limit) order by id`,
	);
	const print = (rows: LogRow[]) => {
		if (ctx.json) for (const row of rows) console.log(JSON.stringify({ ...row, attributes: parse(row.attributes) }));
		else for (const row of rows) console.log(formatEvent(row));
	};
	let rows = query.all({ ...params, $after: 0, $limit: limit(args, 50) });
	if (!args.booleans.has("f") && !args.booleans.has("follow")) {
		if (ctx.json) emit(ctx, "", rows.map((row) => ({ ...row, attributes: parse(row.attributes) })));
		else console.log(rows.length ? rows.map(formatEvent).join("\n") : "No events match.");
		return 0;
	}
	print(rows);
	let after = rows.at(-1)?.id ?? db.query<{ id: number | null }, []>("select max(id) id from logs").get()?.id ?? 0;
	let stop = false;
	process.once("SIGINT", () => (stop = true));
	while (!stop) {
		await Bun.sleep(500);
		rows = query.all({ ...params, $after: after, $limit: 1000 });
		print(rows);
		after = rows.at(-1)?.id ?? after;
	}
	return 0;
}

function formatEvent(row: LogRow): string {
	const level = row.severity_text && row.severity_text !== "INFO" ? ` [${row.severity_text.toLowerCase()}]` : "";
	const trace = row.trace_id ? `  trace ${row.trace_id.slice(0, 8)}` : "";
	const server = row.server ? `  server=${row.server}` : "";
	return `${clock(row.time_us / 1000)}  ${pad(`${row.role ?? "?"}:${row.pid ?? "?"}`, 13)}  ${row.event_name ?? "log"}${level}${server}${describeAttrs(parse(row.attributes) as Record<string, unknown>)}${trace}`;
}

// --- stats ----------------------------------------------------------------------------------------

function toolStats(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv, { values: ["since", "server"] });
	const params: Record<string, string | number> = { $since: sinceUs(flag(args, "since"), "24h") };
	const server = flag(args, "server");
	if (server) params.$server = server;
	// Upstream calls (client spans with a server) and Plugboard's own MCP tools (server spans).
	const rows = db
		.query<{ server: string; tool: string; duration_us: number; status_code: number }, Record<string, string | number>>(
			`select coalesce(server, 'plugboard') server, tool, duration_us, status_code from spans
			 where start_us >= $since and end_us is not null and tool is not null
			   and ((server is not null and kind = ${SpanKind.CLIENT}) or (server is null and kind = ${SpanKind.SERVER}))
			   ${server ? "and server = $server" : ""}`,
		)
		.all(params);
	const groups = new Map<string, { server: string; tool: string; durations: number[]; errors: number }>();
	for (const row of rows) {
		const key = `${row.server}\u0000${row.tool}`;
		const group = groups.get(key) ?? { server: row.server, tool: row.tool, durations: [], errors: 0 };
		group.durations.push(row.duration_us);
		if (row.status_code === SpanStatusCode.ERROR) group.errors++;
		groups.set(key, group);
	}
	const stats = [...groups.values()]
		.map((g) => {
			const sorted = g.durations.sort((a, b) => a - b);
			return {
				server: g.server,
				tool: g.tool,
				calls: sorted.length,
				errors: g.errors,
				p50Ms: percentile(sorted, 0.5) / 1000,
				p95Ms: percentile(sorted, 0.95) / 1000,
				maxMs: (sorted.at(-1) ?? 0) / 1000,
			};
		})
		.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
	emit(
		ctx,
		() =>
			stats.length
				? table(
						stats.map((s) => [s.server, s.tool, String(s.calls), s.errors ? `${s.errors} (${Math.round((s.errors / s.calls) * 100)}%)` : "0", fmtUs(s.p50Ms * 1000), fmtUs(s.p95Ms * 1000), fmtUs(s.maxMs * 1000)]),
						["SERVER", "TOOL", "CALLS", "ERRORS", "P50", "P95", "MAX"],
					)
				: "No tool calls in that period.",
		stats,
	);
	return 0;
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0;
}

// --- inflight -------------------------------------------------------------------------------------

function inflight(ctx: Context, db: Database, _argv: string[]): number {
	const rows = db.query<SpanRow, []>("select * from spans where end_us is null order by start_us").all();
	const nowUs = Date.now() * 1000;
	const spans = rows.map((row) => ({
		traceId: row.trace_id,
		spanId: row.span_id,
		name: row.name,
		role: row.role,
		pid: row.pid,
		server: row.server,
		ageMs: Math.round((nowUs - row.start_us) / 1000),
		alive: row.pid === null ? true : pidAlive(row.pid),
	}));
	const orphaned = spans.filter((s) => !s.alive).length;
	emit(
		ctx,
		() =>
			spans.length
				? `${table(
						spans.map((s) => [fmtUs(s.ageMs * 1000), s.traceId.slice(0, 8), s.name, `${s.role ?? "?"}:${s.pid ?? "?"}`, s.server ?? "", s.alive ? "running" : "process gone"]),
						["AGE", "TRACE", "SPAN", "PROCESS", "SERVER", "STATE"],
					)}${orphaned ? `\n\n${orphaned} span${orphaned === 1 ? "" : "s"} never ended because the process exited or crashed first.` : ""}`
				: "Nothing is in flight.",
		spans,
	);
	return 0;
}

// --- timeline -------------------------------------------------------------------------------------

function timeline(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv, { values: ["since", "server", "trace", "limit"], aliases: { n: "limit" } });
	const since = sinceUs(flag(args, "since"), "5m");
	const server = flag(args, "server");
	const traceId = flag(args, "trace") ? resolveTrace(db, flag(args, "trace") as string) : undefined;
	const filter = (alias: string) => [server ? `${alias}.server = $server` : "", traceId ? `${alias}.trace_id = $trace` : ""].filter(Boolean).map((c) => ` and ${c}`).join("");
	const params: Record<string, string | number> = { $since: since, $limit: limit(args, 200) };
	if (server) params.$server = server;
	if (traceId) params.$trace = traceId;
	const rows = db
		.query<{ time_us: number; what: string; name: string; role: string | null; pid: number | null; trace_id: string | null; detail: string | null; server: string | null }, Record<string, string | number>>(
			`select * from (
				select start_us time_us, 0 rank, seq, 'start' what, name, role, pid, trace_id, null detail, server from spans s where start_us >= $since${filter("s")}
				union all
				select end_us, 2, -seq, case when status_code = ${SpanStatusCode.ERROR} then 'error' else 'end' end, name, role, pid, trace_id,
					cast(duration_us as text) || coalesce(' ' || error_type, ''), server from spans s where end_us >= $since${filter("s")}
				union all
				select time_us, 1, id, 'event', coalesce(event_name, 'log'), role, pid, trace_id, attributes, server from logs l where time_us >= $since${filter("l")}
			 ) order by time_us desc, rank desc, seq desc limit $limit`,
		)
		.all(params)
		.reverse();
	if (ctx.json) {
		emit(ctx, "", rows);
		return 0;
	}
	if (rows.length === 0) {
		console.log("Nothing happened in that period.");
		return 0;
	}
	let previous = rows[0]?.time_us ?? 0;
	const lines = rows.map((row) => {
		const delta = row.time_us - previous;
		previous = row.time_us;
		const mark = { start: "▶", end: "■", error: "✗", event: "•" }[row.what] ?? "?";
		let detail = "";
		if (row.what === "end" || row.what === "error") {
			const [duration, ...type] = (row.detail ?? "").split(" ");
			detail = `  ${fmtUs(Number(duration))}${type.length ? ` ${type.join(" ")}` : ""}`;
		} else if (row.what === "event") detail = describeAttrs(parse(row.detail ?? "{}") as Record<string, unknown>);
		return `${clock(row.time_us / 1000)}  ${pad(`+${fmtUs(delta)}`, 9)}  ${pad(`${row.role ?? "?"}:${row.pid ?? "?"}`, 13)}  ${row.trace_id ? row.trace_id.slice(0, 8) : "        "}  ${mark} ${row.name}${detail}`;
	});
	console.log(lines.join("\n"));
	return 0;
}

// --- sql, clear -----------------------------------------------------------------------------------

function runSql(ctx: Context, db: Database, argv: string[]): number {
	const sql = argv.join(" ").trim();
	if (!sql) throw new UsageError('Usage: plug trace sql "select name, duration_us from spans order by start_us desc limit 10"');
	const rows = db.query(sql).all() as Record<string, unknown>[];
	emit(
		ctx,
		() => {
			if (rows.length === 0) return "(no rows)";
			const columns = Object.keys(rows[0] as Record<string, unknown>);
			return table(
				rows.map((row) => columns.map((c) => oneLine(row[c] === null ? "" : String(row[c]), 80))),
				columns,
			);
		},
		rows,
	);
	return 0;
}

function clearTraces(ctx: Context, db: Database, _argv: string[]): number {
	const count = (table: string) => (db.query<{ n: number }, []>(`select count(*) n from ${table}`).get()?.n ?? 0);
	const spans = count("spans");
	const logs = count("logs");
	db.transaction(() => {
		db.run("delete from spans");
		db.run("delete from logs");
	})();
	db.run("vacuum");
	emit(ctx, `Deleted ${spans} spans and ${logs} events.`, { spans, logs });
	return 0;
}

// --- helpers --------------------------------------------------------------------------------------

function limit(args: ReturnType<typeof parseArgs>, fallback: number): number {
	const value = Number(flag(args, "limit") ?? fallback);
	if (!Number.isInteger(value) || value <= 0) throw new UsageError("-n must be a positive number");
	return value;
}

function durationMs(value: string, name: string): number {
	const days = /^(\d+(?:\.\d+)?)\s*d$/.exec(value.trim());
	const ms = days ? Number(days[1]) * 86_400_000 : parseDuration(value);
	if (ms === undefined) throw new UsageError(`${name} takes a duration such as 500ms, 30s, 5m, 2h, or 7d`);
	return ms;
}

function sinceUs(value: string | undefined, fallback: string): number {
	return (Date.now() - durationMs(value ?? fallback, "--since")) * 1000;
}

function split(value: string | null): string[] {
	return value ? value.split(",").filter(Boolean) : [];
}

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const pad = (text: string, width: number) => text.padStart(width);

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A few short attributes for one line; payload previews are left to --attrs. */
function describeAttrs(attrs: Record<string, unknown>): string {
	const skip = /(arguments|result|code|preview|stacktrace|plugboard\.seq|plugboard\.server)$/;
	const parts = Object.entries(attrs)
		.filter(([key]) => !skip.test(key))
		.map(([key, value]) => `${key.replace(/^plugboard\./, "")}=${oneLine(typeof value === "string" ? value : JSON.stringify(value), 60)}`);
	return parts.length ? `  ${parts.join(" ")}` : "";
}

function kindMark(kind: number): string {
	return kind === SpanKind.CLIENT ? " →" : kind === SpanKind.SERVER ? " ←" : "";
}

/** 840µs, 12ms, 1.24s, 2m03s. */
export function fmtUs(us: number): string {
	if (!Number.isFinite(us) || us < 0) return "?";
	if (us < 1000) return `${Math.round(us)}µs`;
	if (us < 1_000_000) return `${Math.round(us / 1000)}ms`;
	if (us < 60_000_000) return `${(us / 1_000_000).toFixed(2)}s`;
	const seconds = Math.round(us / 1_000_000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function clock(epochMs: number): string {
	const d = new Date(epochMs);
	const today = new Date().toDateString() === d.toDateString();
	const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}.${String(d.getMilliseconds()).padStart(3, "0")}`;
	return today ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

function pidAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
