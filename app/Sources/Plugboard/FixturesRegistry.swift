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
  "registryName": "app.linear/linear",
  "suggestedName": "linear",
  "title": "Linear",
  "description": "Find and manage issues, projects, and documents in your Linear workspace.",
  "websiteUrl": "https://linear.app",
  "version": "1.0.2",
  "official": true,
  "publisher": "linear.app",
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
  "registryName": "io.github.github/github-mcp-server",
  "suggestedName": "github",
  "title": "GitHub",
  "description": "Connect AI assistants to GitHub - manage repos, issues, PRs, and workflows through natural language.",
  "version": "2.4.2",
  "official": false,
  "publisher": "github",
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
  "registryName": "com.notion/mcp",
  "suggestedName": "notion",
  "title": "Notion",
  "description": "Notion's official MCP server: search, read, and update your Notion workspace from AI tools.",
  "version": "1.2.0",
  "official": true,
  "publisher": "notion.com",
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
  "official": false,
  "publisher": "getsentry",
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
  "registryName": "com.stripe/mcp",
  "suggestedName": "stripe",
  "title": "Stripe",
  "description": "MCP server integrating with Stripe - tools for customers, products, payments, and more.",
  "version": "0.2.4",
  "official": true,
  "publisher": "stripe.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.stripe.com",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.supabase/mcp",
  "suggestedName": "supabase",
  "title": "Supabase",
  "description": "MCP server for interacting with the Supabase platform",
  "websiteUrl": "https://supabase.com/mcp",
  "version": "0.23.0",
  "official": true,
  "publisher": "supabase.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.supabase.com/mcp",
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
  "publisher": "cloudflare.com",
  "install": {
   "kind": "remote",
   "url": "https://docs.mcp.cloudflare.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.atlassian/atlassian-mcp-server",
  "suggestedName": "atlassian",
  "title": "Atlassian Rovo MCP Server",
  "description": "Connect to Atlassian Jira, Confluence, Loom, and more to search, create, and manage your work.",
  "websiteUrl": "https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/",
  "version": "2.0.0",
  "official": true,
  "publisher": "atlassian.com",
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
  "title": "Figma MCP Server",
  "description": "The Figma MCP server brings Figma design context directly into your AI workflow.",
  "version": "1.0.3",
  "official": true,
  "publisher": "figma.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.figma.com/mcp",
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
  "publisher": "neon.com",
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
  "registryName": "com.paypal.mcp/mcp",
  "suggestedName": "paypal",
  "title": "Paypal",
  "description": "PayPal MCP server provides access to PayPal services and operations for AI assistants",
  "version": "1.0.0",
  "official": true,
  "publisher": "paypal.com",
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
  "registryName": "com.zapier/mcp",
  "suggestedName": "zapier",
  "title": "Zapier",
  "description": "Automate workflows across 10,000+ apps. Run one-off actions or build automations with triggers.",
  "websiteUrl": "https://docs.zapier.com/mcp/home",
  "version": "1.0.2",
  "official": true,
  "publisher": "zapier.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.zapier.com/api/v1/connect",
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
  "publisher": "huggingface.co",
  "install": {
   "kind": "remote",
   "url": "https://huggingface.co/mcp?login",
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
  "official": false,
  "publisher": "upstash",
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
  "registryName": "ai.exa/exa",
  "suggestedName": "exa",
  "title": "Exa",
  "description": "Official Exa MCP for web search, content fetching, and multi-step research.",
  "websiteUrl": "https://exa.ai",
  "version": "3.7.0",
  "official": true,
  "publisher": "exa.ai",
  "install": {
   "kind": "remote",
   "url": "https://mcp.exa.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.gitlab/mcp",
  "suggestedName": "gitlab",
  "title": "Gitlab",
  "description": "Official GitLab MCP Server",
  "version": "0.0.1",
  "official": true,
  "publisher": "gitlab.com",
  "install": {
   "kind": "remote",
   "url": "https://gitlab.com/api/v4/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.postman/postman-mcp-server",
  "suggestedName": "postman",
  "title": "Postman MCP Server",
  "description": "Give your AI agents trusted access to the full Postman platform.",
  "websiteUrl": "https://www.postman.com/product/mcp-server/",
  "version": "2.15.0",
  "official": true,
  "publisher": "postman.com",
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
  "registryName": "com.webflow/mcp",
  "suggestedName": "webflow",
  "title": "Webflow",
  "description": "AI-powered design and management for Webflow Sites",
  "version": "2.0.0",
  "official": true,
  "publisher": "webflow.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.webflow.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.canva.mcp/mcp",
  "suggestedName": "canva",
  "title": "Canva MCP",
  "description": "Create, search, edit, and export designs and assets from Canva.",
  "version": "1.0.0",
  "official": true,
  "publisher": "canva.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.canva.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "com.monday/monday.com",
  "suggestedName": "monday",
  "title": "Monday",
  "description": "MCP server for monday.com integration.",
  "version": "0.0.1",
  "official": true,
  "publisher": "monday.com",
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
  "registryName": "com.airtable/mcp",
  "suggestedName": "airtable",
  "title": "Airtable",
  "description": "Official Airtable MCP server — database and operations layer for agents.",
  "version": "0.1.0",
  "official": true,
  "publisher": "airtable.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp.airtable.com/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "io.prisma/mcp",
  "suggestedName": "prisma",
  "title": "Prisma Postgres and Prisma Compute",
  "description": "Manage Prisma Postgres and existing Prisma Compute apps. Requires sign-in; does not upload code.",
  "websiteUrl": "https://www.prisma.io/docs/ai/tools/mcp-server",
  "version": "1.1.0",
  "official": true,
  "publisher": "prisma.io",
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
  "registryName": "io.sanity.www/mcp",
  "suggestedName": "sanity",
  "title": "Sanity",
  "description": "Gives AI agents direct access to your Sanity projects and guidance for working with them",
  "websiteUrl": "https://www.sanity.io/docs/ai/mcp-server",
  "version": "2.54.1",
  "official": true,
  "publisher": "sanity.io",
  "install": {
   "kind": "remote",
   "url": "https://mcp.sanity.io",
   "transport": "streamable-http",
   "inputs": []
  }
 }
]
"""#

	private static let searchJSON = #"""
[
 {
  "registryName": "com.softwarebymiles.tools/postgres-support-window",
  "suggestedName": "softwarebymiles",
  "title": "Postgres Support Window",
  "description": "Check PostgreSQL major and minor support dates through a freeze across six service calendars.",
  "websiteUrl": "https://tools.softwarebymiles.com/postgres/",
  "version": "0.2.0",
  "official": true,
  "publisher": "softwarebymiles.com",
  "install": {
   "kind": "remote",
   "url": "https://tools.softwarebymiles.com/postgres/mcp",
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
  "official": true,
  "publisher": "mcpstamp.com",
  "install": {
   "kind": "remote",
   "url": "https://mcp-cluster-84.lipmichal.workers.dev/postgres-vacuum-bloat-tuner-mcp/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/kafka-and-postgres-monitoring-stack",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Kafka and Postgres Monitoring Stack",
  "websiteUrl": "https://postgres-prometheus-kafka-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-prometheus-kafka-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/rabbitmq-elasticsearch-postgres-stack-generator-mongo",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "RabbitMQ + Elasticsearch + Postgres Stack Generator (Mongo)",
  "websiteUrl": "https://rabbitmq-elasticsearch-postgres-stack-generator-mongo.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://rabbitmq-elasticsearch-postgres-stack-generator-mongo.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/rabbitmq-postgres-mongodb-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "RabbitMQ + Postgres + MongoDB Stack Generator",
  "websiteUrl": "https://rabbitmq-postgres-mongodb-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://rabbitmq-postgres-mongodb-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/rabbitmq-elasticsearch-postgres-stack-generator-elasticsearch-elasticsearch",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "RabbitMQ + Elasticsearch + Postgres Stack Generator (Elasticsearch/Elasticsearch)",
  "websiteUrl": "https://rabbitmq-elasticsearch-postgres-stack-generato-053bcf.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://rabbitmq-elasticsearch-postgres-stack-generato-053bcf.getvda.ai/mcp",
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
  "official": true,
  "publisher": "getvda.ai",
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
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-minio-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/minio-postgres-redis-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "MinIO + Postgres + Redis Stack Generator",
  "websiteUrl": "https://minio-postgres-redis-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://minio-postgres-redis-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/redis-minio-postgres-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Redis + MinIO + Postgres Stack Generator",
  "websiteUrl": "https://redis-minio-postgres-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://redis-minio-postgres-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/postgres-prometheus-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Postgres + Prometheus Stack Generator",
  "websiteUrl": "https://postgres-prometheus-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-prometheus-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 },
 {
  "registryName": "ai.getvda/postgres-kafka-stack-generator",
  "suggestedName": "getvda",
  "title": "Getvda",
  "description": "Postgres + Kafka Stack Generator",
  "websiteUrl": "https://postgres-kafka-stack-generator.getvda.ai",
  "version": "1.0.0",
  "official": true,
  "publisher": "getvda.ai",
  "install": {
   "kind": "remote",
   "url": "https://postgres-kafka-stack-generator.getvda.ai/mcp",
   "transport": "streamable-http",
   "inputs": []
  }
 }
]
"""#
}
