import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, pairs } from "../src/cli/args.ts";
import { ConfigError, ensurePort, loadConfig, PORT_RANGE, parseConfig, pickPort, removeServer, requireConfig, setConfigValue, setPolicyRule, setServer, setServerField } from "../src/config/file.ts";
import { parseDuration, validateConfig } from "../src/config/validate.ts";
import { SecretResolver } from "../src/secrets/resolve.ts";
import { openStateDb } from "../src/state/db.ts";
import { EraCache } from "../src/upstream/era-cache.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "plug-config-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("validateConfig", () => {
	it("accepts pasted mcpServers entries and fills defaults", () => {
		const { config, errors, warnings } = validateConfig({
			mcpServers: {
				linear: { type: "http", url: "https://mcp.linear.app/mcp" },
				fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], disabled: true },
			},
		});
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
		expect(config.servers.linear).toMatchObject({ kind: "http", headers: {}, enabled: true, readOnly: false });
		expect(config.servers.fs).toMatchObject({ kind: "stdio", enabled: false, idleTimeoutMs: 600_000 });
		expect(config.port).toBe(4777);
		expect(config.policy.default).toBe("auto");
	});

	it("reports problems with the server name and field", () => {
		const { errors } = validateConfig({
			servers: {
				"1bad": { url: "https://x" },
				both: { url: "https://x", command: "y" },
				neither: {},
				ftp: { url: "ftp://x" },
				"a-b": { url: "https://a" },
				a_b: { url: "https://b" },
				idle: { command: "x", idleTimeout: "soon" },
			},
			policy: { rules: { "*": "maybe" } },
			port: 80,
		});
		expect(errors.join("\n")).toMatch(/"1bad"/);
		expect(errors.join("\n")).toMatch(/servers\.both needs exactly one/);
		expect(errors.join("\n")).toMatch(/servers\.neither needs exactly one/);
		expect(errors.join("\n")).toMatch(/servers\.ftp\.url/);
		expect(errors.join("\n")).toMatch(/"a-b" and "a_b"/);
		expect(errors.join("\n")).toMatch(/idleTimeout/);
		expect(errors.join("\n")).toMatch(/policy\.rules/);
		expect(errors.join("\n")).toMatch(/port/);
	});

	it("reads tool patterns written with a server's own name as id patterns", () => {
		// Tool ids turn a server's "-" and "." into "_": microsoft-learn's tools are microsoft_learn__…
		const { config, errors } = parseConfig(
			JSON.stringify({ policy: { rules: { "microsoft-learn__*": "deny" } }, tools: { "cloudflare-docs__*": { mask: ["email"] } }, toolkits: { docs: ["aws-knowledge__*", "context7__*"] } }),
		);
		expect(errors).toEqual([]);
		expect(config.policy.rules).toEqual({ "microsoft_learn__*": "deny" });
		expect(Object.keys(config.tools)).toEqual(["cloudflare_docs__*"]);
		expect(config.toolkits.docs).toEqual(["aws_knowledge__*", "context7__*"]);
	});

	it("parses durations", () => {
		expect(parseDuration("10m")).toBe(600_000);
		expect(parseDuration("1.5s")).toBe(1_500);
		expect(parseDuration(250)).toBe(250);
		expect(parseDuration("later")).toBeUndefined();
	});
});

describe("config file", () => {
	it("keeps comments and the mcpServers key when editing", async () => {
		const path = join(dir, "config.jsonc");
		await Bun.write(path, `// my servers\n{\n\t"mcpServers": {\n\t\t// work tracker\n\t\t"linear": { "url": "https://mcp.linear.app/mcp" },\n\t},\n}\n`);
		await setServer(path, "deepwiki", { url: "https://mcp.deepwiki.com/mcp", note: "public" });
		await setPolicyRule(path, "*__delete_*", "ask");
		let text = await Bun.file(path).text();
		expect(text).toContain("// my servers");
		expect(text).toContain("// work tracker");
		expect(text).toContain('"deepwiki"');
		expect(text).not.toContain('"servers"');
		await removeServer(path, "linear");
		text = await Bun.file(path).text();
		expect(text).not.toContain('"linear"');
		const loaded = await loadConfig(path);
		expect(Object.keys(loaded.config.servers)).toEqual(["deepwiki"]);
		expect(loaded.config.policy.rules).toEqual({ "*__delete_*": "ask" });
		expect(((await stat(path)).mode & 0o777).toString(8)).toBe("600");
	});

	it("creates the file from a template and refuses edits that would not validate", async () => {
		const path = join(dir, "new", "config.jsonc");
		await setServer(path, "a", { url: "https://a.example/mcp" });
		expect((await loadConfig(path)).config.servers.a).toBeDefined();
		await expect(setServer(path, "b", { url: "nope" })).rejects.toBeInstanceOf(ConfigError);
		expect((await loadConfig(path)).config.servers.b).toBeUndefined();
	});

	it("keeps every edit when several run at once", async () => {
		const path = join(dir, "busy", "config.jsonc");
		await setServer(path, "a", { url: "https://a.example/mcp" });
		// As when an agent turns off two tools in parallel calls: each edit reads the file and writes it.
		await Promise.all(Array.from({ length: 12 }, (_, i) => setServerField(path, "a", "disabledTools", undefined).then(() => setConfigValue(path, ["toolkits", `kit${i}`], [`a__t${i}`]))));
		expect(Object.keys((await loadConfig(path)).config.toolkits).sort()).toHaveLength(12);
	});

	it("reports syntax errors with a position", () => {
		const loaded = parseConfig('{ "servers": { "a": { "url": } } }');
		expect(loaded.errors[0]).toMatch(/line 1, column/);
	});
});

describe("the port", () => {
	it("is picked at random from the high range the first time, and written down", async () => {
		const path = join(dir, "fresh", "config.jsonc");
		const { config } = await ensurePort(path);
		expect(config.port).toBeGreaterThanOrEqual(PORT_RANGE.min);
		expect(config.port).toBeLessThanOrEqual(PORT_RANGE.max);
		expect((await loadConfig(path)).config.port).toBe(config.port);
		// Then it stays.
		expect((await ensurePort(path)).config.port).toBe(config.port);
		expect((await requireConfig(path)).config.port).toBe(config.port);
	});

	it("is added to a config without one, keeping its comments", async () => {
		const path = join(dir, "config.jsonc");
		await Bun.write(path, '// mine\n{\n\t"servers": { "a": { "url": "https://a.example/mcp" } }\n}\n');
		const { config } = await requireConfig(path);
		const text = await Bun.file(path).text();
		expect(text).toContain("// mine");
		expect(text).toContain(`"port": ${config.port}`);
		expect(config.servers.a).toBeDefined();
	});

	it("is left alone when set, and in a file with errors", async () => {
		const set = join(dir, "set.jsonc");
		await Bun.write(set, '{ "servers": {}, "port": 41234 }');
		expect((await ensurePort(set)).config.port).toBe(41234);
		const broken = join(dir, "broken.jsonc");
		await Bun.write(broken, '{ "servers": { "a": { "url": } } }');
		await ensurePort(broken);
		expect(await Bun.file(broken).text()).toBe('{ "servers": { "a": { "url": } } }');
	});

	it("is a free one", async () => {
		const port = await pickPort();
		const probe = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
		expect(probe.port).toBe(port);
		probe.stop(true);
	});
});

describe("args", () => {
	it("parses flags, repeats, and the -- separator", () => {
		const args = parseArgs(["linear", "--header", "A=1", "--header=B: 2", "--read-only", "-q", "issues", "--", "npx", "-y", "x"], {
			values: ["header", "query"],
			aliases: { q: "query" },
		});
		expect(args.positionals).toEqual(["linear"]);
		expect(args.rest).toEqual(["npx", "-y", "x"]);
		expect(args.booleans.has("read-only")).toBe(true);
		expect(pairs(args, "header")).toEqual({ A: "1", B: "2" });
		expect(args.flags.get("query")).toEqual(["issues"]);
	});
});

describe("SecretResolver", () => {
	it("resolves env and command references, caching command output", async () => {
		const counter = join(dir, "count");
		const resolver = new SecretResolver({ TOKEN: "t0k" }, { PATH: "/usr/bin:/bin" });
		const command = `echo x >> ${counter}; echo secret-value`;
		expect(await resolver.resolve("Bearer ${env:TOKEN}")).toBe("Bearer t0k");
		expect(await resolver.resolve(`\${cmd:${command}}`)).toBe("secret-value");
		expect(await resolver.resolve(`\${cmd:${command}}`)).toBe("secret-value");
		expect((await Bun.file(counter).text()).trim().split("\n")).toHaveLength(1);
		await expect(resolver.resolve("${env:MISSING}")).rejects.toThrow(/MISSING/);
		await expect(resolver.resolve("${cmd:exit 3}")).rejects.toThrow(/exit 3/);
		expect(await resolver.resolve("no references")).toBe("no references");
	});
});

describe("EraCache", () => {
	it("remembers the era per server and forgets it when the address changes", () => {
		const cache = new EraCache(openStateDb(":memory:"));
		const server = { kind: "http", url: "https://a/mcp", headers: {}, readOnly: false, enabled: true } as const;
		expect(cache.mode("a", server)).toBe("auto");
		cache.remember("a", server, "modern", "2026-07-28");
		expect(cache.mode("a", server)).toEqual({ modern: "2026-07-28" });
		expect(cache.mode("a", { ...server, url: "https://b/mcp" })).toBe("auto");
		cache.remember("a", server, "legacy", "2025-11-25");
		expect(cache.mode("a", server)).toBe("legacy");
	});
});
