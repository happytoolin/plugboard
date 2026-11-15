import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { looserPrompt } from "../src/manage/changes.ts";
import { fireEvent, HealthEvents, renderPrompt } from "../src/server/events.ts";
import { openStateDb } from "../src/state/db.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Toolkits, the user's own prompts, and event commands (PLAN.md §15a, part 4). */

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "plug-extras-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const CONFIG = {
	servers: { datadog: { command: "x" }, vercel: { command: "x" }, linear: { command: "x" } },
	toolkits: { oncall: ["datadog__*", "vercel__get_runtime_logs"] },
};

function setup() {
	const db = openStateDb(":memory:");
	const catalog = new Catalog(db);
	catalog.replaceServerTools("datadog", [{ name: "search_logs", inputSchema: { type: "object" } }, { name: "list_monitors", inputSchema: { type: "object" } }], { fetchedAt: Date.now() });
	catalog.replaceServerTools("vercel", [{ name: "get_runtime_logs", inputSchema: { type: "object" } }, { name: "delete_project", inputSchema: { type: "object" } }], { fetchedAt: Date.now() });
	catalog.replaceServerTools("linear", [{ name: "list_issues", inputSchema: { type: "object" } }], { fetchedAt: Date.now() });
	const loaded = validateConfig(CONFIG);
	expect(loaded.errors).toEqual([]);
	const db2 = openStateDb(":memory:");
	const runner = new CodeRunner({ catalog, pool: { get: () => undefined } as unknown as UpstreamPool, config: () => loaded.config, log: new ExecutionLog(db2), shapes: new ShapeStore(db2) });
	return { runner, catalog, config: loaded.config };
}

describe("the activity log", () => {
	it("pages back through older runs and counts a day for the overview", () => {
		const log = new ExecutionLog(openStateDb(":memory:"));
		const since = Date.now() - 4 * 3_600_000;
		const run = (id: string, at: number, client: string, calls: { id: string; ok: boolean; ms: number }[], ok = true) =>
			log.add({ id, kind: "execute", client, code: "x", ok, calls, startedAt: since + at, durationMs: 1, outputPreview: "" });
		run("a", 0, "claude-code", [{ id: "dd__logs", ok: true, ms: 900 }, { id: "dd__logs", ok: false, ms: 1100 }]);
		run("b", 3_600_000 + 5, "claude-code", [{ id: "vc__get", ok: true, ms: 5000 }]);
		run("c", 7_200_000 + 5, "cli", [{ id: "ln__list", ok: true, ms: 20 }], false);
		run("old", -5, "cli", [{ id: "vc__get", ok: true, ms: 1 }]);
		expect(log.recent(2).map((r) => r.id)).toEqual(["c", "b"]);
		expect(log.recent(2, since + 3_600_000 + 5).map((r) => r.id)).toEqual(["a", "old"]);
		const stats = log.stats(since, since + 3 * 3_600_000);
		expect(stats).toMatchObject({ runs: 3, failedRuns: 1, calls: 4, failedCalls: 1, hourly: [1, 1, 1] });
		expect(stats.agents).toEqual([{ client: "claude-code", runs: 2 }, { client: "cli", runs: 1 }]);
		// vc__get is slower, but called once: a tool called twice ranks first.
		expect(stats.slowest).toEqual({ tool: "dd__logs", avgMs: 1000, calls: 2 });
		// Runs a (a failed call) and c (failed) count as failing in their hours.
		expect(stats.failedHourly).toEqual([1, 0, 1]);
		expect(stats.tools).toEqual([
			{ tool: "dd__logs", calls: 2, failedCalls: 1, avgMs: 1000 },
			{ tool: "ln__list", calls: 1, failedCalls: 0, avgMs: 20 },
			{ tool: "vc__get", calls: 1, failedCalls: 0, avgMs: 5000 },
		]);
		// The three hours before: only "old".
		expect(stats.previous).toEqual({ runs: 1, failedRuns: 0, calls: 1, failedCalls: 0 });
		// No run recorded its reply sizes.
		expect(stats.savings).toEqual({ runs: 0, sentBytes: 0, readChars: 0, keptOut: 0, caught: 0 });
		expect(stats.usedTools).toEqual(["dd__logs", "ln__list", "vc__get"]);
		expect(stats.usage).toEqual([{ tool: "dd__logs", calls: 2, failedCalls: 1 }, { tool: "ln__list", calls: 1, failedCalls: 0 }, { tool: "vc__get", calls: 1, failedCalls: 0 }]);
	});

	it("counts what stayed out of the agent's context, and the calls caught before sending", () => {
		const log = new ExecutionLog(openStateDb(":memory:"));
		const at = Date.now() - 60_000;
		log.add({ id: "s", kind: "execute", client: "c", code: "x", ok: true, calls: [{ id: "a__b", ok: true, ms: 1, bytes: 40_000 }, { id: "a__b", ok: true, ms: 1, bytes: 1_000 }], startedAt: at, durationMs: 1, outputPreview: "", outputChars: 3_000 });
		// A direct call handed back whole: read more than sent (formatting) counts as nothing kept out.
		log.add({ id: "d", kind: "call", client: "c", code: "x", ok: true, calls: [{ id: "a__b", ok: true, ms: 1, bytes: 500 }], startedAt: at, durationMs: 1, outputPreview: "", outputChars: 520 });
		log.add({ id: "n", kind: "execute", client: "c", code: "x", ok: false, calls: [{ id: "a__b", ok: false, ms: 0, error: 'Not sent: tools.a.b: "limit" should be a number' }], startedAt: at, durationMs: 1, outputPreview: "", outputChars: 10 });
		expect(log.stats(at - 1).savings).toEqual({ runs: 2, sentBytes: 41_500, readChars: 3_520, keptOut: 38_000, caught: 1 });
	});
});

describe("runs in progress", () => {
	it("list each run and its calls in flight until they end, and wake a waiting poll", async () => {
		const { LiveRuns } = await import("../src/codemode/live.ts");
		const live = new LiveRuns();
		const first = live.snapshot();
		const woke = live.wait(first.version, 5_000);
		live.start("x1", "execute", "claude-code");
		expect((await woke).runs.map((run) => run.id)).toEqual(["x1"]);
		const end = live.call("x1", "vercel__get_runtime_logs");
		expect(live.snapshot().runs[0]?.calls.map((call) => call.tool)).toEqual(["vercel__get_runtime_logs"]);
		end(false);
		expect(live.snapshot().runs[0]).toMatchObject({ done: 1, failed: 1, calls: [] });
		live.end("x1");
		expect(live.snapshot().runs).toEqual([]);
		// An unknown run's call is a no-op.
		live.call("nope", "t")(true);
	});
});

describe("toolkits", () => {
	it("work where a server name does in search, and show in the overview", async () => {
		const { runner } = setup();
		const listed = await runner.search("", { server: "oncall" });
		expect(listed).toContain("Toolkit oncall: datadog__*, vercel__get_runtime_logs.");
		expect(listed).toContain("vercel__get_runtime_logs");
		expect(listed).not.toContain("delete_project");
		expect(await runner.search("logs", { server: "oncall" })).not.toContain("linear__");
		expect(await runner.search("", {})).toContain("Toolkits (tools grouped across servers): oncall (datadog__*, vercel__get_runtime_logs)");
		expect(await runner.search("", { server: "nothing" })).toContain('No server or toolkit named "nothing"');
	});
});

describe("prompts of the user's own", () => {
	it("fill in their arguments, and need the required ones", () => {
		expect(renderPrompt("Triage {{service}} since {{ since }}.", [{ name: "service", required: true }, { name: "since", required: false }], { service: "api" })).toBe("Triage api since .");
		expect(() => renderPrompt("{{service}}", [{ name: "service", required: true }], {})).toThrow("This prompt needs service");
		expect(validateConfig({ prompts: { review: { text: "x" } } }).errors.join()).toContain("not be review or improve");
		const { config } = setup();
		expect(looserPrompt("triage", { text: "Do it" }, config)[0]).toContain("adds the prompt /triage");
		expect(looserPrompt("triage", null, config)).toEqual([]);
	});

	it("are offered to agents over MCP, even without the daemon", async () => {
		const home = join(dir, "prompts");
		const config = join(home, "config.jsonc");
		await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
		await Bun.write(config, JSON.stringify({ servers: {}, prompts: { triage: { description: "Triage a service", arguments: [{ name: "service", required: true }], text: "Look at {{service}}'s errors in the last hour." } } }));
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: config, OTEL_SDK_DISABLED: "true" };
		const client = new McpClient({ name: "prompt-agent", version: "1" });
		await client.connect(new StdioTransport({ command: process.execPath, args: [join(import.meta.dir, "..", "src", "main.ts"), "mcp", "--standalone"], env, cwd: join(import.meta.dir, "..") }));
		try {
			const listed = await client.request<{ prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] }>("prompts/list", {});
			expect(listed.prompts).toEqual([{ name: "triage", description: "Triage a service", arguments: [{ name: "service", required: true }] }] as never);
			const got = await client.request<{ messages: { content: { text: string } }[] }>("prompts/get", { name: "triage", arguments: { service: "api" } });
			expect(got.messages[0]?.content.text).toBe("Look at api's errors in the last hour.");
		} finally {
			await client.close();
		}
	}, 30_000);
});

describe("event commands", () => {
	it("run the user's command with the event's data", async () => {
		const out = join(dir, "event.txt");
		const { config } = validateConfig({ events: { "approval.waiting": `printf '%s|%s|' "$PLUG_EVENT" "$PLUG_TOOL" > ${JSON.stringify(out)}; cat >> ${JSON.stringify(out)}` } });
		expect(await fireEvent(config, "approval.waiting", { tool: "vercel__delete_project", client: "codex", message: "codex wants it" })).toBe(0);
		const written = await Bun.file(out).text();
		expect(written).toStartWith("approval.waiting|vercel__delete_project|{");
		expect(JSON.parse(written.split("|")[2] as string)).toMatchObject({ event: "approval.waiting", tool: "vercel__delete_project", client: "codex" });
		expect(await fireEvent(config, "server.down", { server: "x" })).toBeUndefined();
		expect(validateConfig({ events: { "server.exploded": "true" } }).errors.join()).toContain("events are approval.waiting");
	});

	it("say a server went down or came back once per change", () => {
		const fired: string[] = [];
		const health = new HealthEvents((name, data) => fired.push(`${name} ${data.server}`));
		for (const state of ["sleeping", "ok", "error", "error", "needs-auth", "ok", "ok"]) health.update("linear", state);
		expect(fired).toEqual(["server.down linear", "server.up linear"]);
	});

	it("can be tested from the shell, and agents have no tool for them", async () => {
		const home = join(dir, "cli");
		const config = join(home, "config.jsonc");
		await Bun.write(config, JSON.stringify({ servers: {} }));
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: config, OTEL_SDK_DISABLED: "true", NO_COLOR: "1" };
		const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), ...args], { env, stdout: "pipe", stderr: "pipe" });
		expect(run("event", "set", "server.down", `echo "$PLUG_SERVER" > ${JSON.stringify(join(home, "down.txt"))}`).exitCode).toBe(0);
		expect(run("event", "test", "server.down").exitCode).toBe(0);
		expect((await Bun.file(join(home, "down.txt")).text()).trim()).toBe("example");
		expect(run("toolkit", "set", "oncall", "datadog__*").exitCode).toBe(0);
		expect(run("toolkit").stdout.toString()).toContain("oncall  datadog__*");
		const { BUILTIN_TOOLS } = await import("../src/manage/builtin.ts");
		expect(BUILTIN_TOOLS.map((tool) => tool.name).filter((name) => /event/.test(name))).toEqual([]);
	});
});
