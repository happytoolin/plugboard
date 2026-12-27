/**
 * Servers of well-known companies, each checked by hand to be the company's own. The registry can't say that: it
 * proves who owns a domain, not that the domain is the service's, and it lists names alphabetically, so a search for
 * "github" fills up with strangers before it reaches GitHub.
 *
 * Two kinds:
 *  - `registry`: its exact name in the MCP Registry, which says how to run it;
 *  - `url`: a company that isn't in the registry, but answers as an MCP server on its own domain (checked 2026-12-27).
 */
export type Category = "Code" | "Deploy" | "Data" | "Monitoring" | "Work" | "Design" | "Web and docs" | "AI" | "Money" | "Customers";

export const CATEGORIES: readonly Category[] = ["Code", "Work", "Data", "Deploy", "Monitoring", "Design", "Web and docs", "AI", "Customers", "Money"];

export interface KnownServer {
	/** The name it gets in Plugboard. */
	name: string;
	title: string;
	category: Category;
	/** What people also search for when they want it. */
	words?: string;
	registry?: string;
	url?: string;
	website?: string;
	description?: string;
	/** A header it can't do without, also where the registry calls it optional. */
	key?: { header: string; description: string };
	/** The company lets in only apps it knows: the person makes one there and gives its client id (plug auth --client-id). */
	ownApp?: boolean;
	/** Where to make that app. */
	appsUrl?: string;
	/** Found by search, and left out of the list people browse. */
	searchOnly?: boolean;
}

export const KNOWN: readonly KnownServer[] = [
	{ name: "github", title: "GitHub", category: "Code", registry: "io.github.github/github-mcp-server", words: "git repository pull request issues actions", key: { header: "Authorization", description: "A GitHub personal access token. Format: Bearer {token}" } },
	{ name: "linear", title: "Linear", category: "Work", registry: "app.linear/linear", words: "issues tickets project management" },
	{ name: "notion", title: "Notion", category: "Work", registry: "com.notion/mcp", words: "wiki notes docs" },
	{ name: "sentry", title: "Sentry", category: "Monitoring", registry: "io.github.getsentry/sentry-mcp", words: "errors error tracking crashes" },
	{ name: "supabase", title: "Supabase", category: "Data", registry: "com.supabase/mcp", words: "postgres postgresql sql database" },
	{ name: "atlassian", title: "Atlassian", category: "Work", registry: "com.atlassian/atlassian-mcp-server", words: "jira confluence bitbucket trello issues wiki" },
	{ name: "figma", title: "Figma", category: "Design", registry: "com.figma.mcp/mcp", words: "design prototypes" },
	{ name: "stripe", title: "Stripe", category: "Money", registry: "com.stripe/mcp", words: "payments billing subscriptions" },
	{ name: "cloudflare", title: "Cloudflare", category: "Deploy", registry: "com.cloudflare.mcp/mcp", words: "workers dns cdn hosting" },
	{ name: "vercel", title: "Vercel", category: "Deploy", registry: "com.vercel/vercel-mcp", words: "nextjs hosting deployments logs" },
	{ name: "datadog", title: "Datadog", category: "Monitoring", url: "https://mcp.datadoghq.com/v1/mcp", website: "https://www.datadoghq.com", description: "Logs, metrics, traces, monitors, and incidents. This is the US1 site’s address; other sites have their own.", words: "logs metrics traces observability" },
	{ name: "slack", title: "Slack", category: "Work", url: "https://mcp.slack.com/mcp", website: "https://slack.com", description: "Search and read messages, and send them.", words: "chat messages", ownApp: true, appsUrl: "https://api.slack.com/apps", searchOnly: true },
	{ name: "neon", title: "Neon", category: "Data", registry: "com.neon/mcp", words: "postgres postgresql sql database" },
	{ name: "clickhouse", title: "ClickHouse Cloud", category: "Data", url: "https://mcp.clickhouse.cloud/mcp", website: "https://clickhouse.com", description: "Services, databases, and read-only queries in ClickHouse Cloud.", words: "sql analytics database" },
	{ name: "posthog", title: "PostHog", category: "Monitoring", registry: "com.posthog/mcp", words: "analytics product feature flags session replay" },
	{ name: "context7", title: "Context7", category: "Web and docs", registry: "io.github.upstash/context7", words: "documentation library docs" },
	{ name: "chrome-devtools", title: "Chrome DevTools", category: "Web and docs", registry: "io.github.ChromeDevTools/chrome-devtools-mcp", words: "browser debugging performance" },
	{ name: "railway", title: "Railway", category: "Deploy", registry: "com.railway/mcp", words: "hosting deployments" },
	{ name: "render", title: "Render", category: "Deploy", url: "https://mcp.render.com/mcp", website: "https://render.com", description: "Services, databases, deploys, logs, and metrics.", words: "hosting deployments", key: { header: "Authorization", description: "A Render API key. Format: Bearer {api_key}" } },
	{ name: "netlify", title: "Netlify", category: "Deploy", url: "https://netlify-mcp.netlify.app/mcp", website: "https://www.netlify.com", description: "Sites, deploys, and their settings.", words: "hosting deployments" },
	{ name: "gitlab", title: "GitLab", category: "Code", registry: "com.gitlab/mcp", words: "git repository merge request" },
	{ name: "circleci", title: "CircleCI", category: "Code", registry: "com.circleci/mcp", words: "ci builds pipelines" },
	{ name: "buildkite", title: "Buildkite", category: "Code", registry: "io.github.buildkite/buildkite-mcp-server", words: "ci builds pipelines" },
	{ name: "semgrep", title: "Semgrep", category: "Code", url: "https://mcp.semgrep.ai/mcp", website: "https://semgrep.dev", description: "Scan code for security problems, and read what was found.", words: "security scan vulnerabilities" },
	{ name: "postman", title: "Postman", category: "Code", registry: "com.postman/postman-mcp-server", words: "api testing collections" },
	{ name: "planetscale", title: "PlanetScale", category: "Data", registry: "com.planetscale/mcp", words: "mysql postgres sql database" },
	{ name: "prisma", title: "Prisma", category: "Data", registry: "io.prisma/mcp", words: "postgres postgresql database orm" },
	{ name: "mongodb", title: "MongoDB", category: "Data", registry: "io.github.mongodb-js/mongodb-mcp-server", words: "database nosql atlas" },
	{ name: "redis", title: "Redis", category: "Data", registry: "io.github.redis/mcp-redis", words: "cache key value database" },
	{ name: "airtable", title: "Airtable", category: "Data", registry: "com.airtable/mcp", words: "spreadsheet database" },
	{ name: "qdrant", title: "Qdrant Cloud", category: "Data", registry: "io.qdrant/qdrant-cloud", words: "vector database embeddings", searchOnly: true },
	{ name: "grafana", title: "Grafana", category: "Monitoring", registry: "io.github.grafana/mcp-grafana", words: "dashboards metrics logs observability" },
	{ name: "pagerduty", title: "PagerDuty", category: "Monitoring", registry: "io.github.PagerDuty/pagerduty-mcp", words: "incidents on-call alerts" },
	{ name: "honeycomb", title: "Honeycomb", category: "Monitoring", registry: "io.honeycomb/mcp", words: "observability traces" },
	{ name: "newrelic", title: "New Relic", category: "Monitoring", registry: "com.newrelic/mcp-server", words: "observability apm logs metrics" },
	{ name: "amplitude", title: "Amplitude", category: "Monitoring", registry: "com.amplitude/mcp-server", words: "analytics product" },
	{ name: "clickup", title: "ClickUp", category: "Work", url: "https://mcp.clickup.com/mcp", website: "https://clickup.com", description: "Tasks, lists, docs, and time tracking.", words: "tasks project management" },
	{ name: "monday", title: "monday.com", category: "Work", registry: "com.monday/monday.com", words: "tasks project management" },
	{ name: "todoist", title: "Todoist", category: "Work", registry: "net.todoist/mcp", words: "tasks to-do" },
	{ name: "granola", title: "Granola", category: "Work", url: "https://mcp.granola.ai/mcp", website: "https://www.granola.ai", description: "Search and read your meeting notes.", words: "meetings notes transcripts" },
	{ name: "calendly", title: "Calendly", category: "Work", url: "https://mcp.calendly.com", website: "https://calendly.com", description: "Event types, availability, and scheduled meetings.", words: "calendar meetings scheduling" },
	{ name: "zapier", title: "Zapier", category: "Work", registry: "com.zapier/mcp", words: "automation workflows integrations" },
	{ name: "canva", title: "Canva", category: "Design", registry: "com.canva.mcp/mcp", words: "design graphics presentations" },
	{ name: "miro", title: "Miro", category: "Design", registry: "io.github.miroapp/mcp-server", words: "whiteboard diagrams" },
	{ name: "webflow", title: "Webflow", category: "Design", registry: "com.webflow/mcp", words: "website cms" },
	{ name: "framer", title: "Framer", category: "Design", url: "https://mcp.framer.com/mcp", website: "https://www.framer.com", description: "Read and change your Framer projects.", words: "website design" },
	{ name: "gamma", title: "Gamma", category: "Design", url: "https://mcp.gamma.app/mcp", website: "https://gamma.app", description: "Make presentations, documents, and web pages.", words: "slides presentations" },
	{ name: "sanity", title: "Sanity", category: "Web and docs", registry: "io.sanity.www/mcp", words: "cms content" },
	{ name: "wix", title: "Wix", category: "Web and docs", registry: "com.wix/mcp", words: "website cms", searchOnly: true },
	{ name: "exa", title: "Exa", category: "Web and docs", registry: "ai.exa/exa", words: "web search" },
	{ name: "firecrawl", title: "Firecrawl", category: "Web and docs", registry: "io.github.firecrawl/firecrawl-mcp-server", words: "web scraping crawl search" },
	{ name: "brave-search", title: "Brave Search", category: "Web and docs", registry: "io.github.brave/brave-search-mcp-server", words: "web search" },
	{ name: "tavily", title: "Tavily", category: "Web and docs", registry: "io.github.tavily-ai/tavily-mcp", words: "web search" },
	{ name: "browserbase", title: "Browserbase", category: "Web and docs", registry: "io.github.browserbase/mcp-server-browserbase", words: "browser automation" },
	{ name: "apify", title: "Apify", category: "Web and docs", registry: "com.apify/apify-mcp-server", words: "web scraping crawl" },
	{ name: "deepwiki", title: "DeepWiki", category: "Web and docs", url: "https://mcp.deepwiki.com/mcp", website: "https://deepwiki.com", description: "Ask about any public GitHub repository. No account needed.", words: "github documentation code docs" },
	{ name: "microsoft-learn", title: "Microsoft Learn", category: "Web and docs", url: "https://learn.microsoft.com/api/mcp", website: "https://learn.microsoft.com", description: "Search Microsoft’s and Azure’s documentation. No account needed.", words: "azure dotnet windows documentation docs" },
	{ name: "aws-knowledge", title: "AWS Knowledge", category: "Web and docs", url: "https://knowledge-mcp.global.api.aws", website: "https://aws.amazon.com", description: "Search AWS’s documentation, guides, and what’s new. No account needed.", words: "amazon documentation docs cloud" },
	{ name: "cloudflare-docs", title: "Cloudflare Docs", category: "Web and docs", url: "https://docs.mcp.cloudflare.com/mcp", website: "https://developers.cloudflare.com", description: "Search Cloudflare’s documentation. No account needed.", words: "workers documentation docs", searchOnly: true },
	{ name: "huggingface", title: "Hugging Face", category: "AI", registry: "co.huggingface/hf-mcp-server", words: "models datasets spaces" },
	{ name: "elevenlabs", title: "ElevenLabs", category: "AI", registry: "io.elevenlabs/mcp", words: "voice speech audio" },
	{ name: "deepl", title: "DeepL", category: "AI", registry: "com.deepl/deepl", words: "translation translate" },
	{ name: "perplexity", title: "Perplexity", category: "AI", registry: "ai.perplexity/mcp-server", words: "web search answers" },
	{ name: "clerk", title: "Clerk", category: "Code", registry: "com.clerk/mcp", words: "authentication users login" },
	{ name: "auth0", title: "Auth0", category: "Code", registry: "com.auth0/mcp", words: "authentication users login", searchOnly: true },
	{ name: "intercom", title: "Intercom", category: "Customers", url: "https://mcp.intercom.com/mcp", website: "https://www.intercom.com", description: "Conversations, contacts, and help articles.", words: "support chat tickets helpdesk" },
	{ name: "attio", title: "Attio", category: "Customers", url: "https://mcp.attio.com/mcp", website: "https://attio.com", description: "Companies, people, deals, and notes in your CRM.", words: "crm sales" },
	{ name: "pipedrive", title: "Pipedrive", category: "Customers", url: "https://mcp.pipedrive.ai/mcp", website: "https://www.pipedrive.com", description: "Deals, contacts, and activities in your CRM.", words: "crm sales" },
	{ name: "close", title: "Close", category: "Customers", registry: "com.close/close-mcp", words: "crm sales", searchOnly: true },
	{ name: "hubspot", title: "HubSpot", category: "Customers", url: "https://mcp.hubspot.com", website: "https://www.hubspot.com", description: "Contacts, companies, deals, and tickets in your CRM.", words: "crm sales marketing", ownApp: true, appsUrl: "https://app.hubspot.com/developer", searchOnly: true },
	{ name: "resend", title: "Resend", category: "Customers", registry: "com.resend/mcp", words: "email send" },
	{ name: "klaviyo", title: "Klaviyo", category: "Customers", url: "https://mcp.klaviyo.com/mcp", website: "https://www.klaviyo.com", description: "Campaigns, flows, profiles, and their results.", words: "email marketing", searchOnly: true },
	{ name: "paypal", title: "PayPal", category: "Money", registry: "com.paypal.mcp/mcp", words: "payments invoices" },
	{ name: "square", title: "Square", category: "Money", url: "https://mcp.squareup.com/mcp", website: "https://squareup.com", description: "Payments, orders, catalog, and customers.", words: "payments point of sale" },
	{ name: "ramp", title: "Ramp", category: "Money", url: "https://mcp.ramp.com/mcp", website: "https://ramp.com", description: "Spending, cards, bills, and reimbursements.", words: "expenses finance" },
	{ name: "mercury", title: "Mercury", category: "Money", url: "https://mcp.mercury.com/mcp", website: "https://mercury.com", description: "Accounts, balances, and transactions.", words: "banking finance" },
	{ name: "box", title: "Box", category: "Work", url: "https://mcp.box.com", website: "https://www.box.com", description: "Search and read files in Box.", words: "files documents storage", ownApp: true, appsUrl: "https://app.box.com/developers/console", searchOnly: true },
	{ name: "dropbox", title: "Dropbox", category: "Work", url: "https://mcp.dropbox.com/mcp", website: "https://www.dropbox.com", description: "Search and read files in Dropbox.", words: "files documents storage", ownApp: true, appsUrl: "https://www.dropbox.com/developers/apps", searchOnly: true },
	{ name: "globalping", title: "Globalping", category: "Monitoring", url: "https://mcp.globalping.dev/mcp", website: "https://globalping.io", description: "Ping, trace, and look up names from places around the world.", words: "network dns latency", searchOnly: true },
];
