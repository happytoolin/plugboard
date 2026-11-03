import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner, type Scope } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { looserPrompt, looserToolkit } from "../src/manage/changes.ts";
import { profileHides } from "../src/policy/policy.ts";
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
	profiles: { pager: { toolkits: ["oncall"] } },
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
	});
});

describe("toolkits", () => {
	it("limit a profile to their tools, across servers", () => {
		const { config, catalog } = setup();
		const profile = config.profiles.pager as Scope["profile"];
		expect(profile.onlyTools).toEqual(["datadog__*", "vercel__get_runtime_logs"]);
		const seen = catalog.tools().filter((tool) => !profileHides(profile, tool)).map((tool) => tool.id);
		expect(seen.sort()).toEqual(["datadog__list_monitors", "datadog__search_logs", "vercel__get_runtime_logs"]);
		expect(validateConfig({ ...CONFIG, profiles: { x: { toolkits: ["nope"] } } }).errors.join()).toContain('"nope", which is not a toolkit');
	});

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

	it("ask the user when an agent widens a toolkit a profile uses", () => {
		const { config } = setup();
		expect(looserToolkit("oncall", ["datadog__*", "vercel__get_runtime_logs", "linear__*"], config)[0]).toContain("adds linear__* to toolkit oncall, so profile pager can use it");
		expect(looserToolkit("oncall", ["datadog__*"], config)).toEqual([]);
		expect(looserToolkit("unused", ["linear__*"], config)).toEqual([]);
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
