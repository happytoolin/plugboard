import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { renderDeclarations } from "@earendil-works/pi-codemode";
import { type CallToolResult, McpClient, StdioTransport, StreamableHttpTransport } from "@plugboard/mcp";
import { createSandbox } from "../codemode/sandbox.ts";
import { readAccessToken } from "../secrets/oauth-store.ts";
import { isRemote, loadSpikeServers, type SpikeServer } from "./servers.ts";

/**
 * M0 spike: connect real servers with stock pi-mcp, expose their tools to a
 * pi-codemode sandbox as `tools.<server>__<tool>`, and run one script.
 *
 *   plug spike script aws,deepwiki --list          # print declarations
 *   plug spike script aws,deepwiki [file.js | -]   # run a script
 */

/** Result order from PLAN.md §6: isError throws, then structuredContent, then JSON text, then text. */
export function unwrapResult(result: CallToolResult, tool: string): unknown {
	const text = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (result.isError) throw new Error(text || `${tool} failed`);
	if (result.structuredContent !== undefined) return result.structuredContent;
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.parse(trimmed);
		} catch {}
	}
	return text;
}

async function connect(server: SpikeServer): Promise<McpClient> {
	const client = new McpClient({ name: "plugboard-spike", version: "0.0.0" });
	if (isRemote(server)) {
		const token = await readAccessToken(server.name);
		const headers = { ...server.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
		await client.connect(new StreamableHttpTransport({ url: server.url, headers }));
	} else {
		await client.connect(new StdioTransport({ command: server.command, args: server.args, env: server.env }));
	}
	return client;
}

const DEFAULT_SCRIPT = `
const [regions, wiki] = await Promise.all([
	tools.aws__aws___list_regions({}),
	tools.deepwiki__read_wiki_structure({ repoName: "badlogic/pi-mono" }),
]);
// Real shapes (observed in M0): aws → { content: { result: Region[] } }, deepwiki → { result: string }.
const list = regions.content.result;
const topics = wiki.result.split("\\n").filter((line) => line.trim()).slice(0, 5);
text(list.length + " AWS regions; first: " + JSON.stringify(list[0]));
return { awsRegions: list.length, piMonoWikiTopics: topics };
`;

export async function scriptSpike(argv: string[]): Promise<number> {
	const names = (argv[0] ?? "aws,deepwiki").split(",");
	const servers = (await loadSpikeServers()).filter((s) => names.includes(s.name));
	const clients = new Map<string, McpClient>();
	try {
		await Promise.all(servers.map(async (s) => clients.set(s.name, await connect(s))));
		const tools: CodemodeTool[] = [];
		for (const [name, client] of clients) {
			for (const tool of await client.listTools()) {
				tools.push({
					name: `${name}__${tool.name}`,
					description: tool.description,
					inputSchema: tool.inputSchema as CodemodeTool["inputSchema"],
					outputSchema: tool.outputSchema as CodemodeTool["outputSchema"],
					execute: async (args, { signal }) =>
						unwrapResult(await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, { signal }), tool.name),
				});
			}
		}
		if (argv.includes("--list")) {
			console.log(renderDeclarations({ tools }));
			return 0;
		}
		const file = argv[1];
		const code = file === "-" ? await Bun.stdin.text() : file ? await Bun.file(file).text() : DEFAULT_SCRIPT;
		const sandbox = createSandbox({ tools, timeoutMs: 60_000 });
		const started = performance.now();
		try {
			const result = await sandbox.execute(code);
			const ms = Math.round(performance.now() - started);
			const value = result.ok ? JSON.stringify(result.value, null, 2) : `${result.error.kind}: ${result.error.message}`;
			console.log(`ok=${result.ok} ms=${ms}`);
			for (const item of result.output) if (item.type === "text") console.log(`output: ${item.text}`);
			console.log(`calls: ${result.calls.map((c) => `${c.name} ${c.status} ${Math.round(c.durationMs)}ms`).join(", ")}`);
			console.log(`value: ${value}`);
			return result.ok ? 0 : 1;
		} finally {
			await sandbox.close();
		}
	} finally {
		await Promise.all([...clients.values()].map((c) => c.close().catch(() => undefined)));
	}
}
