import { join } from "node:path";
import type { CallToolResult, Tool } from "@plugboard/mcp";
import type { Catalog } from "../catalog/catalog.ts";
import type { CatalogTool } from "../catalog/types.ts";
import { loadConfig } from "../config/file.ts";
import type { PlugConfig, PolicyLevel } from "../config/types.ts";
import { type Decision, decide, toolOffBy } from "../policy/policy.ts";
import { reviewServer } from "../policy/review.ts";
import { serverStatuses } from "../upstream/status.ts";

/**
 * Plugboard's own tools, for agents: list and review servers, search the MCP Registry, add servers,
 * and change settings. They sit in the catalog as server `plugboard`, so agents find them with
 * search like any other tool, and the four tools agents see stay the same.
 *
 * The rule is the direction of the change, not the tool. Reading, and changes that only tighten
 * (turn off, read-only, ask, block), run at once. Adding a server, removing one, and anything that
 * loosens (turn on, writable, allow, a new note) asks the user every time, with no "always allow":
 * an agent that was talked into it by a web page can only ask. Secrets never pass through an agent.
 *
 * Changes run the same `plug` commands the app uses, so they get the same checks.
 */

export const BUILTIN_SERVER = "plugboard";

const SECRET_NAME = /token|key|secret|password|passwd|auth|credential|cookie|session/i;
const SECRET_REF = /^\s*(?:(?:Bearer|Basic|Token)\s+)?\$\{secret:[A-Za-z0-9._-]+\}\s*$/i;
const NOTE = "Never pass secret values: use ${secret:NAME} instead, and ask the user to set NAME in Plugboard.";

export const BUILTIN_TOOLS: Tool[] = [
	{
		name: "list_servers",
		title: "List Plugboard servers",
		description: "Plugboard's own settings and config: every connected MCP server, whether it is on (enabled) or off (disabled), read-only, its note, its status (ready, needs sign-in, needs a secret, error), and its tool count.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "review_server",
		title: "Review a server's tools",
		description:
			"A safety review of one server's tools: how the server labels them (read only, changes data, can delete), tools that can do anything (raw code, SQL, commands, API requests), tools that may reveal secrets, labels that look wrong, and suggestions. Apply a suggestion with change_tool.",
		inputSchema: { type: "object", properties: { server: { type: "string", description: "Server name from list_servers." } }, required: ["server"] },
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "search_registry",
		title: "Search the MCP Registry",
		description: "Search the official MCP Registry for servers to add. Without a query, lists popular ones. Each result has a registry name to pass to add_server, and says whether the service published it from its own domain.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string", description: "e.g. \"sentry\" or \"postgres\"." }, limit: { type: "integer", minimum: 1, maximum: 25 } },
		},
		annotations: { readOnlyHint: true, openWorldHint: true },
	},
	{
		name: "add_server",
		title: "Add a server",
		description: `Add an MCP server: from the MCP Registry (registry), by URL (url), or as a local command (command). The user approves it first and sees exactly what will connect or run. Remote servers that use OAuth then need a sign-in: call sign_in, or the user clicks Sign In in Plugboard. ${NOTE}`,
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Name in Plugboard: letters, digits, dot, dash, underscore. Tool ids become name__tool." },
				registry: { type: "string", description: "A registry name from search_registry, e.g. io.github.getsentry/sentry-mcp. Preferred." },
				url: { type: "string", description: "A remote server's URL." },
				command: { type: "array", items: { type: "string" }, description: 'A local server\'s command line, e.g. ["npx", "-y", "@example/mcp"].' },
				headers: { type: "object", additionalProperties: { type: "string" }, description: "HTTP headers for a remote server. Secret values as ${secret:NAME}." },
				env: { type: "object", additionalProperties: { type: "string" }, description: "Environment for a local server. Secret values as ${secret:NAME}." },
				note: { type: "string", description: "A note other agents read, e.g. which account this is." },
				read_only: { type: "boolean", description: "Only allow tools the server marks read-only." },
				reason: { type: "string", description: "Why you want this change, in a sentence. The user sees it, marked as yours, when they are asked." },
			},
			required: ["name"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	{
		name: "change_server",
		title: "Turn a server on or off",
		description: "Change Plugboard's settings for a whole MCP server: enable or disable it (turn it on or off, hiding all its tools), make it read-only or writable, or change its note. Disabling and making read-only happen at once; enabling, making writable, and new notes ask the user first.",
		inputSchema: {
			type: "object",
			properties: {
				server: { type: "string" },
				on: { type: "boolean" },
				read_only: { type: "boolean" },
				note: { type: "string", description: "The new note; an empty string removes it." },
				reason: { type: "string", description: "Why you want this change, in a sentence. The user sees it, marked as yours, when they are asked." },
			},
			required: ["server"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	},
	{
		name: "change_tool",
		title: "Turn a tool on or off",
		description:
			'Change Plugboard\'s settings for one tool: enable or disable it (turn it on or off; a disabled tool is hidden from every agent), or set its permission when an agent calls it: "allow", "ask" (the user approves each call), "deny" (block it), or "default" (remove the tool\'s own rule). Disabling, blocking, and asking happen at once; the others ask the user first.',
		inputSchema: {
			type: "object",
			properties: {
				tool: { type: "string", description: "Tool id, e.g. linear__delete_issue." },
				on: { type: "boolean" },
				policy: { type: "string", enum: ["allow", "ask", "deny", "default"] },
				reason: { type: "string", description: "Why you want this change, in a sentence. The user sees it, marked as yours, when they are asked." },
			},
			required: ["tool"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	},
	{
		name: "remove_server",
		title: "Remove a server",
		description: "Remove a server and its sign-in. The user approves it first.",
		inputSchema: { type: "object", properties: { server: { type: "string" }, reason: { type: "string", description: "Why you want this change, in a sentence. The user sees it, marked as yours, when they are asked." }, }, required: ["server"] },
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
	},
	{
		name: "sign_in",
		title: "Start a sign-in",
		description: "Open a server's OAuth sign-in in the user's browser. Plugboard's own page shows where they are going; they finish it there. Returns at once.",
		inputSchema: { type: "object", properties: { server: { type: "string" } }, required: ["server"] },
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
];

export interface BuiltinDeps {
	config: () => PlugConfig;
	configPath: string;
	catalog: Catalog;
	health: (server: string) => import("../upstream/connection.ts").Health | undefined;
	/** Open a server's sign-in in the browser; returns the page it opened. */
	signIn: (server: string) => Promise<string>;
	/** Reload the config after a change, so the next call sees it at once. */
	reload: () => Promise<void>;
	/** Run `plug <args> --json`; tests replace it. */
	run?: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
}

const LEVELS: Record<PolicyLevel, number> = { allow: 0, ask: 1, deny: 2 };

export class Builtin {
	readonly server = BUILTIN_SERVER;

	constructor(private readonly deps: BuiltinDeps) {}

	/**
	 * Whether this call runs at once or asks the user. `kind: "manage"` approvals never offer
	 * "always allow". The reason is what the approval panel shows, in the user's terms.
	 */
	async decide(tool: CatalogTool, args: Record<string, unknown>): Promise<Decision> {
		// The file, not the daemon's copy: a change made a moment ago must count (off, then on again).
		const config = (await loadConfig(this.deps.configPath)).config;
		// The agent's own explanation goes to the user as its claim, never as Plugboard's.
		const claim = typeof args.reason === "string" && args.reason.trim() ? ` The agent says: “${args.reason.trim().slice(0, 300)}”` : "";
		const ask = (reason: string): Decision => ({ level: "ask", reason: `${reason}${claim}`, kind: "manage" });
		const run = (reason: string): Decision => ({ level: "allow", reason, kind: "manage" });
		switch (tool.name) {
			case "list_servers":
			case "review_server":
			case "search_registry":
				return run("only reads");
			case "sign_in":
				return run("the user finishes it in the browser");
			case "add_server":
				return ask(describeAdd(args));
			case "remove_server":
				return ask(`It removes ${str(args.server)} and deletes its sign-in. Agents can no longer use it.`);
			case "change_server": {
				const server = config.servers[str(args.server)];
				const looser: string[] = [];
				if (args.on === true && server && !server.enabled) looser.push(`turns ${str(args.server)} back on`);
				if (args.read_only === false && server?.readOnly) looser.push(`makes ${str(args.server)} writable, so agents can run tools that change data`);
				if (typeof args.note === "string" && args.note !== (server?.note ?? "")) looser.push(args.note ? `changes its note, which agents follow, to “${args.note}”` : "removes its note, which agents follow");
				return looser.length ? ask(`It ${looser.join(", and ")}.`) : run("only tightens");
			}
			case "change_tool": {
				const target = this.deps.catalog.get(str(args.tool));
				if (!target) return run("nothing to change");
				const looser: string[] = [];
				if (args.on === true && toolOffBy(config, target) !== undefined) looser.push(`turns ${target.id} back on`);
				if (typeof args.policy === "string") {
					const rules = { ...config.policy.rules };
					if (args.policy === "default") delete rules[target.id];
					else rules[target.id] = args.policy as PolicyLevel;
					const now = decide(config, target).level;
					const next = decide({ ...config, policy: { ...config.policy, rules } }, target).level;
					if (LEVELS[next] < LEVELS[now]) looser.push(next === "allow" ? `lets ${target.id} run without asking` : `makes ${target.id} ask instead of being blocked`);
				}
				return looser.length ? ask(`It ${looser.join(", and ")}.`) : run("only tightens");
			}
			default:
				return ask("an unknown Plugboard tool");
		}
	}

	/**
	 * Problems with the request itself, refused before anyone is asked: a secret value (it would sit
	 * in the agent's conversation), a bad name, or not exactly one source for a new server.
	 */
	check(tool: CatalogTool, args: Record<string, unknown>): string | undefined {
		if (tool.name !== "add_server") return undefined;
		const name = str(args.name);
		if (!/^[A-Za-z0-9._-]+$/.test(name)) return "name may only use letters, digits, dot, dash, and underscore.";
		if (name === BUILTIN_SERVER) return `"${BUILTIN_SERVER}" is reserved for Plugboard's own tools. Pick another name.`;
		if ([args.registry, args.url, args.command].filter((v) => v !== undefined).length !== 1) return "Pass exactly one of registry, url, or command.";
		if (typeof args.url === "string" && !/^https?:\/\//.test(args.url)) return "url must start with https:// (or http:// for a local server).";
		if (args.command !== undefined && (!Array.isArray(args.command) || args.command.length === 0)) return 'command must be a non-empty array, e.g. ["npx", "-y", "@example/mcp"].';
		for (const field of ["headers", "env"] as const) {
			const value = args[field];
			if (value === undefined) continue;
			if (typeof value !== "object" || value === null || Array.isArray(value)) return `${field} must be an object of strings.`;
			for (const [key, raw] of Object.entries(value)) {
				if (SECRET_NAME.test(key) && !SECRET_REF.test(String(raw))) {
					return `Don't pass the value of ${key}: it would stay in your conversation. Use \${secret:${name}-${key.toLowerCase().replace(/[^a-z0-9]+/g, "-")}} as the value instead, and ask the user to set that secret in Plugboard.`;
				}
			}
		}
		return undefined;
	}

	/** The search tag agents see before they call. */
	tag(tool: CatalogTool): string {
		if (tool.name === "add_server" || tool.name === "remove_server") return " [asks the user first]";
		if (tool.name === "change_server" || tool.name === "change_tool") return " [asks the user first when it loosens anything]";
		return "";
	}

	async call(tool: CatalogTool, args: Record<string, unknown>): Promise<CallToolResult> {
		try {
			return text(await this.dispatch(tool.name, args));
		} catch (error) {
			return text(error instanceof Error ? error.message : String(error), true);
		}
	}

	private async dispatch(name: string, args: Record<string, unknown>): Promise<string> {
		const config = this.deps.config();
		switch (name) {
			case "list_servers": {
				const statuses = await serverStatuses(config.servers, this.deps.catalog, this.deps.health);
				return JSON.stringify(
					statuses.map((s) => ({
						name: s.name,
						on: config.servers[s.name]?.enabled ?? false,
						readOnly: config.servers[s.name]?.readOnly ?? false,
						...(config.servers[s.name]?.note ? { note: config.servers[s.name]?.note } : {}),
						status: s.status,
						...(s.message ? { message: s.message } : {}),
						...(s.tools !== undefined ? { tools: s.tools } : {}),
					})),
					null,
					2,
				);
			}
			case "review_server": {
				const server = this.known(args.server);
				const review = reviewServer(config, server, this.deps.catalog.tools(server));
				return JSON.stringify(
					{
						summary: review.summary,
						worthALook: review.tools.filter((t) => t.flags.length).map((t) => ({ tool: t.id, label: t.kind, now: t.on ? t.level : "off", flags: t.flags.map((f) => f.text) })),
						suggestions: review.suggestions.map((s) => ({ text: s.text, apply: s.changes.map((c) => ({ tool: "plugboard__change_tool", args: { tool: c.tool, policy: c.set } })) })),
					},
					null,
					2,
				);
			}
			case "search_registry": {
				const query = typeof args.query === "string" ? args.query.trim() : "";
				const limit = typeof args.limit === "number" ? Math.min(Math.max(1, Math.floor(args.limit)), 25) : 10;
				const found = (await this.plug(["discover", ...(query ? [query] : []), "--limit", String(limit)])) as { entries: Record<string, unknown>[] };
				return JSON.stringify(
					found.entries.map((e) => ({
						registry: e.registryName,
						name: e.suggestedName,
						title: e.title,
						description: e.description,
						official: e.official,
						publisher: e.publisher,
						kind: (e.install as { kind: string }).kind,
						needs: ((e.install as { inputs: { name: string; required: boolean; secret: boolean }[] }).inputs ?? []).filter((i) => i.required).map((i) => `${i.name}${i.secret ? " (secret: pass ${secret:NAME} and ask the user to set it)" : ""}`),
						...(e.added ? { alreadyAddedAs: e.added } : {}),
					})),
					null,
					2,
				);
			}
			case "add_server":
				return this.add(args);
			case "change_server": {
				const server = this.known(args.server);
				const done: string[] = [];
				if (typeof args.on === "boolean") {
					await this.plug([args.on ? "enable" : "disable", server]);
					done.push(args.on ? "turned on" : "turned off");
				}
				if (typeof args.read_only === "boolean") {
					await this.plug(["edit", server, args.read_only ? "--read-only" : "--writable"]);
					done.push(args.read_only ? "read-only" : "writable");
				}
				if (typeof args.note === "string") {
					await this.plug(["edit", server, ...(args.note ? ["--note", args.note] : ["--no-note"])]);
					done.push(args.note ? "note set" : "note removed");
				}
				return done.length ? `${server}: ${done.join(", ")}.` : `Nothing to change on ${server}.`;
			}
			case "change_tool": {
				const tool = this.deps.catalog.get(str(args.tool));
				if (!tool || tool.server === BUILTIN_SERVER) throw new Error(`No tool "${str(args.tool)}". Find tools with search.`);
				const done: string[] = [];
				if (typeof args.on === "boolean") {
					await this.plug(["tools", args.on ? "on" : "off", tool.id]);
					done.push(args.on ? "turned on" : "turned off");
				}
				if (typeof args.policy === "string") {
					if (!["allow", "ask", "deny", "default"].includes(args.policy)) throw new Error('policy must be "allow", "ask", "deny", or "default"');
					if (args.policy === "default") {
						if (this.deps.config().policy.rules[tool.id]) await this.plug(["policy", "rm", tool.id]);
					} else {
						await this.plug(["policy", "set", tool.id, args.policy]);
					}
					done.push(args.policy === "default" ? "follows the default" : `policy ${args.policy}`);
				}
				return done.length ? `${tool.id}: ${done.join(", ")}.` : `Nothing to change on ${tool.id}.`;
			}
			case "remove_server": {
				const server = this.known(args.server);
				await this.plug(["rm", server]);
				return `Removed ${server}.`;
			}
			case "sign_in": {
				const server = this.known(args.server);
				const page = await this.deps.signIn(server);
				return `Opened the sign-in for ${server} in the user's browser (${page}). They finish it there; then ${server}'s tools load.`;
			}
			default:
				throw new Error(`Unknown Plugboard tool ${name}`);
		}
	}

	private async add(args: Record<string, unknown>): Promise<string> {
		// check() already refused bad names, sources, and secret values.
		const name = str(args.name);
		const pairs = (value: unknown, flag: string): string[] =>
			value && typeof value === "object" ? Object.entries(value).flatMap(([key, raw]) => [flag, `${key}=${String(raw)}`]) : [];
		const common = [...(typeof args.note === "string" && args.note ? ["--note", args.note] : []), ...(args.read_only === true ? ["--read-only"] : [])];
		let result: { added?: string; review?: { summary: string; suggestions: unknown[] }; refresh?: { ok: boolean; error?: string } };
		if (typeof args.registry === "string") {
			result = (await this.plug(["discover", "add", args.registry, "--as", name, ...pairs(args.headers, "--header"), ...pairs(args.env, "--env"), ...common])) as typeof result;
		} else if (typeof args.url === "string") {
			result = (await this.plug(["add", name, args.url, ...pairs(args.headers, "--header"), ...common])) as typeof result;
		} else {
			const command = Array.isArray(args.command) ? args.command.map(String) : [];
			result = (await this.plug(["add", name, ...pairs(args.env, "--env"), ...common, "--", ...command])) as typeof result;
		}
		// Read the file: the daemon reloads its own copy a moment after the change.
		const added = (await loadConfig(this.deps.configPath)).config.servers[name];
		const status = added ? (await serverStatuses({ [name]: added }, this.deps.catalog, this.deps.health).catch(() => []))[0] : undefined;
		const next =
			status?.status === "needs-auth" || status?.status === "auth-expired"
				? ` It needs a sign-in: call plugboard__sign_in with { "server": "${name}" }, or ask the user to click Sign In in Plugboard.`
				: status?.status === "needs-secret"
					? ` It needs ${status.missingSecrets?.join(", ")}: ask the user to set ${status.missingSecrets?.length === 1 ? "it" : "them"} in Plugboard (the server shows Set Secret).`
					: "";
		return `Added ${name}.${result.review ? ` ${result.review.summary}` : ""}${result.review?.suggestions.length ? " Its review has suggestions: call plugboard__review_server." : ""}${next}`;
	}

	private known(value: unknown): string {
		const name = str(value);
		if (!this.deps.config().servers[name]) throw new Error(`No server named "${name}". See them with plugboard__list_servers.`);
		return name;
	}

	/** `plug <args> --json` against this daemon's config; throws with the CLI's message on failure. */
	private async plug(args: string[]): Promise<unknown> {
		const run = this.deps.run ?? defaultRun;
		// Global flags first: anything after a local command's "--" belongs to that command.
		const { code, out, err } = await run(["--json", "--config", this.deps.configPath, ...args]);
		await this.deps.reload();
		if (code !== 0) {
			const missing = (safeJson(out) as { missing?: { name: string; secret: boolean }[] } | undefined)?.missing;
			if (missing?.length) throw new Error(`It needs ${missing.map((m) => `${m.name}${m.secret ? " (a secret: pass \${secret:NAME} and ask the user to set it in Plugboard)" : ""}`).join(", ")}. Pass them in headers (remote) or env (local).`);
			throw new Error((err || out).replace(/\u001b\[[0-9;]*m/g, "").replace(/^✗\s*/, "").trim() || `plug ${args[0]} failed`);
		}
		try {
			return JSON.parse(out);
		} catch {
			return {};
		}
	}
}

/** The same binary this daemon runs from: the compiled `plug`, or bun with main.ts in development. */
async function defaultRun(args: string[]): Promise<{ code: number; out: string; err: string }> {
	const self = /\/bun(-debug)?$/.test(process.execPath) ? [process.execPath, join(import.meta.dir, "..", "main.ts")] : [process.execPath];
	const proc = Bun.spawn([...self, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, NO_COLOR: "1" } });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

/** What the approval panel says about an add: where it connects, or what it runs. */
function describeAdd(args: Record<string, unknown>): string {
	const name = str(args.name);
	if (typeof args.registry === "string") return `It adds ${name} from the MCP Registry entry ${args.registry}. Plugboard connects to, or runs, whatever that entry says.`;
	if (typeof args.url === "string") {
		let host = args.url;
		try {
			host = new URL(args.url).host;
		} catch {}
		return `It adds ${name}, which connects to ${host}. Agents can then use its tools.`;
	}
	const command = Array.isArray(args.command) ? args.command.map(String).join(" ") : "";
	return `It adds ${name}, which runs a program on this Mac: ${command}. Only allow programs you trust.`;
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function text(value: string, isError = false): CallToolResult {
	return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}
