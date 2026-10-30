import { createInterface } from "node:readline";
import { consumeSseStream, META_KEYS, standardHeaders } from "@plugboard/mcp";
import type { DaemonHandle } from "./daemon-client.ts";

/**
 * `plug mcp` when a daemon is running: relay JSON-RPC between this process's stdio and the daemon's
 * /mcp endpoint, so every stdio client shares the daemon's connections, catalog, and approvals.
 * The client config holds no token; this process reads it from the token file.
 *
 * Both eras pass through. Modern requests get their metadata headers from their own `_meta`; legacy
 * traffic keeps the session id and protocol version the daemon sets on `initialize`.
 */
type Message = Record<string, unknown> & { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown> };

function isJsonRpc(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	return message.jsonrpc === "2.0" && ("result" in message || "error" in message || typeof message.method === "string");
}

export async function bridgeStdio(daemon: DaemonHandle): Promise<number> {
	const inFlight = new Map<string | number, AbortController>();
	let sessionId: string | undefined;
	let legacyVersion: string | undefined;
	// The daemon serves 2025 HTTP traffic statelessly, so it never sees the `initialize` that named
	// the client. Carry the name on every request for its logs and approval prompts.
	let clientName: string | undefined;
	const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const fail = (id: Message["id"], message: string) => {
		if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32603, message: `Plugboard daemon: ${message}` } });
	};

	const forward = async (message: Message) => {
		const envelopeVersion = message.params?._meta && (message.params._meta as Record<string, unknown>)[META_KEYS.protocolVersion];
		if (message.method === "initialize") {
			const info = (message.params?.clientInfo as { name?: unknown } | undefined)?.name;
			if (typeof info === "string") clientName = info;
		}
		const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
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
		if (message.id !== undefined && message.method) inFlight.set(message.id, controller);
		try {
			const post = () => daemon.fetch("/mcp", { method: "POST", headers, body: JSON.stringify(message), signal: controller.signal });
			let response = await post();
			// The daemon restarted with a new token: pick it up once and retry.
			if (response.status === 401 && (await daemon.reloadToken())) response = await post();
			const session = response.headers.get("mcp-session-id");
			if (session) sessionId = session;
			const type = response.headers.get("content-type")?.split(";")[0]?.trim();
			if (response.status === 202 || response.status === 204) return;
			if (type === "text/event-stream" && response.body) {
				await consumeSseStream(response.body, {
					onEvent: (event) => {
						if (event.data.trim() && (event.event === undefined || event.event === "message")) process.stdout.write(`${event.data}\n`);
					},
				});
				return;
			}
			const text = await response.text();
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				return fail(message.id, `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
			}
			const items = (Array.isArray(body) ? body : [body]).filter(isJsonRpc);
			// Anything else (an auth error, a proxy page) must still answer the request, or the client waits forever.
			if (items.length === 0) {
				const detail = typeof (body as { error?: unknown })?.error === "string" ? (body as { error: string }).error : text.slice(0, 200);
				return fail(message.id, `HTTP ${response.status}: ${detail}`);
			}
			for (const item of items) {
				if (message.method === "initialize" && typeof (item as { result?: { protocolVersion?: unknown } }).result?.protocolVersion === "string") {
					legacyVersion = (item as { result: { protocolVersion: string } }).result.protocolVersion;
				}
				write(item);
			}
		} catch (error) {
			if (!controller.signal.aborted) fail(message.id, error instanceof Error ? error.message : String(error));
		} finally {
			if (message.id !== undefined) inFlight.delete(message.id);
		}
	};

	const pending = new Set<Promise<void>>();
	for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
		if (!line.trim()) continue;
		let message: Message;
		try {
			message = JSON.parse(line) as Message;
		} catch {
			write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
			continue;
		}
		// Requests run concurrently: a long script must not hold up a cancel or a second call.
		const task = forward(message).finally(() => pending.delete(task));
		pending.add(task);
	}
	// stdin closed: the client is gone, so its requests are too.
	for (const controller of inFlight.values()) controller.abort();
	await Promise.allSettled(pending);
	return 0;
}
