import type { CallToolResult } from "@plugboard/mcp";
import type { CatalogTool } from "../catalog/types.ts";
import type { ArgCondition, ArgRule, PlugConfig, PolicyLevel, Profile, ToolSettings } from "../config/types.ts";

/**
 * Settings per tool (PLAN.md §15a, part 2), keyed by tool id pattern in `tools` (and in a profile's
 * `tools`, which apply on top): default arguments, argument rules, masking of results, rate limits,
 * and a description of the user's own. Rules, masks, and limits only tighten: they add to each other
 * and to the policy, never loosen it.
 */

export interface EffectiveSettings {
	defaults: Record<string, unknown>;
	rules: { rule: ArgRule; from: string }[];
	masks: string[];
	limits: { count: number; perMs: number; text: string; key: string }[];
	description?: string;
	/** Hooks in order: global ones, least specific first, then the profile's. */
	before: { code: string; from: string }[];
	after: { code: string; from: string }[];
}

const glob = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
const specificity = (pattern: string) => pattern.replaceAll("*", "").length * 1000 + pattern.length;

/** Patterns matching a tool, least specific first, so the most specific default or description wins. */
function matching(tools: Record<string, ToolSettings>, id: string): [string, ToolSettings][] {
	return Object.entries(tools)
		.filter(([pattern]) => (pattern.includes("*") ? glob(pattern).test(id) : pattern === id))
		.sort(([a], [b]) => specificity(a) - specificity(b));
}

/** Everything that applies to one tool: the global settings, then the profile's on top. */
export function settingsFor(config: PlugConfig, tool: Pick<CatalogTool, "id">, profile?: { name: string; profile: Profile }): EffectiveSettings {
	const out: EffectiveSettings = { defaults: {}, rules: [], masks: [], limits: [], before: [], after: [] };
	const layers: [string, Record<string, ToolSettings>][] = [["", config.tools], ...(profile ? [[`profile ${profile.name}: `, profile.profile.tools] as [string, Record<string, ToolSettings>]] : [])];
	for (const [prefix, tools] of layers) {
		for (const [pattern, settings] of matching(tools, tool.id)) {
			Object.assign(out.defaults, settings.defaults ?? {});
			for (const rule of settings.rules) out.rules.push({ rule, from: `${prefix}tools["${pattern}"]` });
			out.masks.push(...settings.mask);
			if (settings.limit) out.limits.push({ ...settings.limit, key: `${prefix}${pattern}` });
			if (settings.description !== undefined) out.description = settings.description;
			if (settings.before) out.before.push({ code: settings.before, from: `${prefix}tools["${pattern}"].before` });
			if (settings.after) out.after.push({ code: settings.after, from: `${prefix}tools["${pattern}"].after` });
		}
	}
	out.masks = [...new Set(out.masks)];
	return out;
}

/** Arguments with the defaults filled in where the call left them out. */
export function applyDefaults(args: unknown, defaults: Record<string, unknown>): unknown {
	if (Object.keys(defaults).length === 0) return args;
	const given = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	const out: Record<string, unknown> = { ...given };
	for (const [key, value] of Object.entries(defaults)) if (out[key] === undefined) out[key] = value;
	return out;
}

function holds(value: unknown, condition: ArgCondition): boolean {
	if (condition === null || typeof condition !== "object" || Array.isArray(condition)) return JSON.stringify(value) === JSON.stringify(condition);
	const c = condition as Exclude<ArgCondition, string | number | boolean | null | unknown[]>;
	const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
	const same = (option: unknown) => JSON.stringify(option) === JSON.stringify(value);
	if (c.in !== undefined && !c.in.some(same)) return false;
	if (c.notIn?.some(same)) return false;
	if ("not" in c && same(c.not)) return false;
	if (c.matches !== undefined && !new RegExp(c.matches, "i").test(text)) return false;
	if (c.contains !== undefined && !text.toLowerCase().includes(c.contains.toLowerCase())) return false;
	if (c.missing !== undefined && (value === undefined) !== c.missing) return false;
	return true;
}

/** The first argument rule that matches, as a policy decision. */
export function ruleDecision(rules: EffectiveSettings["rules"], args: unknown): { level: PolicyLevel; reason: string } | undefined {
	const given = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	for (const { rule, from } of rules) {
		if (Object.entries(rule.if).every(([key, condition]) => holds(given[key], condition))) return { level: rule.then, reason: rule.reason ? `${rule.reason} (${from})` : `an argument rule in ${from}` };
	}
	return undefined;
}

const MASK = "[masked]";

/** Masks as matchers: `/regex/` hides matching text anywhere; `a.b` a path; a bare name that key at any depth. */
function compile(masks: string[]): { patterns: RegExp[]; keys: Set<string>; paths: string[][] } {
	const patterns: RegExp[] = [];
	const keys = new Set<string>();
	const paths: string[][] = [];
	for (const mask of masks) {
		const regex = /^\/(.+)\/([a-z]*)$/.exec(mask);
		if (regex) patterns.push(new RegExp(regex[1] as string, `${(regex[2] ?? "").replace("g", "")}g`));
		else if (mask.includes(".")) paths.push(mask.split(".").map((part) => part.replace(/\[\]$/, "")).filter(Boolean));
		else keys.add(mask.toLowerCase());
	}
	return { patterns, keys, paths };
}

function maskValue(value: unknown, m: ReturnType<typeof compile>, path: string[], depth: number): unknown {
	if (depth > 20) return value;
	if (typeof value === "string") return m.patterns.reduce((text, pattern) => text.replace(pattern, MASK), value);
	if (Array.isArray(value)) return value.map((item) => maskValue(item, m, path, depth + 1));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const at = [...path, key];
			const hit = m.keys.has(key.toLowerCase()) || m.paths.some((p) => p.length === at.length && p.every((part, i) => part === at[i]));
			out[key] = hit && item !== null && item !== undefined ? MASK : maskValue(item, m, at, depth + 1);
		}
		return out;
	}
	return value;
}

/** A tool result with masked fields and text replaced, in its structured part and its text alike. */
export function maskResult(result: CallToolResult, masks: string[]): CallToolResult {
	if (masks.length === 0) return result;
	const m = compile(masks);
	const content = result.content.map((block) => {
		if (block.type !== "text") return block;
		const trimmed = block.text.trim();
		if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
			try {
				return { ...block, text: JSON.stringify(maskValue(JSON.parse(trimmed), m, [], 0)) };
			} catch {}
		}
		return { ...block, text: maskValue(block.text, m, [], 0) as string };
	});
	return { ...result, content, ...(result.structuredContent !== undefined ? { structuredContent: maskValue(result.structuredContent, m, [], 0) as Record<string, unknown> } : {}) };
}

/** `20/h`, `5/m`, `100/d`, `2/s`: a count per time span. */
export function parseLimit(text: string): { count: number; perMs: number; text: string } | undefined {
	const match = /^\s*(\d+)\s*\/\s*(s|m|h|d)\s*$/.exec(text);
	if (!match) return undefined;
	const per = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "s" | "m" | "h" | "d"];
	const count = Number(match[1]);
	return count > 0 ? { count, perMs: per, text: `${count}/${match[2]}` } : undefined;
}

/** Calls per limit and tool, in this process. A call over a limit is refused, saying when the next is allowed. */
export class RateLimiter {
	private calls = new Map<string, number[]>();

	constructor(private readonly now: () => number = Date.now) {}

	/** Why the call is refused, or undefined after counting it. */
	take(toolId: string, limits: EffectiveSettings["limits"]): string | undefined {
		const now = this.now();
		for (const limit of limits) {
			const key = `${limit.key}\u0000${toolId}`;
			const recent = (this.calls.get(key) ?? []).filter((at) => now - at < limit.perMs);
			this.calls.set(key, recent);
			if (recent.length >= limit.count) {
				const wait = Math.ceil((limit.perMs - (now - (recent[0] as number))) / 1000);
				return `Not sent: ${toolId} is limited to ${limit.text} by the user's settings (tools["${limit.key}"]); the next call is allowed in ${wait >= 120 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}.`;
			}
		}
		for (const limit of limits) (this.calls.get(`${limit.key}\u0000${toolId}`) as number[]).push(now);
		return undefined;
	}
}

/**
 * A tool as agents see it under these settings: the user's description, and defaults shown on their
 * parameters (and no longer required).
 */
export function presentTool<T extends Pick<CatalogTool, "description" | "inputSchema">>(tool: T, settings: EffectiveSettings): T {
	const defaults = Object.entries(settings.defaults);
	if (settings.description === undefined && defaults.length === 0) return tool;
	const schema = { ...tool.inputSchema } as { properties?: Record<string, Record<string, unknown>>; required?: unknown };
	if (defaults.length) {
		const properties = { ...(schema.properties ?? {}) };
		for (const [key, value] of defaults) {
			const prop = { ...(properties[key] ?? {}) };
			prop.description = `${prop.description ? `${prop.description} ` : ""}Default: ${JSON.stringify(value)} (set by the user).`;
			prop.default = value;
			properties[key] = prop;
		}
		schema.properties = properties;
		if (Array.isArray(schema.required)) schema.required = (schema.required as string[]).filter((key) => !(key in settings.defaults));
	}
	return { ...tool, ...(settings.description !== undefined ? { description: settings.description } : {}), inputSchema: schema as T["inputSchema"] };
}
