/** Hosts and the domains behind them, for telling whose a server is. */

/** Where anyone gets a subdomain: `my-thing.vercel.app` is my-thing's, not Vercel's. */
export const SHARED_HOSTS: ReadonlySet<string> = new Set([
	"vercel.app", "netlify.app", "pages.dev", "workers.dev", "trycloudflare.com", "github.io", "gitlab.io",
	"herokuapp.com", "onrender.com", "fly.dev", "railway.app", "replit.app", "repl.co", "glitch.me", "web.app",
	"firebaseapp.com", "azurewebsites.net", "ngrok.io", "ngrok-free.app", "ngrok.app", "loca.lt", "lovable.app",
	"streamlit.app", "deno.dev", "val.run", "run.app", "amazonaws.com", "cloudfront.net", "cloudfunctions.net", "supabase.co",
]);

/** Domains companies run servers on that aren't their website's. */
const WEBSITE_OF: Record<string, string> = {
	"api.aws": "aws.amazon.com", "amazonaws.com": "aws.amazon.com", "clickhouse.cloud": "clickhouse.com", "githubcopilot.com": "github.com", "sentry.dev": "sentry.io",
	"pscale.dev": "planetscale.com", "atlassian.net": "atlassian.com", "pipedrive.ai": "pipedrive.com", "googleapis.com": "cloud.google.com", "spotify.net": "spotify.com", "todoist.net": "todoist.com",
};
/** The company's website behind a host, where the host's own domain has none. */
export const websiteOf = (host: string): string => WEBSITE_OF[registrable(host)] ?? host;

/** Companies whose parts have logos of their own: aws.amazon.com is AWS, not Amazon. */
export const MANY_BRANDS: ReadonlySet<string> = new Set(["amazon.com", "google.com", "microsoft.com", "apache.org", "github.com"]);

/** Registrable domain without a public-suffix list: the last two labels, or three under `co.uk` and friends. */
export function registrable(host: string): string {
	const labels = host.toLowerCase().replace(/\.$/, "").split(".");
	const last = labels.at(-1) ?? "";
	const second = labels.at(-2) ?? "";
	const take = labels.length > 2 && last.length === 2 && ["co", "com", "org", "net", "ac", "gov", "edu", "or"].includes(second) ? 3 : 2;
	return labels.slice(-take).join(".");
}

export function hostOf(url: string | undefined): string | undefined {
	try {
		return url ? new URL(url).hostname : undefined;
	} catch {
		return undefined;
	}
}

/** What identifies a server across versions: a URL without its query, or a package without its version. */
export function matchKey(value: string): string {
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

/** Loopback, link-local, and private-network hosts by their literal name: never fetched, and never named to anyone. */
export function isPrivateHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (!h.includes(".") && !h.includes(":")) return true;
	if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
	if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
	// IPv6 literals only: unique-local (fc00::/7) and link-local (fe80::/10).
	return h.includes(":") && (h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h));
}
