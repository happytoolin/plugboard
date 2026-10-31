import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StdioTransport } from "@plugboard/mcp";
import { Vault } from "../src/secrets/vault.ts";

/**
 * Server status as people (plug ls) and agents (search) see it, one server in each state: working,
 * missing a secret, never signed in, signed in but expired, and read-only with a write tool.
 */
const daemonDir = join(import.meta.dir, "..");
const main = join(daemonDir, "src", "main.ts");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
const nowhere = "http://127.0.0.1:9/mcp";
let home: string;
let env: Record<string, string>;

async function plug(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemonDir, env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-status-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, OTEL_SDK_DISABLED: "true" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ servers: {} }));
	const add = async (...args: string[]) => expect((await plug(["add", ...args])).code).toBe(0);
	await add("echo", "--", process.execPath, fixture, "modern");
	await add("ro", "--read-only", "--", process.execPath, fixture, "legacy");
	await add("keyed", nowhere, "--header", "x-api-key=${secret:MISSING_KEY}", "--no-connect");
	await add("unsigned", nowhere, "--auth", "oauth", "--no-connect");
	await add("expired", nowhere, "--auth", "oauth", "--no-connect");
	// Signed in once: an access token that expired, and no refresh token to renew it.
	await new Vault(join(home, "vault.enc")).set(
		"oauth:expired",
		JSON.stringify({ tokens: { access_token: "old", token_type: "Bearer", expires_in: 3600 }, tokensExpireAt: Date.now() - 60_000 }),
	);
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("server status", () => {
	it("tells plug ls what works and what to run otherwise, without connecting", async () => {
		const { servers } = JSON.parse((await plug(["ls", "--json"])).out) as { servers: { name: string; status: string; usable: boolean; fix?: string; message?: string }[] };
		const by = Object.fromEntries(servers.map((s) => [s.name, s]));
		expect(by.echo).toMatchObject({ status: "ready", usable: true });
		expect(by.keyed).toMatchObject({ status: "needs-secret", usable: false, fix: "plug secret set MISSING_KEY" });
		expect(by.unsigned).toMatchObject({ status: "needs-auth", usable: false, fix: "plug auth unsigned" });
		expect(by.expired).toMatchObject({ status: "auth-expired", usable: false, message: "the sign-in expired", fix: "plug auth expired" });
	}, 30_000);

	it("tells agents the same in search, and tags tools that would fail", async () => {
		const client = new McpClient({ name: "status-agent", version: "1" });
		await client.connect(new StdioTransport({ command: process.execPath, args: [main, "mcp", "--standalone"], env, cwd: daemonDir }));
		try {
			const overview = text(await client.callTool("search", { query: "" }));
			expect(overview).toContain("- echo: 3 tools");
			expect(overview).toContain("- keyed: UNAVAILABLE, missing secret MISSING_KEY. The user can fix it with: plug secret set MISSING_KEY");
			expect(overview).toContain("- unsigned: UNAVAILABLE, not signed in. The user can fix it with: plug auth unsigned");
			expect(overview).toContain("- expired: UNAVAILABLE, the sign-in expired");
			expect(overview).toContain("- ro: 3 tools. Read-only");

			// An empty query with a server lists that server's tools, not every server.
			const one = text(await client.callTool("search", { query: "", server: "echo" }));
			expect(one).toContain("echo__add");
			expect(one).not.toContain("keyed");

			// On the read-only server, the unmarked tool needs approval, which nobody can give without the daemon; the read-only one runs.
			const hits = text(await client.callTool("search", { query: "echo add", server: "ro" }));
			expect(hits).toMatch(/ro__echo_echo\(.*\) \[blocked: needs approval/);
			expect(hits).toMatch(/ro__add\(.*\): Add two numbers/);
			expect(hits).toContain("will fail if called");
		} finally {
			await client.close();
		}
	}, 30_000);

	it("reloads the servers that use a secret as soon as it is set", async () => {
		const result = await plug(["secret", "set", "MISSING_KEY"], "value-1");
		expect(result.code).toBe(0);
		// The server is unreachable in this test, so the reload fails, but it ran and says why.
		expect(result.out).toContain("keyed:");
		const { servers } = JSON.parse((await plug(["ls", "--json"])).out) as { servers: { name: string; status: string }[] };
		expect(servers.find((s) => s.name === "keyed")?.status).not.toBe("needs-secret");
	}, 30_000);
});
