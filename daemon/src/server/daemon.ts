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
import { loadConfig, setPolicyRule, watchConfig } from "../config/file.ts";
import { BUILTIN_SERVER, BUILTIN_TOOLS, Builtin } from "../manage/builtin.ts";
import { type Answer, ApprovalBroker } from "../policy/approvals.ts";
import { beginSignIn, completeSignIn, type SignIn } from "../upstream/sign-in.ts";
import { decide, toolOffBy } from "../policy/policy.ts";
import { reviewServer, reviewTool } from "../policy/review.ts";
import { serverStatus, serverStatuses } from "../upstream/status.ts";
import { loadTrace, openTraces, resolveTrace, TraceNotFoundError, traceJson } from "../trace/query.ts";
import { cachedIconDataUri, serverIcon, siteIcon } from "./icons.ts";
import { createPlugboardServer } from "./mcp.ts";
import { cancelledPage, failurePage, finishingPage, startPage, successPage } from "./pages.ts";
import { bearerMatches, ensureToken, healthProof } from "./token.ts";

/**
 * The long-running daemon: one upstream pool, catalog, and runner shared by every agent.
 *
 *   /mcp              MCP (Streamable HTTP, both eras)            bearer token
 *   /mcp/<token>      the same, for clients that only take a URL     the token in the path
 *   /api/health       liveness, used by the CLI to find the daemon  none
 *   /api/status       servers, health, catalog                      bearer token
 *   /api/refresh      reload tool lists                             bearer token
 *   /api/log          recent executions                             bearer token
 *   /api/auth/start   begin an OAuth sign-in                        bearer token
 *   /api/auth/flows/  a sign-in's progress                          bearer token
 *   /api/icons/       a server's icon (for the app)                 bearer token
 *   /api/traces/      one trace's spans and events (for the app)    bearer token
 *   /api/approvals    calls waiting for the user (long poll), and answers  bearer token
 *   /api/review       a safety review of one server's tools             bearer token
 *   /oauth/start/     before the provider: where you are going      flow id (in the URL)
 *   /oauth/callback   the provider's redirect                       OAuth state
 *   /oauth/done/      the sign-in's result page                     flow id
 *   /oauth/cancel/    give up a sign-in from the start page         flow id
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
	/** Resolves when the flow is done or failed: the result page waits on it. */
	finished: Promise<void>;
	finish: () => void;
}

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
	const approvals = new ApprovalBroker({
		timeoutMs: () => ctx.currentConfig().approvals.timeoutMs,
		allowAlways: async (toolId) => ctx.reloadConfig(await setPolicyRule(ctx.path, toolId, "allow")),
		onRequest: (approval, watched) => {
			emitEvent("plugboard.approval.requested", { [PB.toolId]: approval.toolId, [PB.server]: approval.server, [PB.client]: approval.client, watched });
			console.error(`[approvals] ${approval.client} wants ${approval.toolId}; waiting for the user (plug approvals)`);
			// Nobody is watching: bring up the Mac app, in the background, so the user sees the request.
			if (!watched) openApp();
		},
	});
	// Plugboard's own tools for agents, in the catalog as server "plugboard" so search finds them.
	ctx.catalog.replaceServerTools(BUILTIN_SERVER, BUILTIN_TOOLS, { fetchedAt: Date.now() });
	const pool = await ctx.pool();
	const builtin = new Builtin({
		config: () => ctx.currentConfig(),
		configPath: ctx.path,
		catalog: ctx.catalog,
		health: (name) => pool.get(name)?.health,
		signIn: async (name) => {
			const started = await startSignIn(name);
			if (process.platform === "darwin" && !process.env.PLUG_NO_APP) Bun.spawn(["/usr/bin/open", started.startUrl], { stdout: "ignore", stderr: "ignore" });
			return started.startUrl;
		},
		reload: async () => {
			const next = await loadConfig(ctx.path);
			if (!next.errors.length) ctx.reloadConfig(next);
		},
	});
	const runner = await ctx.runner(false, approvals.approver({ client: "plugboard" }), builtin);
	const flows = new Map<string, Flow>();

	const mcp = createMcpHandler(() =>
		createPlugboardServer({ runner, catalog: ctx.catalog, log: ctx.log, config: () => ctx.currentConfig(), approvals: (context) => approvals.approver(context) }),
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

	/** Begin an OAuth sign-in. The browser opens startUrl: Plugboard's page says where the user is going first. */
	const startSignIn = async (name: string, clientId?: string) => {
		const signIn = await beginSignIn(ctx, name, clientId);
		// The id is in the browser pages' URLs, so it must not be guessable.
		const id = randomBytes(16).toString("hex");
		for (const [key, flow] of flows) if (Date.now() - flow.createdAt > FLOW_TTL_MS) flows.delete(key);
		// A new sign-in replaces any unfinished one for the same server (a closed tab, a retry).
		for (const flow of flows.values()) {
			if (flow.signIn.server === signIn.server && flow.status === "pending") {
				flow.status = "error";
				flow.error = "superseded by a newer sign-in";
				flow.finish();
			}
		}
		const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
		flows.set(id, { id, signIn, status: "pending", createdAt: Date.now(), finished, finish });
		emitEvent("plugboard.auth.started", { [PB.server]: signIn.server, flow: id });
		return { flowId: id, startUrl: `http://127.0.0.1:${server.port}/oauth/start/${id}`, authorizationUrl: signIn.authorizationUrl.href };
	};

	const api = async (request: Request, url: URL): Promise<Response> => {
		const pool = await ctx.pool();
		if (url.pathname === "/api/status" && request.method === "GET") {
			const catalog = new Map(ctx.catalog.servers().map((s) => [s.server, s]));
			const config = ctx.currentConfig();
			const statuses = new Map((await serverStatuses(config.servers, ctx.catalog, (name) => pool.get(name)?.health)).map((s) => [s.name, s]));
			return json({
				version: pkg.version,
				pid: process.pid,
				policy: { default: config.policy.default, rules: Object.keys(config.policy.rules).length },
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
					// What it connects to, for "add another account" (references, never secret values).
					...(server.kind === "http" ? { url: server.url } : { command: [server.command, ...server.args].join(" ") }),
					disabledTools: server.disabledTools,
					toolsOff: statuses.get(name)?.toolsOff ?? 0,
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
		if (url.pathname === "/api/approvals" && request.method === "GET") {
			if (url.searchParams.get("wait") !== "1") return json(approvals.snapshot());
			const after = url.searchParams.get("after");
			return json(await approvals.wait(after === null ? undefined : Number(after), 25_000, request.signal));
		}
		const approvalMatch = /^\/api\/approvals\/([0-9a-f]{8})$/.exec(url.pathname);
		if (approvalMatch && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { answer?: string; channel?: string };
			if (!["once", "always", "deny"].includes(String(body.answer))) return json({ error: 'answer must be "once", "always", or "deny"' }, 400);
			// Plugboard's own changes never become a standing rule, whatever the answer says.
			const savedRule = body.answer === "always" && approvals.list().find((p) => p.id === approvalMatch[1])?.permanent === true;
			const answered = await approvals.answer(approvalMatch[1] as string, body.answer as Answer, body.channel === "cli" ? "cli" : "app");
			return answered ? json({ ok: true, savedRule }) : json({ error: "That request is no longer waiting: it was answered, timed out, or cancelled." }, 404);
		}
		if (url.pathname === "/api/review" && request.method === "GET") {
			const config = ctx.currentConfig();
			const name = url.searchParams.get("server") ?? "";
			if (!config.servers[name]) return json({ error: "no such server" }, 404);
			return json(reviewServer(config, name, ctx.catalog.tools(name)));
		}
		if (url.pathname === "/api/log" && request.method === "GET") {
			return json(ctx.log.recent(Number(url.searchParams.get("limit") ?? 20)));
		}
		if (url.pathname === "/api/auth/start" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { server?: string; clientId?: string };
			if (!body.server) return json({ error: "server is required" }, 400);
			try {
				return json(await startSignIn(body.server, body.clientId));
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
		if (url.pathname === "/api/tools" && request.method === "GET") {
			// One server's tools with what decides their fate: off or on, and the policy for each.
			const config = ctx.currentConfig();
			const name = url.searchParams.get("server") ?? "";
			if (!config.servers[name]) return json({ error: "no such server" }, 404);
			return json(
				ctx.catalog.tools(name).map((tool) => {
					const offBy = toolOffBy(config, tool);
					const decision = decide(config, tool);
					const { kind, flags } = reviewTool(tool);
					return {
						kind,
						flags,
						id: tool.id,
						name: tool.name,
						...(tool.title ? { title: tool.title } : {}),
						description: tool.description ?? "",
						annotations: tool.annotations ?? {},
						on: offBy === undefined,
						...(offBy ? { offBy } : {}),
						policy: decision,
						// A rule naming this tool exactly, which the app can change or remove.
						...(config.policy.rules[tool.id] ? { rule: config.policy.rules[tool.id] } : {}),
					};
				}),
			);
		}
		if (url.pathname === "/api/site-icon" && request.method === "GET") {
			const icon = await siteIcon(url.searchParams.get("url") ?? "");
			if (!icon) return json({ error: "no icon" }, 404);
			return new Response(icon.data, { headers: { "content-type": icon.type, "cache-control": "private, max-age=3600" } });
		}
		const iconMatch = /^\/api\/icons\/([^/]+)$/.exec(url.pathname);
		if (iconMatch && request.method === "GET") {
			const name = decodeURIComponent(iconMatch[1] as string);
			const server = ctx.currentConfig().servers[name];
			if (!server) return json({ error: "no such server" }, 404);
			const icon = await serverIcon(name, server, pool.get(name)?.serverInfo?.icons);
			if (!icon) return json({ error: "no icon" }, 404);
			return new Response(icon.data, { headers: { "content-type": icon.type, "cache-control": "private, max-age=3600" } });
		}
		const traceMatch = /^\/api\/traces\/([0-9A-Za-z_]+)$/.exec(url.pathname);
		if (traceMatch && request.method === "GET") {
			const db = openTraces();
			if (!db) return json({ error: "no traces yet" }, 404);
			try {
				const traceId = resolveTrace(db, traceMatch[1] as string);
				const { spans, logs } = loadTrace(db, traceId);
				return json(traceJson(traceId, spans, logs));
			} catch (error) {
				if (error instanceof TraceNotFoundError) return json({ error: error.message }, 404);
				throw error;
			} finally {
				db.close();
			}
		}
		return json({ error: "not found" }, 404);
	};

	/** The browser side of a sign-in. The flow id in the URL is the only key, so these pages say little. */
	const browserPage = async (url: URL): Promise<Response | undefined> => {
		const match = /^\/oauth\/(start|done|cancel)\/([0-9a-f]{32})$/.exec(url.pathname);
		if (!match) return undefined;
		const [, action, id] = match as unknown as [string, string, string];
		const flow = flows.get(id);
		if (!flow || Date.now() - flow.createdAt > FLOW_TTL_MS) return failurePage(undefined, "This sign-in expired or was already used. Start it again.", 404);
		const name = flow.signIn.server;
		if (action === "cancel") {
			if (flow.status === "pending") {
				flow.status = "error";
				flow.error = "cancelled in the browser";
				flow.finish();
				emitEvent("plugboard.auth.cancelled", { [PB.server]: name, flow: id });
			}
			return cancelledPage(name);
		}
		if (action === "start" && flow.status === "pending") {
			const servers = ctx.currentConfig().servers;
			const server = servers[name];
			const others = server?.kind === "http" ? Object.entries(servers).filter(([other, s]) => other !== name && s.kind === "http" && s.url === server.url).map(([other]) => other) : [];
			return startPage({
				server: name,
				...(others.length ? { otherAccounts: others } : {}),
				...(server?.note ? { note: server.note } : {}),
				authorizationUrl: flow.signIn.authorizationUrl,
				cancelUrl: `/oauth/cancel/${id}`,
				...((await cachedIconDataUri(name)) ? { iconDataUri: await cachedIconDataUri(name) } : {}),
			});
		}
		// done (or a start page opened again later): the result, once there is one.
		if (flow.status === "exchanging") await Promise.race([flow.finished, Bun.sleep(20_000)]);
		if (flow.status === "done") return successPage(name, flow.tools);
		if (flow.status === "error") return failurePage(name, flow.error ?? "The sign-in failed.");
		return finishingPage(name, `/oauth/done/${id}`);
	};

	const callback = async (url: URL): Promise<Response> => {
		const state = url.searchParams.get("state") ?? "";
		const flow = [...flows.values()].find((f) => f.signIn.state === state && f.status === "pending");
		if (!flow) return failurePage(undefined, "This sign-in expired or was already used. Start it again.", 404);
		const providerError = url.searchParams.get("error");
		const code = url.searchParams.get("code");
		if (providerError || !code) {
			flow.status = "error";
			flow.error = url.searchParams.get("error_description") ?? providerError ?? "no authorization code";
			emitEvent("plugboard.auth.failed", { [PB.server]: flow.signIn.server, flow: flow.id, message: flow.error }, "warn");
			flow.finish();
			return failurePage(flow.signIn.server, flow.error);
		}
		// Redeem the code in the background and answer at once: the browser shows "Finishing…" and
		// refreshes to the result page, instead of a blank tab while tools load.
		const iss = url.searchParams.get("iss");
		flow.status = "exchanging";
		void completeSignIn(ctx, flow.signIn, { code, ...(iss ? { iss } : {}) })
			.then((outcome) => {
				flow.status = "done";
				if (outcome.tools !== undefined) flow.tools = outcome.tools;
				emitEvent("plugboard.auth.completed", { [PB.server]: flow.signIn.server, flow: flow.id, [PB.toolCount]: outcome.tools ?? 0 });
				// The icon for the app and the next sign-in page; failures only mean no icon.
				const server = ctx.currentConfig().servers[flow.signIn.server];
				if (server) void serverIcon(flow.signIn.server, server).catch(() => undefined);
			})
			.catch((error) => {
				flow.status = "error";
				flow.error = error instanceof Error ? error.message : String(error);
				emitEvent("plugboard.auth.failed", { [PB.server]: flow.signIn.server, flow: flow.id, message: flow.error }, "warn");
			})
			.finally(() => flow.finish());
		return finishingPage(flow.signIn.server, `/oauth/done/${flow.id}`);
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
			if (url.pathname.startsWith("/oauth/") && request.method === "GET") {
				const browser = await browserPage(url);
				if (browser) return browser;
			}
			// /mcp/<token>: the token in the path, for clients that take only a URL. It never reaches a
			// trace or a log: spans record the path as /mcp/{token}.
			const keyed = /^\/mcp\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
			const path = keyed ? "/mcp/{token}" : url.pathname;
			const authorization = keyed ? `Bearer ${keyed[1]}` : request.headers.get("authorization");
			if (!bearerMatches(authorization, token)) {
				emitEvent("plugboard.http.unauthorized", { [ATTR_URL_PATH]: path }, "warn");
				return json({ error: "Missing or wrong bearer token (see ~/Library/Application Support/Plugboard/token)" }, 401);
			}
			if (keyed) {
				url.pathname = "/mcp";
				request = new Request(url.href, { method: request.method, headers: request.headers, body: request.body, signal: request.signal, duplex: "half" } as RequestInit);
			}
			// One server span per request, continuing the caller's trace (the bridge sends traceparent).
			const mcpMethod = request.headers.get("mcp-method");
			return inSpan(
				`${request.method} ${path}`,
				{
					kind: SpanKind.SERVER,
					parent: extractContext(request.headers, ROOT_CONTEXT),
					attributes: { [ATTR_HTTP_REQUEST_METHOD]: request.method, [ATTR_URL_PATH]: path, ...(mcpMethod ? { [ATTR_MCP_METHOD_NAME]: mcpMethod } : {}) },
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
			approvals.cancelAll("Plugboard stopped before anyone answered");
			server.stop(true);
			await ctx.close();
		},
	};
}

/** Bring up the Mac app (in the background) for a request nobody is watching. Not in tests, only on macOS. */
function openApp(): void {
	if (process.platform !== "darwin" || process.env.PLUG_NO_APP) return;
	try {
		Bun.spawn(["/usr/bin/open", "-g", "plugboard://approvals"], { stdout: "ignore", stderr: "ignore" });
	} catch {}
}
