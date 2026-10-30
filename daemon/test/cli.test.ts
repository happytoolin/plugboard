import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** End to end: the real CLI against stdio fixture servers, with config and state in a temp dir. */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let config: string;

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], {
		cwd: daemon,
		env: { ...process.env, PLUG_HOME: home, PLUG_CONFIG: config },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-cli-"));
	config = join(home, "config.jsonc");
	// A snapshot up front, so the test does not start a login shell.
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
});

afterAll(async () => {
	await rm(home, { recursive: true, force: true });
});

describe("plug CLI", () => {
	it("adds local servers in both eras and loads their tools", async () => {
		const legacy = await plug("add", "echo", "--note", "test server", "--", process.execPath, fixture, "legacy");
		expect(legacy.err).toBe("");
		expect(legacy.out).toContain("echo: 3 tools");
		const modern = await plug("add", "modern", "--", process.execPath, fixture, "modern");
		expect(modern.out).toContain("modern: 3 tools");

		const ls = JSON.parse((await plug("ls", "--json")).out);
		const byName = Object.fromEntries(ls.servers.map((s: { name: string }) => [s.name, s]));
		expect(byName.echo).toMatchObject({ kind: "stdio", tools: 3, era: "legacy 2025-11-25", note: "test server" });
		expect(byName.modern).toMatchObject({ tools: 3, era: "modern 2026-07-28" });
	});

	it("searches the catalog and calls tools by id", async () => {
		const hits = JSON.parse((await plug("tools", "-q", "echo text", "--json")).out) as { id: string }[];
		expect(hits[0]?.id).toBe("echo__echo");

		const echo = await plug("call", "echo__echo", '{"text":"hi"}');
		expect(echo).toMatchObject({ code: 0, out: "echo: hi\n" });

		const add = JSON.parse((await plug("call", "modern__add", '{"a":2,"b":3}', "--json")).out);
		expect(add.structuredContent).toEqual({ sum: 5 });

		expect((await plug("call", "echo__fail")).code).toBe(1);
		const unknown = await plug("call", "echo__ech");
		expect(unknown.code).toBe(2);
		expect(unknown.err).toContain("Did you mean");
	});

	it("moves literal secrets into the vault", async () => {
		const result = await plug("add", "keyed", "--env", "API_KEY=sk-test-123", "--no-connect", "--", process.execPath, fixture, "legacy");
		expect(result.out).toContain("moved to the vault");
		const text = await Bun.file(config).text();
		expect(text).not.toContain("sk-test-123");
		expect(text).toContain("${secret:keyed-api_key}");
		expect((await plug("secret", "ls")).out).toContain("keyed-api_key");
		await plug("secret", "rm", "keyed-api_key");
		await plug("rm", "keyed");
	});

	it("enforces read-only servers and policy rules on direct calls", async () => {
		await plug("add", "ro", "--read-only", "--", process.execPath, fixture, "legacy");
		const blocked = await plug("call", "ro__echo_echo", '{"text":"x"}');
		expect(blocked.code).toBe(2);
		expect(blocked.err).toContain("ro is read-only");
		// add is annotated readOnlyHint, so it passes.
		expect((await plug("call", "ro__add", '{"a":1,"b":1}')).code).toBe(0);
		await plug("policy", "set", "ro__echo_echo", "allow");
		expect((await plug("call", "ro__echo_echo", '{"text":"x"}')).out).toBe("echo: x\n");
		expect(JSON.parse((await plug("policy", "check", "ro__echo_echo", "--json")).out)).toMatchObject({ level: "allow", reason: 'rule "ro__echo_echo"' });
		await plug("policy", "set", "echo__*", "deny");
		expect((await plug("call", "echo__echo", '{"text":"x"}')).code).toBe(2);
		await plug("policy", "rm", "echo__*");
		await plug("policy", "rm", "ro__echo_echo");
		await plug("rm", "ro");
	});

	it("asks for sign-in without starting an OAuth flow when there are no tokens", async () => {
		const seen: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				const { pathname } = new URL(request.url);
				seen.push(`${request.method} ${pathname}`);
				if (pathname === "/mcp") {
					return new Response("unauthorized", {
						status: 401,
						headers: { "www-authenticate": `Bearer resource_metadata="http://127.0.0.1:${server.port}/.well-known/oauth-protected-resource/mcp"` },
					});
				}
				return Response.json({ authorization_servers: [`http://127.0.0.1:${server.port}`], registration_endpoint: `http://127.0.0.1:${server.port}/register` });
			},
		});
		try {
			const result = await plug("add", "oauthy", `http://127.0.0.1:${server.port}/mcp`, "--auth", "oauth");
			expect(result.out).toContain("plug auth oauthy");
			expect(seen.every((entry) => entry.endsWith(" /mcp"))).toBe(true);
		} finally {
			server.stop(true);
			await plug("rm", "oauthy");
		}
	});

	it("removes a server with its tools", async () => {
		expect((await plug("rm", "modern")).code).toBe(0);
		const ls = JSON.parse((await plug("ls", "--json")).out);
		expect(ls.servers.map((s: { name: string }) => s.name)).toEqual(["echo"]);
		expect(JSON.parse((await plug("tools", "--json")).out).every((t: { server: string }) => t.server === "echo")).toBe(true);
	});

	it("reports usage errors without a stack trace", async () => {
		const result = await plug("add", "dup", "--", process.execPath, fixture);
		expect(result.code).toBe(0);
		const again = await plug("add", "dup", "https://example.com/mcp");
		expect(again.code).toBe(2);
		expect(again.err).toContain('Server "dup" already exists');
	});
});
