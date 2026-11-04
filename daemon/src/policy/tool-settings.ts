import type { CallToolResult } from "@plugboard/mcp";
import type { CatalogTool } from "../catalog/types.ts";
import type { AddedParam, ArgCondition, ArgRule, PlugConfig, PolicyLevel, Profile, ToolSettings } from "../config/types.ts";
import { matchesPattern, specificity } from "./policy.ts";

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
	/** Arguments added by the user (the most specific pattern wins per name), with where each came from. */
	params: Record<string, { schema: AddedParam; from: string }>;
	/** Hooks in order: global ones, least specific first, then the profile's. */
	before: { code: string; from: string }[];
	after: { code: string; from: string }[];
}

/** Patterns matching a tool, least specific first, so the most specific default or description wins. */
function matching(tools: Record<string, ToolSettings>, id: string): [string, ToolSettings][] {
	return Object.entries(tools)
		.filter(([pattern]) => matchesPattern(pattern, id))
		.sort(([a], [b]) => specificity(a) - specificity(b));
}

/** Everything that applies to one tool: the global settings, then the profile's on top. */
export function settingsFor(config: PlugConfig, tool: Pick<CatalogTool, "id">, profile?: { name: string; profile: Profile }): EffectiveSettings {
	const out: EffectiveSettings = { defaults: {}, rules: [], masks: [], limits: [], params: {}, before: [], after: [] };
	const layers: [string, Record<string, ToolSettings>][] = [["", config.tools], ...(profile ? [[`profile ${profile.name}: `, profile.profile.tools] as [string, Record<string, ToolSettings>]] : [])];
	for (const [prefix, tools] of layers) {
		for (const [pattern, settings] of matching(tools, tool.id)) {
			Object.assign(out.defaults, settings.defaults ?? {});
			for (const rule of settings.rules) out.rules.push({ rule, from: `${prefix}tools["${pattern}"]` });
			out.masks.push(...settings.mask);
			if (settings.limit) out.limits.push({ ...settings.limit, key: `${prefix}${pattern}` });
			if (settings.description !== undefined) out.description = settings.description;
			for (const [name, schema] of Object.entries(settings.params ?? {})) out.params[name] = { schema, from: `${prefix}tools["${pattern}"].params` };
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
	// The text a regex sees is capped, so even a slow pattern finishes quickly.
	if (c.matches !== undefined && !new RegExp(c.matches, "i").test(text.slice(0, MAX_REGEX_INPUT))) return false;
	if (c.contains !== undefined && !text.toLowerCase().includes(c.contains.toLowerCase())) return false;
	if (c.missing !== undefined && (value === undefined) !== c.missing) return false;
	return true;
}

/** Longest text a rule's or a mask's regular expression runs on. */
const MAX_REGEX_INPUT = 10_000;
const STRICTNESS: Record<PolicyLevel, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * A regular expression that can take exponential time: a quantified group that is itself
 * quantified, like `(a+)+` or `(\w*)*`. Refused in rules and masks.
 */
export function slowRegex(source: string): boolean {
	return /\([^()]*[+*][^()]*\)\s*[+*{]/.test(source) || /\([^()]*\|[^()]*\)\s*[+*]/.test(source) && /\([^()]*([a-z\\.])[^()]*\|[^()]*\1/.test(source);
}

/**
 * The strictest of the argument rules that match, as a policy decision. Every matching rule counts,
 * so a rule can only tighten: adding an "allow" rule never switches another rule off.
 */
export function ruleDecision(rules: EffectiveSettings["rules"], args: unknown): { level: PolicyLevel; reason: string } | undefined {
	const given = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	let strictest: { level: PolicyLevel; reason: string } | undefined;
	for (const { rule, from } of rules) {
		if (!Object.entries(rule.if).every(([key, condition]) => holds(given[key], condition))) continue;
		if (!strictest || STRICTNESS[rule.then] > STRICTNESS[strictest.level]) strictest = { level: rule.then, reason: rule.reason ? `${rule.reason} (${from})` : `an argument rule in ${from}` };
	}
	return strictest;
}

const MASK = "[masked]";

type Masker = { patterns: RegExp[]; keys: Set<string>; paths: string[][]; inText?: RegExp };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Masks as matchers: `/regex/` hides matching text anywhere; `a.b` a path; a bare name that key at any depth. */
function compile(masks: string[]): Masker {
	const patterns: RegExp[] = [];
	const keys = new Set<string>();
	const paths: string[][] = [];
	for (const mask of masks) {
		const regex = /^\/(.+)\/([a-z]*)$/.exec(mask);
		if (regex) patterns.push(new RegExp(regex[1] as string, `${(regex[2] ?? "").replace("g", "")}g`));
		else if (mask.includes(".")) paths.push(mask.split(".").map((part) => part.replace(/\[\]$/, "")).filter(Boolean));
		else keys.add(mask.toLowerCase());
	}
	// In text that isn't JSON as a whole (JSON inside prose, logs): "key": value pairs, for keys and the last part of paths.
	const names = [...keys, ...paths.map((p) => p.at(-1) as string)].filter(Boolean);
	const inText = names.length ? new RegExp(`("(?:${names.map(escape).join("|")})"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|-?\\d[\\d.eE+-]*|true|false)`, "gi") : undefined;
	return { patterns, keys, paths, ...(inText ? { inText } : {}) };
}

/** Text with masks applied: JSON in it is parsed and masked; other text by key pairs and patterns. */
function maskText(text: string, m: Masker, depth: number): string {
	const trimmed = text.trim();
	if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length > 1) {
		try {
			return JSON.stringify(maskValue(JSON.parse(trimmed), m, [], depth + 1));
		} catch {}
	}
	let out = m.inText ? text.replace(m.inText, `$1"${MASK}"`) : text;
	for (const pattern of m.patterns) {
		pattern.lastIndex = 0;
		// Long text is masked in pieces, so no pattern runs on more than a bounded stretch at once.
		out = out.length <= MAX_REGEX_INPUT * 10 ? out.replace(pattern, MASK) : out.match(new RegExp(`[\\s\\S]{1,${MAX_REGEX_INPUT}}`, "g"))?.map((part) => part.replace(pattern, MASK)).join("") ?? out;
	}
	return out;
}

function maskValue(value: unknown, m: Masker, path: string[], depth: number): unknown {
	// Too deep to look into: hidden whole, never passed on unmasked.
	if (depth > 20) return value === null || typeof value !== "object" ? value : MASK;
	if (typeof value === "string") return maskText(value, m, depth);
	if (typeof value === "number" && m.patterns.some((pattern) => ((pattern.lastIndex = 0), pattern.test(String(value))))) return MASK;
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
		if (block.type === "text") return { ...block, text: maskText(block.text, m, 0) };
		// Embedded resources carry text too.
		if (block.type === "resource" && typeof (block.resource as { text?: unknown }).text === "string") {
			return { ...block, resource: { ...block.resource, text: maskText((block.resource as { text: string }).text, m, 0) } } as typeof block;
		}
		return block;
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
	const allDefaults = defaultsFor(tool, settings);
	const defaults = Object.entries(allDefaults);
	const added = Object.entries(addedParams(tool, settings));
	if (settings.description === undefined && defaults.length === 0 && added.length === 0) return tool;
	const schema = { ...tool.inputSchema } as { properties?: Record<string, Record<string, unknown>>; required?: unknown };
	if (added.length) {
		// The server's own argument of the same name wins: an added one never hides it.
		const { properties = {}, required } = schema;
		schema.properties = { ...properties, ...Object.fromEntries(added.map(([name, param]) => [name, asProperty(param)])) };
		const must = added.filter(([, param]) => param.required === true).map(([name]) => name);
		if (must.length) schema.required = [...(Array.isArray(required) ? (required as string[]) : []), ...must];
	}
	if (defaults.length) {
		const properties = { ...(schema.properties ?? {}) };
		for (const [key, value] of defaults) {
			const prop = { ...(properties[key] ?? {}) };
			prop.description = `${prop.description ? `${prop.description} ` : ""}Default: ${JSON.stringify(value)} (set by the user).`;
			prop.default = value;
			properties[key] = prop;
		}
		schema.properties = properties;
		if (Array.isArray(schema.required)) schema.required = (schema.required as string[]).filter((key) => !(key in allDefaults));
	}
	return { ...tool, ...(settings.description !== undefined ? { description: settings.description } : {}), inputSchema: schema as T["inputSchema"] };
}

/** Error text with the same masks as results: an upstream error can quote what it was given. */
export function maskMessage(message: string, masks: string[]): string {
	return masks.length ? maskText(message, compile(masks), 0) : message;
}

/** The server's own argument names. */
function ownParams(tool: Pick<CatalogTool, "inputSchema">): Set<string> {
	return new Set(Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}));
}

/** The user's added arguments that this tool doesn't already have. */
export function addedParams(tool: Pick<CatalogTool, "inputSchema">, settings: EffectiveSettings): Record<string, AddedParam> {
	const own = ownParams(tool);
	return Object.fromEntries(Object.entries(settings.params).filter(([name]) => !own.has(name)).map(([name, { schema }]) => [name, schema]));
}

/**
 * Every default for this tool: an added argument's own `default`, then the `defaults` setting on top
 * (it wins for the same name).
 */
export function defaultsFor(tool: Pick<CatalogTool, "inputSchema">, settings: EffectiveSettings): Record<string, unknown> {
	const fromParams = Object.entries(addedParams(tool, settings)).filter(([, param]) => param.default !== undefined);
	if (fromParams.length === 0) return settings.defaults;
	return { ...Object.fromEntries(fromParams.map(([name, param]) => [name, param.default])), ...settings.defaults };
}

/** An added argument as a schema property: `required` is said on the object, not on the property. */
function asProperty(param: AddedParam): Record<string, unknown> {
	const { required: _required, ...property } = param;
	return property;
}

/**
 * The added arguments as their own small tool, so the argument check can say what's wrong with them
 * (missing, wrong type, not one of the options) before the hooks see them.
 */
export function addedParamsTool<T extends Pick<CatalogTool, "id" | "inputSchema">>(tool: T, settings: EffectiveSettings): T | undefined {
	const added = Object.entries(addedParams(tool, settings));
	if (added.length === 0) return undefined;
	const required = added.filter(([, param]) => param.required === true).map(([name]) => name);
	return { ...tool, inputSchema: { type: "object", properties: Object.fromEntries(added.map(([name, param]) => [name, asProperty(param)])), ...(required.length ? { required } : {}) } };
}

/** Arguments without the added ones: the server never sees them (a before hook has used them by now). */
export function withoutAddedParams(args: unknown, tool: Pick<CatalogTool, "inputSchema">, settings: EffectiveSettings): unknown {
	const added = Object.keys(addedParams(tool, settings));
	if (added.length === 0 || !args || typeof args !== "object" || Array.isArray(args)) return args;
	const out = { ...(args as Record<string, unknown>) };
	for (const name of added) delete out[name];
	return out;
}
