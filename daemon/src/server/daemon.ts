import { randomBytes } from "node:crypto";
import {
	createMcpHandler,
	hostHeaderValidationResponse,
	localhostAllowedHostnames,
	localhostAllowedOrigins,
	originValidationResponse,
} from "@modelcontextprotocol/server";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import pkg from "../../package.json" with { type: "json" };
import { ATTR_HTTP_REQUEST_METHOD, ATTR_HTTP_RESPONSE_STATUS_CODE, ATTR_MCP_METHOD_NAME, ATTR_URL_PATH, PB } from "../trace/semconv.ts";
import { emitEvent, extractContext, inSpan } from "../trace/telemetry.ts";
import { Context } from "../cli/context.ts";
import { refreshServer } from "../cli/servers.ts";
import { loadConfig, watchConfig } from "../config/file.ts";
import { beginSignIn, completeSignIn, type SignIn } from "../upstream/sign-in.ts";
import { serverStatus, serverStatuses } from "../upstream/status.ts";
import { createPlugboardServer } from "./mcp.ts";
import { bearerMatches, ensureToken, healthProof } from "./token.ts";

/**
 * The long-running daemon: one upstream pool, catalog, and runner shared by every agent.
 *
 *   /mcp              MCP (Streamable HTTP, both eras)            bearer token
 *   /api/health       liveness, used by the CLI to find the daemon  none
 *   /api/status       servers, health, catalog                      bearer token
 *   /api/refresh      reload tool lists                             bearer token
 *   /api/log          recent executions                             bearer token
 *   /api/auth/start   begin an OAuth sign-in                        bearer token
 *   /api/auth/flows/  a sign-in's progress                          bearer token
 *   /oauth/callback   the provider's redirect                       OAuth state
 *
 * Every request must come from loopback (Host and Origin checks block DNS rebinding).
 */

/** How often the daemon looks for stale tool lists and failed connections. Cheap when nothing is due. */
const REFRESH_EVERY_MS = 2 * 60_000;
/** A connection that failed is tried again after this long, so a passing outage does not stick. */
const RETRY_ERROR_MS = 5 * 60_000;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const FLOW_TTL_MS = 10 * 60_000;

interface Flow {
	id: string;
	signIn: SignIn;
	/** "exchanging": the callback arrived and the code is being redeemed; a second callback is refused. */
	status: "pending" | "exchanging" | "done" | "error";
	error?: string;
	tools?: number;
	createdAt: number;
}

function page(title: string, body: string): Response {
	const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,system-ui;margin:4em auto;max-width:32em"><h2>${title}</h2><p>${body}</p></body>`;
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

export interface RunningDaemon {
	port: number;
	token: string;
	stop(): Promise<void>;
}

export async function startDaemon(options: { port?: number; configPath?: string } = {}): Promise<RunningDaemon> {
	const ctx = new Context(false, options.configPath, 60_000);
	const loaded = await ctx.config();
	const port = options.port ?? loaded.config.port;
	const token = await ensureToken();
	const runner = await ctx.runner(false);
	const flows = new Map<string, Flow>();

	const mcp = createMcpHandler(() =>
		createPlugboardServer({ runner, catalog: ctx.catalog, log: ctx.log, config: () => ctx.currentConfig() }),
	);

	let stopped = false;
	const refreshStale = async () => {
		if (stopped) return;
		const config = ctx.currentConfig();
		const info = new Map(ctx.catalog.servers().map((s) => [s.server, s]));
		const pool = await ctx.pool();
		const due: string[] = [];
		for (const [name, server] of Object.entries(config.servers)) {
			if (!server.enabled) continue;
			const health = pool.get(name)?.health;
			// Nothing changes until the user acts: no sign-in, an expired one, a missing secret.
			const status = await serverStatus(name, server, ctx.catalog, health);
			if (status.status === "needs-auth" || status.status === "auth-expired" || status.status === "needs-secret") continue;
			const entry = info.get(name);
			const ttl = entry?.ttlMs && entry.ttlMs > 0 ? Math.max(entry.ttlMs, 60_000) : DEFAULT_TTL_MS;
			const stale = !entry || Date.now() - entry.fetchedAt >= ttl;
			const retry = health?.state === "error" && Date.now() - health.since >= RETRY_ERROR_MS;
			if (stale || retry) due.push(name);
		}
		// In parallel: one slow or hanging server must not hold up the others.
		await Promise.all(
			due.map(async (name) => {
				if (stopped) return;
				const outcome = await refreshServer(ctx, name);
				if (!outcome.ok) {
					console.error(`[refresh] ${name}: ${outcome.error}`);
					emitEvent("plugboard.catalog.refresh_failed", { [PB.server]: name, message: outcome.error ?? "" }, "warn");
				}
			}),
		);
	};

	const json = (value: unknown, status = 200) => Response.json(value, { status });

	const api = async (request: Request, url: URL): Promise<Response> => {
		const pool = await ctx.pool();
		if (url.pathname === "/api/status" && request.method === "GET") {
			const catalog = new Map(ctx.catalog.servers().map((s) => [s.server, s]));
			const config = ctx.currentConfig();
			const statuses = new Map((await serverStatuses(config.servers, ctx.catalog, (name) => pool.get(name)?.health)).map((s) => [s.name, s]));
			return json({
				version: pkg.version,
				pid: process.pid,
				servers: Object.entries(config.servers).map(([name, server]) => ({
					name,
					kind: server.kind,
					enabled: server.enabled,
					readOnly: server.readOnly,
					note: server.note,
					health: pool.get(name)?.health,
					era: ctx.eraCache.get(name),
					tools: catalog.get(name)?.toolCount,
					fetchedAt: catalog.get(name)?.fetchedAt,
					status: statuses.get(name)?.status,
					usable: statuses.get(name)?.usable,
					message: statuses.get(name)?.message,
					fix: statuses.get(name)?.fix,
					oauth: statuses.get(name)?.oauth,
					missingSecrets: statuses.get(name)?.missingSecrets,
				})),
			});
		}
		if (url.pathname === "/api/refresh" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { servers?: string[]; reset?: boolean };
			const names = body.servers?.length ? body.servers : Object.keys(ctx.currentConfig().servers);
			// reset: drop the connection first, so a new secret or sign-in is used (plug secret set sends it).
			if (body.reset) await Promise.all(names.map((name) => pool.get(name)?.reset()));
			return json(await Promise.all(names.map((name) => refreshServer(ctx, name))));
		}
		if (url.pathname === "/api/log" && request.method === "GET") {
			return json(ctx.log.recent(Number(url.searchParams.get("limit") ?? 20)));
		}
		if (url.pathname === "/api/auth/start" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { server?: string; clientId?: string };
			if (!body.server) return json({ error: "server is required" }, 400);
			try {
				const signIn = await beginSignIn(ctx, body.server, body.clientId);
				const id = randomBytes(8).toString("hex");
				for (const [key, flow] of flows) if (Date.now() - flow.createdAt > FLOW_TTL_MS) flows.delete(key);
				// A new sign-in replaces any unfinished one for the same server (a closed tab, a retry).
				for (const flow of flows.values()) {
					if (flow.signIn.server === signIn.server && flow.status === "pending") {
						flow.status = "error";
						flow.error = "superseded by a newer sign-in";
					}
				}
				flows.set(id, { id, signIn, status: "pending", createdAt: Date.now() });
				emitEvent("plugboard.auth.started", { [PB.server]: signIn.server, flow: id });
				return json({ flowId: id, authorizationUrl: signIn.authorizationUrl.href });
			} catch (error) {
				return json({ error: error instanceof Error ? error.message : String(error) }, 400);
			}
		}
		const flowMatch = /^\/api\/auth\/flows\/([0-9a-f]+)$/.exec(url.pathname);
		if (flowMatch && request.method === "GET") {
			const flow = flows.get(flowMatch[1] as string);
			if (!flow) return json({ error: "unknown or expired sign-in" }, 404);
			return json({ status: flow.status, server: flow.signIn.server, ...(flow.error ? { error: flow.error } : {}), ...(flow.tools !== undefined ? { tools: flow.tools } : {}) });
		}
		return json({ error: "not found" }, 404);
	};

	const callback = async (url: URL): Promise<Response> => {
		const state = url.searchParams.get("state") ?? "";
		const flow = [...flows.values()].find((f) => f.signIn.state === state && f.status === "pending");
		if (!flow) return page("Sign-in not found", "This sign-in expired or was already used. Run <code>plug auth</code> again.");
		const providerError = url.searchParams.get("error");
		const code = url.searchParams.get("code");
		if (providerError || !code) {
			flow.status = "error";
			flow.error = url.searchParams.get("error_description") ?? providerError ?? "no authorization code";
			emitEvent("plugboard.auth.failed", { [PB.server]: flow.signIn.server, flow: flow.id, message: flow.error }, "warn");
			return page("Sign-in failed", escape(flow.error));
		}
		try {
			const iss = url.searchParams.get("iss");
			flow.status = "exchanging";
			const outcome = await completeSignIn(ctx, flow.signIn, { code, ...(iss ? { iss } : {}) });
			flow.status = "done";
			if (outcome.tools !== undefined) flow.tools = outcome.tools;
			emitEvent("plugboard.auth.completed", { [PB.server]: flow.signIn.server, flow: flow.id, [PB.toolCount]: outcome.tools ?? 0 });
			return page(`Signed in to ${escape(flow.signIn.server)}`, "You can close this tab and go back to the terminal.");
		} catch (error) {
			flow.status = "error";
			flow.error = error instanceof Error ? error.message : String(error);
			return page("Sign-in failed", escape(flow.error));
		}
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		// Script results and listen streams can stay open for minutes.
		idleTimeout: 0,
		async fetch(request) {
			const rejected =
				hostHeaderValidationResponse(request, localhostAllowedHostnames()) ?? originValidationResponse(request, localhostAllowedOrigins());
			if (rejected) return rejected;
			const url = new URL(request.url);
			if (url.pathname === "/api/health") {
				const nonce = url.searchParams.get("nonce");
				return json({ ok: true, version: pkg.version, ...(nonce && nonce.length <= 128 ? { proof: healthProof(token, nonce) } : {}) });
			}
			if (url.pathname === "/oauth/callback") return callback(url);
			if (!bearerMatches(request.headers.get("authorization"), token)) {
				emitEvent("plugboard.http.unauthorized", { [ATTR_URL_PATH]: url.pathname }, "warn");
				return json({ error: "Missing or wrong bearer token (see ~/Library/Application Support/Plugboard/token)" }, 401);
			}
			// One server span per request, continuing the caller's trace (the bridge sends traceparent).
			const mcpMethod = request.headers.get("mcp-method");
			return inSpan(
				`${request.method} ${url.pathname}`,
				{
					kind: SpanKind.SERVER,
					parent: extractContext(request.headers, ROOT_CONTEXT),
					attributes: { [ATTR_HTTP_REQUEST_METHOD]: request.method, [ATTR_URL_PATH]: url.pathname, ...(mcpMethod ? { [ATTR_MCP_METHOD_NAME]: mcpMethod } : {}) },
				},
				async (span) => {
					const response = url.pathname === "/mcp" ? await mcp.fetch(request) : url.pathname.startsWith("/api/") ? await api(request, url) : json({ error: "not found" }, 404);
					span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, response.status);
					if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${response.status}` });
					return response;
				},
			);
		},
	});

	const stopWatching = watchConfig(ctx.path, async () => {
		const next = await loadConfig(ctx.path);
		if (next.errors.length) {
			console.error(`[config] not applied, the file has errors:\n  ${next.errors.join("\n  ")}`);
			emitEvent("plugboard.config.rejected", { errors: next.errors.join("; ") }, "error");
			return;
		}
		ctx.reloadConfig(next);
		console.error(`[config] reloaded: ${Object.keys(next.config.servers).length} servers`);
		emitEvent("plugboard.config.reloaded", { servers: Object.keys(next.config.servers).length });
		void refreshStale();
	});
	const timer = setInterval(() => void refreshStale(), REFRESH_EVERY_MS);
	const firstRefresh = setTimeout(() => void refreshStale(), 1_000);
	console.error(`[plug] daemon ${pkg.version} listening on http://127.0.0.1:${server.port} (pid ${process.pid})`);
	emitEvent("plugboard.daemon.started", { port: server.port ?? port, version: pkg.version });

	return {
		port: server.port ?? port,
		token,
		async stop() {
			stopped = true;
			emitEvent("plugboard.daemon.stopping", {});
			clearInterval(timer);
			clearTimeout(firstRefresh);
			stopWatching();
			server.stop(true);
			await ctx.close();
		},
	};
}
