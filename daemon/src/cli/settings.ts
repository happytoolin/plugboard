import { setConfigValue } from "../config/file.ts";
import type { AgentChanges, ToolSettings } from "../config/types.ts";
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

const SETTINGS = ["defaults", "rules", "mask", "limit", "description", "before", "after"] as const;
type Setting = (typeof SETTINGS)[number];

const SET_USAGE = `Usage:
  plug set <tool pattern> <setting> <value> [--profile NAME]
      defaults     '{"team": "ENG"}'                       filled in when a call leaves them out
      rules        '[{"if": {"team": {"not": "ENG"}}, "then": "deny", "reason": "ENG only"}]'
      mask         '["email", "user.phone", "/sk-[A-Za-z0-9]+/"]'   hidden in results
      limit        20/h                                       calls per s, m, h, or d
      description  "What agents read instead"
      before       'if (!args.team) args.team = "ENG"; return args'   JavaScript, or @file.js
      after        'return result.filter((x) => !x.archived)'          (block("why") refuses)
  plug unset <tool pattern> [setting] [--profile NAME]
  plug settings                    every tool setting, profile, and the agent lock

Patterns are tool ids, * matches anything: linear__save_issue, "supabase__*". Rules, masks, and
limits only tighten.`;

const PROFILE_USAGE = `Usage:
  plug profile                     profiles and what they include
  plug profile set <name> '<json>' e.g. '{"servers": ["linear"], "readOnly": true, "hideTools": ["plugboard__*"]}'
  plug profile rm <name>
Connect an agent with one: plug connect <client> --profile <name>`;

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
