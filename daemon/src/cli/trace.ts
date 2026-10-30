import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { parseDuration } from "../config/validate.ts";
import { tracesPath } from "../trace/sqlite.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { emit, table } from "./output.ts";
import { c, duration, fmtUs, formatHelp, hashColor, hint, padEnd, padStart, plural, shortId, sym, terminalWidth, truncate } from "./style.ts";

/**
 * `plug trace`: read traces.db, the OpenTelemetry spans and events every Plugboard process records.
 * Everything here is read-only except `clear`. For anything not covered, `plug trace sql` or
 * `sqlite3 "$(plug trace path)"`.
 */

const USAGE = `Usage:
  plug trace [ls]                 recent traces (--server, --tool, --client, --errors, --slow 2s, --since 1h, -n 20, --all)
  plug trace show <id>            one trace as a tree: a trace id, span id, or execution id (x_…); a prefix works (--attrs)
  plug trace events [-f]          health changes, approvals, reloads, sign-ins (--server, --level warn, --since, -n)
  plug trace stats                calls, errors, and latency per tool (--since 24h, --server)
  plug trace inflight             spans that have not ended, and whether their process is still alive
  plug trace timeline             every process in time order, for races (--since 5m, --server, --trace ID, -n 200)
  plug trace sql "<query>"        a read-only SQL query (tables: spans, logs, resources)
  plug trace path                 the traces.db path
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

type Attrs = Record<string, unknown>;

export async function traceCommand(ctx: Context, argv: string[]): Promise<number> {
	// `plug trace --errors` is `plug trace ls --errors`.
	const [sub = "ls", ...rest] = argv[0]?.startsWith("-") && argv[0] !== "-h" && argv[0] !== "--help" ? ["ls", ...argv] : argv;
	if (sub === "help" || sub === "--help" || sub === "-h") {
		console.log(formatHelp(USAGE));
		return 0;
	}
	if (sub === "path") {
		emit(ctx, tracesPath(), { path: tracesPath() });
		return 0;
	}
	const file = tracesPath();
	if (!existsSync(file)) {
		emit(ctx, `No traces yet. Every Plugboard command and the daemon write them to ${c.bold(file)} (config: trace.enabled).`, []);
		return 0;
	}
	const handlers: Record<string, (ctx: Context, db: Database, argv: string[]) => Promise<number> | number> = {
		ls: lsTraces,
		show: showTrace,
		events: listEvents,
		stats: toolStats,
		inflight,
		timeline,
		sql: runSql,
		clear: clearTraces,
	};
	const handler = handlers[sub];
	if (!handler) throw new UsageError(`Unknown subcommand: plug trace ${sub}\n\n${formatHelp(USAGE)}`);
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
	// A quick command that did nothing but run (plug ls, plug log) is one span; hide those unless asked.
	const all = args.booleans.has("all");
	if (!all) having.push("(spans > 1 or errors > 0 or open > 0)");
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
	const firstSpans = db.query<{ name: string }, [string]>("select name from spans where trace_id = ? order by start_us, seq limit 2");
	const traces = rows.map((row) => {
		const [first, second] = firstSpans.all(row.trace_id);
		return {
			traceId: row.trace_id,
			root: traceLabel(first?.name ?? "", second?.name),
			startedAt: Math.round(row.first_us / 1000),
			durationMs: Math.round((row.last_us - row.first_us) / 1000),
			spans: row.spans,
			errors: row.errors,
			open: row.open,
			servers: split(row.servers),
			clients: split(row.clients),
			processes: split(row.roles),
		};
	});
	emit(
		ctx,
		() => {
			if (traces.length === 0) return `No traces match${all ? "" : " (--all includes one-step commands)"}.${args.booleans.has("errors") || slow ? "" : `\n${hint("Run something first, such as plug call or plug run.")}`}`;
			const body = table(
				traces.map((t) => [
					c.dim(when(t.startedAt)),
					shortId(t.traceId),
					t.root,
					duration(t.durationMs * 1000, t.open > 0),
					c.dim(String(t.spans)),
					t.errors ? c.red(`${sym.fail()} ${t.errors}`) : t.open ? c.cyan("◌ open") : sym.ok(),
					t.clients.map((s) => c.dim(s)).join(", "),
					[...t.servers.slice(0, 4).map((s) => hashColor(s)(s)), ...(t.servers.length > 4 ? [c.dim(`+${t.servers.length - 4}`)] : [])].join(c.dim(", ")),
				]),
				["WHEN", "TRACE", "NAME", "TIME", "SPANS", "", "CLIENT", "SERVERS"],
				{ right: [3, 4] },
			);
			const hidden = all ? 0 : countOneStep(db, where, params);
			return `${body}\n\n${hint(`plug trace show ${traces[0]?.traceId.slice(0, 8)}   for the tree of one trace`)}${hidden ? `\n${hint(`${plural(hidden, "one-step command")} hidden: --all shows them`)}` : ""}`;
		},
		traces,
	);
	return 0;
}

function countOneStep(db: Database, where: string[], params: Record<string, string | number>): number {
	const used = Object.fromEntries(Object.entries(params).filter(([key]) => key !== "$limit" && key !== "$slow"));
	return (
		db
			.query<{ n: number }, Record<string, string | number>>(
				`select count(*) n from (select trace_id from spans where ${where.join(" and ")} group by trace_id
				 having count(*) = 1 and sum(status_code = ${SpanStatusCode.ERROR}) = 0 and sum(end_us is null) = 0)`,
			)
			.get(used)?.n ?? 0
	);
}

/** A trace's name: its first span, or for a request the daemon served, what the request did. */
function traceLabel(first: string, second: string | undefined): string {
	const name = first.replace(/^plugboard\./, "");
	if (/^(GET|POST|PUT|DELETE) \//.test(first) && second) return `${c.bold(second)} ${c.dim(`via ${first}`)}`;
	return c.bold(name);
}

// --- show -----------------------------------------------------------------------------------------

function showTrace(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv);
	const id = args.positionals[0];
	if (!id) throw new UsageError("Usage: plug trace show <trace id | span id | execution id> [--attrs]");
	const traceId = resolveTrace(db, id);
	const spans = db.query<SpanRow, [string]>("select * from spans where trace_id = ? order by start_us, seq").all(traceId);
	const logs = db.query<LogRow, [string]>("select * from logs where trace_id = ? order by time_us, id").all(traceId);
	if (ctx.json) {
		emit(ctx, "", {
			traceId,
			spans: spans.map((s) => ({ ...s, attributes: parse(s.attributes), events: parse(s.events) })),
			events: logs.map((l) => ({ ...l, attributes: parse(l.attributes), body: l.body === null ? null : parse(l.body) })),
		});
		return 0;
	}
	console.log(renderTree(traceId, spans, logs, args.booleans.has("attrs")));
	return 0;
}

function resolveTrace(db: Database, id: string): string {
	const hit = db
		.query<{ trace_id: string }, [string, string, string]>("select trace_id from spans where execution_id = ? or span_id = ? or trace_id = ? limit 1")
		.get(id, id, id);
	if (hit) return hit.trace_id;
	if (!/^[0-9a-f]{4,32}$/.test(id)) throw new UsageError(`No trace, span, or execution with id ${id}`);
	const matches = db
		.query<{ trace_id: string }, [string, string]>("select distinct trace_id from spans where trace_id like ? or span_id like ? limit 5")
		.all(`${id}%`, `${id}%`);
	if (matches.length === 0) throw new UsageError(`No trace or span starts with ${id}`);
	if (matches.length > 1) throw new UsageError(`${id} matches several traces (${matches.map((m) => m.trace_id.slice(0, 12)).join(", ")}…). Use more characters.`);
	return (matches[0] as { trace_id: string }).trace_id;
}

interface SpanEvent {
	name: string;
	time_us: number;
	attributes: Attrs;
}

interface TreeNode {
	span: SpanRow;
	children: TreeNode[];
	items: ({ kind: "span"; time: number; node: TreeNode } | { kind: "event"; time: number; name: string; attrs: Attrs; severity: string | null })[];
}

/**
 * One trace as a tree with a waterfall. Left: when each span started and how long it took, then a
 * bar on the trace's time scale. Right: the span tree, with events in place. An error is spelled out
 * once, on the span where it started; the spans it travelled up through only get a mark.
 */
export function renderTree(traceId: string, spans: SpanRow[], logs: LogRow[], withAttrs = false): string {
	if (spans.length === 0) return `Trace ${traceId} has no spans.`;
	const ids = new Set(spans.map((s) => s.span_id));
	const nodes = new Map(spans.map((span) => [span.span_id, { span, children: [], items: [] } as TreeNode]));
	const roots: TreeNode[] = [];
	for (const node of nodes.values()) {
		// A parent outside traces.db (the agent's own span) makes this a root here.
		const parent = node.span.parent_span_id && ids.has(node.span.parent_span_id) ? nodes.get(node.span.parent_span_id) : undefined;
		if (parent) {
			parent.children.push(node);
			parent.items.push({ kind: "span", time: node.span.start_us, node });
		} else roots.push(node);
	}
	for (const node of nodes.values()) {
		for (const event of parse(node.span.events) as SpanEvent[]) {
			// The exception is already on the span's status line; --attrs shows its stack.
			if (event.name === "exception" && !withAttrs) continue;
			node.items.push({ kind: "event", time: event.time_us, name: event.name, attrs: event.attributes, severity: event.name === "exception" ? "ERROR" : null });
		}
	}
	const loose: LogRow[] = [];
	for (const log of logs) {
		const node = log.span_id ? nodes.get(log.span_id) : undefined;
		if (node) node.items.push({ kind: "event", time: log.time_us, name: log.event_name ?? "log", attrs: parse(log.attributes) as Attrs, severity: log.severity_text });
		else loose.push(log);
	}
	for (const node of nodes.values()) node.items.sort((a, b) => a.time - b.time);

	const nowUs = Date.now() * 1000;
	const start = Math.min(...spans.map((s) => s.start_us), ...logs.map((l) => l.time_us));
	const end = Math.max(...spans.map((s) => s.end_us ?? nowUs), ...logs.map((l) => l.time_us));
	const total = Math.max(1, end - start);
	const columns = terminalWidth();
	const BAR = columns && columns >= 150 ? 36 : 24;
	const alive = new Map<number, boolean>();
	const isAlive = (pid: number | null) => {
		if (pid === null) return true;
		if (!alive.has(pid)) alive.set(pid, pidAlive(pid));
		return alive.get(pid) as boolean;
	};

	const errors = spans.filter((s) => s.status_code === SpanStatusCode.ERROR).length;
	const open = spans.filter((s) => s.end_us === null).length;
	const root = roots[0]?.span;
	const processes = [...new Map(spans.map((s) => [`${s.role}:${s.pid}`, s])).values()];
	const status = errors ? c.red(`${sym.fail()} ${plural(errors, "error")}`) : open ? c.cyan(`◌ ${open} open`) : `${sym.ok()} ${c.green("ok")}`;
	const lines = [
		`${c.bold(root?.name.replace(/^plugboard\./, "") ?? "trace")}  ${shortId(traceId)}  ${duration(end - start, open > 0)}  ${status}  ${c.dim(plural(spans.length, "span"))}`,
		c.dim(`trace ${traceId} · started ${new Date(start / 1000).toLocaleString()} · ${processes.map((p) => `${p.role ?? "?"} ${p.pid ?? "?"}${p.pid !== null && !isAlive(p.pid) ? " (exited)" : ""}`).join(", ")}`),
		"",
		c.dim(`${padStart("start", 7)}  ${padStart("took", 7)}  ${padEnd("0", BAR - fmtUs(total).length)}${fmtUs(total)}`),
	];

	const prefixWidth = 7 + 2 + 7 + 2 + BAR + 2;
	const blank = " ".repeat(prefixWidth - 2 - 7);
	const sameError = (node: TreeNode): boolean => {
		const message = node.span.status_message ?? "";
		return node.children.some(
			(child) => child.span.status_code === SpanStatusCode.ERROR && (!message || (child.span.status_message ?? "").includes(message) || message.includes(child.span.status_message ?? "\u0000") || sameError(child)),
		);
	};

	const spanLine = (node: TreeNode, branch: string, parent: SpanRow | undefined) => {
		const span = node.span;
		const from = Math.min(BAR - 1, Math.floor(((span.start_us - start) / total) * BAR));
		const size = Math.max(1, Math.min(BAR - from, Math.round((((span.end_us ?? nowUs) - span.start_us) / total) * BAR)));
		const failed = span.status_code === SpanStatusCode.ERROR;
		const paint = failed ? c.red : span.end_us === null ? c.cyan : span.server ? hashColor(span.server) : c.gray;
		const bar = `${" ".repeat(from)}${paint((span.end_us === null ? "╍" : "━").repeat(size))}${" ".repeat(BAR - from - size)}`;
		const took = span.end_us === null ? duration(nowUs - span.start_us, true) : duration(span.duration_us ?? 0);
		const name = span.name.replace(/^plugboard\./, "");
		const label = [
			parent ? name : c.bold(name),
			span.server && !name.includes(span.server) ? `${span.kind === SpanKind.CLIENT ? `${c.dim(sym.arrow)} ` : ""}${hashColor(span.server)(span.server)}` : "",
			span.kind === SpanKind.SERVER && span.client ? `${c.dim(sym.back)} ${c.dim(span.client)}` : "",
			!parent || parent.pid !== span.pid ? c.dim(`[${span.role ?? "?"} ${span.pid ?? "?"}]`) : "",
		]
			.filter(Boolean)
			.join(" ");
		let state = "";
		if (span.end_us === null) state = isAlive(span.pid) ? c.cyan("still running") : c.red("never ended: its process exited");
		else if (failed) state = sameError(node) ? c.red(`${sym.fail()} ${c.dim(span.error_type ?? "error")}`) : c.red(`${sym.fail()} ${oneLine(span.status_message ?? span.error_type ?? "error", 160)}`);
		return `${c.dim(padStart(fmtUs(span.start_us - start), 7))}  ${padStart(took, 7)}  ${bar}  ${c.dim(branch)}${label}${state ? `  ${state}` : ""}`;
	};

	const walk = (node: TreeNode, lead: string, branch: string, parent: SpanRow | undefined) => {
		lines.push(spanLine(node, branch, parent));
		if (withAttrs) {
			const attrs = parse(node.span.attributes) as Attrs;
			const keys = Object.keys(attrs).filter((k) => k !== "plugboard.seq");
			const pad = Math.min(36, Math.max(0, ...keys.map((k) => k.length)));
			for (const key of keys) {
				lines.push(`${" ".repeat(prefixWidth)}${c.dim(`${lead}${node.items.length ? "│" : " "}  ${padEnd(key, pad)}`)}  ${oneLine(String(typeof attrs[key] === "string" ? attrs[key] : JSON.stringify(attrs[key])), 200)}`);
			}
		}
		const entries = withAttrs ? node.items : collapseRepeats(node.items);
		entries.forEach((item, index) => {
			const last = index === entries.length - 1;
			const childBranch = `${lead}${last ? "└─ " : "├─ "}`;
			const childLead = `${lead}${last ? "   " : "│  "}`;
			if (item.kind === "span") walk(item.node, childLead, childBranch, node.span);
			else if (item.kind === "more") {
				const first = item.spans[0] as SpanRow;
				const from = Math.min(BAR - 1, Math.floor(((Math.min(...item.spans.map((s) => s.start_us)) - start) / total) * BAR));
				const to = Math.min(BAR, Math.max(from + 1, Math.round(((Math.max(...item.spans.map((s) => s.end_us ?? nowUs)) - start) / total) * BAR)));
				const failed = first.status_code === SpanStatusCode.ERROR;
				const bar = `${" ".repeat(from)}${c.dim((failed ? c.red : c.gray)("┄".repeat(to - from)))}${" ".repeat(BAR - to)}`;
				const took = item.spans.map((s) => s.duration_us ?? 0);
				const name = first.name.replace(/^plugboard\./, "");
				const server = first.server && !name.includes(first.server) ? ` ${c.dim(sym.arrow)} ${hashColor(first.server)(first.server)}` : "";
				lines.push(
					`${c.dim(padStart(fmtUs(first.start_us - start), 7))}  ${padStart(c.dim(`×${item.spans.length}`), 7)}  ${bar}  ${c.dim(childBranch)}${c.dim(`${item.spans.length} more`)} ${name}${server}  ${failed ? c.red(`${sym.fail()} same error`) : ""}  ${c.dim(`${fmtUs(Math.min(...took))}–${fmtUs(Math.max(...took))}`)}`,
				);
			} else {
				const event = describeEvent(item.name, item.attrs, item.severity);
				lines.push(`${c.dim(padStart(fmtUs(item.time - start), 7))}  ${blank}${c.dim(childBranch)}${event.icon} ${event.title}${event.detail ? `  ${event.detail}` : ""}`);
				if (withAttrs && item.name === "exception" && typeof item.attrs["exception.stacktrace"] === "string") {
					for (const frame of (item.attrs["exception.stacktrace"] as string).split("\n").slice(1, 6)) lines.push(`${" ".repeat(prefixWidth)}${c.dim(`${childLead}   ${frame.trim()}`)}`);
				}
			}
		});
	};
	for (const node of roots) walk(node, "", "", undefined);
	for (const log of loose) {
		const event = describeEvent(log.event_name ?? "log", parse(log.attributes) as Attrs, log.severity_text);
		lines.push(`${c.dim(padStart(fmtUs(log.time_us - start), 7))}  ${blank}${event.icon} ${event.title}${event.detail ? `  ${event.detail}` : ""}`);
	}
	const fitted = columns ? lines.map((line) => truncate(line, columns)) : lines;
	if (!withAttrs) fitted.push("", hint("--attrs for every attribute, including arguments and results when trace.payloads allows"));
	return fitted.join("\n");
}

type TreeItem = TreeNode["items"][number];

/**
 * Scripts often call one tool in a loop. Runs of more than four sibling spans with the same name,
 * status, and error, and no children, keep their first two and fold the rest into one line.
 */
function collapseRepeats(items: TreeItem[]): (TreeItem | { kind: "more"; time: number; spans: SpanRow[] })[] {
	const out: (TreeItem | { kind: "more"; time: number; spans: SpanRow[] })[] = [];
	const key = (item: TreeItem) =>
		item.kind === "span" && item.node.items.length === 0 ? `${item.node.span.name}\u0000${item.node.span.status_code}\u0000${item.node.span.status_message}\u0000${item.node.span.server}` : undefined;
	for (let i = 0; i < items.length; ) {
		const item = items[i] as TreeItem;
		const k = key(item);
		let j = i + 1;
		while (k !== undefined && j < items.length && key(items[j] as TreeItem) === k) j++;
		if (j - i > 4) {
			out.push(item, items[i + 1] as TreeItem);
			const rest = items.slice(i + 2, j).map((entry) => (entry as Extract<TreeItem, { kind: "span" }>).node.span);
			out.push({ kind: "more", time: rest[0]?.start_us ?? 0, spans: rest });
		} else out.push(...items.slice(i, j));
		i = j;
	}
	return out;
}

// --- events ---------------------------------------------------------------------------------------

const STATE_WORDS: Record<string, (text: string) => string> = {
	ok: (t) => c.green(t),
	sleeping: (t) => c.dim(t),
	connecting: (t) => c.cyan(t),
	"needs-auth": (t) => c.yellow(t),
	error: (t) => c.red(t),
	disabled: (t) => c.dim(t),
};
const STATE_NAMES: Record<string, string> = { ok: "connected", sleeping: "idle", connecting: "connecting", "needs-auth": "needs sign-in", error: "error", disabled: "off" };
const stateWord = (state: unknown) => {
	const key = String(state ?? "");
	return (STATE_WORDS[key] ?? ((t: string) => t))(STATE_NAMES[key] ?? (key || "?"));
};

/** An event as an icon, a short title, and a one-line detail, with known events spelled out. */
function describeEvent(name: string, attrs: Attrs, severity: string | null): { icon: string; title: string; detail: string } {
	const level = (severity ?? "").toUpperCase();
	const icon = level === "ERROR" || level === "FATAL" ? sym.fail() : level === "WARN" ? sym.warn() : c.dim(sym.bullet);
	const title = name.replace(/^plugboard\./, "");
	const message = typeof attrs.message === "string" && attrs.message ? c.dim(oneLine(attrs.message, 120)) : "";
	const join = (...parts: string[]) => parts.filter(Boolean).join("  ");
	switch (name) {
		case "plugboard.upstream.health":
			return { icon, title: "health", detail: join(`${stateWord(attrs["plugboard.health.from"])} ${c.dim(sym.arrow)} ${stateWord(attrs["plugboard.health.to"])}`, message, typeof attrs.detail === "string" ? c.dim(oneLine(attrs.detail, 120)) : "") };
		case "plugboard.upstream.closed":
			return { icon, title: "closed", detail: c.dim(String(attrs.reason ?? "")) };
		case "plugboard.upstream.dropped":
			return { icon, title: c.yellow("connection dropped"), detail: c.dim(oneLine(String(attrs.detail ?? ""), 160)) };
		case "plugboard.approval":
			return { icon, title: "approval", detail: join(attrs["plugboard.approval.approved"] ? c.green("approved") : c.red("denied"), c.dim(String(attrs["plugboard.tool.id"] ?? "")), c.dim(String(attrs["plugboard.policy.reason"] ?? ""))) };
		case "plugboard.vault.lock_wait":
			return { icon, title: "vault lock wait", detail: join(`${attrs.waited_ms}ms`, attrs.stale_lock_removed ? c.dim("removed a stale lock") : "") };
		case "exception":
			return { icon, title: c.red(String(attrs["exception.type"] ?? "exception")), detail: c.dim(oneLine(String(attrs["exception.message"] ?? ""), 160)) };
		default:
			return { icon, title, detail: join(message, describeAttrs(attrs)) };
	}
}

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
	const follow = args.booleans.has("f") || args.booleans.has("follow");
	let rows = query.all({ ...params, $after: 0, $limit: limit(args, 50) });
	if (ctx.json) {
		if (!follow) emit(ctx, "", rows.map(eventJson));
		else for (const row of rows) console.log(JSON.stringify(eventJson(row)));
	} else if (rows.length || follow) console.log(rows.map(formatEvent).join("\n"));
	else console.log("No events match.");
	if (!follow) return 0;
	if (!ctx.json) console.log(c.dim("… following new events (ctrl-c to stop)"));
	let after = rows.at(-1)?.id ?? db.query<{ id: number | null }, []>("select max(id) id from logs").get()?.id ?? 0;
	let stop = false;
	process.once("SIGINT", () => (stop = true));
	while (!stop) {
		await Bun.sleep(300);
		rows = query.all({ ...params, $after: after, $limit: 1000 });
		for (const row of rows) console.log(ctx.json ? JSON.stringify(eventJson(row)) : formatEvent(row));
		after = rows.at(-1)?.id ?? after;
	}
	return 0;
}

const eventJson = (row: LogRow) => ({ ...row, attributes: parse(row.attributes) });

function formatEvent(row: LogRow): string {
	const event = describeEvent(row.event_name ?? "log", parse(row.attributes) as Attrs, row.severity_text);
	const columns = terminalWidth();
	const line = [
		c.dim(clock(row.time_us / 1000)),
		processTag(row.role, row.pid, 14),
		`${event.icon} ${padEnd(event.title, 22)}`,
		row.server ? hashColor(row.server)(padEnd(row.server, 16)) : " ".repeat(16),
		event.detail,
		row.trace_id ? shortId(row.trace_id) : "",
	]
		.filter((part, i) => i < 4 || part)
		.join("  ");
	return columns ? truncate(line, columns) : line;
}

/** `daemon 4242` in the role's color: daemon, mcp (an agent's bridge), cli. */
function processTag(role: string | null, pid: number | null, size: number): string {
	const color = role === "daemon" ? c.magenta : role === "mcp" ? c.cyan : role === "cli" ? c.blue : c.dim;
	return color(padEnd(`${role ?? "?"} ${pid ?? "?"}`, size));
}

// --- stats ----------------------------------------------------------------------------------------

function toolStats(ctx: Context, db: Database, argv: string[]): number {
	const args = parseArgs(argv, { values: ["since", "server"] });
	const since = flag(args, "since") ?? "24h";
	const params: Record<string, string | number> = { $since: sinceUs(since, "24h") };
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
		() => {
			if (stats.length === 0) return `No tool calls in the last ${since}.`;
			const calls = stats.reduce((sum, s) => sum + s.calls, 0);
			const failed = stats.reduce((sum, s) => sum + s.errors, 0);
			const slowest = Math.max(...stats.map((s) => s.p95Ms));
			const BAR = 16;
			// p50 solid, p50 to p95 light, on one scale for all rows.
			const bar = (p50: number, p95: number) => {
				const a = Math.max(1, Math.round((p50 / slowest) * BAR));
				const b = Math.max(0, Math.round((p95 / slowest) * BAR) - a);
				return `${c.cyan("━".repeat(a))}${c.dim("─".repeat(b))}`;
			};
			const header = `${c.bold("Tool calls")}  ${c.dim(`last ${since} · ${plural(calls, "call")} · ${failed ? c.red(plural(failed, "error")) : "no errors"}`)}`;
			const body = table(
				stats.map((s) => [
					s.server === "plugboard" ? c.dim(s.server) : hashColor(s.server)(s.server),
					s.tool.startsWith(`${s.server}__`) ? s.tool.slice(s.server.length + 2) : s.tool,
					String(s.calls),
					s.errors ? c.red(`${s.errors} ${c.dim(`${Math.round((s.errors / s.calls) * 100)}%`)}`) : c.dim("0"),
					duration(s.p50Ms * 1000),
					duration(s.p95Ms * 1000),
					duration(s.maxMs * 1000),
					bar(s.p50Ms, s.p95Ms),
				]),
				["SERVER", "TOOL", "CALLS", "ERRORS", "P50", "P95", "MAX", "P50 ━ P95 ─"],
				{ right: [2, 3, 4, 5, 6] },
			);
			return `${header}\n\n${body}`;
		},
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
		() => {
			if (spans.length === 0) return `${sym.ok()} Nothing is in flight.`;
			const body = table(
				spans.map((s) => [
					duration(s.ageMs * 1000, s.alive),
					shortId(s.traceId),
					c.bold(s.name),
					processTag(s.role, s.pid, 0),
					s.server ? hashColor(s.server)(s.server) : "",
					s.alive ? c.cyan("◌ running") : c.red(`${sym.fail()} process gone`),
				]),
				["AGE", "TRACE", "SPAN", "PROCESS", "SERVER", "STATE"],
				{ right: [0] },
			);
			const note = orphaned ? `\n\n${c.yellow(`${sym.warn()} ${plural(orphaned, "span")} never ended: the process exited or crashed first.`)}\n${hint("plug trace show <TRACE> to see what it was doing")}` : "";
			return body + note;
		},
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
	const filter = (alias: string) => [server ? `${alias}.server = $server` : "", traceId ? `${alias}.trace_id = $trace` : ""].filter(Boolean).map((cond) => ` and ${cond}`).join("");
	const params: Record<string, string | number> = { $since: since, $limit: limit(args, 200) };
	if (server) params.$server = server;
	if (traceId) params.$trace = traceId;
	type Row = { time_us: number; what: string; name: string; role: string | null; pid: number | null; trace_id: string | null; span_id: string | null; parent: string | null; detail: string | null; severity: string | null; server: string | null };
	const rows = db
		.query<Row, Record<string, string | number>>(
			`select time_us, what, name, role, pid, trace_id, span_id, parent, detail, severity, server from (
				select start_us time_us, 0 rank, seq, 'start' what, name, role, pid, trace_id, span_id, parent_span_id parent, null detail, null severity, server from spans s where start_us >= $since${filter("s")}
				union all
				select end_us, 2, -seq, case when status_code = ${SpanStatusCode.ERROR} then 'error' else 'end' end, name, role, pid, trace_id, span_id, parent_span_id,
					cast(duration_us as text) || coalesce(' ' || error_type, ''), null, server from spans s where end_us >= $since${filter("s")}
				union all
				select time_us, 1, id, 'event', coalesce(event_name, 'log'), role, pid, trace_id, span_id, null, attributes, severity_text, server from logs l where time_us >= $since${filter("l")}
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
	// Indent by depth within each trace, so nested work reads as nested even when interleaved.
	const parents = new Map<string, string | null>();
	for (const row of rows) if (row.what === "start" && row.span_id) parents.set(row.span_id, row.parent);
	const depth = (spanId: string | null, seen = 0): number => {
		if (!spanId || seen > 20) return 0;
		const parent = parents.get(spanId);
		return parent && parents.has(parent) ? 1 + depth(parent, seen + 1) : 0;
	};
	const columns = terminalWidth();
	let previous = rows[0]?.time_us ?? 0;
	let previousTrace: string | null = null;
	const lines = rows.flatMap((row) => {
		const gap = row.time_us - previous;
		previous = row.time_us;
		const sameTrace = row.trace_id !== null && row.trace_id === previousTrace;
		previousTrace = row.trace_id;
		// Idle time between unrelated work is a divider; a pause inside one trace may be a stall.
		const divider = gap >= 10_000_000 && !sameTrace ? [c.dim(`${" ".repeat(12)}  ${"┄".repeat(6)} ${fmtUs(gap)} later ${"┄".repeat(6)}`)] : [];
		const delta = `+${fmtUs(divider.length ? 0 : gap)}`;
		const deltaText = sameTrace && gap >= 1_000_000 ? c.yellow(delta) : c.dim(delta);
		const indent = "  ".repeat(Math.min(8, row.what === "event" ? depth(row.span_id) + 1 : depth(row.span_id)));
		let body: string;
		if (row.what === "event") {
			const event = describeEvent(row.name, parse(row.detail ?? "{}") as Attrs, row.severity);
			body = `${event.icon} ${event.title}${row.server ? ` ${hashColor(row.server)(row.server)}` : ""}${event.detail ? `  ${event.detail}` : ""}`;
		} else if (row.what === "start") {
			body = `${c.cyan("▶")} ${row.name}${row.server ? ` ${hashColor(row.server)(row.server)}` : ""}`;
		} else {
			const [took, ...type] = (row.detail ?? "").split(" ");
			const failed = row.what === "error";
			body = `${failed ? sym.fail() : c.green("■")} ${failed ? c.red(row.name) : c.dim(row.name)}  ${duration(Number(took))}${type.length ? ` ${c.red(type.join(" "))}` : ""}`;
		}
		const line = `${c.dim(clock(row.time_us / 1000))}  ${padStart(deltaText, 8)}  ${processTag(row.role, row.pid, 14)}  ${row.trace_id ? shortId(row.trace_id) : " ".repeat(8)}  ${indent}${body}`;
		return [...divider, columns ? truncate(line, columns) : line];
	});
	console.log(`${c.dim(`${padEnd("time", 12)}  ${padStart("gap", 8)}  ${padEnd("process", 14)}  ${padEnd("trace", 8)}  ▶ start  ■ end  ✗ error  • event`)}\n${lines.join("\n")}`);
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
			if (rows.length === 0) return c.dim("(no rows)");
			const columns = Object.keys(rows[0] as Record<string, unknown>);
			const numeric = columns.map((column, i) => (rows.every((row) => typeof row[column] === "number" || row[column] === null) ? i : -1)).filter((i) => i >= 0);
			const body = table(
				rows.map((row) => columns.map((column) => (row[column] === null ? c.dim("null") : oneLine(String(row[column]), 80)))),
				columns,
				{ right: numeric },
			);
			return `${body}\n${c.dim(plural(rows.length, "row"))}`;
		},
		rows,
	);
	return 0;
}

function clearTraces(ctx: Context, db: Database, _argv: string[]): number {
	const count = (name: string) => db.query<{ n: number }, []>(`select count(*) n from ${name}`).get()?.n ?? 0;
	const spans = count("spans");
	const logs = count("logs");
	db.transaction(() => {
		db.run("delete from spans");
		db.run("delete from logs");
	})();
	db.run("vacuum");
	emit(ctx, `${sym.ok()} Deleted ${plural(spans, "span")} and ${plural(logs, "event")}.`, { spans, logs });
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

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A few short attributes, dimmed; payload previews are left to --attrs. */
function describeAttrs(attrs: Attrs): string {
	const skip = /(arguments|result|code|preview|stacktrace|^message$|plugboard\.seq|plugboard\.server)$/;
	return Object.entries(attrs)
		.filter(([key]) => !skip.test(key))
		.map(([key, value]) => c.dim(`${key.replace(/^plugboard\./, "")}=${oneLine(typeof value === "string" ? value : JSON.stringify(value), 60)}`))
		.join(" ");
}

/** 14:02:07.120 today, Oct 30 14:02:07 before. */
function clock(epochMs: number): string {
	const d = new Date(epochMs);
	const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
	return new Date().toDateString() === d.toDateString() ? time : `${d.toLocaleString("en", { month: "short" })} ${d.getDate()} ${time}`;
}

/** 14:02:07 today, Oct 30 14:02 before: for lists, where milliseconds are noise. */
function when(epochMs: number): string {
	const d = new Date(epochMs);
	if (new Date().toDateString() === d.toDateString()) return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
	return `${d.toLocaleString("en", { month: "short" })} ${String(d.getDate()).padStart(2)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const two = (n: number) => String(n).padStart(2, "0");

function pidAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
