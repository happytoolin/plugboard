// stdio MCP fixture for daemon tests. argv[2]: "legacy" (initialize) or "modern" (server/discover).
// Tools: echo_echo (text; its name repeats the server name on purpose), add (structured result), fail (isError).
// ECHO_META_LOG=path: append each tools/call _meta as a JSON line (trace propagation tests).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const era = process.argv[2] ?? "legacy";
// A 1×1 PNG: the server's icon, as MCP 2025-11-25 servers send in serverInfo.
const ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const complete = (result) => (era === "modern" ? { resultType: "complete", ...result } : result);
const tools = [
	{ name: "echo_echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
	{
		name: "add",
		description: "Add two numbers.",
		inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
		outputSchema: { type: "object", properties: { sum: { type: "number" } } },
		annotations: { readOnlyHint: true },
	},
	{ name: "fail", description: "Always fails.", inputSchema: { type: "object" } },
];

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	const { id, method, params } = message;
	if (method === "tools/call" && process.env.ECHO_META_LOG) appendFileSync(process.env.ECHO_META_LOG, `${JSON.stringify(params._meta ?? {})}\n`);
	const reply = (result) => send({ jsonrpc: "2.0", id, result: complete(result) });
	if (method === "server/discover" && era === "modern") {
		reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "echo", version: "1", icons: [{ src: ICON, mimeType: "image/png", sizes: ["1x1"] }] } } });
	} else if (method === "initialize" && era === "legacy") {
		reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1", icons: [{ src: ICON, mimeType: "image/png", sizes: ["1x1"] }] } });
	} else if (method === "tools/list") {
		reply({ tools, ...(era === "modern" ? { ttlMs: 60000, cacheScope: "public" } : {}) });
	} else if (method === "tools/call" && params.name === "echo_echo") {
		reply({ content: [{ type: "text", text: `echo: ${params.arguments.text}` }] });
	} else if (method === "tools/call" && params.name === "add") {
		const sum = params.arguments.a + params.arguments.b;
		reply({ content: [{ type: "text", text: String(sum) }], structuredContent: { sum } });
	} else if (method === "tools/call" && params.name === "fail") {
		reply({ content: [{ type: "text", text: "it failed" }], isError: true });
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
	}
}
