import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CallToolResult, McpClient, StdioTransport } from "@plugboard/mcp";
import { Catalog } from "../src/catalog/catalog.ts";
import { ExecutionLog } from "../src/codemode/log.ts";
import { CodeRunner, type Scope } from "../src/codemode/runner.ts";
import { ShapeStore } from "../src/codemode/shape.ts";
import { validateConfig } from "../src/config/validate.ts";
import { decide, profileHides } from "../src/policy/policy.ts";
import { profileFromRequest, serverInstructions } from "../src/server/mcp.ts";
import { openStateDb } from "../src/state/db.ts";
import type { UpstreamPool } from "../src/upstream/pool.ts";

/** Profiles: what each agent connection sees and may call (PLAN.md §15a). */

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const CONFIG = {
	servers: { linear: { command: "x" }, vercel: { command: "x" } },
	profiles: {
		desktop: { note: "Claude Desktop.", servers: ["linear"], readOnly: true, maxOutputTokens: 50 },
		codex: { hideTools: ["vercel__delete_*"], policy: { "linear__*": "ask", "vercel__list_*": "allow" } },
	},
};

function setup() {
	const db = openStateDb(":memory:");
	const catalog = new Catalog(db);
	catalog.replaceServerTools(
		"linear",
		[
			{ name: "list_issues", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "save_issue", inputSchema: { type: "object" } },
		],
		{ fetchedAt: Date.now() },
	);
	catalog.replaceServerTools(
		"vercel",
		[
			{ name: "list_projects", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "delete_project", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
		],
		{ fetchedAt: Date.now() },
	);
	const sent: string[] = [];
	const pool = { get: () => ({ callTool: async (name: string) => (sent.push(name), json({ items: Array.from({ length: 100 }, (_, i) => ({ i, text: "lorem ipsum dolor" })) })) }) } as unknown as UpstreamPool;
	const { config, errors } = validateConfig(CONFIG);
	expect(errors).toEqual([]);
	const runner = new CodeRunner({ catalog, pool, config: () => config, log: new ExecutionLog(db), shapes: new ShapeStore(db) });
	const scope = (name: string): Scope => ({ name, profile: config.profiles[name] as Scope["profile"] });
	return { runner, catalog, config, sent, scope, tool: (id: string) => catalog.get(id) as NonNullable<ReturnType<Catalog["get"]>> };
}

describe("profile settings", () => {
	it("checks profiles and warns about servers that don't exist", () => {
		const { config, errors, warnings } = validateConfig({ ...CONFIG, profiles: { ...CONFIG.profiles, typo: { servers: ["linaer"] }, "1bad": {}, odd: { readOnly: "yes", policy: { x: "maybe" } } } });
		expect(config.profiles.desktop).toEqual({ note: "Claude Desktop.", servers: ["linear"], hideTools: [], readOnly: true, policy: {}, maxOutputTokens: 50, tools: {} });
		expect(warnings.join("\n")).toContain('profiles.typo.servers names "linaer"');
		expect(errors.join("\n")).toContain('Profile name "1bad"');
		expect(errors.join("\n")).toContain("profiles.odd.readOnly must be true or false");
		expect(errors.join("\n")).toContain('profiles.odd.policy["x"]');
	});

	it("reads the profile from a header or ?profile=", () => {
		expect(profileFromRequest(new Request("http://127.0.0.1/mcp", { headers: { "x-plugboard-profile": "desktop" } }))).toBe("desktop");
		expect(profileFromRequest(new Request("http://127.0.0.1/mcp/abc?profile=codex"))).toBe("codex");
		expect(profileFromRequest(new Request("http://127.0.0.1/mcp"))).toBeUndefined();
	});
});

describe("what a profile sees and may call", () => {
	it("hides servers and tools, and only tightens the policy", () => {
		const { config, scope, tool } = setup();
		expect(profileHides(scope("desktop").profile, tool("vercel__list_projects"))).toBe(true);
		expect(profileHides(scope("codex").profile, tool("vercel__delete_project"))).toBe(true);
		expect(profileHides(scope("codex").profile, { server: "plugboard", id: "plugboard__list_servers" })).toBe(false);
		// The stricter of the global and the profile decision wins: a profile can only tighten.
		expect(decide(config, tool("linear__list_issues"), scope("codex")).level).toBe("ask");
		expect(decide(config, tool("linear__save_issue"), scope("desktop"))).toMatchObject({ level: "ask", reason: "profile desktop is read-only, and linear__save_issue is not marked read-only" });
		expect(decide(config, tool("linear__list_issues"), scope("desktop")).level).toBe("allow");
		expect(decide(config, tool("linear__save_issue")).level).toBe("allow");
	});

	it("shows only the profile's servers in search and scripts, and refuses hidden tools", async () => {
		const { runner, scope, sent, tool } = setup();
		const overview = await runner.search("", { scope: scope("desktop") });
		expect(overview).toContain("- linear:");
		expect(overview).not.toContain("vercel");
		expect(await runner.search("projects", { scope: scope("desktop") })).not.toContain("vercel__");
		expect(await runner.search("", { server: "vercel", scope: scope("desktop") })).toContain('No server or toolkit named "vercel"');
		const script = await runner.execute("return await tools.vercel.list_projects({})", { client: "agent", scope: scope("desktop") });
		expect(script.ok).toBe(false);
		await expect(runner.callForAgent(tool("vercel__delete_project"), {}, { client: "agent", scope: scope("codex") })).rejects.toThrow("profile codex does not include it");
		expect(sent).toHaveLength(0);
		// Without a profile, everything is there as before.
		expect((await runner.execute("return (await tools.vercel.list_projects({})).items.length", { client: "agent" })).text).toContain("100");
	});

	it("never names a hidden tool, even as a guess", () => {
		const { runner, scope } = setup();
		const described = runner.describe(["vercel__delete"], scope("codex"));
		expect(described).toContain("Unknown tool vercel__delete");
		expect(described).not.toContain("vercel__delete_project");
	});

	it("keeps a hidden recipe out of scripts", async () => {
		const { runner, catalog, config } = setup();
		const dir = await mkdtemp(join(tmpdir(), "plug-profile-recipes-"));
		const { Improvements } = await import("../src/improve/store.ts");
		const improvements = new Improvements(join(dir, "improvements.json"));
		const lookup = { exists: (id: string) => catalog.get(id) !== undefined, hash: () => undefined };
		const recipe = await improvements.propose({ kind: "recipe", name: "wipe", description: "d", code: "return await tools.vercel__list_projects({})" }, "a", lookup);
		await improvements.approve(recipe.id, lookup);
		const db = openStateDb(":memory:");
		const withRecipes = new CodeRunner({ catalog, pool: { get: () => ({ callTool: async () => json({ ok: 1 }) }) } as unknown as UpstreamPool, config: () => config, log: new ExecutionLog(db), shapes: new ShapeStore(db), improvements });
		const hidden: Scope = { name: "nowipe", profile: { ...(config.profiles.codex as Scope["profile"]), hideTools: ["recipes__wipe"] } };
		expect((await withRecipes.execute("return await recipes.wipe({})", { client: "agent" })).ok).toBe(true);
		const outcome = await withRecipes.execute("return await recipes.wipe({})", { client: "agent", scope: hidden });
		expect(outcome.ok).toBe(false);
		await rm(dir, { recursive: true, force: true });
		void runner;
	});

	it("asks before a write on a read-only profile, and uses its output budget", async () => {
		const { runner, scope } = setup();
		const write = await runner.execute("return await tools.linear.save_issue({})", { client: "agent", scope: scope("desktop") });
		expect(write.text).toContain("profile desktop is read-only");
		const big = await runner.execute("return await tools.linear.list_issues({})", { client: "agent", scope: scope("desktop") });
		expect(big.text).toContain("too large to show in full");
	});

	it("lists only the profile's servers in the instructions, and says when a profile doesn't exist", () => {
		const { config, catalog } = setup();
		const text = serverInstructions(config, catalog, "desktop");
		expect(text).toContain("Profile: desktop. Claude Desktop. Tools not marked read-only ask the user first.");
		expect(text).toContain("- linear (2 tools)");
		expect(text).not.toContain("- vercel");
		expect(serverInstructions(config, catalog, "nope")).toContain('the Plugboard profile "nope", which doesn\'t exist');
	});
});

describe("plug mcp --profile", () => {
	let home: string;
	let env: Record<string, string>;
	const daemon = join(import.meta.dir, "..");
	const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
	const plug = async (...args: string[]) => {
		const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { out, err, code };
	};
	const session = async (profile: string, use: (client: McpClient) => Promise<void>) => {
		const client = new McpClient({ name: "profile-agent", version: "1" });
		await client.connect(new StdioTransport({ command: process.execPath, args: [join(daemon, "src", "main.ts"), "mcp", "--standalone", "--profile", profile], env, cwd: daemon }));
		try {
			await use(client);
		} finally {
			await client.close();
		}
	};
	const text = (result: CallToolResult) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "plug-profiles-"));
		env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), OTEL_SDK_DISABLED: "true" };
		await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
		await plug("add", "echo", "--", process.execPath, fixture, "legacy");
		await plug("add", "modern", "--", process.execPath, fixture, "modern");
		const config = JSON.parse((await Bun.file(env.PLUG_CONFIG as string).text()).replace(/^\s*\/\/.*$/gm, ""));
		config.profiles = { narrow: { servers: ["modern"] } };
		await Bun.write(env.PLUG_CONFIG as string, JSON.stringify(config, null, 2));
	});

	afterAll(async () => {
		await rm(home, { recursive: true, force: true });
	});

	it("serves only the profile's servers, and nothing for a profile that doesn't exist", async () => {
		await session("narrow", async (client) => {
			expect(client.instructions).toContain("- modern (3 tools)");
			expect(client.instructions).not.toContain("- echo");
			expect(text(await client.callTool("execute", { code: "return (await tools.modern.add({ a: 1, b: 2 })).sum" }))).toContain("3");
			const hidden = await client.callTool("call", { tool: "echo__echo", args: { text: "x" } });
			expect(hidden.isError).toBe(true);
		});
		await session("missing", async (client) => {
			const result = await client.callTool("search", { query: "" });
			expect(result.isError).toBe(true);
			expect(text(result)).toContain('profile "missing", which doesn\'t exist');
		});
	}, 30_000);
});
