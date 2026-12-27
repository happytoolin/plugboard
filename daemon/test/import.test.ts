import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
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
	/** Every file under the fake home, by path relative to it. */
	snapshot: () => Promise<Record<string, string>>;
}

async function sandbox(files: Record<string, string | object>, servers?: object, extraEnv: Record<string, string> = {}): Promise<Sandbox> {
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
			// No executor database unless a test brings one; never look at running desktop apps.
			env: { ...process.env, HOME: home, PLUG_HOME: state, PLUG_CONFIG: config, NO_COLOR: "1", PLUG_NO_APP: "1", T3CODE_HOME: "", PLUG_EXECUTOR_DB: join(root, "no-executor.db"), ...extraEnv },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, out, err };
	};
	const snapshot = async () => {
		const out: Record<string, string> = {};
		// Bun keeps its transpiler cache in ~/Library/Caches; that is not a client's file.
		for await (const file of new Bun.Glob("**/*").scan({ cwd: home, dot: true })) if (!file.startsWith("Library/Caches/")) out[file] = await Bun.file(join(home, file)).text();
		return out;
	};
	return { home, state, config, plug, snapshot };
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

// --- --move, --restore, and executor ------------------------------------------------------------

const CODEX = (home: string) => `# My Codex settings
model = "gpt-5"

[mcp_servers.docs]
# the docs server
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"

[mcp_servers.fs]
command = "npx"
args = ["-y", "@example/fs"]
enabled = true # on for now

[mcp_servers.fs.env]
REGION = "eu"

[mcp_servers.computer-use]
command = "${home}/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/client"

[mcp_servers.node_repl]
command = "/Applications/ChatGPT.app/Contents/Resources/node_repl"
`;

const CLAUDE = {
	numStartups: 12,
	mcpServers: {
		linear: { type: "http", url: "https://mcp.linear.app/mcp" },
		plugboard: { type: "stdio", command: "/Users/x/.local/bin/plug", args: ["mcp"] },
		mine: { type: "http", url: "https://mine.example.com/mcp" },
	},
	projects: {
		"/Users/x/work/shop": { allowedTools: ["Bash"], mcpServers: { shopdb: { type: "http", url: "https://db.example.com/mcp" } } },
		"/Users/x/work/other": { history: [] },
	},
};

const WINDSURF = `{
  "mcpServers": {
    "wind": { "command": "wind-mcp", "args": ["serve"] }
  }
}
`;

interface MoveJson {
	imported: { name: string; next?: string[] }[];
	skipped: { name: string; reason: string }[];
	moved: { plugboardName: string; label: string; file: string; server: string; action: string; ok: boolean }[];
	kept: { name: string; reason: string }[];
	notMoved: { name: string; reason: string }[];
	backups: string[];
}

async function moveBox(servers?: object, env?: Record<string, string>) {
	const box = await sandbox({ ".claude.json": JSON.stringify(CLAUDE, null, 2), ".codeium/windsurf/mcp_config.json": WINDSURF }, servers, env);
	await Bun.write(join(box.home, ".codex", "config.toml"), CODEX(box.home));
	return box;
}

/** An executor database built from the fixture, optionally with a non-MCP source. */
async function executorDb(dir: string, extra = false): Promise<string> {
	const file = join(dir, `executor-${extra ? "extra" : "plain"}.db`);
	const db = new Database(file, { create: true });
	db.exec(await Bun.file(join(import.meta.dir, "fixtures", "executor.sql")).text());
	if (extra) db.exec(`INSERT INTO integration VALUES ('petstore', 'openapi', 'Petstore', NULL, '{"spec":"https://petstore.example.com/openapi.json"}', NULL, 1, 0, 9, 9, 'i9', 't', NULL);`);
	db.close();
	return file;
}

describe("plug import --move", () => {
	it("plain plug import, listing or adding, changes no client file", async () => {
		const box = await moveBox();
		const before = await box.snapshot();
		expect((await box.plug("import")).code).toBe(0);
		expect((await box.plug("import", "--all", "--no-connect")).code).toBe(0);
		expect(await box.snapshot()).toEqual(before);
	});

	it("the listing says what --move would do, and keeps servers that come with an agent", async () => {
		const box = await moveBox({ docs: { url: "https://other.example.com/mcp" } });
		const { candidates } = JSON.parse((await box.plug("import", "--json")).out) as { candidates: View[] & { move?: { source: string; action: string }[]; kept?: string }[] };
		const found = byName(candidates) as Record<string, View & { move?: unknown; kept?: string }>;
		expect(found.fs?.move).toEqual([{ source: "Codex", action: "disable" }]);
		expect(found.wind?.move).toEqual([{ source: "Windsurf", action: "disable" }]);
		expect(found.linear?.move).toEqual([{ source: "Claude Code", action: "remove" }]);
		expect(found.shopdb?.move).toEqual([{ source: "Claude Code (project shop)", action: "remove" }]);
		expect(found["computer-use"]).toMatchObject({ kept: "comes with Codex" });
		expect(found.node_repl).toMatchObject({ kept: "comes with Codex" });
		expect(found["computer-use"]?.move).toBeUndefined();
		const human = await box.plug("import");
		expect(human.out).toContain("WITH --move");
		expect(human.out).toContain("kept: comes with Codex");
		expect(human.out).toContain("stays (name taken)");
	});

	it("reads Devin's ~/.config/devin/mcp_config.json and turns a moved server off there", async () => {
		const devin = { mcpServers: { plugboard: { command: "plug", args: ["mcp"] }, sentry: { url: "https://mcp.sentry.dev/mcp", transport: "http", headers: { Authorization: "Bearer ${env:SENTRY_TOKEN}" } } } };
		const box = await sandbox({ ".config/devin/mcp_config.json": JSON.stringify(devin, null, 2) });
		const result = await box.plug("import", "--all", "--move", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const out = JSON.parse(result.out) as MoveJson;
		expect(out.imported.map((i) => i.name)).toEqual(["sentry"]);
		expect(out.moved.map((m) => `${m.plugboardName}:${m.action}:${m.label}`)).toEqual(["sentry:disabled:Devin"]);
		const after = JSON.parse(await Bun.file(join(box.home, ".config/devin/mcp_config.json")).text());
		expect(after.mcpServers).toEqual({ plugboard: devin.mcpServers.plugboard, sentry: { ...devin.mcpServers.sentry, disabled: true } });
	});

	it("reads T3 Code's settings, switches a moved server off there, and brings it back", async () => {
		const settings = {
			favorites: [{ provider: "codex", model: "m" }],
			mcpServers: {
				plugboard: { enabled: true, transport: { type: "stdio", command: "/usr/local/bin/plug", args: ["mcp"], env: [] } },
				sentry: { enabled: true, transport: { type: "http", url: "https://mcp.sentry.dev/mcp", headers: [{ name: "Authorization", value: "Bearer ${SENTRY_TOKEN}", sensitive: false }] } },
				files: { transport: { type: "stdio", command: "files-mcp", args: ["--root", "/tmp"], env: [{ name: "MODE", value: "ro", sensitive: false }] } },
				short: { url: "https://short.example/mcp", headers: { "X-Key": "${SHORT_KEY}" } },
				off: { enabled: false, transport: { type: "stdio", command: "off-mcp", args: [], env: [] } },
				hidden: { enabled: true, transport: { type: "stdio", command: "hidden-mcp", args: [], env: [{ name: "HIDDEN_KEY", value: "", sensitive: true, valueRedacted: true }] } },
			},
		};
		const file = ".t3/userdata/settings.json";
		const box = await sandbox({ [file]: JSON.stringify(settings, null, 2) });
		// Its key is in T3 Code's secret store, so the list says so instead of offering a server that can't sign in.
		expect((await box.plug("import")).out).toContain("T3 Code keeps its HIDDEN_KEY in its own secret store");
		const result = await box.plug("import", "--all", "--move", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const out = JSON.parse(result.out) as MoveJson;
		expect(out.imported.map((i) => i.name).sort()).toEqual(["files", "sentry", "short"]);
		expect(out.moved.map((m) => `${m.plugboardName}:${m.action}:${m.label}`).sort()).toEqual(["files:disabled:T3 Code", "sentry:disabled:T3 Code", "short:disabled:T3 Code"]);
		const servers = (parseJsonc(await Bun.file(box.config).text()) as { servers: Record<string, unknown> }).servers;
		expect(servers.sentry).toMatchObject({ url: "https://mcp.sentry.dev/mcp", headers: { Authorization: "Bearer ${env:SENTRY_TOKEN}" } });
		expect(servers.files).toMatchObject({ command: "files-mcp", args: ["--root", "/tmp"], env: { MODE: "ro" } });
		expect(servers.short).toMatchObject({ headers: { "X-Key": "${env:SHORT_KEY}" } });
		const after = JSON.parse(await Bun.file(join(box.home, file)).text());
		expect(after.favorites).toEqual(settings.favorites);
		expect(after.mcpServers.sentry).toEqual({ ...settings.mcpServers.sentry, enabled: false });
		expect(after.mcpServers.files).toEqual({ ...settings.mcpServers.files, enabled: false });
		expect(after.mcpServers.hidden).toEqual(settings.mcpServers.hidden);
		// One of them back on its own, then the rest: each entry is as it was.
		expect((await box.plug("import", "--restore", "files")).code).toBe(0);
		expect((await box.plug("import", "--restore")).code).toBe(0);
		expect(JSON.parse(await Bun.file(join(box.home, file)).text())).toEqual(settings);
	});

	it("turns servers off in Codex and Windsurf, removes them from Claude Code, and keeps the rest of each file", async () => {
		// docs is taken by a different server, so it stays where it is.
		const box = await moveBox({ docs: { url: "https://other.example.com/mcp" }, linear: { url: "https://mcp.linear.app/mcp" } });
		const result = await box.plug("import", "--all", "--move", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const out = JSON.parse(result.out) as MoveJson;
		expect(out.imported.map((i) => i.name).sort()).toEqual(["computer-use", "fs", "mine", "node_repl", "shopdb", "wind"]);
		expect(out.moved.every((m) => m.ok)).toBe(true);
		expect(out.moved.map((m) => `${m.plugboardName}:${m.action}:${m.label}`).sort()).toEqual([
			"fs:disabled:Codex",
			"linear:removed:Claude Code",
			"mine:removed:Claude Code",
			"shopdb:removed:Claude Code (project shop)",
			"wind:disabled:Windsurf",
		]);
		expect(out.kept.map((k) => k.name).sort()).toEqual(["computer-use", "node_repl"]);
		expect(out.notMoved).toEqual([{ name: "docs", reason: "not moved: the name is taken in Plugboard (import it with --as)" }]);
		// One backup per changed file, in Plugboard's folder, not the client's.
		expect(out.backups).toHaveLength(3);
		for (const file of out.backups) expect(file.startsWith(join(box.state, "backups"))).toBe(true);

		// Codex: only the two `enabled` lines differ; comments and the bundled servers are untouched.
		const codex = await Bun.file(join(box.home, ".codex", "config.toml")).text();
		expect(codex).toBe(CODEX(box.home).replace("enabled = true # on for now", "enabled = false"));
		expect(Bun.TOML.parse(codex)).toMatchObject({ mcp_servers: { docs: {}, fs: { enabled: false } } });
		expect((Bun.TOML.parse(codex) as { mcp_servers: { docs: { enabled?: boolean } } }).mcp_servers.docs.enabled).toBeUndefined();

		const claude = JSON.parse(await Bun.file(join(box.home, ".claude.json")).text());
		expect(claude).toEqual({
			numStartups: 12,
			mcpServers: { plugboard: CLAUDE.mcpServers.plugboard },
			projects: { "/Users/x/work/shop": { allowedTools: ["Bash"], mcpServers: {} }, "/Users/x/work/other": { history: [] } },
		});
		const windsurf = JSON.parse(await Bun.file(join(box.home, ".codeium/windsurf/mcp_config.json")).text());
		expect(windsurf.mcpServers.wind).toEqual({ command: "wind-mcp", args: ["serve"], disabled: true });

		// The manifest says what changed, for --restore.
		const manifest = (await Bun.file(join(box.state, "moved.json")).json()) as { moves: { server: string; scope: string; project?: string; action: string; original: unknown }[] };
		expect(manifest.moves).toHaveLength(5);
		expect(manifest.moves.find((m) => m.server === "shopdb")).toMatchObject({ scope: "project", project: "/Users/x/work/shop", action: "removed", original: { type: "http", url: "https://db.example.com/mcp" } });

		const human = await (await moveBox()).plug("import", "fs", "--move", "--no-connect");
		expect(human.out).toContain("fs: turned off in Codex");
		expect(human.out).toContain("plug import --restore");
	});

	it("moves a server already in Plugboard, and --restore puts every file back as it was", async () => {
		const box = await moveBox({ linear: { url: "https://mcp.linear.app/mcp" } });
		const before = await box.snapshot();
		expect((await box.plug("import", "linear", "--no-connect")).code).toBe(2);
		const moved = await box.plug("import", "linear", "shopdb", "fs", "wind", "--move", "--no-connect", "--json");
		expect(moved.code).toBe(0);
		expect((JSON.parse(moved.out) as MoveJson).moved).toHaveLength(4);
		expect(await box.snapshot()).not.toEqual(before);

		const restored = await box.plug("import", "--restore", "--json");
		expect(restored.code).toBe(0);
		const { restored: outcomes } = JSON.parse(restored.out) as { restored: { plugboardName: string; action: string; ok: boolean }[] };
		expect(outcomes.map((o) => `${o.plugboardName}:${o.action}`).sort()).toEqual(["fs:enabled", "linear:restored", "shopdb:restored", "wind:enabled"]);
		expect(await box.snapshot()).toEqual(before);
		// Plugboard keeps its copies.
		const config = await Bun.file(box.config).text();
		for (const name of ["linear", "shopdb", "fs", "wind"]) expect(config).toContain(`"${name}"`);
		expect(((await Bun.file(join(box.state, "moved.json")).json()) as { moves: unknown[] }).moves).toEqual([]);
		expect((await box.plug("import", "--restore")).out).toContain("Nothing to restore");
	});

	it("restores one server by name, even after the client changed the file", async () => {
		const box = await moveBox();
		const before = await box.snapshot();
		expect((await box.plug("import", "mine", "shopdb", "fs", "--move", "--no-connect")).code).toBe(0);
		// The client writes to its file in between.
		const file = join(box.home, ".claude.json");
		await Bun.write(file, JSON.stringify({ ...JSON.parse(await Bun.file(file).text()), numStartups: 13 }, null, 2));

		expect((await box.plug("import", "--restore", "shopdb")).code).toBe(0);
		const claude = JSON.parse(await Bun.file(file).text());
		expect(claude.numStartups).toBe(13);
		expect(claude.projects["/Users/x/work/shop"].mcpServers).toEqual(CLAUDE.projects["/Users/x/work/shop"].mcpServers);
		expect(claude.mcpServers.mine).toBeUndefined();

		expect((await box.plug("import", "--restore", "mine", "fs")).code).toBe(0);
		const after = JSON.parse(await Bun.file(file).text());
		expect(after).toEqual({ ...CLAUDE, numStartups: 13 });
		// Key order is kept: mine goes back where it was.
		expect(Object.keys(after.mcpServers)).toEqual(Object.keys(CLAUDE.mcpServers));
		expect(await Bun.file(join(box.home, ".codex", "config.toml")).text()).toBe(before[".codex/config.toml"] as string);

		const unknown = await box.plug("import", "--restore", "nope");
		expect(unknown.code).toBe(2);
	});
});

describe("plug import from executor", () => {
	const EXECUTOR_ENTRY = `
[mcp_servers.executor]
url = "http://localhost:4789/mcp?mode=passthrough"

[mcp_servers.executor.http_headers]
Authorization = "Bearer exec-SECRET-token"
`;

	async function executorBox(extra: boolean, servers?: object) {
		const root = await mkdtemp(join(tmpdir(), "plug-executor-"));
		roots.push(root);
		const db = await executorDb(root, extra);
		const box = await sandbox({ ".codex/config.toml": EXECUTOR_ENTRY, ".claude.json": { mcpServers: { executor: { type: "http", url: "http://localhost:4789/mcp" } } } }, servers, { PLUG_EXECUTOR_DB: db });
		return { box, db };
	}

	it("lists executor's sources, one per account, and skips the ones that are not MCP servers", async () => {
		const { box } = await executorBox(true);
		const result = await box.plug("import", "--json");
		expect(result.code).toBe(0);
		expect(result.out).not.toContain("exec-SECRET-token");
		const { candidates, warnings, skipped } = JSON.parse(result.out) as { candidates: (View & { hub?: { sources: string[] }; executor?: object })[]; warnings: string[]; skipped: { name: string; reason: string }[] };
		const found = byName(candidates) as Record<string, View & { hub?: { sources: string[]; skipped: string[] }; executor?: object; move?: unknown }>;
		expect(Object.keys(found).sort()).toEqual(["chrome_devtools", "datadog", "datadog-prod", "executor", "laminar-dev", "laminar-prod"]);
		expect(found.executor).toMatchObject({ status: "hub", sources: ["Claude Code", "Codex"], hub: { sources: ["datadog", "datadog-prod", "laminar-dev", "laminar-prod", "chrome_devtools"], skipped: ["petstore"] } });
		expect(found.executor?.move).toEqual([
			{ source: "Claude Code", action: "remove" },
			{ source: "Codex", action: "disable" },
		]);
		expect(found.datadog).toMatchObject({ kind: "http", sources: ["executor"], status: "new", executor: { integration: "datadog", account: { name: "default", label: "Staging" }, auth: "oauth" } });
		expect(found["datadog-prod"]).toMatchObject({ executor: { account: { name: "prod" }, auth: "oauth" } });
		expect(found["laminar-dev"]).toMatchObject({ keys: ["Authorization"], executor: { auth: "apikey", secrets: ["laminar-dev-api_key"] } });
		expect(found.chrome_devtools).toMatchObject({ kind: "stdio", target: "npx -y chrome-devtools-mcp@latest", executor: { auth: "none" } });
		expect(skipped).toEqual([{ name: "petstore", reason: "executor's openapi sources are not MCP servers" }]);
		expect(warnings).toContain("executor: skipped petstore: executor's openapi sources are not MCP servers");
	});

	it("imports executor's sources with sign-in and key references, and says what to do next", async () => {
		const { box } = await executorBox(true);
		const before = await box.snapshot();
		const result = await box.plug("import", "executor", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const { imported } = JSON.parse(result.out) as MoveJson;
		expect(Object.fromEntries(imported.map((i) => [i.name, i.next]))).toEqual({
			datadog: ["plug auth datadog"],
			"datadog-prod": ["plug auth datadog-prod"],
			"laminar-dev": ["plug secret set laminar-dev-api_key"],
			"laminar-prod": ["plug secret set laminar-prod-api_key"],
			chrome_devtools: undefined,
		});
		const { servers } = parseJsonc(await Bun.file(box.config).text()) as { servers: Record<string, Record<string, unknown>> };
		expect(servers.datadog).toMatchObject({ url: "https://mcp.us3.datadoghq.com/api/unstable/mcp-server/mcp?toolsets=core", auth: "oauth" });
		expect(servers["datadog-prod"]).toMatchObject({ url: "https://mcp.us3.datadoghq.com/api/unstable/mcp-server/mcp?toolsets=core", auth: "oauth" });
		expect(servers["laminar-prod"]).toMatchObject({ url: "https://api.lmnr.ai/v1/mcp", headers: { Authorization: "Bearer ${secret:laminar-prod-api_key}" } });
		expect(servers.chrome_devtools).toMatchObject({ command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] });
		expect(servers.executor).toBeUndefined();
		// Without --move, no client file changes.
		expect(await box.snapshot()).toEqual(before);

		const human = await (await executorBox(true)).box.plug("import", "executor", "--no-connect");
		expect(human.out).toContain("Before they work:");
		expect(human.out).toContain("laminar-dev: plug secret set laminar-dev-api_key");
		expect(human.out).toContain("datadog: plug auth datadog");
	});

	it("--move leaves executor on while one of its sources can't come over", async () => {
		const { box } = await executorBox(true);
		const before = await box.snapshot();
		const result = await box.plug("import", "--all", "--move", "--no-connect", "--json");
		expect(result.code).toBe(0);
		const out = JSON.parse(result.out) as MoveJson;
		expect(out.imported).toHaveLength(5);
		expect(out.moved).toEqual([]);
		expect(out.notMoved).toEqual([{ name: "executor", reason: "left on, since petstore can't be imported" }]);
		expect(await box.snapshot()).toEqual(before);
	});

	it("--move turns executor off once all its sources are in Plugboard, and --restore turns it back on", async () => {
		// datadog-prod is in Plugboard already; laminar-dev's name is taken by a different server.
		const { box } = await executorBox(false, { "datadog-prod": { url: "https://mcp.us3.datadoghq.com/api/unstable/mcp-server/mcp?toolsets=core", auth: "oauth" }, "laminar-dev": { url: "https://other.example.com/mcp" } });
		const before = await box.snapshot();
		const partial = JSON.parse((await box.plug("import", "executor", "--move", "--no-connect", "--json")).out) as MoveJson;
		expect(partial.imported.map((i) => i.name).sort()).toEqual(["chrome_devtools", "datadog", "laminar-prod"]);
		expect(partial.notMoved).toEqual([{ name: "executor", reason: "left on, since laminar-dev is not in Plugboard" }]);
		expect(await box.snapshot()).toEqual(before);

		// The user takes the other laminar-dev out of the way.
		const config = JSON.parse(await Bun.file(box.config).text()) as { servers: Record<string, unknown> };
		delete config.servers["laminar-dev"];
		await Bun.write(box.config, JSON.stringify(config));
		const done = JSON.parse((await box.plug("import", "executor", "--move", "--no-connect", "--json")).out) as MoveJson;
		expect(done.moved.map((m) => `${m.plugboardName}:${m.action}:${m.label}`).sort()).toEqual(["executor:disabled:Codex", "executor:removed:Claude Code"]);
		const codex = await Bun.file(join(box.home, ".codex", "config.toml")).text();
		expect(codex).toBe(EXECUTOR_ENTRY.replace("[mcp_servers.executor]\n", "[mcp_servers.executor]\nenabled = false\n"));
		expect(JSON.parse(await Bun.file(join(box.home, ".claude.json")).text())).toEqual({ mcpServers: {} });

		expect((await box.plug("import", "--restore", "executor")).code).toBe(0);
		expect(await box.snapshot()).toEqual(before);
	});
});
