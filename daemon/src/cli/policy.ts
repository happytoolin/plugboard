import { idPattern } from "../catalog/ids.ts";
import { setPolicyDefault, setPolicyRule } from "../config/file.ts";
import { standingDecision } from "../policy/smart.ts";
import { parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { emit, table } from "./output.ts";
import { c, fields, formatHelp, sym, toolId } from "./style.ts";

const LEVEL: Record<string, (text: string) => string> = { allow: c.green, ask: c.yellow, deny: c.red };
const levelMark = (value: string) => (LEVEL[value] ?? ((t: string) => t))(`${sym.dot} ${value}`);

const USAGE = `Usage:
  plug policy                          list rules and the default
  plug policy set <pattern> allow|ask|deny   e.g. plug policy set "vercel__*" ask
  plug policy rm <pattern>
  plug policy check <tool id>          what would happen if an agent called it
  plug policy default auto|allow|ask|deny   for tools no rule names (auto: read-only allow, destructive ask)`;

export async function policyCommand(ctx: Context, argv: string[]): Promise<number> {
	const [action, pattern, level] = parseArgs(argv).positionals;
	const loaded = await ctx.config();
	const { config, path } = loaded;
	if (action === undefined || action === "ls" || action === "list") {
		const rules = Object.entries(config.policy.rules);
		const readOnly = Object.entries(config.servers).filter(([, s]) => s.readOnly).map(([name]) => name);
		emit(
			ctx,
			() =>
				[
					fields([
						["default", `${c.bold(config.policy.default)}${config.policy.default === "auto" ? c.dim("  read-only tools allow, destructive tools ask, others allow") : ""}`],
						["read-only", readOnly.length ? readOnly.map((s) => c.blue(s)).join(c.dim(", ")) : undefined],
					]),
					rules.length ? table(rules.map(([p, l]) => [c.bold(p), levelMark(l)]), ["RULE", "LEVEL"]) : c.dim("No rules. plug policy set <pattern> allow|ask|deny"),
				].join("\n\n"),
			{ default: config.policy.default, rules: config.policy.rules, readOnly },
		);
		return 0;
	}
	if (action === "set") {
		if (!pattern || !level || !["allow", "ask", "deny"].includes(level)) throw new UsageError(USAGE);
		ctx.reloadConfig(await setPolicyRule(path, idPattern(pattern), level));
		emit(ctx, `${sym.ok()} ${c.bold(pattern)}  ${LEVEL[level] ? (LEVEL[level] as (t: string) => string)(level) : level}`, { pattern, level });
		return 0;
	}
	if (action === "rm" || action === "remove") {
		if (!pattern) throw new UsageError(USAGE);
		if (!(idPattern(pattern) in config.policy.rules)) throw new UsageError(`No rule "${pattern}"`);
		// The file may hold it as written (a server's name) or as an id pattern.
		if (pattern !== idPattern(pattern)) await setPolicyRule(path, pattern, undefined);
		ctx.reloadConfig(await setPolicyRule(path, idPattern(pattern), undefined));
		emit(ctx, `${sym.ok()} Removed rule ${c.bold(pattern)}.`, { removed: pattern });
		return 0;
	}
	if (action === "default") {
		if (!pattern || !["auto", "allow", "ask", "deny"].includes(pattern)) throw new UsageError(USAGE);
		ctx.reloadConfig(await setPolicyDefault(path, pattern));
		emit(ctx, `${sym.ok()} Default: ${c.bold(pattern)}`, { default: pattern });
		return 0;
	}
	if (action === "check") {
		const tool = pattern ? ctx.catalog.get(pattern) : undefined;
		if (!tool) throw new UsageError(`No tool "${pattern ?? ""}" in the catalog. List tools with: plug tools`);
		const decision = standingDecision(config, tool);
		emit(ctx, `${toolId(tool.id)}  ${levelMark(decision.level)}  ${c.dim(`(${decision.reason})`)}`, { tool: tool.id, ...decision });
		return 0;
	}
	throw new UsageError(USAGE);
}
