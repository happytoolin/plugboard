import type { CatalogTool } from "../catalog/types.ts";
import type { PlugConfig, PolicyLevel } from "../config/types.ts";

/**
 * Who may call what (PLAN.md §9). Order: an exact rule on the tool id, then the most specific glob
 * rule, then the server's `readOnly`, then the default. The `auto` default follows the tool's
 * annotations, which are hints from the server, so explicit rules win over them.
 *
 * On a read-only server, a tool not marked read-only asks the user for each call: labels are hints and
 * can be wrong either way, so the user decides with the arguments in front of them. Only a rule that
 * names the tool exactly can allow it outright. A pattern like `vercel__*` = allow would otherwise
 * unlock every write on a server the user marked read-only; patterns there can only make things stricter.
 */
export interface Decision {
	level: PolicyLevel;
	reason: string;
	/** What decided it, for explaining it to the user. */
	kind?: "rule" | "read-only" | "destructive" | "read" | "default" | "manage" | "read-sql" | "read-name";
}

/** Whether a tool id matches a pattern: exact, or `*` for any run of characters. */
export function matchesPattern(pattern: string, id: string): boolean {
	return pattern.includes("*") ? globToRegExp(pattern).test(id) : pattern === id;
}

/** `*` matches any run of characters, including `__`. */
function globToRegExp(pattern: string): RegExp {
	return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

/** More literal characters means more specific; ties go to the longer pattern. */
export function specificity(pattern: string): number {
	return pattern.replaceAll("*", "").length * 1000 + pattern.length;
}

/**
 * The `disabledTools` pattern that turns this tool off, if any. Off is not a policy level: the tool
 * is gone for agents (search, describe, scripts, calls), not shown and then refused.
 */
export function toolOffBy(config: PlugConfig, tool: Pick<CatalogTool, "server" | "name" | "id">): string | undefined {
	const server = config.servers[tool.server];
	return server ? offPattern(server.disabledTools, tool) : undefined;
}

/**
 * The first `disabledTools` pattern that matches a tool: its upstream name, or its id after
 * `server__` (ids drop a repeated server name: `echo_echo` on echo is `echo__echo`).
 */
export function offPattern(disabledTools: readonly string[], tool: Pick<CatalogTool, "name" | "id">): string | undefined {
	const tail = tool.id.slice(tool.id.indexOf("__") + 2);
	return disabledTools.find((pattern) => {
		if (!pattern.includes("*")) return pattern === tool.name || pattern === tail;
		const glob = globToRegExp(pattern);
		return glob.test(tool.name) || glob.test(tail);
	});
}

/** The decision for a tool: its rule (exact, then the most specific pattern), its server's read-only switch, then the default. */
export function decide(config: PlugConfig, tool: CatalogTool): Decision {
	const rules = config.policy.rules;
	const exact = rules[tool.id];
	if (exact) return { level: exact, reason: `rule "${tool.id}"`, kind: "rule" };
	const glob = Object.keys(rules)
		.filter((pattern) => pattern.includes("*") && globToRegExp(pattern).test(tool.id))
		.sort((a, b) => specificity(b) - specificity(a))[0];
	const readOnlyTool = tool.annotations?.readOnlyHint === true;
	const lockedByReadOnly = config.servers[tool.server]?.readOnly === true && !readOnlyTool;
	if (glob && !(lockedByReadOnly && rules[glob] !== "deny")) return { level: rules[glob] as PolicyLevel, reason: `rule "${glob}"`, kind: "rule" };

	if (lockedByReadOnly) {
		return { level: "ask", reason: `${tool.server} is read-only, and ${tool.id} is not marked read-only`, kind: "read-only" };
	}
	const fallback = config.policy.default;
	if (fallback !== "auto") return { level: fallback, reason: "default policy", kind: "default" };
	if (readOnlyTool) return { level: "allow", reason: "marked read-only", kind: "read" };
	if (tool.annotations?.destructiveHint === true) return { level: "ask", reason: `${tool.id} is marked destructive`, kind: "destructive" };
	return { level: "allow", reason: "default", kind: "default" };
}

/** The human's answer to an `ask` decision, and how it came. */
export interface ApprovalOutcome {
	approved: boolean;
	/** For the agent and the trace: "declined in the Plugboard app", "no answer within 2 minutes". */
	detail: string;
	/** Where the answer came from: app, cli, terminal, timeout, cancelled. */
	channel: string;
}

/** Asks the human about one call. `signal` aborts when the caller gives up (a cancelled script). */
export type Approver = (tool: CatalogTool, args: unknown, decision: Decision, signal?: AbortSignal) => Promise<ApprovalOutcome>;

export class PolicyBlockedError extends Error {
	constructor(
		readonly tool: string,
		readonly decision: Decision,
		hint: string,
	) {
		super(`${tool} was blocked (${decision.reason}). ${hint}`);
		this.name = "PolicyBlockedError";
	}
}
