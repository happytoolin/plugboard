/**
 * Protocol era negotiation: classify the outcome of a `server/discover` probe.
 *
 * Rules (2026-07-28 basic/versioning, transports/stdio and streamable-http "Backward Compatibility"):
 * - A `DiscoverResult` means modern: pick a mutually supported version.
 * - `-32022` (unsupported protocol version) means modern: retry with a version from its `supported`
 *   list instead of falling back.
 * - Any other JSON-RPC error, or an HTTP 4xx without a recognized modern error body, means legacy.
 *   The fallback is never keyed to one error code.
 * - Timeout: legacy on stdio (some legacy servers never answer unknown requests); an outage on HTTP.
 * - The connection closing during the probe on stdio: a legacy server that exits on any request before
 *   `initialize`. The caller respawns it and connects with `negotiation: "legacy"`.
 *
 * Plugboard fork addition; not in upstream pi-mcp.
 */
import { isObject, McpConnectionClosedError, McpError, McpTimeoutError } from "./protocol/jsonrpc.ts";
import {
	type DiscoverResult,
	MODERN_ERROR_CODES,
	MODERN_PROTOCOL_VERSIONS,
	pickModernVersion,
	validateDiscoverResult,
} from "./protocol/modern.ts";
import { SUPPORTED_PROTOCOL_VERSIONS } from "./protocol/types.ts";
import { McpAuthRequiredError, McpHttpError } from "./transports/streamable-http.ts";

/**
 * `auto`: probe with `server/discover`, fall back to `initialize`. `legacy`: `initialize` only (upstream
 * behavior, the default). `{ modern: version }`: a version known to work, for example cached from an
 * earlier probe; `server/discover` still runs, but nothing falls back.
 */
export type NegotiationMode = "auto" | "legacy" | { modern: string };

export type ProbeVerdict =
	| { kind: "modern"; version: string; discover: DiscoverResult }
	| { kind: "retry"; version: string }
	| { kind: "legacy"; reason: string }
	| { kind: "error"; error: Error };

/** Thrown when a stdio server exits during the probe. Respawn it and connect with `negotiation: "legacy"`. */
export class McpProbeClosedError extends McpConnectionClosedError {
	constructor() {
		super("MCP server closed the connection during the server/discover probe (a legacy server)");
		this.name = "McpProbeClosedError";
	}
}

const MODERN_CODES: ReadonlySet<number> = new Set(Object.values(MODERN_ERROR_CODES));
const LEGACY_VERSIONS: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS;

export interface ClassifyContext {
	transportKind: "http" | "stdio" | "other";
	requestedVersion: string;
	/** Whether a -32022 corrective retry already happened. */
	retried: boolean;
	/** `auto` may fall back to legacy; a known modern version may not. */
	fallback: boolean;
}

function versionsFrom(data: unknown): string[] {
	const supported = isObject(data) ? data.supported : undefined;
	return Array.isArray(supported) ? supported.filter((v): v is string => typeof v === "string") : [];
}

/** A JSON-RPC error inside an HTTP error body, if the body is one. */
function rpcErrorInBody(body: string): { code: number; data?: unknown } | undefined {
	try {
		const parsed: unknown = JSON.parse(body);
		const error = isObject(parsed) ? parsed.error : undefined;
		if (isObject(error) && typeof error.code === "number") return { code: error.code, data: error.data };
	} catch {}
	return undefined;
}

function legacyOrError(reason: string, context: ClassifyContext): ProbeVerdict {
	if (context.fallback) return { kind: "legacy", reason };
	return { kind: "error", error: new Error(`MCP server is not modern (${reason}), and fallback is off`) };
}

function fromModernError(code: number, data: unknown, context: ClassifyContext): ProbeVerdict {
	// Only -32022 is taken as proof of a modern server here. The spec also lists -32020 and -32021, but
	// a server answering the probe with them is better treated as legacy (as the official SDK does):
	// if it really is modern, `initialize` fails loudly anyway.
	if (code !== MODERN_ERROR_CODES.unsupportedProtocolVersion) {
		return legacyOrError(`server/discover failed with ${code}`, context);
	}
	const supported = versionsFrom(data);
	if (supported.length === 0) return legacyOrError("-32022 without a supported version list", context);
	const modern = pickModernVersion(supported);
	if (modern && !context.retried && modern !== context.requestedVersion) return { kind: "retry", version: modern };
	// A dual-era server that only offers legacy versions to us: `initialize` is the way in.
	if (supported.some((version) => LEGACY_VERSIONS.includes(version))) {
		return legacyOrError("server offers only legacy versions", context);
	}
	return {
		kind: "error",
		error: new McpError(code, `No protocol version in common (server supports: ${supported.join(", ") || "none"})`, data),
	};
}

export function classifyProbe(outcome: { result: unknown } | { error: unknown }, context: ClassifyContext): ProbeVerdict {
	if ("result" in outcome) {
		let discover: DiscoverResult;
		try {
			discover = validateDiscoverResult(outcome.result);
		} catch {
			return legacyOrError("malformed server/discover result", context);
		}
		const version = pickModernVersion(discover.supportedVersions, MODERN_PROTOCOL_VERSIONS);
		if (version) return { kind: "modern", version, discover };
		if (discover.supportedVersions.some((v) => LEGACY_VERSIONS.includes(v))) {
			return legacyOrError("server offers only legacy versions", context);
		}
		return {
			kind: "error",
			error: new Error(`No protocol version in common (server supports: ${discover.supportedVersions.join(", ")})`),
		};
	}

	const { error } = outcome;
	if (error instanceof McpAuthRequiredError) return { kind: "error", error };
	if (error instanceof McpError) {
		// A broken response stream (a proxy drop, say) is an outage, not evidence about the era.
		if (isObject(error.data) && error.data.streamBroken === true) return { kind: "error", error };
		if (MODERN_CODES.has(error.code)) return fromModernError(error.code, error.data, context);
		return legacyOrError(`server/discover failed with ${error.code}`, context);
	}
	if (error instanceof McpHttpError) {
		// 403 insufficient_scope and 401 are auth; 5xx and 408/429 are outages, not era signals.
		if (error.status === 401 || error.status === 403 || error.status === 408 || error.status === 429 || error.status >= 500) {
			return { kind: "error", error };
		}
		const rpc = rpcErrorInBody(error.body);
		if (rpc && MODERN_CODES.has(rpc.code)) return fromModernError(rpc.code, rpc.data, context);
		return legacyOrError(`server/discover returned HTTP ${error.status}`, context);
	}
	if (error instanceof McpTimeoutError) {
		if (context.transportKind === "http") return { kind: "error", error };
		return legacyOrError("no reply to server/discover", context);
	}
	if (error instanceof McpConnectionClosedError && context.transportKind === "stdio") {
		return { kind: "error", error: new McpProbeClosedError() };
	}
	return { kind: "error", error: error instanceof Error ? error : new Error(String(error)) };
}
