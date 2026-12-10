/**
 * Protocol revision 2026-07-28 ("modern"): stateless requests that carry the protocol version, client
 * identity, and client capabilities in `_meta`, `server/discover` instead of the `initialize` handshake,
 * and multi round-trip requests (MRTR) instead of server-to-client requests.
 *
 * Plugboard fork addition; not in upstream pi-mcp.
 */
import { isObject, JSON_RPC_ERROR_CODES, McpError } from "./jsonrpc.ts";
import type { ClientCapabilities, Implementation, ServerCapabilities } from "./types.ts";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
/** Modern revisions this client speaks, most preferred first. */
export const MODERN_PROTOCOL_VERSIONS = [MODERN_PROTOCOL_VERSION] as const;

/** `modern`: 2026-07-28 and later, per-request `_meta`. `legacy`: 2025-11-25 and earlier, `initialize` handshake. */
export type ProtocolEra = "modern" | "legacy";

/** Reserved `_meta` keys. */
export const META_KEYS = {
	protocolVersion: "io.modelcontextprotocol/protocolVersion",
	clientInfo: "io.modelcontextprotocol/clientInfo",
	clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
	serverInfo: "io.modelcontextprotocol/serverInfo",
	subscriptionId: "io.modelcontextprotocol/subscriptionId",
	logLevel: "io.modelcontextprotocol/logLevel",
} as const;

export const MODERN_ERROR_CODES = {
	headerMismatch: -32020,
	missingRequiredClientCapability: -32021,
	unsupportedProtocolVersion: -32022,
} as const;

export interface DiscoverResult {
	resultType?: string;
	supportedVersions: string[];
	capabilities: ServerCapabilities;
	instructions?: string;
	ttlMs?: number;
	cacheScope?: "public" | "private";
	_meta?: Record<string, unknown>;
}

/** One server request embedded in an `input_required` result, keyed by a server-assigned id. */
export interface InputRequest {
	method: string;
	params?: Record<string, unknown>;
}

export interface InputRequiredResult {
	resultType: "input_required";
	inputRequests?: Record<string, InputRequest>;
	requestState?: string;
	_meta?: Record<string, unknown>;
}

/** `subscriptions/listen` filters: which change notifications the client wants on the stream. */
export interface SubscriptionFilters {
	toolsListChanged?: boolean;
	promptsListChanged?: boolean;
	resourcesListChanged?: boolean;
	resourceSubscriptions?: string[];
	/** Events extension: `notifications/events/list_changed`. */
	eventsListChanged?: boolean;
}

/** Cache hints of a list or read result (2026-07-28 caching). */
export interface CacheHints {
	ttlMs?: number;
	cacheScope?: "public" | "private";
	receivedAt: number;
}

/** The `_meta` envelope every modern request carries. User-supplied `_meta` keys are merged over it by callers. */
export function requestEnvelope(
	protocolVersion: string,
	clientInfo: Implementation,
	capabilities: ClientCapabilities,
): Record<string, unknown> {
	return {
		[META_KEYS.protocolVersion]: protocolVersion,
		[META_KEYS.clientInfo]: clientInfo,
		[META_KEYS.clientCapabilities]: capabilities,
	};
}

/** Attach the modern envelope to request params, keeping any `_meta` keys the caller set. */
export function withEnvelope(
	params: Record<string, unknown> | undefined,
	envelope: Record<string, unknown>,
): Record<string, unknown> {
	const own = isObject(params?._meta) ? params._meta : {};
	return { ...params, _meta: { ...envelope, ...own } };
}

export function validateDiscoverResult(value: unknown): DiscoverResult {
	if (
		!isObject(value) ||
		!Array.isArray(value.supportedVersions) ||
		!value.supportedVersions.every((version) => typeof version === "string") ||
		!isObject(value.capabilities) ||
		(value.instructions !== undefined && typeof value.instructions !== "string")
	) {
		throw new McpError(JSON_RPC_ERROR_CODES.invalidRequest, "Invalid MCP server/discover result");
	}
	return value as unknown as DiscoverResult;
}

export function serverInfoFromMeta(meta: unknown): Implementation | undefined {
	const info = isObject(meta) ? meta[META_KEYS.serverInfo] : undefined;
	return isObject(info) && typeof info.name === "string" && typeof info.version === "string"
		? (info as unknown as Implementation)
		: undefined;
}

/** Results without `resultType` come from legacy servers and count as complete. */
export function isInputRequired(value: unknown): value is InputRequiredResult {
	return isObject(value) && value.resultType === "input_required";
}

/** The `supported` list of an `UnsupportedProtocolVersionError`, or undefined for any other error. */
export function unsupportedVersions(error: unknown): string[] | undefined {
	if (!(error instanceof McpError) || error.code !== MODERN_ERROR_CODES.unsupportedProtocolVersion) return undefined;
	const supported = isObject(error.data) ? error.data.supported : undefined;
	return Array.isArray(supported) ? supported.filter((v): v is string => typeof v === "string") : [];
}

/** The newest modern version both sides support, or undefined. */
export function pickModernVersion(serverVersions: readonly string[], clientVersions: readonly string[] = MODERN_PROTOCOL_VERSIONS): string | undefined {
	return clientVersions.find((version) => serverVersions.includes(version));
}

/**
 * The Tasks extension (`io.modelcontextprotocol/tasks`, 2026-07-28, SEP-2663). The server alone decides
 * whether a `tools/call` runs as a task, and only when the client declared the extension on that very
 * request. The client then polls `tasks/get` (the final result comes inline), answers questions with
 * `tasks/update`, and stops a task with `tasks/cancel`.
 */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface Task {
	taskId: string;
	status: TaskStatus;
	statusMessage?: string;
	/** ISO 8601. */
	createdAt: string;
	lastUpdatedAt: string;
	/** From `createdAt`; null means no limit. */
	ttlMs: number | null;
	pollIntervalMs?: number;
}

/** A `tasks/get` result: the task, with what its status needs (`inputRequests`, `result`, or `error`). */
export interface DetailedTask extends Task {
	inputRequests?: Record<string, InputRequest>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string; data?: unknown };
}

const TASK_STATUSES: ReadonlySet<string> = new Set(["working", "input_required", "completed", "failed", "cancelled"]);

/** A `tools/call` result that is a task handle (`resultType: "task"`) instead of the tool's result. */
export function isCreateTaskResult(value: unknown): value is Task & { resultType: "task" } {
	return isObject(value) && value.resultType === "task";
}

export function validateTask(value: unknown, method: string): DetailedTask {
	if (!isObject(value) || typeof value.taskId !== "string" || typeof value.status !== "string" || !TASK_STATUSES.has(value.status)) {
		throw new McpError(JSON_RPC_ERROR_CODES.invalidRequest, `Invalid MCP ${method} result: not a task`);
	}
	return value as unknown as DetailedTask;
}
