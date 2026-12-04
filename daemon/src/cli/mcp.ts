import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createPlugboardServer } from "../server/mcp.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit, table } from "./output.ts";
import { c, duration, hashColor, hint, plural, shortId, sym, terminalWidth, truncate } from "./style.ts";
import { bridgeStdio } from "./bridge.ts";
import { daemonExpected, findDaemon, waitForDaemon } from "./daemon-client.ts";
import { refreshServer } from "./servers.ts";

/**
 * `plug mcp`: Plugboard over stdio for one MCP client, both protocol eras. With a daemon running it
 * relays to the daemon, so all clients share one set of connections; otherwise it serves in this
 * process. stdout carries the protocol, so nothing else may print there.
 */
export async function mcpCommand(ctx: Context, argv: string[] = []): Promise<number> {
	const args = parseArgs(argv);
	if (!args.booleans.has("standalone")) {
		// At login, agents start their servers before launchd has the daemon listening. One that served
		// on its own then would do so for as long as it lives: its own connection to every server, and
		// no one to ask for approvals. So a daemon launchd is starting is waited for.
		const daemon = (await findDaemon(ctx.path)) ?? ((await daemonExpected(ctx.path)) ? await waitForDaemon(ctx.path, DAEMON_WAIT_MS) : undefined);
		if (daemon) return bridgeStdio(daemon, () => exitWithin(EXIT_DEADLINE_MS));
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
	const pipe = new ClientPipe();
	const handle = serveStdio(() => createPlugboardServer({ runner, catalog: ctx.catalog, log: ctx.log, config: () => ctx.currentConfig() }), { transport: pipe });
	// Serve until the connection ends, then shut upstream connections down.
	await pipe.closed;
	exitWithin(EXIT_DEADLINE_MS);
	await handle.close();
	return 0;
}

/**
 * The SDK's stdio transport, with a promise for its end. It closes itself when the client closes
 * stdin, when the client stops reading stdout (a write fails), and on a message too large to read;
 * for the last two it pauses stdin, so stdin's own "end" never comes and can't be what we wait for.
 */
class ClientPipe extends StdioServerTransport {
	private finish: () => void = () => {};
	readonly closed = new Promise<void>((resolve) => {
		this.finish = resolve;
	});

	override async close(): Promise<void> {
		await super.close();
		this.finish();
	}
}

/**
 * How long `plug mcp` waits for a daemon that launchd is starting, before serving on its own. Agents
 * give a server only so long to start (some as little as 10 s), and the wait must leave time to
 * answer after it: longer would turn "served on its own" into "did not start".
 */
const DAEMON_WAIT_MS = 6_000;

/** Once the client is gone, how long shutting down may take before the process exits anyway. */
export const EXIT_DEADLINE_MS = 10_000;

/**
 * The client is gone, so nothing may keep this process alive: not a script still running, a call a
 * server never answers, or a server that won't stop. Without this, such a process stays behind for
 * good, since no one is left to close it. Only fires if the process is still here by then.
 */
export function exitWithin(ms: number): void {
	setTimeout(() => process.exit(0), ms).unref();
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

/** `plug log [-n 20]`: recent scripts and calls, newest first. */
export async function logCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["limit"], aliases: { n: "limit" } });
	const records = ctx.log.recent(Number(flag(args, "limit") ?? 20));
	emit(
		ctx,
		() => {
			if (records.length === 0) return `Nothing has run yet. ${hint("plug run <file.js>, or ask an agent to use Plugboard")}`;
			const columns = terminalWidth();
			// Line one: what, when, how long, trace. Then the script's first line, and the error if any.
			const heads = table(
				records.map((r) => {
					const failedCalls = r.calls.filter((call) => !call.ok).length;
					return [
						r.ok ? sym.ok() : sym.fail(),
						c.dim(ago(r.startedAt)),
						hashColor(r.client)(r.client),
						c.dim(r.kind),
						duration(r.durationMs * 1000),
						`${c.dim(plural(r.calls.length, "call"))}${failedCalls ? c.red(`, ${failedCalls} failed`) : ""}`,
						r.traceId ? shortId(r.traceId) : c.dim("no trace"),
					];
				}),
				undefined,
				{ right: [4] },
			).split("\n");
			const lines: string[] = [];
			records.forEach((r, i) => {
				lines.push(heads[i] as string);
				const code = r.code.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("// @options"))[0] ?? "";
				const body = `   ${c.dim(code)}`;
				lines.push(columns ? truncate(body, columns) : body);
				if (!r.ok && r.error) lines.push(`   ${c.red(columns ? truncate(r.error.replace(/\s+/g, " "), columns - 3) : r.error)}`);
			});
			const traced = records.find((r) => r.traceId);
			return `${lines.join("\n")}${traced ? `\n\n${hint(`plug trace show ${traced.traceId?.slice(0, 8)}   for one run, step by step`)}` : ""}`;
		},
		records,
	);
	return 0;
}
