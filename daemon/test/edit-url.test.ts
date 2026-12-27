import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/file.ts";
import { Vault } from "../src/secrets/vault.ts";

/** `plug edit <server> --url`: a server that moved gets its new address and keeps everything else. */
const daemonDir = join(import.meta.dir, "..");
const main = join(daemonDir, "src", "main.ts");
let home: string;
let env: Record<string, string>;
/** Each request's path and its x-api-key. */
const seen: { path: string; key: string | null }[] = [];

/** One MCP server that moved: /old answers 404, /new works. */
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const { pathname } = new URL(request.url);
		seen.push({ path: pathname, key: request.headers.get("x-api-key") });
		if (pathname !== "/new") return new Response("gone", { status: 404 });
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const { id, method } = (await request.json()) as { id?: number; method: string };
		if (id === undefined) return new Response(null, { status: 202 });
		if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "moved", version: "1" } } });
		if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "find", inputSchema: { type: "object" } }] } });
		return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
	},
});
const at = (path: string) => `http://127.0.0.1:${server.port}${path}`;

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const servers = async () => parseConfig(await Bun.file(env.PLUG_CONFIG as string).text()).config.servers;
const vault = () => new Vault(join(home, "vault.enc"));
const signIn = (name: string) => vault().set(`oauth:${name}`, JSON.stringify({ serverUrl: at("/old"), tokens: { access_token: "old", token_type: "Bearer" } }));

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-edit-url-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, OTEL_SDK_DISABLED: "true" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ servers: {} }));
	expect((await plug("add", "moved", at("/old"), "--header", "x-api-key=k-1", "--note", "Work account", "--read-only", "--no-connect")).code).toBe(0);
	expect((await plug("add", "local", "--no-connect", "--", process.execPath, "nothing.mjs")).code).toBe(0);
});

afterAll(async () => {
	server.stop(true);
	await rm(home, { recursive: true, force: true });
});

describe("plug edit --url", () => {
	it("refuses a URL that can't work, and leaves the server and its sign-in as they were", async () => {
		await signIn("moved");
		const before = await servers();
		for (const url of ["not a url", "ftp://example.com/mcp", "", "https://${secret:HOST}/mcp?api_key=k-2"]) {
			const refused = await plug("edit", "moved", "--url", url);
			expect(refused.code).toBe(2);
			expect(refused.err).toContain("URL");
		}
		expect(await servers()).toEqual(before);
		expect(await vault().get("oauth:moved")).toBeDefined();
		expect(await vault().get("secret:moved-api_key")).toBeUndefined();
	}, 30_000);

	it("keeps the sign-in when the address is the same", async () => {
		const same = await plug("edit", "moved", "--url", at("/old"));
		expect(same.code).toBe(0);
		expect(same.out).toContain("already");
		expect(await vault().get("oauth:moved")).toBeDefined();
	}, 30_000);

	it("moves the server: the note, read-only, and key stay, the old sign-in goes, and its tools load", async () => {
		seen.length = 0;
		const edited = await plug("edit", "moved", "--url", at("/new"), "--json");
		expect(edited.code).toBe(0);
		expect(JSON.parse(edited.out)).toMatchObject({ server: "moved", url: at("/new"), changed: true, signedOut: true, keys: ["x-api-key"], refresh: { ok: true, tools: 1 } });
		expect((await servers()).moved).toMatchObject({ url: at("/new"), note: "Work account", readOnly: true, headers: { "x-api-key": "${secret:moved-x-api-key}" } });
		// Tokens belong to the address they were given for.
		expect(await vault().get("oauth:moved")).toBeUndefined();
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((request) => request.path === "/new" && request.key === "k-1")).toBe(true);
	}, 30_000);

	it("keeps a key in the address out of the config", async () => {
		expect((await plug("edit", "moved", "--url", `${at("/new")}?api_key=k-3`, "--no-connect")).code).toBe(0);
		expect((await servers()).moved).toMatchObject({ url: `${at("/new")}?api_key=\${secret:moved-api_key}` });
		expect(await vault().get("secret:moved-api_key")).toBe("k-3");
	}, 30_000);

	/** What the Mac app does for a server that moved: change the URL, wait a moment, then ask the daemon to reconnect. */
	it("gets a running daemon from an error to connected", async () => {
		expect((await plug("edit", "moved", "--url", at("/old"), "--no-connect")).code).toBe(0);
		const daemon = Bun.spawn([process.execPath, main, "daemon", "run"], { cwd: daemonDir, env, stdout: "ignore", stderr: "ignore" });
		try {
			const port = async () => parseConfig(await Bun.file(env.PLUG_CONFIG as string).text()).config.port;
			const up = async () => fetch(`http://127.0.0.1:${await port()}/api/health`).then((response) => response.ok, () => false);
			for (let tries = 0; tries < 100 && !(await up()); tries++) await Bun.sleep(50);
			const token = (await Bun.file(join(home, "token")).text()).trim();
			const api = async (path: string, body?: unknown) =>
				(await fetch(`http://127.0.0.1:${await port()}${path}`, { headers: { authorization: `Bearer ${token}` }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) })).json();
			const status = async () => ((await api("/api/status")) as { servers: { name: string }[] }).servers.find((s) => s.name === "moved");
			const reconnect = () => api("/api/refresh", { servers: ["moved"], reset: true });

			await reconnect();
			// The app reads the reason from the message, and shows the user (never agents) the server's reply.
			expect(await status()).toMatchObject({ status: "error", usable: false, message: expect.stringContaining("HTTP 404"), health: { detail: expect.stringContaining("gone") } });
			expect((await plug("edit", "moved", "--url", at("/new"), "--no-connect")).code).toBe(0);
			await Bun.sleep(450);
			await reconnect();
			expect(await status()).toMatchObject({ status: "connected", usable: true, tools: 1, url: at("/new") });
			// The app asks before a key changes hands, so it has to know there is one; never which.
			expect(await status()).toMatchObject({ keyHeaders: ["x-api-key"] });
			expect(JSON.stringify(await status())).not.toContain("k-1");
		} finally {
			daemon.kill();
			await daemon.exited;
		}
	}, 30_000);

	it("says why a local server has no address to change", async () => {
		const local = await plug("edit", "local", "--url", at("/new"));
		expect(local.code).toBe(2);
		expect(local.err).toContain("local server");
	}, 30_000);
});
