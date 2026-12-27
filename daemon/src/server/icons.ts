import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Icon } from "@plugboard/mcp";
import { cachedDirectory, directoryBase } from "../brand/directory.ts";
import { hostOf, isPrivateHost, MANY_BRANDS, matchKey, registrable, SHARED_HOSTS, websiteOf } from "../brand/domains.ts";
import { isDrawable, isSquare, measure } from "../brand/image.ts";
import { KNOWN } from "../cli/known-servers.ts";
import type { ServerConfig } from "../config/types.ts";
import { stateDir } from "../paths.ts";

/**
 * An icon for each server, for the app and the sign-in pages. The first source with a good one wins (square, and
 * 64 pixels or more, or drawn from shapes); when none is good, the best there was:
 *
 *  1. the icons the server sends in its server info (MCP 2025-11-25);
 *  2. the logo of its company's domain from integrations.sh, as Executor does;
 *  3. its website's own icons;
 *  4. for a package, the GitHub account behind it;
 *  5. Google's and DuckDuckGo's copies of the site's favicon.
 *
 * Whose site it is comes from the lists of known servers first, then from the server URL's host without an `mcp.`
 * or `api.` prefix. The services in 2 and 5 are only asked about domains that are public knowledge (on one of those
 * lists, or in the registry), never about a host only this user's config has.
 *
 * Fetches are https only, small, and quick, and results (including "none") are cached on disk. The logo service's
 * terms allow caching only as long as its headers say, a day; the rest are kept a week.
 */

export interface ServerIcon {
	data: Uint8Array;
	type: string;
}

const KEEP_MS = 7 * 24 * 60 * 60_000;
const KEEP_NONE_MS = 24 * 60 * 60_000;
const LOGO_KEEP_MS = 24 * 60 * 60_000;
const MAX_BYTES = 512 * 1024;
/** Smaller than this looks soft in the app, so other sources are tried first. */
const GOOD_PIXELS = 64;
/** Below this it is worse than the letter the app draws. */
const MIN_PIXELS = 24;
/** Raised when icons are chosen differently, so old choices are made again. */
const CHOSEN = 2;
const TIMEOUT_MS = 5_000;
const inFlight = new Map<string, Promise<ServerIcon | undefined>>();

const iconDir = () => join(stateDir(), "icons");
const safe = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_");

interface Meta {
	chosen?: number;
	/** Until when this copy may be used, when its source says so. */
	until?: number;
	type?: string;
	source?: string;
	fetchedAt: number;
}

/** The cached icon, fetching it when missing or old. */
export function serverIcon(name: string, server: ServerConfig, serverInfoIcons?: Icon[]): Promise<ServerIcon | undefined> {
	return once(name, () => {
		const own = ownSources(serverInfoIcons);
		if (server.kind === "http") return [...own, ...websiteSources(brandHost(server.url), publicName(server.url))];
		const known = KNOWN.find((one) => server.args.some((arg) => arg.toLowerCase().includes(`${one.name}-mcp`)));
		return [...own, ...(known?.website ? websiteSources(hostOf(known.website), hostOf(known.website)) : []), () => packagePicture([server.command, ...server.args])];
	});
}

function once(name: string, sources: () => Source[]): Promise<ServerIcon | undefined> {
	const running = inFlight.get(name);
	if (running) return running;
	const task = load(name, sources).finally(() => inFlight.delete(name));
	inFlight.set(name, task);
	return task;
}

/**
 * The icon of any https site, for servers not added yet (Discover): the same website lookup and
 * disk cache, keyed by host.
 */
export function siteIcon(url: string): Promise<ServerIcon | undefined> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return Promise.resolve(undefined);
	}
	if (parsed.protocol !== "https:" || isPrivateHost(parsed.hostname)) return Promise.resolve(undefined);
	// github.com/<account> is that account's picture, not GitHub's.
	const account = parsed.hostname === "github.com" ? parsed.pathname.split("/")[1] : undefined;
	const name = `site-${parsed.hostname}${account ? `-${account}` : ""}`;
	// It came from a public list, so it can be asked about by name.
	const host = brandHost(parsed.href);
	return once(name, () => (account ? [() => githubPicture(account)] : websiteSources(host, host)));
}

/** The cached icon as a data: URI, without fetching (for pages that must not wait). */
export async function cachedIconDataUri(name: string): Promise<string | undefined> {
	const cached = await readCache(name);
	if (!cached?.icon) return undefined;
	return `data:${cached.icon.type};base64,${Buffer.from(cached.icon.data).toString("base64")}`;
}

interface Found extends ServerIcon {
	/** How long it may be kept, when its source says so. */
	keepMs?: number;
	/** The server sent it: better than nothing at any size. */
	own?: boolean;
}

/** One place to look, asked only when the ones before had nothing good. */
type Source = () => Promise<Found | undefined>;

async function load(name: string, sources: () => Source[]): Promise<ServerIcon | undefined> {
	const cached = await readCache(name);
	const expired = cached?.meta.until !== undefined && Date.now() > cached.meta.until;
	if (cached && cached.meta.chosen === CHOSEN && !expired && Date.now() - cached.meta.fetchedAt < (cached.icon ? KEEP_MS : KEEP_NONE_MS)) return cached.icon;
	const found = await best(sources());
	await writeCache(name, found);
	return found ?? (expired ? undefined : cached?.icon);
}

/** The first good icon, or the largest usable one when none is good. */
async function best(sources: Source[]): Promise<Found | undefined> {
	let second: { icon: Found; score: number } | undefined;
	for (const source of sources) {
		const icon = await source().catch(() => undefined);
		if (!icon || !isDrawable(icon.data)) continue;
		const size = measure(icon.data);
		// A format that can't be measured (AVIF, an odd .ico) is still an icon: better than nothing, no better.
		const side = size ? (size.vector ? 1_024 : Math.min(size.width, size.height)) : MIN_PIXELS;
		const square = !size || isSquare(size);
		if (side < MIN_PIXELS && !icon.own) continue;
		if (square && side >= GOOD_PIXELS) return icon;
		// A wordmark, squeezed into a tile, is the last resort.
		const score = square ? side : 1;
		if (!second || score > second.score) second = { icon, score };
	}
	return second?.icon;
}

// --- Whose site it is ----------------------------------------------------------------------------

/** The host of the company's website: from the lists of known servers, else the server's own without `mcp.` or `api.`. */
export function brandHost(url: string): string | undefined {
	const key = matchKey(url);
	const known = KNOWN.find((one) => one.url && matchKey(one.url) === key);
	if (known?.website) return hostOf(known.website)?.replace(/^www\./, "");
	const listed = cachedDirectory()?.byUrl.get(key);
	if (listed) return listed.domain;
	// ${secret:…} references and local servers have no website to ask.
	const host = hostOf(url);
	if (!host || isPrivateHost(host)) return undefined;
	const website = websiteOf(host);
	if (website !== host) return website;
	const labels = host.split(".");
	return labels.length > 2 && /^(www|mcp|api)(-|$)/.test(labels[0] as string) ? labels.slice(1).join(".") : host;
}

/**
 * What the icon services may be asked about a server from the user's config: its host when this very address is on a
 * public list; its domain alone when only the company is (a host can name a tenant or a project); else nothing.
 */
function publicName(url: string): string | undefined {
	const key = matchKey(url);
	const host = brandHost(url);
	if (!host) return undefined;
	const directory = cachedDirectory();
	if (KNOWN.some((one) => one.url && matchKey(one.url) === key) || directory?.byUrl.has(key)) return host;
	// A company's server on its other domain: its website, which anyone can know.
	const own = hostOf(url) ?? "";
	if (websiteOf(own) !== own) return host;
	const domain = registrable(host);
	if (SHARED_HOSTS.has(domain)) return undefined;
	return directory?.domains.has(domain) || KNOWN.some((one) => one.website && registrable(hostOf(one.website) ?? "") === domain) ? domain : undefined;
}

// --- The sources ---------------------------------------------------------------------------------

/** `ask` is the name the icon services may hear, if any. */
function websiteSources(host: string | undefined, ask: string | undefined): Source[] {
	if (!host) return [];
	const domain = registrable(host);
	const shared = SHARED_HOSTS.has(domain);
	// The logo service answers for the whole domain: aws.amazon.com would get Amazon's smile.
	const whole = !shared && (host === domain || !MANY_BRANDS.has(domain));
	return [
		...(ask && whole ? [() => logoOf(domain)] : []),
		() => fromWebsite(host),
		...(host !== domain && !shared ? [() => fromWebsite(domain)] : []),
		...(ask ? [() => fetchImage(`https://www.google.com/s2/favicons?domain=${ask}&sz=128`), () => fetchImage(`https://icons.duckduckgo.com/ip3/${ask}.ico`)] : []),
	];
}

/** The company's logo from integrations.sh, the way Executor gets them. */
async function logoOf(domain: string): Promise<Found | undefined> {
	const icon = await fetchImage(`${directoryBase()}/logo/${domain}?sz=128`);
	return icon && { ...icon, keepMs: LOGO_KEEP_MS };
}

const githubPicture = (account: string) => (/^[A-Za-z0-9-]{1,39}$/.test(account) ? fetchImage(`https://github.com/${account}.png?size=128`) : Promise.resolve(undefined));

/** The picture of the GitHub account an npm or PyPI package, or a ghcr.io image, comes from. */
async function packagePicture(command: string[]): Promise<ServerIcon | undefined> {
	const words = command.slice(1).filter((word) => !word.startsWith("-"));
	const tool = command[0]?.split("/").at(-1) ?? "";
	const image = words.map((word) => /^ghcr\.io\/([^/]+)\//.exec(word)?.[1]).find(Boolean);
	if (image) return githubPicture(image);
	const name = words[0]?.replace(/(?<=.)@.*$/, "").replace(/[=<>[].*$/, "");
	if (!name || !/^(@[\w.-]+\/)?[\w.-]+$/.test(name)) return undefined;
	const about = ["npx", "bunx", "pnpx"].includes(tool) ? `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest` : ["uvx", "pipx"].includes(tool) ? `https://pypi.org/pypi/${name}/json` : undefined;
	const page = about ? await fetchLimited(about, "application/json") : undefined;
	const account = page ? /github\.com[/:]([A-Za-z0-9-]+)\//.exec(new TextDecoder().decode(page.data).slice(0, 200_000))?.[1] : undefined;
	return account ? githubPicture(account) : undefined;
}

async function readCache(name: string): Promise<{ meta: Meta; icon?: ServerIcon } | undefined> {
	const metaFile = Bun.file(join(iconDir(), `${safe(name)}.json`));
	if (!(await metaFile.exists())) return undefined;
	try {
		const meta = (await metaFile.json()) as Meta;
		if (!meta.type) return { meta };
		const data = new Uint8Array(await Bun.file(join(iconDir(), `${safe(name)}.img`)).arrayBuffer());
		return { meta, icon: { data, type: meta.type } };
	} catch {
		return undefined;
	}
}

async function writeCache(name: string, icon: Found | undefined): Promise<void> {
	await mkdir(iconDir(), { recursive: true, mode: 0o700 });
	if (icon) await Bun.write(join(iconDir(), `${safe(name)}.img`), icon.data);
	const now = Date.now();
	const meta: Meta = { chosen: CHOSEN, fetchedAt: now, ...(icon ? { type: icon.type } : {}), ...(icon?.keepMs ? { until: now + icon.keepMs } : {}) };
	await Bun.write(join(iconDir(), `${safe(name)}.json`), JSON.stringify(meta));
}

/** The server's own icons: light theme first, then the largest. */
function ownSources(icons: Icon[] | undefined): Source[] {
	if (!Array.isArray(icons)) return [];
	const size = (icon: Icon) => Math.max(0, ...(icon.sizes ?? []).map((s) => (s === "any" ? 1024 : Number.parseInt(s, 10) || 0)));
	return icons
		.filter((icon) => typeof icon?.src === "string")
		.sort((a, b) => Number(b.theme !== "dark") - Number(a.theme !== "dark") || size(b) - size(a))
		.slice(0, 6)
		.map((icon) => async () => {
			const found = await fetchImage(icon.src);
			return found && { ...found, own: true };
		});
}

/** The icons a site's front page names, best first, then its favicon. */
async function fromWebsite(host: string): Promise<ServerIcon | undefined> {
	const page = await fetchLimited(`https://${host}/`, "text/html");
	const links = page ? iconLinks(new TextDecoder().decode(page.data), page.url) : [];
	return best([...links.slice(0, 5), `https://${host}/favicon.ico`].map((link) => () => fetchImage(link)));
}

/** `<link rel="…icon…">` hrefs, best first: apple-touch-icon, then the largest declared size. */
export function iconLinks(html: string, base: string): string[] {
	const links: { href: string; score: number }[] = [];
	for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
		const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
		if (!rel.includes("icon") || rel.includes("mask")) continue;
		const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
		if (!href) continue;
		const sizes = /\bsizes\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1] ?? "";
		const size = Math.max(0, ...sizes.split(/\s+/).map((s) => Number.parseInt(s, 10) || 0));
		try {
			links.push({ href: new URL(href, base).href, score: (rel.includes("apple-touch-icon") ? 10_000 : 0) + (href.endsWith(".svg") ? 5_000 : 0) + size });
		} catch {}
	}
	return links.sort((a, b) => b.score - a.score).map((l) => l.href);
}

async function fetchImage(src: string): Promise<ServerIcon | undefined> {
	if (src.startsWith("data:")) {
		const match = /^data:(image\/[a-z0-9.+-]+)(;base64)?,(.*)$/is.exec(src);
		if (!match) return undefined;
		const data = match[2] ? Buffer.from(match[3] as string, "base64") : Buffer.from(decodeURIComponent(match[3] as string));
		return data.length > 0 && data.length <= MAX_BYTES ? { data: new Uint8Array(data), type: match[1] as string } : undefined;
	}
	const found = await fetchLimited(src, "image/");
	return found ? { data: found.data, type: found.type } : undefined;
}

/** GET an https URL with a time and size limit; undefined unless the content type starts with `want`. */
async function fetchLimited(src: string, want: string): Promise<{ data: Uint8Array; type: string; url: string } | undefined> {
	let url: URL;
	try {
		url = new URL(src);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || isPrivateHost(url.hostname)) return undefined;
	try {
		const signal = AbortSignal.timeout(TIMEOUT_MS);
		const headers = { "user-agent": "Plugboard (icon fetch)", accept: want === "image/" ? "image/*" : want };
		// Redirects one hop at a time: each must stay on https and off this machine and its network
		// before it is requested, not only after.
		let response = await fetch(url, { signal, headers, redirect: "manual" });
		let final = url;
		for (let hop = 0; response.status >= 300 && response.status < 400 && response.headers.get("location"); hop++) {
			await response.body?.cancel().catch(() => {});
			const next = new URL(response.headers.get("location") as string, final);
			if (hop >= MAX_REDIRECTS || next.protocol !== "https:" || isPrivateHost(next.hostname)) return undefined;
			final = next;
			response = await fetch(final, { signal, headers, redirect: "manual" });
		}
		if (!response.ok) return undefined;
		const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
		const looksLikeIco = want === "image/" && final.pathname.endsWith(".ico") && (type === "" || type.includes("icon") || type === "application/octet-stream");
		if (!type.startsWith(want) && !looksLikeIco) return undefined;
		if (Number(response.headers.get("content-length") ?? 0) > MAX_BYTES * 4) return undefined;
		const data = new Uint8Array(await response.arrayBuffer());
		if (data.length === 0 || data.length > (want === "image/" ? MAX_BYTES : MAX_BYTES * 4)) return undefined;
		return { data, type: looksLikeIco && !type.startsWith("image/") ? "image/x-icon" : type, url: final.href };
	} catch {
		return undefined;
	}
}

/** Redirects an icon fetch follows. */
const MAX_REDIRECTS = 4;
