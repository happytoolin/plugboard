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
	/** A gateway (Executor): list the tools behind it instead of its own search and invoke. */
	unwrap: boolean;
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

/**
 * A condition on one argument: a value it must equal, or `{ in, notIn, not, matches, contains, missing }`
 * (all given must hold). `matches` is a case-insensitive regular expression; `contains` plain text.
 */
export type ArgCondition =
	| string
	| number
	| boolean
	| null
	| unknown[]
	| { in?: unknown[]; notIn?: unknown[]; not?: unknown; matches?: string; contains?: string; missing?: boolean };

/** When every condition holds, the call gets this level (rules only tighten: the stricter level wins). */
export interface ArgRule {
	if: Record<string, ArgCondition>;
	then: PolicyLevel;
	/** Shown to the agent and the user when the rule decides. */
	reason?: string;
}

/** Settings for the tools matching one id pattern (PLAN.md §15a, part 2). */
export interface ToolSettings {
	/** Arguments filled in when a call leaves them out. */
	defaults?: Record<string, unknown>;
	rules: ArgRule[];
	/** Hidden in results before scripts or the model see them: a key name, a.path, or /regex/. */
	mask: string[];
	/** At most this many calls per span, per tool: `20/h`. */
	limit?: { count: number; perMs: number; text: string };
	/** What agents read instead of the server's description. */
	description?: string;
	/**
	 * New arguments agents see on the tool, as JSON Schema per name (`required: true` marks one
	 * required). A before hook turns them into the server's own arguments; Plugboard drops them
	 * before the call, so the server never sees them.
	 */
	params?: Record<string, AddedParam>;
	/** Call hooks: JavaScript run before the call (`args` in scope) or after it (`result`, `args`). */
	before?: string;
	after?: string;
}

/** One argument added to a tool: a JSON Schema, plus whether calls must pass it. */
export type AddedParam = Record<string, unknown> & { required?: boolean };

/** A prompt of the user's own: a slash command in agents, with `{{argument}}` placeholders in its text. */
export interface UserPrompt {
	description?: string;
	arguments: { name: string; description?: string; required: boolean }[];
	text: string;
}

/** Plugboard events a shell command can follow (`events` in the config). */
export const EVENT_NAMES = ["approval.waiting", "server.down", "server.up", "proposal.new"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** Who may change Plugboard's settings through its own tools: as usual (tightening runs, loosening asks), every change asks, or none. */
export type AgentChanges = "open" | "ask" | "locked";

/**
 * What one agent connection sees (PLAN.md §15a). A connection picks a profile with the
 * `x-plugboard-profile` header, `?profile=`, or `plug mcp --profile`; without one it sees everything.
 */
export interface Profile {
	/** Shown to agents with the server list. */
	note?: string;
	/** Servers it sees; all when absent. */
	servers?: string[];
	/** Tool id patterns it doesn't see (`vercel__delete_*`, `plugboard__*`). */
	hideTools: string[];
	/** Tools not labeled read-only ask first. */
	readOnly: boolean;
	/** Rules that only tighten: the stricter of the global decision and this one wins. */
	policy: Record<string, PolicyLevel>;
	/** Overrides codemode.maxOutputTokens for this profile. */
	maxOutputTokens?: number;
	/** Tool settings on top of the global ones. */
	tools: Record<string, ToolSettings>;
	/** Toolkits it is limited to (as named), and the tool patterns they come to. */
	toolkits?: string[];
	onlyTools?: string[];
}

export interface PlugConfig {
	servers: Record<string, ServerConfig>;
	profiles: Record<string, Profile>;
	/** Settings per tool id pattern. */
	tools: Record<string, ToolSettings>;
	/** Named groups of tool id patterns, across servers. */
	toolkits: Record<string, string[]>;
	prompts: Record<string, UserPrompt>;
	/** A shell command per event; the user's only (agents can't set these). */
	events: Partial<Record<EventName, string>>;
	agentChanges: AgentChanges;
	policy: { default: "auto" | PolicyLevel; rules: Record<string, PolicyLevel> };
	/**
	 * timeoutMs: a script's run time (time waiting on tools not counted). callTimeoutMs: how long one
	 * upstream tool call may wait for an answer; a server reporting progress keeps it going, up to
	 * callMaxMs in all (a task counts too).
	 */
	codemode: { timeoutMs: number; callTimeoutMs: number; callMaxMs: number; maxCalls: number; maxOutputTokens: number };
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
	codemode: { timeoutMs: 60_000, callTimeoutMs: 120_000, callMaxMs: 600_000, maxCalls: 100, maxOutputTokens: 10_000 },
	approvals: { channel: "auto", timeoutMs: 120_000 },
	policy: { default: "auto" },
	trace: { enabled: true, payloads: "preview", retentionDays: 7 },
} as const;
