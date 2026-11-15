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

/** Totals for the app's Activity overview, over the runs since a time. */
export interface ActivityStats {
	since: number;
	runs: number;
	failedRuns: number;
	calls: number;
	failedCalls: number;
	/** Each agent and how many runs it made, most first. */
	agents: { client: string; runs: number }[];
	/** The tool slowest on average, of those called at least twice (or once, when none were). */
	slowest?: { tool: string; avgMs: number; calls: number };
	/** Runs in each hour from `since`, oldest first. */
	hourly: number[];
	/** Of those, the runs that failed or had a failed call, each hour. */
	failedHourly: number[];
	/** The most called tools, most first: calls, failed calls, and the average time. */
	tools: { tool: string; calls: number; failedCalls: number; avgMs: number }[];
	/** The same totals for the window just before, as long as this one: for "since yesterday". */
	previous: { runs: number; failedRuns: number; calls: number; failedCalls: number };
	/**
	 * What stayed out of the agents' context: the bytes servers sent back to runs that recorded them,
	 * against the characters those runs handed the agent. `caught` counts calls Plugboard refused to
	 * send because their arguments were wrong ("Not sent: …").
	 */
	savings: { runs: number; sentBytes: number; readChars: number; keptOut: number; caught: number };
	/** Every tool called in the window, once each: the app names their servers. */
	usedTools: string[];
	/** Calls to every tool in the window, most first: the app adds them up by server. */
	usage: { tool: string; calls: number; failedCalls: number }[];
}

/** Tools in the stats' list. */
const TOP_TOOLS = 10;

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

	/** The newest runs, or the newest before a time (to page back through older ones). */
	recent(limit = 20, before?: number): ExecutionRecord[] {
		if (before !== undefined) {
			return this.db.query<Row, [number, number]>("select * from executions where started_at < ? order by started_at desc limit ?").all(before, limit).map(toRecord);
		}
		return this.db.query<Row, [number]>("select * from executions order by started_at desc limit ?").all(limit).map(toRecord);
	}

	/** Counts since a time for the Activity overview; reads only what it counts, not the scripts. */
	stats(since: number, now = Date.now()): ActivityStats {
		type Slim = { client: string; ok: number; calls: string; started_at: number; output_chars: number | null };
		const rows = this.db.query<Slim, [number]>("select client, ok, calls, started_at, output_chars from executions where started_at >= ?").all(since);
		const savings = { runs: 0, sentBytes: 0, readChars: 0, keptOut: 0, caught: 0 };
		const hours = Math.min(48, Math.max(1, Math.ceil((now - since) / 3_600_000)));
		const hourly = new Array<number>(hours).fill(0);
		const failedHourly = new Array<number>(hours).fill(0);
		const agents = new Map<string, number>();
		const tools = new Map<string, { ms: number; calls: number; failed: number }>();
		let failedRuns = 0;
		let calls = 0;
		let failedCalls = 0;
		for (const row of rows) {
			if (row.ok !== 1) failedRuns++;
			agents.set(row.client, (agents.get(row.client) ?? 0) + 1);
			const list = callsOf(row.calls);
			const sent = list.reduce((sum, call) => sum + (Number.isFinite(call.bytes) ? (call.bytes as number) : 0), 0);
			if (sent > 0 && row.output_chars !== null) {
				savings.runs++;
				savings.sentBytes += sent;
				savings.readChars += row.output_chars;
				savings.keptOut += Math.max(0, sent - row.output_chars);
			}
			savings.caught += list.filter((call) => call.error?.startsWith("Not sent:")).length;
			const hour = Math.floor((row.started_at - since) / 3_600_000);
			if (hour >= 0 && hour < hours) {
				hourly[hour] = (hourly[hour] ?? 0) + 1;
				if (row.ok !== 1 || list.some((call) => !call.ok)) failedHourly[hour] = (failedHourly[hour] ?? 0) + 1;
			}
			for (const call of list) {
				calls++;
				if (!call.ok) failedCalls++;
				const tool = tools.get(call.id) ?? { ms: 0, calls: 0, failed: 0 };
				tool.ms += Number.isFinite(call.ms) ? call.ms : 0;
				tool.calls++;
				if (!call.ok) tool.failed++;
				tools.set(call.id, tool);
			}
		}
		const ranked = [...tools].map(([tool, { ms, calls, failed }]) => ({ tool, avgMs: Math.round(ms / calls), calls, failedCalls: failed }));
		const repeated = ranked.filter((tool) => tool.calls > 1);
		const slowest = [...(repeated.length ? repeated : ranked)].sort((a, b) => b.avgMs - a.avgMs)[0];
		const busiest = [...ranked].sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)).slice(0, TOP_TOOLS);
		return {
			since,
			runs: rows.length,
			failedRuns,
			calls,
			failedCalls,
			agents: [...agents].map(([client, runs]) => ({ client, runs })).sort((a, b) => b.runs - a.runs),
			...(slowest ? { slowest: { tool: slowest.tool, avgMs: slowest.avgMs, calls: slowest.calls } } : {}),
			hourly,
			failedHourly,
			tools: busiest,
			previous: this.totals(since - Math.max(0, now - since), since),
			savings,
			usedTools: [...tools.keys()].sort(),
			usage: [...ranked].sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)).map(({ tool, calls, failedCalls }) => ({ tool, calls, failedCalls })),
		};
	}

	/** Runs and calls started in [from, to): the window before the stats', for comparison. */
	private totals(from: number, to: number): ActivityStats["previous"] {
		const rows = this.db.query<{ ok: number; calls: string }, [number, number]>("select ok, calls from executions where started_at >= ? and started_at < ?").all(from, to);
		let calls = 0;
		let failedCalls = 0;
		for (const row of rows) {
			for (const call of callsOf(row.calls)) {
				calls++;
				if (!call.ok) failedCalls++;
			}
		}
		return { runs: rows.length, failedRuns: rows.filter((row) => row.ok !== 1).length, calls, failedCalls };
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

/** A run's calls as stored (JSON), or none when they don't parse. */
function callsOf(json: string): CallRecord[] {
	try {
		const list = JSON.parse(json) as unknown;
		return Array.isArray(list) ? (list as CallRecord[]) : [];
	} catch {
		return [];
	}
}
