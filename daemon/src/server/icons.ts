import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Icon } from "@plugboard/mcp";
import type { ServerConfig } from "../config/types.ts";
import { stateDir } from "../paths.ts";

/**
 * An icon for each server, for the app and the sign-in pages. First choice: the icons the server
 * sends in its server info (MCP 2025-11-25). Otherwise the icon of its website: the server URL's
 * host without an `mcp.` or `api.` prefix (mcp.linear.app → linear.app). Local servers without
 * icons get none; the app draws a symbol.
 *
 * Fetches are https only, small, and quick, and results (including "none") are cached on disk.
 */

export interface ServerIcon {
	data: Uint8Array;
	type: string;
}

const KEEP_MS = 7 * 24 * 60 * 60_000;
const KEEP_NONE_MS = 24 * 60 * 60_000;
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5_000;
const inFlight = new Map<string, Promise<ServerIcon | undefined>>();

const iconDir = () => join(stateDir(), "icons");
const safe = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_");

interface Meta {
	type?: string;
	source?: string;
	fetchedAt: number;
}

/** The cached icon, fetching it when missing or old. */
export function serverIcon(name: string, server: ServerConfig, serverInfoIcons?: Icon[]): Promise<ServerIcon | undefined> {
	const running = inFlight.get(name);
	if (running) return running;
	const task = load(name, server, serverInfoIcons).finally(() => inFlight.delete(name));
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
	if (parsed.protocol !== "https:") return Promise.resolve(undefined);
	return serverIcon(`site-${parsed.hostname}`, { kind: "http", url: parsed.href, headers: {}, readOnly: false, enabled: true, disabledTools: [], unwrap: false });
}

/** The cached icon as a data: URI, without fetching (for pages that must not wait). */
export async function cachedIconDataUri(name: string): Promise<string | undefined> {
	const cached = await readCache(name);
	if (!cached?.icon) return undefined;
	return `data:${cached.icon.type};base64,${Buffer.from(cached.icon.data).toString("base64")}`;
}

async function load(name: string, server: ServerConfig, serverInfoIcons?: Icon[]): Promise<ServerIcon | undefined> {
	const cached = await readCache(name);
	if (cached && Date.now() - cached.meta.fetchedAt < (cached.icon ? KEEP_MS : KEEP_NONE_MS)) return cached.icon;
	const found = (await fromServerInfo(serverInfoIcons)) ?? (server.kind === "http" ? await fromWebsite(server.url) : undefined);
	await writeCache(name, found);
	return found ?? cached?.icon;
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

async function writeCache(name: string, icon: ServerIcon | undefined): Promise<void> {
	await mkdir(iconDir(), { recursive: true, mode: 0o700 });
	if (icon) await Bun.write(join(iconDir(), `${safe(name)}.img`), icon.data);
	const meta: Meta = { fetchedAt: Date.now(), ...(icon ? { type: icon.type } : {}) };
	await Bun.write(join(iconDir(), `${safe(name)}.json`), JSON.stringify(meta));
}

/** The best of the server's own icons: light theme first, then the largest. */
async function fromServerInfo(icons: Icon[] | undefined): Promise<ServerIcon | undefined> {
	if (!Array.isArray(icons) || icons.length === 0) return undefined;
	const size = (icon: Icon) => Math.max(0, ...(icon.sizes ?? []).map((s) => (s === "any" ? 1024 : Number.parseInt(s, 10) || 0)));
	const ranked = [...icons].filter((icon) => typeof icon?.src === "string").sort((a, b) => Number(b.theme !== "dark") - Number(a.theme !== "dark") || size(b) - size(a));
	for (const icon of ranked) {
		const found = await fetchImage(icon.src);
		if (found) return found;
	}
	return undefined;
}

async function fromWebsite(serverUrl: string): Promise<ServerIcon | undefined> {
	let host: string;
	try {
		host = new URL(serverUrl).hostname;
	} catch {
		return undefined;
	}
	// ${secret:…} references and local servers have no website to ask.
	if (!host || isPrivateHost(host)) return undefined;
	const labels = host.split(".");
	const hosts = [...new Set([labels.length > 2 && /^(mcp|api)(-|$)/.test(labels[0] as string) ? labels.slice(1).join(".") : host, labels.slice(-2).join(".")])];
	for (const candidate of hosts) {
		const page = await fetchLimited(`https://${candidate}/`, "text/html");
		const links = page ? iconLinks(new TextDecoder().decode(page.data), page.url) : [];
		for (const link of [...links, `https://${candidate}/favicon.ico`]) {
			const found = await fetchImage(link);
			if (found) return found;
		}
	}
	return undefined;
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
		const headers = { "user-agent": "Plugboard (icon fetch)", accept: want === "text/html" ? "text/html" : "image/*" };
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
		if (data.length === 0 || data.length > (want === "text/html" ? MAX_BYTES * 4 : MAX_BYTES)) return undefined;
		return { data, type: looksLikeIco && !type.startsWith("image/") ? "image/x-icon" : type, url: final.href };
	} catch {
		return undefined;
	}
}

/** Redirects an icon fetch follows. */
const MAX_REDIRECTS = 4;

/** Loopback, link-local, and private-network hosts by their literal name: never fetched. */
function isPrivateHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
	if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
	// IPv6 literals only: unique-local (fc00::/7) and link-local (fe80::/10).
	return h.includes(":") && (h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h));
}
