import { Server, type ServerContext } from "@modelcontextprotocol/server";
import pkg from "../../package.json" with { type: "json" };
import type { Catalog } from "../catalog/catalog.ts";
import type { CodeRunner } from "../codemode/runner.ts";
import type { ExecutionLog } from "../codemode/log.ts";
import type { PlugConfig } from "../config/types.ts";

/**
 * The downstream MCP server agents connect to: four tools with fixed descriptions, in a fixed
 * order, so client prompt caches stay warm however the catalog changes. The server list lives in
 * the instructions. See PLAN.md §6.
 */

const EXECUTE_DESCRIPTION = `Run JavaScript that calls MCP tools, to chain calls, run them in parallel, or filter large results. Only the script's output and return value reach you; tool results stay in the sandbox.

The input is raw JavaScript, run as the body of an async function in a QuickJS sandbox: top-level await and return work. There is no network, file system, timers, or modules; the only capability is calling tools.
- \`await tools.<id>(args)\` calls a tool, for example \`await tools.linear__list_issues({ limit: 5 })\`. Find ids with the search tool, or \`await searchTools("query")\` inside the script; read their types with describe, or \`await describeTool(id)\`.
- A call resolves to the tool's structured result, or parsed JSON when the tool returns JSON text, or else its text. It rejects with an Error when the tool fails.
- Output with \`text(value)\` or \`console.log(...)\`, or \`return\` a value.
- \`store(key, value)\` and \`load(key)\` keep JSON values between scripts. This is shared scratch space, not private storage: never put secrets in it.
- Optional first line: \`// @options: {"timeout_ms": 60000, "max_output_tokens": 10000}\`. The timeout counts run time only; time waiting on tools is not counted.
- Oversized output is cut and kept under a result_ref; pass it as input_ref to a new script, which reads it as \`input\`.

Batch independent calls with Promise.all, chain dependent ones, and return only what you need.`;

export const TOOL_DEFINITIONS = [
	{
		name: "search",
		title: "Search tools",
		description:
			"Search the tools of every connected MCP server by keywords. Returns matching tool ids with a one-line summary, and TypeScript declarations for the best three. An empty query lists the servers. Use the ids with execute or call.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: 'Keywords, e.g. "list issues" or "deploy logs".' },
				server: { type: "string", description: "Only search this server." },
				limit: { type: "integer", minimum: 1, maximum: 25, description: "Most results to return (default 8)." },
			},
		},
		annotations: { title: "Search tools", readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "describe",
		title: "Describe tools",
		description:
			"TypeScript declarations for tools by id: parameters with their docs, the result type (declared, or observed from earlier calls), and the server's notes. Read these before writing a script.",
		inputSchema: {
			type: "object",
			properties: { tools: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: "Tool ids from search." } },
			required: ["tools"],
		},
		annotations: { title: "Describe tools", readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "execute",
		title: "Run a script",
		description: EXECUTE_DESCRIPTION,
		inputSchema: {
			type: "object",
			properties: {
				code: { type: "string", description: "JavaScript source: the body of an async function." },
				input_ref: { type: "string", description: "A result_ref from an earlier truncated output, readable as `input`." },
			},
			required: ["code"],
		},
		annotations: { title: "Run a script", destructiveHint: true, openWorldHint: true },
	},
	{
		name: "call",
		title: "Call one tool",
		description: "Call a single tool directly with JSON arguments and get its full result. For more than one call, or to filter a large result, use execute.",
		inputSchema: {
			type: "object",
			properties: {
				tool: { type: "string", description: "Tool id from search, e.g. linear__list_teams." },
				args: { type: "object", description: "The tool's arguments.", additionalProperties: true },
			},
			required: ["tool"],
		},
		annotations: { title: "Call one tool", destructiveHint: true, openWorldHint: true },
	},
] as const;

export interface ServerDeps {
	runner: CodeRunner;
	catalog: Catalog;
	log: ExecutionLog;
	config: () => PlugConfig;
}

/** What agents read first: which servers exist, their notes, and how to use the four tools. */
export function serverInstructions(config: PlugConfig, catalog: Catalog): string {
	const counts = new Map(catalog.servers().map((s) => [s.server, s.toolCount]));
	const lines = Object.entries(config.servers)
		.filter(([, server]) => server.enabled)
		.map(([name, server]) => `- ${name}${counts.has(name) ? ` (${counts.get(name)} tools)` : ""}${server.readOnly ? ", read-only" : ""}${server.note ? `: ${server.note}` : ""}`);
	return [
		"Plugboard is one entry point to these MCP servers:",
		...(lines.length ? lines : ["- (none configured yet; the user can add them with `plug add`)"]),
		"",
		"Tool ids look like server__tool. Find tools with search, read their types with describe, then run them with execute (a script that can make many calls and filter results) or call (one call).",
		"Follow each server's note above; it comes from the user.",
	].join("\n");
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function textResult(text: string, isError = false): { content: Content[]; isError?: boolean } {
	return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/**
 * Which agent is calling: the modern per-request client info, the legacy `initialize` info, then
 * (for stateless 2025 HTTP traffic) the name `plug mcp` relays, then the User-Agent.
 */
function clientName(server: Server, ctx: ServerContext): string {
	const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
	const info = envelope?.["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined;
	const headers = ctx.http?.req?.headers;
	const agent = headers?.get("user-agent")?.split(/[\s/]/)[0];
	return info?.name ?? server.getClientVersion()?.name ?? headers?.get("x-plugboard-client") ?? agent ?? "unknown";
}

export function createPlugboardServer(deps: ServerDeps): Server {
	const server = new Server(
		{ name: "plugboard", title: "Plugboard", version: pkg.version },
		{ capabilities: { tools: {} }, instructions: serverInstructions(deps.config(), deps.catalog) },
	);

	server.setRequestHandler("tools/list", async () => ({ tools: TOOL_DEFINITIONS.map((tool) => ({ ...tool })) as never }));

	server.setRequestHandler("tools/call", async (request, ctx) => {
		const { name } = request.params;
		const args = (request.params.arguments ?? {}) as Record<string, unknown>;
		const signal = ctx.mcpReq.signal;
		try {
			switch (name) {
				case "search":
					return textResult(
						deps.runner.search(typeof args.query === "string" ? args.query : "", {
							...(typeof args.server === "string" ? { server: args.server } : {}),
							...(typeof args.limit === "number" ? { limit: Math.min(Math.max(1, Math.floor(args.limit)), 25) } : {}),
						}),
					);
				case "describe": {
					const ids = Array.isArray(args.tools) ? args.tools.filter((id): id is string => typeof id === "string").slice(0, 20) : [];
					if (ids.length === 0) return textResult("Pass tool ids from search, e.g. describe({ tools: [\"linear__list_issues\"] }).", true);
					return textResult(deps.runner.describe(ids));
				}
				case "execute": {
					if (typeof args.code !== "string" || !args.code.trim()) return textResult("Pass the script as code.", true);
					const outcome = await deps.runner.execute(args.code, {
						client: clientName(server, ctx),
						signal,
						...(typeof args.input_ref === "string" ? { inputRef: args.input_ref } : {}),
					});
					const content: Content[] = [{ type: "text", text: outcome.text }, ...outcome.images.map((image) => ({ type: "image" as const, ...image }))];
					return { content, ...(outcome.ok ? {} : { isError: true }) };
				}
				case "call":
					return await callOne(deps, clientName(server, ctx), args, signal);
				default:
					return textResult(`Unknown tool ${name}. Plugboard has: search, describe, execute, call.`, true);
			}
		} catch (error) {
			return textResult(error instanceof Error ? error.message : String(error), true);
		}
	});

	return server;
}

async function callOne(deps: ServerDeps, client: string, args: Record<string, unknown>, signal: AbortSignal) {
	const id = typeof args.tool === "string" ? args.tool : "";
	const tool = deps.catalog.get(id);
	if (!tool || !deps.config().servers[tool.server]?.enabled) {
		const guess = deps.catalog.search(id.replaceAll("__", " "), { limit: 3 }).map((t) => t.id);
		return textResult(`Unknown tool ${id || "(none)"}.${guess.length ? ` Did you mean: ${guess.join(", ")}?` : " Find tools with search."}`, true);
	}
	const toolArgs = typeof args.args === "object" && args.args !== null && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {};
	const startedAt = Date.now();
	let ok = false;
	let preview = "";
	try {
		const result = await deps.runner.invoke(tool, toolArgs, signal);
		ok = !result.isError;
		preview = JSON.stringify(result.content).slice(0, 2048);
		return {
			content: result.content as never,
			...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent as never } : {}),
			...(result.isError ? { isError: true } : {}),
		};
	} catch (error) {
		preview = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		deps.log.add({
			id: `c_${startedAt.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
			kind: "call",
			client,
			code: `${id}(${JSON.stringify(toolArgs).slice(0, 500)})`,
			ok,
			calls: [{ id, ok, ms: Date.now() - startedAt }],
			startedAt,
			durationMs: Date.now() - startedAt,
			outputPreview: preview,
		});
	}
}
