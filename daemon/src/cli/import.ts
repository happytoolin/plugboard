import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { displayName } from "../brand/names.ts";
import type { PlugConfig } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import { applyMoves, type ClientId, type MoveOutcome, type MoveRequest, moveAction, type Origin, type RestoreOutcome, restoreMoves } from "./client-moves.ts";
import { clientConfigFile, clientNeedsRestart } from "./connect.ts";
import type { Context } from "./context.ts";
import { type ExecutorSource, executorDbPath, readExecutorSources } from "./executor-import.ts";
import type { MovedSecret } from "./literal-secrets.ts";
import { emit, table } from "./output.ts";
import { addServerEntry, describeRefresh, moveEntrySecrets, type RefreshOutcome, refreshServer } from "./servers.ts";
import { c, heading, hint, plural, spinner, sym, truncate } from "./style.ts";
import { looksSecret } from "../secrets/names.ts";

/**
 * `plug import`: find MCP servers already set up in other clients (read-only) and add them here.
 * Secret values never leave this file in output: lists show header and env key names, URLs and
 * command lines are masked, and importing moves literal keys to the vault like `plug add` does.
 *
 * `--move` then turns each imported server off in the clients it came from (client-moves.ts), and
 * `--restore` undoes that. When a client uses executor (another MCP hub), executor's own sources are
 * offered too (executor-import.ts), so Plugboard can replace it.
 */

export const IMPORT_USAGE = `Usage:
  plug import                          list servers found in other MCP clients
  plug import <name>… [--no-connect]   add those servers
  plug import <name> --as <newname>    add one under another name (when the name is taken)
  plug import --all [--no-connect]     add every new server
  plug import <name>…|--all --move     add them, then turn them off in the clients they came from
  plug import --restore [name…]        undo --move: turn them back on in those clients`;

type Target = { kind: "http"; url: string } | { kind: "stdio"; command: string; args: string[] };

interface Normalized {
	target: Target;
	/** The Plugboard config entry, with literal values still in it. Never printed. */
	entry: Record<string, unknown>;
	keys: string[];
}

interface Found {
	source: string;
	name: string;
	raw: Record<string, unknown>;
	origin: Origin;
}

interface Candidate extends Normalized {
	name: string;
	sources: string[];
	/** "hub": executor's own entry, replaced by its sources. */
	status: "new" | "exists" | "conflict" | "hub";
	existingName?: string;
	/** Where it sits in each client's file, for --move. Empty for executor's sources. */
	origins: Origin[];
	/** The app it comes with, when it is bundled with one; --move leaves those. */
	native?: string;
	/** One of several accounts that share a URL: matched to Plugboard by name, never merged. */
	pinned?: boolean;
	/** Found among executor's sources (possibly also in a client). */
	fromExecutor?: boolean;
	/** Set when the entry was built from executor's source: what the user must do to sign in. */
	executor?: Pick<ExecutorSource, "integration" | "account" | "auth" | "secrets">;
	hub?: { members: string[]; skipped: { name: string; reason: string }[] };
}

/** What `--json` prints for each candidate: no entry, no values. */
interface CandidateView {
	name: string;
	/** The name as people write it, for showing. */
	title: string;
	kind: "http" | "stdio";
	target: string;
	sources: string[];
	status: Candidate["status"];
	existingName?: string;
	keys?: string[];
	/** What `--move` would do in each client. */
	move?: { source: string; action: "disable" | "remove" }[];
	/** Why `--move` leaves it where it is. */
	kept?: string;
	executor?: Candidate["executor"];
	hub?: { sources: string[]; skipped: string[] };
}

interface Imported {
	name: string;
	movedSecrets: MovedSecret[];
	refresh?: RefreshOutcome;
	/** Commands the user must run before it works (sign in, set a key). */
	next?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

// --- Reading the other clients' files -------------------------------------------------------

interface Group {
	label: string;
	servers: unknown;
	/** The JSON (or TOML) path to `servers` in the file. */
	path: string[];
	project?: string;
}

interface Source {
	client: ClientId;
	file: () => string;
	format?: "toml";
	groups: (root: Record<string, unknown>) => Group[];
}

const home = () => homedir();
const mcpServers = (label: string) => (root: Record<string, unknown>) => [{ label, servers: root.mcpServers, path: ["mcpServers"] }];

const CLIENT_LABELS: Record<ClientId, string> = {
	"claude-code": "Claude Code",
	cursor: "Cursor",
	"claude-desktop": "Claude Desktop",
	pi: "Pi",
	windsurf: "Windsurf",
	vscode: "VS Code",
	codex: "Codex",
	devin: "Devin",
	"t3-code": "T3 Code",
};

/**
 * T3 Code's entry in the shape the others use: it keeps the command or URL under `transport`, and variables and headers
 * as a list. A key it moved to its own secret store is only marked in the file, so it is named here for the user to set.
 */
function fromT3Code(entry: unknown): unknown {
	if (!isRecord(entry)) return entry;
	// `${NAME}` there is an environment variable, which Plugboard writes as `${env:NAME}`.
	const reference = (value: unknown): unknown => (typeof value === "string" ? value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "${env:$1}") : value);
	if (!isRecord(entry.transport)) {
		const each = (record: unknown) => (isRecord(record) ? Object.fromEntries(Object.entries(record).map(([key, value]) => [key, reference(value)])) : record);
		return { ...entry, ...(entry.env ? { env: each(entry.env) } : {}), ...(entry.headers ? { headers: each(entry.headers) } : {}) };
	}
	const { transport, enabled } = entry;
	const hidden: string[] = [];
	const record = (list: unknown) => {
		const out: Record<string, unknown> = {};
		for (const item of Array.isArray(list) ? list : []) {
			if (!isRecord(item) || typeof item.name !== "string") continue;
			if (item.valueRedacted === true && !text(item.value)) hidden.push(item.name);
			else out[item.name] = reference(item.value);
		}
		return out;
	};
	const { type, command, args, url } = transport as Record<string, unknown>;
	const flat = type === "http" ? { url, headers: record(transport.headers) } : { command, args, env: record(transport.env) };
	return { ...flat, ...(enabled === false ? { enabled } : {}), ...(hidden.length ? { [HIDDEN]: hidden } : {}) };
}

/** Marks keys another app holds in its own secret store: Plugboard can't read them, and importing without them would only fail later. */
const HIDDEN = Symbol("hidden keys");

const SOURCES: Source[] = [
	{
		client: "claude-code",
		file: () => clientConfigFile("claude-code"),
		groups: (root) => [
			{ label: "Claude Code", servers: root.mcpServers, path: ["mcpServers"] },
			...Object.entries(isRecord(root.projects) ? root.projects : {}).map(([path, project]) => ({
				label: `Claude Code (project ${basename(path) || path})`,
				servers: isRecord(project) ? project.mcpServers : undefined,
				path: ["projects", path, "mcpServers"],
				project: path,
			})),
		],
	},
	{ client: "cursor", file: () => clientConfigFile("cursor"), groups: mcpServers("Cursor") },
	{ client: "claude-desktop", file: () => clientConfigFile("claude-desktop"), groups: mcpServers("Claude Desktop") },
	{ client: "pi", file: () => clientConfigFile("pi"), groups: mcpServers("Pi") },
	{ client: "windsurf", file: () => join(home(), ".codeium", "windsurf", "mcp_config.json"), groups: mcpServers("Windsurf") },
	{ client: "devin", file: () => clientConfigFile("devin"), groups: mcpServers("Devin") },
	{ client: "t3-code", file: () => clientConfigFile("t3-code"), groups: (root) => [{ label: "T3 Code", servers: isRecord(root.mcpServers) ? Object.fromEntries(Object.entries(root.mcpServers).map(([name, entry]) => [name, fromT3Code(entry)])) : undefined, path: ["mcpServers"] }] },
	{ client: "vscode", file: () => join(home(), "Library", "Application Support", "Code", "User", "mcp.json"), groups: (root) => [{ label: "VS Code", servers: root.servers, path: ["servers"] }] },
	{ client: "codex", file: () => clientConfigFile("codex"), format: "toml", groups: (root) => [{ label: "Codex", servers: root.mcp_servers, path: ["mcp_servers"] }] },
];

const tilde = (file: string) => (file.startsWith(`${home()}/`) ? `~${file.slice(home().length)}` : file);

/** A missing file is skipped silently; one that does not parse is skipped with a warning. */
async function scan(warnings: string[]): Promise<Found[]> {
	const found: Found[] = [];
	for (const source of SOURCES) {
		const file = source.file();
		const handle = Bun.file(file);
		let content: string;
		try {
			content = await handle.text();
		} catch {
			continue;
		}
		let root: unknown;
		try {
			if (source.format === "toml") root = Bun.TOML.parse(content);
			else {
				const errors: unknown[] = [];
				root = parseJsonc(content, errors as never[], { allowTrailingComma: true });
				if (errors.length > 0) throw new Error("invalid JSON");
			}
		} catch {
			// Parse errors can quote the file, which may hold keys, so the warning names only the path.
			warnings.push(`Could not read ${tilde(file)}; skipped`);
			continue;
		}
		if (!isRecord(root)) continue;
		for (const { label, servers, path, project } of source.groups(root)) {
			if (!isRecord(servers)) continue;
			for (const [name, raw] of Object.entries(servers)) {
				if (!isRecord(raw)) continue;
				const origin: Origin = { client: source.client, label, file, format: source.format ?? "json", path: [...path, name], key: name, ...(project ? { project } : {}) };
				found.push({ source: label, name, raw, origin });
			}
		}
	}
	return found;
}

// --- Normalizing ------------------------------------------------------------------------------

function stringRecord(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!isRecord(value)) return out;
	for (const [key, item] of Object.entries(value)) {
		if (typeof item === "string") out[key] = item;
		else if (typeof item === "number" || typeof item === "boolean") out[key] = String(item);
	}
	return out;
}

/** `${name}` forms other clients resolve themselves (`${input:…}`, `${workspaceFolder}`); Plugboard cannot. */
const FOREIGN_VARIABLE = /\$\{(?!(?:secret|env|cmd):)[^}]*\}/;

/** A Plugboard-shaped entry from another client's entry, or why it cannot be imported. */
function normalize(name: string, raw: Record<string, unknown>): Normalized | { skip: "disabled" } | { skip: "unusable"; reason: string } {
	if (raw.disabled === true || raw.enabled === false) return { skip: "disabled" };
	const hidden = (raw as { [HIDDEN]?: string[] })[HIDDEN];
	if (hidden) return { skip: "unusable", reason: `${name}: T3 Code keeps its ${hidden.join(" and ")} in its own secret store; add it with plug add and enter the key again` };
	const url = text(raw.url) ?? text(raw.serverUrl) ?? text(raw.httpUrl);
	const command = text(raw.command);
	let normalized: Normalized;
	if (command && (raw.type === "stdio" || !url)) {
		const args = Array.isArray(raw.args) ? raw.args.filter((a) => a !== null && typeof a !== "object").map(String) : [];
		const env = stringRecord(raw.env);
		const cwd = text(raw.cwd);
		normalized = {
			target: { kind: "stdio", command, args },
			entry: { command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}), ...(cwd ? { cwd } : {}) },
			keys: Object.keys(env),
		};
	} else if (url) {
		try {
			if (!/^https?:$/.test(new URL(url.replace(/\$\{[^}]*\}/g, "x")).protocol)) throw new Error("not http");
		} catch {
			return { skip: "unusable", reason: `${name}: its URL is not an http(s) URL` };
		}
		const headers = { ...stringRecord(raw.headers ?? raw.http_headers) };
		// Codex names the environment variable that holds the token instead of the token.
		const tokenVar = text(raw.bearer_token_env_var);
		if (tokenVar && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) headers.Authorization = `Bearer \${env:${tokenVar}}`;
		for (const [header, variable] of Object.entries(stringRecord(raw.env_http_headers))) headers[header] = `\${env:${variable}}`;
		normalized = { target: { kind: "http", url }, entry: { url, ...(Object.keys(headers).length ? { headers } : {}) }, keys: Object.keys(headers) };
	} else {
		return { skip: "unusable", reason: `${name}: it has no URL or command` };
	}
	if (FOREIGN_VARIABLE.test(JSON.stringify(normalized.entry))) return { skip: "unusable", reason: `${name}: it uses variables Plugboard cannot fill in (like \${input:…} or \${workspaceFolder})` };
	return normalized;
}

/** Plugboard's own entry, which `plug connect` adds to clients: importing it would loop. */
function isPlugboard(name: string, { target }: Normalized, port: number): boolean {
	if (name.toLowerCase() === "plugboard") return true;
	if (target.kind === "stdio") {
		const { command, args } = target;
		return (basename(command) === "plug" && args.includes("mcp")) || args.some((arg, i) => arg.endsWith("main.ts") && args[i + 1] === "mcp");
	}
	try {
		const url = new URL(target.url);
		return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port === String(port) && url.pathname.replace(/\/$/, "") === "/mcp";
	} catch {
		return false;
	}
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Executor's entry (another MCP hub, on port 4789 by default), whose sources Plugboard can take over. */
function isExecutor(name: string, { target }: Normalized): boolean {
	if (target.kind !== "http") return false;
	try {
		const url = new URL(target.url);
		return LOCAL_HOSTS.includes(url.hostname) && url.pathname.startsWith("/mcp") && (url.port === "4789" || name.toLowerCase() === "executor");
	} catch {
		return false;
	}
}

/** A server bundled with an agent: a program inside an app bundle, or under ~/.codex. */
function isNative({ target }: Normalized): boolean {
	if (target.kind !== "stdio") return false;
	const { command } = target;
	const inApp = (root: string) => command.startsWith(`${root}/`) && /\.app\//.test(command.slice(root.length));
	return inApp("/Applications") || inApp(join(home(), "Applications")) || command.startsWith(`${join(home(), ".codex")}/`);
}

// --- Comparing targets ----------------------------------------------------------------------------

const REFERENCE = /\$\{(?:secret|env|cmd):[^}]*\}/g;
const MARK = "\u0001ref\u0001";

/** Equal, or one side holds a `${secret:…}` reference whose value we cannot see. */
const same = (a: string, b: string) => a === b || a.includes(MARK) || b.includes(MARK);

function urlParts(raw: string) {
	try {
		const url = new URL(raw.replace(REFERENCE, MARK));
		return {
			origin: url.origin,
			path: url.pathname.split("/").filter(Boolean).map(decodeURIComponent),
			query: [...url.searchParams].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		};
	} catch {
		return undefined;
	}
}

function sameTarget(a: Target, b: Target): boolean {
	if (a.kind === "http" && b.kind === "http") {
		const [x, y] = [urlParts(a.url), urlParts(b.url)];
		if (!x || !y) return a.url === b.url;
		return (
			x.origin === y.origin &&
			x.path.length === y.path.length &&
			x.path.every((segment, i) => same(segment, y.path[i] as string)) &&
			x.query.length === y.query.length &&
			x.query.every(([key, value], i) => key === y.query[i]?.[0] && same(value, y.query[i]?.[1] ?? ""))
		);
	}
	if (a.kind === "stdio" && b.kind === "stdio") {
		const [x, y] = [[a.command, ...a.args].map((s) => s.replace(REFERENCE, MARK)), [b.command, ...b.args].map((s) => s.replace(REFERENCE, MARK))];
		return x.length === y.length && x.every((part, i) => same(part, y[i] as string));
	}
	return false;
}

// --- Masking what is shown ----------------------------------------------------------------------------

/** Words that mark a key or flag as holding a credential. Like the list in literal-secrets.ts, plus "bearer". */
/** Prefixes of common API keys and JWTs. */
const TOKEN_SHAPE = /^(sk-|ghp_|gho_|ghs_|github_pat_|xox[abposr]-|AKIA|AIza|pk_|rk_|glpat-|eyJ)/;
const MASK = "***";

/** Long mixed letter-and-digit path segments are usually keys (`/s/Ab3d…/mcp`). */
const looksLikeToken = (segment: string) => TOKEN_SHAPE.test(segment) || (/^[A-Za-z0-9_-]{24,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment));

/** A URL with no password, no token-like path segments, and no query values. */
function maskUrl(raw: string): string {
	try {
		const url = new URL(raw);
		const auth = url.username || url.password ? `${MASK}@` : "";
		const path = url.pathname.split("/").map((segment) => (looksLikeToken(segment) ? MASK : segment)).join("/");
		const query = [...url.searchParams.keys()].map((key) => `${key}=${MASK}`).join("&");
		return `${url.protocol}//${auth}${url.host}${path === "/" && !query ? "" : path}${query ? `?${query}` : ""}`;
	} catch {
		return MASK;
	}
}

/** The command line with credentials hidden: key=value and "Header: value" pairs, flag values, tokens, URLs. */
function maskCommand(command: string, args: string[]): string {
	let maskNext = false;
	const mask = (arg: string): string => {
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return maskUrl(arg);
		const pair = /^([^=:\s]+)(\s*[=:]\s*)([\s\S]*)$/.exec(arg);
		if (pair) {
			const [, key, sep, value] = pair as unknown as [string, string, string, string];
			if (looksSecret(key)) return value ? `${key}${sep}${MASK}` : arg;
			if (key.startsWith("-")) return `${key}${sep}${mask(value)}`;
		}
		if (TOKEN_SHAPE.test(arg)) return MASK;
		return arg.replace(/(bearer|basic)\s+\S+/gi, `$1 ${MASK}`);
	};
	const shown = args.map((arg, i) => {
		if (maskNext) {
			maskNext = false;
			return MASK;
		}
		maskNext = /^--?[\w-]+$/.test(arg) && looksSecret(arg) && args[i + 1] !== undefined && !(args[i + 1] as string).startsWith("-");
		return mask(arg);
	});
	return [command, ...shown].join(" ");
}

/** Arguments and URL paths cannot hold `${secret:…}` references, so a key in one stays in the config. */
function keepsKeyInTarget(target: Target): boolean {
	if (target.kind === "stdio") return maskCommand(target.command, target.args) !== [target.command, ...target.args].join(" ");
	try {
		const url = new URL(target.url);
		return Boolean(url.username || url.password) || url.pathname.split("/").some(looksLikeToken);
	} catch {
		return false;
	}
}

const describeTarget = (target: Target) => (target.kind === "http" ? maskUrl(target.url) : maskCommand(target.command, target.args));

// --- Finding candidates ----------------------------------------------------------------------------

const normKey = (name: string) => name.toLowerCase().replaceAll("-", "_");

/** A name Plugboard accepts: letters, digits, "-" and "_", starting with a letter, 48 characters at most. */
function cleanName(raw: string): string {
	let name = raw.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+/, "");
	if (!/^[A-Za-z]/.test(name)) name = `mcp-${name}`;
	return name.slice(0, 48).replace(/-+$/, "") || "server";
}

interface Item {
	source: string;
	name: string;
	normalized: Normalized;
	origin?: Origin;
	executor?: ExecutorSource;
}

async function discover(config: PlugConfig): Promise<{ candidates: Candidate[]; warnings: string[]; skipped: { name: string; reason: string }[] }> {
	const warnings: string[] = [];
	const skipped: { name: string; reason: string }[] = [];
	const candidates: Candidate[] = [];
	const used = new Map<string, Candidate>();
	const uniqueName = (name: string, source: string) => {
		// The same name with a different target (two clients disagree) gets a numbered name.
		const base = cleanName(name);
		let unique = base;
		// "recipes" holds approved recipes, so a server by that name gets a numbered one.
		for (let n = 2; used.has(normKey(unique)) || normKey(unique) === normKey("recipes"); n++) unique = `${base.slice(0, 45)}-${n}`;
		if (unique !== base) warnings.push(`${source} has a different "${name}" than ${used.get(normKey(base))?.sources[0]}; listed as ${unique}`);
		return unique;
	};

	const add = ({ source, name, normalized, origin, executor }: Item): Candidate => {
		const twin = executor?.shared ? undefined : candidates.find((candidate) => !candidate.pinned && candidate.status !== "hub" && sameTarget(candidate.target, normalized.target));
		if (twin) {
			if (!twin.sources.includes(source)) twin.sources.push(source);
			if (origin) twin.origins.push(origin);
			if (executor) twin.fromExecutor = true;
			return twin;
		}
		const unique = uniqueName(name, source);
		if (keepsKeyInTarget(normalized.target)) warnings.push(`${unique}: a key may be in its ${normalized.target.kind === "http" ? "URL path" : "arguments"}; Plugboard keeps those as written in the config (env and headers go to the vault)`);
		const pinned = Boolean(executor?.shared);
		const candidate: Candidate = {
			...normalized,
			name: unique,
			sources: [source],
			origins: origin ? [origin] : [],
			...(origin && isNative(normalized) ? { native: CLIENT_LABELS[origin.client] } : {}),
			...(pinned ? { pinned } : {}),
			...(executor ? { fromExecutor: true, executor: { integration: executor.integration, ...(executor.account ? { account: executor.account } : {}), auth: executor.auth, secrets: executor.secrets } } : {}),
			...(pinned ? compareByName(unique, normalized.target, config) : compare(unique, normalized.target, config)),
		};
		used.set(normKey(unique), candidate);
		candidates.push(candidate);
		return candidate;
	};

	const hubs: Item[] = [];
	for (const { source, name, raw, origin } of await scan(warnings)) {
		const normalized = normalize(name, raw);
		if ("skip" in normalized) {
			if (normalized.skip === "unusable") warnings.push(`${source}: skipped ${normalized.reason}`);
			continue;
		}
		if (isPlugboard(name, normalized, config.port)) continue;
		if (isExecutor(name, normalized)) hubs.push({ source, name, normalized, origin });
		else add({ source, name, normalized, origin });
	}
	if (hubs.length > 0) await addExecutor(hubs, { add, uniqueName, candidates, used, warnings, skipped });
	return { candidates, warnings, skipped };
}

/**
 * Executor's sources, read from its database, become candidates of their own; executor's entry in
 * the clients becomes a "hub" row that --move turns off once all of them are in Plugboard. Without a
 * readable database, executor's entry is an ordinary candidate, as before.
 */
async function addExecutor(
	hubs: Item[],
	scope: {
		add: (item: Item) => Candidate;
		uniqueName: (name: string, source: string) => string;
		candidates: Candidate[];
		used: Map<string, Candidate>;
		warnings: string[];
		skipped: { name: string; reason: string }[];
	},
): Promise<void> {
	let found: Awaited<ReturnType<typeof readExecutorSources>> = undefined;
	try {
		found = await readExecutorSources();
	} catch {
		scope.warnings.push(`Could not read executor's sources in ${tilde(executorDbPath())}; listed executor as one server`);
	}
	if (!found) {
		for (const hub of hubs) scope.add(hub);
		return;
	}
	const members = new Set<string>();
	for (const source of found.sources) {
		const normalized: Normalized = source.entry.url
			? { target: { kind: "http", url: source.entry.url as string }, entry: source.entry, keys: Object.keys((source.entry.headers as object | undefined) ?? {}) }
			: { target: { kind: "stdio", command: source.entry.command as string, args: (source.entry.args as string[] | undefined) ?? [] }, entry: source.entry, keys: Object.keys((source.entry.env as object | undefined) ?? {}) };
		members.add(scope.add({ source: "executor", name: source.name, normalized, executor: source }).name);
		scope.warnings.push(...source.warnings);
	}
	for (const { name, reason } of found.skipped) {
		scope.skipped.push({ name, reason });
		scope.warnings.push(`executor: skipped ${name}: ${reason}`);
	}
	const [first] = hubs as [Item, ...Item[]];
	const name = scope.uniqueName(first.name, first.source);
	const hub: Candidate = {
		...first.normalized,
		name,
		sources: [...new Set(hubs.map((item) => item.source))],
		origins: hubs.flatMap((item) => (item.origin ? [item.origin] : [])),
		status: "hub",
		hub: { members: [...members], skipped: found.skipped },
	};
	scope.used.set(normKey(name), hub);
	scope.candidates.push(hub);
}

function compare(name: string, target: Target, config: PlugConfig): Pick<Candidate, "status" | "existingName"> {
	const servers = Object.entries(config.servers);
	const sameName = servers.find(([existing]) => normKey(existing) === normKey(name));
	if (sameName && sameTarget(target, sameName[1])) return { status: "exists", existingName: sameName[0] };
	const sameTargetElsewhere = servers.find(([, server]) => sameTarget(target, server));
	if (sameTargetElsewhere) return { status: "exists", existingName: sameTargetElsewhere[0] };
	if (sameName) return { status: "conflict", existingName: sameName[0] };
	return { status: "new" };
}

/** For one of several accounts on one URL: another server on that URL is a different account. */
function compareByName(name: string, target: Target, config: PlugConfig): Pick<Candidate, "status" | "existingName"> {
	const sameName = Object.entries(config.servers).find(([existing]) => normKey(existing) === normKey(name));
	if (!sameName) return { status: "new" };
	return sameTarget(target, sameName[1]) ? { status: "exists", existingName: sameName[0] } : { status: "conflict", existingName: sameName[0] };
}

const ACTION = { disabled: "disable", removed: "remove" } as const;

function view(candidate: Candidate): CandidateView {
	const movable = candidate.origins.length > 0 && !candidate.native;
	return {
		name: candidate.name,
		title: displayName(candidate.name, candidate.target.kind === "http" ? { url: candidate.target.url } : {}),
		kind: candidate.target.kind,
		target: describeTarget(candidate.target),
		sources: candidate.sources,
		status: candidate.status,
		...(candidate.existingName ? { existingName: candidate.existingName } : {}),
		...(candidate.keys.length ? { keys: candidate.keys } : {}),
		...(movable ? { move: candidate.origins.map((origin) => ({ source: origin.label, action: ACTION[moveAction(origin.client)] })) } : {}),
		...(candidate.native ? { kept: `comes with ${candidate.native}` } : {}),
		...(candidate.executor ? { executor: candidate.executor } : {}),
		...(candidate.hub ? { hub: { sources: candidate.hub.members, skipped: candidate.hub.skipped.map((item) => item.name) } } : {}),
	};
}

// --- The command -------------------------------------------------------------------------------------------

export async function importCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["as"] });
	const names = [...new Set(args.positionals)];
	const all = args.booleans.has("all");
	const move = args.booleans.has("move");
	const rename = flag(args, "as");
	if (args.booleans.has("restore")) {
		if (all || move || rename !== undefined) throw new UsageError("--restore undoes --move on its own: plug import --restore [name…]");
		return restoreCommand(ctx, names);
	}
	if (all && names.length > 0) throw new UsageError(IMPORT_USAGE);
	if (rename !== undefined && (all || names.length !== 1)) throw new UsageError("--as renames one server: plug import <name> --as <newname>");
	if (move && names.length === 0 && !all) throw new UsageError("--move needs servers: plug import <name>… --move   or   plug import --all --move");

	const { config, path } = await ctx.config();
	const { candidates, warnings, skipped: notMcp } = await discover(config);
	if (names.length === 0 && !all) {
		listCandidates(ctx, candidates, warnings, notMcp);
		return 0;
	}

	// The servers this run is about: picked by name (a hub stands for its sources), or every one.
	const named = all ? candidates : names.map((name) => pick(candidates, name, rename, move));
	const members = (hub: Candidate) => candidates.filter((candidate) => hub.hub?.members.includes(candidate.name));
	if (rename !== undefined && named.some((candidate) => candidate.status === "hub")) throw new UsageError("--as renames one server; executor stands for several");
	const considered = [...new Set(named.flatMap((candidate) => (candidate.status === "hub" ? [candidate, ...members(candidate)] : [candidate])))];
	// A name taken by a different server is imported only under --as, which names one server directly.
	const picks = considered.filter((candidate) => candidate.status === "new" || (candidate.status === "conflict" && rename !== undefined && named.includes(candidate)));
	if (rename !== undefined) {
		const taken = Object.keys(config.servers).find((existing) => normKey(existing) === normKey(rename));
		if (taken) throw new UsageError(`Plugboard already has a server named "${taken}". Pick another name for --as`);
		const problem = validateConfig({ servers: { [rename]: { command: "x" } } }).errors[0];
		if (problem) throw new UsageError(`--as ${problem.replace(/^servers\./, "")}`);
	}
	const imported: Imported[] = [];
	const skipped: { name: string; reason: string }[] = [];
	/** Each candidate now in Plugboard, by its Plugboard name. */
	const inPlugboard = new Map<Candidate, string>();
	let failed = 0;
	for (const candidate of considered) {
		if (candidate.status === "exists") inPlugboard.set(candidate, candidate.existingName ?? candidate.name);
		// Named ones already in Plugboard were only asked for to move them; say nothing about them then.
		if (!all && !move && named.includes(candidate)) continue;
		if (candidate.status === "exists") skipped.push({ name: candidate.name, reason: `already in Plugboard${candidate.existingName === candidate.name ? "" : ` as ${candidate.existingName}`}` });
		if (candidate.status === "conflict" && !picks.includes(candidate)) skipped.push({ name: candidate.name, reason: `Plugboard has a different server named ${candidate.existingName}; import it with --as` });
	}

	for (const candidate of picks) {
		const name = rename ?? candidate.name;
		const entry = structuredClone(candidate.entry);
		// Check before touching the vault, so a bad entry does not leave secrets behind.
		const problem = validateConfig({ servers: { [name]: entry } }).errors[0];
		if (problem) {
			skipped.push({ name, reason: problem });
			failed++;
			continue;
		}
		try {
			const movedSecrets = await moveEntrySecrets(name, entry);
			await addServerEntry(ctx, name, entry, { connect: false });
			const next = nextSteps(name, candidate);
			imported.push({ name, movedSecrets, ...(next.length ? { next } : {}) });
			inPlugboard.set(candidate, name);
		} catch (error) {
			skipped.push({ name, reason: error instanceof Error ? error.message : String(error) });
			failed++;
		}
	}

	if (imported.length > 0 && !args.booleans.has("no-connect")) {
		const stop = ctx.json ? () => undefined : spinner(`Connecting to ${plural(imported.length, "server")}…`);
		const outcomes = await Promise.all(imported.map(({ name }) => refreshServer(ctx, name))).finally(stop);
		for (const [i, outcome] of outcomes.entries()) (imported[i] as Imported).refresh = outcome;
	}

	const moves = move ? await moveOut(ctx, considered, inPlugboard, candidates) : undefined;
	if (moves && moves.outcomes.some((outcome) => !outcome.ok)) failed++;

	emit(
		ctx,
		() => {
			const lines: string[] = [];
			for (const item of imported) {
				lines.push(item.refresh ? describeRefresh(item.refresh) : `${sym.ok()} ${c.bold(item.name)}: imported ${c.dim("(not connected)")}`);
				for (const { key, secret } of item.movedSecrets) lines.push(`  ${c.dim(sym.bullet)} ${key}: moved to the vault as \${secret:${secret}}`);
			}
			const quiet = skipped.filter(({ reason }) => reason.startsWith("already in Plugboard"));
			for (const { name, reason } of skipped) if (!quiet.some((q) => q.name === name)) lines.push(`${sym.warn()} ${c.bold(name)}: ${c.yellow(reason)}`);
			if (quiet.length) lines.push(c.dim(`${plural(quiet.length, "server")} already in Plugboard, left alone`));
			if (moves) lines.push(...describeMoves(moves));
			if (imported.length === 0 && skipped.length === quiet.length && !moves?.outcomes.length) lines.push(`Nothing new to import. ${hint("plug import   lists what was found")}`);
			else if (imported.length > 0) {
				const offline = imported.filter((item) => item.refresh && !item.refresh.ok).length;
				lines.push("", c.dim(`Imported ${plural(imported.length, "server")} into ${path}`));
				if (offline) lines.push(hint(`${offline} did not connect; plug doctor shows why`));
			}
			const todo = imported.filter((item) => item.next?.length);
			if (todo.length) {
				lines.push("", "Before they work:");
				for (const item of todo) lines.push(`  ${c.bold(item.name)}: ${(item.next ?? []).join("   ")}`);
			}
			return lines.join("\n");
		},
		{
			imported,
			skipped,
			...(moves
				? {
						moved: moves.outcomes.map((outcome) => ({ ...outcome, file: tilde(outcome.file) })),
						kept: moves.kept,
						notMoved: moves.notMoved,
						backups: moves.backups,
						...(moves.restart.length ? { restart: moves.restart } : {}),
					}
				: {}),
		},
	);
	return failed > 0 ? 1 : 0;
}

/** What to run before an imported executor source works: executor's sign-ins and keys stay in executor. */
function nextSteps(name: string, candidate: Candidate): string[] {
	if (!candidate.executor) return [];
	if (candidate.executor.auth === "oauth") return [`plug auth ${name}`];
	return candidate.executor.secrets.map((secret) => `plug secret set ${secret}`);
}

interface Moves {
	outcomes: MoveOutcome[];
	kept: { name: string; reason: string }[];
	notMoved: { name: string; reason: string }[];
	backups: string[];
	/** Clients that need a restart or a new session to notice. */
	restart: string[];
	desktopRunning: boolean;
}

/** Turn off, in their clients, the considered servers that are now in Plugboard. */
async function moveOut(ctx: Context, considered: Candidate[], inPlugboard: Map<Candidate, string>, candidates: Candidate[]): Promise<Moves> {
	const requests: MoveRequest[] = [];
	const kept: Moves["kept"] = [];
	const notMoved: Moves["notMoved"] = [];
	for (const candidate of considered) {
		if (candidate.status === "hub") {
			const members = candidates.filter((item) => candidate.hub?.members.includes(item.name));
			const missing = members.filter((item) => !inPlugboard.has(item)).map((item) => item.name);
			const skipped = candidate.hub?.skipped.map((item) => item.name) ?? [];
			if (missing.length || skipped.length) {
				const why = [missing.length && `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in Plugboard`, skipped.length && `${skipped.join(", ")} can't be imported`].filter(Boolean).join("; ");
				notMoved.push({ name: candidate.name, reason: `left on, since ${why}` });
				continue;
			}
			for (const origin of candidate.origins) requests.push({ origin, plugboardName: candidate.name });
			continue;
		}
		const name = inPlugboard.get(candidate);
		if (candidate.native) {
			if (candidate.origins.length) kept.push({ name: candidate.name, reason: `comes with ${candidate.native}` });
			continue;
		}
		if (!candidate.origins.length) continue;
		if (!name) {
			notMoved.push({ name: candidate.name, reason: candidate.status === "conflict" ? "not moved: the name is taken in Plugboard (import it with --as)" : "not moved: it is not in Plugboard" });
			continue;
		}
		for (const origin of candidate.origins) requests.push({ origin, plugboardName: name });
	}
	const { outcomes, backups } = await applyMoves(ctx, requests);
	const touched = [...new Set(outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.label.replace(/ \(project .*\)$/, "")))];
	const desktopRunning = touched.includes("Claude Desktop") && (await clientNeedsRestart("claude-desktop"));
	return { outcomes, kept, notMoved, backups, restart: touched, desktopRunning };
}

const DONE = { disabled: "turned off in", removed: "removed from" } as const;

function describeMoves(moves: Moves): string[] {
	const lines: string[] = [];
	const byName = new Map<string, MoveOutcome[]>();
	for (const outcome of moves.outcomes) byName.set(outcome.plugboardName, [...(byName.get(outcome.plugboardName) ?? []), outcome]);
	for (const [name, outcomes] of byName) {
		const ok = outcomes.filter((outcome) => outcome.ok);
		if (ok.length) lines.push(`${sym.ok()} ${c.bold(name)}: ${ok.map((outcome) => `${DONE[outcome.action]} ${outcome.label}`).join(", ")}`);
		for (const outcome of outcomes.filter((item) => !item.ok)) lines.push(`${sym.warn()} ${c.bold(name)}: ${c.yellow(`not ${DONE[outcome.action]} ${outcome.label}: ${outcome.reason}`)}`);
	}
	for (const { name, reason } of moves.notMoved) lines.push(`${sym.warn()} ${c.bold(name)}: ${c.yellow(reason)}`);
	for (const { name, reason } of moves.kept) lines.push(c.dim(`${sym.ring} ${name}: kept, it ${reason}`));
	if (moves.backups.length) lines.push(c.dim(`Backups: ${moves.backups.join(", ")}`));
	if (moves.restart.length) {
		lines.push(hint(`Restart ${moves.restart.join(", ")} (or start a new session) to stop loading them. Undo: plug import --restore`));
		if (moves.desktopRunning) lines.push(hint("Claude Desktop is running: quit and reopen it to load the change."));
	}
	return lines;
}

async function restoreCommand(ctx: Context, names: string[]): Promise<number> {
	const { outcomes, backups, unknown } = await restoreMoves(ctx, names);
	if (names.length > 0 && unknown.length === names.length) throw new UsageError(`Nothing moved by that name (${unknown.join(", ")}). See what was moved in ${tilde(join(dirname(ctx.path), "moved.json"))}`);
	const touched = [...new Set(outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.label.replace(/ \(project .*\)$/, "")))];
	const desktopRunning = touched.includes("Claude Desktop") && (await clientNeedsRestart("claude-desktop"));
	const BACK: Record<RestoreOutcome["action"], string> = { enabled: "turned back on in", restored: "put back in" };
	emit(
		ctx,
		() => {
			if (outcomes.length === 0) return `Nothing to restore: plug import --move hasn't turned anything off. ${hint("plug import <name>… --move")}`;
			const lines = outcomes.map((outcome) =>
				outcome.ok ? `${sym.ok()} ${c.bold(outcome.plugboardName)}: ${BACK[outcome.action]} ${outcome.label}` : `${sym.warn()} ${c.bold(outcome.plugboardName)}: ${c.yellow(`not ${BACK[outcome.action]} ${outcome.label}: ${outcome.reason}`)}`,
			);
			for (const name of unknown) lines.push(`${sym.warn()} ${c.bold(name)}: ${c.yellow("nothing moved by that name")}`);
			lines.push(c.dim("Plugboard keeps its copies; remove one with plug rm <name>."));
			if (backups.length) lines.push(c.dim(`Backups: ${backups.join(", ")}`));
			if (touched.length) lines.push(hint(`Restart ${touched.join(", ")} (or start a new session) to load them again.`));
			if (desktopRunning) lines.push(hint("Claude Desktop is running: quit and reopen it to load the change."));
			return lines.join("\n");
		},
		{ restored: outcomes.map((outcome) => ({ ...outcome, file: tilde(outcome.file) })), unknown, backups },
	);
	return outcomes.some((outcome) => !outcome.ok) ? 1 : 0;
}

/** The candidate for a name given on the command line, or a usage error saying what to do. */
function pick(candidates: Candidate[], name: string, rename: string | undefined, move: boolean): Candidate {
	const candidate = candidates.find((item) => item.name === name);
	if (!candidate) throw new UsageError(`No server named "${name}" found in other clients. List them: plug import`);
	// With --move, one already in Plugboard is still turned off where it came from.
	if (candidate.status === "exists" && !move) throw new UsageError(`"${name}" is already in Plugboard${candidate.existingName === name ? "" : ` as ${candidate.existingName}`}`);
	if (candidate.status === "conflict" && rename === undefined) {
		throw new UsageError(`Plugboard already has a different server named "${candidate.existingName}". Import this one under another name: plug import ${name} --as <newname>`);
	}
	return candidate;
}

function listCandidates(ctx: Context, candidates: Candidate[], warnings: string[], skipped: { name: string; reason: string }[]): void {
	const views = candidates.map(view);
	emit(
		ctx,
		() => {
			const warn = warnings.map((warning) => `${sym.warn()} ${c.yellow(warning)}`);
			if (candidates.length === 0) {
				const none = `No MCP servers found in other clients ${c.dim("(Claude Code, Cursor, Claude Desktop, Pi, Windsurf, Devin, VS Code, Codex)")}`;
				return [none, ...warn].join("\n");
			}
			const count = (status: Candidate["status"]) => candidates.filter((candidate) => candidate.status === status).length;
			const [fresh, existing, conflicts] = [count("new"), count("exists"), count("conflict")];
			const body = table(
				views.map((v) => [
					c.bold(v.name),
					c.dim(v.status === "hub" ? "hub" : v.kind),
					truncate(v.target, 56),
					c.dim(v.sources.length > 2 ? `${v.sources.slice(0, 2).join(", ")} +${v.sources.length - 2}` : v.sources.join(", ")),
					statusLabel(v),
					c.dim(moveLabel(v)),
				]),
				["NAME", "KIND", "TARGET", "FROM", "STATUS", "WITH --move"],
			);
			const next: string[] = [];
			if (fresh) next.push(hint(`plug import <name>…   or   plug import --all   (adds the ${fresh} new)`));
			if (conflicts) next.push(hint("plug import <name> --as <newname>   when a name is taken by a different server"));
			if (views.some((v) => v.move?.length)) next.push(hint("add --move to turn them off where they came from (undo: plug import --restore)"));
			if (!fresh && !conflicts) next.push(c.dim("Everything found is already in Plugboard."));
			const total = candidates.length - count("hub");
			const head = heading(`${plural(total, "server")} in other MCP clients`, [fresh && `${fresh} new`, existing && `${existing} in Plugboard`, conflicts && `${conflicts} name ${conflicts === 1 ? "conflict" : "conflicts"}`].filter(Boolean).join(" · "));
			return [head, "", body, "", ...next, ...(warn.length ? ["", ...warn] : [])].join("\n");
		},
		{ candidates: views, warnings, ...(skipped.length ? { skipped } : {}) },
	);
}

function statusLabel(v: CandidateView): string {
	if (v.status === "new") return `${c.green(sym.dot)} ${c.green("new")}`;
	if (v.status === "exists") return `${c.dim(sym.ring)} ${c.dim(v.existingName && v.existingName !== v.name ? `in Plugboard as ${v.existingName}` : "in Plugboard")}`;
	if (v.status === "hub") return `${c.dim(sym.ring)} ${c.dim(`replaced by its ${plural(v.hub?.sources.length ?? 0, "source")}`)}`;
	return `${c.yellow(sym.dot)} ${c.yellow("name taken")}`;
}

/** What `--move` would do: "off in Codex", "removed from Cursor", or why it stays. */
function moveLabel(v: CandidateView): string {
	if (v.kept) return `kept: ${v.kept}`;
	if (!v.move?.length) return "";
	if (v.status === "conflict") return "stays (name taken)";
	const off = v.move.filter((m) => m.action === "disable").map((m) => m.source);
	const removed = v.move.filter((m) => m.action === "remove").map((m) => m.source);
	const parts = [off.length && `off in ${off.join(", ")}`, removed.length && `removed from ${removed.join(", ")}`].filter(Boolean);
	return `${v.status === "hub" ? "once all are in: " : ""}${parts.join("; ")}`;
}
