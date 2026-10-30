import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Vault } from "../src/secrets/vault.ts";

/** `plug import` end to end: fake client configs in a temp HOME, the real CLI, a temp state dir. */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
const roots: string[] = [];

/** Values that must never show up in any output. */
const SECRETS = ["sk-live-SECRET123", "ghp_SECRETTOKEN456", "SECRETQUERY789", "hunter2-SECRET"];

interface Sandbox {
	home: string;
	state: string;
	config: string;
	plug: (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
}

async function sandbox(files: Record<string, string | object>, servers?: object): Promise<Sandbox> {
	const root = await mkdtemp(join(tmpdir(), "plug-import-"));
	roots.push(root);
	const home = join(root, "home");
	const state = join(root, "state");
	const config = join(state, "config.jsonc");
	for (const [name, content] of Object.entries(files)) {
		const file = join(home, name);
		await mkdir(dirname(file), { recursive: true });
		await Bun.write(file, typeof content === "string" ? content : JSON.stringify(content));
	}
	await mkdir(state, { recursive: true });
	// A snapshot up front, so the test does not start a login shell.
	await Bun.write(join(state, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: home } }));
	if (servers) await Bun.write(config, JSON.stringify({ servers }), { mode: 0o600 });
	const plug = async (...args: string[]) => {
		const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], {
			cwd: daemon,
			env: { ...process.env, HOME: home, PLUG_HOME: state, PLUG_CONFIG: config, NO_COLOR: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, out, err };
	};
	return { home, state, config, plug };
}

afterAll(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

const echo = { type: "stdio", command: process.execPath, args: [fixture, "legacy"] };

/** One config per client, with overlaps, a Plugboard entry, and keys that must stay hidden. */
const CLIENT_FILES = {
	".claude.json": {
		mcpServers: {
			echo,
			linear: { type: "http", url: "https://mcp.linear.app/mcp" },
			plugboard: { type: "stdio", command: "/Users/x/.local/bin/plug", args: ["mcp"] },
		},
		projects: {
			"/Users/x/work/shop": {
				mcpServers: { keyed: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { "X-Api-Key": "sk-live-SECRET123" } } },
			},
		},
	},
	".cursor/mcp.json": `{
		// Cursor allows comments
		"mcpServers": {
			"echo": ${JSON.stringify({ command: process.execPath, args: [fixture, "legacy"] })},
			"linear": { "url": "https://mcp.linear.app/mcp" },
			"weather": { "command": "npx", "args": ["-y", "weather-mcp", "--api-key", "hunter2-SECRET"], "env": { "WEATHER_TOKEN": "hunter2-SECRET", "REGION": "eu" } },
			"plug-dev": { "command": "bun", "args": ["/Users/x/plugboard/daemon/src/main.ts", "mcp"] }
		}
	}`,
	".codex/config.toml": `
model = "gpt-5"

[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"

[mcp_servers.fs]
command = "npx"
args = ["-y", "@example/fs"]

[mcp_servers.fs.env]
GITHUB_TOKEN = "ghp_SECRETTOKEN456"
`,
	"Library/Application Support/Code/User/mcp.json": {
		servers: {
			vsc: { type: "http", url: "https://vsc.example.com/mcp?api_key=SECRETQUERY789&workspace=main" },
			prompted: { type: "http", url: "https://p.example.com/mcp", headers: { Authorization: "Bearer ${input:token}" } },
		},
	},
	".pi/agent/mcp.json": { mcpServers: { piserver: { command: "pi-mcp", args: ["serve"] } } },
	".codeium/windsurf/mcp_config.json": { mcpServers: { off: { command: "never", disabled: true } } },
};

interface View {
	name: string;
	kind: string;
	target: string;
	sources: string[];
	status: string;
	existingName?: string;
	keys?: string[];
}

const byName = (candidates: View[]) => Object.fromEntries(candidates.map((candidate) => [candidate.name, candidate]));

describe("plug import", () => {
	it("finds servers in every client, merges duplicates, and skips Plugboard itself", async () => {
		const box = await sandbox(CLIENT_FILES);
		const result = await box.plug("import", "--json");
		expect(result.code).toBe(0);
		const { candidates, warnings } = JSON.parse(result.out) as { candidates: View[]; warnings: string[] };
		const found = byName(candidates);

		// Same command in Claude Code and Cursor, same URL in Claude Code and Cursor: one candidate each.
		expect(found.echo).toMatchObject({ kind: "stdio", status: "new", sources: ["Claude Code", "Cursor"] });
		expect(found.linear).toMatchObject({ kind: "http", target: "https://mcp.linear.app/mcp", sources: ["Claude Code", "Cursor"] });
		expect(found.keyed).toMatchObject({ kind: "http", sources: ["Claude Code (project shop)"], keys: ["X-Api-Key"] });
		expect(found.weather).toMatchObject({ kind: "stdio", sources: ["Cursor"], keys: ["WEATHER_TOKEN", "REGION"] });
		expect(found.docs).toMatchObject({ kind: "http", sources: ["Codex"], keys: ["Authorization"] });
		expect(found.fs).toMatchObject({ kind: "stdio", target: "npx -y @example/fs", sources: ["Codex"], keys: ["GITHUB_TOKEN"] });
		expect(found.vsc).toMatchObject({ kind: "http", sources: ["VS Code"] });
		expect(found.piserver).toMatchObject({ sources: ["Pi"], target: "pi-mcp serve" });

		// Plugboard's own entries (by name, by `plug mcp`, by `main.ts mcp`), disabled entries, and
		// entries that need another client's variables are not offered.
		for (const skipped of ["plugboard", "plug-dev", "off", "prompted"]) expect(found[skipped]).toBeUndefined();
		expect(warnings.some((w) => w.includes("prompted") && w.includes("VS Code"))).toBe(true);
		expect(candidates).toHaveLength(8);
	});

	it("reports new, exists, and conflict against the current config", async () => {
		const box = await sandbox(CLIENT_FILES, {
			// Same target as a client's linear, under another name.
			"my-linear": { url: "https://mcp.linear.app/mcp" },
			// The name docs is taken by a different server.
			docs: { url: "https://other.example.com/mcp" },
			// Same target as the echo candidate, with the same name.
			echo: { command: process.execPath, args: [fixture, "legacy"] },
			// A stored key in the query is a reference, so it still counts as the same URL.
			"vsc-saved": { url: "https://vsc.example.com/mcp?api_key=${secret:vsc-api_key}&workspace=main" },
		});
		const { candidates } = JSON.parse((await box.plug("import", "--json")).out) as { candidates: View[] };
		const found = byName(candidates);
		expect(found.linear).toMatchObject({ status: "exists", existingName: "my-linear" });
		expect(found.docs).toMatchObject({ status: "conflict", existingName: "docs" });
		expect(found.echo).toMatchObject({ status: "exists", existingName: "echo" });
		expect(found.vsc).toMatchObject({ status: "exists", existingName: "vsc-saved" });
		expect(found.fs?.status).toBe("new");
	});

	it("never prints secret values, in JSON or in the table", async () => {
		const box = await sandbox(CLIENT_FILES);
		const json = await box.plug("import", "--json");
		const human = await box.plug("import");
		for (const run of [json, human]) {
			for (const secret of SECRETS) {
				expect(run.out).not.toContain(secret);
				expect(run.err).not.toContain(secret);
			}
		}
		const { candidates } = JSON.parse(json.out) as { candidates: View[] };
		const found = byName(candidates);
		// The URL keeps its shape but not its query values, and the command line hides the flag's value.
		expect(found.vsc?.target).toBe("https://vsc.example.com/mcp?api_key=***&workspace=***");
		expect(found.weather?.target).toBe("npx -y weather-mcp --api-key ***");
		expect(found.weather?.keys).toEqual(["WEATHER_TOKEN", "REGION"]);
		// Arguments are copied as written, so a key in one is called out (without its value).
		const { warnings } = JSON.parse(json.out) as { warnings: string[] };
		expect(warnings.filter((w) => w.includes("weather"))).toHaveLength(1);
		// The table has the five columns and a hint.
		expect(human.out).toMatch(/NAME\s+KIND\s+TARGET\s+FROM\s+STATUS/);
		expect(human.out).toContain("plug import --all");
	});

	it("skips files that are missing or broken, and says so for broken ones", async () => {
		const box = await sandbox({ ".cursor/mcp.json": "{ not json", ".pi/agent/mcp.json": { mcpServers: { piserver: { command: "pi-mcp" } } } });
		const { candidates, warnings } = JSON.parse((await box.plug("import", "--json")).out) as { candidates: View[]; warnings: string[] };
		expect(candidates.map((c) => c.name)).toEqual(["piserver"]);
		expect(warnings).toEqual(["Could not read ~/.cursor/mcp.json; skipped"]);
		const empty = await sandbox({});
		expect(JSON.parse((await empty.plug("import", "--json")).out)).toEqual({ candidates: [], warnings: [] });
	});

	it("moves a literal header key to the vault when importing", async () => {
		const box = await sandbox(CLIENT_FILES);
		const result = await box.plug("import", "keyed", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const { imported, skipped } = JSON.parse(result.out) as { imported: { name: string; movedSecrets: { key: string; secret: string }[]; refresh?: unknown }[]; skipped: unknown[] };
		expect(skipped).toEqual([]);
		expect(imported).toEqual([{ name: "keyed", movedSecrets: [{ key: "X-Api-Key", secret: "keyed-x-api-key" }] }]);
		expect(result.out).not.toContain("sk-live-SECRET123");

		const config = await Bun.file(box.config).text();
		expect(config).not.toContain("sk-live-SECRET123");
		expect(config).toContain("${secret:keyed-x-api-key}");
		expect(config).toContain("http://127.0.0.1:9/mcp");
		expect(await new Vault(join(box.state, "vault.enc")).get("secret:keyed-x-api-key")).toBe("sk-live-SECRET123");

		// Now it exists, and a second import is refused.
		const again = await box.plug("import", "keyed", "--no-connect");
		expect(again.code).toBe(2);
		expect(again.err).toContain("already in Plugboard");
	});

	it("moves secrets from a URL query and from env values", async () => {
		const box = await sandbox(CLIENT_FILES);
		const result = await box.plug("import", "vsc", "fs", "--no-connect");
		expect(result.code).toBe(0);
		expect(result.out).toContain("moved to the vault");
		for (const secret of SECRETS) expect(result.out).not.toContain(secret);
		const config = await Bun.file(box.config).text();
		expect(config).toContain("api_key=${secret:vsc-api_key}");
		expect(config).toContain("${secret:fs-github_token}");
		expect(config).not.toContain("SECRETQUERY789");
		expect(config).not.toContain("ghp_SECRETTOKEN456");
		const vault = new Vault(join(box.state, "vault.enc"));
		expect(await vault.get("secret:vsc-api_key")).toBe("SECRETQUERY789");
		expect(await vault.get("secret:fs-github_token")).toBe("ghp_SECRETTOKEN456");
	});

	it("imports a stdio server, connects, and loads its tools", async () => {
		const box = await sandbox(CLIENT_FILES);
		const result = await box.plug("import", "echo");
		expect(result.err).toBe("");
		expect(result.out).toContain("echo: 3 tools");

		const ls = JSON.parse((await box.plug("ls", "--json")).out) as { servers: { name: string; tools: number; kind: string }[] };
		expect(ls.servers).toMatchObject([{ name: "echo", kind: "stdio", tools: 3 }]);

		const json = await sandbox(CLIENT_FILES);
		const { imported } = JSON.parse((await json.plug("import", "echo", "--json")).out) as { imported: { name: string; refresh: { ok: boolean; tools: number } }[] };
		expect(imported[0]).toMatchObject({ name: "echo", refresh: { ok: true, tools: 3 } });
	});

	it("needs --as to import under a taken name, and refuses unknown names", async () => {
		const box = await sandbox(CLIENT_FILES, { docs: { url: "https://other.example.com/mcp" } });
		const unknown = await box.plug("import", "nope");
		expect(unknown.code).toBe(2);
		expect(unknown.err).toContain('No server named "nope"');

		const taken = await box.plug("import", "docs", "--no-connect");
		expect(taken.code).toBe(2);
		expect(taken.err).toContain("--as <newname>");

		const renamed = await box.plug("import", "docs", "--as", "docs-codex", "--no-connect", "--json");
		expect(renamed.code).toBe(0);
		expect(JSON.parse(renamed.out).imported[0].name).toBe("docs-codex");
		const config = await Bun.file(box.config).text();
		expect(config).toContain("https://docs.example.com/mcp");
		expect(config).toContain("https://other.example.com/mcp");
		// The Codex token variable carries over as an environment reference, not a value.
		expect(config).toContain("Bearer ${env:DOCS_TOKEN}");

		const clash = await box.plug("import", "fs", "--as", "docs", "--no-connect");
		expect(clash.code).toBe(2);
	});

	it("--all imports every new server and leaves the rest", async () => {
		const box = await sandbox(CLIENT_FILES, { docs: { url: "https://other.example.com/mcp" }, linear: { url: "https://mcp.linear.app/mcp" } });
		const result = await box.plug("import", "--all", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const { imported, skipped } = JSON.parse(result.out) as { imported: { name: string }[]; skipped: { name: string; reason: string }[] };
		expect(imported.map((i) => i.name).sort()).toEqual(["echo", "fs", "keyed", "piserver", "vsc", "weather"]);
		expect(skipped).toHaveLength(2);
		expect(skipped).toContainEqual({ name: "linear", reason: "already in Plugboard" });
		expect(skipped).toContainEqual({ name: "docs", reason: "Plugboard has a different server named docs; import it with --as" });
		for (const secret of SECRETS) expect(result.out).not.toContain(secret);
		const config = await Bun.file(box.config).text();
		// Values in headers, env, and URL queries went to the vault. A key typed into a command-line
		// argument stays as written (arguments cannot hold references), which the listing warns about.
		for (const secret of SECRETS.filter((s) => s !== "hunter2-SECRET")) expect(config).not.toContain(secret);
		// Importing again finds nothing new.
		const again = JSON.parse((await box.plug("import", "--all", "--no-connect", "--json")).out) as { imported: unknown[] };
		expect(again.imported).toEqual([]);
	});
});
