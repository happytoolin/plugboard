import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { chmod, lstat, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@plugboard/mcp";

/** The daemon over HTTP, the stdio bridge to it, and plug connect, all in a temp home. */
const daemon = join(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "echo-server.mjs");
let home: string;
let env: Record<string, string>;
let base: string;
let token: string;
let stop: () => Promise<void>;

async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

async function plug(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, join(daemon, "src", "main.ts"), ...args], { cwd: daemon, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-daemon-"));
	const port = await freePort();
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, T3CODE_HOME: "" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: process.env.HOME } }));
	// A short approval timeout, so a test that fails before answering cannot hold the run for minutes.
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ port, servers: {}, approvals: { timeoutMs: 15_000 } }));
	await plug("add", "echo", "--", process.execPath, fixture, "legacy");
	// Run the daemon in this process, against the temp home.
	process.env.PLUG_HOME = env.PLUG_HOME;
	process.env.PLUG_CONFIG = env.PLUG_CONFIG;
	const { startDaemon } = await import("../src/server/daemon.ts");
	const running = await startDaemon({ configPath: env.PLUG_CONFIG });
	base = `http://127.0.0.1:${running.port}`;
	token = running.token;
	stop = running.stop;
});

afterAll(async () => {
	await stop?.();
	await rm(home, { recursive: true, force: true });
});

describe("daemon HTTP", () => {
	it("answers health without a token and everything else only with it", async () => {
		expect(((await (await fetch(`${base}/api/health`)).json()) as { ok: boolean }).ok).toBe(true);
		expect((await fetch(`${base}/api/status`)).status).toBe(401);
		expect((await fetch(`${base}/api/status`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
		const status = (await (await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` } })).json()) as { servers: { name: string; tools: number }[] };
		expect(status.servers).toEqual([expect.objectContaining({ name: "echo", tools: 3 })]);
	});

	it("rejects requests from other origins", async () => {
		const response = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" } });
		expect(response.status).toBe(403);
	});

	for (const negotiation of ["auto", "legacy"] as const) {
		it(`serves MCP over HTTP (${negotiation} client)`, async () => {
			const client = new McpClient({ name: "http-agent", version: "1", negotiation });
			await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
			expect(client.era).toBe(negotiation === "auto" ? "modern" : "legacy");
			expect((await client.listTools()).map((t) => t.name)).toEqual(["search", "describe", "execute", "call"]);
			const run = await client.callTool("execute", { code: `return (await tools.echo__add({ a: 20, b: 22 })).sum;` });
			expect(text(run)).toContain("42");
			await client.close();
		});
	}
});

describe("plug mcp bridge", () => {
	for (const negotiation of ["auto", "legacy"] as const) {
		it(`relays a stdio client to the daemon (${negotiation} client)`, async () => {
			const client = new McpClient({ name: `bridged-${negotiation}`, version: "1", negotiation });
			await client.connect(new StdioTransport({ command: process.execPath, args: [join(daemon, "src", "main.ts"), "mcp"], env, cwd: daemon }));
			expect(client.era).toBe(negotiation === "auto" ? "modern" : "legacy");
			const called = await client.callTool("call", { tool: "echo__echo", args: { text: "via daemon" } });
			expect(text(called)).toBe("echo: via daemon");
			await client.close();
			// The daemon, not the bridge process, made the call.
			const log = (await (await fetch(`${base}/api/log?limit=5`, { headers: { authorization: `Bearer ${token}` } })).json()) as { client: string }[];
			expect(log.some((entry) => entry.client === `bridged-${negotiation}`)).toBe(true);
		}, 20_000);
	}
});

describe("plug connect", () => {
	it("adds and removes the plugboard entry in a JSON client config, with a backup", async () => {
		const file = join(home, ".cursor", "mcp.json");
		await Bun.write(file, JSON.stringify({ mcpServers: { other: { url: "https://x.example/mcp" } } }, null, 2));
		const connected = await plug("connect", "cursor");
		expect(connected.code).toBe(0);
		const config = JSON.parse(await Bun.file(file).text());
		expect(config.mcpServers.other).toBeDefined();
		expect(config.mcpServers.plugboard.args.at(-1)).toBe("mcp");
		expect(connected.out).toContain("Backup of the previous config");
		await plug("connect", "cursor", "--undo");
		const undone = JSON.parse(await Bun.file(file).text());
		expect(undone.mcpServers.plugboard).toBeUndefined();
		expect(undone.mcpServers.other).toBeDefined();
	});

	it("gives Pi Plugboard's tools directly, not inside Pi's own code mode", async () => {
		const file = join(home, ".pi", "agent", "mcp.json");
		expect((await plug("connect", "pi")).code).toBe(0);
		const config = JSON.parse(await Bun.file(file).text());
		expect(config.mcpServers.plugboard).toMatchObject({ exposure: "direct" });
		expect(config.mcpServers.plugboard.args.at(-1)).toBe("mcp");
	});

	it("adds itself to T3 Code in T3 Code's own shape, and leaves its other settings alone", async () => {
		const file = join(home, ".t3", "userdata", "settings.json");
		const before = { defaultRuntimeMode: "full-access", mcpServers: { notes: { enabled: false, transport: { type: "http", url: "https://notes.example/mcp", headers: [] } } }, favorites: [{ provider: "codex", model: "m" }] };
		await Bun.write(file, JSON.stringify(before, null, 2));
		await chmod(file, 0o600);
		const row = async () => (JSON.parse((await plug("connect", "--json")).out) as { clients: { id: string; present: boolean; connected: boolean }[] }).clients.find((c) => c.id === "t3-code");
		expect(await row()).toMatchObject({ present: true, connected: false });
		const connected = await plug("connect", "t3-code");
		expect(connected.code).toBe(0);
		expect(connected.out).not.toContain("Restart");
		const after = JSON.parse(await Bun.file(file).text());
		expect(after.mcpServers.plugboard).toMatchObject({ enabled: true, transport: { type: "stdio", env: [] } });
		expect(after.mcpServers.plugboard.transport.args.at(-1)).toBe("mcp");
		expect({ ...after, mcpServers: { notes: after.mcpServers.notes } }).toEqual(before);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(await row()).toMatchObject({ connected: true });
		// Switched off in T3 Code: its agents don't have Plugboard, whatever the file says.
		await Bun.write(file, JSON.stringify({ ...after, mcpServers: { plugboard: { ...after.mcpServers.plugboard, enabled: false } } }));
		expect(await row()).toMatchObject({ connected: false });
		await Bun.write(file, JSON.stringify(after, null, 2));
		await plug("connect", "t3-code", "--undo");
		expect(JSON.parse(await Bun.file(file).text())).toEqual(before);
		expect([...new Bun.Glob("*").scanSync({ cwd: dirname(file), dot: true })]).toEqual(["settings.json"]);
	});

	it("leaves a client's file alone when it isn't valid JSON, and keeps a linked one linked", async () => {
		const file = join(home, ".t3", "userdata", "settings.json");
		await Bun.write(file, '{ "favorites": [ }');
		const refused = await plug("connect", "t3-code");
		expect(refused.code).not.toBe(0);
		expect(refused.err).toContain("isn't valid JSON");
		expect(await Bun.file(file).text()).toBe('{ "favorites": [ }');
		const dotfile = join(home, "dotfiles", "t3.json");
		await Bun.write(dotfile, "{}");
		await rm(file);
		await symlink(dotfile, file);
		expect((await plug("connect", "t3-code")).code).toBe(0);
		expect((await lstat(file)).isSymbolicLink()).toBe(true);
		expect(JSON.parse(await Bun.file(dotfile).text()).mcpServers.plugboard.enabled).toBe(true);
	});

	it("rejects sign-in for local servers through the daemon", async () => {
		const response = await fetch(`${base}/api/auth/start`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ server: "echo" }) });
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: string }).error).toContain("local server");
	});
});

describe("app API", () => {
	const auth = () => ({ authorization: `Bearer ${token}` });

	it("serves a server's own icon from its server info", async () => {
		// The HTTP tests above connected echo, so its server info (with the icon) is known.
		const response = await fetch(`${base}/api/icons/echo`, { headers: auth() });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/png");
		expect(new Uint8Array(await response.arrayBuffer()).slice(1, 4)).toEqual(new TextEncoder().encode("PNG"));
		expect((await fetch(`${base}/api/icons/nope`, { headers: auth() })).status).toBe(404);
		expect((await fetch(`${base}/api/icons/echo`)).status).toBe(401);
	});

	it("lists a server's tools with whether each is on and its policy", async () => {
		const tools = (await (await fetch(`${base}/api/tools?server=echo`, { headers: auth() })).json()) as { id: string; on: boolean; policy: { level: string } }[];
		expect(tools.map((t) => t.id).sort()).toEqual(["echo__add", "echo__echo", "echo__fail"]);
		expect(tools.every((t) => t.on)).toBe(true);
		expect(tools.find((t) => t.id === "echo__add")?.policy.level).toBe("allow");
		expect((await fetch(`${base}/api/tools?server=nope`, { headers: auth() })).status).toBe(404);
	});

	it("only looks up site icons over https", async () => {
		expect((await fetch(`${base}/api/site-icon?url=${encodeURIComponent("http://127.0.0.1:9/")}`, { headers: auth() })).status).toBe(404);
		expect((await fetch(`${base}/api/site-icon?url=not-a-url`, { headers: auth() })).status).toBe(404);
		expect((await fetch(`${base}/api/site-icon?url=https://example.com`)).status).toBe(401);
	});

	it("answers 404 for traces it does not have", async () => {
		expect((await fetch(`${base}/api/traces/abcdef12`, { headers: auth() })).status).toBe(404);
	});

	it("answers every error as { error, code } with a fitting status", async () => {
		const call = async (path: string, init: RequestInit = {}) => {
			const response = await fetch(`${base}${path}`, { ...init, headers: auth() });
			return { status: response.status, allow: response.headers.get("allow"), body: (await response.json()) as { error: string; code: string } };
		};
		expect(await call("/api/nowhere")).toMatchObject({ status: 404, body: { code: "not_found" } });
		expect(await call("/elsewhere")).toMatchObject({ status: 404, body: { code: "not_found" } });
		expect(await call("/api/status", { method: "DELETE" })).toMatchObject({ status: 405, allow: "GET", body: { code: "method_not_allowed" } });
		expect(await call("/api/approvals/abcdef12", { method: "POST", body: "{not json" })).toMatchObject({ status: 400, body: { code: "invalid_json" } });
		expect(await call("/api/approvals/abcdef12", { method: "POST", body: JSON.stringify({ answer: "maybe" }) })).toMatchObject({ status: 400, body: { code: "bad_request" } });
		expect(await call("/api/approvals/abcdef12", { method: "POST", body: JSON.stringify({ answer: "once" }) })).toMatchObject({ status: 404, body: { code: "not_found" } });
		expect(await call("/api/approvals?wait=1&after=soon")).toMatchObject({ status: 400, body: { code: "bad_request" } });
		expect(await call("/api/refresh", { method: "POST", body: JSON.stringify({ servers: "echo" }) })).toMatchObject({ status: 400, body: { code: "bad_request" } });
		expect(await call("/api/tools")).toMatchObject({ status: 400, body: { error: "Pass ?server=<name>.", code: "bad_request" } });
		expect(await call("/api/tools?server=nope")).toMatchObject({ status: 404, body: { error: 'No server named "nope".', code: "not_found" } });
		expect(await call("/api/auth/start", { method: "POST", body: JSON.stringify({ server: "nope" }) })).toMatchObject({ status: 404, body: { code: "not_found" } });
		expect(await call("/api/log?limit=lots")).toMatchObject({ status: 400, body: { code: "bad_request" } });
		expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({ code: "unauthorized" });
	});
});

describe("sign-in pages", () => {
	let provider: ReturnType<typeof Bun.serve>;
	let registrations = 0;
	beforeAll(async () => {
		// A server that needs OAuth, with an authorization server whose token endpoint refuses every code.
		provider = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				const url = new URL(request.url);
				const origin = `http://127.0.0.1:${provider.port}`;
				if (url.pathname === "/mcp") return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` } });
				if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read", "write"] });
				if (url.pathname === "/.well-known/oauth-authorization-server") {
					return Response.json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, response_types_supported: ["code"], scopes_supported: ["read", "write", "offline_access"], code_challenge_methods_supported: ["S256"] });
				}
				if (url.pathname === "/register") {
					registrations++;
					return Response.json({ ...((await request.json()) as object), client_id: "test-client" }, { status: 201 });
				}
				if (url.pathname === "/token") return Response.json({ error: "invalid_grant", error_description: "the code was refused" }, { status: 400 });
				return new Response("not found", { status: 404 });
			},
		});
		expect((await plug("add", "oauthy", `http://127.0.0.1:${provider.port}/mcp`, "--auth", "oauth", "--note", "Test provider", "--no-connect")).code).toBe(0);
		// A second server for the same service: its sign-in is another account.
		expect((await plug("add", "oauthy-work", `http://127.0.0.1:${provider.port}/mcp`, "--auth", "oauth", "--no-connect")).code).toBe(0);
		// The daemon watches the config; wait until it knows the new server.
		for (let i = 0; i < 50; i++) {
			const status = (await (await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` } })).json()) as { servers: { name: string }[] };
			if (status.servers.some((s) => s.name === "oauthy")) break;
			await Bun.sleep(100);
		}
	});
	afterAll(async () => {
		provider?.stop(true);
		await plug("rm", "oauthy");
		await plug("rm", "oauthy-work");
	});

	const start = async () => {
		const response = await fetch(`${base}/api/auth/start`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ server: "oauthy" }) });
		expect(response.status).toBe(200);
		return (await response.json()) as { flowId: string; startUrl: string; authorizationUrl: string };
	};

	it("shows where the user is going before sending them, and lets them cancel", async () => {
		const flow = await start();
		expect(flow.flowId).toMatch(/^[0-9a-f]{32}$/);
		expect(flow.startUrl).toBe(`${base}/oauth/start/${flow.flowId}`);
		const page = await fetch(flow.startUrl);
		const html = await page.text();
		expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(page.headers.get("referrer-policy")).toBe("no-referrer");
		expect(html).toContain("Sign in to oauthy");
		expect(html).toContain(`127.0.0.1:${provider.port}`);
		expect(html).toContain("Stay signed in");
		expect(html).toContain("Test provider");
		expect(html).toContain("You already use");
		expect(html).toContain("oauthy-work");
		expect(html).toContain(`href="${new URL(flow.authorizationUrl).href.replaceAll("&", "&amp;")}"`);

		const cancelled = await (await fetch(`${base}/oauth/cancel/${flow.flowId}`)).text();
		expect(cancelled).toContain("Sign-in cancelled");
		const status = (await (await fetch(`${base}/api/auth/flows/${flow.flowId}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { status: string };
		expect(status.status).toBe("error");
		// A guessed or unknown flow id gets nothing.
		expect((await fetch(`${base}/oauth/start/${"0".repeat(32)}`)).status).toBe(404);
	});

	it("answers the redirect at once with a finishing page, then shows the result", async () => {
		const flow = await start();
		const state = new URL(flow.authorizationUrl).searchParams.get("state") ?? "";
		const finishing = await (await fetch(`${base}/oauth/callback?code=abc&state=${encodeURIComponent(state)}`)).text();
		expect(finishing).toContain("Finishing sign-in to oauthy");
		expect(finishing).toContain(`url=/oauth/done/${flow.flowId}`);
		const done = await (await fetch(`${base}/oauth/done/${flow.flowId}`)).text();
		expect(done).toContain("Sign-in to oauthy failed");
		expect(done).toContain("the code was refused");
		// The same state cannot be used twice.
		expect((await fetch(`${base}/oauth/callback?code=abc&state=${encodeURIComponent(state)}`)).status).toBe(404);
	});

	it("registers again when the stored registration is for another port", async () => {
		await start();
		const before = registrations;
		await start();
		expect(registrations).toBe(before);
		// As if Plugboard had moved from its old fixed port.
		const { vaultOAuthStore } = await import("../src/secrets/oauth-store.ts");
		const store = vaultOAuthStore("oauthy");
		const stored = await store.load();
		await store.save({ ...stored, clientInformation: { client_id: "old-client", redirect_uris: ["http://127.0.0.1:4777/oauth/callback"] } });
		const flow = await start();
		expect(registrations).toBe(before + 1);
		const authorize = new URL(flow.authorizationUrl).searchParams;
		expect(authorize.get("client_id")).toBe("test-client");
		expect(authorize.get("redirect_uri")).toBe(`${base}/oauth/callback`);
	});
});

describe("approvals", () => {
	const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
	const until = async (check: () => Promise<boolean>) => {
		for (let i = 0; i < 100; i++) {
			if (await check()) return;
			await Bun.sleep(50);
		}
		throw new Error("timed out waiting");
	};
	const policyOf = async (id: string) => ((await (await api("/api/tools?server=echo")).json()) as { id: string; policy: { level: string } }[]).find((t) => t.id === id)?.policy.level;
	type Pending = { id: string; toolId: string; client: string; why: string; args: string; script?: string };
	const nextPending = async () => {
		let pending: Pending[] = [];
		await until(async () => (pending = ((await (await api("/api/approvals")).json()) as { pending: Pending[] }).pending).length > 0);
		return pending[0] as Pending;
	};
	let client: McpClient;

	beforeAll(async () => {
		await plug("policy", "set", "echo__add", "ask");
		await until(async () => (await policyOf("echo__add")) === "ask");
		// A 2026-era client names itself on every request; older stateless HTTP clients are named by the bridge.
		client = new McpClient({ name: "approval-agent", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
	});

	// Whatever a test left waiting is denied, so it cannot leak into the next one.
	afterEach(async () => {
		const { pending } = (await (await api("/api/approvals")).json()) as { pending: Pending[] };
		await Promise.all(pending.map((p) => api(`/api/approvals/${p.id}`, { method: "POST", body: JSON.stringify({ answer: "deny" }) })));
	});

	afterAll(async () => {
		await client?.close();
		await plug("policy", "rm", "echo__add");
	});

	it("holds a script's call until the user approves it, then the script finishes", async () => {
		const run = client.callTool("execute", { code: "return (await tools.echo__add({ a: 2, b: 3 })).sum;" });
		const approval = await nextPending();
		expect(approval).toMatchObject({ toolId: "echo__add", client: "approval-agent", why: expect.stringContaining("asks before this tool runs") });
		expect(approval.args).toContain('"a": 2');
		expect(approval.script).toContain("tools.echo__add");
		expect((await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "once" }) })).status).toBe(200);
		expect(text(await run)).toContain("5");
		// Answered once: a second answer finds nothing waiting.
		expect((await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "once" }) })).status).toBe(404);
	});

	it("tells the agent the user declined, with no way to approve it itself", async () => {
		const call = client.callTool("call", { tool: "echo__add", args: { a: 1, b: 1 } });
		const approval = await nextPending();
		await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "deny" }) });
		const result = await call;
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("declined in the Plugboard app");
		expect(text(result)).not.toContain(approval.id);
		expect(text(result)).not.toContain("plug approve");
	});

	it("wakes the app's long poll as soon as a call starts waiting", async () => {
		const { version } = (await (await api("/api/approvals")).json()) as { version: number };
		const poll = api(`/api/approvals?wait=1&after=${version}`).then((r) => r.json() as Promise<{ version: number; pending: Pending[] }>);
		const call = client.callTool("call", { tool: "echo__add", args: { a: 4, b: 4 } });
		const woke = await poll;
		expect(woke.pending.map((p) => p.toolId)).toEqual(["echo__add"]);
		await api(`/api/approvals/${woke.pending[0]?.id}`, { method: "POST", body: JSON.stringify({ answer: "deny" }) });
		await call;
	});

	it("'Always allow' writes a rule for that exact tool", async () => {
		const call = client.callTool("call", { tool: "echo__add", args: { a: 5, b: 5 } });
		const approval = await nextPending();
		await api(`/api/approvals/${approval.id}`, { method: "POST", body: JSON.stringify({ answer: "always" }) });
		expect(text(await call)).toContain("10");
		await until(async () => (await policyOf("echo__add")) === "allow");
	});

	it("lists waiting calls in the CLI, and only approves from a terminal", async () => {
		const listed = await plug("approvals", "--json");
		expect(listed.err).toBe("");
		expect(JSON.parse(listed.out)).toEqual({ pending: [], questions: [], learned: [], grants: [] });
		const approve = await plug("approve", "deadbeef");
		expect(approve.code).not.toBe(0);
		expect(approve.err).toContain("terminal");
		const deny = await plug("deny", "deadbeef");
		expect(deny.err).toContain("no longer waiting");
	});

	it("keeps or undoes only learned tools, and stops only running grants", async () => {
		const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
		expect((await post("/api/learned/echo__echo", { action: "undo" })).status).toBe(404);
		expect((await post("/api/learned/echo__echo", { action: "maybe" })).status).toBe(400);
		expect((await post("/api/grants/revoke", { client: "codex", tool: "echo__echo" })).status).toBe(404);
		expect((await post("/api/grants/revoke", { client: "codex" })).status).toBe(400);
	});
});

describe("tool review API", () => {
	it("reviews a server's tools, and labels each tool in the tools list", async () => {
		const auth = { authorization: `Bearer ${token}` };
		const review = (await (await fetch(`${base}/api/review?server=echo`, { headers: auth })).json()) as { total: number; summary: string; counts: Record<string, number> };
		expect(review.total).toBe(3);
		expect(review.summary).toStartWith("3 tools:");
		const tools = (await (await fetch(`${base}/api/tools?server=echo`, { headers: auth })).json()) as { id: string; kind: string; flags: unknown[] }[];
		expect(tools.every((t) => ["read", "change", "destructive", "unlabeled"].includes(t.kind) && Array.isArray(t.flags))).toBe(true);
		expect((await fetch(`${base}/api/review?server=nope`, { headers: auth })).status).toBe(404);
	});
});

describe("Plugboard's own tools for agents", () => {
	const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
	type Pending = { id: string; toolId: string; why: string; permanent: boolean };
	const pending = async () => ((await (await api("/api/approvals")).json()) as { pending: Pending[] }).pending;
	const nextPending = async () => {
		for (let i = 0; i < 100; i++) {
			const [first] = await pending();
			if (first) return first;
			await Bun.sleep(50);
		}
		throw new Error("nothing asked");
	};
	const answer = (id: string, value: string) => api(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ answer: value }) });
	let client: McpClient;
	const call = (tool: string, args: Record<string, unknown>) => client.callTool("call", { tool: `plugboard__${tool}`, args });
	let toolId: string;

	beforeAll(async () => {
		client = new McpClient({ name: "managing-agent", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
		const tools = (await (await api("/api/tools?server=echo")).json()) as { id: string }[];
		toolId = (tools.find((t) => t.id !== "echo__add") as { id: string }).id;
	});

	afterEach(async () => {
		await Promise.all((await pending()).map((p) => answer(p.id, "deny")));
	});

	afterAll(async () => {
		await client?.close();
		await plug("rm", "echo2");
		await plug("tools", "on", toolId);
	});

	it("finds them with search, and lists servers without asking", async () => {
		const found = text(await client.callTool("search", { query: "add server" }));
		expect(found).toContain("plugboard__add_server");
		expect(found).toContain("[asks the user first]");
		const listed = JSON.parse(text(await call("list_servers", {}))) as { name: string }[];
		expect(listed.map((s) => s.name)).toContain("echo");
	});

	it("tightens at once: turning a tool off asks nobody", async () => {
		expect(text(await call("change_tool", { tool: toolId, on: false }))).toContain("turned off");
		expect(await pending()).toEqual([]);
	});

	it("loosens only after the user approves, and 'always' counts once", async () => {
		const loosen = call("change_tool", { tool: toolId, on: true });
		const approval = await nextPending();
		expect(approval).toMatchObject({ toolId: "plugboard__change_tool", permanent: false, why: expect.stringContaining(`turns ${toolId} back on`) });
		await answer(approval.id, "always");
		expect(text(await loosen)).toContain("turned on");
		const rules = JSON.parse((await plug("policy", "--json")).out) as { rules: Record<string, string> };
		expect(rules.rules.plugboard__change_tool).toBeUndefined();
	});

	it("refuses secret values before asking anyone", async () => {
		const refused = await call("add_server", { name: "echo2", command: [process.execPath, fixture, "legacy"], env: { API_TOKEN: "sk-live-abc123" } });
		expect(refused.isError).toBe(true);
		expect(text(refused)).toContain("${secret:echo2-api-token}");
		expect(await pending()).toEqual([]);
	});

	it("adds a local server once the user approves, with what it runs in the request", async () => {
		const adding = call("add_server", { name: "echo2", command: [process.execPath, fixture, "legacy"], note: "Test copy" });
		const approval = await nextPending();
		expect(approval.why).toContain("runs a program on this Mac");
		expect(approval.why).toContain(fixture);
		await answer(approval.id, "once");
		const added = text(await adding);
		expect(added).toContain("Added echo2.");
		expect(added).toContain("3 tools:");
	});

	it("removes a server only after the user approves", async () => {
		const removing = call("remove_server", { server: "echo2" });
		await answer((await nextPending()).id, "deny");
		expect((await removing).isError).toBe(true);
		expect(JSON.parse(text(await call("list_servers", {}))).map((s: { name: string }) => s.name)).toContain("echo2");
	});
});

describe("review prompt", () => {
	it("offers a prompt that walks the agent through reviewing a server, and passes its reason to the user", async () => {
		const client = new McpClient({ name: "reviewing-agent", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
		try {
			const listed = await client.request<{ prompts: { name: string }[] }>("prompts/list", {});
			expect(listed.prompts.map((p) => p.name)).toEqual(["review", "improve"]);
			const prompt = await client.request<{ messages: { content: { text: string } }[] }>("prompts/get", { name: "review", arguments: { server: "echo" } });
			expect(prompt.messages[0]?.content.text).toContain('plugboard__review_server with {"server": "echo"}');

			const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
			const removing = client.callTool("call", { tool: "plugboard__remove_server", args: { server: "echo", reason: "It is a test server nobody uses." } });
			let why = "";
			for (let i = 0; i < 100 && !why; i++) {
				why = ((await (await api("/api/approvals")).json()) as { pending: { why: string }[] }).pending[0]?.why ?? "";
				if (!why) await Bun.sleep(50);
			}
			expect(why).toContain("The agent says: “It is a test server nobody uses.”");
			const { pending } = (await (await api("/api/approvals")).json()) as { pending: { id: string }[] };
			await api(`/api/approvals/${pending[0]?.id}`, { method: "POST", body: JSON.stringify({ answer: "deny" }) });
			expect((await removing).isError).toBe(true);
		} finally {
			await client.close();
		}
	});
});

describe("connecting by URL", () => {
	it("serves MCP at /mcp/<token> for clients that only take a URL, and refuses a wrong key", async () => {
		const client = new McpClient({ name: "url-only", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${base}/mcp/${token}` }));
		try {
			expect((await client.listTools()).map((t) => t.name)).toEqual(["search", "describe", "execute", "call"]);
		} finally {
			await client.close();
		}
		const wrong = await fetch(`${base}/mcp/not-the-key`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		expect(wrong.status).toBe(401);
	});

	it("prints the URL, the header, and the URL with the key", async () => {
		const out = JSON.parse((await plug("connect", "--url", "--json")).out) as { url: string; headers: { Authorization: string }; urlWithToken: string };
		expect(out.url).toBe(`${base}/mcp`);
		expect(out.headers.Authorization).toBe(`Bearer ${token}`);
		expect(out.urlWithToken).toBe(`${base}/mcp/${token}`);
	});
});

describe("finding Plugboard's own tools", () => {
	it("points searches about changing settings at them, and lists them in the overview", async () => {
		const client = new McpClient({ name: "finding-agent", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${base}/mcp`, headers: { authorization: `Bearer ${token}` } }));
		try {
			const search = async (query: string) => text(await client.callTool("search", { query }));
			for (const query of ["disable", "disable tools", "config", "settings", "enable a server"]) {
				expect(await search(query)).toContain("plugboard__change_tool");
			}
			// Ordinary searches are left alone.
			expect(await search("add two numbers")).not.toContain("To change Plugboard itself");
			expect(await search("")).toContain("plugboard__change_server");
		} finally {
			await client.close();
		}
	});
});
