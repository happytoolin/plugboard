import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import type { PlugConfig } from "../config/types.ts";
import { hasReferences, secretAccount } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { flag, pairs, parseArgs, UsageError } from "./args.ts";
import type { Context } from "./context.ts";
import { ago, emit, table } from "./output.ts";
import { addCommand } from "./servers.ts";
import { c, hint, plural, spinner, sym, truncate } from "./style.ts";

export const DISCOVER_USAGE = `Usage:
  plug discover [query] [--limit 20] [--refresh]      browse the MCP Registry (no query: popular servers)
  plug discover add <registry name> [--as NAME] [--env K=V]… [--header K=V]… [--note TEXT] [--read-only] [--no-connect]`;

/** What a server needs from the person before it can run: a header (remote) or an environment variable (local). */
export interface Input {
	name: string;
	kind: "header" | "env";
	description?: string;
	required: boolean;
	secret: boolean;
	default?: string;
}

export type Install =
	| { kind: "remote"; url: string; transport: "streamable-http" | "sse"; inputs: Input[] }
	| { kind: "package"; registryType: "npm" | "pypi" | "oci"; command: string[]; inputs: Input[] };

export interface DiscoverEntry {
	registryName: string;
	suggestedName: string;
	title: string;
	description: string;
	websiteUrl?: string;
	version: string;
	official: boolean;
	publisher: string;
	icon?: string;
	install: Install;
	added?: string[];
}

/** An entry as cached: the JSON entry plus what is needed to rank it and to spot it in the config. */
interface Listed {
	entry: Omit<DiscoverEntry, "added">;
	/** Lowercase publisher name (the domain's first label, or the GitHub user), for matching a brand. */
	label: string;
	/** The remote URL or package identifier, in the form `matchKey` gives configured servers. */
	match: string;
	published: number;
}

const DEFAULT_REGISTRY = "https://registry.modelcontextprotocol.io";
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const POPULAR_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 60 * 60 * 1000;
/** Searches kept on disk, newest first. */
const SEARCHES_KEPT = 50;
const POPULAR_CONCURRENCY = 6;
const PAGE_SIZE = 100;
/** A search reads this many pages at most; the registry lists names alphabetically, so `io.github.*` come last. */
const SEARCH_PAGES = 3;

/**
 * Well-known services, checked against the live registry. `search` is what we ask for (the registry
 * matches it inside names); `brands` are the publisher names that count as the vendor itself. Left
 * out because the registry has nothing from the vendor itself: hubspot, asana, intercom, slack, square.
 */
const POPULAR: { search: string; brands?: string[] }[] = [
	{ search: "linear" },
	{ search: "github-mcp-server", brands: ["github"] },
	{ search: "notion" },
	{ search: "sentry", brands: ["sentry", "getsentry"] },
	{ search: "stripe" },
	{ search: "vercel" },
	{ search: "supabase" },
	{ search: "cloudflare" },
	{ search: "atlassian" },
	{ search: "figma" },
	{ search: "neon" },
	{ search: "paypal" },
	{ search: "zapier" },
	{ search: "huggingface" },
	{ search: "context7", brands: ["context7", "upstash"] },
	{ search: "ai.exa/", brands: ["exa"] },
	{ search: "gitlab" },
	{ search: "postman" },
	{ search: "webflow" },
	{ search: "canva" },
	{ search: "monday" },
	{ search: "airtable" },
	{ search: "prisma" },
	{ search: "sanity" },
];

/**
 * A reverse-domain namespace proves who owns the domain, not that the domain belongs to the service.
 * So an entry is only "official" when its domain is also its own website's or remote's, and the domain
 * is not one of these. Two kinds:
 *  - shared hosts, where anyone gets a subdomain (`app.vercel.my-thing` is my-thing.vercel.app);
 *  - proxies that re-publish other companies' servers (`ai.smithery/smithery-notion` is Smithery's
 *    gateway to Notion). Zapier is one too, except when the search is for Zapier itself.
 */
const SHARED_HOSTS = new Set([
	"vercel.app", "netlify.app", "pages.dev", "workers.dev", "trycloudflare.com", "github.io", "gitlab.io",
	"herokuapp.com", "onrender.com", "fly.dev", "railway.app", "replit.app", "repl.co", "glitch.me", "web.app",
	"firebaseapp.com", "azurewebsites.net", "ngrok.io", "ngrok-free.app", "ngrok.app", "loca.lt", "lovable.app",
	"streamlit.app", "deno.dev", "val.run", "run.app", "amazonaws.com", "cloudfront.net", "cloudfunctions.net", "supabase.co",
]);
const PROXIES = new Set([
	"smithery.ai", "glama.ai", "mcp.so", "pipedream.com", "composio.dev", "klavis.ai",
	// Seen in the registry republishing other services.
	"waystation.ai", "insightfulpipe.com", "mcparmory.com", "usefulapi.io",
]);
const PROXIES_UNLESS_SEARCHED = new Set(["zapier.com"]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);

// --- The registry -------------------------------------------------------------------------------

/** Plain http is for a local test registry only. */
function registryBase(): string {
	const raw = (process.env.PLUG_REGISTRY_URL ?? DEFAULT_REGISTRY).replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new UsageError(`PLUG_REGISTRY_URL is not a URL: ${raw}`);
	}
	const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new UsageError("PLUG_REGISTRY_URL must be https (http only for localhost)");
	return raw;
}

/** The body as text, stopping as soon as it passes the size cap. */
async function readCapped(response: Response): Promise<string> {
	if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("the response is too large");
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_BYTES) {
			await reader.cancel();
			throw new Error("the response is too large");
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The parsed JSON, or undefined for a 404. Any other failure throws with a reason a person can act on. */
async function registryGet(path: string): Promise<unknown | undefined> {
	const base = registryBase();
	try {
		const response = await fetch(`${base}${path}`, { headers: { "user-agent": "Plugboard", accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (response.status === 404) return undefined;
		if (!response.ok) throw new Error(`it answered ${response.status}`);
		return JSON.parse(await readCapped(response));
	} catch (error) {
		const reason = error instanceof Error && error.name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000} s` : error instanceof Error ? error.message : String(error);
		throw new Error(`Could not read the MCP Registry at ${base}: ${reason}`);
	}
}

async function searchRegistry(search: string, pages: number): Promise<unknown[]> {
	const found: unknown[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < pages; page++) {
		const params = new URLSearchParams({ search, limit: String(PAGE_SIZE), version: "latest" });
		if (cursor) params.set("cursor", cursor);
		let body: unknown;
		try {
			body = await registryGet(`/v0.1/servers?${params}`);
		} catch (error) {
			// The first page decides success; a later page that fails only shortens the list.
			if (page === 0) throw error;
			break;
		}
		if (!isObject(body) || !Array.isArray(body.servers)) break;
		found.push(...body.servers);
		cursor = isObject(body.metadata) ? text(body.metadata.nextCursor) : undefined;
		if (!cursor) break;
	}
	return found;
}

// --- Who published it ---------------------------------------------------------------------------

/** Registrable domain without a public-suffix list: the last two labels, or three under `co.uk` and friends. */
function registrable(host: string): string {
	const labels = host.toLowerCase().replace(/\.$/, "").split(".");
	const last = labels.at(-1) ?? "";
	const second = labels.at(-2) ?? "";
	const take = labels.length > 2 && last.length === 2 && ["co", "com", "org", "net", "ac", "gov", "edu", "or"].includes(second) ? 3 : 2;
	return labels.slice(-take).join(".");
}

function hostOf(url: string | undefined): string | undefined {
	try {
		return url ? new URL(url).hostname : undefined;
	} catch {
		return undefined;
	}
}

interface Publisher {
	/** Shown to people: the owner's domain, a GitHub user, or the full address on a shared host. */
	name: string;
	label: string;
	/** The reversed namespace, when it is a domain. */
	domain?: string;
}

function publisherOf(registryName: string): Publisher {
	const namespace = registryName.split("/")[0] ?? registryName;
	const github = /^io\.github\.(.+)$/i.exec(namespace);
	if (github) return { name: github[1] as string, label: (github[1] as string).toLowerCase() };
	const domain = namespace.split(".").reverse().join(".").toLowerCase();
	const base = registrable(domain);
	// On a shared host the subdomain is the publisher; "vercel" would be wrong.
	if (SHARED_HOSTS.has(base)) return { name: domain, label: "", domain };
	return { name: base, label: base.split(".")[0] ?? base, domain };
}

function isOfficial(publisher: Publisher, server: Json, search: string): boolean {
	if (!publisher.domain) return false;
	const base = registrable(publisher.domain);
	if (SHARED_HOSTS.has(base) || PROXIES.has(base)) return false;
	if (PROXIES_UNLESS_SEARCHED.has(base) && !search.toLowerCase().includes(publisher.label)) return false;
	const urls = [text(server.websiteUrl), ...objects(server.remotes).map((remote) => text(remote.url))];
	return urls.some((url) => {
		const host = hostOf(url);
		return host !== undefined && registrable(host) === base;
	});
}

// --- Turning a registry entry into something Plugboard can add -----------------------------------

const GENERIC_NAMES = new Set(["", "mcp", "server", "remote", "app", "api", "main", "public", "default"]);

/** A short, valid Plugboard server name: `linear` for app.linear/linear, `github` for github-mcp-server. */
function suggestName(registryName: string, publisher: Publisher, official: boolean): string {
	const local = (registryName.split("/")[1] ?? "").toLowerCase();
	const stripped = local
		.replace(/\.(com|io|ai|app|dev|org|net|co)$/, "")
		.replace(/^mcp[-_.]/, "")
		.replace(/[-_.]mcp([-_.]server)?$/, "")
		.replace(/[-_.]server$/, "");
	const brand = publisher.label;
	let base = GENERIC_NAMES.has(stripped) ? brand || local : stripped;
	// An official "hf-mcp-server" from huggingface.co is still "huggingface".
	if (official && brand && !base.includes(brand) && !brand.includes(base)) base = brand;
	base = base.replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 40);
	if (!base) return "server";
	return /^[a-z]/.test(base) ? base : `mcp-${base}`;
}

/** Names that would give the same tool ids differ only in "-" versus "_" and case. */
const nameKey = (name: string) => name.toLowerCase().replaceAll("-", "_");

function uniqueName(base: string, taken: string[]): string {
	const used = new Set([...taken, "plugboard", "recipes"].map(nameKey));
	if (!used.has(nameKey(base))) return base;
	for (let n = 2; ; n++) if (!used.has(nameKey(`${base}-${n}`))) return `${base}-${n}`;
}

function pickIcon(server: Json): string | undefined {
	let best: { src: string; score: number } | undefined;
	for (const icon of objects(server.icons)) {
		const src = text(icon.src);
		if (!src || !/^(https:\/\/|data:)/i.test(src) || src.length > 50_000) continue;
		const sizes = (Array.isArray(icon.sizes) ? icon.sizes : [icon.sizes]).map(String);
		const area = Math.max(0, ...sizes.map((size) => (size === "any" ? 4096 : Number(/^(\d+)x(\d+)$/.exec(size)?.[1] ?? 0) ** 2)));
		// A vector scales; a dark-theme icon would vanish on a dark background it was not drawn for.
		const score = (icon.mimeType === "image/svg+xml" ? 1e9 : area) / (icon.theme === "dark" ? 2 : 1);
		if (!best || score > best.score) best = { src, score };
	}
	return best?.src;
}

/** Header and environment inputs. A value like "Bearer {api_key}" is a template the person fills in whole. */
function inputsOf(raw: unknown, kind: Input["kind"]): Input[] {
	const inputs = new Map<string, Input>();
	for (const item of objects(raw)) {
		const name = text(item.name);
		if (!name || inputs.has(name)) continue;
		const value = text(item.value);
		const template = value?.includes("{") ? value : undefined;
		const fixed = template ? undefined : (value ?? text(item.default));
		const description = [text(item.description), template ? `Format: ${template}` : undefined].filter(Boolean).join(". ");
		inputs.set(name, {
			name,
			kind,
			...(description ? { description } : {}),
			required: item.isRequired === true,
			secret: item.isSecret === true,
			...(fixed !== undefined ? { default: fixed } : {}),
		});
	}
	return [...inputs.values()];
}

/** The remote's URL, with `{variables}` filled from their defaults; undefined when one has no default. */
function remoteUrl(remote: Json): string | undefined {
	const variables = isObject(remote.variables) ? remote.variables : {};
	const url = text(remote.url)?.replace(/\{([^}]+)\}/g, (whole, key: string) => {
		const variable = variables[key];
		return (isObject(variable) ? text(variable.default) : undefined) ?? whole;
	});
	if (!url || url.includes("{")) return undefined;
	const host = hostOf(url);
	if (!host) return undefined;
	const local = ["127.0.0.1", "localhost", "[::1]"].includes(host);
	return url.startsWith("https://") || (url.startsWith("http://") && local) ? url : undefined;
}

/** Arguments the entry fixes for us; optional flags are left out. */
function fixedArguments(raw: unknown): string[] {
	return objects(raw).flatMap((arg) => {
		const value = text(arg.value);
		if (value === undefined || value.includes("{")) return [];
		const name = text(arg.name);
		return arg.type === "named" && name ? [name, value] : arg.type === "positional" ? [value] : [];
	});
}

/** The image reference, with the version as a tag unless the identifier already carries one. */
function imageOf(identifier: string, version: string | undefined): string {
	const last = identifier.split("/").at(-1) ?? identifier;
	return /[:@]/.test(last) || !version ? identifier : `${identifier}:${version}`;
}

function pickInstall(server: Json): { install: Install; match: string } | undefined {
	const remotes = objects(server.remotes);
	for (const transport of ["streamable-http", "sse"] as const) {
		for (const remote of remotes) {
			const url = remote.type === transport ? remoteUrl(remote) : undefined;
			if (url) return { install: { kind: "remote", url, transport, inputs: inputsOf(remote.headers, "header") }, match: matchKey(url) };
		}
	}
	const packages = objects(server.packages);
	for (const registryType of ["npm", "pypi", "oci"] as const) {
		for (const pkg of packages) {
			const identifier = text(pkg.identifier);
			const transport = isObject(pkg.transport) ? text(pkg.transport.type) : "stdio";
			if (pkg.registryType !== registryType || !identifier || transport !== "stdio") continue;
			const version = text(pkg.version) ?? text(server.version);
			const inputs = inputsOf(pkg.environmentVariables, "env");
			const after = fixedArguments(pkg.packageArguments);
			const command =
				registryType === "npm"
					? ["npx", "-y", version ? `${identifier}@${version}` : identifier, ...after]
					: registryType === "pypi"
						? ["uvx", version ? `${identifier}==${version}` : identifier, ...after]
						: // Docker only passes on the variables it is told about.
							["docker", "run", "-i", "--rm", ...inputs.flatMap((input) => ["-e", input.name]), imageOf(identifier, version), ...after];
			return { install: { kind: "package", registryType, command, inputs }, match: matchKey(identifier) };
		}
	}
	return undefined;
}

/** What identifies a server across versions: a URL without its query, or a package without its version. */
function matchKey(value: string): string {
	if (/^https?:\/\//i.test(value)) {
		try {
			const url = new URL(value);
			return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
		} catch {
			return value;
		}
	}
	return (/^(@?[^@=:\s]+)/.exec(value)?.[1] ?? value).toLowerCase();
}

/** One registry item as a Listed entry, or undefined when it is retired or nothing in it can be run. */
function listEntry(raw: unknown, search: string): Listed | undefined {
	if (!isObject(raw) || !isObject(raw.server)) return undefined;
	const server = raw.server;
	const meta = isObject(raw._meta) && isObject(raw._meta[OFFICIAL_META]) ? (raw._meta[OFFICIAL_META] as Json) : {};
	if (text(meta.status) && meta.status !== "active") return undefined;
	const registryName = text(server.name);
	const version = text(server.version);
	const picked = pickInstall(server);
	if (!registryName || !version || !picked) return undefined;
	const publisher = publisherOf(registryName);
	const official = isOfficial(publisher, server, search);
	const suggestedName = suggestName(registryName, publisher, official);
	const websiteUrl = text(server.websiteUrl);
	const icon = pickIcon(server);
	const title = text(server.title) ?? suggestedName.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
	return {
		entry: {
			registryName,
			suggestedName,
			title,
			description: text(server.description) ?? "",
			...(websiteUrl ? { websiteUrl } : {}),
			version,
			official,
			publisher: publisher.name,
			...(icon ? { icon } : {}),
			install: picked.install,
		},
		label: publisher.label,
		match: picked.match,
		published: Date.parse(text(meta.updatedAt) ?? text(meta.publishedAt) ?? "") || 0,
	};
}

// --- Ranking -------------------------------------------------------------------------------------

/** The vendor's own entry beats a lookalike; an official one beats an unverified one; a remote beats a package. */
function score(listed: Listed, brands: string[]): number {
	return (brands.includes(listed.label) ? 4 : 0) + (listed.entry.official ? 2 : 0) + (listed.entry.install.kind === "remote" ? 1 : 0);
}

function rank(items: Listed[], brands: string[]): Listed[] {
	return [...items].sort((a, b) => score(b, brands) - score(a, brands) || b.published - a.published);
}

// --- Popular -------------------------------------------------------------------------------------

interface PopularCache {
	key: string;
	cachedAt: number;
	entries: Listed[];
}

const popularPath = () => join(stateDir(), "registry", "popular.json");

/** A different registry or a different list is a different cache. */
const popularKey = () => `v1|${registryBase()}|${POPULAR.map((term) => term.search).join(",")}`;

async function readPopularCache(): Promise<PopularCache | undefined> {
	try {
		const cache = (await Bun.file(popularPath()).json()) as PopularCache;
		return cache.key === popularKey() && typeof cache.cachedAt === "number" && Array.isArray(cache.entries) ? cache : undefined;
	} catch {
		return undefined;
	}
}

/** Write a cache file whole, by rename, so a reader never sees half of one. */
async function writeCache(path: string, value: unknown): Promise<void> {
	await mkdir(join(stateDir(), "registry"), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	await Bun.write(tmp, JSON.stringify(value));
	await rename(tmp, path);
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await work(items[index] as T);
			}
		}),
	);
	return results;
}

async function loadPopular(refresh: boolean): Promise<PopularCache> {
	const cached = refresh ? undefined : await readPopularCache();
	if (cached && Date.now() - cached.cachedAt < POPULAR_TTL_MS) return cached;
	const results = await mapLimit(POPULAR, POPULAR_CONCURRENCY, async (term) => {
		try {
			// One page: the term is specific enough that the vendor is in it.
			const brands = term.brands ?? [term.search];
			const found = (await searchRegistry(term.search, 1)).map((raw) => listEntry(raw, term.search)).filter((listed): listed is Listed => listed !== undefined);
			// Without a vendor or a verified publisher the best match is a stranger's: better to show nothing.
			const best = rank(found, brands).find((listed) => score(listed, brands) >= 2);
			return { best, error: undefined };
		} catch (error) {
			return { best: undefined, error: error instanceof Error ? error.message : String(error) };
		}
	});
	const failures = results.filter((result) => result.error);
	if (failures.length === results.length) {
		// Offline: an old list is better than none (its age is shown). Not when asked to refresh.
		if (cached) return cached;
		throw new Error(failures[0]?.error ?? "Could not read the MCP Registry");
	}
	const cache: PopularCache = { key: popularKey(), cachedAt: Date.now(), entries: results.flatMap((result) => (result.best ? [result.best] : [])) };
	// A list missing the terms that failed would stay missing them for a day.
	if (failures.length === 0) await writeCache(popularPath(), cache).catch(() => undefined);
	return cache;
}

// --- Searches ------------------------------------------------------------------------------------

interface SearchCache {
	key: string;
	searches: Record<string, { cachedAt: number; found: Listed[] }>;
}

const searchesPath = () => join(stateDir(), "registry", "searches.json");
const searchesKey = () => `v1|${registryBase()}`;

async function readSearches(): Promise<SearchCache> {
	try {
		const cache = (await Bun.file(searchesPath()).json()) as SearchCache;
		if (cache.key === searchesKey() && cache.searches && typeof cache.searches === "object") return cache;
	} catch {
		// No cache yet, or an unreadable one: start a new one.
	}
	return { key: searchesKey(), searches: {} };
}

/** A search's matches, read from the registry at most once an hour, and the last answer while it can't be reached. */
async function loadSearch(query: string, refresh: boolean): Promise<{ cachedAt: number; found: Listed[] }> {
	const id = query.toLowerCase().replace(/\s+/g, " ");
	const cache = await readSearches();
	const cached = refresh ? undefined : cache.searches[id];
	if (cached && Date.now() - cached.cachedAt < SEARCH_TTL_MS) return cached;
	let found: Listed[];
	try {
		found = (await searchRegistry(query, SEARCH_PAGES)).map((raw) => listEntry(raw, query)).filter((listed): listed is Listed => listed !== undefined);
	} catch (error) {
		if (cached) return cached;
		throw error;
	}
	const fresh = { cachedAt: Date.now(), found };
	const kept = Object.entries({ ...cache.searches, [id]: fresh })
		.sort(([, a], [, b]) => b.cachedAt - a.cachedAt)
		.slice(0, SEARCHES_KEPT);
	// A cache that can't be written only makes the next search slower.
	await writeCache(searchesPath(), { key: cache.key, searches: Object.fromEntries(kept) }).catch(() => undefined);
	return fresh;
}

// --- plug discover -------------------------------------------------------------------------------

function addedNames(listed: Listed, servers: PlugConfig["servers"]): string[] {
	return Object.entries(servers)
		.filter(([, server]) => (server.kind === "http" ? matchKey(server.url) === listed.match : [server.command, ...server.args].some((token) => matchKey(token) === listed.match)))
		.map(([name]) => name);
}

function present(items: Listed[], servers: PlugConfig["servers"]): DiscoverEntry[] {
	return items.map((listed) => {
		const added = addedNames(listed, servers);
		return { ...listed.entry, ...(added.length ? { added } : {}) };
	});
}

export async function discoverCommand(ctx: Context, argv: string[]): Promise<number> {
	if (argv[0] === "add") return discoverAdd(ctx, argv.slice(1));
	const args = parseArgs(argv, { values: ["limit"] });
	// After "--" too, so a search can start with "-".
	const query = [...args.positionals, ...args.rest].join(" ").trim();
	const limit = Number(flag(args, "limit") ?? 20);
	if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError("--limit must be a whole number from 1 to 100");

	const stop = ctx.json ? () => undefined : spinner("Asking the MCP Registry…");
	let items: Listed[];
	let cachedAt: number | undefined;
	try {
		if (query) {
			const brands = [query.toLowerCase().replace(/\s+/g, ""), ...query.toLowerCase().split(/\s+/)];
			const search = await loadSearch(query, args.booleans.has("refresh"));
			items = rank(search.found, brands);
			cachedAt = search.cachedAt;
		} else {
			const popular = await loadPopular(args.booleans.has("refresh"));
			items = popular.entries;
			cachedAt = popular.cachedAt;
		}
	} finally {
		stop();
	}
	const total = items.length;
	items = items.slice(0, limit);
	// The config only adds the "already added" marks; an unreadable one must not stop browsing.
	const servers = (await ctx.config().catch(() => undefined))?.config.servers ?? {};
	const entries = present(items, servers);

	emit(
		ctx,
		() => {
			if (entries.length === 0) return `No servers found for “${query}” in the MCP Registry.`;
			const head = query
				? `${c.bold("MCP Registry")}  ${c.dim(`${total > entries.length ? `${entries.length} of ${total}` : plural(total, "result")} for “${query}”`)}`
				: `${c.bold("Popular MCP servers")}  ${c.dim(cachedAt ? `from the MCP Registry · ${ago(cachedAt)}` : "")}`;
			const body = table(
				entries.map((entry) => [
					c.bold(entry.suggestedName),
					truncate(entry.title, 32),
					c.dim(entry.install.kind === "remote" ? "remote" : "local"),
					entry.official ? `${sym.ok()} ${truncate(entry.publisher, 28)}` : c.dim(truncate(entry.publisher, 30)),
					entry.added ? c.green(entry.added.join(", ")) : "",
					c.dim(entry.registryName),
				]),
				["NAME", "TITLE", "KIND", "PUBLISHER", "ADDED", "REGISTRY NAME"],
			);
			return `${head}\n\n${body}\n\n${hint("plug discover add <registry name>")}${query ? "" : c.dim("   (plug discover <query> searches; --refresh reloads this list)")}`;
		},
		{ entries, source: query ? "search" : "popular", ...(cachedAt ? { cachedAt } : {}) },
	);
	return 0;
}

// --- plug discover add ---------------------------------------------------------------------------

async function discoverAdd(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["as", "env", "header", "note"] });
	const [registryName, ...extra] = args.positionals;
	if (!registryName || extra.length > 0) throw new UsageError(DISCOVER_USAGE);

	const body = await registryGet(`/v0.1/servers/${encodeURIComponent(registryName)}/versions/latest`);
	if (body === undefined) throw new UsageError(`No server named "${registryName}" in the MCP Registry. Find it with: plug discover <query>`);
	const listed = listEntry(body, registryName);
	if (!listed) throw new UsageError(`"${registryName}" is retired, or has nothing Plugboard can run (it needs a streamable-http or sse remote, or an npm, pypi, or oci package).`);

	const { install } = listed.entry;
	const given = pairs(args, install.kind === "remote" ? "header" : "env");
	const wrongKind = pairs(args, install.kind === "remote" ? "env" : "header");
	if (Object.keys(wrongKind).length > 0) throw new UsageError(install.kind === "remote" ? "This is a remote server: pass credentials with --header, not --env." : "This is a local server: pass credentials with --env, not --header.");

	// Header names are case-insensitive; environment variable names are not.
	const same = (a: string, b: string) => (install.kind === "remote" ? a.toLowerCase() === b.toLowerCase() : a === b);
	const has = (input: Input) => Object.keys(given).some((key) => same(key, input.name));
	const missing = install.inputs.filter((input) => input.required && input.default === undefined && !has(input));
	if (missing.length > 0) {
		if (ctx.json) {
			console.log(JSON.stringify({ missing }, null, 2));
			return 2;
		}
		const flagName = install.kind === "remote" ? "--header" : "--env";
		const lines = missing.map((input) => `  ${c.bold(input.name)}${input.secret ? c.dim(" (secret)") : ""}${input.description ? c.dim(`  ${input.description}`) : ""}`);
		throw new UsageError(`${registryName} needs ${plural(missing.length, "value")} first:\n${lines.join("\n")}\nAdd ${missing.map((input) => `${flagName} '${input.name}=…'`).join(" ")} to the command.`);
	}
	// Required inputs the registry already fills in are passed on, so the config says what runs.
	const values = { ...given };
	for (const input of install.inputs) if (input.required && input.default !== undefined && !has(input)) values[input.name] = input.default;

	const taken = Object.keys((await ctx.config()).config.servers);
	const name = flag(args, "as") ?? uniqueName(listed.entry.suggestedName, taken);
	// Before the vault is touched: its secret names come from the server name, and a taken one is somebody's.
	if (taken.includes(name)) throw new UsageError(`Server "${name}" already exists. Remove it first: plug rm ${name}`);

	// `plug add` vaults values by how their names look; the registry says which inputs are secret, whatever the name.
	const vaulted: { key: string; secret: string }[] = [];
	for (const input of install.inputs) {
		const key = Object.keys(values).find((k) => same(k, input.name));
		const value = key === undefined ? undefined : values[key];
		if (!input.secret || key === undefined || value === undefined || value.trim() === "" || hasReferences(value)) continue;
		const secret = `${name}-${key}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
		const scheme = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(value);
		await vault().set(secretAccount(secret), scheme ? (scheme[2] as string) : value);
		values[key] = scheme ? `${scheme[1]} \${secret:${secret}}` : `\${secret:${secret}}`;
		vaulted.push({ key, secret });
	}
	const pairFlags = Object.entries(values).flatMap(([key, value]) => [install.kind === "remote" ? "--header" : "--env", `${key}=${value}`]);
	const note = flag(args, "note");
	const common = [...(note ? ["--note", note] : []), ...(args.booleans.has("read-only") ? ["--read-only"] : []), ...(args.booleans.has("no-connect") ? ["--no-connect"] : [])];
	// The same call as typing `plug add`, so secrets move to the vault the same way.
	const addArgv = install.kind === "remote" ? [name, install.url, ...pairFlags, ...common] : [name, ...pairFlags, ...common, "--", ...install.command];
	const code = await addCommand(ctx, addArgv);
	if (code === 0 && !ctx.json) for (const { key, secret } of vaulted) console.log(`  ${c.dim(sym.bullet)} ${key}: moved to the vault as \${secret:${secret}}`);
	return code;
}
