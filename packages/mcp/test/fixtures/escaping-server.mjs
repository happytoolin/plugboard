// Answers initialize, and starts a descendant in its own session that keeps this server's stdout and
// stderr open and ignores SIGTERM: signalling the server's process group never reaches it.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const escaped = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
	stdio: ["ignore", "inherit", "inherit"],
	detached: true,
});
escaped.unref();
console.error(`escaped ${escaped.pid}`);

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method !== "initialize") return;
	const result = {
		protocolVersion: "2025-06-18",
		capabilities: {},
		serverInfo: { name: "escaping-fixture", version: "1.0.0" },
	};
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
});
