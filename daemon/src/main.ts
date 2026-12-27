#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { UsageError } from "./cli/args.ts";
import { ConfigError } from "./config/file.ts";
import { c, formatHelp, sym } from "./cli/style.ts";
import { installSteadyFetch } from "./net/fetch.ts";

// Before anything keeps a reference to fetch.
installSteadyFetch();

const HELP = `plug ${pkg.version}: one local hub for all your MCP servers

Servers
  plug                            list servers (same as plug ls)
  plug add <name> <url>           add a remote server   (--header K=V, --auth oauth, --note, --read-only)
  plug add <name> -- <cmd…>       add a local server     (--env K=V, --cwd, --idle 10m)
  plug add <name> --json '{…}'    add from a pasted mcpServers entry
  plug import [name…|--all]       add servers found in other clients' configs and Executor (--as NEW, --no-connect)
                                  --move then turns them off in those clients; plug import --restore undoes it
  plug discover [query]           browse the MCP Registry; plug discover add <registry name> adds one
  plug rm <name>                  remove a server and its tokens
  plug enable|disable <name>      turn a server on or off (nothing is deleted)
  plug edit <name>                change its URL, note, or read-only (--url URL, --note TEXT, --read-only,
                                  --writable), give it your own app's id and secret to sign in with
                                  (--client-id ID, --client-secret - on stdin), or list a gateway's tools here (--unwrap, --no-unwrap; Executor)
  plug auth <name>                sign in with OAuth (--client-id ID, --logout)
  plug refresh [name…]            reload tool lists into the catalog
  plug secret set|rm|ls [NAME]    manage secrets used as \${secret:NAME}
  plug policy [set|rm|check]      allow, ask, or deny tools (glob patterns on tool ids)
  plug approvals                  calls and server questions waiting for you; plug approve <id> [--always], plug deny <id>
  plug answer <id> [field=value…]  answer a server's question (--decline, --cancel; a link opens in your browser)
  plug review [server]            a safety review of a server's tools, with suggestions (--apply)
  plug events [server]            events servers offer, and the ones you follow (follow, on, off, rm, recent)

Customize
  plug set <tool> <setting> <v>   defaults, params, rules, mask, limit, description, or hooks for tools matching a pattern
  plug unset <tool> [setting]     remove them
  plug settings                   every tool setting, and whether agents may change settings
  plug toolkit [set|rm]           tools grouped across servers, for search
  plug prompt [set|rm]            your own prompts: slash commands in agents
  plug event [set|rm|test]        a command to run when an approval waits, a server goes down or up, or an agent proposes

Tools
  plug tools [server] [-q query]  list or search tools (from the catalog; servers may sleep)
  plug call <tool> ['{json}'|-]   call one tool (--timeout 30s)
  plug tools off|on <tool>        hide a tool from agents, or show it again (vercel__delete_* works)
  plug run <file.js | ->          run a code-mode script: await tools.<id>(args), text(), return
  plug log [-n 20]                recent scripts and calls
  plug trace [show|events|stats]  traces of everything above, for debugging (plug trace help)

Improve (agents propose, you approve)
  plug insights [--since 7d]      what keeps failing, repeating, running slowly, or returning too much
  plug improve                    notes, recipes, and views agents proposed; show, approve, reject, rm

Agents
  plug connect [client]           add Plugboard to Claude Code, Codex, Cursor, Pi, Claude Desktop, Devin, T3 Code (--undo)
  plug mcp                        MCP server over stdio; relays to the daemon when it runs (--standalone)

Daemon (one set of connections for every agent; HTTP on 127.0.0.1, see plug connect --url)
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
	import: async () => (await import("./cli/import.ts")).importCommand,
	rm: async () => (await import("./cli/servers.ts")).rmCommand,
	enable: async () => (await import("./cli/manage.ts")).enableCommand,
	disable: async () => (await import("./cli/manage.ts")).disableCommand,
	edit: async () => (await import("./cli/manage.ts")).editCommand,
	refresh: async () => (await import("./cli/servers.ts")).refreshCommand,
	auth: async () => (await import("./cli/auth.ts")).authCommand,
	secret: async () => (await import("./cli/auth.ts")).secretCommand,
	tools: async () => (await import("./cli/tools.ts")).toolsCommand,
	call: async () => (await import("./cli/tools.ts")).callCommand,
	doctor: async () => (await import("./cli/doctor.ts")).doctorCommand,
	policy: async () => (await import("./cli/policy.ts")).policyCommand,
	approvals: async () => (await import("./cli/approvals.ts")).approvalsCommand,
	approve: async () => (await import("./cli/approvals.ts")).approveCommand,
	deny: async () => (await import("./cli/approvals.ts")).denyCommand,
	answer: async () => (await import("./cli/approvals.ts")).answerCommand,
	events: async () => (await import("./cli/events-follow.ts")).eventsCommand,
	review: async () => (await import("./cli/review.ts")).reviewCommand,
	mcp: async () => (await import("./cli/mcp.ts")).mcpCommand,
	daemon: async () => (await import("./cli/daemon.ts")).daemonCommand,
	connect: async () => (await import("./cli/connect.ts")).connectCommand,
	run: async () => (await import("./cli/mcp.ts")).runCommand,
	log: async () => (await import("./cli/mcp.ts")).logCommand,
	trace: async () => (await import("./cli/trace.ts")).traceCommand,
	discover: async () => (await import("./cli/discover.ts")).discoverCommand,
	insights: async () => (await import("./cli/improve.ts")).insightsCommand,
	set: async () => (await import("./cli/settings.ts")).setCommand,
	unset: async () => (await import("./cli/settings.ts")).unsetCommand,
	settings: async () => (await import("./cli/settings.ts")).settingsCommand,
	toolkit: async () => (await import("./cli/settings.ts")).toolkitCommand,
	prompt: async () => (await import("./cli/settings.ts")).promptCommand,
	event: async () => (await import("./cli/settings.ts")).eventCommand,

	improve: async () => (await import("./cli/improve.ts")).improveCommand,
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
		console.log(formatHelp(HELP));
		return 0;
	}
	if (first === "spike") {
		const { runSpike } = await import("./spike/index.ts");
		return runSpike(args);
	}
	const name = first === undefined ? "ls" : (ALIASES[first] ?? first);
	const load = COMMANDS[name];
	if (!load) {
		console.error(`${sym.fail()} Unknown command: ${c.bold(first ?? "")}\n\n${formatHelp(HELP)}`);
		return 2;
	}
	const { Context } = await import("./cli/context.ts");
	const ctx = new Context(json, config);
	const telemetry = await startTelemetry(name, args, ctx.path);
	try {
		const command = await load();
		const commandArgs = first === undefined ? [] : args;
		// Long-lived processes trace per request; everything else is one trace per command.
		if (telemetry.role !== "cli") return await command(ctx, commandArgs);
		const { inSpan } = await import("./trace/telemetry.ts");
		const { PB } = await import("./trace/semconv.ts");
		return await inSpan(`plug ${name}`, { root: true, attributes: { [PB.command]: name } }, () => command(ctx, commandArgs));
	} catch (error) {
		if (error instanceof UsageError || error instanceof ConfigError) {
			console.error(error.message.startsWith("Usage:") ? formatHelp(error.message) : `${sym.fail()} ${error.message}`);
			return 2;
		}
		console.error(`${sym.fail()} ${c.dim(`plug ${name}:`)} ${c.red(error instanceof Error ? error.message : String(error))}`);
		if (process.env.PLUG_DEBUG && error instanceof Error) console.error(error.stack);
		return 1;
	} finally {
		await ctx.close();
		await telemetry.shutdown();
	}
}

/**
 * OpenTelemetry for this process, set up from the config's `trace` section. The role tells processes
 * apart in traces.db: the daemon, `plug mcp` (bridge or standalone), or a one-shot CLI command.
 */
async function startTelemetry(name: string, args: string[], configPath: string): Promise<{ role: string; shutdown: () => Promise<void> }> {
	const role = name === "daemon" && args[0] === "run" ? "daemon" : name === "mcp" ? "mcp" : "cli";
	const { loadConfig } = await import("./config/file.ts");
	const { initTelemetry, shutdownTelemetry } = await import("./trace/telemetry.ts");
	const { config } = await loadConfig(configPath);
	// Reading traces should not add traces of its own.
	initTelemetry({ role, ...config.trace, ...(name === "trace" ? { enabled: false } : {}) });
	return { role, shutdown: shutdownTelemetry };
}

// Bun burns a whole core on a pending top-level await once nothing else holds the event loop open: a
// command waiting on a promise that can never settle would spin until someone kills it. A timer that
// is never due holds the loop open, so the same wait sleeps instead.
const holdOpen = setInterval(() => {}, 2 ** 31 - 1);
try {
	process.exitCode = await main(process.argv.slice(2));
} finally {
	clearInterval(holdOpen);
}
