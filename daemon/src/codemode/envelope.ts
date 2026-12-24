/**
 * Some servers put JSON inside marked text: Supabase wraps rows in `<untrusted-data-…>` with a warning around
 * them, Datadog puts them in `<JSON_DATA>`. Scripts then dig the JSON out with a regex, and get it wrong when
 * the warning names the tag too. This finds the JSON.
 */
export interface Opened {
	data: unknown;
	/** The text as the server sent it: scripts still find it as `.result`. */
	text: string;
	/** The server marked the data as untrusted: whoever reads it must still be told. */
	untrusted: boolean;
	/** What the server said about the data (how many matched in all): gone from the rows, so the output says it. */
	about?: string;
}

// The opening tag that starts a line of its own: the warning before it names the same tag mid-sentence.
const UNTRUSTED = /<untrusted-data-([\w-]+)>\r?\n([\s\S]*)\r?\n<\/untrusted-data-\1>/;
const JSON_DATA = /<JSON_DATA>([\s\S]*)<\/JSON_DATA>/;
const METADATA = /<METADATA>([\s\S]*?)<\/METADATA>/;
const MAX_ABOUT_CHARS = 200;

/** The JSON inside a marked text result (or a lone `{ result: text }`), or undefined when there is none. */
export function openEnvelope(value: unknown): Opened | undefined {
	const text = typeof value === "string" ? value : loneResult(value);
	if (text === undefined) return undefined;
	const marked = UNTRUSTED.exec(text);
	const body = marked ? marked[2] : JSON_DATA.exec(text)?.[1];
	if (body === undefined) return undefined;
	const said = marked ? undefined : METADATA.exec(text)?.[1]?.replace(/<([\w-]+)>([^<]*)<\/\1>/g, "$1: $2").replace(/\s+/g, " ").trim();
	const about = said ? { about: said.length > MAX_ABOUT_CHARS ? `${said.slice(0, MAX_ABOUT_CHARS - 1)}…` : said } : {};
	// Datadog leaves the part empty when nothing matched.
	if (body.trim() === "") return { data: [], text, untrusted: marked !== null, ...about };
	try {
		const data = JSON.parse(body) as unknown;
		return data !== null && typeof data === "object" ? { data, text, untrusted: marked !== null, ...about } : undefined;
	} catch {
		return undefined;
	}
}

function loneResult(value: unknown): string | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const { result, ...rest } = value as { result?: unknown };
	return typeof result === "string" && Object.keys(rest).length === 0 ? result : undefined;
}
