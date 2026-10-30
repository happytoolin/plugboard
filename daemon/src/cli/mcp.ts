import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createPlugboardServer } from "../server/mcp.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit, table } from "./output.ts";
import { bridgeStdio } from "./bridge.ts";
import { findDaemon } from "./daemon-client.ts";
import { refreshServer } from "./servers.ts";

/**
 * `plug mcp`: Plugboard over stdio for one MCP client, both protocol eras. With a daemon running it
 * relays to the daemon, so all clients share one set of connections; otherwise it serves in this
 * process. stdout carries the protocol, so nothing else may print there.
 */
export async function mcpCommand(ctx: Context, argv: string[] = []): Promise<number> {
	if (!parseArgs(argv).booleans.has("standalone")) {
		const daemon = await findDaemon(ctx.path);
		if (daemon) return bridgeStdio(daemon);
	}
	const loaded = await ctx.config();
	const runner = await ctx.runner(false);
	// Load tool lists the catalog does not have yet, without holding up the client.
	const known = new Set(ctx.catalog.servers().map((s) => s.server));
	for (const [name, server] of Object.entries(loaded.config.servers)) {
		if (server.enabled && !known.has(name)) void refreshServer(ctx, name).then((outcome) => {
			if (!outcome.ok) process.stderr.write(`plugboard: ${name}: ${outcome.error}\n`);
		});
	}
	const handle = serveStdio(() => createPlugboardServer({ runner, catalog: ctx.catalog, log: ctx.log, config: () => ctx.currentConfig() }));
	// Serve until the client closes stdin, then shut upstream connections down.
	await new Promise<void>((resolve) => process.stdin.once("end", resolve).once("close", resolve));
	await handle.close();
	return 0;
}

/** `plug run [file | -]`: one code-mode script from the shell, same sandbox and limits as execute. */
export async function runCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["input-ref"] });
	const [file] = args.positionals;
	if (!file) throw new UsageError("Usage: plug run <file.js | -> [--input-ref r_…]\n  The script is the body of an async function: await tools.<id>(args), text(), return.");
	const source = file === "-" ? await Bun.stdin.text() : await Bun.file(file).text();
	await ctx.config();
	const runner = await ctx.runner(true);
	const inputRef = flag(args, "input-ref");
	const outcome = await runner.execute(source, { client: "cli", ...(inputRef ? { inputRef } : {}) });
	emit(ctx, outcome.text, outcome);
	return outcome.ok ? 0 : 1;
}

/** `plug log [-n 20]`: recent scripts and calls. */
export async function logCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["limit"], aliases: { n: "limit" } });
	const records = ctx.log.recent(Number(flag(args, "limit") ?? 20));
	emit(
		ctx,
		() =>
			records.length
				? table(
						records.map((r) => [
							ago(r.startedAt),
							r.kind,
							r.client,
							r.ok ? "ok" : `failed${r.error ? `: ${r.error.slice(0, 40)}` : ""}`,
							`${r.durationMs}ms`,
							`${r.calls.length} call${r.calls.length === 1 ? "" : "s"}`,
							r.traceId?.slice(0, 8) ?? "",
							r.code.replace(/\s+/g, " ").slice(0, 60),
						]),
						["WHEN", "KIND", "CLIENT", "RESULT", "TIME", "CALLS", "TRACE", "CODE"],
					)
				: "Nothing has run yet.",
		records,
	);
	return 0;
}
