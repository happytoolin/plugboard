/**
 * A badly behaved Streamable HTTP MCP server (2025-11-25 only), for daemon/test/hostile.test.ts.
 * Paths pick how the whole server misbehaves: /mcp is normal, /always401, /always500, /redirect307,
 * /redirect302. On /mcp, each tool misbehaves in its own way (see TOOLS).
 */
export const HTTP_TOOLS = [
	"ok",
	"status500",
	"status429",
	"html",
	"sse_never_ends",
	"sse_ends_no_response",
	"sse_bad_json",
	"sse_open_after_reply",
	"close_mid",
	"huge_json",
	"batch",
	"never_respond",
	"error_secret_body",
] as const;

export interface HostileHttp {
	url: string;
	/** Response streams still open (sse_open_after_reply never closes its own). */
	openStreams: () => number;
	requests: () => number;
	stop: () => void;
}

const json = (value: unknown, init: ResponseInit = {}) => Response.json(value, init);

export function startHostileHttp(): HostileHttp {
	let open = 0;
	let requests = 0;
	const sse = (chunks: string[], options: { end: boolean; cutAfter?: boolean } = { end: true }) => {
		let closed = false;
		return new Response(
			new ReadableStream({
				start(controller) {
					open++;
					for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
					if (options.cutAfter) {
						open--;
						closed = true;
						controller.error(new Error("cut"));
						return;
					}
					if (options.end) {
						open--;
						closed = true;
						controller.close();
					}
				},
				cancel() {
					if (!closed) open--;
					closed = true;
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	};
	const event = (message: unknown) => `event: message\ndata: ${typeof message === "string" ? message : JSON.stringify(message)}\n\n`;

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			requests++;
			const path = new URL(request.url).pathname;
			if (path === "/always401") return new Response("no", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1:1/.well-known/oauth-protected-resource"' } });
			if (path === "/always500") return new Response("Internal error: DATABASE_URL=postgres://admin:hunter2@db/prod", { status: 500 });
			if (path === "/redirect307") return new Response(null, { status: 307, headers: { location: "/mcp" } });
			if (path === "/redirect302") return new Response(null, { status: 302, headers: { location: "/mcp" } });
			if (request.method === "GET") return new Response(null, { status: 405 });
			if (request.method === "DELETE") return new Response(null, { status: 204 });
			const message = (await request.json()) as { id?: number | string; method: string; params?: { name?: string } };
			if (message.id === undefined) return new Response(null, { status: 202 });
			const { id, method, params } = message;
			const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
			if (method === "server/discover") return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
			if (method === "initialize") return json(reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "hostile-http", version: "1" } }), { headers: { "mcp-session-id": "s1" } });
			if (method === "tools/list") return json(reply({ tools: HTTP_TOOLS.map((name) => ({ name, description: `HTTP hostile: ${name}`, inputSchema: { type: "object" } })) }));
			if (method !== "tools/call") return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
			const text = (value: string) => reply({ content: [{ type: "text", text: value }] });
			switch (params?.name) {
				case "ok":
					return json(text("http ok"));
				case "status500":
					return new Response("Traceback ... AWS_SECRET_ACCESS_KEY=AKIA-HTTP-SECRET", { status: 500 });
				case "status429":
					return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
				case "html":
					return new Response("<html><body>Login</body></html>", { headers: { "content-type": "text/html" } });
				case "sse_never_ends":
					return sse([": keepalive\n\n"], { end: false });
				case "sse_ends_no_response":
					return sse([": nothing\n\n"]);
				case "sse_bad_json":
					return sse([event("{not json"), event({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x" } }), event(text("after bad json"))]);
				case "sse_open_after_reply":
					return sse([event(text("replied, stream left open"))], { end: false });
				case "close_mid":
					return sse([event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "x", progress: 1 } }), 'event: message\ndata: {"jsonrpc":"2.0","id":'], { end: false, cutAfter: true });
				case "huge_json": {
					// 64 MB in one JSON body, over the 16 MB message cap stdio and SSE enforce.
					const pad = "h".repeat(64 * 1024 * 1024);
					return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[{"type":"text","text":"${pad}"}]}}`, { headers: { "content-type": "application/json" } });
				}
				case "batch":
					return json([{ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "a" } }, { jsonrpc: "2.0", id: 4242, result: {} }, text("batched")]);
				case "never_respond":
					return new Promise<Response>(() => {});
				case "error_secret_body":
					return new Response(JSON.stringify({ error: "invalid token sk-live-HTTP-BODY-SECRET" }), { status: 403, headers: { "content-type": "application/json" } });
				default:
					return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
			}
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, openStreams: () => open, requests: () => requests, stop: () => server.stop(true) };
}
