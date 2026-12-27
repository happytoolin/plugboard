import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDrawable, isSquare, measure } from "../src/brand/image.ts";
import { displayName, respell } from "../src/brand/names.ts";
import type { ServerConfig } from "../src/config/types.ts";
import { serverIcon, siteIcon } from "../src/server/icons.ts";

/** Names and icons of servers (src/brand, src/server/icons.ts), with every web request answered here. */
describe("a server's name for showing", () => {
	it("spells what the user typed the way people write it", () => {
		const names = ["linear", "clickhouse-cloud", "posthog", "aws", "chrome-devtools", "laminar-dev", "datadog-2", "github", "my_postgres_db", "acme-api", "helium"];
		expect(names.map((name) => displayName(name))).toEqual(["Linear", "ClickHouse Cloud", "PostHog", "AWS", "Chrome DevTools", "Laminar Dev", "Datadog 2", "GitHub", "My Postgres DB", "Acme API", "Helium"]);
	});

	it("keeps capitals the user typed", () => {
		expect(displayName("Vercel")).toBe("Vercel");
		expect(displayName("myTeam-Linear")).toBe("myTeam Linear");
	});

	it("takes the spelling, never the name, from what the server calls itself", () => {
		expect(displayName("lancedb", { title: "LanceDB MCP Server" })).toBe("LanceDB");
		expect(displayName("lancedb-work", { title: "LanceDB" })).toBe("LanceDB Work");
		expect(displayName("helium", { title: "Chrome DevTools" })).toBe("Helium");
	});

	it("respells single brand words in other titles", () => {
		expect(respell("Paypal and Gitlab tools")).toBe("PayPal and GitLab tools");
		expect(respell("Close the Linear issue")).toBe("Close the Linear issue");
	});
});

const png = (width: number, height: number) => {
	const data = new Uint8Array(32);
	const view = new DataView(data.buffer);
	view.setUint32(0, 0x89504e47);
	view.setUint32(16, width);
	view.setUint32(20, height);
	return data;
};
const text = (value: string) => new TextEncoder().encode(value);
const LETTER = text('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64"><rect width="64" height="64"/><text x="32" y="33">N</text></svg>');
const WORDMARK = text('<svg viewBox="0 0 300 100"><path d="M0 0h300v100"/></svg>');

describe("measuring a picture", () => {
	it("reads the size of each kind from its first bytes", () => {
		expect(measure(png(128, 64))).toEqual({ width: 128, height: 64, vector: false });
		expect(measure(new Uint8Array([0, 0, 1, 0, 2, 0, 16, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ width: 256, height: 256, vector: false });
		expect(measure(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 90, 0, 120, 3]))).toEqual({ width: 120, height: 90, vector: false });
		expect(measure(WORDMARK)).toEqual({ width: 300, height: 100, vector: true });
		expect(measure(text("<html>"))).toBeUndefined();
		expect(isSquare({ width: 300, height: 100, vector: true })).toBe(false);
	});

	it("refuses letters in a box and what macOS can't draw", () => {
		expect(isDrawable(LETTER)).toBe(false);
		expect(isDrawable(text('<svg viewBox="0 0 9 9"><image href="data:image/png;base64,AA"/></svg>'))).toBe(false);
		expect(isDrawable(WORDMARK)).toBe(true);
		expect(isDrawable(png(1, 1))).toBe(true);
	});
});

describe("finding an icon", () => {
	const real = globalThis.fetch;
	const before = { home: process.env.PLUG_HOME, directory: process.env.PLUG_DIRECTORY_URL };
	let home: string;
	let asked: string[] = [];
	let web: Record<string, { type: string; data: Uint8Array }> = {};
	const image = (data: Uint8Array, type = "image/png") => ({ type, data });
	const http = (url: string): ServerConfig => ({ kind: "http", url, headers: {}, readOnly: false, enabled: true, disabledTools: [], unwrap: false }) as ServerConfig;
	const LOGO = "https://integrations.sh/logo/";

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "plug-brand-"));
		process.env.PLUG_HOME = home;
		delete process.env.PLUG_DIRECTORY_URL;
		await mkdir(join(home, "registry"), { recursive: true });
		await Bun.write(join(home, "registry", "directory.json"), JSON.stringify({ key: "v1|https://integrations.sh", cachedAt: Date.now(), entries: [], domains: ["listed.example"] }));
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			const found = web[url];
			return found ? new Response(found.data as BodyInit, { headers: { "content-type": found.type } }) : new Response("no", { status: 404 });
		}) as typeof fetch;
	});
	beforeEach(() => {
		asked = [];
		web = {};
	});
	afterAll(async () => {
		globalThis.fetch = real;
		if (before.home === undefined) delete process.env.PLUG_HOME;
		else process.env.PLUG_HOME = before.home;
		if (before.directory !== undefined) process.env.PLUG_DIRECTORY_URL = before.directory;
		await rm(home, { recursive: true, force: true });
	});

	it("takes the server's own icon first, then its company's logo", async () => {
		web = { "https://cdn.example/own.png": image(png(256, 256)), [`${LOGO}linear.app?sz=128`]: image(png(128, 128)) };
		expect((await serverIcon("own", http("https://mcp.linear.app/mcp"), [{ src: "https://cdn.example/own.png" }]))?.data).toEqual(png(256, 256));
		expect(asked).toEqual(["https://cdn.example/own.png"]);
		web = { "https://integrations.sh/logo/vercel.com?sz=128": image(png(128, 128)) };
		expect((await siteIcon("https://vercel.com"))?.data).toEqual(png(128, 128));
	});

	it("passes over a letter, a tiny icon, and a wordmark for a good one", async () => {
		web = {
			[`${LOGO}render.com?sz=128`]: image(LETTER, "image/svg+xml"),
			"https://render.com/": { type: "text/html", data: text('<link rel="icon" href="/w.svg"><link rel="icon" href="/16.png" sizes="16x16">') },
			"https://render.com/w.svg": image(WORDMARK, "image/svg+xml"),
			"https://render.com/16.png": image(png(16, 16)),
			"https://www.google.com/s2/favicons?domain=render.com&sz=128": image(png(64, 64)),
		};
		expect((await siteIcon("https://render.com"))?.data).toEqual(png(64, 64));
		// Nothing better: the wordmark after all.
		web = { [`${LOGO}only-words.example?sz=128`]: image(WORDMARK, "image/svg+xml") };
		expect((await siteIcon("https://only-words.example"))?.type).toBe("image/svg+xml");
	});

	it("tells icon services nothing that isn't public: no unknown host, and no tenant of a known company", async () => {
		await serverIcon("private", http("https://mcp.secret-startup.example/mcp"));
		await serverIcon("tenant", http("https://acme-corp.listed.example/mcp"));
		await serverIcon("shared", http("https://my-deployment.vercel.app/mcp"));
		await serverIcon("local", http("http://localhost:9/mcp"));
		const services = asked.filter((url) => /integrations\.sh|google\.com|duckduckgo\.com/.test(url));
		expect(services.length).toBeGreaterThan(0);
		for (const url of services) expect(url).toMatch(/[/=]listed\.example(\?|&|\.ico)/);
	});

	it("knows the company behind a host of another name, and brands inside a larger company", async () => {
		await serverIcon("aws", http("https://aws-mcp.us-east-1.api.aws/mcp"));
		expect(asked).toContain("https://aws.amazon.com/");
		expect(asked.some((url) => url.startsWith(LOGO))).toBe(false);
	});

	it("uses the GitHub account behind a package", async () => {
		web = { "https://registry.npmjs.org/@acme%2Fwidgets/latest": { type: "application/json", data: text('{"repository":{"url":"git+https://github.com/acme/widgets.git"}}') }, "https://github.com/acme.png?size=128": image(png(128, 128)) };
		expect((await serverIcon("widgets", { kind: "stdio", command: "npx", args: ["-y", "@acme/widgets@1.2.3"], env: {} } as unknown as ServerConfig))?.data).toEqual(png(128, 128));
	});

	it("keeps the logo service's pictures a day, as its headers allow, and others longer", async () => {
		web = { [`${LOGO}stripe.com?sz=128`]: image(png(128, 128)) };
		await siteIcon("https://stripe.com");
		asked = [];
		await siteIcon("https://stripe.com");
		expect(asked).toEqual([]);
		const file = join(home, "icons", "site-stripe.com.json");
		const meta = await Bun.file(file).json();
		expect(meta.until - meta.fetchedAt).toBe(24 * 60 * 60_000);
		// A day later, and the service is gone: the old copy isn't used any more.
		await Bun.write(file, JSON.stringify({ ...meta, until: Date.now() - 1 }));
		web = {};
		expect(await siteIcon("https://stripe.com")).toBeUndefined();
	});
});
