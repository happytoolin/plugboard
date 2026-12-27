import { setServerField } from "../config/file.ts";
import type { HttpServerConfig } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import { offPattern } from "../policy/policy.ts";
import { vaultOAuthStore } from "../secrets/oauth-store.ts";
import { hasReferences, secretAccount } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { flag, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { moveUrlSecrets } from "./literal-secrets.ts";
import { describeRefresh, type RefreshOutcome, refreshServer } from "./servers.ts";
import { emit } from "./output.ts";
import { c, hint, plural, sym } from "./style.ts";

/**
 * Turning things on and off without editing the config: whole servers (`plug enable`, `plug
 * disable`), single tools (`plug tools off|on`), and a server's URL, note, and read-only switch (`plug
 * edit`). The daemon picks up each change from the config file.
 */

export async function enableCommand(ctx: Context, argv: string[]): Promise<number> {
	return setEnabled(ctx, argv, true);
}

export async function disableCommand(ctx: Context, argv: string[]): Promise<number> {
	return setEnabled(ctx, argv, false);
}

async function setEnabled(ctx: Context, argv: string[], enabled: boolean): Promise<number> {
	const names = parseArgs(argv).positionals;
	if (names.length === 0) throw new UsageError(`Usage: plug ${enabled ? "enable" : "disable"} <server>…`);
	const { config, path } = await ctx.config();
	for (const name of names) if (!config.servers[name]) throw new UsageError(`No server named "${name}"`);
	for (const name of names) {
		// `enabled` is true unless written; write only `false`, and remove it (and an old `disabled`) to turn back on.
		ctx.reloadConfig(await setServerField(path, name, "disabled", undefined));
		ctx.reloadConfig(await setServerField(path, name, "enabled", enabled ? undefined : false));
	}
	const what = names.map((n) => c.bold(n)).join(", ");
	emit(ctx, enabled ? `${sym.ok()} Turned on ${what}. Agents can use ${names.length === 1 ? "it" : "them"} again.` : `${sym.ok()} Turned off ${what}. Agents no longer see ${names.length === 1 ? "it" : "them"}; nothing is deleted.`, { servers: names, enabled });
	return 0;
}

/** `plug edit <server> [--url URL] [--client-id ID] [--client-secret -] [--note TEXT | --no-note] [--read-only | --writable] [--unwrap | --no-unwrap]` */
export async function editCommand(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["note", "url", "client-id", "client-secret"] });
	const [name] = args.positionals;
	const usage = "Usage: plug edit <server> [--url URL] [--client-id ID] [--client-secret -] [--note TEXT | --no-note] [--read-only | --writable] [--unwrap | --no-unwrap]";
	if (!name) throw new UsageError(usage);
	const { config, path } = await ctx.config();
	const server = config.servers[name];
	if (!server) throw new UsageError(`No server named "${name}"`);
	const changes: string[] = [];
	const more: string[] = [];
	let moved: UrlChange | undefined;
	const url = flag(args, "url");
	if (url !== undefined) {
		if (server.kind !== "http") throw new UsageError(`${name} is a local server; it has no URL. To change its command, remove it and add it again.`);
		moved = await changeUrl(ctx, path, name, server, url, { connect: !args.booleans.has("no-connect") });
		changes.push(moved.changed ? `URL ${moved.url}` : "that is its URL already");
		if (moved.signedOut) more.push(hint(`its sign-in was for the old address: plug auth ${name}`));
		if (moved.changed && moved.keys.length) more.push(`${sym.warn()} ${moved.keys.join(", ")} ${moved.keys.length === 1 ? "holds a key that now goes" : "hold keys that now go"} to ${new URL(moved.url).host}`);
		if (moved.refresh) more.push(describeRefresh(moved.refresh));
	}
	const clientId = flag(args, "client-id")?.trim();
	const clientSecret = flag(args, "client-secret");
	if (clientId !== undefined || clientSecret !== undefined) {
		if (server.kind !== "http") throw new UsageError(`${name} is a local server; it has no sign-in`);
		await setOwnApp(ctx, path, name, clientId, clientSecret);
		changes.push(clientSecret === undefined ? "client ID saved" : "client ID and secret saved, the secret in the vault");
		more.push(hint(`plug auth ${name}`));
	}
	const note = flag(args, "note");
	if (note !== undefined || args.booleans.has("no-note")) {
		ctx.reloadConfig(await setServerField(path, name, "note", note?.trim() ? note.trim() : undefined));
		changes.push(note?.trim() ? `note: ${note.trim()}` : "note removed");
	}
	if (args.booleans.has("read-only") || args.booleans.has("writable")) {
		const readOnly = args.booleans.has("read-only");
		ctx.reloadConfig(await setServerField(path, name, "readOnly", readOnly ? true : undefined));
		changes.push(readOnly ? "read-only" : "writable");
	}
	if (args.booleans.has("unwrap") || args.booleans.has("no-unwrap")) {
		// A gateway's own tools, or the tools behind it: either way the tool list changes, so load it again.
		const unwrap = args.booleans.has("unwrap");
		ctx.reloadConfig(await setServerField(path, name, "unwrap", unwrap ? true : undefined));
		const outcome = await refreshServer(ctx, name);
		changes.push(unwrap ? `unwrapped${outcome.ok ? `: ${outcome.tools} tools behind it` : ` (loading its tools failed: ${outcome.error})`}` : "its own tools again");
	}
	if (changes.length === 0) throw new UsageError(usage);
	emit(ctx, [`${sym.ok()} ${c.bold(name)}: ${changes.join(", ")}`, ...more.map((line) => `  ${line}`)].join("\n"), { server: name, changes, ...(moved ?? {}) });
	return 0;
}

/**
 * The user's own app at a company that lets in only apps it knows (Slack, HubSpot): the id and secret it signs in
 * with. The secret comes on stdin, never as an argument that other processes can read, and goes to the vault.
 */
async function setOwnApp(ctx: Context, path: string, name: string, clientId: string | undefined, clientSecret: string | undefined): Promise<void> {
	if (clientId !== undefined && !/^[\x21-\x7e]{1,500}$/.test(clientId)) throw new UsageError("--client-id must be the id the company gave your app, without spaces");
	if (clientSecret !== undefined && clientSecret !== "-") throw new UsageError("Pass --client-secret - and give the secret on stdin, so it doesn't show in the process list or your shell's history");
	const secret = clientSecret === undefined ? undefined : (await Bun.stdin.text()).trim();
	if (secret === "") throw new UsageError("The client secret is empty");
	if (secret !== undefined) {
		const key = `${name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}-client-secret`;
		await vault().set(secretAccount(key), secret);
		ctx.reloadConfig(await setServerField(path, name, "clientSecret", `\${secret:${key}}`));
	}
	if (clientId !== undefined) ctx.reloadConfig(await setServerField(path, name, "clientId", clientId));
	ctx.reloadConfig(await setServerField(path, name, "auth", "oauth"));
	// An earlier sign-in, or a try at one, belongs to another app.
	await vault().delete(`oauth:${name}`);
}

interface UrlChange {
	url: string;
	changed: boolean;
	/** It was signed in, and has to sign in again. */
	signedOut: boolean;
	/** Headers holding secrets: they go to the new address from now on. */
	keys: string[];
	refresh?: RefreshOutcome;
}

/**
 * Point a remote server at another address, keeping its name, note, rules, and turned-off tools. Its
 * sign-in belongs to the old address, so it is dropped, before the new one is written: the daemon
 * connects as soon as the file changes.
 */
async function changeUrl(ctx: Context, path: string, name: string, server: HttpServerConfig, raw: string, options: { connect: boolean }): Promise<UrlChange> {
	// Checked first: a typo must not cost the sign-in, or leave a key in the vault.
	const checked = validateConfig({ servers: { [name]: { url: raw.trim() } } });
	const next = checked.config.servers[name];
	if (checked.errors.length || next?.kind !== "http") throw new UsageError(checked.errors[0]?.replace(`servers.${name}.url`, "The URL") ?? "The URL must be an http or https URL");
	const keys = Object.entries(server.headers).filter(([, value]) => hasReferences(value)).map(([header]) => header);
	if (next.url === server.url) return { url: server.url, changed: false, signedOut: false, keys };
	const { url } = await moveUrlSecrets(name, next.url);
	const signedOut = (await vaultOAuthStore(name).load())?.tokens !== undefined;
	await vault().delete(`oauth:${name}`);
	ctx.reloadConfig(await setServerField(path, name, "url", url));
	const refresh = options.connect && server.enabled ? await refreshServer(ctx, name) : undefined;
	return { url, changed: true, signedOut, keys, ...(refresh ? { refresh } : {}) };
}

/**
 * `plug tools off|on <tool id or pattern>…`: ids look like server__tool; the part after `__` may use
 * `*` (vercel__delete_*). Off tools are gone for agents; on removes the entry again.
 */
export async function toolSwitchCommand(ctx: Context, argv: string[], on: boolean): Promise<number> {
	const targets = parseArgs(argv).positionals;
	if (targets.length === 0) throw new UsageError(`Usage: plug tools ${on ? "on" : "off"} <server__tool>…   (* matches anything after __, e.g. vercel__delete_*)`);
	const { config, path } = await ctx.config();
	const byServer = new Map<string, string[]>();
	for (const target of targets) {
		// A known id is stored as the tool's upstream name; a pattern as the part after server__.
		const known = ctx.catalog.get(target);
		const split = target.indexOf("__");
		const prefix = split > 0 ? target.slice(0, split) : "";
		const server = known?.server ?? Object.keys(config.servers).find((s) => s === prefix || s.replaceAll("-", "_") === prefix);
		const pattern = known && !target.includes("*") ? known.name : split > 0 ? target.slice(split + 2) : "";
		if (!server || !pattern) throw new UsageError(`"${target}" is not a tool id like server__tool (see plug tools)`);
		byServer.set(server, [...(byServer.get(server) ?? []), pattern]);
	}
	const results: { server: string; pattern: string; matched: number; stillOffBy?: string }[] = [];
	for (const [server, patterns] of byServer) {
		const current = ctx.currentConfig().servers[server]?.disabledTools ?? [];
		// Turning on by id also removes the id form, in case the config was written by hand.
		const tails = on ? patterns.flatMap((p) => ctx.catalog.tools(server).filter((t) => t.name === p).map((t) => t.id.slice(t.id.indexOf("__") + 2))) : [];
		const next = on ? current.filter((p) => !patterns.includes(p) && !tails.includes(p)) : [...new Set([...current, ...patterns])];
		ctx.reloadConfig(await setServerField(path, server, "disabledTools", next.length ? next : undefined));
		const tools = ctx.catalog.tools(server);
		for (const pattern of patterns) {
			const matching = tools.filter((tool) => offPattern([pattern], tool) !== undefined);
			// Turning one tool on while a broader pattern still covers it: say which one.
			const stillOffBy = on ? matching.map((tool) => offPattern(next, tool)).find(Boolean) : undefined;
			results.push({ server, pattern, matched: matching.length, ...(stillOffBy ? { stillOffBy } : {}) });
		}
	}
	emit(
		ctx,
		() =>
			results
				.map((r) => {
					const id = r.pattern.includes("*") ? `${r.server.replaceAll("-", "_")}__${r.pattern}` : (ctx.catalog.tools(r.server).find((t) => t.name === r.pattern)?.id ?? `${r.server.replaceAll("-", "_")}__${r.pattern}`);
					const count = r.pattern.includes("*") ? ` ${c.dim(`(${plural(r.matched, "tool")})`)}` : r.matched === 0 ? ` ${c.yellow("(no such tool in the catalog yet)")}` : "";
					if (r.stillOffBy) return `${sym.warn()} ${c.bold(id)} is still off: the pattern ${c.bold(r.stillOffBy)} covers it. ${hint(`plug tools on ${r.server.replaceAll("-", "_")}__${r.stillOffBy}`)}`;
					return `${sym.ok()} ${on ? "Turned on" : "Turned off"} ${c.bold(id)}${count}${on ? "" : c.dim(". Agents no longer see it.")}`;
				})
				.join("\n"),
		results,
	);
	return 0;
}
