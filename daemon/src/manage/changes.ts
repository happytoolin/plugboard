import type { PlugConfig, ToolSettings } from "../config/types.ts";
import { parseLimit } from "../policy/tool-settings.ts";
import { canonicalJson } from "../canonical.ts";

/**
 * Which way a settings change goes, for Plugboard's own tools (PLAN.md §15a): a change that only
 * tightens runs at once; anything that loosens, or changes what agents read or send, asks the user.
 * Each entry says, in the user's terms, what the change would loosen.
 */

const short = (value: unknown, max = 120) => {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** What a `set_tool_settings` call loosens: fields it leaves out stay as they are; `null` removes one. */
export function looserToolSettings(current: ToolSettings | undefined, change: Record<string, unknown>): string[] {
	const out: string[] = [];
	if ("defaults" in change && change.defaults !== null && canonicalJson(change.defaults) !== canonicalJson(current?.defaults ?? {})) {
		out.push(`sets default arguments ${short(change.defaults)}, which calls then send when they leave them out`);
	}
	if ("rules" in change) {
		const next = Array.isArray(change.rules) ? (change.rules as unknown[]).map((rule) => canonicalJson(rule)) : [];
		const dropped = (current?.rules ?? []).filter((rule) => !next.includes(canonicalJson(rule)));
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
		const changed = Object.entries(change.params as Record<string, unknown>).filter(([name, schema]) => canonicalJson(schema) !== canonicalJson(current?.params?.[name]));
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

/** What a `set_prompt` call loosens: any new or changed text agents will follow when the user runs it. */
export function looserPrompt(name: string, next: unknown, config: PlugConfig): string[] {
	if (next === null) return [];
	const text = next && typeof next === "object" ? (next as { text?: unknown }).text : undefined;
	if (config.prompts[name]?.text === text) return [];
	return [`${config.prompts[name] ? "changes" : "adds"} the prompt /${name}, which agents follow when you run it: “${short(text, 300)}”`];
}
