import type { CatalogTool } from "../catalog/types.ts";
import type { PlugConfig, PolicyLevel } from "../config/types.ts";

/**
 * Who may call what (PLAN.md §9). Order: an exact rule on the tool id, then the most specific glob
 * rule, then the server's `readOnly`, then the default. The `auto` default follows the tool's
 * annotations, which are hints from the server, so explicit rules win over them.
 *
 * On a read-only server, a tool not marked read-only can only be unlocked by a rule that names it
 * exactly. A pattern like `vercel__*` = allow would otherwise unlock every write on a server the user
 * marked read-only; patterns there can only make things stricter.
 */
export interface Decision {
	level: PolicyLevel;
	reason: string;
}

/** `*` matches any run of characters, including `__`. */
function globToRegExp(pattern: string): RegExp {
	return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

/** More literal characters means more specific; ties go to the longer pattern. */
function specificity(pattern: string): number {
	return pattern.replaceAll("*", "").length * 1000 + pattern.length;
}

export function decide(config: PlugConfig, tool: CatalogTool): Decision {
	const rules = config.policy.rules;
	const exact = rules[tool.id];
	if (exact) return { level: exact, reason: `rule "${tool.id}"` };
	const glob = Object.keys(rules)
		.filter((pattern) => pattern.includes("*") && globToRegExp(pattern).test(tool.id))
		.sort((a, b) => specificity(b) - specificity(a))[0];
	const readOnlyTool = tool.annotations?.readOnlyHint === true;
	const lockedByReadOnly = config.servers[tool.server]?.readOnly === true && !readOnlyTool;
	if (glob && !(lockedByReadOnly && rules[glob] !== "deny")) return { level: rules[glob] as PolicyLevel, reason: `rule "${glob}"` };

	if (lockedByReadOnly) {
		return { level: "deny", reason: `${tool.server} is read-only, and ${tool.id} is not marked read-only` };
	}
	const fallback = config.policy.default;
	if (fallback !== "auto") return { level: fallback, reason: "default policy" };
	if (readOnlyTool) return { level: "allow", reason: "marked read-only" };
	if (tool.annotations?.destructiveHint === true) return { level: "ask", reason: `${tool.id} is marked destructive` };
	return { level: "allow", reason: "default" };
}

/** Asks the human. Resolves true to allow this one call. */
export type Approver = (tool: CatalogTool, args: unknown, decision: Decision) => Promise<boolean>;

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
