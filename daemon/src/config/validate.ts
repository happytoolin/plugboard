import { parseLimit, slowRegex } from "../policy/tool-settings.ts";
import { type AgentChanges, type ArgRule, DEFAULTS, EVENT_NAMES, type EventName, type UserPrompt, type PlugConfig, type PolicyLevel, type Profile, type ServerConfig, type ToolSettings } from "./types.ts";

export interface ValidationResult {
	config: PlugConfig;
	errors: string[];
	warnings: string[];
}

/**
 * Server names become part of tool ids (`linear__list_teams`), so they are limited to letters,
 * digits, `-`, and `_`, and two names may not differ only in `-` versus `_`.
 */
const SERVER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const LEVELS: readonly string[] = ["allow", "ask", "deny"];
const TOP_LEVEL = new Set(["$schema", "servers", "mcpServers", "policy", "codemode", "approvals", "port", "trace", "profiles", "tools", "agentChanges", "toolkits", "prompts", "events"]);
const PROFILE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
/** Keys other clients put in `mcpServers` entries that mean nothing here. */
const IGNORED_SERVER_KEYS = new Set(["type", "transport", "timeout", "autoApprove", "alwaysAllow", "description", "trust"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringRecord = (value: unknown): value is Record<string, string> =>
	isRecord(value) && Object.values(value).every((v) => typeof v === "string");

/** `10m`, `30s`, `1h`, `500ms`, or a number of milliseconds. */
export function parseDuration(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (typeof value !== "string") return undefined;
	const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(value.trim());
	if (!match) return undefined;
	const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
	return Math.round(Number(match[1]) * unit);
}

function positiveInt(value: unknown, fallback: number, path: string, errors: string[]): number {
	if (value === undefined) return fallback;
	if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	errors.push(`${path} must be a positive integer`);
	return fallback;
}

function validateServer(name: string, raw: unknown, errors: string[], warnings: string[]): ServerConfig | undefined {
	const at = `servers.${name}`;
	if (!isRecord(raw)) {
		errors.push(`${at} must be an object`);
		return undefined;
	}
	const known = new Set(["url", "headers", "auth", "clientId", "clientSecret", "command", "args", "env", "cwd", "idleTimeout", "note", "readOnly", "enabled", "disabled", "disabledTools", "unwrap"]);
	for (const key of Object.keys(raw)) {
		if (!known.has(key) && !IGNORED_SERVER_KEYS.has(key)) warnings.push(`${at}.${key} is not a Plugboard setting and is ignored`);
	}
	if (raw.type === "sse" || raw.transport === "sse") warnings.push(`${at}: the legacy SSE transport is not supported; Streamable HTTP is tried instead`);
	const note = raw.note ?? raw.description;
	const common = {
		...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}),
		readOnly: raw.readOnly === true,
		enabled: raw.enabled === false || raw.disabled === true ? false : true,
		disabledTools: Array.isArray(raw.disabledTools) ? raw.disabledTools.filter((name): name is string => typeof name === "string" && name.length > 0) : [],
		unwrap: raw.unwrap === true,
	};
	if (raw.unwrap !== undefined && typeof raw.unwrap !== "boolean") errors.push(`${at}.unwrap must be true or false`);
	if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") errors.push(`${at}.readOnly must be true or false`);
	if (raw.disabledTools !== undefined && (!Array.isArray(raw.disabledTools) || !raw.disabledTools.every((name) => typeof name === "string"))) {
		errors.push(`${at}.disabledTools must be a list of tool names (\`*\` matches anything)`);
	}

	const hasUrl = raw.url !== undefined;
	const hasCommand = raw.command !== undefined;
	if (hasUrl === hasCommand) {
		errors.push(`${at} needs exactly one of "url" (remote server) or "command" (local server)`);
		return undefined;
	}
	if (hasUrl) {
		// `${secret:…}` references may appear in the path and query (resolved when connecting), never in
		// the scheme or host, so a secret can never decide where requests go.
		const rawUrl = typeof raw.url === "string" ? raw.url : "";
		const withReferences = /\$\{(secret|env|cmd):/.test(rawUrl);
		let url: URL | undefined;
		try {
			url = new URL(rawUrl.replace(/\$\{(secret|env|cmd):[^}]*\}/g, "x"));
		} catch {}
		if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
			errors.push(`${at}.url must be an http or https URL`);
			return undefined;
		}
		if (withReferences) {
			const authorityStart = rawUrl.indexOf("//") + 2;
			const pathStart = rawUrl.slice(authorityStart).search(/[/?#]/);
			const schemeAndHost = pathStart === -1 ? rawUrl : rawUrl.slice(0, authorityStart + pathStart);
			if (schemeAndHost.includes("${")) {
				errors.push(`${at}.url may use \${…} references only after the host`);
				return undefined;
			}
		}
		if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
			warnings.push(`${at}.url uses plain http to a remote host; credentials would travel unencrypted`);
		}
		if (raw.headers !== undefined && !isStringRecord(raw.headers)) errors.push(`${at}.headers must map header names to strings`);
		if (raw.auth !== undefined && raw.auth !== "oauth" && raw.auth !== "none") errors.push(`${at}.auth must be "oauth" or "none"`);
		for (const key of ["clientId", "clientSecret"] as const) {
			if (raw[key] !== undefined && typeof raw[key] !== "string") errors.push(`${at}.${key} must be a string`);
		}
		return {
			kind: "http",
			url: withReferences ? rawUrl : url.toString(),
			headers: isStringRecord(raw.headers) ? { ...raw.headers } : {},
			...(raw.auth === "oauth" || raw.auth === "none" ? { auth: raw.auth } : {}),
			...(typeof raw.clientId === "string" ? { clientId: raw.clientId } : {}),
			...(typeof raw.clientSecret === "string" ? { clientSecret: raw.clientSecret } : {}),
			...common,
		};
	}
	if (typeof raw.command !== "string" || !raw.command.trim()) {
		errors.push(`${at}.command must be a non-empty string`);
		return undefined;
	}
	const args = raw.args ?? [];
	if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) errors.push(`${at}.args must be a list of strings`);
	if (raw.env !== undefined && !isStringRecord(raw.env)) errors.push(`${at}.env must map variable names to strings`);
	if (raw.cwd !== undefined && typeof raw.cwd !== "string") errors.push(`${at}.cwd must be a string`);
	const idle = raw.idleTimeout === undefined ? DEFAULTS.idleTimeoutMs : parseDuration(raw.idleTimeout);
	if (idle === undefined) errors.push(`${at}.idleTimeout must look like "10m", "30s", or a number of milliseconds`);
	return {
		kind: "stdio",
		command: raw.command,
		args: Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === "string") : [],
		env: isStringRecord(raw.env) ? { ...raw.env } : {},
		...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
		idleTimeoutMs: idle ?? DEFAULTS.idleTimeoutMs,
		...common,
	};
}

/** Validate a parsed config file. Never throws: problems come back as errors and warnings. */
export function validateConfig(raw: unknown): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	const root = isRecord(raw) ? raw : {};
	if (raw !== undefined && !isRecord(raw)) errors.push("The config must be a JSON object");
	for (const key of Object.keys(root)) if (!TOP_LEVEL.has(key)) warnings.push(`"${key}" is not a Plugboard setting and is ignored`);
	if (root.servers !== undefined && root.mcpServers !== undefined) errors.push('Use either "servers" or "mcpServers", not both');

	const rawServers = root.servers ?? root.mcpServers ?? {};
	const servers: Record<string, ServerConfig> = {};
	const normalized = new Map<string, string>();
	if (!isRecord(rawServers)) errors.push('"servers" must be an object');
	else {
		for (const [name, entry] of Object.entries(rawServers)) {
			if (!SERVER_NAME.test(name)) {
				errors.push(`Server name "${name}" must start with a letter and use only letters, digits, "-" and "_" (48 characters at most)`);
				continue;
			}
			const key = name.toLowerCase().replaceAll("-", "_");
			if (key === "plugboard" || key === "recipes") {
				errors.push(`Server name "${name}" is reserved for Plugboard's own tools and recipes; rename it`);
				continue;
			}
			const clash = normalized.get(key);
			if (clash) {
				errors.push(`Server names "${clash}" and "${name}" would give the same tool ids; rename one`);
				continue;
			}
			normalized.set(key, name);
			const server = validateServer(name, entry, errors, warnings);
			if (server) servers[name] = server;
		}
	}

	const policy = isRecord(root.policy) ? root.policy : {};
	const defaultLevel = policy.default ?? DEFAULTS.policy.default;
	if (defaultLevel !== "auto" && !LEVELS.includes(String(defaultLevel))) errors.push('policy.default must be "auto", "allow", "ask", or "deny"');
	const rules: Record<string, PolicyLevel> = {};
	if (policy.rules !== undefined && !isRecord(policy.rules)) errors.push("policy.rules must map tool patterns to levels");
	for (const [pattern, level] of Object.entries(isRecord(policy.rules) ? policy.rules : {})) {
		if (!LEVELS.includes(String(level))) errors.push(`policy.rules["${pattern}"] must be "allow", "ask", or "deny"`);
		else rules[pattern] = level as PolicyLevel;
	}

	const toolkits = validateToolkits(root.toolkits, errors);
	const profiles = validateProfiles(root.profiles, servers, errors, warnings, toolkits);
	const prompts = validatePrompts(root.prompts, errors);
	const events: Partial<Record<EventName, string>> = {};
	if (root.events !== undefined && !isRecord(root.events)) errors.push("events must map event names to shell commands");
	for (const [name, command] of Object.entries(isRecord(root.events) ? root.events : {})) {
		if (!(EVENT_NAMES as readonly string[]).includes(name)) errors.push(`events["${name}"]: events are ${EVENT_NAMES.join(", ")}`);
		else if (typeof command !== "string" || !command.trim()) errors.push(`events["${name}"] must be a shell command`);
		else events[name as EventName] = command;
	}
	const tools = validateTools(root.tools, "tools", errors, warnings);
	const agentChanges = root.agentChanges ?? "open";
	if (!["open", "ask", "locked"].includes(String(agentChanges))) errors.push('agentChanges must be "open", "ask", or "locked"');

	const codemode = isRecord(root.codemode) ? root.codemode : {};
	const approvals = isRecord(root.approvals) ? root.approvals : {};
	const channel = approvals.channel ?? DEFAULTS.approvals.channel;
	if (!["auto", "client", "app", "cli"].includes(String(channel))) errors.push('approvals.channel must be "auto", "client", "app", or "cli"');
	const traceRaw = isRecord(root.trace) ? root.trace : {};
	if (root.trace !== undefined && !isRecord(root.trace)) errors.push("trace must be an object");
	const payloads = traceRaw.payloads ?? DEFAULTS.trace.payloads;
	if (!["none", "preview", "full"].includes(String(payloads))) errors.push('trace.payloads must be "none", "preview", or "full"');
	if (traceRaw.enabled !== undefined && typeof traceRaw.enabled !== "boolean") errors.push("trace.enabled must be true or false");
	let otlpEndpoint: string | undefined;
	if (traceRaw.otlpEndpoint !== undefined) {
		try {
			otlpEndpoint = new URL(String(traceRaw.otlpEndpoint)).toString();
		} catch {
			errors.push("trace.otlpEndpoint must be a URL, e.g. http://localhost:4318");
		}
	}
	const port = root.port ?? DEFAULTS.port;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) errors.push("port must be an integer from 1024 to 65535");

	return {
		config: {
			servers,
			profiles,
			tools,
			toolkits,
			prompts,
			events,
			agentChanges: (["open", "ask", "locked"].includes(String(agentChanges)) ? agentChanges : "open") as AgentChanges,
			policy: { default: (defaultLevel === "auto" || LEVELS.includes(String(defaultLevel)) ? defaultLevel : "auto") as PlugConfig["policy"]["default"], rules },
			codemode: {
				timeoutMs: positiveInt(codemode.timeoutMs, DEFAULTS.codemode.timeoutMs, "codemode.timeoutMs", errors),
				callTimeoutMs: positiveInt(codemode.callTimeoutMs, DEFAULTS.codemode.callTimeoutMs, "codemode.callTimeoutMs", errors),
				callMaxMs: positiveInt(codemode.callMaxMs, DEFAULTS.codemode.callMaxMs, "codemode.callMaxMs", errors),
				maxCalls: positiveInt(codemode.maxCalls, DEFAULTS.codemode.maxCalls, "codemode.maxCalls", errors),
				maxOutputTokens: positiveInt(codemode.maxOutputTokens, DEFAULTS.codemode.maxOutputTokens, "codemode.maxOutputTokens", errors),
			},
			approvals: {
				channel: (["auto", "client", "app", "cli"].includes(String(channel)) ? channel : "auto") as PlugConfig["approvals"]["channel"],
				timeoutMs: positiveInt(approvals.timeoutMs, DEFAULTS.approvals.timeoutMs, "approvals.timeoutMs", errors),
			},
			port: typeof port === "number" ? port : DEFAULTS.port,
			trace: {
				enabled: traceRaw.enabled !== false,
				payloads: (["none", "preview", "full"].includes(String(payloads)) ? payloads : "preview") as PlugConfig["trace"]["payloads"],
				retentionDays: positiveInt(traceRaw.retentionDays, DEFAULTS.trace.retentionDays, "trace.retentionDays", errors),
				...(otlpEndpoint ? { otlpEndpoint } : {}),
			},
		},
		errors,
		warnings,
	};
}

/** `profiles`: what each agent connection sees. Unknown servers are warned about, not refused. */
export function validateProfiles(raw: unknown, servers: Record<string, ServerConfig>, errors: string[], warnings: string[], toolkits: Record<string, string[]> = {}): Record<string, Profile> {
	const profiles: Record<string, Profile> = {};
	if (raw === undefined) return profiles;
	if (!isRecord(raw)) {
		errors.push("profiles must map profile names to settings");
		return profiles;
	}
	const strings = (value: unknown, at: string): string[] | undefined => {
		if (value === undefined) return undefined;
		if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
			errors.push(`${at} must be a list of names`);
			return undefined;
		}
		return value as string[];
	};
	for (const [name, entry] of Object.entries(raw)) {
		const at = `profiles.${name}`;
		if (!PROFILE_NAME.test(name)) {
			errors.push(`Profile name "${name}" must start with a letter and use only letters, digits, "-" and "_"`);
			continue;
		}
		if (!isRecord(entry)) {
			errors.push(`${at} must be an object`);
			continue;
		}
		for (const key of Object.keys(entry)) if (!["note", "servers", "hideTools", "readOnly", "policy", "maxOutputTokens", "tools", "toolkits"].includes(key)) warnings.push(`${at}.${key} is not a profile setting and is ignored`);
		const list = strings(entry.servers, `${at}.servers`);
		for (const server of list ?? []) if (!servers[server]) warnings.push(`${at}.servers names "${server}", which is not a configured server`);
		if (entry.readOnly !== undefined && typeof entry.readOnly !== "boolean") errors.push(`${at}.readOnly must be true or false`);
		const policy: Record<string, PolicyLevel> = {};
		if (entry.policy !== undefined && !isRecord(entry.policy)) errors.push(`${at}.policy must map tool patterns to levels`);
		for (const [pattern, level] of Object.entries(isRecord(entry.policy) ? entry.policy : {})) {
			if (!LEVELS.includes(String(level))) errors.push(`${at}.policy["${pattern}"] must be "allow", "ask", or "deny"`);
			else policy[pattern] = level as PolicyLevel;
		}
		const maxOutputTokens = entry.maxOutputTokens === undefined ? undefined : positiveInt(entry.maxOutputTokens, 1, `${at}.maxOutputTokens`, errors);
		profiles[name] = {
			...(typeof entry.note === "string" && entry.note.trim() ? { note: entry.note.trim() } : {}),
			...(list ? { servers: list } : {}),
			hideTools: strings(entry.hideTools, `${at}.hideTools`) ?? [],
			readOnly: entry.readOnly === true,
			policy,
			...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
			tools: validateTools(entry.tools, `${at}.tools`, errors, warnings),
		};
		const kits = strings(entry.toolkits, `${at}.toolkits`);
		if (kits) {
			const unknown = kits.filter((kit) => !toolkits[kit]);
			if (unknown.length) errors.push(`${at}.toolkits names ${unknown.map((kit) => `"${kit}"`).join(", ")}, which ${unknown.length === 1 ? "is not a toolkit" : "are not toolkits"}`);
			const profile = profiles[name] as Profile;
			profile.toolkits = kits;
			profile.onlyTools = [...new Set(kits.flatMap((kit) => toolkits[kit] ?? []))];
		}
	}
	return profiles;
}

const CONDITION_KEYS = new Set(["in", "notIn", "not", "matches", "contains", "missing"]);

function regexError(source: string): string | undefined {
	try {
		new RegExp(source);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** `tools`: settings per tool id pattern (defaults, rules, mask, limit, description). */
export function validateTools(raw: unknown, at: string, errors: string[], warnings: string[]): Record<string, ToolSettings> {
	const tools: Record<string, ToolSettings> = {};
	if (raw === undefined) return tools;
	if (!isRecord(raw)) {
		errors.push(`${at} must map tool id patterns to settings`);
		return tools;
	}
	for (const [pattern, entry] of Object.entries(raw)) {
		const where = `${at}["${pattern}"]`;
		if (!/^[A-Za-z0-9_$*]+$/.test(pattern)) {
			errors.push(`${where}: a tool id or pattern uses letters, digits, "_", and "*"`);
			continue;
		}
		if (!isRecord(entry)) {
			errors.push(`${where} must be an object`);
			continue;
		}
		for (const key of Object.keys(entry)) if (!["defaults", "rules", "mask", "limit", "description", "params", "before", "after"].includes(key)) warnings.push(`${where}.${key} is not a tool setting and is ignored`);
		const settings: ToolSettings = { rules: [], mask: [] };
		if (entry.defaults !== undefined) {
			if (isRecord(entry.defaults)) settings.defaults = entry.defaults;
			else errors.push(`${where}.defaults must map argument names to values`);
		}
		if (entry.rules !== undefined && !Array.isArray(entry.rules)) errors.push(`${where}.rules must be a list`);
		for (const [i, rule] of (Array.isArray(entry.rules) ? entry.rules : []).entries()) {
			const r = `${where}.rules[${i}]`;
			if (!isRecord(rule) || !isRecord(rule.if) || !LEVELS.includes(String(rule.then))) {
				errors.push(`${r} must be { "if": { "<argument>": <condition> }, "then": "allow" | "ask" | "deny", "reason"?: "…" }`);
				continue;
			}
			let ok = true;
			for (const [arg, condition] of Object.entries(rule.if)) {
				if (!isRecord(condition)) continue;
				for (const key of Object.keys(condition)) if (!CONDITION_KEYS.has(key)) ((ok = false), errors.push(`${r}.if.${arg}: "${key}" is not a condition (use in, notIn, not, matches, contains, missing)`));
				if (typeof condition.matches === "string" && regexError(condition.matches)) ((ok = false), errors.push(`${r}.if.${arg}.matches is not a regular expression: ${regexError(condition.matches)}`));
				else if (typeof condition.matches === "string" && slowRegex(condition.matches)) ((ok = false), errors.push(`${r}.if.${arg}.matches has a repeated group inside a repeat (like (a+)+), which can take forever; write it without one`));
				if (condition.in !== undefined && !Array.isArray(condition.in)) ((ok = false), errors.push(`${r}.if.${arg}.in must be a list`));
				if (condition.notIn !== undefined && !Array.isArray(condition.notIn)) ((ok = false), errors.push(`${r}.if.${arg}.notIn must be a list`));
				if (condition.contains !== undefined && typeof condition.contains !== "string") ((ok = false), errors.push(`${r}.if.${arg}.contains must be text`));
				if (condition.missing !== undefined && typeof condition.missing !== "boolean") ((ok = false), errors.push(`${r}.if.${arg}.missing must be true or false`));
			}
			if (ok) settings.rules.push({ if: rule.if as ArgRule["if"], then: rule.then as PolicyLevel, ...(typeof rule.reason === "string" && rule.reason.trim() ? { reason: rule.reason.trim() } : {}) });
		}
		if (entry.mask !== undefined && !(Array.isArray(entry.mask) && entry.mask.every((m) => typeof m === "string" && m.length > 0))) errors.push(`${where}.mask must be a list of field names, paths, or /regex/`);
		for (const mask of Array.isArray(entry.mask) ? (entry.mask as string[]) : []) {
			const regex = /^\/(.+)\/([a-z]*)$/.exec(mask);
			if (regex && regexError(regex[1] as string)) errors.push(`${where}.mask "${mask}" is not a regular expression: ${regexError(regex[1] as string)}`);
			else if (regex && slowRegex(regex[1] as string)) errors.push(`${where}.mask "${mask}" has a repeated group inside a repeat (like (a+)+), which can take forever; write it without one`);
			else settings.mask.push(mask);
		}
		if (entry.limit !== undefined) {
			const limit = typeof entry.limit === "string" ? parseLimit(entry.limit) : undefined;
			if (limit) settings.limit = limit;
			else errors.push(`${where}.limit must look like "20/h" (calls per s, m, h, or d)`);
		}
		if (entry.description !== undefined) {
			if (typeof entry.description === "string" && entry.description.trim()) settings.description = entry.description.trim();
			else errors.push(`${where}.description must be text`);
		}
		if (entry.params !== undefined) {
			const problem = paramsProblem(entry.params);
			if (problem) errors.push(`${where}.params: ${problem}`);
			else settings.params = entry.params as ToolSettings["params"];
		}
		for (const hook of ["before", "after"] as const) {
			const code = entry[hook];
			if (code === undefined) continue;
			if (typeof code !== "string" || !code.trim() || code.length > 20_000) {
				errors.push(`${where}.${hook} must be JavaScript (at most 20,000 characters)`);
				continue;
			}
			try {
				// Parsed, not run: the body of an async function with args (and result) in scope.
				new ((async () => {}).constructor as new (...params: string[]) => unknown)("args", "result", "block", code);
				settings[hook] = code;
			} catch (error) {
				errors.push(`${where}.${hook} does not parse: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		tools[pattern] = settings;
	}
	return tools;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

/** `toolkits`: named groups of tool id patterns. */
function validateToolkits(raw: unknown, errors: string[]): Record<string, string[]> {
	const toolkits: Record<string, string[]> = {};
	if (raw === undefined) return toolkits;
	if (!isRecord(raw)) {
		errors.push("toolkits must map names to lists of tool id patterns");
		return toolkits;
	}
	for (const [name, patterns] of Object.entries(raw)) {
		if (!NAME.test(name)) errors.push(`Toolkit name "${name}" must start with a letter and use letters, digits, "-" and "_"`);
		else if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === "string" && /^[A-Za-z0-9_$*]+$/.test(p))) errors.push(`toolkits.${name} must be a list of tool ids or patterns with *`);
		else toolkits[name] = patterns as string[];
	}
	return toolkits;
}

/** `prompts`: the user's own MCP prompts. Plugboard's own (review, improve) keep their names. */
function validatePrompts(raw: unknown, errors: string[]): Record<string, UserPrompt> {
	const prompts: Record<string, UserPrompt> = {};
	if (raw === undefined) return prompts;
	if (!isRecord(raw)) {
		errors.push("prompts must map names to prompts");
		return prompts;
	}
	for (const [name, entry] of Object.entries(raw)) {
		const at = `prompts.${name}`;
		if (!NAME.test(name) || name === "review" || name === "improve") {
			errors.push(`Prompt name "${name}" must start with a letter, use letters, digits, "-" and "_", and not be review or improve`);
			continue;
		}
		if (!isRecord(entry) || typeof entry.text !== "string" || !entry.text.trim()) {
			errors.push(`${at} must be { "text": "…", "description"?: "…", "arguments"?: [{ "name": "…" }] }`);
			continue;
		}
		const args = Array.isArray(entry.arguments) ? entry.arguments : [];
		if (entry.arguments !== undefined && !Array.isArray(entry.arguments)) errors.push(`${at}.arguments must be a list`);
		const parsed = args.filter(isRecord).filter((arg) => typeof arg.name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg.name));
		if (parsed.length !== args.length) errors.push(`${at}.arguments: each needs a name of letters, digits, and _`);
		prompts[name] = {
			...(typeof entry.description === "string" && entry.description.trim() ? { description: entry.description.trim() } : {}),
			arguments: parsed.map((arg) => ({ name: arg.name as string, ...(typeof arg.description === "string" ? { description: arg.description } : {}), required: arg.required === true })),
			text: entry.text,
		};
	}
	return prompts;
}

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const PARAM_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

/** Why a tool's added arguments (`params`) can't be used, or undefined when they can. */
export function paramsProblem(params: unknown): string | undefined {
	if (!isRecord(params)) return 'params must map argument names to JSON Schemas, e.g. {"team_key": {"type": "string", "description": "…"}}';
	const entries = Object.entries(params);
	if (entries.length > 20) return "at most 20 added arguments";
	if (JSON.stringify(params).length > 10_000) return "too long (at most 10,000 characters of JSON)";
	for (const [name, schema] of entries) {
		if (!PARAM_NAME.test(name)) return `"${name}" is not an argument name (letters, digits, "_", "-"; starting with a letter or "_")`;
		if (!isRecord(schema)) return `${name} must be a JSON Schema object, e.g. {"type": "string"}`;
		const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
		if (!types.every((type) => typeof type === "string" && PARAM_TYPES.has(type))) return `${name}.type must be one of ${[...PARAM_TYPES].join(", ")}`;
		if (schema.required !== undefined && typeof schema.required !== "boolean") return `${name}.required must be true or false`;
		if (schema.description !== undefined && typeof schema.description !== "string") return `${name}.description must be text`;
		if (schema.enum !== undefined && !Array.isArray(schema.enum)) return `${name}.enum must be a list`;
	}
	return undefined;
}
