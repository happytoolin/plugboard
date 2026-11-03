import { setConfigValue } from "../config/file.ts";
import { type AgentChanges, EVENT_NAMES, type EventName, type ToolSettings } from "../config/types.ts";
import { fireEvent } from "../server/events.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { emit } from "./output.ts";
import { c, formatHelp, heading, hint, sym } from "./style.ts";

/**
 * `plug set|unset|settings` and `plug profile`: tool settings and profiles (PLAN.md §15a). Agents
 * change the same things through Plugboard's own tools, which run these commands. Whether agents
 * may change settings at all is set only in the Plugboard app (Settings), never from the CLI, so an
 * agent with a shell can't unlock it with a command.
 */

const SETTINGS = ["defaults", "rules", "mask", "limit", "description", "params", "before", "after"] as const;
type Setting = (typeof SETTINGS)[number];

const SET_USAGE = `Usage:
  plug set <tool pattern> <setting> <value> [--profile NAME]
      defaults     '{"team": "ENG"}'                       filled in when a call leaves them out
      rules        '[{"if": {"team": {"not": "ENG"}}, "then": "deny", "reason": "ENG only"}]'
      mask         '["email", "user.phone", "/sk-[A-Za-z0-9]+/"]'   hidden in results
      limit        20/h                                       calls per s, m, h, or d
      description  "What agents read instead"
      params       '{"team_key": {"type": "string", "required": true}}'   new arguments; a before hook uses them
      before       'if (!args.team) args.team = "ENG"; return args'   JavaScript, or @file.js
      after        'return result.filter((x) => !x.archived)'          (block("why") refuses)
  plug unset <tool pattern> [setting] [--profile NAME]
  plug settings                    every tool setting, profile, and the agent lock

Patterns are tool ids, * matches anything: linear__save_issue, "supabase__*". Rules, masks, and
limits only tighten. Added arguments (params) are dropped before the call: the server never sees them.`;

const PROFILE_USAGE = `Usage:
  plug profile                     profiles and what they include
  plug profile set <name> '<json>' e.g. '{"servers": ["linear"], "readOnly": true, "hideTools": ["plugboard__*"]}'
  plug profile rm <name>
Connect an agent with one: plug connect <client> --profile <name>`;

/** `@file.js` reads a hook from a file; a JSON string (how Plugboard's own tools pass values) never does. */
async function readValue(setting: Setting, raw: string): Promise<unknown> {
	if ((setting === "before" || setting === "after") && raw.startsWith("@")) return Bun.file(raw.slice(1)).text();
	return parseValue(setting, raw);
}

function parseValue(setting: Setting, raw: string): unknown {
	if (setting === "limit" || setting === "description" || setting === "before" || setting === "after") {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (typeof parsed === "string") return parsed;
		} catch {}
		return raw;
	}
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		throw new UsageError(`${setting} takes JSON, e.g. ${setting === "defaults" ? `'{"team": "ENG"}'` : setting === "mask" ? `'["email"]'` : `'[{"if": {"team": "OPS"}, "then": "ask"}]'`}`);
	}
}

/** Where a pattern's settings live: the top-level `tools`, or a profile's. */
async function base(ctx: Context, profile: string | undefined): Promise<string[]> {
	if (!profile) return ["tools"];
	const { config } = await ctx.config();
	if (!config.profiles[profile]) throw new UsageError(`No profile named "${profile}". See them with: plug profile`);
	return ["profiles", profile, "tools"];
}

export async function setCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["profile"] });
	const [pattern, setting, raw] = args.positionals;
	if (!pattern || !setting || raw === undefined || !SETTINGS.includes(setting as Setting)) throw new UsageError(SET_USAGE);
	const keys = [...(await base(ctx, flag(args, "profile"))), pattern, setting];
	const { path } = await ctx.config();
	const value = await readValue(setting as Setting, raw);
	ctx.reloadConfig(await setConfigValue(path, keys, value));
	emit(ctx, `${sym.ok()} ${keys.join(".")} set`, { set: keys, value });
	return 0;
}

export async function unsetCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["profile"] });
	const [pattern, setting] = args.positionals;
	if (!pattern || (setting !== undefined && !SETTINGS.includes(setting as Setting))) throw new UsageError(SET_USAGE);
	const keys = [...(await base(ctx, flag(args, "profile"))), pattern, ...(setting ? [setting] : [])];
	const { path } = await ctx.config();
	ctx.reloadConfig(await setConfigValue(path, keys, undefined));
	emit(ctx, `${sym.ok()} ${keys.join(".")} removed`, { unset: keys });
	return 0;
}

function describeSettings(tools: Record<string, ToolSettings>, indent: string): string[] {
	return Object.entries(tools).flatMap(([pattern, s]) => [
		`${indent}${c.bold(pattern)}`,
		...(s.defaults ? [`${indent}  defaults ${JSON.stringify(s.defaults)}`] : []),
		...s.rules.map((rule) => `${indent}  rule: if ${JSON.stringify(rule.if)} then ${rule.then}${rule.reason ? c.dim(` (${rule.reason})`) : ""}`),
		...(s.mask.length ? [`${indent}  mask ${s.mask.join(", ")}`] : []),
		...(s.limit ? [`${indent}  limit ${s.limit.text}`] : []),
		...(s.description ? [`${indent}  description “${s.description}”`] : []),
		...(s.params ? [`${indent}  added arguments ${Object.entries(s.params).map(([name, p]) => `${name}${p.required ? "" : "?"}`).join(", ")}`] : []),
		...(s.before ? [`${indent}  before hook: ${s.before.split("\n")[0]}${s.before.includes("\n") ? " …" : ""}`] : []),
		...(s.after ? [`${indent}  after hook: ${s.after.split("\n")[0]}${s.after.includes("\n") ? " …" : ""}`] : []),
	]);
}

const LOCK_TEXT: Record<AgentChanges, string> = {
	open: "agents may change settings: tightening runs at once, loosening asks you",
	ask: "every change an agent asks for needs your approval",
	locked: "locked: agents can't change settings",
};

export async function settingsCommand(ctx: Context, argv: string[]): Promise<number> {
	if (argv.length) throw new UsageError(SET_USAGE);
	const { config } = await ctx.config();
	emit(
		ctx,
		() => {
			const out = [`${c.bold("Agents")}  ${LOCK_TEXT[config.agentChanges]}  ${c.dim("(change it in the Plugboard app: Settings)")}`];
			out.push("", heading("Tool settings"), ...(Object.keys(config.tools).length ? describeSettings(config.tools, "  ") : [`  ${c.dim("none")}`]));
			for (const [name, profile] of Object.entries(config.profiles)) {
				if (Object.keys(profile.tools).length) out.push("", heading(`Profile ${name}`), ...describeSettings(profile.tools, "  "));
			}
			out.push("", hint("plug set <tool pattern> <setting> <value>   (plug set --help)"));
			return out.join("\n");
		},
		{ agentChanges: config.agentChanges, tools: config.tools, profiles: Object.fromEntries(Object.entries(config.profiles).map(([name, p]) => [name, p.tools])) },
	);
	return 0;
}

export async function profileCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action = "ls", name, raw] = parseArgs(argv).positionals;
	const { config, path } = await ctx.config();
	if (action === "help" || action === "--help") {
		console.log(formatHelp(PROFILE_USAGE));
		return 0;
	}
	if (action === "ls" || action === "list") {
		emit(
			ctx,
			() => {
				const names = Object.keys(config.profiles);
				if (!names.length) return `No profiles: every agent sees everything. ${hint("plug profile set <name> '<json>'")}`;
				return names
					.map((n) => {
						const p = config.profiles[n] as (typeof config.profiles)[string];
						const parts = [p.servers ? `servers ${p.servers.join(", ")}` : "all servers", p.readOnly ? "read-only" : "", p.hideTools.length ? `hides ${p.hideTools.join(", ")}` : "", Object.keys(p.policy).length ? `${Object.keys(p.policy).length} rules` : "", p.maxOutputTokens ? `${p.maxOutputTokens} tokens` : "", Object.keys(p.tools).length ? `${Object.keys(p.tools).length} tool settings` : ""].filter(Boolean);
						return `${c.bold(n)}  ${parts.join(" · ")}${p.note ? `\n  ${c.dim(p.note)}` : ""}`;
					})
					.join("\n");
			},
			config.profiles,
		);
		return 0;
	}
	if (!name) throw new UsageError(PROFILE_USAGE);
	if (action === "set") {
		if (raw === undefined) throw new UsageError(PROFILE_USAGE);
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			throw new UsageError(`The profile must be JSON, e.g. '{"servers": ["linear"], "readOnly": true}'`);
		}
		ctx.reloadConfig(await setConfigValue(path, ["profiles", name], value));
		emit(ctx, `${sym.ok()} profile ${c.bold(name)} saved. ${hint(`plug connect <client> --profile ${name}`)}`, { profile: name, value });
		return 0;
	}
	if (action === "rm" || action === "remove") {
		if (!config.profiles[name]) throw new UsageError(`No profile named "${name}"`);
		ctx.reloadConfig(await setConfigValue(path, ["profiles", name], undefined));
		emit(ctx, `${sym.ok()} profile ${c.bold(name)} removed. Connections that use it now get no tools.`, { removed: name });
		return 0;
	}
	throw new UsageError(PROFILE_USAGE);
}

const TOOLKIT_USAGE = `Usage:
  plug toolkit                         toolkits: tools grouped across servers
  plug toolkit set <name> <pattern…>   e.g. plug toolkit set oncall "datadog__*" vercel__get_runtime_logs
  plug toolkit rm <name>
A profile can be limited to toolkits ("toolkits": ["oncall"]); agents list one with search({ server: "oncall" }).`;

export async function toolkitCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action = "ls", name, ...patterns] = parseArgs(argv).positionals;
	const { config, path } = await ctx.config();
	if (action === "ls" || action === "list") {
		const kits = Object.entries(config.toolkits);
		emit(ctx, () => (kits.length ? kits.map(([n, p]) => `${c.bold(n)}  ${p.join(", ")}`).join("\n") : `No toolkits. ${hint("plug toolkit set <name> <pattern…>")}`), config.toolkits);
		return 0;
	}
	if (!name || (action === "set" && patterns.length === 0) || !["set", "rm", "remove"].includes(action)) throw new UsageError(TOOLKIT_USAGE);
	ctx.reloadConfig(await setConfigValue(path, ["toolkits", name], action === "set" ? patterns : undefined));
	emit(ctx, `${sym.ok()} toolkit ${c.bold(name)} ${action === "set" ? "saved" : "removed"}`, { toolkit: name, ...(action === "set" ? { tools: patterns } : { removed: true }) });
	return 0;
}

const PROMPT_USAGE = `Usage:
  plug prompt                          your prompts: slash commands in agents (/mcp__plugboard__<name>)
  plug prompt set <name> '<json>'      '{"text": "Triage {{service}}: …", "description": "…", "arguments": [{"name": "service", "required": true}]}'
  plug prompt rm <name>`;

export async function promptCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action = "ls", name, raw] = parseArgs(argv).positionals;
	const { config, path } = await ctx.config();
	if (action === "ls" || action === "list") {
		const prompts = Object.entries(config.prompts);
		emit(
			ctx,
			() => (prompts.length ? prompts.map(([n, p]) => `${c.bold(`/${n}`)}${p.arguments.length ? ` ${c.dim(p.arguments.map((a) => (a.required ? a.name : `${a.name}?`)).join(" "))}` : ""}  ${p.description ?? p.text.split("\n")[0]}`).join("\n") : `No prompts of your own. ${hint("plug prompt set <name> '<json>'")}`),
			config.prompts,
		);
		return 0;
	}
	if (!name || !["set", "rm", "remove"].includes(action) || (action === "set" && raw === undefined)) throw new UsageError(PROMPT_USAGE);
	let value: unknown;
	if (action === "set") {
		try {
			value = JSON.parse(raw as string);
		} catch {
			throw new UsageError(`The prompt must be JSON: '{"text": "…"}'`);
		}
	}
	ctx.reloadConfig(await setConfigValue(path, ["prompts", name], value));
	emit(ctx, `${sym.ok()} prompt ${c.bold(`/${name}`)} ${action === "set" ? "saved; agents see it after they reconnect" : "removed"}`, { prompt: name, ...(value ? { value } : { removed: true }) });
	return 0;
}

const EVENT_USAGE = `Usage:
  plug event                           commands that run when something happens
  plug event set <event> '<command>'   events: ${EVENT_NAMES.join(", ")}
  plug event rm <event>
  plug event test <event>              run it once with sample data
The command runs with /bin/sh, gets the event as JSON on stdin and in $PLUG_EVENT_JSON, and its
fields as $PLUG_EVENT, $PLUG_SERVER, $PLUG_TOOL, $PLUG_CLIENT, $PLUG_MESSAGE. Agents can't set these.
Example (the message is passed as an argument, never as script text):
  plug event set approval.waiting 'osascript -e "on run argv" -e "display notification (item 1 of argv) with title \\"Plugboard\\"" -e "end run" "$PLUG_MESSAGE"'
Treat the variables as untrusted text: they can hold an agent's name or a server's error.`;

export async function eventCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action = "ls", name, command] = parseArgs(argv).positionals;
	const { config, path } = await ctx.config();
	if (action === "ls" || action === "list") {
		emit(ctx, () => EVENT_NAMES.map((event) => `${c.bold(event.padEnd(17))} ${config.events[event] ?? c.dim("nothing")}`).join("\n"), config.events);
		return 0;
	}
	if (!name || !(EVENT_NAMES as readonly string[]).includes(name)) throw new UsageError(EVENT_USAGE);
	if (action === "test") {
		if (!config.events[name as EventName]) throw new UsageError(`No command for ${name}. Set one: plug event set ${name} '<command>'`);
		const code = await fireEvent(config, name as EventName, { server: "example", tool: "example__tool", client: "plug", message: `A test of ${name} from plug event test` });
		emit(ctx, code === 0 ? `${sym.ok()} ${name}: the command ran` : `${sym.fail()} ${name}: the command exited with ${code}`, { event: name, exitCode: code });
		return code === 0 ? 0 : 1;
	}
	if (!["set", "rm", "remove"].includes(action) || (action === "set" && !command)) throw new UsageError(EVENT_USAGE);
	ctx.reloadConfig(await setConfigValue(path, ["events", name], action === "set" ? command : undefined));
	emit(ctx, `${sym.ok()} ${name}: ${action === "set" ? "set" : "removed"}`, { event: name, ...(action === "set" ? { command } : { removed: true }) });
	return 0;
}
