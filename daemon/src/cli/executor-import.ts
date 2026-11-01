import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Executor (a code-mode MCP hub, usually at http://localhost:4789/mcp) keeps its MCP sources in
 * ~/.executor/data.db. `plug import` reads them, read-only, so Plugboard can take the hub's place:
 * one Plugboard server per source and account. Secret values stay in executor; an API-key source
 * becomes a `${secret:…}` reference the user fills in with `plug secret set`.
 */

export function executorDbPath(): string {
	return process.env.PLUG_EXECUTOR_DB || join(homedir(), ".executor", "data.db");
}

export interface ExecutorSource {
	/** The Plugboard name: the integration slug, plus the account when it has several. */
	name: string;
	integration: string;
	/** The connection this server signs in as, when executor has one. */
	account?: { name: string; label?: string };
	/** True when the integration has several accounts, which share one URL. */
	shared: boolean;
	entry: Record<string, unknown>;
	auth: "oauth" | "apikey" | "none";
	/** Plugboard secrets the user must set (`plug secret set <name>`). */
	secrets: string[];
	warnings: string[];
}

export interface ExecutorSources {
	sources: ExecutorSource[];
	skipped: { name: string; reason: string }[];
}

interface Placement {
	carrier?: unknown;
	name?: unknown;
	prefix?: unknown;
	variable?: unknown;
}

interface Template {
	slug?: unknown;
	kind?: unknown;
	placements?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

/** `laminarProd` → `laminar-prod`, `Read Only` → `read-only`. */
const kebab = (raw: string) =>
	raw
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

/** Same rule as literal-secrets.ts, so names read alike. */
const secretName = (server: string, variable: string) => `${server}-${variable}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

/** A name Plugboard accepts: letters, digits, "-" and "_", starting with a letter. */
function cleanName(raw: string): string {
	let name = raw.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+/, "");
	if (!/^[A-Za-z]/.test(name)) name = `mcp-${name}`;
	return name.slice(0, 40).replace(/-+$/, "") || "server";
}

/** The account part of a name: the connection name without the integration's own name in front. */
function accountSuffix(base: string, connection: string): string {
	const suffix = kebab(connection);
	const prefix = kebab(base);
	if (suffix === prefix) return "";
	return suffix.startsWith(`${prefix}-`) ? suffix.slice(prefix.length + 1) : suffix;
}

/**
 * Executor's MCP sources, or undefined when there is no database. Throws when the file is there but
 * cannot be read; the caller warns and carries on.
 */
export async function readExecutorSources(file = executorDbPath()): Promise<ExecutorSources | undefined> {
	if (!(await Bun.file(file).exists())) return undefined;
	const db = new Database(file, { readonly: true });
	try {
		const integrations = db.query("SELECT slug, plugin_id, name, config FROM integration ORDER BY created_at, slug").all() as { slug: string; plugin_id: string; name: string | null; config: string | Uint8Array | null }[];
		const hasConnections = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connection'").get());
		const connections = hasConnections
			? (db.query("SELECT integration, name, template, identity_label FROM connection ORDER BY created_at, name").all() as { integration: string; name: string; template: string | null; identity_label: string | null }[])
			: [];
		const result: ExecutorSources = { sources: [], skipped: [] };
		for (const row of integrations) {
			const base = cleanName(row.slug);
			if (row.plugin_id !== "mcp") {
				result.skipped.push({ name: base, reason: `executor's ${row.plugin_id} sources are not MCP servers` });
				continue;
			}
			let config: unknown;
			try {
				// Executor stores the JSON as a blob; older rows may hold text.
				config = JSON.parse(row.config instanceof Uint8Array ? new TextDecoder().decode(row.config) : (row.config ?? ""));
			} catch {
				config = undefined;
			}
			if (!isRecord(config)) {
				result.skipped.push({ name: base, reason: "its settings in executor could not be read" });
				continue;
			}
			const accounts = connections.filter((connection) => connection.integration === row.slug);
			const templates = (Array.isArray(config.authenticationTemplate) ? config.authenticationTemplate : []).filter(isRecord) as Template[];
			const variants: { name: string; account?: ExecutorSource["account"]; template?: Template }[] = [];
			if (accounts.length === 0) {
				// No account yet: sign in the way executor would offer first, preferring OAuth.
				variants.push({ name: base, template: templates.find((t) => t.kind === "oauth2") ?? templates[0] });
			} else {
				const taken = new Set<string>();
				for (const account of accounts) {
					const suffix = accounts.length === 1 ? "" : accountSuffix(base, account.name);
					let name = suffix && suffix !== "default" ? cleanName(`${base}-${suffix}`) : base;
					for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
					taken.add(name);
					const template = templates.find((t) => t.slug === account.template) ?? templates[0];
					variants.push({ name, account: { name: account.name, ...(account.identity_label ? { label: account.identity_label } : {}) }, template });
				}
			}
			for (const variant of variants) {
				const built = build(variant.name, config, variant.template);
				if ("reason" in built) {
					result.skipped.push({ name: variant.name, reason: built.reason });
					continue;
				}
				result.sources.push({ ...built, name: variant.name, integration: row.slug, shared: variants.length > 1, ...(variant.account ? { account: variant.account } : {}) });
			}
		}
		return result;
	} finally {
		db.close();
	}
}

type Built = Pick<ExecutorSource, "entry" | "auth" | "secrets" | "warnings">;

function build(name: string, config: Record<string, unknown>, template: Template | undefined): Built | { reason: string } {
	const warnings: string[] = [];
	let entry: Record<string, unknown>;
	if (config.transport === "stdio") {
		const command = str(config.command);
		if (!command) return { reason: "it has no command" };
		const args = Array.isArray(config.args) ? config.args.filter((a) => typeof a === "string" || typeof a === "number").map(String) : [];
		const env = isRecord(config.env) ? Object.fromEntries(Object.entries(config.env).filter(([, v]) => typeof v === "string")) : {};
		const cwd = str(config.cwd);
		entry = { command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}), ...(cwd ? { cwd } : {}) };
	} else {
		const endpoint = str(config.endpoint) ?? str(config.url);
		if (!endpoint) return { reason: "it has no URL" };
		let url: URL;
		try {
			url = new URL(endpoint);
			if (!/^https?:$/.test(url.protocol)) throw new Error("not http");
		} catch {
			return { reason: "its URL is not an http(s) URL" };
		}
		if (isRecord(config.queryParams)) for (const [key, value] of Object.entries(config.queryParams)) if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") url.searchParams.set(key, String(value));
		if (config.remoteTransport === "sse") warnings.push(`${name}: executor uses the legacy SSE transport for it; Plugboard tries Streamable HTTP`);
		entry = { url: url.toString() };
	}

	const kind = template?.kind;
	if (kind === undefined || kind === "none") return { entry, auth: "none", secrets: [], warnings };
	if (kind === "oauth2") {
		if (!("url" in entry)) return { reason: "it signs in with OAuth but runs as a local command" };
		return { entry: { ...entry, auth: "oauth" }, auth: "oauth", secrets: [], warnings };
	}
	if (kind === "apikey") {
		const placements = (Array.isArray(template?.placements) ? template.placements : []).filter(isRecord) as Placement[];
		if (placements.length === 0) return { reason: "its API key has no place to go" };
		const secrets: string[] = [];
		const headers: Record<string, string> = {};
		const env: Record<string, string> = { ...((entry.env as Record<string, string> | undefined) ?? {}) };
		let url = typeof entry.url === "string" ? entry.url : undefined;
		for (const placement of placements) {
			const field = str(placement.name);
			if (!field) return { reason: "its API key has no header or parameter name" };
			const secret = secretName(name, str(placement.variable) ?? "api_key");
			if (!secrets.includes(secret)) secrets.push(secret);
			const value = `${typeof placement.prefix === "string" ? placement.prefix : ""}\${secret:${secret}}`;
			if (placement.carrier === "header" && url) headers[field] = value;
			else if (placement.carrier === "query" && url) {
				// By hand: URLSearchParams would percent-encode the reference's braces.
				url = `${url}${url.includes("?") ? "&" : "?"}${encodeURIComponent(field)}=${value}`;
			} else if (placement.carrier === "env" && !url) env[field] = value;
			else return { reason: `its API key goes in a ${String(placement.carrier)}, which Plugboard can't fill in` };
		}
		const out: Record<string, unknown> = { ...entry };
		if (url) out.url = url;
		if (Object.keys(headers).length) out.headers = headers;
		if (Object.keys(env).length) out.env = env;
		return { entry: out, auth: "apikey", secrets, warnings };
	}
	return { reason: `it signs in with ${String(kind)}, which Plugboard can't copy` };
}
