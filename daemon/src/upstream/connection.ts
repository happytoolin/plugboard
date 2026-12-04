import {
	type CallToolResult,
	type ElicitationHandler,
	JSON_RPC_ERROR_CODES,
	McpError,
	McpHttpError,
	type ElicitRequestParams,
	type ElicitResult,
	type GetPromptResult,
	type Implementation,
	McpAuthRequiredError,
	McpClient,
	McpProbeClosedError,
	type McpTransport,
	type NegotiationMode,
	type Prompt,
	type ProtocolEra,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	StdioTransport,
	StreamableHttpTransport,
	type Task,
	type Tool,
} from "@plugboard/mcp";
import { adaptOAuthProvider, McpOAuthAuthorizationRequiredError, McpOAuthProvider } from "@plugboard/mcp/oauth";
import { randomBytes } from "node:crypto";
import { SpanKind } from "@opentelemetry/api";
import pkg from "../../package.json" with { type: "json" };
import { ATTR_MCP_METHOD_NAME, ATTR_MCP_PROTOCOL_VERSION, ATTR_NETWORK_TRANSPORT, NETWORK_TRANSPORT_PIPE, NETWORK_TRANSPORT_TCP, PB } from "../trace/semconv.ts";
import { activeSpan, emitEvent, injectContext, inSpan } from "../trace/telemetry.ts";
import type { HttpServerConfig, ServerConfig, StdioServerConfig } from "../config/types.ts";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import type { SecretResolver } from "../secrets/resolve.ts";
import type { EraCache } from "./era-cache.ts";

export type HealthState = "sleeping" | "connecting" | "ok" | "needs-auth" | "error" | "disabled";

export interface Health {
	state: HealthState;
	/** For needs-auth and error: what went wrong and what to do. Agents see this. */
	message?: string;
	/** The last stderr lines of a stdio server: for the user only, since a failing server may print its key. */
	detail?: string;
	since: number;
	era?: ProtocolEra;
	protocolVersion?: string;
	/** Why the last tool list failed, though the server connected (cleared when one works). Agents see it. */
	listError?: string;
}

export interface ConnectionDeps {
	eraCache: EraCache;
	resolver: SecretResolver;
	/** Base environment for stdio servers: the login-shell snapshot (PATH etc.). */
	stdioEnv: () => Promise<Record<string, string>>;
	/** OAuth redirect URI registered for this daemon: http://127.0.0.1:<port>/oauth/callback. */
	oauthRedirectUrl: string;
	onHealth?: (server: string, health: Health) => void;
	/**
	 * Who answers a server's question (MCP elicitation) that no agent call can take: the daemon's
	 * approvals broker. Without it the connection declares no elicitation, and servers don't ask.
	 */
	elicit?: (server: string, request: ElicitRequestParams, signal: AbortSignal) => Promise<ElicitResult>;
	/** The server said a list changed (tools, prompts, or resources), so a cached copy is stale. */
	onListChanged?: (server: string, list: ListKind) => void;
	/** How long a failed connect blocks new attempts. Default 60 s. */
	failureBackoffMs?: number;
	requestTimeoutMs?: number;
}

/** A server is unreachable right now; the message says why and when it last failed. */
export class UpstreamUnavailableError extends Error {
	constructor(
		readonly server: string,
		readonly health: Health,
	) {
		const ago = Math.max(0, Math.round((Date.now() - health.since) / 1000));
		// Written for agents as much as people: what is wrong, who can fix it, and not to retry.
		const text =
			health.state === "needs-auth"
				? `${server} needs the user to sign in (${health.message ?? `plug auth ${server}`}). Calls to it fail until then; do not retry.`
				: health.state === "disabled"
					? `${server} is turned off in the Plugboard config`
					: health.state === "error"
						? `${server} is unavailable: ${health.message ?? "the connection failed"} (failed ${ago}s ago)`
						: `${server} is ${health.state}${health.message ? `: ${health.message}` : ""}`;
		super(text);
		this.name = "UpstreamUnavailableError";
	}
}

export type ListKind = "tools" | "prompts" | "resources";

/** Answers one server question (MCP elicitation) for the call that caused it. */
export type Elicitor = (request: ElicitRequestParams, signal: AbortSignal) => Promise<ElicitResult>;

const LIST_NOTIFICATIONS: Record<ListKind, string> = {
	tools: "notifications/tools/list_changed",
	prompts: "notifications/prompts/list_changed",
	resources: "notifications/resources/list_changed",
};

/** How long to wait before listening again after a subscription stream ends: doubles up to a minute. */
const LISTEN_RETRY_MS = [1_000, 2_000, 5_000, 15_000, 60_000];

export const CLIENT_INFO = { name: "Plugboard", version: pkg.version };
const MAX_MESSAGE = 300;

function describe(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}

/** Questions one call may have open at once, and ask in all; past these the server hears "cancel". */
const MAX_OPEN_QUESTIONS = 3;
const MAX_QUESTIONS_PER_CALL = 10;

/** Longest error text from a server that reaches agents (and logs); the rest is cut. */
export const MAX_UPSTREAM_ERROR_CHARS = 4_000;
/** Deepest result nesting accepted: JSON.stringify (logs, traces, shaping) overflows the stack and stalls the daemon on deeper ones. */
export const MAX_RESULT_DEPTH = 256;

/** A server's error, its text cut to MAX_UPSTREAM_ERROR_CHARS. The same object, so its class still tells timeouts and the like apart. */
function clipError(error: unknown): unknown {
	if (error instanceof Error && error.message.length > MAX_UPSTREAM_ERROR_CHARS) {
		error.message = `${error.message.slice(0, MAX_UPSTREAM_ERROR_CHARS)}… (${(error.message.length - MAX_UPSTREAM_ERROR_CHARS).toLocaleString("en")} more characters)`;
	}
	return error;
}

/** What an HTTP status means, for the agent: enough to decide whether to try again. */
function httpMeaning(status: number): string {
	if (status === 429) return " (too many requests: wait before trying again)";
	if (status >= 500) return " (a server error)";
	if (status === 404) return " (not found)";
	if (status === 403) return " (forbidden)";
	if (status === 413) return " (the request was too large)";
	return "";
}

/**
 * An HTTP failure as agents may read it: the status, never the reply's body. Error pages can hold
 * secrets (stack traces, connection strings), so like stderr the body goes to the user's log only.
 */
function withoutBody(server: string, error: unknown): unknown {
	// Only a reply's body can leak: errors without one (a reply too large, say) keep their message.
	if (!(error instanceof McpHttpError) || error.name === "McpAuthRequiredError" || !error.body.trim()) return error;
	emitEvent("plugboard.upstream.http_error", { [PB.server]: server, status: error.status, body: error.body.slice(0, 2_000) }, "warn");
	const safe = new Error(`${server} answered HTTP ${error.status}${httpMeaning(error.status)}. Its reply is in Plugboard's log, for the user.`);
	return Object.assign(safe, { status: error.status });
}

/** Whether a parsed JSON value nests deeper than `max` arrays and objects. Iterative, and stops early. */
export function nestsDeeperThan(value: unknown, max: number): boolean {
	const stack: [unknown, number][] = [[value, 0]];
	while (stack.length > 0) {
		const [item, depth] = stack.pop() as [unknown, number];
		if (item === null || typeof item !== "object") continue;
		if (depth >= max) return true;
		for (const child of Array.isArray(item) ? item : Object.values(item)) if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
	}
	return false;
}

function isAuthError(error: unknown): boolean {
	return error instanceof McpAuthRequiredError || error instanceof McpOAuthAuthorizationRequiredError;
}

/**
 * One upstream server: connects on first use, remembers its era, refreshes OAuth tokens, stops stdio
 * servers when idle, and backs off after a failure instead of retrying on every call.
 */
export class UpstreamConnection {
	private clientValue: McpClient | undefined;
	private connecting: Promise<McpClient> | undefined;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private transport: McpTransport | undefined;
	private healthValue: Health;
	/** Changes on every (re)connect, so traces show which connection served a call. */
	private connectionIdValue: string | undefined;
	/** The open `subscriptions/listen` stream (modern servers), closed with the connection. */
	private subscription: { close(): void } | undefined;
	private listenTimer: ReturnType<typeof setTimeout> | undefined;
	/** Why the last tools/list failed; it outlives reconnects until a list works. */
	private listErrorValue: string | undefined;
	/** Question handlers of the calls in flight: a 2025 server's `elicitation/create` goes to the only one. */
	private elicitors = new Set<ElicitationHandler>();
	/** Counts closes, so a connect that was under way during one knows its connection has no owner. */
	private closes = 0;
	/** The pool let go of this connection for good (see retire()). */
	private retired = false;

	constructor(
		readonly name: string,
		readonly config: ServerConfig,
		private readonly deps: ConnectionDeps,
	) {
		this.healthValue = { state: config.enabled ? "sleeping" : "disabled", since: Date.now() };
	}

	get health(): Health {
		return this.listErrorValue && this.healthValue.state !== "needs-auth" ? { ...this.healthValue, listError: this.listErrorValue } : this.healthValue;
	}

	/** Recent stderr of a stdio server, for diagnosing startup failures. */
	get stderr(): string {
		return this.transport instanceof StdioTransport ? this.transport.stderr : "";
	}

	get connectionId(): string | undefined {
		return this.connectionIdValue;
	}

	/** What the server said about itself on this connection: name, version, icons. */
	get serverInfo(): Implementation | undefined {
		return this.clientValue?.serverInfo;
	}

	get instructions(): string | undefined {
		return this.clientValue?.instructions;
	}

	/** The connected client, connecting first if needed. */
	async client(options: { ignoreBackoff?: boolean } = {}): Promise<McpClient> {
		if (!this.config.enabled) throw new UpstreamUnavailableError(this.name, this.healthValue);
		// Connecting now would start a server that nothing will ever stop.
		if (this.retired) throw new UpstreamUnavailableError(this.name, { state: "sleeping", message: "Plugboard is stopping, or this server's settings just changed", since: Date.now() });
		if (this.clientValue?.connectionState === "connected") return this.clientValue;
		const backoff = this.deps.failureBackoffMs ?? 60_000;
		const { state, since } = this.healthValue;
		if (!options.ignoreBackoff && (state === "error" || state === "needs-auth") && Date.now() - since < backoff) {
			throw new UpstreamUnavailableError(this.name, this.healthValue);
		}
		if (!this.connecting) {
			// close() lets go of a connect under way, so a later call starts its own: only the attempt
			// that is still the current one may clear the field.
			const attempt = this.connect().finally(() => {
				if (this.connecting === attempt) this.connecting = undefined;
			});
			this.connecting = attempt;
		}
		return this.connecting;
	}

	async listTools(options: { ignoreBackoff?: boolean } = {}): Promise<{ tools: Tool[]; ttlMs?: number }> {
		return inSpan("tools/list", { kind: SpanKind.CLIENT, attributes: { [ATTR_MCP_METHOD_NAME]: "tools/list", [PB.server]: this.name } }, async (span) => {
			const client = await this.client(options);
			span.setAttribute(PB.connectionId, this.connectionIdValue ?? "");
			let tools: Tool[];
			try {
				tools = await client.listTools({ meta: injectContext() });
			} catch (error) {
				// Connected, but no tool list: say why, or agents would wait for a list that never comes.
				this.listErrorValue = describe(withoutBody(this.name, error));
				this.deps.onHealth?.(this.name, this.health);
				throw clipError(withoutBody(this.name, error));
			}
			this.listErrorValue = undefined;
			this.touch();
			const ttlMs = client.cacheHints("tools/list")?.ttlMs;
			span.setAttribute(PB.toolCount, tools.length);
			return { tools, ...(ttlMs === undefined ? {} : { ttlMs }) };
		});
	}

	/**
	 * Never retried: a call that failed midway may already have had side effects. `elicit` answers the
	 * server's questions during this call; a call the server runs as a task is followed to its result.
	 */
	async callTool(name: string, args: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number; elicit?: Elicitor } = {}): Promise<CallToolResult> {
		const client = await this.client();
		this.touch();
		const span = activeSpan();
		span?.setAttributes({ [PB.connectionId]: this.connectionIdValue ?? "", [PB.era]: client.era ?? "", [ATTR_MCP_PROTOCOL_VERSION]: client.protocolVersion ?? "" });
		const elicit = options.elicit;
		// A question lives no longer than its call: once the call fails or times out, the user is not left answering it.
		const callOver = new AbortController();
		// A few questions per call reach the user; a server asking dozens gets "cancel" for the rest.
		let open = 0;
		let asked = 0;
		const handler: ElicitationHandler | undefined = elicit
			? async (request, context) => {
					if (open >= MAX_OPEN_QUESTIONS || asked >= MAX_QUESTIONS_PER_CALL) {
						emitEvent("plugboard.upstream.question_refused", { [PB.server]: this.name, open, asked }, "warn");
						return { action: "cancel" };
					}
					open++;
					asked++;
					try {
						return await elicit(request, AbortSignal.any([context.signal, callOver.signal]));
					} finally {
						open--;
					}
				}
			: undefined;
		if (handler) this.elicitors.add(handler);
		let lastStatus: string | undefined;
		const onTask = (task: Task) => {
			// A long call (a task): each status change shows on the call's span, and keeps a stdio server awake.
			this.touch();
			if (task.status === lastStatus) return;
			if (lastStatus === undefined) span?.setAttribute(PB.taskId, task.taskId);
			lastStatus = task.status;
			span?.addEvent("task", { [PB.taskId]: task.taskId, [PB.taskStatus]: task.status, ...(task.statusMessage ? { message: task.statusMessage.slice(0, 300) } : {}) });
		};
		let result: CallToolResult;
		try {
			// The caller span (the runner's tools/call) continues on the upstream server: _meta.traceparent.
			result = await client.callTool(name, args, {
				...(options.signal ? { signal: options.signal } : {}),
				...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
				...(handler ? { onElicitation: handler } : {}),
				onTask,
				// Asking for progress lets a slow server keep the call alive: each report restarts the timeout.
				onProgress: (progress) => {
					this.touch();
					span?.addEvent("progress", { progress: progress.progress, ...(progress.total !== undefined ? { total: progress.total } : {}), ...(progress.message ? { message: progress.message.slice(0, 200) } : {}) });
				},
				meta: injectContext(),
			});
		} catch (error) {
			throw clipError(withoutBody(this.name, error));
		} finally {
			if (handler) this.elicitors.delete(handler);
			callOver.abort();
			this.touch();
		}
		if (nestsDeeperThan(result, MAX_RESULT_DEPTH)) {
			throw new Error(`${this.name} returned a result nested more than ${MAX_RESULT_DEPTH} levels deep, which Plugboard does not accept. The call may have run.`);
		}
		return result;
	}

	/** The server's resources (every page), or none when it offers no resources. */
	async listResources(): Promise<{ resources: Resource[]; templates: ResourceTemplate[] }> {
		return this.traced("resources/list", async (client) => {
			if (!client.serverCapabilities?.resources) return { resources: [], templates: [] };
			const [resources, templates] = await Promise.all([client.listResources({ meta: injectContext() }), client.listResourceTemplates({ meta: injectContext() }).catch(() => [])]);
			return { resources, templates };
		});
	}

	async readResource(uri: string, options: { signal?: AbortSignal; elicit?: Elicitor } = {}): Promise<ReadResourceResult> {
		return this.traced("resources/read", (client) => {
			if (!client.serverCapabilities?.resources) throw new Error(`${this.name} offers no resources. listResources() shows the servers that do.`);
			const elicit = options.elicit;
			return client.readResource(uri, { ...(options.signal ? { signal: options.signal } : {}), ...(elicit ? { onElicitation: (request, context) => elicit(request, context.signal) } : {}), meta: injectContext() });
		});
	}

	/** The server's prompts, or none when it offers no prompts. */
	async listPrompts(): Promise<Prompt[]> {
		return this.traced("prompts/list", (client) => (client.serverCapabilities?.prompts ? client.listPrompts({ meta: injectContext() }) : Promise.resolve([])));
	}

	async getPrompt(name: string, args: Record<string, string> | undefined, options: { signal?: AbortSignal; elicit?: Elicitor } = {}): Promise<GetPromptResult> {
		return this.traced("prompts/get", (client) => {
			const elicit = options.elicit;
			return client.getPrompt(name, args, { ...(options.signal ? { signal: options.signal } : {}), ...(elicit ? { onElicitation: (request, context) => elicit(request, context.signal) } : {}), meta: injectContext() });
		});
	}

	/** One request to the server as a client span, connecting first if needed. */
	private traced<T>(method: string, run: (client: McpClient) => Promise<T>): Promise<T> {
		return inSpan(method, { kind: SpanKind.CLIENT, attributes: { [ATTR_MCP_METHOD_NAME]: method, [PB.server]: this.name } }, async (span) => {
			const client = await this.client();
			span.setAttribute(PB.connectionId, this.connectionIdValue ?? "");
			this.touch();
			try {
				return await run(client);
			} catch (error) {
				throw clipError(withoutBody(this.name, error));
			} finally {
				this.touch();
			}
		});
	}

	async close(reason = "closed"): Promise<void> {
		this.closes++;
		clearTimeout(this.idleTimer);
		this.stopListening();
		// A connect under way is cancelled (see connectNow); the next call must not wait on it.
		this.connecting = undefined;
		// Now, not after the waits below: a call may connect again meanwhile, and that connection's
		// health must not be overwritten when this close finishes.
		if (this.config.enabled && (this.healthValue.state === "ok" || this.healthValue.state === "connecting")) this.setHealth({ state: "sleeping" });
		const client = this.clientValue;
		// Mid-connect there is a transport (for a local server, a running process) but no client yet.
		// Closing it ends the connect; left alone, the connect would finish with no one to close it.
		const opening = client ? undefined : this.transport;
		if (client) emitEvent("plugboard.upstream.closed", { [PB.server]: this.name, [PB.connectionId]: this.connectionIdValue ?? "", reason });
		this.clientValue = undefined;
		this.transport = undefined;
		await client?.close().catch(() => undefined);
		await opening?.close().catch(() => undefined);
	}

	/**
	 * Close for good: the server was removed or its settings changed (the pool has a new connection for
	 * it), or Plugboard is stopping. A caller that still holds this one is refused instead of starting
	 * the server again.
	 */
	async retire(): Promise<void> {
		this.retired = true;
		await this.close("retired");
	}

	/** Close and clear any failure, so the next use connects fresh (after a sign-in, say). */
	async reset(): Promise<void> {
		const closing = this.close();
		// Before the wait, like close(): a call may be connecting again by the time it is over.
		if (this.config.enabled && this.healthValue.state !== "sleeping") this.setHealth({ state: "sleeping" });
		await closing;
	}

	private setHealth(health: Omit<Health, "since">): void {
		const from = this.healthValue?.state;
		this.healthValue = { ...health, since: Date.now() };
		this.deps.onHealth?.(this.name, this.healthValue);
		if (from === health.state) return;
		emitEvent(
			"plugboard.upstream.health",
			{
				[PB.server]: this.name,
				[PB.healthFrom]: from ?? "",
				[PB.healthTo]: health.state,
				...(health.message ? { message: health.message } : {}),
				// stderr stays local: traces never reach the model.
				...(health.detail ? { detail: health.detail } : {}),
			},
			health.state === "error" || health.state === "needs-auth" ? "warn" : "info",
		);
	}

	/** Stdio servers stop after `idleTimeoutMs` without calls; remote ones hold nothing worth freeing. */
	private touch(): void {
		if (this.config.kind !== "stdio") return;
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => void this.close("idle"), this.config.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	private connect(): Promise<McpClient> {
		const cached = this.deps.eraCache.mode(this.name, this.config);
		return inSpan(
			`connect ${this.name}`,
			{
				kind: SpanKind.CLIENT,
				attributes: {
					[PB.server]: this.name,
					[PB.negotiation]: typeof cached === "object" ? `modern ${cached.modern}` : cached,
					[ATTR_NETWORK_TRANSPORT]: this.config.kind === "stdio" ? NETWORK_TRANSPORT_PIPE : NETWORK_TRANSPORT_TCP,
				},
			},
			(span) => this.connectNow(cached, span),
		);
	}

	private async connectNow(cached: NegotiationMode, span: import("@opentelemetry/api").Span): Promise<McpClient> {
		const closes = this.closes;
		// Left over from a connection that dropped: it must not close the one being opened.
		clearTimeout(this.idleTimer);
		this.setHealth({ state: "connecting" });
		try {
			const closed = () => closes !== this.closes;
			const client = await this.connectWith(cached, closed).catch(async (error) => {
				if (isAuthError(error) || cached === "auto" || closed()) throw error;
				// The cached era no longer works: forget it and probe again.
				this.deps.eraCache.forget(this.name);
				span.addEvent("era cache stale; probing again", { [PB.negotiation]: "auto" });
				return this.connectWith("auto", closed);
			});
			if (closed()) {
				// Closed while connecting (shutdown, a config change, a sign-in): nothing would ever close this one.
				await client.close().catch(() => undefined);
				throw new Error("closed while connecting");
			}
			this.clientValue = client;
			const connectionId = randomBytes(4).toString("hex");
			this.connectionIdValue = connectionId;
			const stdio = this.transport instanceof StdioTransport ? this.transport : undefined;
			span.setAttributes({ [PB.connectionId]: connectionId, [PB.era]: client.era ?? "legacy", [ATTR_MCP_PROTOCOL_VERSION]: client.protocolVersion ?? "", ...(stdio?.pid ? { [PB.stdioPid]: stdio.pid } : {}) });
			client.onClose(() => {
				if (this.clientValue !== client) return;
				// Not closed by us: the server process exited or the connection dropped.
				emitEvent("plugboard.upstream.dropped", { [PB.server]: this.name, [PB.connectionId]: connectionId, ...(stdio ? { [PB.stdioPid]: stdio.pid ?? 0, detail: stdio.stderr.trim().split("\n").slice(-5).join(" | ").slice(0, 1000) } : {}) }, "warn");
				this.clientValue = undefined;
				clearTimeout(this.idleTimer);
				this.stopListening();
				if (this.healthValue.state === "ok") this.setHealth({ state: "sleeping" });
			});
			this.watchLists(client);
			const era = client.era ?? "legacy";
			this.deps.eraCache.remember(this.name, this.config, era, client.protocolVersion ?? "");
			this.setHealth({ state: "ok", era, ...(client.protocolVersion ? { protocolVersion: client.protocolVersion } : {}) });
			this.touch();
			return client;
		} catch (error) {
			if (closes !== this.closes) {
				// Not a failure of the server: no error state, and no backoff for the next call. close() set the
				// health; another connect may be under way by now, so it is not touched here.
				throw new UpstreamUnavailableError(this.name, { state: "sleeping", message: "its connection was closed while it was opening", since: Date.now() });
			}
			if (isAuthError(error)) {
				this.setHealth({ state: "needs-auth", message: `the user can run: plug auth ${this.name}` });
			} else {
				const stderr = this.stderr.trim().split("\n").slice(-3).join(" | ");
				// The reply's body (and stderr) only in `detail`, which the user sees and agents don't.
				// A local server that quit while starting: say so, not just that the connection closed.
				const exit = this.transport instanceof StdioTransport ? this.transport.exit : undefined;
				if (exit) error = new Error(`the server exited${exit.signal ? ` (killed by ${exit.signal})` : exit.code !== null ? ` with code ${exit.code}` : ""} while starting. Its output is in the server's details, for the user.`);
				const body = error instanceof McpHttpError && error.name !== "McpAuthRequiredError" && error.body ? `reply: ${error.body.trim().slice(0, 300)}` : undefined;
				const detail = [body, stderr ? `stderr: ${stderr.slice(0, 300)}` : undefined].filter(Boolean).join(" · ");
				this.setHealth({ state: "error", message: describe(withoutBody(this.name, error)), ...(detail ? { detail } : {}) });
			}
			throw new UpstreamUnavailableError(this.name, this.healthValue);
		}
	}

	/**
	 * Change notifications, so the catalog updates as soon as a server's tools change instead of at the
	 * next poll. Legacy servers push them on their own; modern ones need a `subscriptions/listen` stream,
	 * opened again (with a growing pause) whenever it ends while the connection lives.
	 */
	private watchLists(client: McpClient): void {
		const capabilities = client.serverCapabilities ?? {};
		const kinds = (Object.keys(LIST_NOTIFICATIONS) as ListKind[]).filter((kind) => capabilities[kind]?.listChanged === true);
		if (kinds.length === 0) return;
		for (const kind of kinds) {
			client.onNotification(LIST_NOTIFICATIONS[kind], () => {
				if (this.clientValue !== client) return;
				// Traced where the reload happens (once per burst), not here: a server can send thousands.
				this.deps.onListChanged?.(this.name, kind);
			});
		}
		if (client.era !== "modern") return;
		const filters = {
			...(kinds.includes("tools") ? { toolsListChanged: true } : {}),
			...(kinds.includes("prompts") ? { promptsListChanged: true } : {}),
			...(kinds.includes("resources") ? { resourcesListChanged: true } : {}),
		};
		const listen = (attempt: number) => {
			if (this.clientValue !== client || client.connectionState !== "connected") return;
			const subscription = client.listen(filters);
			this.subscription = subscription;
			let acknowledged = false;
			subscription.acknowledged.then(() => (acknowledged = true), () => undefined);
			subscription.done
				.then(
					() => undefined,
					(error: unknown) => error,
				)
				.then((error) => {
					if (this.subscription !== subscription) return;
					this.subscription = undefined;
					// A server without subscriptions: polling covers it, so stop asking.
					if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return;
					const next = acknowledged ? 0 : attempt + 1;
					const wait = LISTEN_RETRY_MS[Math.min(next, LISTEN_RETRY_MS.length - 1)] ?? 60_000;
					this.listenTimer = setTimeout(() => listen(next), wait);
					this.listenTimer.unref?.();
				});
		};
		listen(0);
	}

	/**
	 * A question no call claimed: a 2025 server's `elicitation/create`, which says nothing about the
	 * call it belongs to. With exactly one call in flight it is that call's; otherwise the broker asks.
	 */
	private answerQuestion(request: ElicitRequestParams, signal: AbortSignal): Promise<ElicitResult> {
		const [only, ...others] = this.elicitors;
		if (only && others.length === 0) return only(request, { signal, era: "legacy" });
		if (this.deps.elicit) return this.deps.elicit(this.name, request, signal);
		return Promise.resolve({ action: "decline" });
	}

	private stopListening(): void {
		clearTimeout(this.listenTimer);
		const subscription = this.subscription;
		this.subscription = undefined;
		subscription?.close();
	}

	/** `closed` says the connection was closed since this connect began: then nothing more is started. */
	private async connectWith(negotiation: NegotiationMode, closed: () => boolean): Promise<McpClient> {
		const attempt = async (mode: NegotiationMode) => {
			const client = new McpClient({
				...CLIENT_INFO,
				negotiation: mode,
				// A slow call may come back as a task; callTool follows it to the result.
				tasks: true,
				// Servers may ask the user something mid-call: the calling agent's window, else the broker.
				...(this.deps.elicit ? { onElicitation: (request: ElicitRequestParams, context: { signal: AbortSignal }) => this.answerQuestion(request, context.signal), elicitationModes: ["form", "url"] as const } : {}),
				...(this.deps.requestTimeoutMs ? { requestTimeoutMs: this.deps.requestTimeoutMs } : {}),
				// Tools left out of a list for being malformed: the user sees why in the traces.
				onWarning: (message: string) => emitEvent("plugboard.upstream.warning", { [PB.server]: this.name, message: message.slice(0, MAX_MESSAGE) }, "warn"),
			});
			const transport = await this.createTransport();
			if (closed()) throw new Error("closed while connecting");
			this.transport = transport;
			await client.connect(transport);
			return client;
		};
		try {
			return await attempt(negotiation);
		} catch (error) {
			// A stdio server that exits on any request before `initialize`: start it again, legacy.
			if (error instanceof McpProbeClosedError && !closed()) return attempt("legacy");
			throw error;
		}
	}

	private async createTransport(): Promise<McpTransport> {
		if (this.config.kind === "http") return this.httpTransport(this.config);
		return this.stdioTransport(this.config);
	}

	private async httpTransport(config: HttpServerConfig): Promise<McpTransport> {
		const headers = await this.deps.resolver.resolveRecord(config.headers);
		// The URL may hold ${secret:…} in its path or query; the config keeps the reference.
		const url = await this.deps.resolver.resolve(config.url);
		const store = vaultOAuthStore(this.name);
		const signedIn = (await store.load())?.tokens !== undefined;
		// Without tokens there is nothing to refresh. Attaching the OAuth provider anyway would make a
		// 401 start a sign-in flow, including client registration, from a background connection.
		// The server's 401 marks the connection needs-auth instead; `plug auth` signs in.
		if (!signedIn) return new StreamableHttpTransport({ url, headers });
		const provider = new McpOAuthProvider({
			serverUrl: url,
			redirectUrl: this.deps.oauthRedirectUrl,
			clientMetadata: oauthClientMetadata(),
			...(config.clientId ? { clientId: await this.deps.resolver.resolve(config.clientId) } : {}),
			...(config.clientSecret ? { clientSecret: await this.deps.resolver.resolve(config.clientSecret) } : {}),
			store,
			// Connections never start a sign-in; `plug auth` does, with the user present.
			onRedirect: () => {
				throw new McpOAuthAuthorizationRequiredError();
			},
		});
		return new StreamableHttpTransport({ url, headers, authProvider: adaptOAuthProvider(provider) });
	}

	private async stdioTransport(config: StdioServerConfig): Promise<McpTransport> {
		const env = { ...(await this.deps.stdioEnv()), ...(await this.deps.resolver.resolveRecord(config.env)) };
		return new StdioTransport({
			command: config.command,
			args: config.args,
			env,
			inheritEnv: false,
			...(config.cwd ? { cwd: config.cwd } : {}),
		});
	}
}

export function oauthClientMetadata() {
	return {
		client_name: "Plugboard",
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
	};
}
