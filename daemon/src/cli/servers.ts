import { parseDuration } from "../config/validate.ts";
import { removeServer, setServer } from "../config/file.ts";
import { reviewServer } from "../policy/review.ts";
import { vault } from "../secrets/vault.ts";
import { PB } from "../trace/semconv.ts";
import { inSpan, recordError } from "../trace/telemetry.ts";
import { detectHub, listExecutorTools } from "../upstream/hub.ts";
import { type Health, UpstreamUnavailableError } from "../upstream/connection.ts";
import { type ServerStatus, serverStatuses } from "../upstream/status.ts";
import type { ServerConfig } from "../config/types.ts";
import { flag, pairs, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { type MovedSecret, moveLiteralSecrets, moveUrlSecrets } from "./literal-secrets.ts";
import { ago, emit, table } from "./output.ts";
import { findDaemon } from "./daemon-client.ts";
import { c, hint, plural, spinner, sym } from "./style.ts";

export const ADD_USAGE = `Usage:
  plug add <name> <url> [--header K=V]… [--auth oauth|none] [--client-id ID] [--note TEXT] [--read-only]
  plug add <name> [--env K=V]… [--cwd DIR] [--idle 10m] [--note TEXT] -- <command> [args…]
  plug add <name> --json '<mcpServers entry>'      (or --json - to read it from stdin)
Options: --no-connect  skip connecting and loading the tool list`;

export interface RefreshOutcome {
	server: string;
	ok: boolean;
	tools?: number;
	/** Skills it publishes (MCP Skills extension). */
	skills?: number;
	/** Event types it offers (MCP Events extension). */
	events?: number;
	added?: string[];
	removed?: string[];
	changed?: string[];
	error?: string;
	hint?: string;
	/** Loaded, but with parts left out (an unwrapped gateway's accounts that didn't answer). */
	warnings?: string[];
}

/** Connect, list tools, and store them in the catalog. */
export function refreshServer(ctx: Context, name: string): Promise<RefreshOutcome> {
	return inSpan("plugboard.catalog.refresh", { attributes: { [PB.server]: name } }, async (span) => {
		const outcome = await refreshNow(ctx, name);
		if (outcome.ok) {
			span.setAttributes({
				[PB.toolCount]: outcome.tools ?? 0,
				[PB.toolsAdded]: outcome.added?.length ?? 0,
				[PB.toolsRemoved]: outcome.removed?.length ?? 0,
				[PB.toolsChanged]: outcome.changed?.length ?? 0,
			});
		} else recordError(span, new Error(outcome.error ?? "refresh failed"), "refresh_failed");
		return outcome;
	});
}

async function refreshNow(ctx: Context, name: string): Promise<RefreshOutcome> {
	const connection = (await ctx.pool()).get(name);
	if (!connection) return { server: name, ok: false, error: "no such server" };
	if (!connection.config.enabled) return { server: name, ok: false, error: "disabled" };
	try {
		const listed = await connection.listTools({ ignoreBackoff: true });
		let tools = listed.tools;
		if (connection.config.unwrap) {
			// A gateway: its tools are the ones behind it, each called through its invoke.
			if (detectHub(tools) !== "executor") return { server: name, ok: false, error: "unwrap is on, but this server is not a gateway Plugboard can unwrap (Executor's search and invoke)", hint: `plug edit ${name} --no-unwrap` };
			const warnings: string[] = [];
			tools = await listExecutorTools({ callTool: (tool, args) => connection.callTool(tool, args) }, { onSkip: (account, error) => warnings.push(`${account} left out: ${error}`) });
			const diff = ctx.catalog.replaceServerTools(name, tools, { fetchedAt: Date.now(), ...(connection.instructions ? { instructions: connection.instructions } : {}) });
			return { server: name, ok: true, tools: tools.length, ...diff, ...(warnings.length ? { warnings } : {}) };
		}
		const diff = ctx.catalog.replaceServerTools(name, tools, {
			fetchedAt: Date.now(),
			...(listed.ttlMs === undefined ? {} : { ttlMs: listed.ttlMs }),
			...(connection.instructions ? { instructions: connection.instructions } : {}),
		});
		// Event types are extra too.
		const events = await connection.listEventTypes().then(
			(types) => {
				ctx.events.replaceTypes(name, types);
				return { count: types?.length };
			},
			(error: unknown) => ({ warning: `events left out: ${error instanceof Error ? error.message : String(error)}` }),
		);
		// Skills are extra: a server whose skills/list fails still has its tools.
		const skills = await connection.listSkills().then(
			(listing) => {
				ctx.skills.replace(name, listing);
				return { count: listing?.skills.length };
			},
			(error: unknown) => ({ warning: `skills left out: ${error instanceof Error ? error.message : String(error)}` }),
		);
		const warnings = [..."warning" in skills ? [skills.warning] : [], ..."warning" in events ? [events.warning] : []];
		return {
			server: name,
			ok: true,
			tools: tools.length,
			...diff,
			...("count" in skills && skills.count ? { skills: skills.count } : {}),
			...("count" in events && events.count ? { events: events.count } : {}),
			...(warnings.length ? { warnings } : {}),
		};
	} catch (error) {
		const health = error instanceof UpstreamUnavailableError ? error.health : undefined;
		return {
			server: name,
			ok: false,
			error: `${health?.message ?? (error instanceof Error ? error.message : String(error))}${health?.detail ? ` (${health.detail})` : ""}`,
			...(health?.state === "needs-auth" ? { hint: `plug auth ${name}` } : {}),
		};
	}
}

export function describeRefresh(outcome: RefreshOutcome): string {
	if (!outcome.ok) {
		const fix = outcome.hint && !outcome.error?.includes(outcome.hint) ? `  ${c.dim(`${sym.arrow} ${outcome.hint}`)}` : "";
		return `${sym.fail()} ${c.bold(outcome.server)}: ${c.red(outcome.error ?? "failed")}${fix}`;
	}
	const changes = [
		outcome.added?.length ? `+${outcome.added.length}` : "",
		outcome.removed?.length ? `-${outcome.removed.length}` : "",
		outcome.changed?.length ? `~${outcome.changed.length} changed` : "",
	].filter(Boolean);
	const warnings = (outcome.warnings ?? []).map((warning) => `\n  ${sym.warn()} ${warning}`).join("");
	return `${sym.ok()} ${c.bold(outcome.server)}: ${outcome.tools} tools${outcome.skills ? `, ${plural(outcome.skills, "skill")}` : ""}${outcome.events ? `, ${plural(outcome.events, "event type")}` : ""}${changes.length ? c.dim(` (${changes.join(", ")})`) : ""}${warnings}`;
}

/**
 * Move credentials in a server entry (header and env values, URL query strings) to the vault, in
 * place, leaving `${secret:NAME}` behind. Returns what moved.
 */
export async function moveEntrySecrets(name: string, entry: Record<string, unknown>): Promise<MovedSecret[]> {
	const moved: MovedSecret[] = [];
	for (const field of ["headers", "env"] as const) {
		const record = entry[field];
		if (record && typeof record === "object" && Object.values(record).every((v) => typeof v === "string")) {
			const result = await moveLiteralSecrets(name, record as Record<string, string>);
			entry[field] = result.record;
			moved.push(...result.moved);
		}
	}
	if (typeof entry.url === "string") {
		const result = await moveUrlSecrets(name, entry.url);
		entry.url = result.url;
		moved.push(...result.moved);
	}
	return moved;
}

/** Write a server to the config and, unless told not to, connect and load its tools. Shared by `plug add` and `plug import`. */
export async function addServerEntry(
	ctx: Context,
	name: string,
	entry: Record<string, unknown>,
	options: { connect: boolean },
): Promise<{ path: string; refresh?: RefreshOutcome }> {
	const { path } = await ctx.config();
	ctx.reloadConfig(await setServer(path, name, entry));
	if (!options.connect) return { path };
	const stop = ctx.json ? () => undefined : spinner(`Connecting to ${name}…`);
	return { path, refresh: await refreshServer(ctx, name).finally(stop) };
}

export async function addCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["header", "auth", "client-id", "note", "env", "cwd", "idle", "json"] });
	const [name, url, ...extra] = args.positionals;
	if (!name || extra.length > 0) throw new UsageError(ADD_USAGE);
	if (name === "plugboard" || name === "recipes") throw new UsageError(`"${name}" is reserved for Plugboard's own tools. Pick another name.`);
	const { config, path } = await ctx.config();
	if (config.servers[name]) throw new UsageError(`Server "${name}" already exists. Remove it first: plug rm ${name}`);

	let entry: Record<string, unknown>;
	const moved: MovedSecret[] = [];
	const json = flag(args, "json");
	if (json !== undefined) {
		const parsed = JSON.parse(json === "-" ? await Bun.stdin.text() : json) as Record<string, unknown>;
		// A whole `{"mcpServers": {"x": {...}}}` snippet with one server is fine too.
		const inner = (parsed.mcpServers ?? parsed.servers) as Record<string, Record<string, unknown>> | undefined;
		entry = { ...(inner ? (Object.values(inner)[0] ?? {}) : parsed) };
		// Pasted snippets often carry real keys; keep them out of the config like --header and --env do.
		moved.push(...(await moveEntrySecrets(name, entry)));
	} else if (url) {
		const result = await moveUrlSecrets(name, url);
		entry = { url: result.url };
		moved.push(...result.moved);
		const headers = pairs(args, "header");
		if (Object.keys(headers).length) {
			const result = await moveLiteralSecrets(name, headers);
			entry.headers = result.record;
			moved.push(...result.moved);
		}
		const auth = flag(args, "auth");
		if (auth) entry.auth = auth;
		const clientId = flag(args, "client-id");
		if (clientId) entry.clientId = clientId;
	} else if (args.rest.length > 0) {
		const [command, ...commandArgs] = args.rest;
		entry = { command, ...(commandArgs.length ? { args: commandArgs } : {}) };
		const env = pairs(args, "env");
		if (Object.keys(env).length) {
			const result = await moveLiteralSecrets(name, env);
			entry.env = result.record;
			moved.push(...result.moved);
		}
		const cwd = flag(args, "cwd");
		if (cwd) entry.cwd = cwd;
		const idle = flag(args, "idle");
		if (idle) {
			if (parseDuration(idle) === undefined) throw new UsageError(`--idle must look like "10m" or "30s"`);
			entry.idleTimeout = idle;
		}
	} else {
		throw new UsageError(ADD_USAGE);
	}
	const note = flag(args, "note");
	if (note) entry.note = note;
	if (args.booleans.has("read-only")) entry.readOnly = true;

	const added = await addServerEntry(ctx, name, entry, { connect: !args.booleans.has("no-connect") });
	const lines = [`${sym.ok()} Added ${c.bold(name)} ${c.dim(`to ${added.path}`)}`];
	for (const { key, secret } of moved) lines.push(`  ${c.dim(sym.bullet)} ${key}: moved to the vault as \${secret:${secret}}`);
	if (added.refresh) lines.push(`  ${describeRefresh(added.refresh)}`);
	// A first safety review, as soon as the tools are known.
	const review = added.refresh?.ok ? reviewServer(ctx.currentConfig(), name, ctx.catalog.tools(name)) : undefined;
	if (review?.total) {
		lines.push(`  ${c.dim("review:")} ${review.summary}`);
		if (review.suggestions.length) lines.push(`  ${hint(`plug review ${name}  ${c.dim(`(${plural(review.suggestions.length, "suggestion")})`)}`)}`);
	}
	emit(ctx, lines.join("\n"), { added: name, path: added.path, entry, movedSecrets: moved, refresh: added.refresh, ...(review ? { review } : {}) });
	return 0;
}

export async function rmCommand(ctx: Context, argv: string[]): Promise<number> {
	const [name] = parseArgs(argv).positionals;
	if (!name) throw new UsageError("Usage: plug rm <name>");
	const { config, path } = await ctx.config();
	if (!config.servers[name]) throw new UsageError(`No server named "${name}"`);
	ctx.reloadConfig(await removeServer(path, name));
	ctx.catalog.removeServer(name);
	ctx.skills.remove(name);
	ctx.events.removeServer(name);
	ctx.eraCache.forget(name);
	// OAuth tokens belong to this server's URL; ${secret:…} values may be shared, so they stay.
	const hadTokens = (await vault().get(`oauth:${name}`)) !== undefined;
	await vault().delete(`oauth:${name}`);
	emit(ctx, `${sym.ok()} Removed ${c.bold(name)}.${hadTokens ? c.dim(" Its OAuth tokens were deleted.") : ""}`, { removed: name, deletedOAuthTokens: hadTokens });
	return 0;
}

export async function refreshCommand(ctx: Context, argv: string[]): Promise<number> {
	const { config } = await ctx.config();
	const requested = parseArgs(argv).positionals;
	const names = requested.length ? requested : Object.keys(config.servers).filter((n) => config.servers[n]?.enabled);
	for (const name of names) if (!config.servers[name]) throw new UsageError(`No server named "${name}"`);
	const stop = ctx.json ? () => undefined : spinner(`Refreshing ${plural(names.length, "server")}…`);
	const outcomes = await Promise.all(names.map((name) => refreshServer(ctx, name))).finally(stop);
	emit(ctx, outcomes.map(describeRefresh).join("\n") || `No servers configured. ${hint("plug add <name> <url>")}`, outcomes);
	return outcomes.every((o) => o.ok) ? 0 : 1;
}

/** `plug ls`: the configured servers, from the config and caches, with live health when the daemon runs. */
export async function lsCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const loaded = await ctx.config();
	const { config, path, warnings } = loaded;
	// The daemon knows how each connection is doing right now; without it, this is what is known offline.
	const daemon = await findDaemon(ctx.path);
	const live = daemon
		? await daemon
				.fetch("/api/status", { signal: AbortSignal.timeout(2000) })
				.then((r) => (r.ok ? (r.json() as Promise<{ servers: { name: string; health?: Health }[] }>) : undefined))
				.then((body) => new Map((body?.servers ?? []).map((s) => [s.name, s.health])))
				.catch(() => undefined)
		: undefined;
	const statuses = await serverStatuses(config.servers, ctx.catalog, (name) => live?.get(name));
	const rows = statuses.map((status) => {
		const server = config.servers[status.name] as ServerConfig;
		const era = ctx.eraCache.get(status.name);
		return {
			...status,
			kind: server.kind,
			enabled: server.enabled,
			target: server.kind === "http" ? server.url : [server.command, ...server.args].join(" "),
			era: era ? `${era.era} ${era.protocolVersion}` : "",
			auth: server.kind === "http" ? (server.auth ?? "") : "",
		};
	});
	emit(
		ctx,
		() => {
			if (rows.length === 0) return `No servers yet ${c.dim(`(${path})`)}\n${hint("plug add <name> <url>   or   plug add <name> -- <command> [args…]")}`;
			const connected = rows.filter((r) => r.status === "connected").length;
			const head = [
				c.bold("Plugboard"),
				c.dim(plural(rows.length, "server")),
				daemon ? `${c.green(sym.dot)} ${c.dim(`daemon at ${daemon.base}/mcp${connected ? ` · ${connected} connected` : ""}`)}` : `${c.dim(sym.ring)} ${c.dim("daemon not running · offline view")}`,
			].join("  ");
			const body = table(
				rows.map((r) => [
					r.enabled ? c.bold(r.name) : c.dim(r.name),
					statusLabel(r),
					r.tools ? String(r.tools) : c.dim("–"),
					c.dim(r.fetchedAt ? ago(r.fetchedAt) : ""),
					protocol(r.era),
					c.dim(r.kind === "stdio" ? "local" : "http"),
					authLabel(r),
					[r.readOnly ? c.blue("read-only") : "", r.note ? c.dim(r.note) : ""].filter(Boolean).join(c.dim(" · ")),
				]),
				["SERVER", "STATUS", "TOOLS", "UPDATED", "PROTOCOL", "KIND", "AUTH", "NOTES"],
				{ right: [2] },
			);
			const problems: string[] = [];
			for (const r of rows) if (r.status === "error") problems.push(`${sym.fail()} ${c.bold(r.name)}  ${c.red(r.message ?? "error")}${r.health?.detail ? `\n    ${c.dim(r.health.detail)}` : ""}`);
			const signIn = rows.filter((r) => r.status === "needs-auth" || r.status === "auth-expired").map((r) => r.name);
			if (signIn.length) problems.push(hint(`${plural(signIn.length, "server")} ${signIn.length === 1 ? "needs" : "need"} sign-in: plug auth ${signIn[0]}${signIn.length > 1 ? c.dim(`  (also ${signIn.slice(1).join(", ")})`) : ""}`));
			const secrets = rows.flatMap((r) => r.missingSecrets);
			if (secrets.length) problems.push(hint(`missing secrets: plug secret set ${secrets[0]}${secrets.length > 1 ? c.dim(`  (also ${secrets.slice(1).join(", ")})`) : ""}`));
			const shortLived = rows.filter((r) => r.oauth?.signedIn && !r.oauth.refreshable && r.status !== "auth-expired").map((r) => r.name);
			if (shortLived.length) problems.push(hint(`no refresh token for ${shortLived.join(", ")}: the sign-in ends when its access token expires. plug auth ${shortLived[0]} signs in again with offline access.`));
			if (!daemon) problems.push(hint("start the daemon for live status: plug daemon start"));
			for (const warning of warnings) problems.push(`${sym.warn()} ${c.yellow(warning)}`);
			if (args.booleans.has("verbose")) problems.push(c.dim(`config: ${path}`));
			return `${head}\n\n${body}${problems.length ? `\n\n${problems.join("\n")}` : ""}`;
		},
		{ path, daemon: daemon?.base, servers: rows, warnings },
	);
	return 0;
}

function statusLabel(row: ServerStatus): string {
	switch (row.status) {
		case "connected":
			return `${c.green(sym.dot)} ${c.green("connected")}`;
		case "ready":
			return `${c.green(sym.dot)} ${c.dim("ready")}`;
		case "not-loaded":
			return `${c.dim(sym.ring)} ${c.dim(row.message === "connecting" ? "connecting" : "not loaded")}`;
		case "needs-auth":
			return `${c.yellow(sym.dot)} ${c.yellow("needs sign-in")}`;
		case "auth-expired":
			return `${c.yellow(sym.dot)} ${c.yellow("sign-in expired")}`;
		case "needs-secret":
			return `${c.yellow(sym.dot)} ${c.yellow("needs secret")}`;
		case "error":
			return `${c.red(sym.dot)} ${c.red("error")}`;
		default:
			return `${c.dim(sym.ring)} ${c.dim("off")}`;
	}
}

function protocol(era: string): string {
	if (!era) return c.dim("–");
	const [kind, version] = era.split(" ");
	return kind === "modern" ? (version ?? "") : c.dim(`${version} legacy`);
}

function authLabel(row: ServerStatus & { kind: string; auth: string }): string {
	if (row.missingSecrets.length) return c.yellow(`${sym.warn()} secret`);
	if (row.kind === "stdio") return "";
	if (row.status === "auth-expired") return c.yellow("expired");
	if (row.oauth?.signedIn) return row.oauth.refreshable ? `${sym.ok()} ${c.dim("oauth")}` : `${sym.warn()} ${c.dim("oauth, no refresh")}`;
	if (row.status === "needs-auth") return c.yellow("sign in");
	return c.dim("–");
}
