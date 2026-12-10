import { classifyProbe, type NegotiationMode } from "./negotiation.ts";
import type { CallToolResult } from "./protocol/content.ts";
import { type ElicitationHandler, isElicitRequestParams } from "./protocol/elicitation.ts";
import { type HeaderParam, headerParams, paramHeaders, standardHeaders } from "./protocol/headers.ts";
import {
	isJsonRpcId,
	isJsonRpcNotification,
	isJsonRpcRequest,
	isJsonRpcResponse,
	isObject,
	JSON_RPC_ERROR_CODES,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcRequest,
	type JsonRpcResponse,
	McpAbortError,
	McpConnectionClosedError,
	McpError,
	McpTimeoutError,
	toError,
} from "./protocol/jsonrpc.ts";
import {
	type CacheHints,
	type DetailedTask,
	type DiscoverResult,
	type InputRequest,
	isCreateTaskResult,
	isInputRequired,
	META_KEYS,
	MODERN_ERROR_CODES,
	MODERN_PROTOCOL_VERSION,
	type ProtocolEra,
	requestEnvelope,
	type SubscriptionFilters,
	serverInfoFromMeta,
	TASKS_EXTENSION,
	type Task,
	validateTask,
	withEnvelope,
} from "./protocol/modern.ts";
import {
	type ClientCapabilities,
	type GetPromptResult,
	type Implementation,
	type InitializeResult,
	LATEST_PROTOCOL_VERSION,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	type ProgressNotification,
	type Prompt,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	type Root,
	type ServerCapabilities,
	SUPPORTED_PROTOCOL_VERSIONS,
	type SupportedProtocolVersion,
	type Tool,
	type ToolAnnotations,
} from "./protocol/types.ts";
import { isSkillEntry, type ListSkillsResult, type SkillEntry } from "./protocol/skills.ts";
import {
	cursorOf,
	type EventOccurrence,
	type EventSubscriptionParams,
	type EventType,
	isEventOccurrence,
	isEventType,
	type PollEventsParams,
	type PollEventsResult,
	validatePollResult,
} from "./protocol/events.ts";
import { McpMessageTooLargeError, type McpTransport } from "./transports/transport.ts";
import { McpHttpError } from "./transports/streamable-http.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
// Generous: a stdio server started through `npx` may still be downloading. A silent legacy server costs
// this once, since callers cache the era.
const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INPUT_ROUNDS = 16;
const MAX_LIST_PAGES = 1_000;

/** Requests a lost response stream may re-issue without repeating side effects. */
const REPEATABLE_METHODS: ReadonlySet<string> = new Set([
	"server/discover",
	"tools/list",
	"prompts/list",
	"prompts/get",
	"resources/list",
	"resources/templates/list",
	"resources/read",
	"completion/complete",
	"tasks/get",
	"skills/list",
	"skills/get",
	"events/list",
	// A poll with the same cursor asks for the same events again: safe to repeat.
	"events/poll",
	"resources/directory/read",
]);

/** The longest `Retry-After` waited out before trying a request again; longer ones go to the caller. */
const MAX_RETRY_AFTER_MS = 10_000;

/** Server requests answered by a person, who takes as long as they take. */
const USER_PACED_METHODS: ReadonlySet<string> = new Set(["elicitation/create", "sampling/createMessage"]);

/** Cache entries each change notification invalidates. */
const INVALIDATES: Record<string, readonly string[]> = {
	"notifications/tools/list_changed": ["tools/list"],
	"notifications/prompts/list_changed": ["prompts/list"],
	"notifications/resources/list_changed": ["resources/list", "resources/templates/list"],
};

type ClientState = "idle" | "connecting" | "connected" | "closed";
type NotificationListener = (params: unknown) => void;
type ErrorListener = (error: Error) => void;
type CloseListener = () => void;
type RequestHandler = (params: unknown, context: { signal: AbortSignal }) => unknown | Promise<unknown>;

export interface McpClientOptions extends Implementation {
	capabilities?: ClientCapabilities;
	protocolVersion?: SupportedProtocolVersion;
	requestTimeoutMs?: number;
	roots?: readonly Root[] | (() => readonly Root[] | Promise<readonly Root[]>);
	/**
	 * Protocol era negotiation (Plugboard fork). `legacy` (default): the 2025 `initialize` handshake only.
	 * `auto`: probe with `server/discover` (2026-07-28) and fall back to `initialize`. `{ modern }`: a
	 * modern version known to work; no fallback.
	 */
	negotiation?: NegotiationMode;
	/** How long the `server/discover` probe waits. Default: 30000. */
	probeTimeoutMs?: number;
	/**
	 * Answers elicitation: 2025 `elicitation/create` requests and 2026 `input_required` results alike.
	 * Setting it declares the `elicitation` capability for `elicitationModes`.
	 */
	onElicitation?: ElicitationHandler;
	/** Default: `["form"]`. */
	elicitationModes?: readonly ("form" | "url")[];
	/** Most `input_required` rounds one request may take. Default: 16. */
	maxInputRounds?: number;
	/** Non-fatal problems, such as tools left out of `tools/list` for invalid `x-mcp-header` annotations. */
	onWarning?: (message: string) => void;
	/**
	 * Declare the Tasks extension (`io.modelcontextprotocol/tasks`) on modern requests, so a server may
	 * answer a slow `tools/call` with a task. `callTool` follows the task to its result either way.
	 */
	tasks?: boolean;
	/**
	 * Extensions this client supports, by identifier, with their settings: declared in the client's
	 * capabilities (SEP-2133). Plugboard fork addition.
	 */
	extensions?: Record<string, Record<string, unknown>>;
}

export interface McpRequestOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	onProgress?: (progress: ProgressNotification) => void;
	/**
	 * Extra `_meta` entries for this request, such as OpenTelemetry `traceparent` / `tracestate` /
	 * `baggage` (reserved unprefixed by 2026-07-28). Plugboard fork addition.
	 */
	meta?: Record<string, unknown>;
	/**
	 * Answers elicitation for this request only (2026 `input_required` rounds and task questions),
	 * instead of the client's `onElicitation`. Plugboard fork addition.
	 */
	onElicitation?: ElicitationHandler;
	/** Each state of a task that `callTool` follows (Tasks extension): created, then each poll. */
	onTask?: (task: Task) => void;
}

/** Bounds on a task's `pollIntervalMs`: a server asking for less is polled less often, and never slower than this. */
const MIN_POLL_MS = 250;
const MAX_POLL_MS = 30_000;
const DEFAULT_POLL_MS = 1_000;

/**
 * What `connect()` learned about the server. Legacy: the full `initialize` result, as upstream returns
 * it. Modern: the `server/discover` result, where `serverInfo` is optional. Narrow on `era`.
 */
export type McpConnectResult =
	| (InitializeResult & { era: "legacy" })
	| {
			era: "modern";
			protocolVersion: string;
			capabilities: ServerCapabilities;
			serverInfo?: Implementation;
			instructions?: string;
	  };

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	timeoutMs: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	signal: AbortSignal | undefined;
	onAbort: () => void;
	/** Aborted when the request settles, so the transport does not dispatch (or retry) it afterwards. */
	sendController: AbortController;
	cancellable: boolean;
	/** The `server/discover` probe: a late reply after a timeout is expected and ignored. */
	probe: boolean;
	onProgress: ((progress: ProgressNotification) => void) | undefined;
	progressToken: JsonRpcId | undefined;
}

interface InternalRequestOptions {
	headers?: Record<string, string>;
	probe?: boolean;
	/** Called with the JSON-RPC id before the request is sent. */
	onId?: (id: JsonRpcId) => void;
}

/** What `notifications/events/active` says: where the stream starts, and how often it beats. */
export interface EventStreamActive {
	cursor: string | null;
	truncated: boolean;
	heartbeatMs?: number;
}

/** What an `events/stream` delivers, as it arrives. */
export interface EventStreamHandlers {
	/** First, and again whenever the server restarts from a later position (`truncated`). */
	onActive?: (active: EventStreamActive) => void;
	onEvent: (event: EventOccurrence) => void;
	/** The position the server has checked up to, with nothing to deliver. */
	onHeartbeat?: (cursor: string | null) => void;
	/** One event failed upstream; the stream goes on. */
	onError?: (error: { code: number; message: string; data?: unknown }) => void;
}

/** An open `events/stream` (Events extension). */
export interface McpEventStream {
	/** Settles with the first `notifications/events/active`, or rejects when the stream fails first. */
	active: Promise<EventStreamActive>;
	/**
	 * Resolves when the server ends the stream. Rejects when it terminates the subscription
	 * (`data.terminated`), goes quiet for three heartbeats (`data.stale`), or the connection fails.
	 */
	done: Promise<void>;
	close(): void;
}

/** A `subscriptions/listen` stream (modern) or the server's own change notifications (legacy). */
export interface McpSubscription {
	/** The filters the server honours: its acknowledgement (modern), or what its capabilities promise (legacy). */
	acknowledged: Promise<SubscriptionFilters>;
	/** Settles when the server ends the stream (resolves) or it breaks or is cancelled (rejects). Legacy: never settles. */
	done: Promise<void>;
	close(): void;
}

function validateInitializeResult(value: unknown): InitializeResult {
	if (
		!isObject(value) ||
		typeof value.protocolVersion !== "string" ||
		!isObject(value.capabilities) ||
		!isObject(value.serverInfo) ||
		typeof value.serverInfo.name !== "string" ||
		typeof value.serverInfo.version !== "string" ||
		(value.instructions !== undefined && typeof value.instructions !== "string")
	) {
		throw new McpError(JSON_RPC_ERROR_CODES.invalidRequest, "Invalid MCP initialize result");
	}
	return value as unknown as InitializeResult;
}

function invalid(message: string): McpError {
	return new McpError(JSON_RPC_ERROR_CODES.invalidRequest, message);
}

/** One page of a paginated list: the items under `key`, each checked by `isItem`. */
function validateListPage(
	method: string,
	key: string,
	value: unknown,
	isItem: (item: Record<string, unknown>) => boolean,
	/** When given, invalid entries are passed here and left out instead of failing the page. Plugboard fork. */
	skip?: (item: unknown) => void,
): { items: Record<string, unknown>[]; nextCursor?: string } {
	const listed = isObject(value) ? value[key] : undefined;
	if (!isObject(value) || !Array.isArray(listed)) throw invalid(`Invalid MCP ${method} result`);
	const items: Record<string, unknown>[] = [];
	for (const item of listed) {
		if (isObject(item) && isItem(item)) items.push(item);
		else if (skip) skip(item);
		else throw invalid(`Invalid entry in MCP ${method} result`);
	}
	// Some servers end pagination with `null` or `""` instead of omitting the cursor.
	const nextCursor = value.nextCursor === null || value.nextCursor === "" ? undefined : value.nextCursor;
	if (nextCursor !== undefined && typeof nextCursor !== "string") throw invalid(`Invalid MCP ${method} cursor`);
	return { items, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

const isTool = (tool: Record<string, unknown>) => typeof tool.name === "string" && isObject(tool.inputSchema);
const isPrompt = (prompt: Record<string, unknown>) =>
	typeof prompt.name === "string" && (prompt.arguments === undefined || Array.isArray(prompt.arguments));
// `name` is required by the spec, but some servers omit it; the URI stands in.
const isResource = (resource: Record<string, unknown>) =>
	typeof resource.uri === "string" && (resource.name === undefined || typeof resource.name === "string");
const isResourceTemplate = (template: Record<string, unknown>) =>
	typeof template.uriTemplate === "string" && (template.name === undefined || typeof template.name === "string");

function toResource(item: Record<string, unknown>): Resource {
	return { ...item, name: item.name ?? item.uri } as Resource;
}

function toResourceTemplate(item: Record<string, unknown>): ResourceTemplate {
	return { ...item, name: item.name ?? item.uriTemplate } as ResourceTemplate;
}

/** A subscription's params as sent: the cursor always (null starts from now), the rest when set. */
function eventParams(params: PollEventsParams): Record<string, unknown> {
	return {
		name: params.name,
		arguments: params.arguments ?? {},
		cursor: params.cursor ?? null,
		...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
		...(params.maxEvents === undefined ? {} : { maxEvents: params.maxEvents }),
	};
}

function pageCursor(page: { nextCursor?: string }): { nextCursor?: string } {
	return page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor };
}

function validateReadResourceResult(value: unknown): ReadResourceResult {
	if (!isObject(value) || !Array.isArray(value.contents)) throw invalid("Invalid MCP resources/read result");
	for (const contents of value.contents) {
		if (
			!isObject(contents) ||
			typeof contents.uri !== "string" ||
			(typeof contents.text !== "string" && typeof contents.blob !== "string")
		) {
			throw invalid("Invalid contents in MCP resources/read result");
		}
	}
	return value as unknown as ReadResourceResult;
}

/**
 * `content` is required by the spec, but servers that only return `structuredContent` omit it (the SDK defaults it too).
 * `structuredContent` may be any JSON value, as MCP 2026-07-28 allows.
 */
function validateGetPromptResult(value: unknown): GetPromptResult {
	if (!isObject(value) || !Array.isArray(value.messages)) throw invalid("Invalid MCP prompts/get result");
	for (const message of value.messages) {
		if (!isObject(message) || (message.role !== "user" && message.role !== "assistant") || !isObject(message.content)) {
			throw invalid("Invalid message in MCP prompts/get result");
		}
	}
	return value as unknown as GetPromptResult;
}

function validateCallToolResult(value: unknown): CallToolResult {
	if (!isObject(value) || (value.content !== undefined && !Array.isArray(value.content))) {
		throw new McpError(JSON_RPC_ERROR_CODES.invalidRequest, "Invalid MCP tools/call result");
	}
	if (value.content === undefined) return { ...value, content: [] } as unknown as CallToolResult;
	// Callers read `block.type` and `block.text`: entries that are not blocks are dropped, and a text
	// block's non-string text becomes a string. Plugboard fork.
	const content = (value.content as unknown[]).flatMap((block) => {
		if (!isObject(block) || typeof block.type !== "string") return [];
		if (block.type === "text" && typeof block.text !== "string") return [{ ...block, text: block.text === undefined ? "" : JSON.stringify(block.text) }];
		return [block];
	});
	return { ...value, content } as unknown as CallToolResult;
}

/**
 * A connection the server (or something between) closed under the request: a reused keep-alive
 * connection that had gone stale, typically. Bun says "socket connection was closed unexpectedly";
 * Node's fetch says "fetch failed" with ECONNRESET or UND_ERR_SOCKET as the cause.
 */
export function isConnectionReset(error: unknown): boolean {
	for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
		const code = (e as { code?: unknown }).code;
		if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET" || code === "ConnectionClosed") return true;
		const message = e instanceof Error ? e.message : "";
		if (/socket connection was closed unexpectedly|other side closed|socket hang up|ECONNRESET/i.test(message)) return true;
	}
	return false;
}

function waitMs(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new McpAbortError());
		const onAbort = () => {
			clearTimeout(timer);
			reject(new McpAbortError());
		};
		const timer = setTimeout(() => {
			// A long task polls thousands of times on one signal: each wait must take its listener away.
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export class McpClient {
	readonly options: Readonly<McpClientOptions>;
	private state: ClientState = "idle";
	private transport: McpTransport | undefined;
	private nextRequestId = 1;
	private serverInfoValue: Implementation | undefined;
	private serverCapabilitiesValue: ServerCapabilities | undefined;
	private instructionsValue: string | undefined;
	private protocolVersionValue: string | undefined;
	private eraValue: ProtocolEra | undefined;
	private discoverValue: DiscoverResult | undefined;
	/** Modern era: the `_meta` envelope every request carries. */
	private envelope: Record<string, unknown> | undefined;
	/** Modern era over HTTP: `x-mcp-header` annotations of each listed tool. */
	private toolHeaders = new Map<string, HeaderParam[]>();
	/** Events extension: `x-mcp-header` arguments per event type, from the last `events/list`. */
	private eventHeaders = new Map<string, HeaderParam[]>();
	/** Annotations of each listed tool, to decide whether a lost call may be re-issued. */
	private toolAnnotations = new Map<string, ToolAnnotations>();
	/** Ids of timed-out probes, whose late replies are dropped quietly. */
	private abandonedProbes = new Set<JsonRpcId>();
	/** Latest cache hints per method (first page of lists), modern era. */
	private cacheHintsValue = new Map<string, CacheHints>();
	private pending = new Map<JsonRpcId, PendingRequest>();
	private progressRequests = new Map<JsonRpcId, JsonRpcId>();
	private incoming = new Map<JsonRpcId, AbortController>();
	private requestHandlers = new Map<string, RequestHandler>();
	private notificationListeners = new Map<string, Set<NotificationListener>>();
	private errorListeners = new Set<ErrorListener>();
	private closeListeners = new Set<CloseListener>();
	private disposers: (() => void)[] = [];
	/** Questions for the user open now (2025-era server requests): request timeouts wait for them. */
	private paused = 0;

	constructor(options: McpClientOptions) {
		this.options = Object.freeze({ ...options });
		this.requestHandlers.set("ping", () => ({}));
		const roots = options.roots;
		if (roots) {
			this.requestHandlers.set("roots/list", async () => ({
				roots: [...(typeof roots === "function" ? await roots() : roots)],
			}));
		}
		const onElicitation = options.onElicitation;
		if (onElicitation) {
			// 2025 era: the server asks with a request. 2026 era: see `answerInput`.
			this.requestHandlers.set("elicitation/create", async (params, { signal }) => {
				if (!isElicitRequestParams(params)) throw new McpError(JSON_RPC_ERROR_CODES.invalidParams, "Invalid elicitation request");
				return onElicitation(params, { signal, era: "legacy" });
			});
		}
	}

	get connectionState(): ClientState {
		return this.state;
	}

	get serverInfo(): Implementation | undefined {
		return this.serverInfoValue;
	}

	/**
	 * The settings the server declared for an extension (`{}` when it declared none), or undefined
	 * when it doesn't support it. Plugboard fork addition.
	 */
	serverExtension(id: string): Record<string, unknown> | undefined {
		const settings = this.serverCapabilitiesValue?.extensions?.[id];
		return isObject(settings) ? settings : undefined;
	}

	get serverCapabilities(): ServerCapabilities | undefined {
		return this.serverCapabilitiesValue;
	}

	get instructions(): string | undefined {
		return this.instructionsValue;
	}

	get protocolVersion(): string | undefined {
		return this.protocolVersionValue;
	}

	/** `modern` (2026-07-28 and later) or `legacy` (2025-11-25 and earlier), once connected. */
	get era(): ProtocolEra | undefined {
		return this.eraValue;
	}

	/** The `server/discover` result, in the modern era. */
	get discoverResult(): DiscoverResult | undefined {
		return this.discoverValue;
	}

	/**
	 * `ttlMs` and `cacheScope` of the latest result of `method` (the first page, for lists). A result is
	 * fresh while `Date.now() < receivedAt + ttlMs`; no hint means stale at once. `private` results must
	 * not be shared across authorization contexts.
	 */
	cacheHints(method: string): CacheHints | undefined {
		return this.cacheHintsValue.get(method);
	}

	/**
	 * Change notifications (`notifications/tools/list_changed` and the like) for `onNotification`
	 * listeners. Modern: opens a `subscriptions/listen` stream. Legacy: servers push these on their own
	 * when their capabilities say `listChanged`, so nothing is sent.
	 */
	listen(filters: SubscriptionFilters, options: { signal?: AbortSignal } = {}): McpSubscription {
		if (this.eraValue !== "modern") {
			const capabilities = this.serverCapabilitiesValue ?? {};
			const promised: SubscriptionFilters = {
				...(filters.toolsListChanged && capabilities.tools?.listChanged ? { toolsListChanged: true } : {}),
				...(filters.promptsListChanged && capabilities.prompts?.listChanged ? { promptsListChanged: true } : {}),
				...(filters.resourcesListChanged && capabilities.resources?.listChanged ? { resourcesListChanged: true } : {}),
			};
			return { acknowledged: Promise.resolve(promised), done: new Promise(() => {}), close: () => {} };
		}
		const controller = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		let subscriptionId: JsonRpcId | undefined;
		let acknowledge!: (filters: SubscriptionFilters) => void;
		let fail!: (error: unknown) => void;
		const acknowledged = new Promise<SubscriptionFilters>((resolve, reject) => {
			acknowledge = resolve;
			fail = reject;
		});
		let stopped = false;
		const dispose = this.onNotification("notifications/subscriptions/acknowledged", (params) => {
			const meta = isObject(params) ? params._meta : undefined;
			if (!isObject(meta) || meta[META_KEYS.subscriptionId] !== subscriptionId) return;
			stopListening();
			acknowledge((isObject(params) && isObject(params.notifications) ? params.notifications : {}) as SubscriptionFilters);
		});
		const stopListening = () => {
			if (stopped) return;
			stopped = true;
			dispose();
		};
		const done = this.requestInternal(
			"subscriptions/listen",
			{ notifications: filters },
			{ signal, timeoutMs: 0 },
			false,
			{ onId: (id) => (subscriptionId = id) },
		).then(
			() => {
				stopListening();
				fail(new Error("MCP subscription ended before it was acknowledged"));
			},
			(error) => {
				stopListening();
				fail(error);
				throw error;
			},
		);
		acknowledged.catch(() => {});
		done.catch(() => {});
		return { acknowledged, done, close: () => controller.abort() };
	}

	async connect(transport: McpTransport): Promise<McpConnectResult> {
		if (this.state !== "idle") throw new Error(`Cannot connect MCP client in ${this.state} state`);
		this.state = "connecting";
		this.transport = transport;
		this.disposers = [
			transport.onMessage((message) => this.handleMessage(message)),
			// Transport errors are reported only. Pending requests fail when the transport closes.
			transport.onError((error) => {
				// A reply too large to read: fail the request it answers (or the only one waiting) now.
				if (error instanceof McpMessageTooLargeError) {
					const waiting = [...this.pending.keys()].filter((id) => !this.pending.get(id)?.probe);
					const id = error.id !== undefined && this.pending.has(error.id) ? error.id : waiting.length === 1 ? waiting[0] : undefined;
					if (id !== undefined) this.cancelPending(id, error, true, "reply too large");
				}
				this.emitError(error);
			}),
			transport.onClose(() => this.handleTransportClose()),
		];

		try {
			await transport.start();
			const capabilities = this.clientCapabilities();
			const mode = this.options.negotiation ?? "legacy";
			if (mode !== "legacy") {
				const modern = await this.negotiate(transport, mode, capabilities);
				if (modern) return modern;
			}
			const result = validateInitializeResult(
				await this.requestInternal(
					"initialize",
					{
						protocolVersion: this.options.protocolVersion ?? LATEST_PROTOCOL_VERSION,
						capabilities,
						clientInfo: this.clientInfo(),
					},
					{},
					true,
				),
			);
			if (!(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(result.protocolVersion)) {
				throw new Error(`MCP server selected unsupported protocol version ${result.protocolVersion}`);
			}
			this.eraValue = "legacy";
			this.protocolVersionValue = result.protocolVersion;
			this.serverInfoValue = result.serverInfo;
			this.serverCapabilitiesValue = result.capabilities;
			this.instructionsValue = result.instructions;
			transport.setProtocolVersion?.(result.protocolVersion);
			transport.setEra?.("legacy", result.protocolVersion);
			await this.notifyInternal("notifications/initialized", undefined, true);
			this.state = "connected";
			// `era` last, so a server's own `era` key cannot override it.
			return { ...result, era: "legacy" };
		} catch (error) {
			await this.close().catch(() => {});
			throw error;
		}
	}

	/**
	 * Probe with `server/discover`. Resolves with the connection when the server is modern, or undefined
	 * to fall back to `initialize` on the same transport. Throws on auth, outage, or a stdio server that
	 * exited during the probe (`McpProbeClosedError`).
	 */
	private async negotiate(
		transport: McpTransport,
		mode: Exclude<NegotiationMode, "legacy">,
		capabilities: ClientCapabilities,
	): Promise<McpConnectResult | undefined> {
		let version = typeof mode === "object" ? mode.modern : MODERN_PROTOCOL_VERSION;
		let retried = false;
		for (;;) {
			const envelope = requestEnvelope(version, this.clientInfo(), capabilities);
			let outcome: { result: unknown } | { error: unknown };
			try {
				const result = await this.requestInternal(
					"server/discover",
					{ _meta: envelope },
					{ timeoutMs: this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS },
					true,
					{ headers: standardHeaders(version, "server/discover", undefined), probe: true },
				);
				outcome = { result };
			} catch (error) {
				outcome = { error };
			}
			const verdict = classifyProbe(outcome, {
				transportKind: transport.kind ?? "other",
				requestedVersion: version,
				retried,
				fallback: mode === "auto",
			});
			switch (verdict.kind) {
				case "retry":
					version = verdict.version;
					retried = true;
					continue;
				case "legacy":
					return undefined;
				case "error":
					throw verdict.error;
				case "modern": {
					const { discover } = verdict;
					this.eraValue = "modern";
					this.protocolVersionValue = verdict.version;
					this.discoverValue = discover;
					this.envelope = requestEnvelope(verdict.version, this.clientInfo(), capabilities);
					this.serverInfoValue = serverInfoFromMeta(discover._meta);
					this.serverCapabilitiesValue = discover.capabilities;
					this.instructionsValue = discover.instructions;
					transport.setEra?.("modern", verdict.version);
					this.state = "connected";
					return {
						era: "modern",
						protocolVersion: verdict.version,
						capabilities: discover.capabilities,
						...(this.serverInfoValue ? { serverInfo: this.serverInfoValue } : {}),
						...(discover.instructions === undefined ? {} : { instructions: discover.instructions }),
					};
				}
			}
		}
	}

	request<Result = unknown>(
		method: string,
		params?: Record<string, unknown>,
		options: McpRequestOptions = {},
	): Promise<Result> {
		return this.requestInternal(method, params, options, false) as Promise<Result>;
	}

	notify(method: string, params?: Record<string, unknown>): Promise<void> {
		return this.notifyInternal(method, params, false);
	}

	setRequestHandler(method: string, handler: RequestHandler): () => void {
		this.requestHandlers.set(method, handler);
		return () => {
			if (this.requestHandlers.get(method) === handler) this.requestHandlers.delete(method);
		};
	}

	onNotification(method: string, listener: NotificationListener): () => void {
		const listeners = this.notificationListeners.get(method) ?? new Set<NotificationListener>();
		this.notificationListeners.set(method, listeners);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			// Only drop the set this disposer belongs to: a later listener may have started a new one.
			if (listeners.size === 0 && this.notificationListeners.get(method) === listeners) {
				this.notificationListeners.delete(method);
			}
		};
	}

	onError(listener: ErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	/** Called once when the connection closes, whether the transport dropped or `close()` was called. */
	onClose(listener: CloseListener): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	/** Legacy era only: modern servers have no `ping` (each request stands alone). */
	async ping(options: McpRequestOptions = {}): Promise<void> {
		if (this.eraValue === "modern") {
			await this.request("server/discover", undefined, options);
			return;
		}
		await this.request("ping", undefined, options);
	}

	async listTools(options: McpRequestOptions = {}): Promise<Tool[]> {
		const tools = (await this.listAll("tools/list", "tools", isTool, options)) as unknown as Tool[];
		this.toolAnnotations = new Map(tools.flatMap((tool) => (tool.annotations ? [[tool.name, tool.annotations]] : [])));
		if (this.eraValue !== "modern" || this.transport?.kind !== "http") return tools;
		// Modern Streamable HTTP: tools with invalid `x-mcp-header` annotations MUST be left out.
		this.toolHeaders.clear();
		return tools.filter((tool) => {
			const parsed = headerParams(tool.inputSchema);
			if ("error" in parsed) {
				this.options.onWarning?.(`Ignoring MCP tool ${tool.name}: ${parsed.error}`);
				return false;
			}
			if (parsed.params.length > 0) this.toolHeaders.set(tool.name, parsed.params);
			return true;
		});
	}

	/** Every resource, following `nextCursor` through all pages. */
	async listResources(options: McpRequestOptions = {}): Promise<Resource[]> {
		return (await this.listAll("resources/list", "resources", isResource, options)).map(toResource);
	}

	/** One page of resources, starting at `cursor`. */
	async listResourcesPage(cursor?: string, options: McpRequestOptions = {}): Promise<ListResourcesResult> {
		const page = await this.listPage("resources/list", "resources", isResource, cursor, options);
		return { resources: page.items.map(toResource), ...pageCursor(page) };
	}

	/** Every resource template, following `nextCursor` through all pages. */
	async listResourceTemplates(options: McpRequestOptions = {}): Promise<ResourceTemplate[]> {
		const templates = await this.listAll(
			"resources/templates/list",
			"resourceTemplates",
			isResourceTemplate,
			options,
		);
		return templates.map(toResourceTemplate);
	}

	/** One page of resource templates, starting at `cursor`. */
	async listResourceTemplatesPage(
		cursor?: string,
		options: McpRequestOptions = {},
	): Promise<ListResourceTemplatesResult> {
		const page = await this.listPage(
			"resources/templates/list",
			"resourceTemplates",
			isResourceTemplate,
			cursor,
			options,
		);
		return { resourceTemplates: page.items.map(toResourceTemplate), ...pageCursor(page) };
	}

	async readResource(uri: string, options: McpRequestOptions = {}): Promise<ReadResourceResult> {
		return validateReadResourceResult(await this.requestWithInput("resources/read", { uri }, options));
	}

	/** Every prompt, following `nextCursor` through all pages. */
	async listPrompts(options: McpRequestOptions = {}): Promise<Prompt[]> {
		return (await this.listAll("prompts/list", "prompts", isPrompt, options)) as unknown as Prompt[];
	}

	async getPrompt(name: string, args?: Record<string, string>, options: McpRequestOptions = {}): Promise<GetPromptResult> {
		const params = { name, ...(args === undefined ? {} : { arguments: args }) };
		return validateGetPromptResult(await this.requestWithInput("prompts/get", params, options));
	}

	/** Every skill the server lists (Skills extension). Entries of the wrong shape are left out, with a warning. */
	async listSkills(options: McpRequestOptions = {}): Promise<SkillEntry[]> {
		return (await this.listAll("skills/list", "skills", isSkillEntry, options)) as unknown as SkillEntry[];
	}

	/** One page of skills, starting at `cursor`. */
	async listSkillsPage(cursor?: string, options: McpRequestOptions = {}): Promise<ListSkillsResult> {
		const page = await this.listPage("skills/list", "skills", isSkillEntry, cursor, options);
		return { skills: page.items as unknown as SkillEntry[], ...pageCursor(page) };
	}

	/** One skill's entry by its `SKILL.md` URI, listed or not (Skills extension). */
	async getSkill(uri: string, options: McpRequestOptions = {}): Promise<SkillEntry> {
		const result = await this.requestWithInput("skills/get", { uri }, options);
		if (!isObject(result) || !isSkillEntry(result.skill)) throw invalid("Invalid MCP skills/get result");
		return result.skill;
	}

	/**
	 * The direct children of a directory resource (`resources/directory/read`), every page. Only for
	 * servers that declare `directoryRead` in the Skills extension.
	 */
	async readDirectory(uri: string, options: McpRequestOptions = {}): Promise<Resource[]> {
		const items: Resource[] = [];
		const cursors = new Set<string>();
		let cursor: string | undefined;
		for (let pageNumber = 0; pageNumber < MAX_LIST_PAGES; pageNumber++) {
			const result = await this.requestWithInput("resources/directory/read", { uri, ...(cursor === undefined ? {} : { cursor }) }, options);
			const page = validateListPage("resources/directory/read", "resources", result, isResource);
			items.push(...page.items.map(toResource));
			if (page.nextCursor === undefined) return items;
			if (cursors.has(page.nextCursor)) throw new Error(`MCP resources/directory/read returned duplicate cursor: ${page.nextCursor}`);
			cursors.add(page.nextCursor);
			cursor = page.nextCursor;
		}
		throw new Error(`MCP resources/directory/read exceeded ${MAX_LIST_PAGES} pages`);
	}

	/** Every event type the server offers (Events extension). Malformed ones are left out, with a warning. */
	async listEvents(options: McpRequestOptions = {}): Promise<EventType[]> {
		const types = (await this.listAll("events/list", "events", isEventType, options)) as unknown as EventType[];
		if (this.eraValue !== "modern" || this.transport?.kind !== "http") return types;
		// Streamable HTTP: as with tools, an event type with invalid `x-mcp-header` annotations is left out.
		this.eventHeaders.clear();
		return types.filter((type) => {
			const parsed = headerParams(type.inputSchema ?? {});
			if ("error" in parsed) {
				this.options.onWarning?.(`Ignoring MCP event ${type.name}: ${parsed.error}`);
				return false;
			}
			if (parsed.params.length > 0) this.eventHeaders.set(type.name, parsed.params);
			return true;
		});
	}

	/** One poll of one subscription (Events extension). A null cursor starts from now. */
	async pollEvents(params: PollEventsParams, options: McpRequestOptions = {}): Promise<PollEventsResult> {
		const result = validatePollResult(await this.requestWithInput("events/poll", eventParams(params), options));
		if (!result) throw invalid("Invalid MCP events/poll result");
		return result;
	}

	/**
	 * Follow one subscription over a long-lived `events/stream` (Events extension). No request timeout:
	 * the heartbeat is the sign of life, and a stream silent for three of them ends as stale.
	 */
	streamEvents(params: EventSubscriptionParams & { heartbeatMs?: number }, handlers: EventStreamHandlers, options: { signal?: AbortSignal } = {}): McpEventStream {
		if (this.eraValue !== "modern") {
			const error = new Error("events/stream needs protocol 2026-07-28 or later");
			const failed = Promise.reject(error);
			failed.catch(() => {});
			return { active: failed, done: failed, close: () => {} };
		}
		const controller = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		let subscriptionId: JsonRpcId | undefined;
		let settled = false;
		let resolveActive!: (active: EventStreamActive) => void;
		let rejectActive!: (error: unknown) => void;
		const active = new Promise<EventStreamActive>((resolve, reject) => {
			resolveActive = resolve;
			rejectActive = reject;
		});
		let resolveDone!: () => void;
		let rejectDone!: (error: unknown) => void;
		const done = new Promise<void>((resolve, reject) => {
			resolveDone = resolve;
			rejectDone = reject;
		});
		active.catch(() => {});
		done.catch(() => {});
		let watchdog: ReturnType<typeof setTimeout> | undefined;
		let heartbeatMs: number | undefined;
		const disposers: (() => void)[] = [];
		const finish = (error?: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			for (const dispose of disposers) dispose();
			if (error === undefined) {
				rejectActive(new Error("MCP event stream ended before it was active"));
				resolveDone();
			} else {
				rejectActive(error);
				rejectDone(error);
			}
			controller.abort();
		};
		// Silent for three heartbeats: the stream is dead, whatever the connection says.
		const alive = () => {
			if (heartbeatMs === undefined || settled) return;
			clearTimeout(watchdog);
			watchdog = setTimeout(() => finish(new McpError(JSON_RPC_ERROR_CODES.internalError, `MCP event stream sent nothing for ${3 * heartbeatMs!} ms`, { stale: true })), 3 * heartbeatMs);
			(watchdog as { unref?: () => void }).unref?.();
		};
		const on = (method: string, handle: (params: Record<string, unknown>) => void) => {
			disposers.push(
				this.onNotification(method, (params) => {
					if (settled || !isObject(params)) return;
					const meta = params._meta;
					if (!isObject(meta) || meta[META_KEYS.subscriptionId] !== subscriptionId) return;
					alive();
					handle(params);
				}),
			);
		};
		on("notifications/events/active", (params) => {
			const cursor = cursorOf(params.cursor);
			const granted = typeof params.heartbeatMs === "number" && params.heartbeatMs > 0 ? params.heartbeatMs : undefined;
			const info: EventStreamActive = { cursor: cursor ?? null, truncated: params.truncated === true, ...(granted === undefined ? {} : { heartbeatMs: granted }) };
			if (granted !== undefined) heartbeatMs = granted;
			alive();
			resolveActive(info);
			handlers.onActive?.(info);
		});
		on("notifications/events/event", (params) => {
			const { _meta: _ignored, ...event } = params;
			if (isEventOccurrence(event)) handlers.onEvent(event);
			else this.options.onWarning?.("Ignoring a malformed MCP event: it needs eventId, name, timestamp, and data");
		});
		on("notifications/events/heartbeat", (params) => handlers.onHeartbeat?.(cursorOf(params.cursor) ?? null));
		on("notifications/events/error", (params) => {
			const error = isObject(params.error) ? params.error : {};
			handlers.onError?.({ code: typeof error.code === "number" ? error.code : JSON_RPC_ERROR_CODES.internalError, message: typeof error.message === "string" ? error.message : "event error", ...(error.data === undefined ? {} : { data: error.data }) });
		});
		on("notifications/events/terminated", (params) => {
			const error = isObject(params.error) ? params.error : {};
			const data = isObject(error.data) ? error.data : {};
			finish(new McpError(typeof error.code === "number" ? error.code : JSON_RPC_ERROR_CODES.internalError, typeof error.message === "string" ? error.message : "MCP event subscription terminated", { ...data, terminated: true }));
		});
		const { heartbeatMs: suggested, ...subscription } = params;
		this.requestInternal(
			"events/stream",
			{ ...eventParams(subscription), ...(suggested === undefined ? {} : { heartbeatMs: suggested }) },
			{ signal, timeoutMs: 0 },
			false,
			{ onId: (id) => (subscriptionId = id) },
		).then(
			() => finish(),
			(error) => finish(error),
		);
		return { active, done, close: () => finish(new McpAbortError()) };
	}

	private async listPage(
		method: string,
		key: string,
		isItem: (item: Record<string, unknown>) => boolean,
		cursor: string | undefined,
		options: McpRequestOptions,
	): Promise<{ items: Record<string, unknown>[]; nextCursor?: string }> {
		const result = await this.request(method, cursor === undefined ? undefined : { cursor }, options);
		if (cursor === undefined) this.recordCacheHints(method, result);
		// One malformed tool must not hide the server's other tools.
		// One malformed skill must not hide the others either.
		const skip =
			method === "tools/list"
				? (item: unknown) => {
						const name = isObject(item) && typeof item.name === "string" ? item.name : "(no name)";
						this.options.onWarning?.(`Ignoring MCP tool ${name}: it needs a string name and an object inputSchema`);
					}
				: method === "events/list"
					? (item: unknown) => {
							const name = isObject(item) && typeof item.name === "string" ? item.name : "(no name)";
							this.options.onWarning?.(`Ignoring MCP event ${name}: it needs a name and a non-empty delivery list of poll, push, or webhook`);
						}
					: method === "skills/list"
					? (item: unknown) => {
							const uri = isObject(item) && typeof item.uri === "string" ? item.uri : "(no uri)";
							this.options.onWarning?.(`Ignoring MCP skill ${uri}: it needs a uri, a frontmatter with name and description, and resources (a file list or "dynamic")`);
						}
					: undefined;
		return validateListPage(method, key, result, isItem, skip);
	}

	private recordCacheHints(method: string, result: unknown): void {
		if (!isObject(result)) return;
		const ttlMs = typeof result.ttlMs === "number" ? result.ttlMs : undefined;
		const cacheScope = result.cacheScope === "public" || result.cacheScope === "private" ? result.cacheScope : undefined;
		if (ttlMs === undefined && cacheScope === undefined) return;
		this.cacheHintsValue.set(method, {
			...(ttlMs === undefined ? {} : { ttlMs }),
			...(cacheScope === undefined ? {} : { cacheScope }),
			receivedAt: Date.now(),
		});
	}

	/** Every item of a paginated list method. */
	private async listAll(
		method: string,
		key: string,
		isItem: (item: Record<string, unknown>) => boolean,
		options: McpRequestOptions,
	): Promise<Record<string, unknown>[]> {
		const items: Record<string, unknown>[] = [];
		const cursors = new Set<string>();
		let cursor: string | undefined;
		for (let pageNumber = 0; pageNumber < MAX_LIST_PAGES; pageNumber++) {
			const page = await this.listPage(method, key, isItem, cursor, options);
			items.push(...page.items);
			if (page.nextCursor === undefined) return items;
			if (cursors.has(page.nextCursor))
				throw new Error(`MCP ${method} returned duplicate cursor: ${page.nextCursor}`);
			cursors.add(page.nextCursor);
			cursor = page.nextCursor;
		}
		throw new Error(`MCP ${method} exceeded ${MAX_LIST_PAGES} pages`);
	}

	async callTool(
		name: string,
		args?: Record<string, unknown>,
		options: McpRequestOptions = {},
	): Promise<CallToolResult> {
		const params = { name, ...(args === undefined ? {} : { arguments: args }) };
		let result: unknown;
		try {
			result = await this.requestWithInput("tools/call", params, options);
		} catch (error) {
			// Modern HTTP: missing or stale `Mcp-Param-*` headers. Re-read the tool's schema and retry once.
			if (!(error instanceof McpError) || error.code !== MODERN_ERROR_CODES.headerMismatch) throw error;
			if (this.eraValue !== "modern" || this.transport?.kind !== "http") throw error;
			await this.listTools(options);
			result = await this.requestWithInput("tools/call", params, options);
		}
		if (isCreateTaskResult(result)) return this.followTask(validateTask(result, "tools/call"), options);
		return validateCallToolResult(result);
	}

	/**
	 * A tool call the server runs as a task: poll `tasks/get` at the server's pace until it finishes,
	 * answering its questions with `tasks/update` (each once: keys stay unique for the task's life).
	 * Aborting the call cancels the task.
	 */
	private async followTask(created: DetailedTask, options: McpRequestOptions): Promise<CallToolResult> {
		const { taskId } = created;
		const answered = new Set<string>();
		const pace = (task: Task, current: number) =>
			typeof task.pollIntervalMs === "number" && task.pollIntervalMs > 0 ? Math.min(Math.max(task.pollIntervalMs, MIN_POLL_MS), MAX_POLL_MS) : current;
		let interval = pace(created, DEFAULT_POLL_MS);
		const requestOptions = { ...(options.signal ? { signal: options.signal } : {}), ...(options.meta ? { meta: options.meta } : {}) };
		options.onTask?.(created);
		try {
			let task: DetailedTask = created;
			for (;;) {
				if (task.status !== "input_required") await waitMs(interval, options.signal);
				task = validateTask(await this.request("tasks/get", { taskId }, requestOptions), "tasks/get");
				interval = pace(task, interval);
				options.onTask?.(task);
				switch (task.status) {
					case "completed":
						return validateCallToolResult(task.result ?? {});
					case "failed": {
						const error = isObject(task.error) ? task.error : undefined;
						throw new McpError(
							typeof error?.code === "number" ? error.code : JSON_RPC_ERROR_CODES.internalError,
							typeof error?.message === "string" ? error.message : `MCP task ${taskId} failed`,
							error?.data,
						);
					}
					case "cancelled":
						throw new McpError(JSON_RPC_ERROR_CODES.internalError, `MCP task ${taskId} was cancelled${task.statusMessage ? `: ${task.statusMessage}` : ""}`);
					case "input_required": {
						const inputResponses: Record<string, unknown> = {};
						for (const [key, request] of Object.entries(task.inputRequests ?? {})) {
							if (answered.has(key)) continue;
							answered.add(key);
							inputResponses[key] = await this.answerInput(request, options.signal, options.onElicitation);
						}
						if (Object.keys(inputResponses).length > 0) {
							await this.request("tasks/update", { taskId, inputResponses }, requestOptions);
						} else {
							// Everything asked was answered; the server has not caught up yet.
							await waitMs(interval, options.signal);
						}
						// The next poll comes right away for an answered round; `task` stays input_required until then.
						break;
					}
					default:
						break;
				}
			}
		} catch (error) {
			// Stopped by the caller: tell the server, best effort (it may still finish).
			if (options.signal?.aborted && this.state === "connected") {
				void this.request("tasks/cancel", { taskId }).catch(() => undefined);
			}
			throw error;
		}
	}

	async close(): Promise<void> {
		const transport = this.transport;
		this.transport = undefined;
		this.disposeTransportListeners();
		this.markClosed(new McpConnectionClosedError());
		await transport?.close();
	}

	/**
	 * A request that may answer `input_required` (2026-07-28 MRTR): fulfil the server's input requests,
	 * then retry with a new id, the answers, and the unchanged `requestState`, until the server completes.
	 */
	private async requestWithInput(
		method: string,
		params: Record<string, unknown>,
		options: McpRequestOptions,
	): Promise<unknown> {
		const maxRounds = this.options.maxInputRounds ?? DEFAULT_MAX_INPUT_ROUNDS;
		let current = params;
		for (let round = 0; ; round++) {
			const result = await this.requestInternal(method, current, options, false);
			if (!isInputRequired(result)) return result;
			if (round >= maxRounds) {
				throw new McpError(JSON_RPC_ERROR_CODES.internalError, `MCP ${method} still needed input after ${maxRounds} rounds`);
			}
			const requests = result.inputRequests;
			const inputResponses: Record<string, unknown> = {};
			if (requests && Object.keys(requests).length > 0) {
				// One at a time: each one may put a prompt in front of the user.
				for (const [key, request] of Object.entries(requests)) {
					inputResponses[key] = await this.answerInput(request, options.signal, options.onElicitation);
				}
			} else {
				// `requestState` only (for example load shedding): retry, with a growing pause.
				await waitMs(Math.min(250 * (round + 1), 2_000), options.signal);
			}
			current = {
				...params,
				...(requests ? { inputResponses } : {}),
				...(result.requestState === undefined ? {} : { requestState: result.requestState }),
			};
		}
	}

	private async answerInput(request: InputRequest, signal: AbortSignal | undefined, own?: ElicitationHandler): Promise<unknown> {
		const context = { signal: signal ?? new AbortController().signal };
		const onElicitation = own ?? this.options.onElicitation;
		if (request.method === "elicitation/create" && onElicitation) {
			if (!isElicitRequestParams(request.params)) {
				throw new McpError(JSON_RPC_ERROR_CODES.invalidParams, "Invalid elicitation input request");
			}
			return onElicitation(request.params, { ...context, era: "modern" });
		}
		// Whatever answers the 2025 server request answers the 2026 input request too (roots, sampling,
		// or an `elicitation/create` handler set with `setRequestHandler`).
		const handler = this.requestHandlers.get(request.method);
		if (handler) return handler(request.params, context);
		throw new McpError(JSON_RPC_ERROR_CODES.methodNotFound, `Cannot fulfil MCP input request ${request.method}`);
	}

	private clientInfo(): Implementation {
		return {
			name: this.options.name,
			version: this.options.version,
			...(this.options.title === undefined ? {} : { title: this.options.title }),
		};
	}

	private clientCapabilities(): ClientCapabilities {
		const capabilities: ClientCapabilities = { ...this.options.capabilities };
		if (this.options.roots && capabilities.roots === undefined) capabilities.roots = {};
		if (this.options.onElicitation && capabilities.elicitation === undefined) {
			const modes = this.options.elicitationModes ?? ["form"];
			capabilities.elicitation = Object.fromEntries(modes.map((mode) => [mode, {}]));
		}
		if (this.options.tasks) capabilities.extensions = { ...capabilities.extensions, [TASKS_EXTENSION]: {} };
		if (this.options.extensions) capabilities.extensions = { ...capabilities.extensions, ...this.options.extensions };
		return capabilities;
	}

	/** Modern era: request metadata headers for the HTTP transport. */
	private modernHeaders(method: string, params: Record<string, unknown> | undefined): Record<string, string> | undefined {
		const version = this.protocolVersionValue;
		if (this.eraValue !== "modern" || !version) return undefined;
		const headers = standardHeaders(version, method, params);
		if (method === "tools/call" && typeof params?.name === "string") {
			const annotated = this.toolHeaders.get(params.name);
			if (annotated) Object.assign(headers, paramHeaders(annotated, params.arguments));
		}
		if (method.startsWith("events/") && method !== "events/list" && typeof params?.name === "string") {
			const annotated = this.eventHeaders.get(params.name);
			if (annotated) Object.assign(headers, paramHeaders(annotated, params.arguments));
		}
		return headers;
	}

	/**
	 * In the modern era a broken response stream loses the request, and the spec says to re-issue it with
	 * a new id; over HTTP in either era, so is a request whose connection was reset under it. Either is
	 * done once, for requests that are safe to repeat. A `tools/call` is repeated only
	 * when the tool is annotated read-only or idempotent; otherwise the error reaches the caller, because
	 * the call may already have had side effects.
	 */
	private async requestInternal(
		method: string,
		params: Record<string, unknown> | undefined,
		options: McpRequestOptions,
		allowConnecting: boolean,
		internal: InternalRequestOptions = {},
	): Promise<unknown> {
		try {
			return await this.requestOnce(method, params, options, allowConnecting, internal);
		} catch (error) {
			const broken = error instanceof McpError && isObject(error.data) && error.data.streamBroken === true;
			// HTTP: a pooled connection the server had already closed fails at once. Plugboard fork.
			const reset = this.transport?.kind === "http" && !internal.probe && isConnectionReset(error);
			// Too many requests, with a short wait asked for: wait it out once.
			const wait = error instanceof McpHttpError && (error.status === 429 || error.status === 503) ? error.retryAfterMs : undefined;
			const busy = wait !== undefined && wait <= MAX_RETRY_AFTER_MS && !internal.probe;
			if (!(broken && this.eraValue === "modern") && !reset && !busy) throw error;
			if (!this.safeToRepeat(method, params) || options.signal?.aborted) throw error;
			if (busy) await waitMs(wait, options.signal);
			return this.requestOnce(method, params, options, allowConnecting, internal);
		}
	}

	/**
	 * An allowlist: reads, lists, and tool calls annotated read-only or idempotent. Everything else
	 * (unannotated tool calls, custom and extension methods, `subscriptions/listen`, whose owner decides
	 * whether to listen again) reaches the caller as an error.
	 */
	private safeToRepeat(method: string, params: Record<string, unknown> | undefined): boolean {
		if (REPEATABLE_METHODS.has(method)) return true;
		if (method !== "tools/call") return false;
		const annotations = typeof params?.name === "string" ? this.toolAnnotations.get(params.name) : undefined;
		return annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
	}

	private async requestOnce(
		method: string,
		params: Record<string, unknown> | undefined,
		options: McpRequestOptions,
		allowConnecting: boolean,
		internal: InternalRequestOptions,
	): Promise<unknown> {
		const transport = this.requireTransport(allowConnecting);
		if (options.signal?.aborted) throw new McpAbortError();
		const id = this.nextRequestId++;
		internal.onId?.(id);
		const progressToken = options.onProgress ? id : undefined;
		const extraMeta = { ...options.meta, ...(progressToken === undefined ? {} : { progressToken }) };
		let requestParams =
			Object.keys(extraMeta).length === 0
				? params
				: { ...params, _meta: { ...(isObject(params?._meta) ? params._meta : {}), ...extraMeta } };
		// Modern era: every request carries the protocol version, client info, and capabilities.
		if (this.envelope && this.eraValue === "modern") requestParams = withEnvelope(requestParams, this.envelope);
		const headers = internal.headers ?? this.modernHeaders(method, requestParams);
		const message: JsonRpcRequest = {
			jsonrpc: "2.0",
			id,
			method,
			...(requestParams === undefined ? {} : { params: requestParams }),
		};
		// The spec forbids cancelling `initialize`; the probe is not cancelled either, since a legacy
		// server that ignored it has no session to cancel it in.
		const cancellable = method !== "initialize" && !internal.probe;
		return new Promise<unknown>((resolve, reject) => {
			const entry: PendingRequest = {
				method,
				resolve,
				reject,
				timeoutMs: options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
				timer: undefined,
				signal: options.signal,
				onAbort: () =>
					this.cancelPending(id, new McpAbortError(), cancellable, String(options.signal?.reason ?? "Aborted")),
				sendController: new AbortController(),
				cancellable,
				probe: internal.probe === true,
				onProgress: options.onProgress,
				progressToken,
			};
			this.pending.set(id, entry);
			if (progressToken !== undefined) this.progressRequests.set(progressToken, id);
			options.signal?.addEventListener("abort", entry.onAbort, { once: true });
			this.armTimeout(id, entry);
			transport
				.send(message, { signal: entry.sendController.signal, ...(headers ? { headers } : {}) })
				.catch((error) => this.cancelPending(id, error, false));
		});
	}

	private async notifyInternal(
		method: string,
		params: Record<string, unknown> | undefined,
		allowConnecting: boolean,
	): Promise<void> {
		await this.requireTransport(allowConnecting).send({
			jsonrpc: "2.0",
			method,
			...(params === undefined ? {} : { params }),
		});
	}

	private requireTransport(allowConnecting: boolean): McpTransport {
		if (this.transport && (this.state === "connected" || (allowConnecting && this.state === "connecting"))) {
			return this.transport;
		}
		throw new McpConnectionClosedError(`MCP client is ${this.state}`);
	}

	private handleMessage(message: JsonRpcMessage): void {
		if (isJsonRpcResponse(message)) {
			this.handleResponse(message);
			return;
		}
		if (isJsonRpcRequest(message)) {
			void this.handleRequest(message);
			return;
		}
		if (isJsonRpcNotification(message)) {
			this.handleNotification(message.method, message.params);
			return;
		}
		this.emitError(new McpError(JSON_RPC_ERROR_CODES.invalidRequest, "Received invalid JSON-RPC message"));
	}

	private handleResponse(message: JsonRpcResponse): void {
		const entry = this.pending.get(message.id);
		if (!entry) {
			if (this.abandonedProbes.delete(message.id)) return;
			this.emitError(new Error(`Received response for unknown MCP request ${String(message.id)}`));
			return;
		}
		this.removePending(message.id, entry);
		if ("error" in message) entry.reject(new McpError(message.error.code, message.error.message, message.error.data));
		else entry.resolve(message.result);
	}

	private async handleRequest(message: JsonRpcRequest): Promise<void> {
		const transport = this.transport;
		if (!transport) return;
		const handler = this.requestHandlers.get(message.method);
		if (!handler) {
			await transport
				.send({
					jsonrpc: "2.0",
					id: message.id,
					error: { code: JSON_RPC_ERROR_CODES.methodNotFound, message: `Method not found: ${message.method}` },
				})
				.catch((error) => this.emitError(error));
			return;
		}
		const controller = new AbortController();
		this.incoming.set(message.id, controller);
		// A question for the user (2025 era): the requests waiting on it don't count time meanwhile.
		const asksUser = USER_PACED_METHODS.has(message.method);
		if (asksUser) this.pauseTimeouts();
		try {
			const result = await handler(message.params, { signal: controller.signal });
			await transport.send({ jsonrpc: "2.0", id: message.id, result: result ?? {} });
		} catch (error) {
			const responseError =
				error instanceof McpError
					? { code: error.code, message: error.message, data: error.data }
					: { code: JSON_RPC_ERROR_CODES.internalError, message: toError(error).message };
			await transport
				.send({ jsonrpc: "2.0", id: message.id, error: responseError })
				.catch((sendError) => this.emitError(sendError));
		} finally {
			this.incoming.delete(message.id);
			if (asksUser) this.resumeTimeouts();
		}
	}

	/** Stop the request timers while the user is being asked something; nested asks count. */
	private pauseTimeouts(): void {
		this.paused++;
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = undefined;
		}
	}

	/** Start the timers again, each from the beginning, once no question is open. */
	private resumeTimeouts(): void {
		this.paused = Math.max(0, this.paused - 1);
		if (this.paused > 0) return;
		for (const [id, entry] of this.pending) this.armTimeout(id, entry);
	}

	private handleNotification(method: string, params: unknown): void {
		if (method === "notifications/progress") this.handleProgress(params);
		else if (method === "notifications/cancelled") this.handleCancelled(params);
		// A change notification invalidates the cached list (2026-07-28 caching).
		for (const listMethod of INVALIDATES[method] ?? []) this.cacheHintsValue.delete(listMethod);
		for (const listener of this.notificationListeners.get(method) ?? []) {
			try {
				listener(params);
			} catch (error) {
				this.emitError(error);
			}
		}
	}

	private handleProgress(params: unknown): void {
		if (!isObject(params) || !isJsonRpcId(params.progressToken) || typeof params.progress !== "number") return;
		const requestId = this.progressRequests.get(params.progressToken);
		const entry = requestId === undefined ? undefined : this.pending.get(requestId);
		if (requestId === undefined || !entry) return;
		this.armTimeout(requestId, entry);
		try {
			entry.onProgress?.(params as unknown as ProgressNotification);
		} catch (error) {
			this.emitError(error);
		}
	}

	private handleCancelled(params: unknown): void {
		if (!isObject(params) || !isJsonRpcId(params.requestId)) return;
		this.incoming.get(params.requestId)?.abort(params.reason);
		// Modern stdio: the server ends a subscription by cancelling its `subscriptions/listen` request.
		const entry = this.pending.get(params.requestId);
		if (entry?.method === "subscriptions/listen" || entry?.method === "events/stream") {
			this.removePending(params.requestId, entry);
			const reason = typeof params.reason === "string" ? `: ${params.reason}` : "";
			entry.reject(new McpError(JSON_RPC_ERROR_CODES.internalError, `MCP server ended the subscription${reason}`, { serverCancelled: true }));
		}
	}

	private armTimeout(id: JsonRpcId, entry: PendingRequest): void {
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		if (this.paused > 0 && !entry.probe) return;
		if (!Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) return;
		entry.timer = setTimeout(() => {
			if (entry.probe) this.abandonedProbes.add(id);
			this.cancelPending(id, new McpTimeoutError(entry.timeoutMs), entry.cancellable, "Request timed out");
		}, entry.timeoutMs);
	}

	private cancelPending(id: JsonRpcId, error: unknown, notifyServer: boolean, reason?: string): void {
		const entry = this.pending.get(id);
		if (!entry) return;
		this.removePending(id, entry);
		entry.reject(error);
		if (notifyServer && this.transport) {
			void this.transport
				.send({
					jsonrpc: "2.0",
					method: "notifications/cancelled",
					params: { requestId: id, ...(reason ? { reason } : {}) },
				})
				.catch((sendError) => this.emitError(sendError));
		}
	}

	private removePending(id: JsonRpcId, entry: PendingRequest): void {
		this.pending.delete(id);
		if (entry.timer) clearTimeout(entry.timer);
		if (entry.progressToken !== undefined) this.progressRequests.delete(entry.progressToken);
		entry.signal?.removeEventListener("abort", entry.onAbort);
		entry.sendController.abort();
	}

	private rejectPending(error: unknown): void {
		for (const [id, entry] of this.pending) {
			this.removePending(id, entry);
			entry.reject(error);
		}
	}

	private handleTransportClose(): void {
		this.markClosed(new McpConnectionClosedError());
	}

	/** Idempotent: rejects in-flight requests, aborts server requests we are serving, and flips the state. */
	private markClosed(error: Error): void {
		const wasClosed = this.state === "closed";
		this.state = "closed";
		this.rejectPending(error);
		for (const controller of this.incoming.values()) controller.abort(error);
		this.incoming.clear();
		if (wasClosed) return;
		for (const listener of [...this.closeListeners]) {
			try {
				listener();
			} catch (listenerError) {
				this.emitError(listenerError);
			}
		}
	}

	private emitError(error: unknown): void {
		const normalized = toError(error);
		for (const listener of this.errorListeners) listener(normalized);
	}

	private disposeTransportListeners(): void {
		for (const dispose of this.disposers.splice(0)) dispose();
	}
}
