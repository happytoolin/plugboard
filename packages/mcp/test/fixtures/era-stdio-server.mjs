// stdio MCP fixture with three personalities (argv[2]):
//   modern  answers server/discover and stateless requests (2026-07-28)
//   legacy  answers initialize; unknown methods get -32601
//   exits   exits on any request before initialize, like some legacy servers
import { createInterface } from "node:readline";

const personality = process.argv[2] ?? "legacy";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let initialized = false;

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method === "notifications/initialized") initialized = true;
		continue;
	}
	const { id, method } = message;
	if (personality === "exits" && !initialized && method !== "initialize") process.exit(1);
	if (personality === "modern") {
		if (method === "server/discover") {
			send({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
		} else if (method === "tools/list") {
			send({ jsonrpc: "2.0", id, result: { resultType: "complete", tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
		} else {
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } });
		}
		continue;
	}
	if (method === "initialize") {
		send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: personality, version: "1" } } });
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
	}
}
