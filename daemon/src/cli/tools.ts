import type { CallToolResult } from "@plugboard/mcp";
import type { CatalogTool } from "../catalog/types.ts";
import { parseDuration } from "../config/validate.ts";
import { PolicyBlockedError, toolOffBy } from "../policy/policy.ts";
import { UpstreamUnavailableError } from "../upstream/connection.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import { RECIPES_SERVER } from "../improve/store.ts";
import type { Context } from "./context.ts";
import { ago, emit, firstLine, table } from "./output.ts";
import { c, hint, plural, toolId } from "./style.ts";

/** `linear__list_issues(team, limit?)` with the server dim, the name bold, the parameters dim. */
function styledSignature(tool: CatalogTool): string {
	const text = signature(tool);
	const open = text.indexOf("(");
	return open < 0 ? toolId(text) : `${toolId(text.slice(0, open))}${c.dim(text.slice(open))}`;
}
import { refreshServer } from "./servers.ts";

import { toolSignature as signature } from "../catalog/signature.ts";

export async function toolsCommand(ctx: Context, argv: string[]): Promise<number> {
	if (argv[0] === "off" || argv[0] === "on") {
		const { toolSwitchCommand } = await import("./manage.ts");
		return toolSwitchCommand(ctx, argv.slice(1), argv[0] === "on");
	}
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
			() => (hits.length ? table(hits.map((hit) => [styledSignature(hit), firstLine(hit.description, 200)])) : `No tools match "${query}". ${hint("plug tools <server> lists one server's tools")}`),
			hits.map(({ inputSchema: _schema, ...hit }) => hit),
		);
		return 0;
	}
	const tools = ctx.catalog.tools(server);
	const info = ctx.catalog.servers();
	emit(
		ctx,
		() => {
			if (tools.length === 0) return `No tools cached${server ? ` for ${server}` : ""}. ${hint(`plug refresh${server ? ` ${server}` : ""}`)}`;
			const sections = info
				.filter((s) => !server || s.server === server)
				.map((s) => {
					const rows = tools
						.filter((t) => t.server === s.server)
						.map((t) => (toolOffBy(config, t) ? [c.dim(`${signature(t)}  off`), c.dim(firstLine(t.description, 200))] : [styledSignature(t), c.dim(firstLine(t.description, 200))]));
					return `${c.bold(s.server)}  ${c.dim(`${plural(s.toolCount, "tool")} · updated ${ago(s.fetchedAt)}`)}\n${table(rows, undefined, { indent: "  " })}`;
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
	// The same path as agents' calls: the policy applies, and `ask` prompts in the terminal.
	const runner = await ctx.runner(true);
	runner.syncRecipes();
	const tool = await resolveTool(ctx, id);
	const timeout = flag(args, "timeout");
	const timeoutMs = timeout ? parseDuration(timeout) : undefined;
	if (tool.server === RECIPES_SERVER) {
		// A recipe is a script: run it as one.
		const outcome = await runner.execute(`return await recipes.${tool.name}(${JSON.stringify(toolArgs)});`, { client: "cli", ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
		emit(ctx, outcome.text, outcome);
		return outcome.ok ? 0 : 1;
	}
	try {
		const result = await runner.invoke(tool, toolArgs, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {});
		emit(ctx, () => renderResult(result), result);
		return result.isError ? 1 : 0;
	} catch (error) {
		if (error instanceof UpstreamUnavailableError || error instanceof PolicyBlockedError) throw new UsageError(error.message);
		throw error;
	}
}
