import { createInterface } from "node:readline";
import { ROOT_CONTEXT, type Span, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { consumeSseStream, META_KEYS, MODERN_PROTOCOL_VERSION, standardHeaders } from "@plugboard/mcp";
import {
	ATTR_ERROR_TYPE,
	ATTR_GEN_AI_TOOL_NAME,
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_JSONRPC_REQUEST_ID,
	ATTR_MCP_METHOD_NAME,
	ATTR_MCP_PROTOCOL_VERSION,
	ATTR_NETWORK_TRANSPORT,
	ATTR_RPC_JSONRPC_ERROR_CODE,
	NETWORK_TRANSPORT_TCP,
	PB,
} from "../trace/semconv.ts";
import { extractContext, injectContext, inSpan } from "../trace/telemetry.ts";
import type { DaemonHandle } from "./daemon-client.ts";

/**
 * `plug mcp` when a daemon is running: relay JSON-RPC between this process's stdio and the daemon's
 * /mcp endpoint, so every stdio client shares the daemon's connections, catalog, and approvals.
 * The client config holds no token; this process reads it from the token file.
 *
 * Both eras pass through. Modern requests get their metadata headers from their own `_meta`; legacy
 * traffic keeps the session id and protocol version the daemon sets on `initialize`.
 *
 * Each relayed message is a client span. It continues the agent's trace when the agent put a
 * `traceparent` in `_meta`, and passes its own as a header, so the daemon's spans join the trace.
 *
 * A 2025 client that can show the user questions (elicitation) gets its tool calls sent as 2026-07-28
 * requests: the daemon can then pause a call for an answer (`input_required`), which this process asks
 * as an ordinary `elicitation/create` request on its own stdio session, and sends the call again with
 * the answers. The daemon serves 2025 HTTP traffic statelessly, so it can't ask such a client itself.
 */
type Message = Record<string, unknown> & { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown> };

function isJsonRpc(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	return message.jsonrpc === "2.0" && ("result" in message || "error" in message || typeof message.method === "string");
}

/** Most question rounds one call may take. */
const MAX_ROUNDS = 16;
/** How long relayed messages get to finish once the client is gone. */
const GONE_WAIT_MS = 2_000;

/**
 * Relays until the client is gone: it closed stdin, or it stopped reading stdout. `onClientGone` is
 * told at that moment, before what is still in flight has been given up.
 */
export async function bridgeStdio(daemon: DaemonHandle, onClientGone?: () => void): Promise<number> {
	const inFlight = new Map<string | number, AbortController>();
	let sessionId: string | undefined;
	let legacyVersion: string | undefined;
	// The daemon serves 2025 HTTP traffic statelessly, so it never sees the `initialize` that named
	// the client. Carry the name on every request for its logs and approval prompts.
	let clientName: string | undefined;
	// What a 2025 client said about itself on `initialize`: enough to speak 2026 for it.
	let legacyClient: { info: Record<string, unknown>; capabilities: Record<string, unknown> } | undefined;
	// Questions this process asked the client, waiting for its reply.
	const asked = new Map<string, (reply: { result?: unknown; error?: unknown }) => void>();
	let nextQuestion = 1;
	const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	// A client that stopped reading (it crashed, or closed its end): the write fails. Nothing more can
	// reach it, so stop reading too. Without a listener the failed write is an uncaught error.
	let unreadable = false;
	process.stdout.on("error", () => {
		if (unreadable) return;
		unreadable = true;
		lines.close();
	});
	/** One line to the client. */
	const writeLine = (line: string) => {
		if (!unreadable) process.stdout.write(`${line}\n`);
	};
	const write = (message: unknown) => writeLine(JSON.stringify(message));
	const fail = (id: Message["id"], message: string, span?: Span) => {
		span?.setStatus({ code: SpanStatusCode.ERROR, message });
		if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32603, message: `Plugboard daemon: ${message}` } });
	};

	/** A 2025 client's tool call, sent as 2026 so the daemon can ask the user in this client's window. */
	const upgradable = (message: Message) => {
		if (message.method !== "tools/call" || !legacyClient || message.id === undefined) return false;
		const meta = message.params?._meta as Record<string, unknown> | undefined;
		if (meta?.[META_KEYS.protocolVersion] !== undefined) return false;
		const elicitation = legacyClient.capabilities.elicitation;
		return typeof elicitation === "object" && elicitation !== null;
	};

	const upgrade = (message: Message): Message => ({
		...message,
		params: {
			...message.params,
			_meta: {
				...((message.params?._meta as Record<string, unknown> | undefined) ?? {}),
				[META_KEYS.protocolVersion]: MODERN_PROTOCOL_VERSION,
				[META_KEYS.clientInfo]: legacyClient?.info,
				[META_KEYS.clientCapabilities]: legacyClient?.capabilities,
			},
		},
	});

	/** One `elicitation/create` to the client over stdio. Anything but an answer is a cancel. */
	const askClient = (request: { method?: unknown; params?: unknown }, signal: AbortSignal): Promise<unknown> => {
		if (request.method !== "elicitation/create" || typeof request.params !== "object" || request.params === null) return Promise.resolve({ action: "cancel" });
		const params = { ...(request.params as Record<string, unknown>) };
		// 2025-11-25 URL questions carry an id; 2026 ones don't.
		if (params.mode === "url" && typeof params.elicitationId !== "string") params.elicitationId = crypto.randomUUID();
		const id = `plugboard-ask-${nextQuestion++}`;
		return new Promise((resolve) => {
			const done = (reply: { result?: unknown; error?: unknown }) => {
				asked.delete(id);
				signal.removeEventListener("abort", cancelled);
				resolve(reply.result !== undefined && reply.error === undefined ? reply.result : { action: "cancel" });
			};
			const cancelled = () => done({ error: "cancelled" });
			asked.set(id, done);
			signal.addEventListener("abort", cancelled, { once: true });
			write({ jsonrpc: "2.0", id, method: "elicitation/create", params });
		});
	};

	/**
	 * Rounds of an upgraded call: relay, and while the daemon answers `input_required`, ask the client
	 * and send the call again with the answers and the daemon's `requestState`.
	 */
	const upgradedCall = async (message: Message, span: Span) => {
		const controller = new AbortController();
		inFlight.set(message.id as string | number, controller);
		try {
			let current = upgrade(message);
			for (let round = 0; round < MAX_ROUNDS; round++) {
				const response = await relay(current, span, { capture: true, signal: controller.signal });
				if (!response || controller.signal.aborted) return;
				const result = (response as { result?: Record<string, unknown> }).result;
				if (result?.resultType !== "input_required") {
					if (result) delete result.resultType;
					write(response);
					return;
				}
				span.addEvent("input_required", { round: round + 1 });
				const inputResponses: Record<string, unknown> = {};
				for (const [key, request] of Object.entries((result.inputRequests ?? {}) as Record<string, { method?: unknown; params?: unknown }>)) {
					inputResponses[key] = await askClient(request, controller.signal);
				}
				if (controller.signal.aborted) return;
				current = { ...current, params: { ...current.params, inputResponses, ...(typeof result.requestState === "string" ? { requestState: result.requestState } : {}) } };
			}
			fail(message.id, `the call still needed answers after ${MAX_ROUNDS} rounds`, span);
		} finally {
			inFlight.delete(message.id as string | number);
		}
	};

	const forward = (message: Message) => {
		const method = message.method ?? "response";
		const tool = method === "tools/call" && typeof message.params?.name === "string" ? message.params.name : undefined;
		const meta = message.params?._meta as Record<string, unknown> | undefined;
		return inSpan(
			tool ? `${method} ${tool}` : method,
			{
				kind: SpanKind.CLIENT,
				parent: extractContext(meta, ROOT_CONTEXT),
				attributes: {
					[ATTR_MCP_METHOD_NAME]: method,
					[ATTR_NETWORK_TRANSPORT]: NETWORK_TRANSPORT_TCP,
					...(message.id !== undefined ? { [ATTR_JSONRPC_REQUEST_ID]: String(message.id) } : {}),
					...(tool ? { [ATTR_GEN_AI_TOOL_NAME]: tool } : {}),
					...(clientName ? { [PB.client]: clientName } : {}),
				},
			},
			(span) => (upgradable(message) ? upgradedCall(message, span) : relay(message, span).then(() => undefined)),
		);
	};

	/**
	 * Send one message to the daemon and write what comes back. With `capture`, the response to this
	 * request is returned instead of written (notifications on the way still are).
	 */
	const relay = async (message: Message, span: Span, relayOptions: { capture?: boolean; signal?: AbortSignal } = {}): Promise<unknown> => {
		let captured: unknown;
		const deliver = (item: unknown) => {
			if (relayOptions.capture && (item as { id?: unknown }).id === message.id && !("method" in (item as object))) captured = item;
			else write(item);
		};
		const envelopeVersion = message.params?._meta && (message.params._meta as Record<string, unknown>)[META_KEYS.protocolVersion];
		if (message.method === "initialize") {
			const info = (message.params?.clientInfo as { name?: unknown } | undefined)?.name;
			if (typeof info === "string") {
				clientName = info;
				span.setAttribute(PB.client, info);
			}
			const capabilities = message.params?.capabilities;
			if (typeof message.params?.clientInfo === "object" && typeof capabilities === "object" && capabilities !== null) {
				legacyClient = { info: message.params.clientInfo as Record<string, unknown>, capabilities: capabilities as Record<string, unknown> };
			}
		}
		const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
		injectContext(headers);
		const version = typeof envelopeVersion === "string" ? envelopeVersion : legacyVersion;
		if (version) span.setAttribute(ATTR_MCP_PROTOCOL_VERSION, version);
		if (clientName) headers["x-plugboard-client"] = clientName;
		if (typeof envelopeVersion === "string" && message.method) {
			Object.assign(headers, standardHeaders(envelopeVersion, message.method, message.params));
		} else {
			if (sessionId) headers["mcp-session-id"] = sessionId;
			if (legacyVersion) headers["mcp-protocol-version"] = legacyVersion;
		}
		// Cancellation: abort the request's stream (what modern servers expect); legacy also gets the notice.
		if (message.method === "notifications/cancelled") {
			const target = message.params?.requestId as string | number | undefined;
			if (target !== undefined) inFlight.get(target)?.abort();
			if (typeof envelopeVersion === "string") return;
		}
		const controller = new AbortController();
		const outer = relayOptions.signal;
		if (outer) {
			if (outer.aborted) controller.abort();
			else outer.addEventListener("abort", () => controller.abort(), { once: true });
		} else if (message.id !== undefined && message.method) inFlight.set(message.id, controller);
		try {
			const post = () => daemon.fetch("/mcp", { method: "POST", headers, body: JSON.stringify(message), signal: controller.signal });
			let response = await post();
			// The daemon restarted with a new token: pick it up once and retry.
			if (response.status === 401 && (await daemon.reloadToken())) response = await post();
			span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, response.status);
			const session = response.headers.get("mcp-session-id");
			if (session) sessionId = session;
			const type = response.headers.get("content-type")?.split(";")[0]?.trim();
			if (response.status === 202 || response.status === 204) return;
			if (type === "text/event-stream" && response.body) {
				await consumeSseStream(response.body, {
					onEvent: (event) => {
						if (!event.data.trim() || (event.event !== undefined && event.event !== "message")) return;
						if (!relayOptions.capture) return writeLine(event.data);
						try {
							deliver(JSON.parse(event.data));
						} catch {}
					},
				});
				return captured;
			}
			const text = await response.text();
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				return fail(message.id, `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`, span);
			}
			const items = (Array.isArray(body) ? body : [body]).filter(isJsonRpc);
			// Anything else (an auth error, a proxy page) must still answer the request, or the client waits forever.
			if (items.length === 0) {
				const detail = typeof (body as { error?: unknown })?.error === "string" ? (body as { error: string }).error : text.slice(0, 200);
				return fail(message.id, `HTTP ${response.status}: ${detail}`, span);
			}
			for (const item of items) {
				const code = (item as { error?: { code?: unknown } }).error?.code;
				if (typeof code === "number" && item !== undefined && (item as { id?: unknown }).id === message.id) {
					span.setAttribute(ATTR_RPC_JSONRPC_ERROR_CODE, code);
					span.setStatus({ code: SpanStatusCode.ERROR, message: String((item as { error: { message?: unknown } }).error.message ?? code) });
				}
				if (message.method === "initialize" && typeof (item as { result?: { protocolVersion?: unknown } }).result?.protocolVersion === "string") {
					legacyVersion = (item as { result: { protocolVersion: string } }).result.protocolVersion;
				}
				deliver(item);
			}
			return captured;
		} catch (error) {
			if (controller.signal.aborted) span.setAttribute(ATTR_ERROR_TYPE, "cancelled");
			else fail(message.id, error instanceof Error ? error.message : String(error), span);
			return undefined;
		} finally {
			if (message.id !== undefined && !outer) inFlight.delete(message.id);
		}
	};

	const pending = new Set<Promise<void>>();
	for await (const line of lines) {
		if (!line.trim()) continue;
		let message: Message;
		try {
			message = JSON.parse(line) as Message;
		} catch {
			write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
			continue;
		}
		// The client's reply to a question this process asked: it stays here.
		if (message.method === undefined && typeof message.id === "string" && asked.has(message.id)) {
			asked.get(message.id)?.({ result: message.result, error: message.error });
			continue;
		}
		// Requests run concurrently: a long script must not hold up a cancel or a second call.
		const task = forward(message).finally(() => pending.delete(task));
		pending.add(task);
	}
	// The client is gone (stdin closed, or stdout unreadable), so its requests are too.
	onClientGone?.();
	for (const controller of inFlight.values()) controller.abort();
	// Notifications and replies have no id to abort by: a daemon that never answers one must not keep this process.
	let waited: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([Promise.allSettled(pending), new Promise((resolve) => (waited = setTimeout(resolve, GONE_WAIT_MS)))]);
	clearTimeout(waited);
	return 0;
}
