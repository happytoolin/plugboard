import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { Vault } from "../src/secrets/vault.ts";
import { openStateDb } from "../src/state/db.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Regression tests for the M2–M4 security review. */
let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "plug-review-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("vault across processes", () => {
	it("never writes a stale copy over newer secrets, and reads what others wrote", async () => {
		const file = join(dir, "vault.enc");
		const daemon = new Vault(file);
		const cli = new Vault(file);
		await daemon.set("oauth:github", "token-1");
		expect(await daemon.get("oauth:github")).toBe("token-1");
		await cli.set("secret:LINEAR_KEY", "lin");
		// The long-lived process sees the new entry without restarting.
		expect(await daemon.get("secret:LINEAR_KEY")).toBe("lin");
		// And its next write keeps it.
		await daemon.set("oauth:github", "token-2");
		expect((await new Vault(file).names()).sort()).toEqual(["oauth:github", "secret:LINEAR_KEY"]);
		// Concurrent writers both land.
		await Promise.all(Array.from({ length: 10 }, (_, i) => new Vault(file).set(`secret:k${i}`, String(i))));
		expect((await new Vault(file).names()).filter((n) => n.startsWith("secret:k"))).toHaveLength(10);
	});
});

describe("vault key", () => {
	it("is created once when many vaults start at the same time with no key yet", async () => {
		// Its own keychain item, so the key the other tests share is never touched.
		const previous = process.env.PLUG_KEYCHAIN_SERVICE;
		process.env.PLUG_KEYCHAIN_SERVICE = "dev.plugboard.test.race";
		const drop = () => Bun.spawnSync(["/usr/bin/security", "delete-generic-password", "-s", "dev.plugboard.test.race", "-a", "vault-key"], { stdout: "ignore", stderr: "ignore" });
		drop();
		try {
			const file = join(dir, "race.enc");
			// Separate instances behave like separate processes: each loads the key on its own.
			await Promise.all(Array.from({ length: 8 }, (_, i) => new Vault(file).set(`secret:r${i}`, String(i))));
			// Every write used the same key, so a fresh reader can open all of them.
			const reader = new Vault(file);
			expect((await reader.names()).filter((n) => n.startsWith("secret:r"))).toHaveLength(8);
			expect(await reader.get("secret:r3")).toBe("3");
		} finally {
			drop();
			process.env.PLUG_KEYCHAIN_SERVICE = previous;
		}
	}, 30_000);
});

describe("daemon discovery", () => {
	it("does not trust a process on the port that cannot prove it holds the token", async () => {
		const seen: (string | null)[] = [];
		const impostor = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				seen.push(request.headers.get("authorization"));
				return Response.json({ ok: true });
			},
		});
		const home = join(dir, "impostor");
		const config = join(home, "config.jsonc");
		await Bun.write(config, JSON.stringify({ port: impostor.port, servers: {} }));
		await Bun.write(join(home, "token"), "REAL-TOKEN\n");
		const previous = process.env.PLUG_HOME;
		process.env.PLUG_HOME = home;
		try {
			const { findDaemon } = await import("../src/cli/daemon-client.ts");
			expect(await findDaemon(config)).toBeUndefined();
			expect(seen.every((header) => header === null)).toBe(true);
		} finally {
			process.env.PLUG_HOME = previous;
			impostor.stop(true);
		}
	});
});

describe("code mode limits", () => {
	function runner(tool: () => Promise<unknown>, codemode = {}) {
		const db = openStateDb(":memory:");
		const catalog = new Catalog(db);
		catalog.replaceServerTools("s", [{ name: "write", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }], { fetchedAt: Date.now() });
		const calls: string[] = [];
		const pool = {
			get: () => ({
				callTool: async (name: string) => {
					calls.push(name);
					return { content: [{ type: "text", text: String(await tool()) }] };
				},
			}),
		} as unknown as UpstreamPool;
		const { config } = validateConfig({ servers: { s: { command: "x" } }, codemode });
		return { calls, runner: new CodeRunner({ catalog, pool, config: () => config, log: new ExecutionLog(db), shapes: new ShapeStore(db) }) };
	}

	it("does not run a script that was cancelled while it waited for a slot", async () => {
		let release!: () => void;
		const gate = new Promise((resolve) => (release = () => resolve("done")));
		const { runner: r, calls } = runner(() => gate);
		const busy = Array.from({ length: 4 }, () => r.execute("return await tools.s__write({});", { client: "t" }));
		await Bun.sleep(100);
		const controller = new AbortController();
		const queued = r.execute("return await tools.s__write({});", { client: "t", signal: controller.signal });
		controller.abort();
		release();
		const outcome = await queued;
		await Promise.all(busy);
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain("cancelled before it started");
		expect(calls).toHaveLength(4);
	});

	it("lets a script tighten the limits but not raise them", async () => {
		const { runner: r } = runner(async () => "x", { maxOutputTokens: 20 });
		const outcome = await r.execute('// @options: {"max_output_tokens": 100000}\nreturn "y".repeat(5000);', { client: "t" });
		expect(outcome.text).toContain("tokens truncated");
		expect(outcome.text.length).toBeLessThan(1000);
	});
});

describe("plug add keeps secrets out of the config", () => {
	it("moves secrets from pasted JSON and from URL query parameters", async () => {
		const home = join(dir, "add");
		const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc") };
		const main = join(import.meta.dir, "..", "src", "main.ts");
		const run = (...args: string[]) => Bun.spawnSync([process.execPath, main, ...args], { env, stdout: "pipe", stderr: "pipe" });
		run("add", "gh", "--no-connect", "--json", JSON.stringify({ command: "npx", args: ["x"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secret123" } }));
		run("add", "keyed", "https://api.example.com/mcp?region=eu&api_key=sk_live_456", "--no-connect");
		const text = await Bun.file(env.PLUG_CONFIG as string).text();
		expect(text).not.toContain("ghp_secret123");
		expect(text).not.toContain("sk_live_456");
		expect(text).toContain("${secret:gh-github_personal_access_token}");
		expect(text).toContain("region=eu&api_key=${secret:keyed-api_key}");
		const loaded = validateConfig(JSON.parse(text.replace(/^\/\/.*$/gm, "")));
		expect(loaded.errors).toEqual([]);
	});

	it("refuses references in the host part of a URL", () => {
		expect(validateConfig({ servers: { a: { url: "https://${secret:host}/mcp" } } }).errors.join()).toContain("only after the host");
	});
});
