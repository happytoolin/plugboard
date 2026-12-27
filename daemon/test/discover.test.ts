import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";

/** `plug discover` end to end against a fake registry on localhost, with config and state in a temp dir. */
const daemon = join(import.meta.dir, "..");
const main = join(daemon, "src", "main.ts");

const ok = { status: "active", isLatest: true, publishedAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" };
const item = (server: Record<string, unknown>, meta: Record<string, unknown> = ok) => ({ server, _meta: { "io.modelcontextprotocol.registry/official": meta } });

const CATALOG = [
	item({
		name: "app.linear/linear",
		title: "Linear",
		description: "Find and manage issues.",
		version: "1.0.2",
		websiteUrl: "https://linear.app",
		icons: [
			{ src: "http://insecure.example/icon.png", mimeType: "image/png", sizes: ["512x512"] },
			{ src: "https://static.linear.app/icon-256.png", mimeType: "image/png", sizes: ["256x256"] },
		],
		remotes: [{ type: "streamable-http", url: "https://mcp.linear.app/mcp" }],
	}),
	// Smithery's gateway to Notion: a verified domain, but not Notion's.
	item({
		name: "ai.smithery/smithery-notion",
		description: "Notion through Smithery.",
		version: "1.0.0",
		remotes: [{ type: "streamable-http", url: "https://server.smithery.ai/@smithery/notion/mcp", headers: [{ name: "Authorization", description: "Smithery key", isRequired: true, isSecret: true, value: "Bearer {smithery_api_key}" }] }],
	}),
	item({ name: "com.notion/mcp", description: "Notion's own server.", version: "2.0.0", remotes: [{ type: "streamable-http", url: "https://mcp.notion.com/mcp" }, { type: "sse", url: "https://mcp.notion.com/sse" }] }),
	// GitHub's own account: its exact name is on the list of well-known companies.
	item({ name: "io.github.github/github-mcp-server", title: "GitHub", description: "GitHub's server.", version: "2.0.3", remotes: [{ type: "streamable-http", url: "https://api.githubcopilot.com/mcp/" }] }),
	// Anyone can publish under their own subdomain of a shared host.
	item({ name: "app.vercel.rogue/rogue", title: "Rogue", description: "Not Vercel.", version: "0.1.0", websiteUrl: "https://rogue.vercel.app", remotes: [{ type: "streamable-http", url: "https://rogue.vercel.app/mcp" }] }),
	item({
		name: "io.github.acme/widgets-mcp",
		description: "Widgets, run locally.",
		version: "1.2.3",
		packages: [
			{
				registryType: "npm",
				identifier: "@acme/widgets-mcp",
				version: "1.2.3",
				transport: { type: "stdio" },
				environmentVariables: [
					{ name: "WIDGET_KEY", description: "Your widget key", isRequired: true, isSecret: true },
					{ name: "WIDGET_REGION", isRequired: false, isSecret: false, default: "eu" },
				],
			},
		],
	}),
	item({ name: "com.old/retired", description: "Gone.", version: "0.0.1", remotes: [{ type: "streamable-http", url: "https://old.example.com/mcp" }] }, { ...ok, status: "deleted" }),
	...[1, 2, 3, 4, 5].map((n) => item({ name: `com.bulk/stack-${n}`, title: `Stack ${n}`, description: "One of many.", version: "1.0.0", remotes: [{ type: "streamable-http", url: `https://bulk.com/${n}` }] })),
	item({ name: "com.quiet/stack", title: "Quiet Stack", description: "The only one.", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://quiet.com/mcp" }] }),
	item({ name: "dev.zeta/zeta-one", description: "First page.", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://mcp.zeta.dev/one" }] }),
	item({ name: "dev.zeta/zeta-two", description: "Second page.", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://mcp.zeta.dev/two" }] }),
];
const byName = (name: string) => CATALOG.find((entry) => entry.server.name === name);

let registry: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
/** Set to make the registry answer 503, as when it is down. */
let failing = false;
let home: string;
let config: string;

/** The catalog of integrations.sh, as far as Discover reads it. */
const DIRECTORY = [
	{ id: "claude/spotify", kind: "mcp", slug: "spotify", name: "Spotify", description: "Discover music and podcasts.", domain: "spotify.com", feeds: ["claude", "openai"], connectUrl: "https://mcp.spotify.example/mcp" },
	{ id: "openai/sticky", kind: "mcp", slug: "sticky", name: "Music Sticky", description: "A widget.", domain: "sticky.example", feeds: ["openai"], connectUrl: "https://mcp.sticky.example/mcp" },
	// Also in the registry: one entry, with who lists it.
	{ id: "claude/zeta", kind: "mcp", slug: "zeta", name: "Zeta", description: "", domain: "zeta.dev", feeds: ["claude"], connectUrl: "https://mcp.zeta.dev/one" },
	{ id: "claude/tenant", kind: "mcp", slug: "tenant", name: "Tenant music", description: "", domain: "tenant.example", feeds: ["claude"], connectUrl: "https://{tenant}.example.com/mcp" },
	{ id: "x/api", kind: "openapi", slug: "music-api", name: "Music API", description: "", domain: "music.example", feeds: [] },
];

function serve(request: Request): Response {
	const url = new URL(request.url);
	if (url.pathname === "/api.json") return Response.json({ version: "1", data: DIRECTORY });
	if (url.pathname === "/api/domains.json") return Response.json({ version: "1", data: [{ domain: "spotify.com", popularity: 9000 }] });
	requests.push(`${url.pathname}${url.search}`);
	if (failing) return new Response("down", { status: 503 });
	if (request.headers.get("user-agent") !== "Plugboard") return new Response("who are you", { status: 403 });
	if (url.pathname === "/v0.1/servers") {
		const search = (url.searchParams.get("search") ?? "").toLowerCase();
		const matches = CATALOG.filter((entry) => String(entry.server.name).toLowerCase().includes(search));
		if (search === "zeta") {
			const page2 = url.searchParams.get("cursor") === "next";
			return Response.json({ servers: [matches[page2 ? 1 : 0]], metadata: { count: 1, ...(page2 ? {} : { nextCursor: "next" }) } });
		}
		return Response.json({ servers: matches, metadata: { count: matches.length } });
	}
	const latest = /^\/v0\.1\/servers\/(.+)\/versions\/latest$/.exec(url.pathname);
	const found = latest ? byName(decodeURIComponent(latest[1] as string)) : undefined;
	return found ? Response.json(found) : new Response("not found", { status: 404 });
}

async function plug(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
	const env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: config, HOME: home, OTEL_SDK_DISABLED: "true", PLUG_REGISTRY_URL: `http://127.0.0.1:${registry.port}`, PLUG_DIRECTORY_URL: `http://127.0.0.1:${registry.port}`, ...extraEnv };
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemon, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const entriesOf = (result: { out: string }) => (JSON.parse(result.out) as { entries: Record<string, any>[] }).entries;
const readConfig = async () => parse(await Bun.file(config).text()) as { servers: Record<string, Record<string, any>> };
const configText = () => Bun.file(config).text();

beforeAll(async () => {
	registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
	home = await mkdtemp(join(tmpdir(), "plug-discover-"));
	config = join(home, "config.jsonc");
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: home } }));
});

afterAll(async () => {
	registry.stop(true);
	await rm(home, { recursive: true, force: true });
});

describe("plug discover", () => {
	it("maps a search to entries", async () => {
		requests = [];
		const result = await plug(["discover", "linear", "--json"]);
		expect(result.err).toBe("");
		const body = JSON.parse(result.out);
		expect(body.source).toBe("search");
		expect(body.cachedAt).toBeNumber();
		expect(body.entries).toHaveLength(1);
		expect(body.entries[0]).toEqual({
			registryName: "app.linear/linear",
			suggestedName: "linear",
			title: "Linear",
			description: "Find and manage issues.",
			websiteUrl: "https://linear.app",
			version: "1.0.2",
			official: true,
			ownDomain: true,
			category: "Work",
			publisher: "linear.app",
			// The http icon is skipped.
			icon: "https://static.linear.app/icon-256.png",
			iconSite: "https://linear.app",
			install: { kind: "remote", url: "https://mcp.linear.app/mcp", transport: "streamable-http", inputs: [] },
		});
		const search = requests.find((path) => path.includes("search="));
		expect(search).toContain("search=linear");
		expect(search).toContain("version=latest");
	});

	it("follows the registry's pages", async () => {
		const names = entriesOf(await plug(["discover", "zeta", "--json"])).map((entry) => entry.registryName);
		expect(names.sort()).toEqual(["dev.zeta/zeta-one", "dev.zeta/zeta-two"]);
	});

	it("calls only a well-known company's own server official", async () => {
		const notion = entriesOf(await plug(["discover", "notion", "--json"]));
		const official = notion.find((entry) => entry.registryName === "com.notion/mcp");
		const proxy = notion.find((entry) => entry.registryName === "ai.smithery/smithery-notion");
		expect(official).toMatchObject({ official: true, publisher: "notion.com", suggestedName: "notion", install: { kind: "remote", transport: "streamable-http", url: "https://mcp.notion.com/mcp" } });
		expect(proxy).toMatchObject({ official: false, ownDomain: false, publisher: "smithery.ai" });
		// The official entry is listed first.
		expect(notion[0]?.registryName).toBe("com.notion/mcp");

		const github = entriesOf(await plug(["discover", "github-mcp-server", "--json"]))[0];
		expect(github).toMatchObject({ official: true, publisher: "github", suggestedName: "github", title: "GitHub", category: "Code" });

		const rogue = entriesOf(await plug(["discover", "rogue", "--json"]))[0];
		expect(rogue).toMatchObject({ official: false, ownDomain: false, publisher: "rogue.vercel.app" });
		// Owning a domain is said, and isn't the same thing.
		expect(entriesOf(await plug(["discover", "zeta-one", "--json"]))[0]).toMatchObject({ official: false, ownDomain: true, publisher: "zeta.dev" });
	});

	it("puts the company's own server first, found by name or by what it is for", async () => {
		const first = async (query: string) => entriesOf(await plug(["discover", query, "--json"]))[0]?.registryName;
		expect(await first("github")).toBe("io.github.github/github-mcp-server");
		expect(await first("GitHub MCP server")).toBe("io.github.github/github-mcp-server");
		expect(await first("pull request")).toBe("io.github.github/github-mcp-server");
		// Not in the registry: its own address.
		expect(entriesOf(await plug(["discover", "intercom", "--json"]))[0]).toMatchObject({ registryName: "plugboard/intercom", official: true, publisher: "intercom.com", version: "", install: { url: "https://mcp.intercom.com/mcp" } });
		expect(entriesOf(await plug(["discover", "slack", "--json"]))[0]).toMatchObject({ registryName: "plugboard/slack", needsOwnApp: true });
		// Two letters of something else find nothing by accident.
		expect(await first("xq")).toBeUndefined();
	});

	it("adds servers from Claude's and ChatGPT's directories, and says whose list they are on", async () => {
		const music = entriesOf(await plug(["discover", "music", "--json"]));
		expect(music.map((entry) => entry.title).sort()).toEqual(["Music Sticky", "Spotify"]);
		expect(entriesOf(await plug(["discover", "spotify", "--json"]))[0]).toMatchObject({ registryName: "directory/spotify", suggestedName: "spotify", title: "Spotify", official: false, listedBy: ["Claude", "ChatGPT"], publisher: "spotify.com", iconSite: "https://spotify.com", install: { url: "https://mcp.spotify.example/mcp" } });
		// In both: the registry's entry once, with the listing.
		const zeta = entriesOf(await plug(["discover", "zeta-one", "--json"]));
		expect(zeta.filter((entry) => entry.install.url === "https://mcp.zeta.dev/one")).toHaveLength(1);
		expect(zeta[0]).toMatchObject({ registryName: "dev.zeta/zeta-one", listedBy: ["Claude"] });
		expect(JSON.parse((await plug(["discover", "add", "directory/spotify", "--no-connect", "--json"])).out)).toMatchObject({ added: "spotify", entry: { url: "https://mcp.spotify.example/mcp" } });
	});

	it("searches the registry alone while the catalog is down", async () => {
		const other = await mkdtemp(join(tmpdir(), "plug-discover-alone-"));
		const alone = await plug(["discover", "acme", "--json"], { PLUG_HOME: other, PLUG_DIRECTORY_URL: "http://127.0.0.1:9" });
		expect(entriesOf(alone)[0]?.registryName).toBe("io.github.acme/widgets-mcp");
		await rm(other, { recursive: true, force: true });
	});

	it("gives every publisher a turn before one that publishes hundreds", async () => {
		const names = entriesOf(await plug(["discover", "stack", "--json"])).map((entry) => entry.registryName);
		expect(names.slice(0, 3).sort()).toEqual(["com.quiet/stack", "com.bulk/stack-1", "com.bulk/stack-2"].sort());
		expect(names).toHaveLength(6);
	});

	it("skips retired entries", async () => {
		expect(entriesOf(await plug(["discover", "retired", "--json"]))).toEqual([]);
	});

	it("shows a table for people", async () => {
		const result = await plug(["discover", "notion"]);
		expect(result.code).toBe(0);
		expect(result.out).toContain("NAME");
		expect(result.out).toContain("✓ notion.com");
		expect(result.out).toContain("plug discover add <registry name>");
	});

	it("caches the popular list for a day", async () => {
		requests = [];
		const first = JSON.parse((await plug(["discover", "--json"])).out);
		expect(first.source).toBe("popular");
		const names = first.entries.map((entry: { registryName: string }) => entry.registryName);
		expect(names.slice(0, 3)).toEqual(["io.github.github/github-mcp-server", "app.linear/linear", "com.notion/mcp"]);
		// Companies outside the registry are there too; ones that need an app of the person's own are left to search.
		expect(names).toContain("plugboard/datadog");
		expect(names).not.toContain("plugboard/slack");
		expect(first.entries.every((entry: { official: boolean; category?: string }) => entry.official && entry.category)).toBe(true);
		expect(first.cachedAt).toBeNumber();
		const asked = requests.length;
		expect(asked).toBeGreaterThan(0);

		const second = JSON.parse((await plug(["discover", "--json"])).out);
		expect(requests.length).toBe(asked);
		expect(second.cachedAt).toBe(first.cachedAt);
		expect(second.entries).toEqual(first.entries);

		const refreshed = JSON.parse((await plug(["discover", "--json", "--refresh"])).out);
		expect(requests.length).toBeGreaterThan(asked);
		expect(refreshed.cachedAt).toBeGreaterThanOrEqual(first.cachedAt);
		expect(await Bun.file(join(home, "registry", "popular.json")).exists()).toBe(true);
	});

	it("keeps a search for an hour", async () => {
		requests = [];
		const first = JSON.parse((await plug(["discover", "acme", "--json"])).out);
		expect(requests).toHaveLength(1);
		// The same search in other case and spacing comes from the cache.
		const again = JSON.parse((await plug(["discover", "ACME ", "--json"])).out);
		expect(requests).toHaveLength(1);
		expect(again.cachedAt).toBe(first.cachedAt);

		await plug(["discover", "acme", "--json", "--refresh"]);
		expect(requests).toHaveLength(2);
		expect(await Bun.file(join(home, "registry", "searches.json")).exists()).toBe(true);
	});

	it("shows the last list while the registry is down, unless asked to refresh", async () => {
		// Age both lists past their time.
		const age = async (file: string, edit: (cache: any) => void) => {
			const cache = await Bun.file(file).json();
			edit(cache);
			await Bun.write(file, JSON.stringify(cache));
		};
		await age(join(home, "registry", "searches.json"), (cache) => (cache.searches.linear.cachedAt = 1));
		await age(join(home, "registry", "popular.json"), (cache) => (cache.cachedAt = 1));
		failing = true;
		try {
			const search = JSON.parse((await plug(["discover", "linear", "--json"])).out);
			expect(search.cachedAt).toBe(1);
			expect(search.entries[0].registryName).toBe("app.linear/linear");
			expect(JSON.parse((await plug(["discover", "--json"])).out).cachedAt).toBe(1);

			const refreshed = await plug(["discover", "linear", "--refresh"]);
			expect(refreshed.code).toBe(1);
			expect(refreshed.err).toContain("Could not read the MCP Registry");
		} finally {
			failing = false;
		}
	});

	it("takes a search after -- as it is, dashes and all", async () => {
		requests = [];
		const result = await plug(["discover", "--json", "--", "--refresh", "-x"]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out).source).toBe("search");
		expect(new URL(`http://x${requests[0]}`).searchParams.get("search")).toBe("--refresh -x");
	});

	it("limits the list", async () => {
		expect(entriesOf(await plug(["discover", "--json", "--limit", "2"]))).toHaveLength(2);
		expect((await plug(["discover", "--limit", "0"])).code).toBe(2);
	});

	it("fails clearly when the registry cannot be reached", async () => {
		const result = await plug(["discover", "--refresh"], { PLUG_REGISTRY_URL: "http://127.0.0.1:9" });
		expect(result.code).toBe(1);
		expect(result.err).toContain("Could not read the MCP Registry");
	});

	it("has a popular list to show at once, and without a network", async () => {
		const other = await mkdtemp(join(tmpdir(), "plug-discover-first-"));
		const offline = { PLUG_HOME: other, PLUG_REGISTRY_URL: "http://127.0.0.1:9", PLUG_DIRECTORY_URL: "http://127.0.0.1:9" };
		for (const args of [["discover", "--cached", "--json"], ["discover", "--json"]]) {
			const entries = entriesOf(await plug(args, offline));
			expect(entries.length).toBeGreaterThan(50);
			expect(entries[0]).toMatchObject({ registryName: "io.github.github/github-mcp-server", official: true, category: "Code" });
		}
		await rm(other, { recursive: true, force: true });
		// The copy on disk is newer than what ships, whatever its age.
		requests = [];
		expect(entriesOf(await plug(["discover", "--cached", "--json"])).length).toBeLessThan(50);
		expect(requests).toEqual([]);
	});

	it("adds what a list just showed without asking the registry again", async () => {
		await plug(["discover", "zeta-two", "--json"]);
		requests = [];
		expect((await plug(["discover", "add", "dev.zeta/zeta-two", "--no-connect"])).code).toBe(0);
		expect(requests).toEqual([]);
	});

	it("refuses plain http to a remote registry", async () => {
		const result = await plug(["discover", "linear"], { PLUG_REGISTRY_URL: "http://registry.example.com" });
		expect(result.code).toBe(2);
		expect(result.err).toContain("https");
	});
});

describe("plug discover add", () => {
	it("adds a remote server by its URL, and marks it as added", async () => {
		const result = await plug(["discover", "add", "app.linear/linear", "--no-connect", "--note", "from the registry", "--json"]);
		expect(result.err).toBe("");
		expect(JSON.parse(result.out)).toMatchObject({ added: "linear", entry: { url: "https://mcp.linear.app/mcp", note: "from the registry" } });
		expect((await readConfig()).servers.linear).toMatchObject({ url: "https://mcp.linear.app/mcp", note: "from the registry" });

		// The name is taken now, so the next one counts up.
		expect(JSON.parse((await plug(["discover", "add", "app.linear/linear", "--no-connect", "--json"])).out).added).toBe("linear-2");
		expect(entriesOf(await plug(["discover", "linear", "--json"]))[0]?.added).toEqual(["linear", "linear-2"]);
		const named = JSON.parse((await plug(["discover", "add", "app.linear/linear", "--as", "work-linear", "--read-only", "--no-connect", "--json"])).out);
		expect(named).toMatchObject({ added: "work-linear", entry: { readOnly: true } });
	});

	it("asks for a missing header, then keeps it in the vault", async () => {
		const missing = await plug(["discover", "add", "ai.smithery/smithery-notion", "--no-connect", "--json"]);
		expect(missing.code).toBe(2);
		expect(JSON.parse(missing.out)).toEqual({
			missing: [{ name: "Authorization", kind: "header", description: "Smithery key. Format: Bearer {smithery_api_key}", required: true, secret: true }],
		});
		expect((await plug(["discover", "add", "ai.smithery/smithery-notion", "--no-connect"])).err).toContain("--header 'Authorization=…'");

		const given = await plug(["discover", "add", "ai.smithery/smithery-notion", "--header", "Authorization=Bearer sk-smithery-123", "--no-connect"]);
		expect(given.code).toBe(0);
		expect(await configText()).not.toContain("sk-smithery-123");
		expect((await readConfig()).servers["smithery-notion"]?.headers).toEqual({ Authorization: "Bearer ${secret:smithery-notion-authorization}" });
		expect((await plug(["secret", "ls"])).out).toContain("smithery-notion-authorization");
	});

	it("adds an npm package as an npx command", async () => {
		const missing = await plug(["discover", "add", "io.github.acme/widgets-mcp", "--no-connect"]);
		expect(missing.code).toBe(2);
		expect(missing.err).toContain("WIDGET_KEY");
		expect(missing.err).toContain("--env 'WIDGET_KEY=…'");
		expect(JSON.parse((await plug(["discover", "add", "io.github.acme/widgets-mcp", "--no-connect", "--json"])).out)).toEqual({
			missing: [{ name: "WIDGET_KEY", kind: "env", description: "Your widget key", required: true, secret: true }],
		});
		// Nothing was written for the failed attempts.
		expect(Object.keys((await readConfig()).servers)).not.toContain("widgets");

		const added = await plug(["discover", "add", "io.github.acme/widgets-mcp", "--env", "WIDGET_KEY=wk-live-456", "--no-connect"]);
		expect(added.code).toBe(0);
		expect(added.out).toContain("moved to the vault");
		expect(await configText()).not.toContain("wk-live-456");
		expect((await readConfig()).servers.widgets).toMatchObject({ command: "npx", args: ["-y", "@acme/widgets-mcp@1.2.3"], env: { WIDGET_KEY: "${secret:widgets-widget_key}" } });
		expect((await plug(["secret", "ls"])).out).toContain("widgets-widget_key");
		expect(entriesOf(await plug(["discover", "widgets", "--json"]))[0]?.added).toEqual(["widgets"]);
	});

	it("adds a company's own address that isn't in the registry, and says when it needs an app", async () => {
		const added = await plug(["discover", "add", "plugboard/intercom", "--no-connect", "--json"]);
		expect(JSON.parse(added.out)).toMatchObject({ added: "intercom", entry: { url: "https://mcp.intercom.com/mcp" } });
		expect((await plug(["discover", "add", "plugboard/slack", "--no-connect"])).out).toMatch(/api\.slack\.com\/apps with the redirect URL http:\/\/127\.0\.0\.1:\d+\/oauth\/callback[\s\S]*plug edit slack --client-id <its id> --client-secret -[\s\S]*plug auth slack/);
		expect((await plug(["discover", "add", "plugboard/render", "--no-connect"])).err).toContain("--header 'Authorization=…'");
		expect((await plug(["discover", "add", "plugboard/nobody", "--no-connect"])).err).toContain("No server named");
	});

	it("asks for a key the server can't do without, though the registry calls it optional", async () => {
		const github = await plug(["discover", "add", "io.github.github/github-mcp-server", "--no-connect"]);
		expect(github.code).toBe(2);
		expect(github.err).toContain("personal access token");
		expect((await plug(["discover", "add", "io.github.github/github-mcp-server", "--header", "Authorization=Bearer ghp-made-up", "--no-connect"])).code).toBe(0);
		expect(await configText()).not.toContain("ghp-made-up");
	});

	it("rejects the wrong kind of credential and unknown names", async () => {
		const wrong = await plug(["discover", "add", "app.linear/linear", "--env", "A=b", "--no-connect"]);
		expect(wrong.code).toBe(2);
		expect(wrong.err).toContain("--header");
		const unknown = await plug(["discover", "add", "com.nobody/nothing"]);
		expect(unknown.code).toBe(2);
		expect(unknown.err).toContain("No server named");
	});
});
