/**
 * Streamable HTTP request metadata headers for protocol 2026-07-28: `MCP-Protocol-Version`, `Mcp-Method`,
 * `Mcp-Name`, and `Mcp-Param-{Name}` for tool parameters annotated with `x-mcp-header`.
 *
 * Plugboard fork addition; not in upstream pi-mcp.
 */
import { isObject } from "./jsonrpc.ts";

const SAFE_HEADER_VALUE = /^[\x21-\x7e]([\x20-\x7e\t]*[\x21-\x7e])?$/;
const SENTINEL = /^=\?base64\?.*\?=$/s;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Methods whose `Mcp-Name` header mirrors `params.name`, `params.uri`, or (Tasks extension) `params.taskId`. */
const NAME_SOURCE: Record<string, "name" | "uri" | "taskId"> = {
	"tools/call": "name",
	"prompts/get": "name",
	"resources/read": "uri",
	"tasks/get": "taskId",
	"tasks/update": "taskId",
	"tasks/cancel": "taskId",
	// Events extension: the event type's name.
	"events/poll": "name",
	"events/stream": "name",
	"events/subscribe": "name",
	"events/unsubscribe": "name",
};

/**
 * Header-safe form of a value: as-is when it is visible ASCII without leading or trailing whitespace,
 * otherwise `=?base64?…?=` of its UTF-8 bytes. Values that look like the sentinel are always encoded.
 */
export function encodeHeaderValue(value: string | number | boolean): string {
	const text = typeof value === "string" ? value : String(value);
	if (text !== "" && SAFE_HEADER_VALUE.test(text) && !SENTINEL.test(text)) return text;
	return `=?base64?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

/** `MCP-Protocol-Version`, `Mcp-Method`, and (for tools/call, prompts/get, resources/read, tasks/*) `Mcp-Name`. */
export function standardHeaders(protocolVersion: string, method: string, params: unknown): Record<string, string> {
	const headers: Record<string, string> = { "mcp-protocol-version": protocolVersion, "mcp-method": method };
	const source = NAME_SOURCE[method];
	const name = source && isObject(params) ? params[source] : undefined;
	if (typeof name === "string") headers["mcp-name"] = encodeHeaderValue(name);
	return headers;
}

export interface HeaderParam {
	header: string;
	path: string[];
}

/**
 * The `x-mcp-header` annotations of a tool input schema, or the reason the tool is invalid. Annotations
 * must sit on primitive (string, integer, boolean) properties reachable through `properties` keys only,
 * with token-syntax names that are unique case-insensitively.
 */
export function headerParams(inputSchema: Record<string, unknown>): { params: HeaderParam[] } | { error: string } {
	const params: HeaderParam[] = [];
	const seen = new Set<string>();
	const reachable = new WeakSet<object>();

	const visit = (schema: Record<string, unknown>, path: string[]): string | undefined => {
		reachable.add(schema);
		const header = schema["x-mcp-header"];
		if (header !== undefined) {
			if (path.length === 0) return "x-mcp-header on the schema root";
			if (typeof header !== "string" || !TOKEN.test(header)) return `invalid x-mcp-header name at ${path.join(".")}`;
			const type = schema.type;
			if (type !== "string" && type !== "integer" && type !== "boolean") {
				return `x-mcp-header on non-primitive property ${path.join(".")}`;
			}
			const key = header.toLowerCase();
			if (seen.has(key)) return `duplicate x-mcp-header ${header}`;
			seen.add(key);
			params.push({ header, path });
		}
		if (!isObject(schema.properties)) return undefined;
		for (const [name, child] of Object.entries(schema.properties)) {
			if (!isObject(child)) continue;
			const error = visit(child, [...path, name]);
			if (error) return error;
		}
		return undefined;
	};

	const error = visit(inputSchema, []);
	if (error) return { error };
	// An annotation anywhere a `properties` chain does not reach (items, anyOf, $defs, …) invalidates the tool.
	const stray = findStrayAnnotation(inputSchema, reachable);
	return stray ? { error: `x-mcp-header outside a properties chain at ${stray}` } : { params };
}

function findStrayAnnotation(node: unknown, reachable: WeakSet<object>, path = "#"): string | undefined {
	if (Array.isArray(node)) {
		for (const [index, item] of node.entries()) {
			const found = findStrayAnnotation(item, reachable, `${path}/${index}`);
			if (found) return found;
		}
		return undefined;
	}
	if (!isObject(node)) return undefined;
	if (node["x-mcp-header"] !== undefined && !reachable.has(node)) return path;
	for (const [key, value] of Object.entries(node)) {
		const found = findStrayAnnotation(value, reachable, `${path}/${key}`);
		if (found) return found;
	}
	return undefined;
}

/** `Mcp-Param-{Name}` headers for one tools/call. Absent and `null` values omit their header. */
export function paramHeaders(params: HeaderParam[], args: unknown): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const { header, path } of params) {
		let value: unknown = args;
		for (const key of path) value = isObject(value) ? value[key] : undefined;
		if (value === undefined || value === null) continue;
		if (typeof value === "number" && (!Number.isInteger(value) || Math.abs(value) > MAX_SAFE)) continue;
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
		headers[`mcp-param-${header.toLowerCase()}`] = encodeHeaderValue(value);
	}
	return headers;
}
