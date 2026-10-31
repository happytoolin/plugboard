/** Plugboard's config file, after validation and defaults. See PLAN.md §5 "Config format". */

export type PolicyLevel = "allow" | "ask" | "deny";

interface CommonServerConfig {
	/** Shown to the model next to the server name, e.g. "Production. Read-only unless the user asks." */
	note?: string;
	/** Deny every tool not annotated `readOnlyHint: true`. */
	readOnly: boolean;
	enabled: boolean;
	/** Tools agents never see: upstream tool names, `*` matches any run of characters. */
	disabledTools: string[];
}

export interface HttpServerConfig extends CommonServerConfig {
	kind: "http";
	url: string;
	/** Values may hold `${secret:NAME}`, `${env:NAME}`, or `${cmd:…}` references. */
	headers: Record<string, string>;
	/** `oauth`: sign in with `plug auth`. Absent: none, unless the server answers 401 with an OAuth challenge. */
	auth?: "oauth" | "none";
	/** A pre-registered OAuth client, for servers without dynamic registration (Slack, Render). */
	clientId?: string;
	clientSecret?: string;
}

export interface StdioServerConfig extends CommonServerConfig {
	kind: "stdio";
	command: string;
	args: string[];
	/** Added to the login-shell snapshot. Values may hold secret references. */
	env: Record<string, string>;
	cwd?: string;
	/** Stop the process after this long without calls. */
	idleTimeoutMs: number;
}

export type ServerConfig = HttpServerConfig | StdioServerConfig;

export interface PlugConfig {
	servers: Record<string, ServerConfig>;
	policy: { default: "auto" | PolicyLevel; rules: Record<string, PolicyLevel> };
	codemode: { timeoutMs: number; maxCalls: number; maxOutputTokens: number };
	approvals: { channel: "auto" | "client" | "app" | "cli"; timeoutMs: number };
	/** Picked at random from a high range the first time, then kept (see ensurePort in file.ts). */
	port: number;
	/** OpenTelemetry traces: recorded in traces.db, optionally exported over OTLP. */
	trace: { enabled: boolean; payloads: "none" | "preview" | "full"; retentionDays: number; otlpEndpoint?: string };
}

export const DEFAULTS = {
	/** Only for a config read without ensurePort; every config is given a port of its own. */
	port: 4777,
	idleTimeoutMs: 10 * 60_000,
	codemode: { timeoutMs: 60_000, maxCalls: 100, maxOutputTokens: 10_000 },
	approvals: { channel: "auto", timeoutMs: 120_000 },
	policy: { default: "auto" },
	trace: { enabled: true, payloads: "preview", retentionDays: 7 },
} as const;
