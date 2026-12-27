import { KNOWN } from "../cli/known-servers.ts";
import { directoryName } from "./directory.ts";
import { matchKey } from "./domains.ts";

/**
 * A server's name as people write it: `clickhouse-cloud` is ClickHouse Cloud, `aws` is AWS, `datadog-2` is Datadog 2.
 * It always follows the name the user gave the server, so two accounts of one service stay apart; only the
 * spelling comes from elsewhere. For showing: commands and tool ids keep the plain name.
 */

/** Spellings no rule gives, beside the well-known servers' own (known-servers.ts). */
const SPELLED = [
	"AI", "API", "AWS", "CDN", "CI", "CLI", "CRM", "CSV", "CSS", "DB", "DNS", "EKS", "ECS", "ERP", "EU", "GCP", "GPT", "HTML", "HTTP", "ID", "iOS", "IP", "JSON", "JWT", "LLM", "macOS", "MCP",
	"ML", "npm", "OCR", "ORM", "OS", "PDF", "PR", "QA", "RSS", "S3", "SDK", "SEO", "SMS", "SQL", "SSH", "TTS", "UI", "UK", "URL", "US", "UX", "VM", "VPN", "XML", "YAML",
	"BigQuery", "ClickHouse", "CockroachDB", "DevTools", "DigitalOcean", "DocuSign", "DuckDB", "DuckDuckGo", "DynamoDB", "Elasticsearch", "FastAPI", "GraphQL", "JavaScript", "LangChain", "LangGraph", "LaunchDarkly",
	"LinkedIn", "LlamaIndex", "MariaDB", "Mixpanel", "MySQL", "Next.js", "NocoDB", "Node.js", "OAuth", "OneDrive", "OpenAI", "OpenAPI", "OpenRouter", "OpenStreetMap", "OpenTelemetry", "PagerDuty", "Playwright", "PostgreSQL",
	"PostHog", "PowerPoint", "QuickBooks", "RabbitMQ", "SendGrid", "SharePoint", "SonarQube", "SoundCloud", "SQLite", "Storybook", "SurrealDB", "TestFlight", "TikTok", "TimescaleDB", "TypeScript", "WhatsApp", "WooCommerce", "WordPress", "YouTube", "ZoomInfo",
];

const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
const spelled = new Map([...SPELLED, ...KNOWN.map((known) => known.title)].map((name) => [plain(name), name]));

export interface NameHints {
	/** What it connects to or runs, to find whose it is. */
	url?: string;
	/** What the server calls itself (MCP server info). */
	title?: string;
}

export function displayName(name: string, hints: NameHints = {}): string {
	const spaced = name.replace(/[-_\s]+/g, " ").trim();
	if (!spaced) return name;
	// Capitals the user typed are how they want it.
	if (/[A-Z]/.test(spaced)) return spaced;

	const own = new Map(spelled);
	for (const brand of [cleanTitle(hints.title), hints.url ? directoryName(matchKey(hints.url)) : undefined, hints.url ? knownTitle(hints.url) : undefined]) if (brand && /[A-Z]/.test(brand)) own.set(plain(brand), brand);

	const words = spaced.split(" ");
	const out: string[] = [];
	for (let at = 0; at < words.length; ) {
		// The longest run of words that is one name: "chrome devtools" before "chrome".
		let taken = 0;
		for (let end = Math.min(words.length, at + 4); end > at && !taken; end--) {
			const brand = own.get(plain(words.slice(at, end).join("")));
			if (!brand) continue;
			out.push(brand);
			taken = end - at;
		}
		if (!taken) out.push(capital(words[at] as string));
		at += taken || 1;
	}
	return out.join(" ");
}

/** The first letter large; a word that starts with a digit stays as it is. */
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** "Linear MCP Server" is Linear; `linear-mcp` says nothing about capitals. */
function cleanTitle(title: string | undefined): string | undefined {
	const clean = title?.replace(/[\s:|–-]*\b(?:remote\s+)?mcp(?:\s+server)?\b[\s:|–-]*$/i, "").replace(/\s+server$/i, "").trim();
	return clean && clean.length <= 40 && !/[-_/]/.test(clean) ? clean : undefined;
}

function knownTitle(url: string): string | undefined {
	return KNOWN.find((known) => known.url && matchKey(known.url) === matchKey(url))?.title;
}

/** Words of a title or description spelled right: "Paypal" is PayPal, "Gitlab" is GitLab. Only single words that are nothing else. */
export function respell(text: string): string {
	return text.replace(/\b[A-Z][a-z0-9]{3,}\b/g, (word) => {
		const brand = spelled.get(word.toLowerCase());
		return brand && !brand.includes(" ") && brand.toLowerCase() === word.toLowerCase() ? brand : word;
	});
}
