import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { parseConfig } from "../src/config/file.ts";

/** Turning servers and tools off and on, as people do it (plug) and as agents then see it (MCP). */
const daemonDir = join(import.meta.dir, "..");
const main = join(daemonDir, "src", "main.ts");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const config = async () => parseConfig(await Bun.file(env.PLUG_CONFIG as string).text()).config;
const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/** One agent session over stdio, standalone (no daemon in this test). */
async function agent<T>(use: (client: McpClient) => Promise<T>): Promise<T> {
	const client = new McpClient({ name: "controls-agent", version: "1" });
	await client.connect(new StdioTransport({ command: process.execPath, args: [main, "mcp", "--standalone"], env, cwd: daemonDir }));
	try {
		return await use(client);
	} finally {
		await client.close();
	}
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-controls-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, OTEL_SDK_DISABLED: "true" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ servers: {} }));
	expect((await plug("add", "echo", "--", process.execPath, fixture, "modern")).code).toBe(0);
	expect((await plug("add", "other", "--", process.execPath, fixture, "legacy")).code).toBe(0);
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("turning things off", () => {
	it("turns a whole server off and on; agents stop seeing it", async () => {
		expect((await plug("disable", "other")).code).toBe(0);
		expect((await config()).servers.other?.enabled).toBe(false);
		await agent(async (client) => {
			const overview = text(await client.callTool("search", { query: "" }));
			expect(overview).toContain("- echo:");
			expect(overview).not.toContain("- other:");
			expect(text(await client.callTool("search", { query: "echo text" }))).not.toContain("other__");
		});
		expect((await plug("enable", "other")).code).toBe(0);
		expect((await config()).servers.other?.enabled).toBe(true);
	}, 30_000);

	it("hides a turned-off tool from search, describe, call, and scripts", async () => {
		// The tool is named echo_echo upstream; its id drops the repeated server name.
		const off = await plug("tools", "off", "echo__echo");
		expect(off.code).toBe(0);
		expect((await config()).servers.echo?.disabledTools).toEqual(["echo_echo"]);
		await agent(async (client) => {
			const hits = text(await client.callTool("search", { query: "echo text", server: "echo" }));
			expect(hits).not.toContain("echo__echo(");
			expect(text(await client.callTool("search", { query: "" }))).toContain("- echo: 2 tools (the user turned 1 off)");
			expect(text(await client.callTool("describe", { tools: ["echo__echo"] }))).toContain("Unknown tool echo__echo");
			const called = await client.callTool("call", { tool: "echo__echo", args: { text: "x" } });
			expect(called.isError).toBe(true);
			// In a script it does not exist, and the list of what does leaves it out.
			const script = text(await client.callTool("execute", { code: "return typeof tools.echo__echo" }));
			expect(script).toContain("tools.echo__echo does not exist");
			expect(script).not.toMatch(/Available:[^\n]*(?:^|[ ,])echo__echo(?:[,.\s]|$)/);
			// The rest of the server still works.
			expect(text(await client.callTool("call", { tool: "echo__add", args: { a: 1, b: 2 } }))).toContain("3");
		});
		// plug call (the CLI path) refuses it too.
		expect((await plug("call", "echo__echo", '{"text":"x"}')).code).not.toBe(0);
		expect((await plug("tools", "on", "echo__echo")).code).toBe(0);
		expect((await config()).servers.echo?.disabledTools).toEqual([]);
	}, 30_000);

	it("says when a broader pattern still hides a tool turned back on", async () => {
		expect((await plug("tools", "off", "echo__*")).code).toBe(0);
		const on = await plug("tools", "on", "echo__add");
		expect(on.out).toContain("still off");
		expect(on.out).toContain("echo__*");
		expect((await plug("tools", "on", "echo__*")).code).toBe(0);
		expect((await config()).servers.echo?.disabledTools).toEqual([]);
	}, 30_000);

	it("edits a note and read-only, and sets the default policy", async () => {
		expect((await plug("edit", "echo", "--note", "Work account", "--read-only")).code).toBe(0);
		let current = await config();
		expect(current.servers.echo).toMatchObject({ note: "Work account", readOnly: true });
		expect((await plug("edit", "echo", "--no-note", "--writable")).code).toBe(0);
		current = await config();
		expect(current.servers.echo?.note).toBeUndefined();
		expect(current.servers.echo?.readOnly).toBe(false);
		expect((await plug("policy", "default", "ask")).code).toBe(0);
		expect((await config()).policy.default).toBe("ask");
		expect((await plug("policy", "default", "sometimes")).code).toBe(2);
		expect((await plug("policy", "default", "auto")).code).toBe(0);
	}, 30_000);
});
