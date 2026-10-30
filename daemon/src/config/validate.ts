import { DEFAULTS, type PlugConfig, type PolicyLevel, type ServerConfig } from "./types.ts";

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
const TOP_LEVEL = new Set(["$schema", "servers", "mcpServers", "policy", "codemode", "approvals", "port", "trace"]);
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
	const known = new Set(["url", "headers", "auth", "clientId", "clientSecret", "command", "args", "env", "cwd", "idleTimeout", "note", "readOnly", "enabled", "disabled", "disabledTools"]);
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
	};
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
			policy: { default: (defaultLevel === "auto" || LEVELS.includes(String(defaultLevel)) ? defaultLevel : "auto") as PlugConfig["policy"]["default"], rules },
			codemode: {
				timeoutMs: positiveInt(codemode.timeoutMs, DEFAULTS.codemode.timeoutMs, "codemode.timeoutMs", errors),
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
