import { hasReferences } from "../secrets/resolve.ts";
import { randomBytes } from "node:crypto";
import {
	createMcpHandler,
	hostHeaderValidationResponse,
	localhostAllowedHostnames,
	localhostAllowedOrigins,
	originValidationResponse,
} from "@modelcontextprotocol/server";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { displayName } from "../brand/names.ts";
import pkg from "../../package.json" with { type: "json" };
import { ATTR_HTTP_REQUEST_METHOD, ATTR_HTTP_RESPONSE_STATUS_CODE, ATTR_MCP_METHOD_NAME, ATTR_URL_PATH, PB } from "../trace/semconv.ts";
import { emitEvent, extractContext, inSpan } from "../trace/telemetry.ts";
import { Context } from "../cli/context.ts";
import { liveRuns } from "../codemode/live.ts";
import { refreshServer } from "../cli/servers.ts";
import { loadConfig, setConfigValue, setPolicyRule, watchConfig } from "../config/file.ts";
import { BUILTIN_SERVER, BUILTIN_TOOLS, Builtin } from "../manage/builtin.ts";
import { type Answer, ApprovalBroker } from "../policy/approvals.ts";
import { ApprovalHistory, canLearn, Grants, LEARN_AFTER, standingDecision } from "../policy/smart.ts";
import { beginSignIn, completeSignIn, type SignIn } from "../upstream/sign-in.ts";
import { decide, toolOffBy } from "../policy/policy.ts";
import { reviewServer, reviewTool } from "../policy/review.ts";
import { serverStatus, serverStatuses } from "../upstream/status.ts";
import { loadTrace, openTraces, resolveTrace, TraceNotFoundError, traceJson } from "../trace/query.ts";
import { computeInsights, effectOf, windowMs } from "../improve/insights.ts";
import { ImprovementError } from "../improve/store.ts";
import { cachedIconDataUri, serverIcon, siteIcon } from "./icons.ts";
import { createPlugboardServer } from "./mcp.ts";
import { AgentRuns } from "./agent-runs.ts";
import { UpstreamPrompts } from "./upstream-prompts.ts";
import { type EventData, fireEvent, HealthEvents } from "./events.ts";
import type { EventName } from "../config/types.ts";
import { cancelledPage, failurePage, finishingPage, startPage, successPage } from "./pages.ts";
import { bearerMatches, ensureToken, healthProof } from "./token.ts";
import { ApiError, errorResponse, jsonBody, query, Router } from "./router.ts";
import { EventWatcher } from "./event-watcher.ts";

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
 *   /api/questions/   answers to upstream servers' questions (MCP elicitation)  bearer token
 *   /api/learned/     keep or undo a tool Plugboard learned to allow          bearer token
 *   /api/grants       stop an "allow for 8 hours" grant                       bearer token
 *   /api/skills       skills servers publish (MCP Skills extension)           bearer token
 *   /api/events       event types, subscriptions, and events (long poll)    bearer token
 *   /api/review       a safety review of one server's tools             bearer token
 *   /api/insights     what keeps failing, repeating, or returning too much  bearer token
 *   /api/lock         whether agents may change settings (only the app sets it)  bearer token
 *   /api/catalog      every tool, one line each, for the app's search             bearer token
 *   /api/improvements proposed and approved notes, recipes, views; approve or remove  bearer token
 *   /oauth/start/     before the provider: where you are going      flow id (in the URL)
 *   /oauth/callback   the provider's redirect                       OAuth state
 *   /oauth/done/      the sign-in's result page                     flow id
 *   /oauth/cancel/    give up a sign-in from the start page         flow id
 *
 * Every request must come from loopback (Host and Origin checks block DNS rebinding). API errors
 * are JSON { error, code } with a fitting status (see router.ts).
 */

/** How often the daemon looks for stale tool lists and failed connections. Cheap when nothing is due. */
const REFRESH_EVERY_MS = 2 * 60_000;
/** A connection that failed is tried again after this long, so a passing outage does not stick. */
const RETRY_ERROR_MS = 5 * 60_000;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
/** A server's own TTL is kept to at least this: some ask for a minute, which means a reload at every poll. */
const MIN_TTL_MS = 10 * 60_000;
const FLOW_TTL_MS = 10 * 60_000;
/** A burst of change notices from one server becomes one reload. */
const LIST_CHANGED_DEBOUNCE_MS = 500;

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
	// The user's event commands (events in the config), read from the current config each time.
	const fire = (name: EventName, data: EventData) => void fireEvent(ctx.currentConfig(), name, data);
	const health = new HealthEvents(fire);
	ctx.onHealth = (server, state) => health.update(server, state.state, state.message);
	// Past answers, learned tools, and 8-hour grants live in state.db, so a restart keeps them.
	const history = new ApprovalHistory(ctx.db);
	const grants = new Grants(ctx.db);
	const approvals = new ApprovalBroker({
		timeoutMs: () => ctx.currentConfig().approvals.timeoutMs,
		allowAlways: async (toolId) => ctx.reloadConfig(await setPolicyRule(ctx.path, toolId, "allow")),
		history,
		grants,
		stillAllowed: (toolId) => ctx.currentConfig().policy.rules[toolId] === "allow",
		canLearn: (tool, decision) => canLearn(ctx.currentConfig(), tool, decision),
		onLearned: (approval) => {
			const message = `You allowed ${approval.toolId} ${LEARN_AFTER} times in a row, so Plugboard now allows it without asking. To ask again: Undo in the Plugboard app, or plug policy set ${approval.toolId} ask`;
			emitEvent("plugboard.approval.learned", { [PB.toolId]: approval.toolId, [PB.server]: approval.server });
			console.error(`[approvals] ${message}`);
			fire("policy.learned", { tool: approval.toolId, server: approval.server, client: approval.client, message });
		},
		onRequest: (approval, watched) => {
			emitEvent("plugboard.approval.requested", { [PB.toolId]: approval.toolId, [PB.server]: approval.server, [PB.client]: approval.client, watched });
			console.error(`[approvals] ${approval.client} wants ${approval.toolId}; waiting for the user (plug approvals)`);
			fire("approval.waiting", { tool: approval.toolId, server: approval.server, client: approval.client, message: `${approval.client} wants to call ${approval.toolId}`, watched });
			// Nobody is watching: bring up the Mac app, in the background, so the user sees the request.
			// Not when the agent's own window asks: the user is looking there.
			if (!watched && !approval.askedIn) openApp();
		},
		onQuestion: (question, watched) => {
			emitEvent("plugboard.question.asked", { [PB.server]: question.server, mode: question.mode, ...(question.client ? { [PB.client]: question.client } : {}), watched });
			console.error(`[approvals] ${question.server} asks the user something (${question.mode}); waiting (plug approvals)`);
			fire("approval.waiting", { server: question.server, ...(question.client ? { client: question.client } : {}), message: `${question.server} asks: ${question.message.slice(0, 200)}`, watched });
			if (!watched && !question.askedIn) openApp();
		},
	});
	// A server's question that no agent call claims (a 2025 server asking while several calls run).
	ctx.elicit = (server, request, signal) => approvals.ask(request, { server }, signal);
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
		improvements: ctx.improvements,
		log: ctx.log,
		usage: ctx.usage,
		onProposal: (summary, client) => fire("proposal.new", { client, message: summary }),
	});
	const runner = await ctx.runner(false, approvals.approver({ client: "plugboard" }), builtin);
	// Agent requests waiting for an answer in the agent's own window, between rounds.
	const runs = new AgentRuns();
	const upstreamPrompts = new UpstreamPrompts(() => pool, () => ctx.currentConfig());
	const flows = new Map<string, Flow>();

	// Event subscriptions (MCP Events extension), followed in the background.
	const watcher = new EventWatcher({
		store: ctx.events,
		config: () => ctx.currentConfig(),
		source: (server) => pool.get(server),
		onEvent: (subscription, event) => {
			if (!subscription.command) return;
			fire("server.event", { server: subscription.server, message: `${event.name} on ${subscription.server}`, event: event.name, subscription: subscription.id, eventId: event.eventId, timestamp: event.timestamp, data: event.data });
		},
	});
	ctx.eventWatcher = watcher;
	// The app's long poll for events: what changed, by a version number.
	const eventFeed = new ChangeFeed();
	const unwatchEvents = ctx.events.onChange(() => {
		eventFeed.changed();
		watcher.sync();
	});
	watcher.sync();

	const mcp = createMcpHandler(() => createPlugboardServer({ runner, catalog: ctx.catalog, log: ctx.log, config: () => ctx.currentConfig(), broker: approvals, runs, upstreamPrompts }));

	let stopped = false;
	// A server said its tools changed: reload that server now instead of waiting for the next poll.
	const listReloads = new Map<string, ReturnType<typeof setTimeout>>();
	ctx.onListChanged = (name, list) => {
		if (stopped) return;
		if (list === "prompts") return void upstreamPrompts.refresh(name);
		if (list === "events") {
			void pool.get(name)?.listEventTypes().then(
				(types) => {
					ctx.events.replaceTypes(name, types);
					watcher.sync();
				},
				() => undefined,
			);
			return;
		}
		if (list !== "tools") return;
		clearTimeout(listReloads.get(name));
		listReloads.set(
			name,
			setTimeout(() => {
				listReloads.delete(name);
				if (stopped) return;
				emitEvent("plugboard.upstream.list_changed", { [PB.server]: name, list });
				void refreshServer(ctx, name).then((outcome) => {
					if (!outcome.ok) emitEvent("plugboard.catalog.refresh_failed", { [PB.server]: name, message: outcome.error ?? "" }, "warn");
				});
			}, LIST_CHANGED_DEBOUNCE_MS),
		);
	};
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
			const ttl = entry?.ttlMs && entry.ttlMs > 0 ? Math.max(entry.ttlMs, MIN_TTL_MS) : DEFAULT_TTL_MS;
			const stale = !entry || Date.now() - entry.fetchedAt >= ttl;
			const retry = health?.state === "error" && Date.now() - health.since >= RETRY_ERROR_MS;
			if (stale || retry) due.push(name);
		}
		// In parallel: one slow or hanging server must not hold up the others.
		await Promise.all(
			due.map(async (name) => {
				if (stopped) return;
				const outcome = await refreshServer(ctx, name);
				// The connection is open now: its prompts come along cheaply.
				if (outcome.ok) void upstreamPrompts.refresh(name);
				if (!outcome.ok) {
					console.error(`[refresh] ${name}: ${outcome.error}`);
					emitEvent("plugboard.catalog.refresh_failed", { [PB.server]: name, message: outcome.error ?? "" }, "warn");
				}
			}),
		);
	};

	const json = (value: unknown, status = 200) => Response.json(value, { status });
	// The upstream tools' definitions, as an agent connected to each server would load them: Plugboard
	// shows agents its own few tools instead. Measured once a minute at most.
	let definitions: { at: number; tools: number; chars: number } | undefined;
	const definitionsSize = () => {
		if (!definitions || Date.now() - definitions.at > 60_000) {
			const tools = ctx.catalog.tools().filter((tool) => tool.server !== BUILTIN_SERVER && tool.server !== "recipes");
			const chars = tools.reduce((sum, tool) => sum + tool.name.length + (tool.description?.length ?? 0) + JSON.stringify(tool.inputSchema ?? {}).length, 0);
			definitions = { at: Date.now(), tools: tools.length, chars };
		}
		return { tools: definitions.tools, chars: definitions.chars };
	};

	/** Begin an OAuth sign-in. The browser opens startUrl: Plugboard's page says where the user is going first. */
	const startSignIn = async (name: string, clientId?: string): Promise<{ flowId: string; startUrl: string; authorizationUrl: string }> => {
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

	/** A server in the config, or a 404 that names it. */
	const knownServer = (name: string) => {
		const found = ctx.currentConfig().servers[name];
		if (!found) throw ApiError.notFound(`No server named "${name}".`);
		return found;
	};
	const wholeNumber = (url: URL, name: string, fallback?: number) => {
		const raw = url.searchParams.get(name);
		if (raw === null || raw === "") return fallback;
		const value = Number(raw);
		if (!Number.isSafeInteger(value) || value < 0) throw ApiError.badRequest(`?${name} must be a whole number, not "${raw}".`);
		return value;
	};
	const image = (icon: { data: Uint8Array | ArrayBuffer; type: string }) =>
		new Response(icon.data, { headers: { "content-type": icon.type, "cache-control": "private, max-age=3600" } });

	/** The control API, one line per endpoint. Errors are `{ error, code }` (see router.ts). */
	const api: Router = new Router()
		.get("/api/status", async () => {
			const catalog = new Map(ctx.catalog.servers().map((s) => [s.server, s]));
			const config = ctx.currentConfig();
			const statuses = new Map((await serverStatuses(config.servers, ctx.catalog, (name) => pool.get(name)?.health)).map((s) => [s.name, s]));
			return {
				version: pkg.version,
				pid: process.pid,
				agentChanges: config.agentChanges,
				policy: { default: config.policy.default, rules: Object.keys(config.policy.rules).length },
				servers: Object.entries(config.servers).map(([name, server]) => ({
					name,
					// The name as people write it, for showing: ClickHouse Cloud, AWS.
					title: displayName(name, { ...(server.kind === "http" ? { url: server.url } : {}), ...(pool.get(name)?.serverInfo?.title ? { title: pool.get(name)?.serverInfo?.title as string } : {}) }),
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
					// Headers that hold a key, by name: the app asks before they go to another address.
					...(server.kind === "http" ? { keyHeaders: Object.entries(server.headers).filter(([, value]) => hasReferences(value)).map(([header]) => header) } : {}),
					disabledTools: server.disabledTools,
					toolsOff: statuses.get(name)?.toolsOff ?? 0,
					status: statuses.get(name)?.status,
					usable: statuses.get(name)?.usable,
					message: statuses.get(name)?.message,
					fix: statuses.get(name)?.fix,
					oauth: statuses.get(name)?.oauth,
					missingSecrets: statuses.get(name)?.missingSecrets,
				})),
			};
		})
		.post("/api/refresh", async ({ request }) => {
			const body = await jsonBody<{ servers: unknown; reset: unknown }>(request);
			if (body.servers !== undefined && !(Array.isArray(body.servers) && body.servers.every((name) => typeof name === "string"))) {
				throw ApiError.badRequest('"servers" must be a list of server names.');
			}
			const servers = body.servers as string[] | undefined;
			const names = servers?.length ? servers : Object.keys(ctx.currentConfig().servers);
			// reset: drop the connection first, so a new secret or sign-in is used (plug secret set sends it).
			if (body.reset === true) await Promise.all(names.map((name) => pool.get(name)?.reset()));
			return Promise.all(names.map((name) => refreshServer(ctx, name)));
		})
		.get("/api/approvals", ({ request, url }) => {
			if (url.searchParams.get("wait") !== "1") return approvals.snapshot();
			return approvals.wait(wholeNumber(url, "after"), 25_000, request.signal);
		})
		.post("/api/approvals/:id", async ({ request, params }) => {
			const body = await jsonBody<{ answer: unknown; channel: unknown }>(request);
			if (body.answer !== "once" && body.answer !== "session" && body.answer !== "always" && body.answer !== "deny") throw ApiError.badRequest('"answer" must be "once", "session", "always", or "deny".');
			const id = params.id as string;
			// Plugboard's own changes never become a standing rule, whatever the answer says.
			const savedRule = body.answer === "always" && approvals.list().find((p) => p.id === id)?.permanent === true;
			const answered = await approvals.answer(id, body.answer as Answer, body.channel === "cli" ? "cli" : "app");
			if (!answered) throw ApiError.notFound("That request is no longer waiting: it was answered, timed out, or cancelled.");
			return { ok: true, savedRule };
		})
		.post("/api/learned/:tool", async ({ request, params }) => {
			// "keep": the learned rule stays and the notice goes. "undo": the tool asks again, by a rule of its own, so it isn't learned again.
			const body = await jsonBody<{ action: unknown }>(request);
			if (body.action !== "keep" && body.action !== "undo") throw ApiError.badRequest('"action" must be "keep" or "undo".');
			const toolId = params.tool as string;
			if (!approvals.learnedRules().some((rule) => rule.toolId === toolId)) throw ApiError.notFound(`Plugboard has no learned rule for ${toolId} waiting.`);
			if (body.action === "undo") ctx.reloadConfig(await setPolicyRule(ctx.path, toolId, "ask"));
			history.settleLearned(toolId);
			approvals.touch();
			return { ok: true };
		})
		.post("/api/grants/revoke", async ({ request }) => {
			const body = await jsonBody<{ client: unknown; tool: unknown }>(request);
			if (typeof body.client !== "string" || typeof body.tool !== "string") throw ApiError.badRequest('"client" and "tool" must be strings.');
			if (!grants.revoke(body.client, body.tool)) throw ApiError.notFound(`${body.client} has no 8-hour grant for ${body.tool}.`);
			approvals.touch();
			return { ok: true };
		})
		.post("/api/questions/:id", async ({ request, params }) => {
			// The user's answer to an upstream server's question: accept (with the form's values), decline, or cancel.
			const body = await jsonBody<{ action: unknown; content: unknown }>(request);
			if (body.action !== "accept" && body.action !== "decline" && body.action !== "cancel") throw ApiError.badRequest('"action" must be "accept", "decline", or "cancel".');
			if (body.content !== undefined && (typeof body.content !== "object" || body.content === null || Array.isArray(body.content))) throw ApiError.badRequest('"content" must be an object of the form\'s fields.');
			const answered = approvals.answerQuestion(params.id as string, { action: body.action, ...(body.content ? { content: body.content as Record<string, string> } : {}) });
			if (!answered) throw ApiError.notFound("That question is no longer waiting: it was answered, timed out, or cancelled.");
			return { ok: true };
		})
		// Events (MCP Events extension): types, subscriptions, and the events after ?seq=. Long poll with ?wait=1&after=<version>.
		.get("/api/events", async ({ request, url }) => {
			if (url.searchParams.get("wait") === "1") await eventFeed.wait(wholeNumber(url, "after"), 25_000, request.signal);
			const seq = wholeNumber(url, "seq");
			return {
				version: eventFeed.version,
				lastSeq: ctx.events.lastSeq(),
				types: ctx.events.types(),
				subscriptions: ctx.events.subscriptions(),
				events: seq === undefined ? ctx.events.recent({ limit: 50 }) : ctx.events.recent({ after: seq, limit: 100 }),
			};
		})
		.post("/api/events/subscriptions", async ({ request }) => {
			// The user follows an event type (the app's switch, plug events follow).
			const body = await jsonBody<{ server: unknown; name: unknown; arguments: unknown; notify: unknown; command: unknown }>(request);
			if (typeof body.server !== "string" || typeof body.name !== "string") throw ApiError.badRequest('"server" and "name" must be strings.');
			knownServer(body.server);
			if (body.arguments !== undefined && (typeof body.arguments !== "object" || body.arguments === null || Array.isArray(body.arguments))) throw ApiError.badRequest('"arguments" must be an object.');
			if (!ctx.events.type(body.server, body.name)) throw ApiError.notFound(`${body.server} offers no event named ${body.name}.`);
			const { subscription, created } = ctx.events.subscribe({
				server: body.server,
				name: body.name,
				arguments: (body.arguments ?? {}) as Record<string, unknown>,
				notify: body.notify !== false,
				command: body.command === true,
				createdBy: "user",
			});
			watcher.sync();
			return { ...((await watcher.settled(subscription.id, 10_000)) ?? subscription), created };
		})
		.post("/api/events/subscriptions/:id", async ({ request, params }) => {
			// On or off, notify, run the command, or remove.
			const body = await jsonBody<{ enabled: unknown; notify: unknown; command: unknown; remove: unknown }>(request);
			const id = params.id as string;
			if (body.remove === true) {
				if (!ctx.events.remove(id)) throw ApiError.notFound(`No subscription ${id}.`);
				watcher.sync();
				return { ok: true };
			}
			for (const key of ["enabled", "notify", "command"] as const) if (body[key] !== undefined && typeof body[key] !== "boolean") throw ApiError.badRequest(`"${key}" must be true or false.`);
			const updated = ctx.events.update(id, {
				...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
				...(typeof body.notify === "boolean" ? { notify: body.notify } : {}),
				...(typeof body.command === "boolean" ? { command: body.command } : {}),
			});
			if (!updated) throw ApiError.notFound(`No subscription ${id}.`);
			watcher.sync();
			return updated;
		})
		// Skills servers publish (MCP Skills extension), from the last refresh; one server's with ?server=.
		.get("/api/skills", ({ url }) => {
			const server = url.searchParams.get("server") ?? undefined;
			if (server !== undefined) knownServer(server);
			return ctx.skills.list(server);
		})
		.get("/api/review", ({ url }) => {
			const name = query(url, "server", "<name>");
			knownServer(name);
			return reviewServer(ctx.currentConfig(), name, ctx.catalog.tools(name));
		})
		.get("/api/log", ({ url }) => ctx.log.recent(Math.min(Math.max(wholeNumber(url, "limit", 20) ?? 20, 1), 500), wholeNumber(url, "before")))
		// Totals since a time (the app sends the start of the day), for the overview above Activity.
		.get("/api/log/stats", ({ url }) => ({ ...ctx.log.stats(wholeNumber(url, "since") ?? Date.now() - 86_400_000), definitions: definitionsSize() }))
		.get("/api/running", ({ request, url }) => (url.searchParams.get("wait") === "1" ? liveRuns.wait(wholeNumber(url, "after"), 25_000, request.signal) : liveRuns.snapshot()))
		.get("/api/catalog", () => {
			// Every tool of every configured server (and the recipes), one line each: what the app's search looks through.
			const servers = ctx.currentConfig().servers;
			return ctx.catalog
				.tools()
				.filter((tool) => tool.server === "recipes" || servers[tool.server] !== undefined)
				.map((tool) => ({
					id: tool.id,
					server: tool.server,
					name: tool.name,
					...(tool.title ? { title: tool.title } : {}),
					summary: (tool.description ?? "").trim().split("\n")[0]?.slice(0, 200) ?? "",
				}));
		})
		.get("/api/lock", () => ({ agentChanges: ctx.currentConfig().agentChanges }))
		.post("/api/lock", async ({ request }) => {
			// The app's switch: whether agents may change Plugboard's settings. The CLI has no command for it.
			const body = await jsonBody<{ mode: unknown }>(request);
			if (body.mode !== "open" && body.mode !== "ask" && body.mode !== "locked") throw ApiError.badRequest('"mode" must be "open", "ask", or "locked".');
			ctx.reloadConfig(await setConfigValue(ctx.path, ["agentChanges"], body.mode === "open" ? undefined : body.mode));
			emitEvent("plugboard.lock.changed", { mode: body.mode });
			return { agentChanges: body.mode };
		})
		.get("/api/insights", ({ url }) => {
			let since: number;
			try {
				since = Date.now() - windowMs(url.searchParams.get("since") ?? "7d");
			} catch (error) {
				throw ApiError.badRequest(error instanceof Error ? error.message : String(error));
			}
			const tool = url.searchParams.get("tool") ?? undefined;
			return computeInsights({ log: ctx.log, usage: ctx.usage, improvements: ctx.improvements, catalog: ctx.catalog }, { since, ...(tool ? { tool } : {}) });
		})
		.get("/api/improvements", () => {
			const runs = ctx.log.since(Date.now() - 14 * 86_400_000);
			return ctx.improvements.all().map((item) => ({ ...item, ...(item.status === "approved" ? { effect: effectOf(item, runs) } : {}) }));
		})
		.post("/api/improvements/:id", async ({ request, params }) => {
			const body = await jsonBody<{ action: unknown }>(request);
			try {
				if (body.action === "approve") return await ctx.improvements.approve(params.id as string, ctx.toolLookup);
				if (body.action === "remove") return await ctx.improvements.remove(params.id as string);
			} catch (error) {
				if (error instanceof ImprovementError) throw error.message.startsWith("No proposal") ? ApiError.notFound(error.message) : ApiError.badRequest(error.message);
				throw error;
			}
			throw ApiError.badRequest('"action" must be "approve" or "remove" (removing a pending proposal rejects it).');
		})
		.post("/api/auth/start", async ({ request }) => {
			const body = await jsonBody<{ server: unknown; clientId: unknown }>(request);
			if (typeof body.server !== "string" || !body.server) throw ApiError.badRequest('Pass "server": the name of the server to sign in to.');
			knownServer(body.server);
			try {
				return await startSignIn(body.server, typeof body.clientId === "string" ? body.clientId : undefined);
			} catch (error) {
				// Expected refusals: a local server, no OAuth on the server, a provider that said no.
				throw ApiError.badRequest(error instanceof Error ? error.message : String(error));
			}
		})
		.get("/api/auth/flows/:id", ({ params }) => {
			const flow = flows.get(params.id as string);
			if (!flow) throw ApiError.notFound("That sign-in expired or never started. Start it again.");
			// A failed sign-in is still a found flow: its `error` is part of the answer, with status "error".
			return { status: flow.status, server: flow.signIn.server, ...(flow.error ? { error: flow.error } : {}), ...(flow.tools !== undefined ? { tools: flow.tools } : {}) };
		})
		.get("/api/tools", ({ url }) => {
			// One server's tools with what decides their fate: off or on, and the policy for each.
			const name = query(url, "server", "<name>");
			knownServer(name);
			const config = ctx.currentConfig();
			return ctx.catalog.tools(name).map((tool) => {
				const offBy = toolOffBy(config, tool);
				const decision = standingDecision(config, tool);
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
			});
		})
		.get("/api/site-icon", async ({ url }) => {
			const icon = await siteIcon(query(url, "url", "<https://…>"));
			if (!icon) throw ApiError.notFound("That site has no icon Plugboard can use.");
			return image(icon);
		})
		.get("/api/icons/:name", async ({ params }) => {
			const name = params.name as string;
			const server = knownServer(name);
			const icon = await serverIcon(name, server, pool.get(name)?.serverInfo?.icons);
			if (!icon) throw ApiError.notFound(`${name} has no icon.`);
			return image(icon);
		})
		.get("/api/traces/:id", ({ params }) => {
			const db = openTraces();
			if (!db) throw ApiError.notFound("There are no traces yet.");
			try {
				const traceId = resolveTrace(db, params.id as string);
				const { spans, logs } = loadTrace(db, traceId);
				return traceJson(traceId, spans, logs);
			} catch (error) {
				if (error instanceof TraceNotFoundError) throw ApiError.notFound(error.message);
				throw error;
			} finally {
				db.close();
			}
		});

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
		// Anything that escapes a handler is still JSON, never Bun's HTML error page.
		error(error) {
			console.error("[http] request failed:", error);
			return errorResponse(500, "internal", error instanceof Error ? error.message : String(error));
		},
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
				return errorResponse(401, "unauthorized", "Missing or wrong bearer token (see ~/Library/Application Support/Plugboard/token).");
			}
			if (keyed) {
				url.pathname = "/mcp";
				request = new Request(url.href, { method: request.method, headers: request.headers, body: request.body, signal: request.signal, duplex: "half" } as RequestInit);
			}
			// The app's and the CLI's reads (status, logs, approvals, traces) poll every few seconds:
			// spans for them would bury the agents' requests. Changes and MCP requests get a span.
			if (request.method === "GET" && url.pathname.startsWith("/api/")) return api.handle(request, url);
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
					const response = url.pathname === "/mcp" ? await mcp.fetch(request) : url.pathname.startsWith("/api/") ? await api.handle(request, url) : errorResponse(404, "not_found", `There is nothing at ${path}.`);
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
			for (const timer of listReloads.values()) clearTimeout(timer);
			stopWatching();
			// Paused requests first: their work stops, instead of running on with no one to hand the result to.
			runs.stopAll();
			unwatchEvents();
			watcher.stop();
			ctx.eventWatcher = undefined;
			approvals.close("Plugboard stopped before anyone answered");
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

/** A version number that changes with every change, and a long poll on it. */
class ChangeFeed {
	/** Starts at the clock, so a restarted daemon never repeats a version. */
	version = Date.now();
	private waiters = new Set<() => void>();

	changed(): void {
		this.version++;
		for (const waiter of [...this.waiters]) waiter();
	}

	/** At once when `after` isn't the current version; else when it changes, or after `timeoutMs`. */
	async wait(after: number | undefined, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		if (after !== this.version) return;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.waiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			this.waiters.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}
}
