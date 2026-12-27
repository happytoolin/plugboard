import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/file.ts";

/** Signing in with the user's own app, where the company lets in only apps it knows and wants a client secret (Slack, HubSpot, Box). */
const daemonDir = join(import.meta.dir, "..");
const main = join(daemonDir, "src", "main.ts");
let home: string;
let env: Record<string, string>;
const exchanges: URLSearchParams[] = [];

const company = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const url = new URL(request.url);
		const origin = `http://127.0.0.1:${company.port}`;
		if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
		// No registration endpoint, and no public clients.
		if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post"] });
		if (url.pathname === "/token") {
			const body = new URLSearchParams(await request.text());
			exchanges.push(body);
			return body.get("client_secret") === "shh-made-up" ? Response.json({ access_token: "good", token_type: "Bearer" }) : Response.json({ error: "invalid_client" }, { status: 401 });
		}
		if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
		if (request.headers.get("authorization") !== "Bearer good") return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` } });
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const { id, method } = (await request.json()) as { id?: number; method: string };
		if (id === undefined) return new Response(null, { status: 202 });
		if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "company", version: "1" } } });
		if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "post", inputSchema: { type: "object" } }] } });
		return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
	},
});

async function plug(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([process.execPath, main, ...args], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe", stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}
const config = async () => parseConfig(await Bun.file(env.PLUG_CONFIG as string).text()).config;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "plug-own-app-"));
	env = { ...(process.env as Record<string, string>), PLUG_HOME: home, PLUG_CONFIG: join(home, "config.jsonc"), HOME: home, OTEL_SDK_DISABLED: "true" };
	await Bun.write(join(home, "env.json"), JSON.stringify({ capturedAt: new Date().toISOString(), shell: "test", env: { PATH: process.env.PATH, HOME: home } }));
	await Bun.write(env.PLUG_CONFIG as string, JSON.stringify({ servers: {} }));
	expect((await plug(["add", "company", `http://127.0.0.1:${company.port}/mcp`, "--auth", "oauth", "--no-connect"])).code).toBe(0);
});

afterAll(async () => {
	company.stop(true);
	await rm(home, { recursive: true, force: true });
});

describe("plug edit --client-id --client-secret", () => {
	it("takes the secret on stdin only", async () => {
		const typed = await plug(["edit", "company", "--client-id", "app-1", "--client-secret", "shh-made-up"]);
		expect(typed.code).toBe(2);
		expect(typed.err).toContain("on stdin");
		expect(typed.err).not.toContain("shh-made-up");
		expect((await plug(["edit", "company", "--client-secret", "-"], "  \n")).code).toBe(2);
		expect((await config()).servers.company).not.toHaveProperty("clientId");
	}, 30_000);

	it("keeps the secret in the vault, and signs in with it", async () => {
		const saved = await plug(["edit", "company", "--client-id", "app-1", "--client-secret", "-"], "shh-made-up\n");
		expect(saved).toMatchObject({ code: 0 });
		expect(saved.out + saved.err).not.toContain("shh-made-up");
		expect(await Bun.file(env.PLUG_CONFIG as string).text()).not.toContain("shh-made-up");
		expect((await config()).servers.company).toMatchObject({ clientId: "app-1", clientSecret: "${secret:company-client-secret}" });

		const daemon = Bun.spawn([process.execPath, main, "daemon", "run"], { cwd: daemonDir, env, stdout: "ignore", stderr: "ignore" });
		try {
			const base = async () => `http://127.0.0.1:${(await config()).port}`;
			for (let tries = 0; tries < 100 && !(await fetch(`${await base()}/api/health`).then((response) => response.ok, () => false)); tries++) await Bun.sleep(50);
			const headers = { authorization: `Bearer ${(await Bun.file(join(home, "token")).text()).trim()}` };
			const started = (await (await fetch(`${await base()}/api/auth/start`, { method: "POST", headers, body: JSON.stringify({ server: "company" }) })).json()) as { flowId: string; authorizationUrl: string };
			const asked = new URL(started.authorizationUrl).searchParams;
			expect(asked.get("client_id")).toBe("app-1");
			expect(started.authorizationUrl).not.toContain("shh-made-up");
			await fetch(`${asked.get("redirect_uri")}?code=abc&state=${encodeURIComponent(asked.get("state") as string)}`);
			const flow = async () => (await (await fetch(`${await base()}/api/auth/flows/${started.flowId}`, { headers })).json()) as { status: string };
			for (let tries = 0; tries < 100 && ["pending", "exchanging"].includes((await flow()).status); tries++) await Bun.sleep(50);
			expect(await flow()).toMatchObject({ status: "done", tools: 1 });
			expect(exchanges.at(-1)?.get("client_id")).toBe("app-1");
			expect(exchanges.at(-1)?.get("client_secret")).toBe("shh-made-up");
		} finally {
			daemon.kill();
			await daemon.exited;
		}
	}, 30_000);
});
