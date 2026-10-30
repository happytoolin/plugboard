import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";

/**
 * End to end: real `plug` processes write OpenTelemetry spans to traces.db in a temp home. One trace
 * covers a script and its tool calls, and continues across the agent, the bridge, the daemon, and the
 * upstream server.
 */
const daemonDir = join(import.meta.dir, "..");
const main = join(daemonDir, "src", "main.ts");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;
let metaLog: string;
let port: number;

interface Span {
	span_id: string;
	trace_id: string;
	parent_span_id: string | null;
	name: string;
	kind: number;
	end_us: number | null;
	status_code: number;
	attributes: string;
	role: string;
	server: string | null;
	tool: string | null;
	execution_id: string | null;
}

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

function query<T>(sql: string, ...params: string[]): T[] {
	const db = new Database(join(home, "traces.db"), { readonly: true });
	try {
		return db.query(sql).all(...params) as T[];
	} finally {
		db.close();
	}
}

/** Other processes write in batches; wait until `check` passes. */
async function eventually<T>(read: () => T, check: (value: T) => boolean, ms = 5000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = read();
		if (check(value) || Date.now() > deadline) return value;
		await Bun.sleep(100);
	}
}

async function setPayloads(mode: string): Promise<void> {
	const config = JSON.parse(await Bun.file(env.PLUG_CONFIG as string).text());
	config.trace = { payloads: mode };
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify(config, null, 2));
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-tracing-"));
	metaLog = join(home, "meta.jsonl");
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	port = probe.port as number;
	probe.stop(true);
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home };
	delete env.OTEL_SDK_DISABLED;
	delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ port, servers: {} }));
	const added = await plug("add", "echo", "--env", `ECHO_META_LOG=${metaLog}`, "--", process.execPath, fixture, "modern");
	expect(added.code).toBe(0);
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("tracing", () => {
	it("records a script and each of its tool calls in one trace, and passes the trace upstream", async () => {
		const script = join(home, "script.js");
		await Bun.write(script, "const a = await tools.echo__add({ a: 1, b: 2 });\nconst b = await tools.echo__add({ a: a.sum, b: 3 });\nreturn b.sum;");
		const run = await plug("run", script);
		expect(run.code).toBe(0);
		expect(run.out).toContain("6");

		const [root] = query<Span>("select * from spans where name = 'plug run'");
		expect(root).toMatchObject({ role: "cli", parent_span_id: null });
		const trace = query<Span>("select * from spans where trace_id = ? order by start_us, seq", root?.trace_id as string);
		const execute = trace.find((s) => s.name === "codemode execute");
		expect(execute?.parent_span_id).toBe(root?.span_id as string);
		const calls = trace.filter((s) => s.name === "tools/call add");
		expect(calls).toHaveLength(2);
		for (const call of calls) expect(call).toMatchObject({ parent_span_id: execute?.span_id, server: "echo", tool: "echo__add", kind: 2 });
		expect(trace.some((s) => s.name === "connect echo")).toBe(true);
		expect(trace.every((s) => s.end_us !== null)).toBe(true);
		// trace.payloads defaults to "preview": arguments are kept, masked and capped.
		expect(JSON.parse(calls[0]?.attributes ?? "{}")["gen_ai.tool.call.arguments"]).toBe('{"a":1,"b":2}');

		// The upstream server got a traceparent naming the tool call span (MCP `_meta`, SEP-414).
		const metas = (await Bun.file(metaLog).text()).trim().split("\n").map((line) => JSON.parse(line) as { traceparent?: string });
		expect(metas.map((m) => m.traceparent)).toEqual(calls.map((c) => `00-${c.trace_id}-${c.span_id}-01`));

		// plug log and plug trace show lead to the same trace.
		const log = JSON.parse((await plug("log", "--json", "-n", "1")).out) as { id: string; traceId: string }[];
		expect(log[0]?.traceId).toBe(root?.trace_id as string);
		const shown = await plug("trace", "show", log[0]?.id as string);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain(`trace ${root?.trace_id}`);
		expect(shown.out).toMatch(/plug run[\s\S]*codemode execute[\s\S]*tools\/call add/);
		const listed = await plug("trace", "ls", "--server", "echo");
		expect(listed.out).toContain((root?.trace_id as string).slice(0, 8));
	}, 30_000);

	it("keeps payloads out of traces when trace.payloads is none", async () => {
		await setPayloads("none");
		try {
			const called = await plug("call", "echo__add", '{"a":40,"b":2}');
			expect(called.code).toBe(0);
			const [span] = query<Span>("select * from spans where name = 'tools/call add' order by start_us desc limit 1");
			const attributes = JSON.parse(span?.attributes ?? "{}");
			expect(attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
			expect(attributes["gen_ai.tool.call.result"]).toBeUndefined();
			expect(attributes["plugboard.tool.args_bytes"]).toBeGreaterThan(0);
		} finally {
			await setPayloads("preview");
		}
	}, 30_000);

	it("closes every connection a command opened concurrently, so the process exits", async () => {
		// Regression: concurrent ctx.pool() calls each built a pool; close() only closed the last one,
		// and the leaked stdio servers kept `plug doctor` alive.
		for (const name of ["echo2", "echo3"]) expect((await plug("add", name, "--", process.execPath, fixture, "legacy")).code).toBe(0);
		try {
			const started = Date.now();
			const proc = Bun.spawn([process.execPath, main, "doctor", "--json"], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe" });
			const timer = setTimeout(() => proc.kill(), 15_000);
			await proc.exited;
			clearTimeout(timer);
			expect(proc.signalCode).toBeNull();
			expect(Date.now() - started).toBeLessThan(15_000);
			const [doctor] = query<{ pid: number }>("select pid from spans where name = 'plug doctor' order by start_us desc limit 1");
			const closed = query<{ server: string }>("select distinct server from logs where pid = ? and event_name = 'plugboard.upstream.closed' order by server", String(doctor?.pid));
			expect(closed.map((c) => c.server)).toEqual(["echo", "echo2", "echo3"]);
		} finally {
			for (const name of ["echo2", "echo3"]) await plug("rm", name);
		}
	}, 40_000);

	it("continues the agent's trace through the bridge and the daemon to the upstream server", async () => {
		const daemon = Bun.spawn([process.execPath, main, "daemon", "run"], { cwd: daemonDir, env, stdout: "ignore", stderr: "pipe" });
		try {
			for (let i = 0; i < 50 && !(await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(100);

			const agentTrace = randomBytes(16).toString("hex");
			const agentSpan = randomBytes(8).toString("hex");
			const client = new McpClient({ name: "traced-agent", version: "1" });
			await client.connect(new StdioTransport({ command: process.execPath, args: [main, "mcp"], env, cwd: daemonDir }));
			const result = await client.callTool("execute", { code: "return (await tools.echo__add({ a: 2, b: 3 })).sum;" }, { meta: { traceparent: `00-${agentTrace}-${agentSpan}-01` } });
			expect(result.content.map((c) => (c.type === "text" ? c.text : "")).join("")).toContain("5");
			await client.close();

			const spans = await eventually(
				() => query<Span>("select * from spans where trace_id = ? order by start_us, seq", agentTrace),
				(rows) => rows.some((s) => s.name === "tools/call add" && s.end_us !== null) && rows.some((s) => s.role === "mcp" && s.end_us !== null),
			);
			const byName = (name: string, role: string) => spans.find((s) => s.name === name && s.role === role);
			const bridge = byName("tools/call execute", "mcp");
			const http = byName("POST /mcp", "daemon");
			const served = byName("tools/call execute", "daemon");
			const execute = byName("codemode execute", "daemon");
			const upstream = byName("tools/call add", "daemon");
			expect(bridge?.parent_span_id).toBe(agentSpan);
			expect(http?.parent_span_id).toBe(bridge?.span_id as string);
			expect(served?.parent_span_id).toBe(http?.span_id as string);
			expect(execute?.parent_span_id).toBe(served?.span_id as string);
			expect(upstream?.parent_span_id).toBe(execute?.span_id as string);
			const lastMeta = JSON.parse((await Bun.file(metaLog).text()).trim().split("\n").at(-1) as string) as { traceparent: string };
			expect(lastMeta.traceparent).toBe(`00-${agentTrace}-${upstream?.span_id}-01`);

			// The app reads the same trace over the daemon's API, by trace id prefix.
			const token = (await Bun.file(join(home, "token")).text()).trim();
			const viaApi = (await (await fetch(`http://127.0.0.1:${port}/api/traces/${agentTrace.slice(0, 12)}`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
				traceId: string;
				spans: { name: string; attributes: Record<string, unknown> }[];
			};
			expect(viaApi.traceId).toBe(agentTrace);
			expect(viaApi.spans.map((s) => s.name)).toContain("codemode execute");
			expect(viaApi.spans.find((s) => s.name === "tools/call add")?.attributes["plugboard.tool.id"]).toBe("echo__add");
		} finally {
			daemon.kill("SIGTERM");
			await daemon.exited;
		}
		// The daemon's lifecycle shows up as events.
		const events = query<{ event_name: string }>("select event_name from logs where role = 'daemon'").map((e) => e.event_name);
		expect(events).toContain("plugboard.daemon.started");
		expect(events).toContain("plugboard.daemon.stopping");
	}, 40_000);
});
