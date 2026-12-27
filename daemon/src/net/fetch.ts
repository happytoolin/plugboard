import { lookup, resolve6 } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Web requests that don't hang on half-broken DNS.
 *
 * Some resolvers (a VPN's, some routers') never answer when asked for the IPv6 address of a host that has none.
 * The IPv4 address is there in milliseconds, but the runtime's fetch waits for both, about 30 seconds: longer
 * than the registry and most servers are given. So when the IPv6 answer stalls and IPv4's is there, the
 * request goes to that address, with the host's own name for the certificate and the Host header.
 *
 * On healthy networks this is two quick lookups per host every few minutes, and the request is left as it was.
 */

/** A healthy lookup takes milliseconds; a stalled one takes seconds. */
const STALL_MS = 500;
/** How long what was learned about a host holds. */
const REMEMBER_MS = 5 * 60_000;
const MAX_HOSTS = 500;

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Lookups {
	/** Settles when the resolver has answered about IPv6, whatever it said; may stall. */
	v6: (host: string) => Promise<unknown>;
	/** One IPv4 address. */
	v4: (host: string) => Promise<string>;
}

const system: Lookups = {
	// Its own sockets, not the system's lookup threads: many stalled ones must not hold up the IPv4 lookups.
	v6: (host) => resolve6(host),
	v4: async (host) => (await lookup(host, { family: 4 })).address,
};

export function steadyFetch(fetch: Fetch, lookups: Lookups = system, stallMs = STALL_MS): Fetch {
	/** The address to use for a host whose lookups stall, or undefined for one whose lookups are fine. */
	const known = new Map<string, { address: Promise<string | undefined>; until: number }>();

	const learn = async (host: string): Promise<string | undefined> => {
		const v4 = lookups.v4(host).catch(() => undefined);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stalled = await Promise.race([
			// A lookup that fails is fetch's to report, in its own words.
			lookups.v6(host).then(() => false, () => false),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(true), stallMs);
			}),
		]);
		clearTimeout(timer);
		if (!stalled) return undefined;
		// IPv4 may stall too (no network, a slow resolver): then nothing is gained by waiting longer.
		const address = await Promise.race([v4, Bun.sleep(stallMs * 4).then(() => undefined)]);
		// Only what was found out holds: next time may go better.
		if (!address) known.delete(host);
		return address;
	};

	const addressOf = (host: string): Promise<string | undefined> => {
		const now = Date.now();
		const before = known.get(host);
		if (before && before.until > now) return before.address;
		if (known.size >= MAX_HOSTS) known.clear();
		const address = learn(host);
		known.set(host, { address, until: now + REMEMBER_MS });
		return address;
	};

	return async (input, init) => {
		const url = input instanceof Request ? undefined : parse(input);
		if (!url || url.protocol !== "https:" || isIP(url.hostname.replace(/^\[|\]$/g, "")) || url.hostname === "localhost" || proxied()) return fetch(input, init);
		const address = await addressOf(url.hostname);
		init?.signal?.throwIfAborted();
		if (!address) return fetch(input, init);

		const direct = new URL(url);
		direct.hostname = address;
		const headers = new Headers(init?.headers);
		headers.set("host", url.host);
		try {
			const response = await fetch(direct, {
				...init,
				headers,
				redirect: "manual",
				// Hosts can share an address: a connection checked for one must not carry another's request.
				keepalive: false,
				tls: { ...(init as { tls?: object } | undefined)?.tls, serverName: url.hostname },
			} as RequestInit);
			// Redirects are followed from the real URL, not the address: ask again there. A stream can't be sent twice.
			const follows = (init?.redirect ?? "follow") === "follow" && response.status >= 300 && response.status < 400 && response.headers.has("location");
			if (!follows || init?.body instanceof ReadableStream) return response;
			await response.body?.cancel();
			return fetch(input, init);
		} catch (error) {
			// The address may have changed: look it up again next time.
			known.delete(url.hostname);
			throw error;
		}
	};
}

function parse(input: string | URL): URL | undefined {
	try {
		return new URL(input);
	} catch {
		return undefined;
	}
}

/** Behind a proxy, the proxy looks names up. */
function proxied(): boolean {
	return ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].some((name) => process.env[name]);
}

/** Every request this process makes from here on. */
export function installSteadyFetch(): void {
	const steady = steadyFetch(globalThis.fetch.bind(globalThis) as Fetch);
	globalThis.fetch = Object.assign(steady, { preconnect: globalThis.fetch.preconnect }) as typeof globalThis.fetch;
}
