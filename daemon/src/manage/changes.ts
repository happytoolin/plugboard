import type { PlugConfig, PolicyLevel, Profile, ToolSettings } from "../config/types.ts";
import { validateTools } from "../config/validate.ts";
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

/** What a `set_profile` call loosens. A new profile loosens nothing: no connection uses it yet. */
export function looserProfile(current: Profile | undefined, next: unknown, name: string, config: PlugConfig): string[] {
	if (next === null) return current ? [`removes profile ${name}, so the agents that use it get no tools until they connect differently`] : [];
	if (!current || !next || typeof next !== "object" || Array.isArray(next)) return [];
	const raw = next as Record<string, unknown>;
	const out: string[] = [];
	const servers = Array.isArray(raw.servers) ? (raw.servers as unknown[]).map(String) : undefined;
	if (current.servers && !servers) out.push(`lets profile ${name} see every server`);
	else if (current.servers && servers) {
		const added = servers.filter((server) => !current.servers?.includes(server));
		if (added.length) out.push(`adds ${added.join(", ")} to profile ${name}`);
	}
	const hidden = Array.isArray(raw.hideTools) ? (raw.hideTools as unknown[]).map(String) : [];
	const shown = current.hideTools.filter((pattern) => !hidden.includes(pattern));
	if (shown.length) out.push(`shows ${shown.join(", ")} to profile ${name} again`);
	if (current.readOnly && raw.readOnly !== true) out.push(`makes profile ${name} writable`);
	const policy = raw.policy && typeof raw.policy === "object" ? (raw.policy as Record<string, string>) : {};
	for (const [pattern, level] of Object.entries(current.policy)) {
		const now = policy[pattern] as PolicyLevel | undefined;
		if (!now || (STRICTNESS[now] ?? 0) < STRICTNESS[level]) out.push(`relaxes profile ${name}'s rule "${pattern}" (${level} → ${now ?? "none"})`);
	}
	const tokens = typeof raw.maxOutputTokens === "number" ? raw.maxOutputTokens : undefined;
	if (current.maxOutputTokens !== undefined && (tokens === undefined || tokens > current.maxOutputTokens)) out.push(`raises profile ${name}'s output budget`);
	if ((typeof raw.note === "string" ? raw.note.trim() : undefined) !== current.note && raw.note !== undefined) out.push(`changes profile ${name}'s note, which agents follow, to “${short(raw.note)}”`);
	const tools = validateTools(raw.tools ?? {}, `profiles.${name}.tools`, [], []);
	for (const pattern of new Set([...Object.keys(current.tools), ...Object.keys(tools)])) {
		out.push(...looserToolSettings(current.tools[pattern], asChange(tools[pattern])).map((what) => `${what} (${pattern} in profile ${name})`));
	}
	void config;
	return out;
}
