import Foundation

/// Lists from the public MCP Registry as `plug discover --json` gives them, saved on 2026-12-27, for the
/// gallery and the demo: the popular servers, and a search with the odd entries real searches have.
extension Fixtures {
	static let registryPopular = entries(popularJSON)
	static let registrySearch = entries(searchJSON)

	private static func entries(_ json: String) -> [DiscoverEntry] {
		(try? decodeJSON(Lossy<DiscoverEntry>.self, from: Data(json.utf8)))?.items ?? []
	}

	private static let popularJSON = #"""
[
 {
  "registryName": "io.github.github/github-mcp-server",
  "suggestedName": "github",
  "title": "GitHub",
  "description": "Connect AI assistants to GitHub - manage repos, issues, PRs, and workflows through natural language.",
  "version": "2.4.2",
  "official": true,
  "ownDomain": false,
  "publisher": "github",
  "category": "Code",
  "iconSite": "https://github.com/github",
  "install": {
   "kind": "remote",
   "url": "https://api.githubcopilot.com/mcp/",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Authorization header with authentication token (PAT or App token)",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "app.linear/linear",
  "suggestedName": "linear",
  "title": "Linear",
  "description": "Find and manage issues, projects, and documents in your Linear workspace.",
  "websiteUrl": "https://linear.app",
  "version": "1.0.2",
  "official": true,
  "ownDomain": true,
  "publisher": "linear.app",
  "category": "Work",
  "iconSite": "https://linear.app",
  "install": {
   "kind": "remote",
   "url": "https://mcp.linear.app/mcp",
   "transport": "streamable-http",
   "inputs": []
  },
  "added": [
   "linear"
  ]
 },
 {
  "registryName": "com.notion/mcp",
  "suggestedName": "notion",
  "title": "Notion",
  "description": "Notion's official MCP server: search, read, and update your Notion workspace from AI tools.",
  "version": "1.2.0",
  "official": true,
  "ownDomain": true,
  "publisher": "notion.com",
  "category": "Work",
  "iconSite": "https://mcp.notion.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.notion.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  },
  "added": [
   "notion"
  ]
 },
 {
  "registryName": "io.github.getsentry/sentry-mcp",
  "suggestedName": "sentry",
  "title": "Sentry",
  "description": "MCP server for Sentry - error monitoring, issue tracking, and debugging for AI assistants",
  "websiteUrl": "https://mcp.sentry.dev",
  "version": "4.9.0",
  "official": true,
  "ownDomain": false,
  "publisher": "getsentry",
  "category": "Monitoring",
  "iconSite": "https://mcp.sentry.dev",
  "install": {
   "kind": "remote",
   "url": "https://mcp.sentry.dev/mcp",
   "transport": "streamable-http",
   "inputs": []
  },
  "added": [
   "sentry"
  ]
 },
 {
  "registryName": "com.supabase/mcp",
  "suggestedName": "supabase",
  "title": "Supabase",
  "description": "MCP server for interacting with the Supabase platform",
  "websiteUrl": "https://supabase.com/mcp",
  "version": "0.23.0",
  "official": true,
  "ownDomain": true,
  "publisher": "supabase.com",
  "category": "Data",
  "iconSite": "https://supabase.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.supabase.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  },
  "added": [
   "supabase"
  ]
 },
 {
  "registryName": "com.atlassian/atlassian-mcp-server",
  "suggestedName": "atlassian",
  "title": "Atlassian",
  "description": "Connect to Atlassian Jira, Confluence, Loom, and more to search, create, and manage your work.",
  "websiteUrl": "https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/",
  "version": "2.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "atlassian.com",
  "category": "Work",
  "iconSite": "https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/",
  "install": {
   "kind": "remote",
   "url": "https://mcp.atlassian.com/v2/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.figma.mcp/mcp",
  "suggestedName": "figma",
  "title": "Figma",
  "description": "The Figma MCP server brings Figma design context directly into your AI workflow.",
  "version": "1.0.3",
  "official": true,
  "ownDomain": true,
  "publisher": "figma.com",
  "category": "Design",
  "iconSite": "https://mcp.figma.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.figma.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.stripe/mcp",
  "suggestedName": "stripe",
  "title": "Stripe",
  "description": "MCP server integrating with Stripe - tools for customers, products, payments, and more.",
  "version": "0.2.4",
  "official": true,
  "ownDomain": true,
  "publisher": "stripe.com",
  "category": "Money",
  "iconSite": "https://mcp.stripe.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.stripe.com",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.cloudflare.mcp/mcp",
  "suggestedName": "cloudflare",
  "title": "Cloudflare",
  "description": "Cloudflare MCP servers",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "cloudflare.com",
  "category": "Deploy",
  "iconSite": "https://docs.mcp.cloudflare.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://docs.mcp.cloudflare.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.vercel/vercel-mcp",
  "suggestedName": "vercel",
  "title": "Vercel",
  "description": "An MCP server for Vercel",
  "version": "0.0.3",
  "official": true,
  "ownDomain": true,
  "publisher": "vercel.com",
  "category": "Deploy",
  "iconSite": "https://mcp.vercel.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.vercel.com",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/datadog",
  "suggestedName": "datadog",
  "title": "Datadog",
  "description": "Logs, metrics, traces, monitors, and incidents. This is the US1 site’s address; other sites have their own.",
  "websiteUrl": "https://www.datadoghq.com",
  "iconSite": "https://www.datadoghq.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "datadoghq.com",
  "category": "Monitoring",
  "install": {
   "kind": "remote",
   "url": "https://mcp.datadoghq.com/v1/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.neon/mcp",
  "suggestedName": "neon",
  "title": "Neon",
  "description": "Official Neon MCP server for managing Neon projects and Lakebase Postgres databases.",
  "websiteUrl": "https://neon.com/docs/ai/neon-mcp-server",
  "version": "2.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "neon.com",
  "category": "Data",
  "iconSite": "https://neon.com/docs/ai/neon-mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.neon.tech/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Optional Bearer token with a Neon API key.",
     "required": false,
     "secret": true
    },
    {
     "name": "x-read-only",
     "kind": "header",
     "description": "Optional header to enable read-only mode for tool filtering.",
     "required": false,
     "secret": false,
     "default": "false"
    }
   ]
  }
 },
 {
  "registryName": "plugboard/clickhouse",
  "suggestedName": "clickhouse",
  "title": "ClickHouse Cloud",
  "description": "Services, databases, and read-only queries in ClickHouse Cloud.",
  "websiteUrl": "https://clickhouse.com",
  "iconSite": "https://clickhouse.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "clickhouse.com",
  "category": "Data",
  "install": {
   "kind": "remote",
   "url": "https://mcp.clickhouse.cloud/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.posthog/mcp",
  "suggestedName": "posthog",
  "title": "PostHog",
  "description": "Query analytics, manage feature flags and experiments, and investigate errors in PostHog.",
  "websiteUrl": "https://posthog.com/docs/model-context-protocol",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "posthog.com",
  "category": "Monitoring",
  "iconSite": "https://posthog.com/docs/model-context-protocol",
  "install": {
   "kind": "remote",
   "url": "https://mcp.posthog.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.upstash/context7",
  "suggestedName": "context7",
  "title": "Context7",
  "description": "Up-to-date docs for AI agents",
  "websiteUrl": "https://context7.com",
  "version": "4.9.20",
  "official": true,
  "ownDomain": false,
  "publisher": "upstash",
  "category": "Web and docs",
  "iconSite": "https://context7.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.context7.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "API key for authentication. Accepts \"Bearer <key>\" or the raw key.",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.ChromeDevTools/chrome-devtools-mcp",
  "suggestedName": "chrome-devtools",
  "title": "Chrome DevTools",
  "description": "MCP server for Chrome DevTools",
  "version": "1.17.0",
  "official": true,
  "ownDomain": false,
  "publisher": "ChromeDevTools",
  "category": "Web and docs",
  "iconSite": "https://github.com/ChromeDevTools",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "chrome-devtools-mcp@1.17.0"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "com.railway/mcp",
  "suggestedName": "railway",
  "title": "Railway",
  "description": "Develop, manage, and debug Railway projects, services, and deployments from within agents.",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "railway.com",
  "category": "Deploy",
  "iconSite": "https://mcp.railway.com/",
  "install": {
   "kind": "remote",
   "url": "https://mcp.railway.com/",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/render",
  "suggestedName": "render",
  "title": "Render",
  "description": "Services, databases, deploys, logs, and metrics.",
  "websiteUrl": "https://render.com",
  "iconSite": "https://render.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "render.com",
  "category": "Deploy",
  "install": {
   "kind": "remote",
   "url": "https://mcp.render.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "A Render API key. Format: Bearer {api_key}",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "plugboard/netlify",
  "suggestedName": "netlify",
  "title": "Netlify",
  "description": "Sites, deploys, and their settings.",
  "websiteUrl": "https://www.netlify.com",
  "iconSite": "https://www.netlify.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "netlify.com",
  "category": "Deploy",
  "install": {
   "kind": "remote",
   "url": "https://netlify-mcp.netlify.app/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.gitlab/mcp",
  "suggestedName": "gitlab",
  "title": "GitLab",
  "description": "Official GitLab MCP Server",
  "version": "0.0.1",
  "official": true,
  "ownDomain": true,
  "publisher": "gitlab.com",
  "category": "Code",
  "iconSite": "https://gitlab.com/api/v4/mcp",
  "install": {
   "kind": "remote",
   "url": "https://gitlab.com/api/v4/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.circleci/mcp",
  "suggestedName": "circleci",
  "title": "CircleCI",
  "description": "CircleCI's MCP server: inspect projects, runs, workflows, jobs, logs, tests, and artifacts.",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "circleci.com",
  "category": "Code",
  "iconSite": "https://mcp.circleci.com/v1/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.circleci.com/v1/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "OAuth 2.0 Bearer token",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.buildkite/buildkite-mcp-server",
  "suggestedName": "buildkite",
  "title": "Buildkite",
  "description": "MCP server exposing Buildkite API data (pipelines, builds, jobs, tests) to AI tooling and editors.",
  "version": "1.45.0",
  "official": true,
  "ownDomain": false,
  "publisher": "buildkite",
  "category": "Code",
  "iconSite": "https://github.com/buildkite",
  "install": {
   "kind": "remote",
   "url": "https://mcp.buildkite.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/semgrep",
  "suggestedName": "semgrep",
  "title": "Semgrep",
  "description": "Scan code for security problems, and read what was found.",
  "websiteUrl": "https://semgrep.dev",
  "iconSite": "https://semgrep.dev",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "semgrep.dev",
  "category": "Code",
  "install": {
   "kind": "remote",
   "url": "https://mcp.semgrep.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.postman/postman-mcp-server",
  "suggestedName": "postman",
  "title": "Postman",
  "description": "Give your AI agents trusted access to the full Postman platform.",
  "websiteUrl": "https://www.postman.com/product/mcp-server/",
  "version": "2.15.0",
  "official": true,
  "ownDomain": true,
  "publisher": "postman.com",
  "category": "Code",
  "iconSite": "https://www.postman.com/product/mcp-server/",
  "install": {
   "kind": "remote",
   "url": "https://mcp.postman.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "A Bearer token and a valid Postman API key for authentication.",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "com.planetscale/mcp",
  "suggestedName": "planetscale",
  "title": "PlanetScale",
  "description": "Connect to PlanetScale databases, branches, schema, query insights, and execute SQL.",
  "websiteUrl": "https://planetscale.com/docs/mcp-server",
  "version": "0.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "planetscale.com",
  "category": "Data",
  "iconSite": "https://planetscale.com/docs/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.pscale.dev/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.prisma/mcp",
  "suggestedName": "prisma",
  "title": "Prisma",
  "description": "Manage Prisma Postgres and existing Prisma Compute apps. Requires sign-in; does not upload code.",
  "websiteUrl": "https://www.prisma.io/docs/ai/tools/mcp-server",
  "version": "1.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "prisma.io",
  "category": "Data",
  "iconSite": "https://www.prisma.io/docs/ai/tools/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.prisma.io/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Optional. Clients with MCP OAuth sign in with a Prisma account at auth.prisma.io instead.",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.mongodb-js/mongodb-mcp-server",
  "suggestedName": "mongodb",
  "title": "MongoDB",
  "description": "Official MongoDB MCP server: let AI agents search and manage databases and the Atlas data platform",
  "version": "3.6.0",
  "official": true,
  "ownDomain": false,
  "publisher": "mongodb-js",
  "category": "Data",
  "iconSite": "https://github.com/mongodb-js",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "mongodb-mcp-server@3.6.0"
   ],
   "inputs": [
    {
     "name": "MDB_MCP_AGGREGATION_COUNT_MAX_TIME_MS_CAP",
     "kind": "env",
     "description": "Deprecated. Use `aggregationCountTimeoutMs` instead.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_AGGREGATION_COUNT_TIMEOUT_MS",
     "kind": "env",
     "description": "The maximum time in milliseconds for the count phase of aggregation operations. This is used to limit the time spent counting documents when determining if results were capped.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_ALLOW_REQUEST_OVERRIDES",
     "kind": "env",
     "description": "When set to true, allows configuration values to be overridden via request headers and query parameters.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_API_CLIENT_ID",
     "kind": "env",
     "description": "Atlas API client ID for authentication. Required for running Atlas tools.",
     "required": false,
     "secret": true
    },
    {
     "name": "MDB_MCP_API_CLIENT_SECRET",
     "kind": "env",
     "description": "Atlas API client secret for authentication. Required for running Atlas tools.",
     "required": false,
     "secret": true
    },
    {
     "name": "MDB_MCP_ASSISTANT_BASE_URL",
     "kind": "env",
     "description": "Base URL for the MongoDB Assistant API.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_ATLAS_CLUSTER_LOG_MAX_SCAN_BYTES",
     "kind": "env",
     "description": "Maximum number of decompressed bytes the atlas-get-cluster-logs tool scans per call. Logs are streamed rather than held in memory, so this bounds CPU time and network transfer, not memory.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_ATLAS_TEMPORARY_DATABASE_USER_LIFETIME_MS",
     "kind": "env",
     "description": "Time in milliseconds that temporary database users created when connecting to MongoDB Atlas clusters will remain active before being automatically deleted.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_CONFIRMATION_REQUIRED_TOOLS",
     "kind": "env",
     "description": "Comma separated values of tool names that require user confirmation before execution. Requires the client to support elicitation.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_CONNECTION_CONNECT_TIMEOUT_MS",
     "kind": "env",
     "description": "Milliseconds a MongoDB connection may stay in the 'connecting' state (e.g. an in-progress OIDC flow) before it is closed. Bounds a dial that never settles so it cannot pin a connection indefinitely. Kept separate from connectionIdleTimeoutMs so lowering the idle timeout does not abort legitimate multi-minute auth flows. Set to 0 to disable; must not be negative. App-level setting, enforced by the shared reaper, so it cannot be overridden per request.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_CONNECTION_IDLE_TIMEOUT_MS",
     "kind": "env",
     "description": "Milliseconds a MongoDB connection may stay unused (no tool call touching it) before it is closed to release the underlying connection pool and its server-side state. Applied per connection regardless of its connection scope; the preconfigured connection is excluded, and the reaper runs on this cadence. Set to 0 to disable reaping; must not be negative.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_CONNECTION_SCOPE",
     "kind": "env",
     "description": "Visibility scope for MongoDB connections created at runtime. With 'session' (the default), each MCP session only sees the connections it created (plus the shared 'preconfigured' one) and they are closed when the session ends. With 'global', connections are shared across all sessions and survive session rotation. Deprecated: the MCP protocol is moving to sessionless, so this option will soon be removed and the connection scope will default to 'global'. For shared-server use cases, use the Atlas-Managed MCP server or build an authenticated library using the @mongodb-js/mcp-cli package. Note: on the sessionless (2026-07-28) HTTP path, a request without an mcp-session-id falls back to the shared ('global') scope so it can still persist connections across requests; the legacy sessionful path always carries a server-issued session.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_CONNECTION_STRING",
     "kind": "env",
     "description": "MongoDB connection string for direct database connections, exposed under the connectionId \"preconfigured\". Optional, if not set, you'll need to call the connect tool before interacting with MongoDB data. Deprecated: prefer the \"preconfigured\" entry of connectionStrings.",
     "required": false,
     "secret": true
    },
    {
     "name": "MDB_MCP_CONNECTION_STRINGS",
     "kind": "env",
     "description": "MongoDB connection strings keyed by name, as a JSON object (e.g. {\"preconfigured\": \"mongodb://...\", \"analytics\": \"mongodb://...\"}). Each name becomes a connectionId that the MongoDB tools can use directly, so one server can reach several deployments. Connections are opened on first use. Environment variable or config file only.",
     "required": false,
     "secret": true
    },
    {
     "name": "MDB_MCP_DANGEROUS_HOST_BINDING",
     "kind": "env",
     "description": "When set to true, allows binding the HTTP server (and monitoring server) to a non-loopback host such as 0.0.0.0, a LAN IP, or an empty host (all interfaces). Binding to a non-loopback host exposes the server to the entire network and can allow unauthorized access. Off by default: the server refuses to start on a non-loopback host unless this is true.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_DISABLE_SERVER_SIDE_JS",
     "kind": "env",
     "description": "When set to true, disallows the use of server-side JavaScript operators (such as $where, $function, and $accumulator) in query filters and aggregation pipelines.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_DISABLE_UNTRUSTED_DATA_WARNING",
     "kind": "env",
     "description": "When set to true, tool responses include potentially untrusted data (such as documents or query results) as-is, without wrapping it in delimiters and a prompt-injection warning.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_DISABLED_TOOLS",
     "kind": "env",
     "description": "Comma separated values of tool names, operation types, and/or categories of tools that will be disabled.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_DRY_RUN",
     "kind": "env",
     "description": "When true, runs the server in dry mode: dumps configuration and enabled tools, then exits without starting the server.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_ELICITATION_TIMEOUT_MS",
     "kind": "env",
     "description": "Time in milliseconds the user has to respond to an elicitation request (such as a tool confirmation prompt) before it fails.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_EVICTION_IDLE_GRACE_M_S",
     "kind": "env",
     "description": "How long a session must be idle before it becomes eligible for least-recently-used eviction when the HTTP transport is at its maxSessions cap (only used when transport is 'http'). Swept back to idleTimeoutMs when larger.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_EXPORT_CLEANUP_INTERVAL_MS",
     "kind": "env",
     "description": "Time in milliseconds between export cleanup cycles that remove expired export files.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_EXPORT_TIMEOUT_MS",
     "kind": "env",
     "description": "Time in milliseconds after which an export is considered expired and eligible for cleanup. It is also used as the server-side time limit (maxTimeMS) for the export tool's find and aggregate cursors, overriding `timeoutMs` for exports.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_EXPORTS_PATH",
     "kind": "env",
     "description": "Folder to store exported data files.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_EXTERNALLY_MANAGED_SESSIONS",
     "kind": "env",
     "description": "When true, the 2025-era HTTP transport accepts a session ID supplied externally through the 'mcp-session-id' header. When an external ID is supplied, the initialization request is optional, and an implicitly re-initialized session restores the client's previously negotiated capabilities from the session store.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HEALTH_CHECK_HOST",
     "kind": "env",
     "description": "Deprecated. Use `monitoringServerHost` instead. Host address to bind the healthCheck HTTP server to (only used when transport is 'http'). If provided, `healthCheckPort` must also be set.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HEALTH_CHECK_PORT",
     "kind": "env",
     "description": "Deprecated. Use `monitoringServerPort` instead. Port number for the healthCheck HTTP server (only used when transport is 'http'). If provided, `healthCheckHost` must also be set.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HTTP_BODY_LIMIT",
     "kind": "env",
     "description": "Maximum size of the HTTP request body in bytes (only used when transport is 'http'). This value is passed as the optional limit parameter to the Express.js json() middleware.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HTTP_HEADERS",
     "kind": "env",
     "description": "Header that the HTTP server will validate when making requests (only used when transport is 'http').",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HTTP_HOST",
     "kind": "env",
     "description": "Host address to bind the HTTP server to (only used when transport is 'http').",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HTTP_PORT",
     "kind": "env",
     "description": "Port number for the HTTP server (only used when transport is 'http'). Use 0 for a random port.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_HTTP_RESPONSE_TYPE",
     "kind": "env",
     "description": "The HTTP response type for tool responses: 'sse' for Server-Sent Events, 'json' for standard JSON responses.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_IDLE_TIMEOUT_MS",
     "kind": "env",
     "description": "Idle timeout for a client to disconnect (only applies to http transport).",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_INDEX_CHECK",
     "kind": "env",
     "description": "When set to true, enforces that query operations must use an index, rejecting queries that perform a collection scan.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_LOG_PATH",
     "kind": "env",
     "description": "Folder to store logs.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_LOGGERS",
     "kind": "env",
     "description": "Comma separated values of logger types.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MAX_ACTIVE_CONNECTIONS",
     "kind": "env",
     "description": "Maximum number of MongoDB connections a single scope (an MCP session by default, see connectionScope) can hold open. When exceeded, the scope's least-recently-used connection is closed and its connectionId revoked. The preconfigured connection does not count towards the limit.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MAX_BYTES_PER_QUERY",
     "kind": "env",
     "description": "The maximum size in bytes for results from a find or aggregate tool call. This serves as an upper bound for the responseBytesLimit parameter in those tools.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MAX_DOCUMENTS_PER_QUERY",
     "kind": "env",
     "description": "The maximum number of documents that can be returned by a find or aggregate tool call. For the find tool, the effective limit will be the smaller of this value and the tool's limit parameter.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MAX_SESSIONS",
     "kind": "env",
     "description": "Maximum number of concurrent sessions the HTTP transport will hold in memory (only used when transport is 'http'). Each session holds a full server instance, transport, and timers, so choose a value based on your deployment's available memory; the default is a conservative safety net rather than a recommended production value.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MAX_TIME_M_S",
     "kind": "env",
     "description": "Deprecated. Use `timeoutMs` instead. The maximum time in milliseconds that operations are allowed to run on the MongoDB server.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MCP_CLIENT_LOG_LEVEL",
     "kind": "env",
     "description": "Minimum severity level for log messages forwarded to the MCP client.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MONITORING_SERVER_FEATURES",
     "kind": "env",
     "description": "Features to expose on the monitoring server: health-check, metrics, and process-metrics. process-metrics exposes /metrics with Node.js process metrics (only used when transport is 'http' and monitoringServerHost/monitoringServerPort are set).",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MONITORING_SERVER_HOST",
     "kind": "env",
     "description": "Host address to bind the monitoring HTTP server to (only used when transport is 'http'). If provided, `monitoringServerPort` must also be set.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_MONITORING_SERVER_PORT",
     "kind": "env",
     "description": "Port number for the monitoring HTTP server (only used when transport is 'http'). If provided, `monitoringServerHost` must also be set.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_NOTIFICATION_TIMEOUT_MS",
     "kind": "env",
     "description": "Notification timeout for a client to be aware of disconnect (only applies to http transport).",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_PREVIEW_FEATURES",
     "kind": "env",
     "description": "Comma separated values of preview features that are enabled.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_QUERY_COUNT_MAX_TIME_MS_CAP",
     "kind": "env",
     "description": "Deprecated. Use `queryCountTimeoutMs` instead.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_QUERY_COUNT_TIMEOUT_MS",
     "kind": "env",
     "description": "The maximum time in milliseconds for the count phase of find operations. This is used to limit the time spent counting documents when determining if results were capped.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_READ_ONLY",
     "kind": "env",
     "description": "When set to true, only allows read, connect, and metadata operation types, disabling create/update/delete operations.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_READ_PREFERENCE",
     "kind": "env",
     "description": "The read preference used for MongoDB connections. Defaults to 'secondaryPreferred' when unset. A readPreference set in the connection string takes precedence.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_TELEMETRY",
     "kind": "env",
     "description": "When set to disabled, disables telemetry collection.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_TIMEOUT_MS",
     "kind": "env",
     "description": "The maximum time in milliseconds that MongoDB operations run by tools are allowed to execute on the server, applied as the operation's maxTimeMS. It does not bound server selection or network time. Defaults to 120000 (2 minutes) when unset; set to 0 to disable.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_TRANSPORT",
     "kind": "env",
     "description": "Either 'stdio' or 'http'.",
     "required": false,
     "secret": false
    },
    {
     "name": "MDB_MCP_VOYAGE_API_KEY",
     "kind": "env",
     "description": "API key for Voyage AI embeddings service (required for creating Atlas Local deployments with auto-embed vector search capabilities).",
     "required": false,
     "secret": true
    },
    {
     "name": "MDB_MCP_WRITE_CONCERN",
     "kind": "env",
     "description": "The write concern 'w' value used for MongoDB connections: 'majority' or the number of members (at least 1) that must acknowledge a write. Defaults to 'majority' when unset. A 'w' set in the connection string takes precedence.",
     "required": false,
     "secret": false
    }
   ]
  }
 },
 {
  "registryName": "io.github.redis/mcp-redis",
  "suggestedName": "redis",
  "title": "Redis",
  "description": "Natural language interface designed for agentic applications to manage and search data in Redis.",
  "version": "0.5.1",
  "official": true,
  "ownDomain": false,
  "publisher": "redis",
  "category": "Data",
  "iconSite": "https://github.com/redis",
  "install": {
   "kind": "package",
   "registryType": "pypi",
   "command": [
    "uvx",
    "redis-mcp-server==0.5.1"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "com.airtable/mcp",
  "suggestedName": "airtable",
  "title": "Airtable",
  "description": "Official Airtable MCP server — database and operations layer for agents.",
  "version": "0.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "airtable.com",
  "category": "Data",
  "iconSite": "https://mcp.airtable.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.airtable.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.grafana/mcp-grafana",
  "suggestedName": "grafana",
  "title": "Grafana",
  "description": "An MCP server giving access to Grafana dashboards, data and more.",
  "websiteUrl": "https://grafana.com/docs/grafana/latest/developer-resources/mcp/",
  "version": "v2.10.0",
  "official": true,
  "ownDomain": false,
  "publisher": "grafana",
  "category": "Monitoring",
  "iconSite": "https://grafana.com/docs/grafana/latest/developer-resources/mcp/",
  "install": {
   "kind": "remote",
   "url": "https://mcp.grafana.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "X-Grafana-URL",
     "kind": "header",
     "description": "URL of your Grafana Cloud instance",
     "required": false,
     "secret": false
    }
   ]
  }
 },
 {
  "registryName": "io.github.PagerDuty/pagerduty-mcp",
  "suggestedName": "pagerduty",
  "title": "PagerDuty",
  "description": "PagerDuty's official hosted MCP server: incidents, on-call, services, schedules and more.",
  "websiteUrl": "https://docs.pagerduty.com/ai-automation/advance/pagerduty-mcp-server",
  "version": "1.0.0",
  "official": true,
  "ownDomain": false,
  "publisher": "PagerDuty",
  "category": "Monitoring",
  "iconSite": "https://docs.pagerduty.com/ai-automation/advance/pagerduty-mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.pagerduty.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.honeycomb/mcp",
  "suggestedName": "honeycomb",
  "title": "Honeycomb",
  "description": "Query Honeycomb observability data: traces, events, metrics, SLOs, triggers, and boards.",
  "websiteUrl": "https://docs.honeycomb.io/integrations/mcp",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "honeycomb.io",
  "category": "Monitoring",
  "iconSite": "https://docs.honeycomb.io/integrations/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.honeycomb.io/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.newrelic/mcp-server",
  "suggestedName": "newrelic",
  "title": "New Relic",
  "description": "Access New Relic observability data through MCP - query metrics, logs, traces, entities, and more",
  "version": "0.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "newrelic.com",
  "category": "Monitoring",
  "iconSite": "https://mcp.newrelic.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.newrelic.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "api-key",
     "kind": "header",
     "description": "New Relic API Key (User Key starting with NRAK-)",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "com.amplitude/mcp-server",
  "suggestedName": "amplitude",
  "title": "Amplitude",
  "description": "Search, access, and get insights on your Amplitude data",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "amplitude.com",
  "category": "Monitoring",
  "iconSite": "https://mcp.amplitude.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.amplitude.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/clickup",
  "suggestedName": "clickup",
  "title": "ClickUp",
  "description": "Tasks, lists, docs, and time tracking.",
  "websiteUrl": "https://clickup.com",
  "iconSite": "https://clickup.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "clickup.com",
  "category": "Work",
  "install": {
   "kind": "remote",
   "url": "https://mcp.clickup.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.monday/monday.com",
  "suggestedName": "monday",
  "title": "monday.com",
  "description": "MCP server for monday.com integration.",
  "version": "0.0.1",
  "official": true,
  "ownDomain": true,
  "publisher": "monday.com",
  "category": "Work",
  "iconSite": "https://mcp.monday.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.monday.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "monday.com API token (format: 'Bearer your_token_here' or just 'your_token_here')",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "net.todoist/mcp",
  "suggestedName": "todoist",
  "title": "Todoist",
  "description": "Official Todoist MCP server. Manage tasks and projects. Hosted, no API key needed.",
  "websiteUrl": "https://www.todoist.com/help/todoist/todoist-and-ai/connect-todoist-to-an-ai-assistant-xMSzFfHng",
  "version": "26.4.0",
  "official": true,
  "ownDomain": true,
  "publisher": "todoist.net",
  "category": "Work",
  "iconSite": "https://www.todoist.com/help/todoist/todoist-and-ai/connect-todoist-to-an-ai-assistant-xMSzFfHng",
  "install": {
   "kind": "remote",
   "url": "https://ai.todoist.net/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/granola",
  "suggestedName": "granola",
  "title": "Granola",
  "description": "Search and read your meeting notes.",
  "websiteUrl": "https://www.granola.ai",
  "iconSite": "https://www.granola.ai",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "granola.ai",
  "category": "Work",
  "install": {
   "kind": "remote",
   "url": "https://mcp.granola.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/calendly",
  "suggestedName": "calendly",
  "title": "Calendly",
  "description": "Event types, availability, and scheduled meetings.",
  "websiteUrl": "https://calendly.com",
  "iconSite": "https://calendly.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "calendly.com",
  "category": "Work",
  "install": {
   "kind": "remote",
   "url": "https://mcp.calendly.com",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.zapier/mcp",
  "suggestedName": "zapier",
  "title": "Zapier",
  "description": "Automate workflows across 10,000+ apps. Run one-off actions or build automations with triggers.",
  "websiteUrl": "https://docs.zapier.com/mcp/home",
  "version": "1.0.2",
  "official": true,
  "ownDomain": false,
  "publisher": "zapier.com",
  "category": "Work",
  "iconSite": "https://docs.zapier.com/mcp/home",
  "install": {
   "kind": "remote",
   "url": "https://mcp.zapier.com/api/v1/connect",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.canva.mcp/mcp",
  "suggestedName": "canva",
  "title": "Canva",
  "description": "Create, search, edit, and export designs and assets from Canva.",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "canva.com",
  "category": "Design",
  "iconSite": "https://mcp.canva.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.canva.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.miroapp/mcp-server",
  "suggestedName": "miro",
  "title": "Miro",
  "description": "Official Miro MCP server - Supports context to code and creating diagrams, docs, and data tables.",
  "version": "1.0.2",
  "official": true,
  "ownDomain": false,
  "publisher": "miroapp",
  "category": "Design",
  "iconSite": "https://github.com/miroapp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.miro.com/",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.webflow/mcp",
  "suggestedName": "webflow",
  "title": "Webflow",
  "description": "AI-powered design and management for Webflow Sites",
  "version": "2.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "webflow.com",
  "category": "Design",
  "iconSite": "https://mcp.webflow.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.webflow.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/framer",
  "suggestedName": "framer",
  "title": "Framer",
  "description": "Read and change your Framer projects.",
  "websiteUrl": "https://www.framer.com",
  "iconSite": "https://www.framer.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "framer.com",
  "category": "Design",
  "install": {
   "kind": "remote",
   "url": "https://mcp.framer.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/gamma",
  "suggestedName": "gamma",
  "title": "Gamma",
  "description": "Make presentations, documents, and web pages.",
  "websiteUrl": "https://gamma.app",
  "iconSite": "https://gamma.app",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "gamma.app",
  "category": "Design",
  "install": {
   "kind": "remote",
   "url": "https://mcp.gamma.app/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.sanity.www/mcp",
  "suggestedName": "sanity",
  "title": "Sanity",
  "description": "Gives AI agents direct access to your Sanity projects and guidance for working with them",
  "websiteUrl": "https://www.sanity.io/docs/ai/mcp-server",
  "version": "2.54.1",
  "official": true,
  "ownDomain": true,
  "publisher": "sanity.io",
  "category": "Web and docs",
  "iconSite": "https://www.sanity.io/docs/ai/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.sanity.io",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.exa/exa",
  "suggestedName": "exa",
  "title": "Exa",
  "description": "Official Exa MCP for web search, content fetching, and multi-step research.",
  "websiteUrl": "https://exa.ai",
  "version": "3.7.0",
  "official": true,
  "ownDomain": true,
  "publisher": "exa.ai",
  "category": "Web and docs",
  "iconSite": "https://exa.ai",
  "install": {
   "kind": "remote",
   "url": "https://mcp.exa.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.firecrawl/firecrawl-mcp-server",
  "suggestedName": "firecrawl",
  "title": "Firecrawl",
  "description": "Search, scrape, and crawl the web, plus Firecrawl Alexandria, our library of everything else.",
  "version": "3.47.0",
  "official": true,
  "ownDomain": false,
  "publisher": "firecrawl",
  "category": "Web and docs",
  "iconSite": "https://github.com/firecrawl",
  "install": {
   "kind": "remote",
   "url": "https://mcp.firecrawl.dev/v2/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Optional. Bearer <FIRECRAWL_API_KEY>. Get a key at https://firecrawl.dev/app/api-keys",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.brave/brave-search-mcp-server",
  "suggestedName": "brave-search",
  "title": "Brave Search",
  "description": "Brave Search MCP Server: web results, images, videos, rich results, AI summaries, and more.",
  "version": "2.2.0",
  "official": true,
  "ownDomain": false,
  "publisher": "brave",
  "category": "Web and docs",
  "iconSite": "https://github.com/brave",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@brave/brave-search-mcp-server@2.2.0"
   ],
   "inputs": [
    {
     "name": "BRAVE_API_KEY",
     "kind": "env",
     "description": "Your API key for the service",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.tavily-ai/tavily-mcp",
  "suggestedName": "tavily",
  "title": "Tavily",
  "description": "MCP server for advanced web search using Tavily",
  "version": "0.2.15",
  "official": true,
  "ownDomain": false,
  "publisher": "tavily-ai",
  "category": "Web and docs",
  "iconSite": "https://github.com/tavily-ai",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "tavily-mcp@0.2.15"
   ],
   "inputs": [
    {
     "name": "TAVILY_API_KEY",
     "kind": "env",
     "description": "Your Tavily API key from tavily.com",
     "required": true,
     "secret": true
    },
    {
     "name": "DEFAULT_PARAMETERS",
     "kind": "env",
     "description": "JSON string with default search parameters (e.g., {\"include_images\": true, \"max_results\": 15})",
     "required": false,
     "secret": false
    }
   ]
  }
 },
 {
  "registryName": "io.github.browserbase/mcp-server-browserbase",
  "suggestedName": "browserbase",
  "title": "Browserbase",
  "description": "MCP server for AI web browser automation using Browserbase and Stagehand",
  "version": "2.1.1",
  "official": true,
  "ownDomain": false,
  "publisher": "browserbase",
  "category": "Web and docs",
  "iconSite": "https://github.com/browserbase",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@browserbasehq/mcp-server-browserbase@2.1.1"
   ],
   "inputs": [
    {
     "name": "BROWSERBASE_API_KEY",
     "kind": "env",
     "description": "Your Browserbase API key",
     "required": true,
     "secret": true
    },
    {
     "name": "BROWSERBASE_PROJECT_ID",
     "kind": "env",
     "description": "Your Browserbase Project ID",
     "required": true,
     "secret": false
    },
    {
     "name": "GEMINI_API_KEY",
     "kind": "env",
     "description": "Your Gemini API key (default model)",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "com.apify/apify-mcp-server",
  "suggestedName": "apify",
  "title": "Apify",
  "description": "Extract data from any website with thousands of scrapers, crawlers, and automations on Apify Store ⚡",
  "websiteUrl": "https://mcp.apify.com",
  "version": "0.25.3",
  "official": true,
  "ownDomain": true,
  "publisher": "apify.com",
  "category": "Web and docs",
  "iconSite": "https://mcp.apify.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.apify.com/",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Apify API token, for example 'Bearer <apify-api-token>'. An account with a subscription is the recommended way to authenticate. Agents without an account can instead buy a prepaid, spend-capped token with agentic payments (x402, MPP, or Skyfire) at https://agi.apify.com.",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "plugboard/deepwiki",
  "suggestedName": "deepwiki",
  "title": "DeepWiki",
  "description": "Ask about any public GitHub repository. No account needed.",
  "websiteUrl": "https://deepwiki.com",
  "iconSite": "https://deepwiki.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "deepwiki.com",
  "category": "Web and docs",
  "install": {
   "kind": "remote",
   "url": "https://mcp.deepwiki.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/microsoft-learn",
  "suggestedName": "microsoft-learn",
  "title": "Microsoft Learn",
  "description": "Search Microsoft’s and Azure’s documentation. No account needed.",
  "websiteUrl": "https://learn.microsoft.com",
  "iconSite": "https://learn.microsoft.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "microsoft.com",
  "category": "Web and docs",
  "install": {
   "kind": "remote",
   "url": "https://learn.microsoft.com/api/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/aws-knowledge",
  "suggestedName": "aws-knowledge",
  "title": "AWS Knowledge",
  "description": "Search AWS’s documentation, guides, and what’s new. No account needed.",
  "websiteUrl": "https://aws.amazon.com",
  "iconSite": "https://aws.amazon.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "amazon.com",
  "category": "Web and docs",
  "install": {
   "kind": "remote",
   "url": "https://knowledge-mcp.global.api.aws",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "co.huggingface/hf-mcp-server",
  "suggestedName": "huggingface",
  "title": "Hugging Face",
  "description": "Connect to Hugging Face Hub and thousands of Gradio AI Applications",
  "version": "0.2.33",
  "official": true,
  "ownDomain": true,
  "publisher": "huggingface.co",
  "category": "AI",
  "iconSite": "https://huggingface.co/mcp?login",
  "install": {
   "kind": "remote",
   "url": "https://huggingface.co/mcp?login",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.elevenlabs/mcp",
  "suggestedName": "elevenlabs",
  "title": "ElevenLabs",
  "description": "Manage ElevenLabs voice agents and generate speech, music, sound effects, images, and video.",
  "websiteUrl": "https://elevenlabs.io/mcp",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "elevenlabs.io",
  "category": "AI",
  "iconSite": "https://elevenlabs.io/mcp",
  "install": {
   "kind": "remote",
   "url": "https://api.us.elevenlabs.io/v1/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.deepl/deepl",
  "suggestedName": "deepl",
  "title": "DeepL",
  "description": "Translate, rephrase, and correct text with DeepL",
  "websiteUrl": "https://developers.deepl.com/docs/mcp",
  "version": "2.18.3",
  "official": true,
  "ownDomain": true,
  "publisher": "deepl.com",
  "category": "AI",
  "iconSite": "https://developers.deepl.com/docs/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.deepl.com/v1/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.perplexity/mcp-server",
  "suggestedName": "perplexity",
  "title": "Perplexity",
  "description": "Real-time web search, reasoning, and research through Perplexity's API",
  "version": "1.5.0",
  "official": true,
  "ownDomain": false,
  "publisher": "perplexity.ai",
  "category": "AI",
  "iconSite": "https://perplexity.ai",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@perplexity-ai/mcp-server@1.5.0"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "com.clerk/mcp",
  "suggestedName": "clerk",
  "title": "Clerk",
  "description": "Manage Clerk applications, users, and production domains, and get Clerk SDK code snippets.",
  "websiteUrl": "https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "clerk.com",
  "category": "Code",
  "iconSite": "https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.clerk.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/intercom",
  "suggestedName": "intercom",
  "title": "Intercom",
  "description": "Conversations, contacts, and help articles.",
  "websiteUrl": "https://www.intercom.com",
  "iconSite": "https://www.intercom.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "intercom.com",
  "category": "Customers",
  "install": {
   "kind": "remote",
   "url": "https://mcp.intercom.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/attio",
  "suggestedName": "attio",
  "title": "Attio",
  "description": "Companies, people, deals, and notes in your CRM.",
  "websiteUrl": "https://attio.com",
  "iconSite": "https://attio.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "attio.com",
  "category": "Customers",
  "install": {
   "kind": "remote",
   "url": "https://mcp.attio.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/pipedrive",
  "suggestedName": "pipedrive",
  "title": "Pipedrive",
  "description": "Deals, contacts, and activities in your CRM.",
  "websiteUrl": "https://www.pipedrive.com",
  "iconSite": "https://www.pipedrive.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "pipedrive.com",
  "category": "Customers",
  "install": {
   "kind": "remote",
   "url": "https://mcp.pipedrive.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.resend/mcp",
  "suggestedName": "resend",
  "title": "Resend",
  "description": "Send and receive emails, and manage contacts, broadcasts, templates, domains, and webhooks.",
  "websiteUrl": "https://resend.com/docs/mcp-server",
  "version": "1.3.0",
  "official": true,
  "ownDomain": true,
  "publisher": "resend.com",
  "category": "Customers",
  "iconSite": "https://resend.com/docs/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.resend.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.paypal.mcp/mcp",
  "suggestedName": "paypal",
  "title": "PayPal",
  "description": "PayPal MCP server provides access to PayPal services and operations for AI assistants",
  "version": "1.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "paypal.com",
  "category": "Money",
  "iconSite": "https://mcp.paypal.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.paypal.com/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "OAuth Bearer token for API authentication (format: Bearer <token>)",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "plugboard/square",
  "suggestedName": "square",
  "title": "Square",
  "description": "Payments, orders, catalog, and customers.",
  "websiteUrl": "https://squareup.com",
  "iconSite": "https://squareup.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "squareup.com",
  "category": "Money",
  "install": {
   "kind": "remote",
   "url": "https://mcp.squareup.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/ramp",
  "suggestedName": "ramp",
  "title": "Ramp",
  "description": "Spending, cards, bills, and reimbursements.",
  "websiteUrl": "https://ramp.com",
  "iconSite": "https://ramp.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "ramp.com",
  "category": "Money",
  "install": {
   "kind": "remote",
   "url": "https://mcp.ramp.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "plugboard/mercury",
  "suggestedName": "mercury",
  "title": "Mercury",
  "description": "Accounts, balances, and transactions.",
  "websiteUrl": "https://mercury.com",
  "iconSite": "https://mercury.com",
  "version": "",
  "official": true,
  "ownDomain": true,
  "publisher": "mercury.com",
  "category": "Money",
  "install": {
   "kind": "remote",
   "url": "https://mcp.mercury.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 }
]
"""#

	private static let searchJSON = #"""
[
 {
  "registryName": "com.supabase/mcp",
  "suggestedName": "supabase",
  "title": "Supabase",
  "description": "MCP server for interacting with the Supabase platform",
  "websiteUrl": "https://supabase.com/mcp",
  "version": "0.23.0",
  "official": true,
  "ownDomain": true,
  "publisher": "supabase.com",
  "category": "Data",
  "iconSite": "https://supabase.com/mcp",
  "install": {
   "kind": "remote",
   "url": "https://mcp.supabase.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  },
  "added": [
   "supabase"
  ]
 },
 {
  "registryName": "com.neon/mcp",
  "suggestedName": "neon",
  "title": "Neon",
  "description": "Official Neon MCP server for managing Neon projects and Lakebase Postgres databases.",
  "websiteUrl": "https://neon.com/docs/ai/neon-mcp-server",
  "version": "2.0.0",
  "official": true,
  "ownDomain": true,
  "publisher": "neon.com",
  "category": "Data",
  "iconSite": "https://neon.com/docs/ai/neon-mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.neon.tech/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Optional Bearer token with a Neon API key.",
     "required": false,
     "secret": true
    },
    {
     "name": "x-read-only",
     "kind": "header",
     "description": "Optional header to enable read-only mode for tool filtering.",
     "required": false,
     "secret": false,
     "default": "false"
    }
   ]
  }
 },
 {
  "registryName": "com.planetscale/mcp",
  "suggestedName": "planetscale",
  "title": "PlanetScale",
  "description": "Connect to PlanetScale databases, branches, schema, query insights, and execute SQL.",
  "websiteUrl": "https://planetscale.com/docs/mcp-server",
  "version": "0.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "planetscale.com",
  "category": "Data",
  "iconSite": "https://planetscale.com/docs/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.pscale.dev/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.prisma/mcp",
  "suggestedName": "prisma",
  "title": "Prisma",
  "description": "Manage Prisma Postgres and existing Prisma Compute apps. Requires sign-in; does not upload code.",
  "websiteUrl": "https://www.prisma.io/docs/ai/tools/mcp-server",
  "version": "1.1.0",
  "official": true,
  "ownDomain": true,
  "publisher": "prisma.io",
  "category": "Data",
  "iconSite": "https://www.prisma.io/docs/ai/tools/mcp-server",
  "install": {
   "kind": "remote",
   "url": "https://mcp.prisma.io/mcp",
   "transport": "streamable-http",
   "inputs": [
    {
     "name": "Authorization",
     "kind": "header",
     "description": "Optional. Clients with MCP OAuth sign in with a Prisma account at auth.prisma.io instead.",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "com.softwarebymiles.tools/postgres-support-window",
  "suggestedName": "softwarebymiles",
  "title": "Postgres Support Window",
  "description": "Check PostgreSQL major and minor support dates through a freeze across six service calendars.",
  "websiteUrl": "https://tools.softwarebymiles.com/postgres/",
  "version": "0.2.0",
  "official": false,
  "ownDomain": true,
  "publisher": "softwarebymiles.com",
  "iconSite": "https://tools.softwarebymiles.com/postgres/",
  "install": {
   "kind": "remote",
   "url": "https://tools.softwarebymiles.com/postgres/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.waystation/postgres",
  "suggestedName": "postgres",
  "title": "Postgres",
  "description": "Connect to your PostgreSQL database to query data and schemas.",
  "version": "0.3.1",
  "official": false,
  "ownDomain": false,
  "publisher": "waystation.ai",
  "iconSite": "https://waystation.ai/postgres/mcp",
  "install": {
   "kind": "remote",
   "url": "https://waystation.ai/postgres/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/postgres-grafana-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Postgres + Grafana Stack Generator",
  "websiteUrl": "https://postgres-grafana-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": false,
  "ownDomain": true,
  "publisher": "getvda.ai",
  "iconSite": "https://postgres-grafana-stack-generator.getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-grafana-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/postgres-minio-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Postgres + MinIO Stack Generator",
  "websiteUrl": "https://postgres-minio-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": false,
  "ownDomain": true,
  "publisher": "getvda.ai",
  "iconSite": "https://postgres-minio-stack-generator.getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-minio-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.mcpstamp.www/postgres-vacuum-bloat-tuner",
  "suggestedName": "mcpstamp",
  "title": "McpStamp PostgreSQL Vacuum and Bloat Tuner MCP",
  "description": "Query PostgreSQL Vacuum and Bloat Tuner MCP over hosted HTTPS with Pro CSV export.",
  "websiteUrl": "https://www.mcpstamp.com/free-servers/postgres-vacuum-bloat-tuner-mcp/",
  "version": "1.0.0",
  "official": false,
  "ownDomain": true,
  "publisher": "mcpstamp.com",
  "iconSite": "https://www.mcpstamp.com/free-servers/postgres-vacuum-bloat-tuner-mcp/",
  "install": {
   "kind": "remote",
   "url": "https://mcp-cluster-84.lipmichal.workers.dev/postgres-vacuum-bloat-tuner-mcp/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.ofershap/postgres",
  "suggestedName": "postgres",
  "title": "Postgres",
  "description": "PostgreSQL MCP — query databases, inspect schemas, explain queries.",
  "version": "1.0.0",
  "official": false,
  "ownDomain": false,
  "publisher": "ofershap",
  "iconSite": "https://github.com/ofershap",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "mcp-pg-server@1.0.0"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "io.github.marcelo-ochoa/postgres",
  "suggestedName": "postgres",
  "title": "Postgres",
  "description": "MCP server for interacting with PostgreSQL databases",
  "version": "1.0.8",
  "official": false,
  "ownDomain": false,
  "publisher": "marcelo-ochoa",
  "iconSite": "https://github.com/marcelo-ochoa",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@marcelo-ochoa/server-postgres@1.0.8"
   ],
   "inputs": [
    {
     "name": "POSTGRES_USER",
     "kind": "env",
     "description": "PostgreSQL user",
     "required": false,
     "secret": false
    },
    {
     "name": "POSTGRES_PASSWORD",
     "kind": "env",
     "description": "PostgreSQL password",
     "required": false,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "capital.hove/read-only-local-postgres-mcp-server",
  "suggestedName": "hove",
  "title": "Hove",
  "description": "MCP server for read-only PostgreSQL database queries in Claude Desktop",
  "websiteUrl": "https://hove.capital",
  "version": "0.1.0",
  "official": false,
  "ownDomain": true,
  "publisher": "hove.capital",
  "iconSite": "https://hove.capital",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@hovecapital/read-only-postgres-mcp-server@0.1.0"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "com.insightfulpipe/postgresql",
  "suggestedName": "postgresql",
  "title": "PostgreSQL MCP by InsightfulPipe",
  "description": "Hosted PostgreSQL MCP server for Claude, ChatGPT and Cursor, with each action switched per account.",
  "websiteUrl": "https://insightfulpipe.com/mcp-servers/postgresql",
  "version": "1.0.0",
  "official": false,
  "ownDomain": false,
  "publisher": "insightfulpipe.com",
  "iconSite": "https://insightfulpipe.com/mcp-servers/postgresql",
  "install": {
   "kind": "remote",
   "url": "https://postgresql.insightfulmcp.com/",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.sadri-dridi/postgres-url-shape",
  "suggestedName": "postgres-url-shape",
  "title": "Postgres URL Shape",
  "description": "Check a Postgres URL shape. Credentials discarded.",
  "version": "1.0.0",
  "official": false,
  "ownDomain": false,
  "publisher": "sadri-dridi",
  "iconSite": "https://github.com/sadri-dridi",
  "install": {
   "kind": "remote",
   "url": "https://agent-observatory-sensor.nolimit-observatory.workers.dev/s/postgres-url-shape/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "directory/pg-aiguide",
  "suggestedName": "pg-aiguide",
  "title": "pg-aiguide",
  "description": "Give your agent Postgres skills and documentation. Helps AI coding tools generate better PostgreSQL code.",
  "websiteUrl": "https://tigerdata.com",
  "iconSite": "https://tigerdata.com",
  "version": "",
  "official": false,
  "ownDomain": true,
  "publisher": "tigerdata.com",
  "listedBy": [
   "Claude"
  ],
  "install": {
   "kind": "remote",
   "url": "https://mcp.tigerdata.com/docs",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.github.AIops-tools/postgres-aiops",
  "suggestedName": "postgres-aiops",
  "title": "Postgres AIops",
  "description": "Governed PostgreSQL DBA ops: slow-query RCA, bloat/vacuum & blocking-lock analysis; 35 MCP tools.",
  "version": "0.13.1",
  "official": false,
  "ownDomain": false,
  "publisher": "AIops-tools",
  "iconSite": "https://github.com/AIops-tools",
  "install": {
   "kind": "package",
   "registryType": "pypi",
   "command": [
    "uvx",
    "postgres-aiops==0.13.1"
   ],
   "inputs": []
  }
 },
 {
  "registryName": "io.github.dockndevai/mcp-postgres",
  "suggestedName": "postgres",
  "title": "Postgres",
  "description": "PostgreSQL schema exploration, read-only SQL & governed changes for AI agents.",
  "version": "0.1.0",
  "official": false,
  "ownDomain": false,
  "publisher": "dockndevai",
  "iconSite": "https://github.com/dockndevai",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@dockndevai/mcp-postgres@0.1.0"
   ],
   "inputs": [
    {
     "name": "POSTGRES_URL",
     "kind": "env",
     "description": "libpq connection string, e.g. postgresql://user:pass@host:5432/db (or use PGHOST/PGUSER/PGPASSWORD/PGDATABASE).",
     "required": true,
     "secret": true
    },
    {
     "name": "POSTGRES_MODE",
     "kind": "env",
     "description": "Access mode: read-only | read-write | admin.",
     "required": false,
     "secret": false
    },
    {
     "name": "POSTGRES_SCHEMA_ALLOWLIST",
     "kind": "env",
     "description": "Comma-separated schemas the agent may touch (empty = all).",
     "required": false,
     "secret": false
    }
   ]
  }
 },
 {
  "registryName": "io.github.sezzlee/postgres",
  "suggestedName": "postgres",
  "title": "Sezzlee PostgreSQL",
  "description": "Explore and query PostgreSQL read-only: catalogue search, schema introspection and bounded queries.",
  "websiteUrl": "https://docs.sezzlee.app/docs/postgres-mcp/quickstart",
  "version": "0.2.1",
  "official": false,
  "ownDomain": false,
  "publisher": "sezzlee",
  "iconSite": "https://docs.sezzlee.app/docs/postgres-mcp/quickstart",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@sezzlee/postgres-mcp@0.2.1"
   ],
   "inputs": [
    {
     "name": "SEZZLEE_POSTGRES_SERVER",
     "kind": "env",
     "description": "Database host",
     "required": true,
     "secret": false
    },
    {
     "name": "SEZZLEE_POSTGRES_PORT",
     "kind": "env",
     "description": "Database port",
     "required": false,
     "secret": false,
     "default": "5432"
    },
    {
     "name": "SEZZLEE_POSTGRES_DATABASE",
     "kind": "env",
     "description": "Database name",
     "required": true,
     "secret": false
    },
    {
     "name": "SEZZLEE_POSTGRES_USER",
     "kind": "env",
     "description": "Login of a read-only principal",
     "required": true,
     "secret": false
    },
    {
     "name": "SEZZLEE_POSTGRES_PASSWORD",
     "kind": "env",
     "description": "Password of that login",
     "required": true,
     "secret": true
    },
    {
     "name": "SEZZLEE_POSTGRES_SSL_MODE",
     "kind": "env",
     "description": "TLS mode",
     "required": false,
     "secret": false,
     "default": "verify-full"
    },
    {
     "name": "SEZZLEE_POSTGRES_CONNECT_TIMEOUT_MS",
     "kind": "env",
     "description": "Connect timeout in milliseconds",
     "required": false,
     "secret": false,
     "default": "30000"
    },
    {
     "name": "SEZZLEE_POSTGRES_QUERY_TIMEOUT_MS",
     "kind": "env",
     "description": "Query timeout in milliseconds",
     "required": false,
     "secret": false,
     "default": "30000"
    }
   ]
  }
 },
 {
  "registryName": "io.github.sparta2025/postgres-mcp",
  "suggestedName": "postgres",
  "title": "Postgres",
  "description": "PostgreSQL MCP server with 15 tools (SQL, EXPLAIN, health, indexes) plus a Gradio UI with LLM chat.",
  "version": "0.4.2",
  "official": false,
  "ownDomain": false,
  "publisher": "sparta2025",
  "iconSite": "https://github.com/sparta2025",
  "install": {
   "kind": "package",
   "registryType": "pypi",
   "command": [
    "uvx",
    "postgres-mcp-pro==0.4.2"
   ],
   "inputs": [
    {
     "name": "DATABASE_URL",
     "kind": "env",
     "description": "PostgreSQL connection URL, e.g. postgresql://user:pass@localhost:5432/dbname",
     "required": true,
     "secret": true
    }
   ]
  }
 },
 {
  "registryName": "io.github.edelciomolina/postgres-mcp",
  "suggestedName": "postgres",
  "title": "Postgres MCP",
  "description": "PostgreSQL MCP wrapper with .env credential mapping, tool selection, and safe read-only defaults.",
  "version": "1.7.0",
  "official": false,
  "ownDomain": false,
  "publisher": "edelciomolina",
  "iconSite": "https://github.com/edelciomolina",
  "install": {
   "kind": "package",
   "registryType": "npm",
   "command": [
    "npx",
    "-y",
    "@edelciomolina/postgres-mcp@1.7.0"
   ],
   "inputs": [
    {
     "name": "MCP_KEY_HOST",
     "kind": "env",
     "description": "Name of the .env variable that holds the database host",
     "required": false,
     "secret": false
    },
    {
     "name": "MCP_KEY_PORT",
     "kind": "env",
     "description": "Name of the .env variable that holds the database port",
     "required": false,
     "secret": false
    },
    {
     "name": "MCP_KEY_NAME",
     "kind": "env",
     "description": "Name of the .env variable that holds the database name",
     "required": false,
     "secret": false
    },
    {
     "name": "MCP_KEY_USER",
     "kind": "env",
     "description": "Name of the .env variable that holds the database user",
     "required": false,
     "secret": false
    },
    {
     "name": "MCP_KEY_PASS",
     "kind": "env",
     "description": "Name of the .env variable that holds the database password",
     "required": false,
     "secret": false
    },
    {
     "name": "MCP_KEY_SSLMODE",
     "kind": "env",
     "description": "Name of the .env variable that holds the SSL mode (e.g. require)",
     "required": false,
     "secret": false
    }
   ]
  }
 }
]
"""#
}
