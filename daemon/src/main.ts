#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { UsageError } from "./cli/args.ts";
import { ConfigError } from "./config/file.ts";

const HELP = `plug ${pkg.version}: one local hub for all your MCP servers

Servers
  plug                            list servers (same as plug ls)
  plug add <name> <url>           add a remote server   (--header K=V, --auth oauth, --note, --read-only)
  plug add <name> -- <cmd> [args] add a local server     (--env K=V, --cwd, --idle 10m)
  plug add <name> --json '{…}'    add from a pasted mcpServers entry
  plug rm <name>                  remove a server and its tokens
  plug auth <name>                sign in with OAuth (--client-id ID, --logout)
  plug refresh [name…]            reload tool lists into the catalog
  plug secret set|rm|ls [NAME]    manage secrets used as \${secret:NAME}
  plug policy [set|rm|check]      allow, ask, or deny tools (glob patterns on tool ids)

Tools
  plug tools [server] [-q query]  list or search tools (from the catalog; servers may sleep)
  plug call <tool> ['{json}'|-]   call one tool (--timeout 30s)
  plug run <file.js | ->          run a code-mode script: await tools.<id>(args), text(), return
  plug log [-n 20]                recent scripts and calls

Agents
  plug connect [client]           add Plugboard to Claude Code, Codex, Cursor, Pi, Claude Desktop (--undo)
  plug mcp                        MCP server over stdio; relays to the daemon when it runs (--standalone)

Daemon (one set of connections for every agent; HTTP at 127.0.0.1:4777/mcp)
  plug daemon install|uninstall   run it at login through launchd
  plug daemon status|start|stop|restart|logs [-f]
  plug daemon run                 run it in the foreground

Other
  plug doctor [--fix-env]         check config, environment, vault, and every server
  plug version

Global options: --json (machine-readable output), --config PATH`;

type Command = (ctx: import("./cli/context.ts").Context, argv: string[]) => Promise<number>;

const COMMANDS: Record<string, () => Promise<Command>> = {
	ls: async () => (await import("./cli/servers.ts")).lsCommand,
	add: async () => (await import("./cli/servers.ts")).addCommand,
	rm: async () => (await import("./cli/servers.ts")).rmCommand,
	refresh: async () => (await import("./cli/servers.ts")).refreshCommand,
	auth: async () => (await import("./cli/auth.ts")).authCommand,
	secret: async () => (await import("./cli/auth.ts")).secretCommand,
	tools: async () => (await import("./cli/tools.ts")).toolsCommand,
	call: async () => (await import("./cli/tools.ts")).callCommand,
	doctor: async () => (await import("./cli/doctor.ts")).doctorCommand,
	policy: async () => (await import("./cli/policy.ts")).policyCommand,
	mcp: async () => (await import("./cli/mcp.ts")).mcpCommand,
	daemon: async () => (await import("./cli/daemon.ts")).daemonCommand,
	connect: async () => (await import("./cli/connect.ts")).connectCommand,
	run: async () => (await import("./cli/mcp.ts")).runCommand,
	log: async () => (await import("./cli/mcp.ts")).logCommand,
};
const ALIASES: Record<string, string> = { list: "ls", status: "ls", remove: "rm", search: "tools" };

/** Pull out global flags (--json, --config PATH) from anywhere before `--`. */
function globals(argv: string[]): { json: boolean; config?: string; rest: string[] } {
	const rest: string[] = [];
	let json = false;
	let config: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (arg === "--") {
			rest.push(...argv.slice(i));
			break;
		}
		// `--json` followed by an object or `-` is `plug add`'s entry; on its own it asks for JSON output.
		const next = argv[i + 1];
		if (arg === "--json" && !(next?.trimStart().startsWith("{") || next === "-")) json = true;
		else if (arg === "--config") config = argv[++i];
		else if (arg.startsWith("--config=")) config = arg.slice("--config=".length);
		else rest.push(arg);
	}
	return { json, ...(config ? { config } : {}), rest };
}

async function main(argv: string[]): Promise<number> {
	const { json, config, rest } = globals(argv);
	const [first, ...args] = rest;
	if (first === "version" || first === "--version" || first === "-v") {
		console.log(pkg.version);
		return 0;
	}
	if (first === "help" || first === "--help" || first === "-h") {
		console.log(HELP);
		return 0;
	}
	if (first === "spike") {
		const { runSpike } = await import("./spike/index.ts");
		return runSpike(args);
	}
	const name = first === undefined ? "ls" : (ALIASES[first] ?? first);
	const load = COMMANDS[name];
	if (!load) {
		console.error(`Unknown command: ${first}\n\n${HELP}`);
		return 2;
	}
	const { Context } = await import("./cli/context.ts");
	const ctx = new Context(json, config);
	try {
		return await (await load())(ctx, first === undefined ? [] : args);
	} catch (error) {
		if (error instanceof UsageError || error instanceof ConfigError) {
			console.error(error.message);
			return 2;
		}
		console.error(`plug ${name}: ${error instanceof Error ? error.message : String(error)}`);
		if (process.env.PLUG_DEBUG && error instanceof Error) console.error(error.stack);
		return 1;
	} finally {
		await ctx.close();
	}
}

process.exitCode = await main(process.argv.slice(2));
