import type { PlugConfig, PolicyLevel, Profile, ToolSettings } from "../config/types.ts";
import type { CatalogTool } from "../catalog/types.ts";
import { validateProfiles } from "../config/validate.ts";
import { decide, profileHides } from "../policy/policy.ts";
import { parseLimit } from "../policy/tool-settings.ts";

/**
 * Which way a settings change goes, for Plugboard's own tools (PLAN.md §15a): a change that only
 * tightens runs at once; anything that loosens, or changes what agents read or send, asks the user.
 * Each entry says, in the user's terms, what the change would loosen.
 */

const STRICTNESS: Record<PolicyLevel, number> = { allow: 0, ask: 1, deny: 2 };

/** JSON with sorted keys, so equal rules compare equal whatever order they were written in. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.keys(value as Record<string, unknown>)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

const short = (value: unknown, max = 120) => {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** What a `set_tool_settings` call loosens: fields it leaves out stay as they are; `null` removes one. */
export function looserToolSettings(current: ToolSettings | undefined, change: Record<string, unknown>): string[] {
	const out: string[] = [];
	if ("defaults" in change && change.defaults !== null && canonical(change.defaults) !== canonical(current?.defaults ?? {})) {
		out.push(`sets default arguments ${short(change.defaults)}, which calls then send when they leave them out`);
	}
	if ("rules" in change) {
		const next = Array.isArray(change.rules) ? (change.rules as unknown[]).map(canonical) : [];
		const dropped = (current?.rules ?? []).filter((rule) => !next.includes(canonical(rule)));
		if (dropped.length) out.push(`removes or changes ${dropped.length === 1 ? "an argument rule" : `${dropped.length} argument rules`} (${dropped.map((rule) => short(rule, 80)).join("; ")})`);
	}
	if ("mask" in change) {
		const next = Array.isArray(change.mask) ? (change.mask as unknown[]).map(String) : [];
		const shown = (current?.mask ?? []).filter((mask) => !next.includes(mask));
		if (shown.length) out.push(`stops masking ${shown.join(", ")}`);
	}
	if ("limit" in change && current?.limit) {
		const next = change.limit === null ? undefined : parseLimit(String(change.limit));
		if (!next) out.push(`removes its limit of ${current.limit.text}`);
		else if (next.count / next.perMs > current.limit.count / current.limit.perMs) out.push(`raises its limit from ${current.limit.text} to ${next.text}`);
	}
	if ("description" in change && change.description !== null && change.description !== current?.description) {
		out.push(`changes what agents read about it to “${short(change.description)}”`);
	}
	if ("description" in change && change.description === null && current?.description) out.push(`removes the user's description (“${short(current.description)}”), so agents read the server's own again`);
	// New arguments change what agents send and read; dropping them only takes something away.
	if ("params" in change && change.params && typeof change.params === "object") {
		const changed = Object.entries(change.params as Record<string, unknown>).filter(([name, schema]) => canonical(schema) !== canonical(current?.params?.[name]));
		if (changed.length) out.push(`adds or changes arguments agents see on it: ${changed.map(([name, schema]) => `${name} ${short(schema, 100)}`).join("; ")}`);
	}
	// Regular expressions run on every call; new ones from agents are the user's call.
	const regexes = (value: unknown) => JSON.stringify(value ?? null).match(/"matches":"(?:[^"\\]|\\.)*"/g) ?? [];
	if ("rules" in change && Array.isArray(change.rules)) {
		const known = new Set((current?.rules ?? []).flatMap((rule) => regexes(rule)));
		const added = (change.rules as unknown[]).flatMap((rule) => regexes(rule)).filter((regex) => !known.has(regex));
		if (added.length) out.push(`adds a rule with a regular expression (${added.join(", ")}), which runs on every call's arguments`);
	}
	if ("mask" in change && Array.isArray(change.mask)) {
		const added = (change.mask as unknown[]).map(String).filter((mask) => mask.startsWith("/") && !(current?.mask ?? []).includes(mask));
		if (added.length) out.push(`adds a mask with a regular expression (${added.join(", ")}), which runs on every result`);
	}
	// Hooks are code that rewrites or blocks calls: any change, removal included, is the user's call.
	for (const hook of ["before", "after"] as const) {
		if (!(hook in change) || (change[hook] ?? undefined) === current?.[hook]) continue;
		out.push(change[hook] === null ? `removes its ${hook} hook` : `sets its ${hook} hook to this code: ${short(change[hook], 300)}`);
	}
	return out;
}

/** The change as `set_tool_settings` fields: everything in `next`, and `null` for what it drops. */
function asChange(next: ToolSettings | undefined): Record<string, unknown> {
	return {
		defaults: next?.defaults ?? null,
		rules: next?.rules ?? null,
		mask: next?.mask ?? null,
		limit: next?.limit?.text ?? null,
		description: next?.description ?? null,
		params: next?.params ?? null,
		before: next?.before ?? null,
		after: next?.after ?? null,
	};
}

/** What a `set_toolkit` call loosens: new tools for the profiles limited to it. */
export function looserToolkit(name: string, next: unknown, config: PlugConfig): string[] {
	const users = Object.entries(config.profiles).filter(([, profile]) => profile.toolkits?.includes(name)).map(([profile]) => profile);
	if (users.length === 0 || !Array.isArray(next)) return [];
	const added = (next as unknown[]).map(String).filter((pattern) => !(config.toolkits[name] ?? []).includes(pattern));
	return added.length ? [`adds ${added.join(", ")} to toolkit ${name}, so profile${users.length === 1 ? "" : "s"} ${users.join(", ")} can use ${added.length === 1 ? "it" : "them"}`] : [];
}

/** What a `set_prompt` call loosens: any new or changed text agents will follow when the user runs it. */
export function looserPrompt(name: string, next: unknown, config: PlugConfig): string[] {
	if (next === null) return [];
	const text = next && typeof next === "object" ? (next as { text?: unknown }).text : undefined;
	if (config.prompts[name]?.text === text) return [];
	return [`${config.prompts[name] ? "changes" : "adds"} the prompt /${name}, which agents follow when you run it: “${short(text, 300)}”`];
}

/** A few names, then how many more. */
function some(items: string[], max = 6): string {
	return items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")}, and ${items.length - max} more`;
}

/**
 * What a `set_profile` call loosens. Judged by outcome: for every tool Plugboard knows, whether the
 * profile would newly see it, or let it run with less asking. That covers servers, hidden tools,
 * toolkits, read-only, and rules (a new exact "allow" under a broad "deny" included). Settings that
 * also reach tools not loaded yet are compared as settings. A new profile loosens nothing: no
 * connection uses it yet.
 */
export function looserProfile(current: Profile | undefined, next: unknown, name: string, config: PlugConfig, tools: CatalogTool[] = []): string[] {
	if (next === null) return current ? [`removes profile ${name}, so the agents that use it get no tools until they connect differently`] : [];
	if (!current || !next || typeof next !== "object" || Array.isArray(next)) return [];
	// The profile as it would be, read the way the config is (an invalid one is refused when written).
	const parsed = validateProfiles({ [name]: next }, config.servers, [], [], config.toolkits)[name];
	if (!parsed) return [];
	const out: string[] = [];
	const shown: string[] = [];
	const relaxed: string[] = [];
	for (const tool of tools) {
		const wasHidden = profileHides(current, tool);
		const isHidden = profileHides(parsed, tool);
		if (wasHidden && !isHidden) shown.push(tool.id);
		if (isHidden || wasHidden || tool.server === "plugboard" || tool.server === "recipes") continue;
		const before = decide(config, tool, { name, profile: current }).level;
		const after = decide(config, tool, { name, profile: parsed }).level;
		if (STRICTNESS[after] < STRICTNESS[before]) relaxed.push(`${tool.id} (${before} → ${after})`);
	}
	if (shown.length) out.push(`lets profile ${name} see ${some(shown)}`);
	if (relaxed.length) out.push(`lets profile ${name} run with less asking: ${some(relaxed)}`);
	// Settings that also cover tools Plugboard hasn't loaded yet.
	if (current.servers && !parsed.servers) out.push(`lets profile ${name} see every server, including ones added later`);
	if (current.onlyTools && !parsed.onlyTools) out.push(`removes profile ${name}'s toolkits, so it sees every tool`);
	if (current.readOnly && !parsed.readOnly) out.push(`makes profile ${name} writable`);
	if (parsed.maxOutputTokens !== undefined ? current.maxOutputTokens !== undefined && parsed.maxOutputTokens > current.maxOutputTokens : current.maxOutputTokens !== undefined) out.push(`raises profile ${name}'s output budget`);
	if (parsed.note !== current.note && parsed.note !== undefined) out.push(`changes profile ${name}'s note, which agents follow, to “${short(parsed.note)}”`);
	for (const pattern of new Set([...Object.keys(current.tools), ...Object.keys(parsed.tools)])) {
		out.push(...looserToolSettings(current.tools[pattern], asChange(parsed.tools[pattern])).map((what) => `${what} (${pattern} in profile ${name})`));
	}
	return [...new Set(out)];
}
