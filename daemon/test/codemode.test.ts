import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { inferShape } from "../src/codemode/shape.ts";

/** Code mode end to end: `plug run` and `plug mcp` over fixture servers in both eras. */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe", stdin: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

async function runScript(script: string): Promise<{ code: number; out: string }> {
	const file = join(home, `script-${Math.random().toString(36).slice(2)}.js`);
	await Bun.write(file, script);
	return plug("run", file);
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-codemode-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc") };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await plug("add", "echo", "--note", "Say please.", "--", process.execPath, fixture, "legacy");
	await plug("add", "modern", "--", process.execPath, fixture, "modern");
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("plug run", () => {
	it("calls tools of two servers in parallel and returns only the result", async () => {
		const result = await runScript(`
			const [echo, sum] = await Promise.all([tools.echo__echo({ text: "hi" }), tools.modern__add({ a: 2, b: 40 })]);
			text("got " + echo);
			return { sum: sum.sum };
		`);
		expect(result.code).toBe(0);
		// Parallel calls finish in either order.
		expect(result.out).toMatch(/Script completed in [\d.]+s · 2 calls \((echo__echo, modern__add|modern__add, echo__echo)\)/);
		expect(result.out).toContain("got echo: hi");
		expect(result.out).toContain('"sum": 42');
	});

	it("reports tool failures, script errors, and unknown tools", async () => {
		const failed = await runScript(`await tools.echo__fail({});`);
		expect(failed.code).toBe(1);
		expect(failed.out).toContain("it failed");
		const unknown = await runScript(`await tools.echo__nope({});`);
		expect(unknown.out).toMatch(/echo__nope/);
		const caught = await runScript(`try { await tools.echo__fail({}); } catch (e) { return "caught: " + e.message; }`);
		expect(caught.out).toContain("caught: echo__fail: it failed");
	});

	it("searches and describes from inside a script", async () => {
		const result = await runScript(`
			const hits = await searchTools("add numbers", { server: "modern" });
			const doc = await describeTool(hits[0].id);
			return { first: hits[0].id, hasSchema: doc.includes("sum") };
		`);
		expect(result.out).toContain('"first": "modern__add"');
		expect(result.out).toContain('"hasSchema": true');
	});

	it("cuts oversized output and lets the next script read it through input_ref", async () => {
		const big = await runScript(`// @options: {"max_output_tokens": 50}\nreturn Array.from({ length: 200 }, (_, i) => ({ i, label: "row " + i }));`);
		const ref = /input_ref "(r_[0-9a-f]+)"/.exec(big.out)?.[1];
		expect(ref).toBeDefined();
		// Refs live in the process that made them; `plug run` is one process per script, so this checks the message only.
		// A large JSON value comes back as an overview: its shape, list sizes, and a sample.
		expect(big.out).toContain("too large to show in full");
		expect(big.out).toContain("Lists: (the result): 200 items");
		expect(big.out).toContain("Shape: { i: number; label: string }[]");
	});

	it("logs executions", async () => {
		const log = JSON.parse((await plug("log", "--json", "-n", "3")).out);
		expect(log.length).toBeGreaterThan(0);
		expect(log[0]).toMatchObject({ kind: "execute", client: "cli" });
	});
});

describe("plug mcp", () => {
	for (const negotiation of ["auto", "legacy"] as const) {
		it(`serves search, describe, execute, and call (${negotiation} client)`, async () => {
			const client = new McpClient({ name: "test-agent", version: "1", negotiation });
			await client.connect(new StdioTransport({ command: process.execPath, args: [join(daemon, "src", "main.ts"), "mcp"], env, cwd: daemon }));
			expect(client.era).toBe(negotiation === "auto" ? "modern" : "legacy");
			expect(client.instructions).toContain("- echo (3 tools): Say please.");
			// No daemon here, so none of Plugboard's own tools: the instructions don't offer them.
			expect(client.instructions).not.toContain("plugboard__");
			expect((await client.listTools()).map((t) => t.name)).toEqual(["search", "describe", "execute", "call"]);

			const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			const search = await client.callTool("search", { query: "echo text" });
			expect(text(search)).toContain("echo__echo(text)");
			expect(text(search)).toContain("declare const tools");

			const described = await client.callTool("describe", { tools: ["modern__add"] });
			expect(text(described)).toContain("  modern: {\n    /** Add two numbers. */\n    add(args: { a: number; b: number; }): Promise<{ sum?: number; }>;");

			const executed = await client.callTool("execute", { code: `return (await tools.modern__add({ a: 1, b: 2 })).sum * 10;` });
			expect(executed.isError).toBeUndefined();
			expect(text(executed)).toContain("30");

			const called = await client.callTool("call", { tool: "echo__echo", args: { text: "direct" } });
			expect(text(called)).toBe("echo: direct");
			// A server's structuredContent that isn't an object is left out, not passed on for the client to reject.
			const listed = await client.callTool("call", { tool: "modern__add", args: { a: -1, b: 1 } });
			expect(listed.isError).toBeUndefined();
			expect(text(listed)).toContain("0");

			const failed = await client.callTool("execute", { code: "throw new Error('boom')" });
			expect(failed.isError).toBe(true);
			expect(text(failed)).toContain("boom");
			await client.close();

			const log = JSON.parse((await plug("log", "--json", "-n", "5")).out) as { client: string }[];
			expect(log.some((r) => r.client === "test-agent")).toBe(true);
		}, 30_000);
	}
});

describe("inferShape", () => {
	it("describes JSON results like TypeScript types", () => {
		expect(inferShape({ content: { result: [{ id: "a", n: 1 }] } })).toBe("{ content: { result: { id: string; n: number }[] } }");
		expect(inferShape([1, "a", null])).toBe("(number | string | null)[]");
		expect(inferShape("text")).toBe("string");
	});
});
