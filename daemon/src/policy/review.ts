import type { CatalogTool } from "../catalog/types.ts";
import type { PlugConfig } from "../config/types.ts";
import { toolOffBy } from "./policy.ts";
import { standingDecision } from "./smart.ts";

/**
 * A safety review of one server's tools, with no AI: what the server's labels say, plus the things
 * labels miss. It runs when a server is added and on request (`plug review`, the app, agents).
 *
 * - **Do anything:** inputs that take raw code, SQL, shell commands, or an HTTP method and path.
 *   Whatever their label, such a tool can do whatever its input says.
 * - **Secrets:** names that suggest the tool reveals or sets passwords, keys, or tokens.
 * - **Label looks wrong:** a read-only label on a name that says delete, or a "changes data" label
 *   on a name that only reads.
 *
 * These are hints for the user, not verdicts. Suggestions only ever make things stricter (ask,
 * block, turn off), so applying them can't open anything up.
 */

/** How the server labels a tool. */
export type ToolKind = "read" | "change" | "destructive" | "unlabeled";

export interface ToolFlag {
	type: "anything" | "secrets" | "label";
	/** In words for the user. */
	text: string;
}

export interface ToolReview {
	id: string;
	name: string;
	title?: string;
	kind: ToolKind;
	flags: ToolFlag[];
	/** What the policy does with it now. */
	level: "allow" | "ask" | "deny";
	on: boolean;
}

export interface Suggestion {
	/** Stable, so the app can remember a dismissed one. */
	id: string;
	text: string;
	/** Stricter settings only: a policy level for one tool. */
	changes: { tool: string; set: "ask" | "deny" }[];
}

export interface ServerReview {
	server: string;
	readOnly: boolean;
	total: number;
	counts: Record<ToolKind, number>;
	flagged: Record<ToolFlag["type"], number>;
	/** Every tool, flagged ones first. */
	tools: ToolReview[];
	suggestions: Suggestion[];
	/** One line, for `plug add` and the app. */
	summary: string;
}

const READ_VERBS = new Set(["get", "list", "search", "find", "query", "read", "fetch", "describe", "show", "view", "retrieve", "count", "lookup", "inspect", "explain", "browse", "summarize"]);
const WRITE_VERBS = new Set([
	"create", "update", "delete", "remove", "set", "add", "send", "post", "put", "patch", "deploy", "run", "execute", "exec", "apply", "merge", "close", "cancel",
	"archive", "move", "rename", "upload", "invite", "assign", "publish", "start", "stop", "restart", "reset", "revoke", "grant", "enable", "disable", "save",
	"edit", "write", "insert", "drop", "trigger", "install", "uninstall", "toggle", "pause", "resume", "rollback", "promote", "import", "provision", "scale",
	"refund", "capture", "charge", "transfer", "kill", "purge", "destroy", "truncate", "overwrite", "replace", "push", "commit",
]);
const SECRET_NAME = /secret|password|passwd|credential|(api|sdk|signing|deploy|ssh|access|secret)_?keys?|private_?key|connection_?string|(access|api|auth|bearer|refresh|personal)_?tokens?|env(ironment)?_?var/;

/** Words of a tool name: list_issues, listIssues, and list-issues all give ["list", "issues"]. */
function words(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

function kindOf(tool: CatalogTool): ToolKind {
	const a = tool.annotations;
	if (a?.readOnlyHint === true) return "read";
	if (a?.destructiveHint === true) return "destructive";
	if (a?.readOnlyHint === false || a?.destructiveHint === false) return "change";
	return "unlabeled";
}

/** The input through which a tool runs any SQL, by its own name in the schema; undefined for other tools. */
export function sqlInputOf(tool: CatalogTool): string | undefined {
	const props = Object.keys((tool.inputSchema?.properties ?? {}) as Record<string, unknown>);
	const find = (...names: string[]) => props.find((p) => names.includes(p.toLowerCase()));
	const sql = find("sql", "statement", "sql_query", "query_sql", "raw_sql");
	if (sql) return sql;
	const query = find("query");
	const about = `${words(tool.name).join(" ")} ${tool.description ?? ""}`.toLowerCase();
	if (query && !/\bgraphql\b/.test(about) && /\bsql\b|clickhouse|postgres|mysql|sqlite|bigquery|snowflake/.test(about)) return query;
	return undefined;
}

/** Inputs that hand the tool a whole program, query, command, or request. */
function doesAnything(tool: CatalogTool): string | undefined {
	const props = Object.keys((tool.inputSchema?.properties ?? {}) as Record<string, unknown>).map((p) => p.toLowerCase());
	const has = (...names: string[]) => props.find((p) => names.includes(p));
	const about = `${words(tool.name).join(" ")} ${tool.description ?? ""}`.toLowerCase();
	const script = has("script", "javascript", "python", "source_code", "program");
	if (script) return `It runs any code you give it, through its “${script}” input.`;
	// `code` is often a confirmation or transfer code; it counts only when the tool runs code.
	const code = has("code");
	if (code && /\b(run|runs|execute|executes|exec|eval|evaluate|interpret)\b|javascript|typescript|python|sandbox|script/.test(about)) return `It runs any code you give it, through its “${code}” input.`;
	const sql = has("sql", "statement", "sql_query", "query_sql", "raw_sql");
	if (sql) return `It runs any SQL you give it, through its “${sql}” input.`;
	if (has("query")) {
		if (/\bgraphql\b/.test(about)) return "It runs any GraphQL you give it, through its “query” input.";
		if (/\bsql\b|clickhouse|postgres|mysql|sqlite|bigquery|snowflake/.test(about)) return "It runs any SQL you give it, through its “query” input.";
	}
	const command = has("command", "cmd", "shell", "shell_command");
	if (command) return `It runs any command you give it, through its “${command}” input.`;
	const method = has("method", "http_method", "verb");
	const path = has("path", "endpoint", "url", "route", "uri");
	if (method && path) return `It can make any API request, through its “${method}” and “${path}” inputs.`;
	return undefined;
}

/**
 * The verb a tool's name reads as. The verb leads (list_issues) or trails (issue_read, pods_list);
 * words in between are nouns (get_agent_run).
 */
export function nameVerbs(name: string): { read?: string; write?: string } {
	const nameWords = words(name);
	const first = nameWords[0] ?? "";
	const last = nameWords.at(-1) ?? "";
	const write = WRITE_VERBS.has(first) ? first : !READ_VERBS.has(first) && WRITE_VERBS.has(last) ? last : undefined;
	const read = READ_VERBS.has(first) ? first : !WRITE_VERBS.has(first) && READ_VERBS.has(last) ? last : undefined;
	return { ...(read ? { read } : {}), ...(write ? { write } : {}) };
}

export function reviewTool(tool: CatalogTool): { kind: ToolKind; flags: ToolFlag[] } {
	const kind = kindOf(tool);
	const flags: ToolFlag[] = [];
	const anything = doesAnything(tool);
	if (anything) flags.push({ type: "anything", text: anything });
	const nameWords = words(tool.name);
	const secret = SECRET_NAME.exec(nameWords.join("_"))?.[0];
	if (secret) flags.push({ type: "secrets", text: `It may reveal or change secrets (its name mentions “${secret.replaceAll("_", " ")}”).` });
	const { read, write } = nameVerbs(tool.name);
	if (kind === "read" && write) {
		flags.push({ type: "label", text: `It’s labeled read-only, but its name says “${write}”.` });
	} else if ((kind === "change" || kind === "destructive") && read && !write && !anything) {
		flags.push({ type: "label", text: `It’s labeled as changing data, but its name reads like a read (“${read}”).` });
	}
	return { kind, flags };
}

const FLAG_ORDER: Record<ToolFlag["type"], number> = { anything: 0, secrets: 1, label: 2 };

export function reviewServer(config: PlugConfig, server: string, tools: CatalogTool[]): ServerReview {
	const readOnly = config.servers[server]?.readOnly === true;
	const counts: Record<ToolKind, number> = { read: 0, change: 0, destructive: 0, unlabeled: 0 };
	const flagged: Record<ToolFlag["type"], number> = { anything: 0, secrets: 0, label: 0 };
	const reviews: ToolReview[] = [];
	const suggestions: Suggestion[] = [];
	for (const tool of tools) {
		const { kind, flags } = reviewTool(tool);
		const level = standingDecision(config, tool).level;
		const on = toolOffBy(config, tool) === undefined;
		counts[kind]++;
		for (const flag of flags) flagged[flag.type]++;
		reviews.push({ id: tool.id, name: tool.name, ...(tool.title ? { title: tool.title } : {}), kind, flags, level, on });
		// Worth asking about: a flagged tool that runs today without anyone being asked. A rule the user
		// set for exactly this tool is their decision, so it gets no suggestion.
		const risky = flags.filter((f) => f.type !== "label" || kind === "read");
		if (on && level === "allow" && !config.policy.rules[tool.id] && risky.length) {
			suggestions.push({
				id: `ask:${tool.id}`,
				text: `Ask before ${tool.title ?? tool.name} runs. ${risky.map((f) => f.text).join(" ")}`,
				changes: [{ tool: tool.id, set: "ask" }],
			});
		}
	}
	reviews.sort((a, b) => Number(b.flags.length > 0) - Number(a.flags.length > 0) || Math.min(...a.flags.map((f) => FLAG_ORDER[f.type]), 9) - Math.min(...b.flags.map((f) => FLAG_ORDER[f.type]), 9));
	return { server, readOnly, total: tools.length, counts, flagged, tools: reviews, suggestions, summary: summarize(tools.length, counts, flagged) };
}

function count(n: number, one: string, many = `${one}s`): string {
	return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}

function summarize(total: number, counts: Record<ToolKind, number>, flagged: Record<ToolFlag["type"], number>): string {
	if (total === 0) return "No tools yet.";
	const kinds = [
		counts.read && `${counts.read.toLocaleString("en")} only read`,
		counts.change && `${counts.change.toLocaleString("en")} change data`,
		counts.destructive && `${counts.destructive.toLocaleString("en")} can delete`,
		counts.unlabeled && `${counts.unlabeled.toLocaleString("en")} have no label`,
	].filter(Boolean);
	const flags = [
		flagged.anything && `${count(flagged.anything, "tool")} can do anything`,
		flagged.secrets && `${flagged.secrets.toLocaleString("en")} may reveal secrets`,
		flagged.label && `${count(flagged.label, "label")} look${flagged.label === 1 ? "s" : ""} wrong`,
	].filter(Boolean);
	return `${count(total, "tool")}: ${kinds.join(", ")}.${flags.length ? ` ${flags.join(", ")}.` : ""}`;
}
