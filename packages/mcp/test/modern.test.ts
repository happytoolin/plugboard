/** Plugboard fork: protocol 2026-07-28 ("modern") and dual-era negotiation. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ClassifyContext,
	classifyProbe,
	encodeHeaderValue,
	EVENTS_EXTENSION,
	headerParams,
	type JsonRpcMessage,
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	McpClient,
	McpConnectionClosedError,
	McpError,
	McpHttpError,
	McpProbeClosedError,
	McpTimeoutError,
	META_KEYS,
	MODERN_PROTOCOL_VERSION,
	paramHeaders,
	SKILL_MAX_BYTES,
	type SkillEntry,
	skillEntryProblem,
	type SkillFile,
	SKILLS_EXTENSION,
	StdioTransport,
	StreamableHttpTransport,
	standardHeaders,
} from "../src/index.ts";
import { createInMemoryTransportPair, type InMemoryTransport } from "../src/testing/index.ts";
import { closeServers, listen, readBody } from "./helpers.ts";

afterEach(closeServers);

const DISCOVER = {
	resultType: "complete",
	supportedVersions: [MODERN_PROTOCOL_VERSION],
	capabilities: { tools: {} },
	_meta: { [META_KEYS.serverInfo]: { name: "modern-server", version: "3.0.0" } },
	instructions: "Use modern tools.",
	ttlMs: 60_000,
	cacheScope: "public",
};

const LEGACY_INIT = {
	protocolVersion: LATEST_PROTOCOL_VERSION,
	capabilities: { tools: {} },
	serverInfo: { name: "legacy-server", version: "1.0.0" },
};

type Handler = (request: JsonRpcRequest) => unknown | Promise<unknown>;

/** An in-memory server answering requests through `handlers`; unknown methods get -32601. */
async function memoryServer(handlers: Record<string, Handler>): Promise<{ client: InMemoryTransport; seen: JsonRpcMessage[] }> {
	const pair = createInMemoryTransportPair();
	const seen: JsonRpcMessage[] = [];
	pair.server.onMessage((message) => {
		seen.push(message);
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		queueMicrotask(async () => {
			const handler = handlers[request.method];
			try {
				if (!handler) throw new McpError(-32601, `Method not found: ${request.method}`);
				const result = await handler(request);
				if (result === SILENT) return;
				await pair.server.send({ jsonrpc: "2.0", id: request.id, result });
			} catch (error) {
				const e = error instanceof McpError ? error : new McpError(-32603, String(error));
				await pair.server.send({ jsonrpc: "2.0", id: request.id, error: { code: e.code, message: e.message, data: e.data } });
			}
		});
	});
	await pair.server.start();
	return { client: pair.client, seen };
}

const SILENT = Symbol("silent");
const meta = (message: JsonRpcMessage) => ((message as JsonRpcRequest).params as { _meta?: Record<string, unknown> })?._meta;
const methods = (seen: JsonRpcMessage[]) => seen.flatMap((m) => ("method" in m ? [m.method] : []));

describe("classifyProbe", () => {
	const ctx: ClassifyContext = { transportKind: "stdio", requestedVersion: MODERN_PROTOCOL_VERSION, retried: false, fallback: true };
	const verdict = (outcome: Parameters<typeof classifyProbe>[0], extra: Partial<ClassifyContext> = {}) =>
		classifyProbe(outcome, { ...ctx, ...extra }).kind;

	it("reads a DiscoverResult as modern", () => {
		expect(verdict({ result: DISCOVER })).toBe("modern");
	});

	it("falls back to legacy on a result that is not a DiscoverResult, or offers only legacy versions", () => {
		expect(verdict({ result: { tools: [] } })).toBe("legacy");
		expect(verdict({ result: { ...DISCOVER, supportedVersions: ["2025-11-25"] } })).toBe("legacy");
	});

	it("retries once with a supported version on -32022, and never keys fallback to one code", () => {
		const unsupported = (supported: unknown) => ({ error: new McpError(-32022, "Unsupported protocol version", { supported, requested: "x" }) });
		expect(classifyProbe(unsupported(["2026-07-28"]), { ...ctx, requestedVersion: "2027-01-01" })).toEqual({ kind: "retry", version: "2026-07-28" });
		expect(verdict(unsupported(["2025-11-25"]))).toBe("legacy");
		expect(verdict(unsupported(undefined))).toBe("legacy");
		expect(verdict(unsupported(["2099-01-01"]))).toBe("error");
		for (const code of [-32601, -32602, -32000, -32020, -32021, 0]) expect(verdict({ error: new McpError(code, "x") })).toBe("legacy");
	});

	it("inspects HTTP 4xx bodies, but treats auth and outages as errors", () => {
		const legacyBody = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: Server not initialized" } });
		const modernBody = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32022, message: "x", data: { supported: ["2025-11-25"] } } });
		expect(verdict({ error: new McpHttpError(400, "x", legacyBody) }, { transportKind: "http" })).toBe("legacy");
		expect(verdict({ error: new McpHttpError(400, "x", "") }, { transportKind: "http" })).toBe("legacy");
		expect(verdict({ error: new McpHttpError(405, "x", "") }, { transportKind: "http" })).toBe("legacy");
		expect(verdict({ error: new McpHttpError(400, "x", modernBody) }, { transportKind: "http" })).toBe("legacy");
		for (const status of [401, 403, 429, 500, 503]) {
			expect(verdict({ error: new McpHttpError(status, "x", modernBody) }, { transportKind: "http" })).toBe("error");
		}
	});

	it("reads a timeout as legacy on stdio and an outage on HTTP", () => {
		expect(verdict({ error: new McpTimeoutError(10) })).toBe("legacy");
		expect(verdict({ error: new McpTimeoutError(10) }, { transportKind: "http" })).toBe("error");
	});

	it("turns a stdio server exiting during the probe into McpProbeClosedError", () => {
		const result = classifyProbe({ error: new McpConnectionClosedError() }, ctx);
		expect(result.kind === "error" && result.error).toBeInstanceOf(McpProbeClosedError);
	});

	it("does not fall back when the version is pinned", () => {
		expect(verdict({ error: new McpError(-32601, "x") }, { fallback: false })).toBe("error");
	});
});

describe("headers", () => {
	it("encodes values as the spec's examples do", () => {
		expect(encodeHeaderValue("us-west1")).toBe("us-west1");
		expect(encodeHeaderValue("Hello, 世界")).toBe("=?base64?SGVsbG8sIOS4lueVjA==?=");
		expect(encodeHeaderValue(" padded ")).toBe("=?base64?IHBhZGRlZCA=?=");
		expect(encodeHeaderValue("line1\nline2")).toBe("=?base64?bGluZTEKbGluZTI=?=");
		expect(encodeHeaderValue("=?base64?literal?=")).toBe("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=");
		expect(encodeHeaderValue(42)).toBe("42");
		expect(encodeHeaderValue(false)).toBe("false");
	});

	it("mirrors the method and name", () => {
		expect(standardHeaders("2026-07-28", "tools/call", { name: "get_weather" })).toEqual({
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": "tools/call",
			"mcp-name": "get_weather",
		});
		expect(standardHeaders("2026-07-28", "resources/read", { uri: "file:///a b" })["mcp-name"]).toBe("file:///a b");
		expect(standardHeaders("2026-07-28", "resources/read", { uri: "file:///café" })["mcp-name"]).toBe(encodeHeaderValue("file:///café"));
		expect(encodeHeaderValue("file:///café")).toMatch(/^=\?base64\?.+\?=$/);
		expect(standardHeaders("2026-07-28", "tools/list", {})["mcp-name"]).toBeUndefined();
	});

	it("validates x-mcp-header annotations and extracts values by property path", () => {
		const schema = {
			type: "object",
			properties: {
				region: { type: "string", "x-mcp-header": "Region" },
				opts: { type: "object", properties: { dry: { type: "boolean", "x-mcp-header": "Dry-Run" } } },
				query: { type: "string" },
			},
		};
		const parsed = headerParams(schema);
		expect("params" in parsed && parsed.params).toEqual([
			{ header: "Region", path: ["region"] },
			{ header: "Dry-Run", path: ["opts", "dry"] },
		]);
		if (!("params" in parsed)) throw new Error("expected params");
		expect(paramHeaders(parsed.params, { region: "eu", opts: { dry: true } })).toEqual({ "mcp-param-region": "eu", "mcp-param-dry-run": "true" });
		expect(paramHeaders(parsed.params, { region: null })).toEqual({});

		const bad = (property: Record<string, unknown>) => "error" in headerParams({ type: "object", properties: { p: property } });
		expect(bad({ type: "number", "x-mcp-header": "N" })).toBe(true);
		expect(bad({ type: "string", "x-mcp-header": "bad header" })).toBe(true);
		expect(bad({ type: "array", items: { type: "string", "x-mcp-header": "Item" } })).toBe(true);
		expect(bad({ anyOf: [{ type: "string", "x-mcp-header": "A" }] })).toBe(true);
		expect("error" in headerParams({ type: "object", properties: { a: { type: "string", "x-mcp-header": "X" }, b: { type: "string", "x-mcp-header": "x" } } })).toBe(true);
	});
});

describe("McpClient negotiation (in memory)", () => {
	it("speaks modern after server/discover: no initialize, the envelope on every request", async () => {
		const { client: transport, seen } = await memoryServer({
			"server/discover": () => DISCOVER,
			"tools/list": () => ({ resultType: "complete", tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "public" }),
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		const result = await client.connect(transport);
		expect(result).toMatchObject({ era: "modern", protocolVersion: MODERN_PROTOCOL_VERSION, instructions: "Use modern tools." });
		expect(client.era).toBe("modern");
		expect(client.serverInfo).toEqual({ name: "modern-server", version: "3.0.0" });
		expect((await client.listTools()).map((t) => t.name)).toEqual(["echo"]);
		expect(methods(seen)).toEqual(["server/discover", "tools/list"]);
		for (const message of seen) {
			expect(meta(message)).toMatchObject({
				[META_KEYS.protocolVersion]: MODERN_PROTOCOL_VERSION,
				[META_KEYS.clientInfo]: { name: "c", version: "1" },
				[META_KEYS.clientCapabilities]: {},
			});
		}
		await client.close();
	});

	it("falls back to initialize when the probe gets a legacy error", async () => {
		const { client: transport, seen } = await memoryServer({ initialize: () => LEGACY_INIT });
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		expect((await client.connect(transport)).era).toBe("legacy");
		expect(methods(seen)).toEqual(["server/discover", "initialize", "notifications/initialized"]);
		await client.close();
	});

	it("falls back after a silent probe and drops its late reply quietly", async () => {
		let late: (() => void) | undefined;
		const { client: transport } = await memoryServer({
			"server/discover": () => new Promise((resolve) => (late = () => resolve({ tools: [] }))).then(() => ({ no: "discover" })),
			initialize: () => LEGACY_INIT,
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", probeTimeoutMs: 20 });
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		expect((await client.connect(transport)).era).toBe("legacy");
		late?.();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(errors).toEqual([]);
		await client.close();
	});

	it("retries the probe with a version from an UnsupportedProtocolVersionError", async () => {
		const asked: unknown[] = [];
		const { client: transport } = await memoryServer({
			"server/discover": (request) => {
				const version = meta(request)?.[META_KEYS.protocolVersion];
				asked.push(version);
				if (version !== MODERN_PROTOCOL_VERSION) throw new McpError(-32022, "Unsupported", { supported: [MODERN_PROTOCOL_VERSION], requested: version });
				return DISCOVER;
			},
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: { modern: "2027-01-01" } });
		expect((await client.connect(transport)).era).toBe("modern");
		expect(asked).toEqual(["2027-01-01", MODERN_PROTOCOL_VERSION]);
		await client.close();
	});
});

describe("McpClient multi round-trip requests", () => {
	it("fulfils elicitation input, then retries with a new id, the answers, and the same requestState", async () => {
		const calls: JsonRpcRequest[] = [];
		const { client: transport } = await memoryServer({
			"server/discover": () => DISCOVER,
			"tools/call": (request) => {
				calls.push(request);
				const params = request.params as Record<string, unknown>;
				if (!params.inputResponses) {
					return {
						resultType: "input_required",
						inputRequests: {
							confirm: { method: "elicitation/create", params: { mode: "form", message: "Delete it?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } } },
						},
						requestState: "opaque-1",
					};
				}
				return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(params.inputResponses) }] };
			},
		});
		const prompts: unknown[] = [];
		const client = new McpClient({
			name: "c",
			version: "1",
			negotiation: "auto",
			onElicitation: async (request, context) => {
				prompts.push({ message: request.message, era: context.era });
				return { action: "accept", content: { ok: true } };
			},
		});
		await client.connect(transport);
		const result = await client.callTool("delete", { id: 7 });
		expect(prompts).toEqual([{ message: "Delete it?", era: "modern" }]);
		expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ confirm: { action: "accept", content: { ok: true } } }) }]);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.id).not.toBe(calls[1]?.id);
		expect(calls[1]?.params).toMatchObject({ name: "delete", arguments: { id: 7 }, requestState: "opaque-1" });
		expect(meta(calls[1] as JsonRpcMessage)?.[META_KEYS.clientCapabilities]).toEqual({ elicitation: { form: {} } });
		await client.close();
	});

	it("retries a state-only result without a requestState it was not given, and caps the rounds", async () => {
		let round = 0;
		const { client: transport } = await memoryServer({
			"server/discover": () => DISCOVER,
			"tools/call": (request) => {
				round++;
				const params = request.params as Record<string, unknown>;
				if (round === 1) return { resultType: "input_required", requestState: "s" };
				// Echo the state of the latest result only, and none when it carried none.
				expect(params.requestState).toBe(round === 2 ? "s" : undefined);
				return { resultType: "input_required", inputRequests: { r: { method: "roots/list" } } };
			},
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", maxInputRounds: 3, roots: [{ uri: "file:///w" }] });
		await client.connect(transport);
		await expect(client.callTool("loop")).rejects.toThrow(/after 3 rounds/);
		expect(round).toBe(4);
		await client.close();
	});

	it("answers 2025 elicitation/create requests with the same handler", async () => {
		const pair = createInMemoryTransportPair();
		await pair.server.start();
		const answers: unknown[] = [];
		pair.server.onMessage((message) => {
			if ("method" in message && message.method === "initialize" && "id" in message) {
				void pair.server.send({ jsonrpc: "2.0", id: message.id, result: LEGACY_INIT });
			}
			if ("method" in message && message.method === "notifications/initialized") {
				void pair.server.send({ jsonrpc: "2.0", id: "e1", method: "elicitation/create", params: { message: "Name?", requestedSchema: { type: "object" } } });
			}
			if (!("method" in message) && "id" in message && message.id === "e1") answers.push(message);
		});
		const client = new McpClient({ name: "c", version: "1", onElicitation: async (_r, ctx) => ({ action: ctx.era === "legacy" ? "decline" : "accept" }) });
		await client.connect(pair.client);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(answers).toEqual([{ jsonrpc: "2.0", id: "e1", result: { action: "decline" } }]);
		await client.close();
	});
});

interface Recorded {
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

async function httpServer(
	handle: (body: Record<string, unknown>, response: ServerResponse, request: IncomingMessage) => void | Promise<void>,
): Promise<{ url: string; recorded: Recorded[] }> {
	const recorded: Recorded[] = [];
	const origin = await listen(async (request, response) => {
		if (request.method !== "POST") {
			response.statusCode = 405;
			response.end();
			return;
		}
		const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
		recorded.push({ headers: request.headers, body });
		await handle(body, response, request);
	});
	return { url: `${origin}/mcp`, recorded };
}

function json(response: ServerResponse, status: number, body: unknown): void {
	response.statusCode = status;
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify(body));
}

describe("StreamableHttpTransport in the modern era", () => {
	it("sends metadata headers and no session, and leaves out tools with invalid header annotations", async () => {
		const { url, recorded } = await httpServer((body, response) => {
			const id = body.id;
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id, result: DISCOVER });
			if (body.method === "tools/list") {
				return json(response, 200, {
					jsonrpc: "2.0",
					id,
					result: {
						resultType: "complete",
						tools: [
							{ name: "sql", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } },
							{ name: "broken", inputSchema: { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } } },
						],
					},
				});
			}
			return json(response, 200, { jsonrpc: "2.0", id, result: { resultType: "complete", content: [] } });
		});
		const warnings: string[] = [];
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", onWarning: (w) => warnings.push(w) });
		await client.connect(new StreamableHttpTransport({ url }));
		expect((await client.listTools()).map((t) => t.name)).toEqual(["sql"]);
		expect(warnings).toEqual([expect.stringContaining("broken")]);
		await client.callTool("sql", { region: "eu-west" });
		await client.close();

		const call = recorded.at(-1);
		expect(call?.headers).toMatchObject({
			"mcp-protocol-version": MODERN_PROTOCOL_VERSION,
			"mcp-method": "tools/call",
			"mcp-name": "sql",
			"mcp-param-region": "eu-west",
		});
		for (const { headers } of recorded) expect(headers["mcp-session-id"]).toBeUndefined();
		expect(recorded.map((r) => r.body.method)).toEqual(["server/discover", "tools/list", "tools/call"]);
	});

	it("falls back to the 2025 handshake and session on a legacy server's 400", async () => {
		const { url, recorded } = await httpServer((body, response) => {
			if (body.method === "server/discover") {
				return json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: Server not initialized" } });
			}
			if (body.method === "initialize") {
				response.setHeader("mcp-session-id", "s-1");
				return json(response, 200, { jsonrpc: "2.0", id: body.id, result: LEGACY_INIT });
			}
			if (!("id" in body)) {
				response.statusCode = 202;
				return void response.end();
			}
			return json(response, 200, { jsonrpc: "2.0", id: body.id, result: { tools: [] } });
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		expect((await client.connect(new StreamableHttpTransport({ url, openGetStream: false }))).era).toBe("legacy");
		await client.listTools();
		await client.close();
		expect(recorded.map((r) => r.body.method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
		expect(recorded.at(-1)?.headers["mcp-session-id"]).toBe("s-1");
		expect(recorded.at(-1)?.headers["mcp-method"]).toBeUndefined();
	});

	it("delivers modern protocol errors from 400 bodies as JSON-RPC errors", async () => {
		const { url } = await httpServer((body, response) => {
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			return json(response, 400, { jsonrpc: "2.0", id: body.id, error: { code: -32021, message: "Missing capability", data: { requiredCapabilities: { elicitation: {} } } } });
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url }));
		await expect(client.callTool("x")).rejects.toMatchObject({ code: -32021 });
		await client.close();
	});

	it("re-issues a read whose stream broke, but not an unannotated tool call", async () => {
		let lists = 0;
		const { url } = await httpServer((body, response) => {
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			response.setHeader("content-type", "text/event-stream");
			if (body.method === "tools/list" && ++lists > 1) {
				response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", tools: [] } })}\n\n`);
				return;
			}
			// Break the stream before any response.
			response.end(": keep-alive\n\n");
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url }));
		expect(await client.listTools()).toEqual([]);
		expect(lists).toBe(2);
		await expect(client.callTool("pay")).rejects.toMatchObject({ data: { streamBroken: true } });
		await client.close();
	});

	it("cancels a modern request by closing its response stream", async () => {
		let closed = false;
		const { url } = await httpServer((body, response) => {
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			response.setHeader("content-type", "text/event-stream");
			response.write(": started\n\n");
			response.on("close", () => (closed = true));
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url }));
		const controller = new AbortController();
		const call = client.callTool("slow", {}, { signal: controller.signal });
		await new Promise((resolve) => setTimeout(resolve, 50));
		controller.abort();
		await expect(call).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(closed).toBe(true);
		await client.close();
	});
});

describe("StdioTransport negotiation", () => {
	const fixture = fileURLToPath(new URL("./fixtures/era-stdio-server.mjs", import.meta.url));
	const connect = (personality: string, negotiation: "auto" | "legacy" = "auto") => {
		const client = new McpClient({ name: "c", version: "1", negotiation, probeTimeoutMs: 1_000 });
		return { client, connected: client.connect(new StdioTransport({ command: process.execPath, args: [fixture, personality] })) };
	};

	it("connects to a modern stdio server", async () => {
		const { client, connected } = connect("modern");
		expect((await connected).era).toBe("modern");
		expect((await client.listTools()).map((t) => t.name)).toEqual(["echo"]);
		await client.close();
	});

	it("falls back on a legacy stdio server that answers -32601", async () => {
		const { client, connected } = connect("legacy");
		expect((await connected).era).toBe("legacy");
		await client.close();
	});

	it("reports a server that exits on the probe, which then connects as legacy", async () => {
		const first = connect("exits");
		await expect(first.connected).rejects.toBeInstanceOf(McpProbeClosedError);
		const second = connect("exits", "legacy");
		expect((await second.connected).era).toBe("legacy");
		await second.client.close();
	});
});

describe("subscriptions and cache hints", () => {
	it("listens for list changes over a modern stream, and cancels it on stdio-style transports", async () => {
		const pair = createInMemoryTransportPair();
		await pair.server.start();
		const seen: JsonRpcMessage[] = [];
		pair.server.onMessage((message) => {
			seen.push(message);
			if (!("id" in message) || !("method" in message)) return;
			const { id, method } = message as JsonRpcRequest;
			if (method === "server/discover") void pair.server.send({ jsonrpc: "2.0", id, result: DISCOVER });
			if (method === "tools/list") {
				void pair.server.send({ jsonrpc: "2.0", id, result: { resultType: "complete", tools: [], ttlMs: 30_000, cacheScope: "private" } });
			}
			if (method === "subscriptions/listen") {
				const _meta = { [META_KEYS.subscriptionId]: id };
				void pair.server.send({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta, notifications: { toolsListChanged: true } } });
				void pair.server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta } });
			}
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(pair.client);
		await client.listTools();
		expect(client.cacheHints("tools/list")).toMatchObject({ ttlMs: 30_000, cacheScope: "private" });

		const changes: unknown[] = [];
		client.onNotification("notifications/tools/list_changed", (params) => changes.push(params));
		const subscription = client.listen({ toolsListChanged: true, promptsListChanged: true });
		expect(await subscription.acknowledged).toEqual({ toolsListChanged: true });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(changes).toHaveLength(1);
		subscription.close();
		await expect(subscription.done).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const listenId = (seen.find((m) => "method" in m && m.method === "subscriptions/listen") as JsonRpcRequest).id;
		expect(seen.some((m) => "method" in m && m.method === "notifications/cancelled" && (m.params as { requestId: unknown }).requestId === listenId)).toBe(true);
		await client.close();
	});

	it("listens over Streamable HTTP and closes the stream to cancel", async () => {
		let streamClosed = false;
		const { url } = await httpServer((body, response) => {
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			response.setHeader("content-type", "text/event-stream");
			const _meta = { [META_KEYS.subscriptionId]: body.id };
			response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta, notifications: { toolsListChanged: true } } })}\n\n`);
			response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta } })}\n\n`);
			response.on("close", () => (streamClosed = true));
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url }));
		let changed = 0;
		client.onNotification("notifications/tools/list_changed", () => changed++);
		const subscription = client.listen({ toolsListChanged: true });
		expect(await subscription.acknowledged).toEqual({ toolsListChanged: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(changed).toBe(1);
		subscription.close();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(streamClosed).toBe(true);
		await client.close();
	});

	it("reports what a legacy server's capabilities promise, without sending anything", async () => {
		const { client: transport, seen } = await memoryServer({ initialize: () => ({ ...LEGACY_INIT, capabilities: { tools: { listChanged: true } } }) });
		const client = new McpClient({ name: "c", version: "1" });
		await client.connect(transport);
		expect(await client.listen({ toolsListChanged: true, promptsListChanged: true }).acknowledged).toEqual({ toolsListChanged: true });
		expect(methods(seen)).toEqual(["initialize", "notifications/initialized"]);
		await client.close();
	});
});

/** A modern in-memory server that acknowledges every listen and can cancel it later (stdio teardown). */
async function listeningServer(extra: Record<string, Handler> = {}) {
	const pair = createInMemoryTransportPair();
	await pair.server.start();
	const listens: JsonRpcRequest[] = [];
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		if (request.method === "server/discover") void pair.server.send({ jsonrpc: "2.0", id: request.id, result: DISCOVER });
		else if (request.method === "subscriptions/listen") {
			listens.push(request);
			const _meta = { [META_KEYS.subscriptionId]: request.id };
			void pair.server.send({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta, notifications: { toolsListChanged: true } } });
		} else if (extra[request.method]) {
			void Promise.resolve(extra[request.method]?.(request)).then((result) => pair.server.send({ jsonrpc: "2.0", id: request.id, result }));
		}
	});
	return { pair, listens };
}

describe("review regressions", () => {
	it("keeps later subscriptions and user listeners after an earlier subscription ends", async () => {
		const { pair } = await listeningServer();
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(pair.client);
		let userAcks = 0;
		const a = client.listen({ toolsListChanged: true });
		await a.acknowledged;
		a.close();
		await a.done.catch(() => {});
		client.onNotification("notifications/subscriptions/acknowledged", () => userAcks++);
		const b = client.listen({ toolsListChanged: true });
		expect(await b.acknowledged).toEqual({ toolsListChanged: true });
		expect(userAcks).toBe(1);
		await client.close();
	});

	it("settles a subscription the server ends with notifications/cancelled", async () => {
		const { pair, listens } = await listeningServer();
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(pair.client);
		const subscription = client.listen({ toolsListChanged: true });
		await subscription.acknowledged;
		await pair.server.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: listens[0]?.id, reason: "shutting down" } });
		await expect(subscription.done).rejects.toMatchObject({ data: { serverCancelled: true } });
		await client.close();
	});

	it("does not read an HTTP outage or a broken probe stream as a legacy server", async () => {
		for (const mode of ["503", "broken"]) {
			const { url, recorded } = await httpServer((body, response) => {
				if (mode === "503") return json(response, 503, { jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Overloaded" } });
				response.setHeader("content-type", "text/event-stream");
				response.end(": dropped\n\n");
			});
			const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
			await expect(client.connect(new StreamableHttpTransport({ url }))).rejects.toBeTruthy();
			expect(recorded.map((r) => r.body.method)).toEqual(["server/discover"]);
		}
	});

	it("ignores a session id on the probe response of a modern server", async () => {
		const deletes: string[] = [];
		const origin = await listen(async (request, response) => {
			if (request.method === "DELETE") {
				deletes.push(String(request.headers["mcp-session-id"]));
				response.statusCode = 405;
				return void response.end();
			}
			const body = JSON.parse(await readBody(request));
			response.setHeader("mcp-session-id", "sess-1");
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			expect(request.headers["mcp-session-id"]).toBeUndefined();
			return json(response, 200, { jsonrpc: "2.0", id: body.id, result: { resultType: "complete", tools: [] } });
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${origin}/mcp` }));
		await client.listTools();
		await client.close();
		expect(deletes).toEqual([]);
	});

	it("answers modern input requests with handlers set through setRequestHandler", async () => {
		let round = 0;
		const { pair } = await listeningServer({
			"tools/call": (request) => {
				round++;
				const params = request.params as Record<string, unknown>;
				if (round === 1) return { resultType: "input_required", inputRequests: { s: { method: "sampling/createMessage", params: { messages: [], maxTokens: 5 } } } };
				return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(params.inputResponses) }] };
			},
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", capabilities: { sampling: {} } });
		client.setRequestHandler("sampling/createMessage", () => ({ role: "assistant", content: { type: "text", text: "hi" }, model: "m" }));
		await client.connect(pair.client);
		const result = await client.callTool("ask");
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining('"model":"m"') });
		await client.close();
	});

	it("does not re-issue custom methods after a broken stream, and drops stale cache hints on list_changed", async () => {
		let customs = 0;
		const { url } = await httpServer((body, response) => {
			if (body.method === "server/discover") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: DISCOVER });
			if (body.method === "tools/list") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: { resultType: "complete", tools: [], ttlMs: 60_000, cacheScope: "public" } });
			customs++;
			response.setHeader("content-type", "text/event-stream");
			response.end(": dropped\n\n");
		});
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url }));
		await expect(client.request("tasks/update", { taskId: "t" })).rejects.toMatchObject({ data: { streamBroken: true } });
		expect(customs).toBe(1);
		await client.listTools();
		expect(client.cacheHints("tools/list")?.ttlMs).toBe(60_000);
		(client as unknown as { handleNotification(m: string, p: unknown): void }).handleNotification("notifications/tools/list_changed", {});
		expect(client.cacheHints("tools/list")).toBeUndefined();
		await client.close();
	});

	it("returns the full initialize result in the legacy era, with era set last", async () => {
		const { client: transport } = await memoryServer({ initialize: () => ({ ...LEGACY_INIT, era: "modern", _meta: { x: 1 } }) });
		const client = new McpClient({ name: "c", version: "1" });
		const result = await client.connect(transport);
		expect(result.era).toBe("legacy");
		expect(result).toMatchObject({ serverInfo: LEGACY_INIT.serverInfo, _meta: { x: 1 } });
		await client.close();
	});
});

describe("Tasks extension (Plugboard fork)", () => {
	const TASK = { createdAt: "2026-11-03T10:00:00Z", lastUpdatedAt: "2026-11-03T10:00:00Z", ttlMs: 60_000, pollIntervalMs: 1 };
	const discover = { ...DISCOVER, capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } };
	const connect = async (handlers: Record<string, Handler>, options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) => {
		const { client: transport, seen } = await memoryServer({ "server/discover": () => discover, ...handlers });
		const client = new McpClient({ name: "t", version: "1", negotiation: "auto", tasks: true, ...options });
		await client.connect(transport);
		return { client, seen };
	};

	it("declares the extension on every request when asked to", async () => {
		const { client, seen } = await connect({ "tools/call": () => ({ resultType: "complete", content: [] }) });
		await client.callTool("x", {});
		const call = seen.find((m) => "method" in m && m.method === "tools/call") as JsonRpcMessage;
		expect((meta(call)?.[META_KEYS.clientCapabilities] as { extensions?: unknown }).extensions).toEqual({ "io.modelcontextprotocol/tasks": {} });
		await client.close();
	});

	it("follows a task through a question to its result, answering each question once", async () => {
		let polls = 0;
		const updates: unknown[] = [];
		const states: string[] = [];
		const { client } = await connect(
			{
				"tools/call": () => ({ resultType: "task", taskId: "t1", status: "working", ...TASK }),
				"tasks/get": () => {
					polls++;
					if (polls === 1) return { resultType: "complete", taskId: "t1", status: "input_required", ...TASK, inputRequests: { ok: { method: "elicitation/create", params: { message: "Go?", requestedSchema: { type: "object", properties: {} } } } } };
					// Still asking (the update is eventually consistent): the same key is not asked again.
					if (polls === 2) return { resultType: "complete", taskId: "t1", status: "input_required", ...TASK, inputRequests: { ok: { method: "elicitation/create", params: { message: "Go?", requestedSchema: { type: "object", properties: {} } } } } };
					return { resultType: "complete", taskId: "t1", status: "completed", ...TASK, result: { content: [{ type: "text", text: "done" }], isError: false } };
				},
				"tasks/update": (request) => {
					updates.push((request.params as { inputResponses?: unknown } | undefined)?.inputResponses);
					return { resultType: "complete" };
				},
			},
			{ onElicitation: async () => ({ action: "accept" }) },
		);
		const result = await client.callTool("x", {}, { onTask: (task) => states.push(task.status) });
		expect(result.content).toEqual([{ type: "text", text: "done" }]);
		expect(updates).toEqual([{ ok: { action: "accept" } }]);
		expect(states).toEqual(["working", "input_required", "input_required", "completed"]);
		await client.close();
	});

	it("turns a failed task into its JSON-RPC error", async () => {
		const { client } = await connect({
			"tools/call": () => ({ resultType: "task", taskId: "t2", status: "working", ...TASK }),
			"tasks/get": () => ({ resultType: "complete", taskId: "t2", status: "failed", ...TASK, error: { code: -32603, message: "disk full" } }),
		});
		await expect(client.callTool("x", {})).rejects.toMatchObject({ code: -32603, message: "disk full" });
		await client.close();
	});

	it("cancels the task when the call is aborted", async () => {
		const controller = new AbortController();
		const { client, seen } = await connect({
			"tools/call": () => ({ resultType: "task", taskId: "t3", status: "working", ...TASK, pollIntervalMs: 50 }),
			"tasks/get": () => {
				controller.abort();
				return { resultType: "complete", taskId: "t3", status: "working", ...TASK, pollIntervalMs: 50 };
			},
			"tasks/cancel": () => ({ resultType: "complete" }),
		});
		await expect(client.callTool("x", {}, { signal: controller.signal })).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 20));
		const cancel = seen.find((m) => "method" in m && m.method === "tasks/cancel") as JsonRpcRequest | undefined;
		expect(cancel?.params).toMatchObject({ taskId: "t3" });
		await client.close();
	});

	it("sends task ids as Mcp-Name", () => {
		expect(standardHeaders(MODERN_PROTOCOL_VERSION, "tasks/get", { taskId: "t 1" })["mcp-name"]).toBe(encodeHeaderValue("t 1"));
	});
});

describe("per-request elicitation (Plugboard fork)", () => {
	it("answers a request's input_required with that request's own handler", async () => {
		const { client: transport } = await memoryServer({
			"server/discover": () => DISCOVER,
			"tools/call": (request) => {
				const answers = (request.params as { inputResponses?: Record<string, { action: string }> }).inputResponses;
				if (answers) return { resultType: "complete", content: [{ type: "text", text: answers.q?.action ?? "none" }] };
				return { resultType: "input_required", inputRequests: { q: { method: "elicitation/create", params: { message: "?", requestedSchema: { type: "object", properties: {} } } } }, requestState: "s" };
			},
		});
		const client = new McpClient({ name: "t", version: "1", negotiation: "auto", onElicitation: async () => ({ action: "decline" }) });
		await client.connect(transport);
		const own = await client.callTool("x", {}, { onElicitation: async () => ({ action: "accept" }) });
		expect(own.content).toEqual([{ type: "text", text: "accept" }]);
		const shared = await client.callTool("x", {});
		expect(shared.content).toEqual([{ type: "text", text: "decline" }]);
		await client.close();
	});
});

describe("a connection reset under a request (Plugboard fork)", () => {
	/** A modern HTTP server that drops the connection the first time it sees each listed method. */
	async function flakyServer(dropOnce: string[]) {
		const dropped = new Set<string>();
		const seen: string[] = [];
		const origin = await listen(async (request, response) => {
			const message = JSON.parse(await readBody(request)) as JsonRpcRequest;
			seen.push(message.method);
			if (dropOnce.includes(message.method) && !dropped.has(message.method)) {
				dropped.add(message.method);
				request.socket.destroy();
				return;
			}
			const results: Record<string, unknown> = {
				"server/discover": DISCOVER,
				"tools/list": { resultType: "complete", tools: [{ name: "write", inputSchema: { type: "object" } }, { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] },
				"tools/call": { resultType: "complete", content: [{ type: "text", text: "ok" }] },
			};
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] ?? {} }));
		});
		return { origin, seen };
	}

	it("retries a request that is safe to repeat", async () => {
		const { origin, seen } = await flakyServer(["tools/list"]);
		const client = new McpClient({ name: "t", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${origin}/mcp` }));
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["write", "read"]);
		expect(seen.filter((method) => method === "tools/list")).toHaveLength(2);
		await client.close();
	});

	it("never repeats a call that may have changed something, but does a read-only one", async () => {
		const { origin, seen } = await flakyServer(["tools/call"]);
		const client = new McpClient({ name: "t", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${origin}/mcp` }));
		await client.listTools();
		await expect(client.callTool("write", {})).rejects.toThrow();
		expect(seen.filter((method) => method === "tools/call")).toHaveLength(1);
		expect((await client.callTool("read", {})).content).toEqual([{ type: "text", text: "ok" }]);
		await client.close();
	});
});

describe("hardening (Plugboard fork)", () => {
	const ok = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
	const LIST = { tools: [{ name: "t", inputSchema: { type: "object" } }] };

	it("follows a redirect within the server's origin, keeping the POST", async () => {
		const origin = await listen(async (request, response) => {
			const message = JSON.parse(await readBody(request)) as JsonRpcRequest;
			if (request.url === "/old") {
				response.statusCode = 302;
				response.setHeader("location", "/new");
				return void response.end();
			}
			response.setHeader("content-type", "application/json");
			if (message.method === "initialize") response.setHeader("mcp-session-id", "s");
			if (!("id" in message)) {
				response.statusCode = 202;
				return void response.end();
			}
			const results: Record<string, unknown> = { initialize: LEGACY_INIT, "tools/list": LIST };
			response.end(ok(message.id, results[message.method] ?? {}));
		});
		const client = new McpClient({ name: "t", version: "1" });
		await client.connect(new StreamableHttpTransport({ url: `${origin}/old` }));
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["t"]);
		await client.close();
	});

	it("refuses to follow a server to another origin with the request's credentials", async () => {
		const elsewhere = await listen(async (_request, response) => void response.end("{}"));
		const origin = await listen(async (_request, response) => {
			response.statusCode = 307;
			response.setHeader("location", `${elsewhere}/mcp`);
			response.end();
		});
		const client = new McpClient({ name: "t", version: "1" });
		await expect(client.connect(new StreamableHttpTransport({ url: `${origin}/mcp`, headers: { authorization: "Bearer secret" } }))).rejects.toThrow(`moved to ${elsewhere}/mcp`);
	});

	it("waits out a short Retry-After once for a request that is safe to repeat", async () => {
		let lists = 0;
		const origin = await listen(async (request, response) => {
			const message = JSON.parse(await readBody(request)) as JsonRpcRequest;
			if (message.method === "server/discover") return void response.writeHead(200, { "content-type": "application/json" }).end(ok(message.id, DISCOVER));
			if (message.method === "tools/list" && ++lists === 1) return void response.writeHead(429, { "retry-after": "0.2" }).end("slow down");
			response.writeHead(200, { "content-type": "application/json" }).end(ok(message.id, { resultType: "complete", ...LIST }));
		});
		const client = new McpClient({ name: "t", version: "1", negotiation: "auto" });
		await client.connect(new StreamableHttpTransport({ url: `${origin}/mcp` }));
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["t"]);
		expect(lists).toBe(2);
		await client.close();
	});

	it("fails the request whose reply is over the size cap at once, not at its timeout", async () => {
		const fixture = fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url));
		const client = new McpClient({ name: "t", version: "1", requestTimeoutMs: 20_000 });
		await client.connect(new StdioTransport({ command: process.execPath, args: [fixture], maxMessageBytes: 2_000 }));
		const started = Date.now();
		await expect(client.callTool("echo", { text: "x".repeat(10_000) })).rejects.toThrow("reply was over");
		expect(Date.now() - started).toBeLessThan(5_000);
		expect((await client.callTool("echo", { text: "small" })).content).toEqual([{ type: "text", text: "small" }]);
		await client.close();
	});

	it("doesn't count the time a 2025 server's question waits for the user against the request", async () => {
		const pair = createInMemoryTransportPair();
		pair.server.onMessage((message) => {
			if (!("method" in message) || !("id" in message)) {
				// The client's answer to our question: now answer the call.
				if ("result" in message && message.id === "ask") void pair.server.send({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "answered" }] } });
				return;
			}
			const request = message as JsonRpcRequest;
			if (request.method === "initialize") void pair.server.send({ jsonrpc: "2.0", id: request.id, result: LEGACY_INIT });
			if (request.method === "tools/call") void pair.server.send({ jsonrpc: "2.0", id: "ask", method: "elicitation/create", params: { message: "?", requestedSchema: { type: "object", properties: {} } } });
		});
		await pair.server.start();
		const client = new McpClient({
			name: "t",
			version: "1",
			requestTimeoutMs: 150,
			onElicitation: async () => {
				await new Promise((resolve) => setTimeout(resolve, 400));
				return { action: "accept" };
			},
		});
		await client.connect(pair.client);
		expect((await client.callTool("x", {})).content).toEqual([{ type: "text", text: "answered" }]);
		await client.close();
	});
});

describe("Skills extension", () => {
	const sha = (c: string) => `sha256:${c.repeat(64)}`;
	const entry = (name: string, files: unknown = [{ uri: `skill://${name}/SKILL.md`, digest: sha("a"), size: 10 }]) => ({
		uri: `skill://${name}/SKILL.md`,
		frontmatter: { name, description: `${name} things` },
		resources: files,
	});

	it("declares client extensions, reads the server's, and lists, gets, and reads directories", async () => {
		const { client: transport, seen } = await memoryServer({
			"server/discover": () => ({ ...DISCOVER, capabilities: { resources: {}, extensions: { [SKILLS_EXTENSION]: { directoryRead: true } } } }),
			"skills/list": (request) =>
				(request.params as { cursor?: string }).cursor === "2"
					? { resultType: "complete", skills: [entry("pdf", "dynamic")] }
					: { resultType: "complete", skills: [entry("git"), { uri: "skill://bad/SKILL.md", frontmatter: { name: "bad" }, resources: [] }, entry("odd", "maybe")], nextCursor: "2" },
			"skills/get": (request) => ({ resultType: "complete", skill: entry(String((request.params as { uri: string }).uri).split("/")[2] ?? "") }),
			"resources/directory/read": (request) =>
				(request.params as { cursor?: string }).cursor
					? { resultType: "complete", resources: [{ uri: "skill://pdf/templates/b.md", name: "b.md" }] }
					: { resultType: "complete", resources: [{ uri: "skill://pdf/templates/a.md" }], nextCursor: "x" },
		});
		const warnings: string[] = [];
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", extensions: { [SKILLS_EXTENSION]: {} }, onWarning: (w) => warnings.push(w) });
		await client.connect(transport);
		expect(meta(seen[0] as JsonRpcMessage)?.[META_KEYS.clientCapabilities]).toEqual({ extensions: { [SKILLS_EXTENSION]: {} } });
		expect(client.serverExtension(SKILLS_EXTENSION)).toEqual({ directoryRead: true });
		expect(client.serverExtension("io.modelcontextprotocol/events")).toBeUndefined();
		expect((await client.listSkills()).map((s) => s.uri)).toEqual(["skill://git/SKILL.md", "skill://pdf/SKILL.md"]);
		expect(warnings).toHaveLength(2);
		expect((await client.getSkill("skill://git/SKILL.md")).frontmatter.name).toBe("git");
		expect((await client.readDirectory("skill://pdf/templates")).map((r) => r.name)).toEqual(["skill://pdf/templates/a.md", "b.md"]);
		await client.close();
	});

	it("says why an entry can't be loaded", () => {
		const ok = entry("git") as SkillEntry;
		expect(skillEntryProblem(ok)).toBeUndefined();
		expect(skillEntryProblem({ ...ok, frontmatter: { name: "other", description: "" } })).toContain("its name is “other”");
		expect(skillEntryProblem({ ...ok, uri: "skill://git/README.md" })).toContain("SKILL.md");
		expect(skillEntryProblem({ ...ok, resources: [{ uri: "skill://gitx/SKILL.md", digest: sha("a"), size: 1 }] })).toContain("outside");
		expect(skillEntryProblem({ ...ok, resources: [{ uri: "skill://git/a.md", digest: sha("a"), size: 1 }] })).toContain("leaves out SKILL.md");
		expect(skillEntryProblem({ ...ok, resources: [...(ok.resources as SkillFile[]), { uri: "skill://git/big", digest: sha("b"), size: SKILL_MAX_BYTES }] })).toContain("16 MiB");
		expect(skillEntryProblem({ ...ok, resources: "dynamic" })).toBeUndefined();
	});
});

describe("Events extension", () => {
	const TYPES = [
		{ name: "issue.created", description: "A new issue", delivery: ["poll", "push"], inputSchema: { type: "object", properties: { team: { type: "string" } } } },
		{ name: "broken", delivery: [] },
		{ name: "deploy.finished", delivery: ["webhook"] },
	];
	const event = (id: string, cursor?: string | null) => ({ eventId: id, name: "issue.created", timestamp: "2026-12-01T00:00:00Z", data: { id }, ...(cursor === undefined ? {} : { cursor }) });

	/** A modern server with events; `stream` gets each events/stream request and a way to send it notifications. */
	async function eventServer(stream: (request: JsonRpcRequest, notify: (method: string, params: Record<string, unknown>) => Promise<void>) => void) {
		const pair = createInMemoryTransportPair();
		const seen: JsonRpcMessage[] = [];
		pair.server.onMessage((message) => {
			seen.push(message);
			if (!("id" in message) || !("method" in message)) return;
			const request = message as JsonRpcRequest;
			const reply = (result: unknown) => pair.server.send({ jsonrpc: "2.0", id: request.id, result: { resultType: "complete", ...(result as object) } });
			const params = (request.params ?? {}) as Record<string, unknown>;
			if (request.method === "server/discover") void reply({ ...DISCOVER, capabilities: { extensions: { [EVENTS_EXTENSION]: { listChanged: true } } } });
			else if (request.method === "events/list") void reply({ events: TYPES });
			else if (request.method === "events/poll") void reply(params.cursor === null ? { events: [], cursor: "c1", truncated: false, hasMore: false, nextPollMs: 5000 } : { events: [event("e1")], cursor: "c2", hasMore: true });
			else if (request.method === "events/stream") {
				const notify = (method: string, extra: Record<string, unknown>) => pair.server.send({ jsonrpc: "2.0", method, params: { ...extra, _meta: { [META_KEYS.subscriptionId]: request.id } } });
				stream(request, notify);
			}
		});
		await pair.server.start();
		const warnings: string[] = [];
		const client = new McpClient({ name: "c", version: "1", negotiation: "auto", extensions: { [EVENTS_EXTENSION]: {} }, onWarning: (w) => warnings.push(w) });
		await client.connect(pair.client);
		return { client, seen, warnings };
	}

	it("lists event types and polls, sending a null cursor to start from now", async () => {
		const { client, seen, warnings } = await eventServer(() => {});
		expect((await client.listEvents()).map((t) => t.name)).toEqual(["issue.created", "deploy.finished"]);
		expect(warnings).toHaveLength(1);
		expect(await client.pollEvents({ name: "issue.created" })).toEqual({ events: [], cursor: "c1", truncated: false, hasMore: false, nextPollMs: 5000 });
		const next = await client.pollEvents({ name: "issue.created", arguments: { team: "eng" }, cursor: "c1", maxEvents: 10 });
		expect(next).toMatchObject({ events: [{ eventId: "e1" }], cursor: "c2", truncated: false, hasMore: true });
		const polls = seen.filter((m) => "method" in m && m.method === "events/poll") as JsonRpcRequest[];
		expect(polls.map((p) => { const { _meta, ...rest } = p.params as Record<string, unknown>; return rest; })).toEqual([
			{ name: "issue.created", arguments: {}, cursor: null },
			{ name: "issue.created", arguments: { team: "eng" }, cursor: "c1", maxEvents: 10 },
		]);
		await client.close();
	});

	it("streams events to its own handlers, and cancels the stream on close", async () => {
		const { client, seen } = await eventServer((_request, notify) => {
			void (async () => {
				await notify("notifications/events/active", { cursor: "c0", truncated: false, heartbeatMs: 1000 });
				await notify("notifications/events/event", event("e1", "c1"));
				await notify("notifications/events/heartbeat", { cursor: "c5" });
				await notify("notifications/events/error", { error: { code: -32603, message: "UpstreamError" } });
			})();
		});
		const got: string[] = [];
		const stream = client.streamEvents({ name: "issue.created", cursor: null }, {
			onEvent: (e) => got.push(`event ${e.eventId} ${e.cursor}`),
			onHeartbeat: (cursor) => got.push(`beat ${cursor}`),
			onError: (error) => got.push(`error ${error.message}`),
		});
		expect(await stream.active).toEqual({ cursor: "c0", truncated: false, heartbeatMs: 1000 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(got).toEqual(["event e1 c1", "beat c5", "error UpstreamError"]);
		stream.close();
		await expect(stream.done).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(methods(seen)).toContain("notifications/cancelled");
		await client.close();
	});

	it("ends a stream the server terminates, and one that goes quiet for three heartbeats", async () => {
		let round = 0;
		const { client } = await eventServer((_request, notify) => {
			round++;
			void notify("notifications/events/active", { cursor: null, heartbeatMs: 20 }).then(() => {
				if (round === 1) return notify("notifications/events/terminated", { error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } });
			});
		});
		const terminated = client.streamEvents({ name: "issue.created" }, { onEvent: () => {} });
		await expect(terminated.done).rejects.toMatchObject({ code: -32024, data: { reason: "Access revoked", terminated: true } });
		const quiet = client.streamEvents({ name: "issue.created" }, { onEvent: () => {} });
		expect((await quiet.active).cursor).toBeNull();
		await expect(quiet.done).rejects.toMatchObject({ data: { stale: true } });
		await client.close();
	});
});
