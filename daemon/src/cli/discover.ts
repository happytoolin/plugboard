import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import { type DirectoryEntry, type Listing, loadDirectory } from "../brand/directory.ts";
import { hostOf, matchKey, registrable, SHARED_HOSTS } from "../brand/domains.ts";
import { displayName, respell } from "../brand/names.ts";
import type { PlugConfig } from "../config/types.ts";
import { hasReferences, secretAccount } from "../secrets/resolve.ts";
import { vault } from "../secrets/vault.ts";
import { flag, pairs, parseArgs, UsageError } from "./args.ts";
import { type Context, oauthRedirectUrl } from "./context.ts";
import SNAPSHOT from "./popular-snapshot.json" with { type: "json" };
import { type Category, KNOWN, type KnownServer } from "./known-servers.ts";
import { ago, emit, table } from "./output.ts";
import { addCommand } from "./servers.ts";
import { c, hint, plural, spinner, sym, truncate } from "./style.ts";

export const DISCOVER_USAGE = `Usage:
  plug discover [query] [--limit 20] [--refresh]      browse the MCP Registry (no query: popular servers)
               [--cached]                             the popular list at hand, at once, however old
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
	/** Empty for a server that isn't in the registry (a well-known company's own address). */
	version: string;
	/** A well-known company's own server, checked by hand (known-servers.ts). */
	official: boolean;
	/** Published from the domain it runs on or links to: says who owns the domain, nothing more. */
	ownDomain: boolean;
	publisher: string;
	category?: Category;
	/** Whose directory lists it, where a person checked it first. */
	listedBy?: Listing[];
	/** The page to take its icon from when it has none of its own (`/api/site-icon`). */
	iconSite?: string;
	/** The company lets in only apps it knows: signing in takes a client id of the person's own. */
	needsOwnApp?: boolean;
	/** Where the person makes that app. */
	appsUrl?: string;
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
	/** How popular its domain is, when the catalog says. */
	popularity?: number;
}

const DEFAULT_REGISTRY = "https://registry.modelcontextprotocol.io";
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const POPULAR_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 60 * 60 * 1000;
/** Searches kept on disk, newest first. */
const SEARCHES_KEPT = 50;
const POPULAR_CONCURRENCY = 10;
/** Well-known servers put above a search's other matches. */
const MOST_KNOWN = 8;
const PAGE_SIZE = 100;
/** A search reads this many pages at most; the registry lists names alphabetically, so `io.github.*` come last. */
const SEARCH_PAGES = 3;

/**
 * A reverse-domain namespace proves who owns the domain, not that the domain belongs to the service.
 * So an entry only has its "own domain" when that is also its website's or remote's, and the domain is not one
 * of these. Two kinds:
 *  - shared hosts, where anyone gets a subdomain (`app.vercel.my-thing` is my-thing.vercel.app);
 *  - proxies that re-publish other companies' servers (`ai.smithery/smithery-notion` is Smithery's
 *    gateway to Notion). Zapier is one too, for other companies' servers.
 */
const PROXIES = new Set([
	"smithery.ai", "glama.ai", "mcp.so", "pipedream.com", "composio.dev", "klavis.ai",
	// Seen in the registry republishing other services.
	"zapier.com", "waystation.ai", "insightfulpipe.com", "mcparmory.com", "usefulapi.io",
]);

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

function hasOwnDomain(publisher: Publisher, server: Json): boolean {
	if (!publisher.domain) return false;
	const base = registrable(publisher.domain);
	if (SHARED_HOSTS.has(base) || PROXIES.has(base)) return false;
	const urls = [text(server.websiteUrl), ...objects(server.remotes).map((remote) => text(remote.url))];
	return urls.some((url) => {
		const host = hostOf(url);
		return host !== undefined && registrable(host) === base;
	});
}

// --- Turning a registry entry into something Plugboard can add -----------------------------------

const GENERIC_NAMES = new Set(["", "mcp", "server", "remote", "app", "api", "main", "public", "default"]);

/** A short, valid Plugboard server name: `linear` for app.linear/linear, `github` for github-mcp-server. */
function suggestName(registryName: string, publisher: Publisher, ownDomain: boolean): string {
	const local = (registryName.split("/")[1] ?? "").toLowerCase();
	const stripped = local
		.replace(/\.(com|io|ai|app|dev|org|net|co)$/, "")
		.replace(/^mcp[-_.]/, "")
		.replace(/[-_.]mcp([-_.]server)?$/, "")
		.replace(/[-_.]server$/, "");
	const brand = publisher.label;
	let base = GENERIC_NAMES.has(stripped) ? brand || local : stripped;
	// An "hf-mcp-server" from huggingface.co is still "huggingface".
	if (ownDomain && brand && !base.includes(brand) && !brand.includes(base)) base = brand;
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

/** One registry item as a Listed entry, or undefined when it is retired or nothing in it can be run. */
function listEntry(raw: unknown): Listed | undefined {
	if (!isObject(raw) || !isObject(raw.server)) return undefined;
	const server = raw.server;
	const meta = isObject(raw._meta) && isObject(raw._meta[OFFICIAL_META]) ? (raw._meta[OFFICIAL_META] as Json) : {};
	if (text(meta.status) && meta.status !== "active") return undefined;
	const registryName = text(server.name);
	const version = text(server.version);
	const picked = pickInstall(server);
	if (!registryName || !version || !picked) return undefined;
	const key = KNOWN.find((one) => one.registry === registryName)?.key;
	if (key && picked.install.kind === "remote") picked.install.inputs = [...picked.install.inputs.filter((input) => input.name.toLowerCase() !== key.header.toLowerCase()), keyInput(key)];
	const publisher = publisherOf(registryName);
	const ownDomain = hasOwnDomain(publisher, server);
	const known = KNOWN.find((one) => one.registry === registryName);
	const suggestedName = known?.name ?? suggestName(registryName, publisher, ownDomain);
	const websiteUrl = text(server.websiteUrl);
	const icon = pickIcon(server);
	const title = known?.title ?? respell(text(server.title) ?? displayName(suggestedName));
	const github = /^io\.github\.([^/]+)\//i.exec(registryName)?.[1];
	const iconSite = known?.website ?? websiteUrl ?? (github ? `https://github.com/${github}` : picked.install.kind === "remote" ? picked.install.url : publisher.domain ? `https://${publisher.name}` : undefined);
	return {
		entry: {
			registryName,
			suggestedName,
			title,
			description: text(server.description) ?? "",
			...(websiteUrl ? { websiteUrl } : {}),
			version,
			official: known !== undefined,
			ownDomain,
			publisher: publisher.name,
			...(known ? { category: known.category } : {}),
			...(icon ? { icon } : {}),
			...(iconSite ? { iconSite } : {}),
			install: picked.install,
		},
		label: publisher.label,
		match: picked.match,
		published: Date.parse(text(meta.updatedAt) ?? text(meta.publishedAt) ?? "") || 0,
	};
}

// --- Well-known companies ------------------------------------------------------------------------

const keyInput = (key: NonNullable<KnownServer["key"]>): Input => ({ name: key.header, kind: "header", description: key.description, required: true, secret: true });

/** What `plug discover add` takes for a server that isn't in the registry. */
const DIRECT = "plugboard/";

/** A company's own address as a Listed entry: nothing to ask the registry. */
function directEntry(known: KnownServer & { url: string }): Listed {
	const host = hostOf(known.website) ?? hostOf(known.url) ?? "";
	return {
		entry: {
			registryName: `${DIRECT}${known.name}`,
			suggestedName: known.name,
			title: known.title,
			description: known.description ?? "",
			...(known.website ? { websiteUrl: known.website, iconSite: known.website } : {}),
			version: "",
			official: true,
			ownDomain: true,
			publisher: registrable(host),
			category: known.category,
			...(known.ownApp ? { needsOwnApp: true } : {}),
			...(known.appsUrl ? { appsUrl: known.appsUrl } : {}),
			install: {
				kind: "remote",
				url: known.url,
				transport: "streamable-http",
				inputs: known.key ? [keyInput(known.key)] : [],
			},
		},
		label: known.name,
		match: matchKey(known.url),
		published: 0,
	};
}

/** What `plug discover add` takes for a server from the catalog of integrations.sh. */
const LISTED = "directory/";

/** A server from Claude's or ChatGPT's directory, or found by integrations.sh on a service's own domain. */
function catalogEntry(found: DirectoryEntry): Listed {
	const host = hostOf(found.url) ?? "";
	return {
		entry: {
			registryName: `${LISTED}${found.slug}`,
			suggestedName: suggestName(`x/${found.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`, { name: found.domain, label: found.domain.split(".")[0] ?? "" }, false),
			title: respell(found.name === found.domain ? displayName(found.domain.split(".")[0] ?? found.name) : found.name),
			description: found.description,
			websiteUrl: `https://${found.domain}`,
			iconSite: `https://${found.domain}`,
			version: "",
			official: false,
			ownDomain: registrable(host) === registrable(found.domain),
			publisher: found.domain,
			...(found.listedBy.length ? { listedBy: found.listedBy } : {}),
			install: { kind: "remote", url: found.url, transport: /\/sse\/?$/.test(found.url) ? "sse" : "streamable-http", inputs: [] },
		},
		label: found.domain.split(".")[0] ?? "",
		match: matchKey(found.url),
		published: 0,
		popularity: found.popularity,
	};
}

const isDirect = (known: KnownServer): known is KnownServer & { url: string } => known.url !== undefined;

/** The entry of a known server, asked for by its exact name when it is in the registry; undefined when it is gone. */
async function knownEntry(known: KnownServer): Promise<Listed | undefined> {
	if (isDirect(known)) return directEntry(known);
	const body = await registryGet(`/v0.1/servers/${encodeURIComponent(known.registry as string)}/versions/latest`);
	return body === undefined ? undefined : listEntry(body);
}

// --- Ranking -------------------------------------------------------------------------------------

const wordsOf = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** Whether a typed word starts one of these: "postgre" finds postgresql, "pr" doesn't find prisma. */
const starts = (typed: string, words: readonly string[]) => words.some((word) => word === typed || (typed.length >= 3 && word.startsWith(typed)));

/** The well-known servers a search means: by name first, then by what they are for ("error tracking", "postgres"). */
function knownFor(query: string): KnownServer[] {
	const typed = wordsOf(query).filter((word) => !["mcp", "server", "the", "for"].includes(word));
	if (typed.length === 0) return [];
	const joined = typed.join("");
	return KNOWN.flatMap((known, at) => {
		const name = wordsOf(`${known.name} ${known.title}`);
		const named = name.join("").includes(joined) && (starts(typed[0] as string, name) || known.name.replaceAll("-", "") === joined);
		const about = [...name, ...wordsOf(`${known.words ?? ""} ${known.category}`)];
		const score = known.name.replaceAll("-", "") === joined ? 3 : named || typed.every((word) => starts(word, name)) ? 2 : typed.every((word) => starts(word, about)) ? 1 : 0;
		return score ? [{ known, score, at }] : [];
	})
		.sort((a, b) => b.score - a.score || a.at - b.at)
		.map((found) => found.known);
}

/** How well an entry fits what was typed. Its own domain and a remote only break ties: neither says it is the right one. */
function fit(listed: Listed, typed: readonly string[]): number {
	const { registryName, title, description, ownDomain, install } = listed.entry;
	const name = [...wordsOf(registryName.split("/")[1] ?? ""), ...wordsOf(title), listed.label];
	const about = wordsOf(description);
	const hits = typed.filter((word) => starts(word, name)).length / Math.max(1, typed.length);
	const told = typed.filter((word) => starts(word, about)).length / Math.max(1, typed.length);
	// A name that is about little else fits better than one long list of products.
	const focus = (hits * typed.length) / Math.max(typed.length, new Set(name).size);
	// Someone checked what a directory lists. ChatGPT's also has many small widgets made for its chat.
	const listing = listed.entry.official || listed.entry.listedBy?.includes("Claude") || listed.entry.listedBy?.includes("integrations.sh") ? 2.5 : listed.entry.listedBy ? 1 : 0;
	const matched = hits + told > 0 ? listing + (listed.popularity ? 0.5 : 0) : 0;
	return (listed.label === typed.join("") ? 3 : 0) + hits * 3 + focus * 2 + told + matched + (ownDomain ? 0.5 : 0) + (install.kind === "remote" ? 0.25 : 0);
}

/** Best fit first, and no publisher more than twice before the others have had their turn: some publish hundreds. */
function rank(items: Listed[], query: string): Listed[] {
	const typed = wordsOf(query);
	const scored = items.map((listed) => ({ listed, score: fit(listed, typed) })).sort((a, b) => b.score - a.score || b.listed.published - a.listed.published);
	const seen = new Map<string, number>();
	const first: Listed[] = [];
	const rest: Listed[] = [];
	for (const { listed } of scored) {
		const count = (seen.get(listed.entry.publisher) ?? 0) + 1;
		seen.set(listed.entry.publisher, count);
		(count <= 2 ? first : rest).push(listed);
	}
	return [...first, ...rest];
}

// --- Popular -------------------------------------------------------------------------------------

interface PopularCache {
	key: string;
	cachedAt: number;
	entries: Listed[];
}

const popularPath = () => join(stateDir(), "registry", "popular.json");

/** A different registry or a different list is a different cache. */
const popularKey = () => `v4|${registryBase()}|${KNOWN.map((known) => known.registry ?? known.url).join(",")}`;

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

/**
 * The popular list as it was when this version was made (`bun scripts/popular-snapshot.ts`): these servers change
 * rarely, so a first look, or one without a network, shows it rather than nothing.
 */
const shipped = (): PopularCache => ({ key: popularKey(), cachedAt: Date.parse(SNAPSHOT.madeAt), entries: SNAPSHOT.entries as unknown as Listed[] });

async function loadPopular(refresh: boolean, atHand = false): Promise<PopularCache> {
	const cached = refresh ? undefined : await readPopularCache();
	if (atHand) return cached ?? shipped();
	if (cached && Date.now() - cached.cachedAt < POPULAR_TTL_MS) return cached;
	// The catalog as well: names and icons use it, and the app asks for this list when it starts.
	const catalog = loadDirectory(refresh);
	const results = await mapLimit([...KNOWN], POPULAR_CONCURRENCY, async (known) => {
		try {
			return { entry: await knownEntry(known), asked: !isDirect(known), error: undefined };
		} catch (error) {
			return { entry: undefined, asked: true, error: error instanceof Error ? error.message : String(error) };
		}
	});
	await catalog;
	const failures = results.filter((result) => result.error);
	if (failures.length > 0 && failures.length === results.filter((result) => result.asked).length) {
		// Offline: an old list is better than none (its age is shown). Not when asked to refresh.
		if (cached) return cached;
		if (!refresh) return shipped();
		throw new Error(failures[0]?.error ?? "Could not read the MCP Registry");
	}
	const cache: PopularCache = { key: popularKey(), cachedAt: Date.now(), entries: results.flatMap((result) => (result.entry ? [result.entry] : [])) };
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
const searchesKey = () => `v4|${registryBase()}`;

async function readSearches(): Promise<SearchCache> {
	try {
		const cache = (await Bun.file(searchesPath()).json()) as SearchCache;
		if (cache.key === searchesKey() && cache.searches && typeof cache.searches === "object") return cache;
	} catch {
		// No cache yet, or an unreadable one: start a new one.
	}
	return { key: searchesKey(), searches: {} };
}

/** The well-known servers a search means, then the registry's matches, each server once. */
async function findAll(query: string): Promise<Listed[]> {
	const typed = wordsOf(query);
	const [known, catalog, found] = await Promise.all([
		// One that can't be read is only missing from the top.
		Promise.all(knownFor(query).slice(0, MOST_KNOWN).map((one) => knownEntry(one).catch(() => undefined))),
		loadDirectory(),
		// The registry only: with it down, the others' matches are still worth showing.
		searchRegistry(query, SEARCH_PAGES).catch((error: unknown) => error as Error),
	]);
	const listed = catalog.map(catalogEntry).filter(({ entry, label }) => typed.length > 0 && typed.every((word) => starts(word, [...wordsOf(`${entry.title} ${entry.description}`), label])));
	if (found instanceof Error && known.every((one) => !one) && listed.length === 0) throw found;
	const top = known.filter((listed): listed is Listed => listed !== undefined);
	const seen = new Set(top.flatMap((one) => [one.entry.registryName, one.match]));
	// The same server in both: the registry's entry, which knows its keys, with who else lists it.
	const byMatch = new Map(catalog.map((one) => [matchKey(one.url), one]));
	// A well-known server found some other way is still that server, ✓ and all.
	const famous = new Map((await readPopularCache())?.entries.map((one) => [one.match, one]));
	const others = (found instanceof Error ? [] : found.map(listEntry)).filter((one): one is Listed => one !== undefined && !seen.has(one.entry.registryName) && !seen.has(one.match));
	for (const one of others) {
		const twin = byMatch.get(one.match);
		if (twin?.listedBy.length) one.entry.listedBy = twin.listedBy;
		seen.add(one.match);
	}
	return [...top, ...rank([...others, ...listed.filter((one) => !seen.has(one.match))].map((one) => famous.get(one.match) ?? one), query)];
}

/** A search's matches, read from the registry at most once an hour, and the last answer while it can't be reached. */
async function loadSearch(query: string, refresh: boolean): Promise<{ cachedAt: number; found: Listed[] }> {
	const id = query.toLowerCase().replace(/\s+/g, " ");
	const cache = await readSearches();
	const cached = refresh ? undefined : cache.searches[id];
	if (cached && Date.now() - cached.cachedAt < SEARCH_TTL_MS) return cached;
	let found: Listed[];
	try {
		found = await findAll(query);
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
	// The popular list is short and picked by hand: all of it. A search stops at what is worth reading.
	const limit = Number(flag(args, "limit") ?? (query ? 20 : 100));
	if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError("--limit must be a whole number from 1 to 100");

	const stop = ctx.json ? () => undefined : spinner("Asking the MCP Registry…");
	let items: Listed[];
	let cachedAt: number | undefined;
	try {
		if (query) {
			const search = await loadSearch(query, args.booleans.has("refresh"));
			items = search.found;
			cachedAt = search.cachedAt;
		} else {
			const popular = await loadPopular(args.booleans.has("refresh"), args.booleans.has("cached"));
			const hidden = new Set(KNOWN.filter((known) => known.searchOnly).map((known) => known.registry ?? `${DIRECT}${known.name}`));
			items = popular.entries.filter((listed) => !hidden.has(listed.entry.registryName));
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

/** An entry from the lists read in the last day. */
async function seenEntry(registryName: string): Promise<Listed | undefined> {
	const [popular, searches] = await Promise.all([readPopularCache(), readSearches()]);
	const lists = [...(popular ? [{ cachedAt: popular.cachedAt, found: popular.entries }] : []), ...Object.values(searches.searches)];
	return lists.filter((list) => Date.now() - list.cachedAt < POPULAR_TTL_MS).flatMap((list) => list.found).find((listed) => listed.entry.registryName === registryName);
}

async function discoverAdd(ctx: Context, argv: string[]): Promise<number> {
	const args = parseArgs(argv, { values: ["as", "env", "header", "note"] });
	const [registryName, ...extra] = args.positionals;
	if (!registryName || extra.length > 0) throw new UsageError(DISCOVER_USAGE);

	const direct = KNOWN.filter(isDirect).find((known) => `${DIRECT}${known.name}` === registryName);
	const catalog = registryName.startsWith(LISTED) ? (await loadDirectory()).find((one) => `${LISTED}${one.slug}` === registryName) : undefined;
	// What the person was just shown, when it is at hand: adding it shouldn't fail because the registry is slow now.
	const seen = direct || catalog ? undefined : await seenEntry(registryName);
	const body = direct || catalog || seen ? undefined : await registryGet(`/v0.1/servers/${encodeURIComponent(registryName)}/versions/latest`);
	if (!direct && !catalog && !seen && body === undefined) throw new UsageError(`No server named "${registryName}" in the MCP Registry. Find it with: plug discover <query>`);
	const listed = direct ? directEntry(direct) : catalog ? catalogEntry(catalog) : (seen ?? listEntry(body));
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
	if (code === 0 && !ctx.json && listed.entry.needsOwnApp) console.log(`  ${c.dim(sym.bullet)} ${listed.entry.title} lets in only apps it knows. Make one${listed.entry.appsUrl ? ` at ${listed.entry.appsUrl}` : " there"} with the redirect URL ${oauthRedirectUrl((await ctx.config()).config.port)}, then:\n    plug edit ${name} --client-id <its id> --client-secret -\n    plug auth ${name}`);
	return code;
}
