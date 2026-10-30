import {
	type CallToolResult,
	type Implementation,
	McpAuthRequiredError,
	McpClient,
	McpProbeClosedError,
	type McpTransport,
	type NegotiationMode,
	type ProtocolEra,
	StdioTransport,
	StreamableHttpTransport,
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
}

export interface ConnectionDeps {
	eraCache: EraCache;
	resolver: SecretResolver;
	/** Base environment for stdio servers: the login-shell snapshot (PATH etc.). */
	stdioEnv: () => Promise<Record<string, string>>;
	/** OAuth redirect URI registered for this daemon: http://127.0.0.1:<port>/oauth/callback. */
	oauthRedirectUrl: string;
	onHealth?: (server: string, health: Health) => void;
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

export const CLIENT_INFO = { name: "Plugboard", version: pkg.version };
const MAX_MESSAGE = 300;

function describe(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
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

	constructor(
		readonly name: string,
		readonly config: ServerConfig,
		private readonly deps: ConnectionDeps,
	) {
		this.healthValue = { state: config.enabled ? "sleeping" : "disabled", since: Date.now() };
	}

	get health(): Health {
		return this.healthValue;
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
		if (this.clientValue?.connectionState === "connected") return this.clientValue;
		const backoff = this.deps.failureBackoffMs ?? 60_000;
		const { state, since } = this.healthValue;
		if (!options.ignoreBackoff && (state === "error" || state === "needs-auth") && Date.now() - since < backoff) {
			throw new UpstreamUnavailableError(this.name, this.healthValue);
		}
		this.connecting ??= this.connect().finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	async listTools(options: { ignoreBackoff?: boolean } = {}): Promise<{ tools: Tool[]; ttlMs?: number }> {
		return inSpan("tools/list", { kind: SpanKind.CLIENT, attributes: { [ATTR_MCP_METHOD_NAME]: "tools/list", [PB.server]: this.name } }, async (span) => {
			const client = await this.client(options);
			span.setAttribute(PB.connectionId, this.connectionIdValue ?? "");
			const tools = await client.listTools({ meta: injectContext() });
			this.touch();
			const ttlMs = client.cacheHints("tools/list")?.ttlMs;
			span.setAttribute(PB.toolCount, tools.length);
			return { tools, ...(ttlMs === undefined ? {} : { ttlMs }) };
		});
	}

	/** Never retried: a call that failed midway may already have had side effects. */
	async callTool(name: string, args: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CallToolResult> {
		const client = await this.client();
		this.touch();
		activeSpan()?.setAttributes({ [PB.connectionId]: this.connectionIdValue ?? "", [PB.era]: client.era ?? "", [ATTR_MCP_PROTOCOL_VERSION]: client.protocolVersion ?? "" });
		try {
			// The caller span (the runner's tools/call) continues on the upstream server: _meta.traceparent.
			return await client.callTool(name, args, { ...options, meta: injectContext() });
		} finally {
			this.touch();
		}
	}

	async close(reason = "closed"): Promise<void> {
		clearTimeout(this.idleTimer);
		const client = this.clientValue;
		if (client) emitEvent("plugboard.upstream.closed", { [PB.server]: this.name, [PB.connectionId]: this.connectionIdValue ?? "", reason });
		this.clientValue = undefined;
		this.transport = undefined;
		await client?.close().catch(() => undefined);
		if (this.config.enabled && this.healthValue.state === "ok") this.setHealth({ state: "sleeping" });
	}

	/** Close and clear any failure, so the next use connects fresh (after a sign-in, say). */
	async reset(): Promise<void> {
		await this.close();
		if (this.config.enabled) this.setHealth({ state: "sleeping" });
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
		this.setHealth({ state: "connecting" });
		try {
			const client = await this.connectWith(cached).catch(async (error) => {
				if (isAuthError(error) || cached === "auto") throw error;
				// The cached era no longer works: forget it and probe again.
				this.deps.eraCache.forget(this.name);
				span.addEvent("era cache stale; probing again", { [PB.negotiation]: "auto" });
				return this.connectWith("auto");
			});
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
				if (this.healthValue.state === "ok") this.setHealth({ state: "sleeping" });
			});
			const era = client.era ?? "legacy";
			this.deps.eraCache.remember(this.name, this.config, era, client.protocolVersion ?? "");
			this.setHealth({ state: "ok", era, ...(client.protocolVersion ? { protocolVersion: client.protocolVersion } : {}) });
			this.touch();
			return client;
		} catch (error) {
			if (isAuthError(error)) {
				this.setHealth({ state: "needs-auth", message: `the user can run: plug auth ${this.name}` });
			} else {
				const stderr = this.stderr.trim().split("\n").slice(-3).join(" | ");
				this.setHealth({ state: "error", message: describe(error), ...(stderr ? { detail: `stderr: ${stderr.slice(0, 300)}` } : {}) });
			}
			throw new UpstreamUnavailableError(this.name, this.healthValue);
		}
	}

	private async connectWith(negotiation: NegotiationMode): Promise<McpClient> {
		const attempt = async (mode: NegotiationMode) => {
			const client = new McpClient({
				...CLIENT_INFO,
				negotiation: mode,
				...(this.deps.requestTimeoutMs ? { requestTimeoutMs: this.deps.requestTimeoutMs } : {}),
			});
			const transport = await this.createTransport();
			this.transport = transport;
			await client.connect(transport);
			return client;
		};
		try {
			return await attempt(negotiation);
		} catch (error) {
			// A stdio server that exits on any request before `initialize`: start it again, legacy.
			if (error instanceof McpProbeClosedError) return attempt("legacy");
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
