import { parseDuration } from "../config/validate.ts";
import { removeServer, setServer } from "../config/file.ts";
import { readAccessToken } from "../secrets/oauth-store.ts";
import { secretAccount, secretNames } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { PB } from "../trace/semconv.ts";
import { inSpan, recordError } from "../trace/telemetry.ts";
import { UpstreamUnavailableError } from "../upstream/connection.ts";
import { flag, pairs, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { moveLiteralSecrets, moveUrlSecrets } from "./literal-secrets.ts";
import { ago, emit, table } from "./output.ts";

export const ADD_USAGE = `Usage:
  plug add <name> <url> [--header K=V]… [--auth oauth|none] [--client-id ID] [--note TEXT] [--read-only]
  plug add <name> [--env K=V]… [--cwd DIR] [--idle 10m] [--note TEXT] -- <command> [args…]
  plug add <name> --json '<mcpServers entry>'      (or --json - to read it from stdin)
Options: --no-connect  skip connecting and loading the tool list`;

export interface RefreshOutcome {
	server: string;
	ok: boolean;
	tools?: number;
	added?: string[];
	removed?: string[];
	changed?: string[];
	error?: string;
	hint?: string;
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
		const { tools, ttlMs } = await connection.listTools({ ignoreBackoff: true });
		const diff = ctx.catalog.replaceServerTools(name, tools, { fetchedAt: Date.now(), ...(ttlMs === undefined ? {} : { ttlMs }) });
		return { server: name, ok: true, tools: tools.length, ...diff };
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

function describeRefresh(outcome: RefreshOutcome): string {
	if (!outcome.ok) return `${outcome.server}: ${outcome.error}${outcome.hint && !outcome.error?.includes(outcome.hint) ? ` (run: ${outcome.hint})` : ""}`;
	const changes = [
		outcome.added?.length ? `+${outcome.added.length}` : "",
		outcome.removed?.length ? `-${outcome.removed.length}` : "",
		outcome.changed?.length ? `~${outcome.changed.length} changed` : "",
	].filter(Boolean);
	return `${outcome.server}: ${outcome.tools} tools${changes.length ? ` (${changes.join(", ")})` : ""}`;
}

export async function addCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["header", "auth", "client-id", "note", "env", "cwd", "idle", "json"] });
	const [name, url, ...extra] = args.positionals;
	if (!name || extra.length > 0) throw new UsageError(ADD_USAGE);
	const { config, path } = await ctx.config();
	if (config.servers[name]) throw new UsageError(`Server "${name}" already exists. Remove it first: plug rm ${name}`);

	let entry: Record<string, unknown>;
	const moved: { key: string; secret: string }[] = [];
	const json = flag(args, "json");
	if (json !== undefined) {
		const parsed = JSON.parse(json === "-" ? await Bun.stdin.text() : json) as Record<string, unknown>;
		// A whole `{"mcpServers": {"x": {...}}}` snippet with one server is fine too.
		const inner = (parsed.mcpServers ?? parsed.servers) as Record<string, Record<string, unknown>> | undefined;
		entry = { ...(inner ? (Object.values(inner)[0] ?? {}) : parsed) };
		// Pasted snippets often carry real keys; keep them out of the config like --header and --env do.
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

	ctx.reloadConfig(await setServer(path, name, entry));
	const lines = [`Added ${name} to ${path}.`];
	for (const { key, secret } of moved) lines.push(`  ${key}: moved to the vault as \${secret:${secret}}`);
	let outcome: RefreshOutcome | undefined;
	if (!args.booleans.has("no-connect")) {
		outcome = await refreshServer(ctx, name);
		lines.push(`  ${describeRefresh(outcome)}`);
	}
	emit(ctx, lines.join("\n"), { added: name, path, entry, movedSecrets: moved, refresh: outcome });
	return 0;
}

export async function rmCommand(ctx: Context, argv: string[]): Promise<number> {
	const [name] = parseArgs(argv).positionals;
	if (!name) throw new UsageError("Usage: plug rm <name>");
	const { config, path } = await ctx.config();
	if (!config.servers[name]) throw new UsageError(`No server named "${name}"`);
	ctx.reloadConfig(await removeServer(path, name));
	ctx.catalog.removeServer(name);
	ctx.eraCache.forget(name);
	// OAuth tokens belong to this server's URL; ${secret:…} values may be shared, so they stay.
	const hadTokens = (await vault().get(`oauth:${name}`)) !== undefined;
	await vault().delete(`oauth:${name}`);
	emit(ctx, `Removed ${name}.${hadTokens ? " Its OAuth tokens were deleted." : ""}`, { removed: name, deletedOAuthTokens: hadTokens });
	return 0;
}

export async function refreshCommand(ctx: Context, argv: string[]): Promise<number> {
	const { config } = await ctx.config();
	const requested = parseArgs(argv).positionals;
	const names = requested.length ? requested : Object.keys(config.servers).filter((n) => config.servers[n]?.enabled);
	for (const name of names) if (!config.servers[name]) throw new UsageError(`No server named "${name}"`);
	const outcomes = await Promise.all(names.map((name) => refreshServer(ctx, name)));
	emit(ctx, outcomes.map(describeRefresh).join("\n") || "No servers configured. Add one: plug add <name> <url>", outcomes);
	return outcomes.every((o) => o.ok) ? 0 : 1;
}

/** `plug ls`: the configured servers, from the config and caches only (fast, no connections). */
export async function lsCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv);
	const loaded = await ctx.config();
	const { config, path, warnings } = loaded;
	const catalog = new Map(ctx.catalog.servers().map((s) => [s.server, s]));
	const rows = await Promise.all(
		Object.entries(config.servers).map(async ([name, server]) => {
			const info = catalog.get(name);
			const era = ctx.eraCache.get(name);
			// Tokens, not just a stored client registration, mean signed in.
			const signedIn = server.kind === "http" && (await readAccessToken(name)) !== undefined;
			const values = server.kind === "http" ? Object.values(server.headers) : Object.values(server.env);
			const missing: string[] = [];
			for (const secret of values.flatMap(secretNames)) if ((await vault().get(secretAccount(secret))) === undefined) missing.push(secret);
			const auth = missing.length
				? `set secret ${missing.join(", ")}`
				: server.kind === "stdio"
					? ""
					: signedIn
						? "oauth ✓"
						: server.auth === "oauth"
							? "oauth: sign in"
							: "";
			return {
				name,
				kind: server.kind,
				enabled: server.enabled,
				target: server.kind === "http" ? server.url : [server.command, ...server.args].join(" "),
				era: era ? `${era.era} ${era.protocolVersion}` : "",
				tools: info?.toolCount,
				fetchedAt: info?.fetchedAt,
				auth,
				note: server.note,
				readOnly: server.readOnly,
			};
		}),
	);
	emit(
		ctx,
		() => {
			if (rows.length === 0) return `No servers yet (${path}).\nAdd one: plug add <name> <url>   or   plug add <name> -- <command> [args…]`;
			const body = table(
				rows.map((r) => [
					r.enabled ? r.name : `${r.name} (off)`,
					r.kind,
					r.tools === undefined ? "–" : `${r.tools} tools`,
					r.fetchedAt ? ago(r.fetchedAt) : "",
					r.era,
					[r.auth, r.readOnly ? "read-only" : ""].filter(Boolean).join(", "),
				]),
				["SERVER", "KIND", "TOOLS", "UPDATED", "PROTOCOL", "AUTH"],
			);
			const notes = warnings.length ? `\n\nWarnings:\n${warnings.map((w) => `  - ${w}`).join("\n")}` : "";
			return `${body}${notes}${args.booleans.has("verbose") ? `\n\nConfig: ${path}` : ""}`;
		},
		{ path, servers: rows, warnings },
	);
	return 0;
}
