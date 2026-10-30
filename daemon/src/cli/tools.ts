import type { CallToolResult } from "@plugboard/mcp";
import type { CatalogTool } from "../catalog/types.ts";
import { parseDuration } from "../config/validate.ts";
import { PolicyBlockedError } from "../policy/policy.ts";
import { UpstreamUnavailableError } from "../upstream/connection.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit, firstLine, table } from "./output.ts";
import { refreshServer } from "./servers.ts";

/**
 * `list_issues(team, query?, limit?, …)`: the id and its parameters, required ones first, optional
 * ones marked, cut after `maxParams` so wide schemas do not stretch the table.
 */
export function signature(tool: CatalogTool, maxParams = 6): string {
	const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	const required = new Set(Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : []);
	const names = Object.keys(properties).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
	const params = names.slice(0, maxParams).map((name) => (required.has(name) ? name : `${name}?`));
	if (names.length > maxParams) params.push("…");
	return `${tool.id}(${params.join(", ")})`;
}

export async function toolsCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["query", "limit"], aliases: { q: "query", n: "limit" } });
	const [server] = args.positionals;
	const { config } = await ctx.config();
	if (server && !config.servers[server]) throw new UsageError(`No server named "${server}"`);
	const query = flag(args, "query");
	if (query !== undefined) {
		const limit = Number(flag(args, "limit") ?? 10);
		const hits = ctx.catalog.search(query, { ...(server ? { server } : {}), limit });
		emit(
			ctx,
			() => (hits.length ? table(hits.map((hit) => [signature(hit), firstLine(hit.description, 70)])) : `No tools match "${query}".`),
			hits.map(({ inputSchema: _schema, ...hit }) => hit),
		);
		return 0;
	}
	const tools = ctx.catalog.tools(server);
	const info = ctx.catalog.servers();
	emit(
		ctx,
		() => {
			if (tools.length === 0) return server ? `No tools cached for ${server}. Load them: plug refresh ${server}` : "No tools cached. Load them: plug refresh";
			const sections = info
				.filter((s) => !server || s.server === server)
				.map((s) => {
					const rows = tools.filter((t) => t.server === s.server).map((t) => [signature(t), firstLine(t.description, 70)]);
					return `${s.server} (${s.toolCount} tools, updated ${ago(s.fetchedAt)})\n${table(rows).replace(/^/gm, "  ")}`;
				});
			return sections.join("\n\n");
		},
		tools.map(({ inputSchema: _schema, ...tool }) => tool),
	);
	return 0;
}

/** Find a tool by id (`linear__list_teams`) or by server and upstream name (`aws__aws___list_regions`). */
async function resolveTool(ctx: Context, id: string): Promise<CatalogTool> {
	const direct = ctx.catalog.get(id);
	if (direct) return direct;
	const split = id.indexOf("__");
	const server = split > 0 ? id.slice(0, split) : undefined;
	const { config } = await ctx.config();
	const serverName = server ? Object.keys(config.servers).find((s) => s === server || s.replaceAll("-", "_") === server) : undefined;
	if (serverName) {
		const name = id.slice(split + 2);
		const byName = ctx.catalog.find(serverName, name);
		if (byName) return byName;
		// Not cached yet (or stale): load the server's tools once and look again.
		if (ctx.catalog.tools(serverName).length === 0) {
			const outcome = await refreshServer(ctx, serverName);
			if (!outcome.ok) throw new UsageError(`${serverName}: ${outcome.error}${outcome.hint ? ` (run: ${outcome.hint})` : ""}`);
			const loaded = ctx.catalog.get(id) ?? ctx.catalog.find(serverName, name);
			if (loaded) return loaded;
		}
	}
	const suggestions = ctx.catalog.search(id.replaceAll("__", " "), { limit: 3 }).map((t) => t.id);
	throw new UsageError(`No tool "${id}".${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : " List tools with: plug tools"}`);
}

function renderResult(result: CallToolResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") parts.push(`[image ${block.mimeType}, ${Math.round((block.data.length * 3) / 4 / 1024)} KiB]`);
		else if (block.type === "resource_link") parts.push(`[resource ${block.uri}]`);
		else parts.push(`[${block.type}]`);
	}
	if (parts.length === 0 && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent, null, 2));
	return parts.join("\n");
}

export async function callCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["timeout"] });
	const [id, rawArgs] = args.positionals;
	if (!id) throw new UsageError("Usage: plug call <tool id> ['{json args}' | -] [--timeout 30s] [--json]");
	const text = rawArgs === "-" ? await Bun.stdin.text() : (rawArgs ?? "{}");
	let toolArgs: Record<string, unknown>;
	try {
		toolArgs = JSON.parse(text) as Record<string, unknown>;
	} catch {
		throw new UsageError(`Arguments must be a JSON object, got: ${text.slice(0, 80)}`);
	}
	if (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs)) throw new UsageError("Arguments must be a JSON object");
	const tool = await resolveTool(ctx, id);
	const timeout = flag(args, "timeout");
	const timeoutMs = timeout ? parseDuration(timeout) : undefined;
	// The same path as agents' calls: the policy applies, and `ask` prompts in the terminal.
	const runner = await ctx.runner(true);
	try {
		const result = await runner.invoke(tool, toolArgs, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined);
		emit(ctx, () => renderResult(result), result);
		return result.isError ? 1 : 0;
	} catch (error) {
		if (error instanceof UpstreamUnavailableError || error instanceof PolicyBlockedError) throw new UsageError(error.message);
		throw error;
	}
}
