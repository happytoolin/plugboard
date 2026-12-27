import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stateDir } from "../paths.ts";
import { hostOf, isPrivateHost, matchKey } from "./domains.ts";

/**
 * The open catalog of integrations.sh (MIT, github.com/UsefulSoftwareCo/integrations), which Executor uses too:
 * the MCP servers in Claude's and ChatGPT's own directories, picked ones, and ones found on services' domains,
 * each with its name and domain.
 *
 * It is read whole, once a day, so it never learns which servers anyone has.
 */
const DEFAULT_URL = "https://integrations.sh";
const KEEP_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 12 * 1024 * 1024;

/** Whose directory lists a server. A person checked it there, unlike a server found by probing a domain. */
export type Listing = "Claude" | "ChatGPT" | "integrations.sh";

export interface DirectoryEntry {
	/** Unique in the catalog. */
	slug: string;
	name: string;
	description: string;
	url: string;
	domain: string;
	listedBy: Listing[];
	/** How popular the catalog says its domain is: more is more, 0 when it doesn't say. */
	popularity: number;
}

interface Directory {
	key: string;
	cachedAt: number;
	entries: DirectoryEntry[];
	/** Every domain the catalog knows, for asking the logo service only about public ones. */
	domains: string[];
}

export const directoryBase = () => (process.env.PLUG_DIRECTORY_URL ?? DEFAULT_URL).replace(/\/+$/, "");
const path = () => join(stateDir(), "registry", "directory.json");
const keyOf = () => `v1|${directoryBase()}`;

let held: { directory: Directory; byUrl: Map<string, DirectoryEntry>; domains: Set<string>; at: number } | undefined;

/** The copy on disk, read at most once a minute; undefined before the first download. */
export function cachedDirectory(): typeof held {
	if (held && Date.now() - held.at < 60_000 && held.directory.key === keyOf()) return held;
	try {
		if (!existsSync(path())) return undefined;
		return hold(JSON.parse(readFileSync(path(), "utf8")) as Directory);
	} catch {
		return undefined;
	}
}

function hold(directory: Directory): typeof held {
	if (directory.key !== keyOf() || !Array.isArray(directory.entries) || !Array.isArray(directory.domains)) return undefined;
	held = { directory, byUrl: new Map(directory.entries.map((entry) => [matchKey(entry.url), entry])), domains: new Set(directory.domains), at: Date.now() };
	return held;
}

/** The name the catalog gives the server at this address, from the copy at hand. */
export const directoryName = (key: string): string | undefined => cachedDirectory()?.byUrl.get(key)?.name;

/** The catalog, downloaded when the copy is over a day old. An old copy, or none, when it can't be reached: it only adds. */
export async function loadDirectory(refresh = false): Promise<DirectoryEntry[]> {
	const cached = cachedDirectory();
	if (cached && !refresh && Date.now() - cached.directory.cachedAt < KEEP_MS) return cached.directory.entries;
	try {
		const [catalog, domains] = await Promise.all([read("/api.json"), read("/api/domains.json")]);
		const popularity = new Map(rows(domains).map((row) => [String(row.domain), Number(row.popularity) || 0]));
		const directory: Directory = { key: keyOf(), cachedAt: Date.now(), entries: unique(rows(catalog).flatMap((row) => entryOf(row, popularity))), domains: [...popularity.keys()] };
		// Nothing readable in it: the format changed, and the copy at hand is better.
		if (directory.entries.length === 0) return cached?.directory.entries ?? [];
		await mkdir(dirname(path()), { recursive: true });
		const tmp = `${path()}.${process.pid}.tmp`;
		await Bun.write(tmp, JSON.stringify(directory));
		await rename(tmp, path());
		return hold(directory)?.directory.entries ?? directory.entries;
	} catch {
		return cached?.directory.entries ?? [];
	}
}

async function read(file: string): Promise<unknown> {
	const response = await fetch(`${directoryBase()}${file}`, { headers: { "user-agent": "Plugboard", accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (!response.ok) throw new Error(`integrations.sh answered ${response.status}`);
	const data = await response.arrayBuffer();
	if (data.byteLength > MAX_BYTES) throw new Error("the catalog is too large");
	return JSON.parse(new TextDecoder().decode(data));
}

type Row = Record<string, unknown>;
const rows = (body: unknown): Row[] => {
	const data = (body as { data?: unknown } | null)?.data;
	return Array.isArray(data) ? data.filter((row): row is Row => typeof row === "object" && row !== null) : [];
};

const LISTINGS: Record<string, Listing> = { claude: "Claude", openai: "ChatGPT", curated: "integrations.sh" };

/** Each address once, the best-listed one, and each slug once, since `plug discover add` takes it. */
function unique(entries: DirectoryEntry[]): DirectoryEntry[] {
	const urls = new Set<string>();
	const slugs = new Set<string>();
	return [...entries]
		.sort((a, b) => b.listedBy.length - a.listedBy.length)
		.filter((entry) => {
			const key = matchKey(entry.url);
			if (urls.has(key) || slugs.has(entry.slug)) return false;
			urls.add(key);
			slugs.add(entry.slug);
			return true;
		});
}

function entryOf(row: Row, popularity: Map<string, number>): DirectoryEntry[] {
	const { kind, slug, name, connectUrl: url, domain } = row;
	if (kind !== "mcp" || typeof slug !== "string" || typeof name !== "string" || typeof url !== "string" || typeof domain !== "string") return [];
	const host = hostOf(url);
	// Addresses with a part to fill in ("https://{tenant}.example.com") can't be added as they are.
	if (!url.startsWith("https://") || !host || isPrivateHost(host) || /[{}<>\s]/.test(url) || url.length > 300) return [];
	const listedBy = [...new Set((Array.isArray(row.feeds) ? row.feeds : []).flatMap((feed) => LISTINGS[String(feed)] ?? []))];
	const description = typeof row.description === "string" ? row.description.replace(/\s+/g, " ").trim().slice(0, 500) : "";
	return [{ slug, name: name.trim().slice(0, 80), description, url, domain, listedBy, popularity: popularity.get(domain) ?? 0 }];
}
