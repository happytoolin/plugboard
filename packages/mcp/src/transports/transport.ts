import { type JsonRpcMessage, toError } from "../protocol/jsonrpc.ts";

export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export type McpTransportMessageListener = (message: JsonRpcMessage) => void;
export type McpTransportErrorListener = (error: Error) => void;
export type McpTransportCloseListener = () => void;

export interface McpTransportSendOptions {
	/**
	 * Aborted once the sender no longer waits for a reply (the request was cancelled, timed out, answered,
	 * or the client closed). A transport must not dispatch the message after that, for example when
	 * retrying it after an authorization refresh. It does not undo a message already dispatched.
	 */
	signal?: AbortSignal;
	/**
	 * Request metadata headers for this message (protocol 2026-07-28: `MCP-Protocol-Version`, `Mcp-Method`,
	 * `Mcp-Name`, `Mcp-Param-*`). Transports without headers ignore them. Plugboard fork addition.
	 */
	headers?: Record<string, string>;
}

export interface McpTransport {
	/** `http` and `stdio` change how era negotiation reads a timeout or a closed connection. Plugboard fork addition. */
	readonly kind?: "http" | "stdio";
	start(): Promise<void>;
	send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void>;
	close(): Promise<void>;
	onMessage(listener: McpTransportMessageListener): () => void;
	onError(listener: McpTransportErrorListener): () => void;
	onClose(listener: McpTransportCloseListener): () => void;
	setProtocolVersion?(version: string): void;
	/**
	 * Called once the protocol era is known. In the modern era a transport may drop session machinery
	 * (HTTP: no session, no GET stream, cancellation by closing the response stream). Plugboard fork addition.
	 */
	setEra?(era: "modern" | "legacy", protocolVersion: string): void;
}

/** Listener bookkeeping shared by transports. `emitClose` fires at most once per transport. */
export abstract class TransportEvents {
	private messageListeners = new Set<McpTransportMessageListener>();
	private errorListeners = new Set<McpTransportErrorListener>();
	private closeListeners = new Set<McpTransportCloseListener>();
	private closeEmitted = false;

	onMessage(listener: McpTransportMessageListener): () => void {
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	onError(listener: McpTransportErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	onClose(listener: McpTransportCloseListener): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	protected emitMessage(message: JsonRpcMessage): void {
		for (const listener of this.messageListeners) listener(message);
	}

	protected emitError(error: unknown): void {
		const normalized = toError(error);
		for (const listener of this.errorListeners) listener(normalized);
	}

	protected emitClose(): void {
		if (this.closeEmitted) return;
		this.closeEmitted = true;
		for (const listener of this.closeListeners) listener();
	}
}

/**
 * A message over the size cap, dropped unread. `id` is the request it seems to answer (read from its
 * start or end), so that request can fail at once instead of waiting for its timeout. Plugboard fork.
 */
export class McpMessageTooLargeError extends Error {
	constructor(
		readonly maxBytes: number,
		readonly id: string | number | undefined,
	) {
		super(`The server's reply was over ${Math.round(maxBytes / (1024 * 1024))} MB, more than Plugboard reads (MCP stdio message exceeds ${maxBytes} bytes)`);
		this.name = "McpMessageTooLargeError";
	}
}

/** The JSON-RPC id near the start or end of a message too large to parse. */
export function idHint(start: Buffer, end: Buffer): string | number | undefined {
	for (const part of [start, end]) {
		const match = /"id"\s*:\s*("(?:[^"\\]|\\.){0,200}"|-?\d{1,20})/.exec(part.toString("utf8"));
		if (!match?.[1]) continue;
		try {
			const id = JSON.parse(match[1]) as unknown;
			if (typeof id === "string" || typeof id === "number") return id;
		} catch {}
	}
	return undefined;
}
