import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@plugboard/mcp";

/** The daemon over HTTP, the stdio bridge to it, and plug connect, all in a temp home. */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;
let base: string;
let token: string;
let stop: () => Promise<void>;

async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-daemon-"));
	const port = await freePort();
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ port, servers: {} }));
	await plug("add", "echo", "--", process.execPath, fixture, "legacy");
	// Run the daemon in this process, against the temp home.
	process.env.PLUG_HOME = env.PLUG_HOME;
	process.env.PLUG_CONFIG = env.PLUG_CONFIG;
	const { startDaemon } = await import("../src/server/daemon.ts");
	const running = await startDaemon({ configPath: env.PLUG_CONFIG });
	base = `http://127.0.0.1:${running.port}`;
	token = running.token;
	stop = running.stop;
});

afterAll(async () => {
	await stop?.();
	await rm(home, { recursive: true, force: true });
});

describe("daemon HTTP", () => {
	it("answers health without a token and everything else only with it", async () => {
		expect(((await (await fetch(`${base}/api/health`)).json()) as { ok: boolean }).ok).toBe(true);
		expect((await fetch(`${base}/api/status`)).status).toBe(401);
		expect((await fetch(`${base}/api/status`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
		const status = (await (await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` } })).json()) as { servers: { name: string; tools: number }[] };
		expect(status.servers).toEqual([expect.objectContaining({ name: "echo", tools: 3 })]);
	});

	it("rejects requests from other origins", async () => {
		const response = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" } });
		expect(response.status).toBe(403);
	});

	for (const negotiation of ["auto", "legacy"] as const) {
		it(`serves MCP over HTTP (${negotiation} client)`, async () => {
			const client = new McpClient({ name: "http-agent", version: "1", negotiation });
			await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
			expect(client.era).toBe(negotiation === "auto" ? "modern" : "legacy");
			expect((await client.listTools()).map((t) => t.name)).toEqual(["search", "describe", "execute", "call"]);
			const run = await client.callTool("execute", { code: `return (await tools.echo__add({ a: 20, b: 22 })).sum;` });
			expect(text(run)).toContain("42");
			await client.close();
		});
	}
});

describe("plug mcp bridge", () => {
	for (const negotiation of ["auto", "legacy"] as const) {
		it(`relays a stdio client to the daemon (${negotiation} client)`, async () => {
			const client = new McpClient({ name: `bridged-${negotiation}`, version: "1", negotiation });
			await client.connect(new StdioTransport({ command: process.execPath, args: [join(daemon, "src", "main.ts"), "mcp"], env, cwd: daemon }));
			expect(client.era).toBe(negotiation === "auto" ? "modern" : "legacy");
			const called = await client.callTool("call", { tool: "echo__echo", args: { text: "via daemon" } });
			expect(text(called)).toBe("echo: via daemon");
			await client.close();
			// The daemon, not the bridge process, made the call.
			const log = (await (await fetch(`${base}/api/log?limit=5`, { headers: { authorization: `Bearer ${token}` } })).json()) as { client: string }[];
			expect(log.some((entry) => entry.client === `bridged-${negotiation}`)).toBe(true);
		}, 20_000);
	}
});

describe("plug connect", () => {
	it("adds and removes the plugboard entry in a JSON client config, with a backup", async () => {
		const file = join(home, ".cursor", "mcp.json");
		await Bun.write(file, JSON.stringify({ mcpServers: { other: { url: "https://x.example/mcp" } } }, null, 2));
		const connected = await plug("connect", "cursor");
		expect(connected.code).toBe(0);
		const config = JSON.parse(await Bun.file(file).text());
		expect(config.mcpServers.other).toBeDefined();
		expect(config.mcpServers.plugboard.args.at(-1)).toBe("mcp");
		expect(connected.out).toContain("Backup of the previous config");
		await plug("connect", "cursor", "--undo");
		const undone = JSON.parse(await Bun.file(file).text());
		expect(undone.mcpServers.plugboard).toBeUndefined();
		expect(undone.mcpServers.other).toBeDefined();
	});

	it("rejects sign-in for local servers through the daemon", async () => {
		const response = await fetch(`${base}/api/auth/start`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ server: "echo" }) });
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: string }).error).toContain("local server");
	});
});
