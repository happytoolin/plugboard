// Search ranking benchmark: queries agents write, and the tools they were after. Rebuilds a fresh
// catalog (so a variant's indexing applies) from the real catalog's tools.
//   bun evals/search-bench.ts [daemonSrcDir] [--verbose]

const src = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : `${import.meta.dir}/../daemon/src`;
const verbose = process.argv.includes("--verbose");
const { Catalog } = await import(`${src}/catalog/catalog.ts`);
const { openStateDb } = await import(`${src}/state/db.ts`);

// [query, expected ids (any counts), server filter?]
export const CASES: [string, string[], string?][] = [
	["list issues assigned to me", ["linear__list_issues"]],
	["get issue", ["linear__get_issue"]],
	["create issue", ["linear__save_issue"]],
	["create a linear issue", ["linear__save_issue"]],
	["update issue status", ["linear__save_issue"]],
	["issue comments", ["linear__list_comments"]],
	["comments on issue", ["linear__list_comments"]],
	["add comment to issue", ["linear__save_comment"]],
	["linear teams", ["linear__list_teams"]],
	["list teams", ["linear__list_teams", "Vercel__list_teams"]],
	["linear projects", ["linear__list_projects"]],
	["list projects", ["linear__list_projects", "Vercel__list_projects"]],
	["vercel projects", ["Vercel__list_projects"]],
	["issue statuses workflow states", ["linear__list_issue_statuses"]],
	["current user", ["linear__whoami", "Vercel__get_auth_user"]],
	["who am i", ["linear__whoami"]],
	["cycles", ["linear__list_cycles"]],
	["search logs", ["datadog__search_datadog_logs"]],
	["datadog logs", ["datadog__search_datadog_logs", "datadog__analyze_datadog_logs"]],
	["error monitors", ["datadog__search_datadog_monitors"]],
	["monitors alerting", ["datadog__search_datadog_monitors"]],
	["datadog monitors", ["datadog__search_datadog_monitors"]],
	["incidents", ["datadog__search_datadog_incidents"]],
	["dashboards", ["datadog__search_datadog_dashboards"]],
	["apm traces spans", ["datadog__search_datadog_spans", "datadog__get_datadog_trace"]],
	["metrics query", ["datadog__get_datadog_metric", "datadog__search_datadog_metrics"]],
	["hosts", ["datadog__search_datadog_hosts"]],
	["sql query", ["supabase__execute_sql"]],
	["run sql", ["supabase__execute_sql"]],
	["database tables", ["supabase__list_tables"]],
	["list tables", ["supabase__list_tables"]],
	["migrations", ["supabase__list_migrations"]],
	["deploy logs", ["Vercel__get_runtime_logs", "Vercel__list_deployment_events"]],
	["build logs", ["Vercel__list_deployment_events"]],
	["runtime logs", ["Vercel__get_runtime_logs"]],
	["list deployments", ["Vercel__list_deployments"]],
	["latest deployment", ["Vercel__list_deployments", "Vercel__get_deployment"]],
	["environment variables", ["Vercel__get_project_env", "Vercel__filter_project_envs"]],
	["domains", ["Vercel__list_domains"]],
	["take screenshot of page", ["chrome_devtools__take_screenshot"]],
	["screenshot", ["chrome_devtools__take_screenshot"]],
	["open url in browser", ["chrome_devtools__navigate_page", "chrome_devtools__new_page"]],
	["click button", ["chrome_devtools__click"]],
	["console errors", ["chrome_devtools__list_console_messages"]],
	["network requests", ["chrome_devtools__list_network_requests"]],
	["intercom conversations", ["intercom__search_conversations"]],
	["customer conversations", ["intercom__search_conversations"]],
	["find contact by email", ["intercom__search_contacts"]],
	["help center articles", ["intercom__search_articles", "intercom__list_articles"]],
	["feature flags", ["Vercel__list_flags", "Vercel__list_team_flags_v2", "Vercel__list_flags_v2", "posthog__exec"]],
	["laminar traces sql", ["laminar_dev__query_laminar_sql", "laminar_prod__query_laminar_sql"]],
	["aws documentation", ["aws__search_documentation", "aws__read_documentation"]],
	["execute sql", ["supabase__execute_sql"], "supabase"],
	["search logs", ["datadog__search_datadog_logs"], "datadog"],
	["list issues", ["linear__list_issues"]],
	["issues", ["linear__list_issues"]],
	["issue labels", ["linear__list_issue_labels"]],
];

// --big adds the popular servers' catalog (/tmp/pb-eval/iso): about 690 tools in all.
const big = process.argv.includes("--big");
const sources = [`${process.env.PLUG_HOME ?? "/tmp/pb-eval/home"}/state.db`, ...(big ? ["/tmp/pb-eval/iso/home/state.db"] : [])].map((file) => new Catalog(openStateDb(file)));
const fresh = new Catalog(openStateDb(":memory:"));
const byServer = new Map<string, any[]>();
for (const source of sources) for (const t of source.tools()) if (t.server !== "plugboard") byServer.set(t.server, [...(byServer.get(t.server) ?? []), t]);
for (const [server, tools] of byServer) fresh.replaceServerTools(server, tools.map((t: any) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations })), { fetchedAt: Date.now() });

export const catalog = fresh;
// GitHub and docs servers: only with --big. GitHub's full toolset counts the same as its read-only one.
export const POPULAR_CASES: [string, string[], string?][] = [
	["latest release", ["github__get_latest_release"]],
	["github latest release", ["github__get_latest_release"]],
	["list pull requests", ["github__list_pull_requests"]],
	["open pull requests in a repo", ["github__list_pull_requests", "github__search_pull_requests"]],
	["search code", ["github__search_code"]],
	["read file from repo", ["github__get_file_contents"]],
	["file contents", ["github__get_file_contents"]],
	["github issue", ["github__issue_read", "github__list_issues", "github__search_issues"]],
	["repository stars", ["github__search_repositories"]],
	["search repositories", ["github__search_repositories"]],
	["dependabot alerts", ["github__list_dependabot_alerts"]],
	["commit history", ["github__list_commits"]],
	["list branches", ["github__list_branches"]],
	["pull request diff", ["github__pull_request_read"]],
	["github actions workflow runs", ["github__actions_list"]],
	["my github user", ["github__get_me"]],
	["library documentation", ["context7__query_docs", "context7__resolve_library_id"]],
	["resolve library id", ["context7__resolve_library_id"]],
	["microsoft docs", ["microsoft_learn__microsoft_docs_search"]],
	["azure documentation", ["microsoft_learn__microsoft_docs_search"]],
	["cloudflare docs", ["cloudflare_docs__search_cloudflare_documentation"]],
	["hugging face models", ["huggingface__hub_repo_search"]],
	["model details", ["huggingface__hub_repo_details"]],
	["ask about a repository", ["deepwiki__ask_wiki_question"]],
	["web search", ["exa__web_search_exa"]],
	["fetch web page", ["exa__web_fetch_exa", "gitmcp_mcp_spec__fetch_generic_url_content"]],
	["svelte docs", ["svelte__get_documentation"]],
	["astro docs", ["astro_docs__search_astro_docs"]],
];
const ALL_CASES = big ? [...CASES, ...POPULAR_CASES] : CASES;
const same = (id: string) => id.replace(/^github_full__/, "github__");
if (import.meta.main) {
let top1 = 0, top3 = 0, mrr = 0;
const misses: string[] = [];
for (const [query, want, server] of ALL_CASES) {
	const hits = fresh.search(query, { limit: 8, ...(server ? { server } : {}) }).map((h: any) => same(h.id)).filter((id: string, i: number, ids: string[]) => ids.indexOf(id) === i);
	const rank = hits.findIndex((id: string) => want.includes(id));
	if (rank === 0) top1++;
	if (rank >= 0 && rank < 3) top3++;
	if (rank >= 0) mrr += 1 / (rank + 1);
	if (process.argv.includes("--scores")) console.log(JSON.stringify(query).padEnd(34), fresh.search(query, { limit: 4, ...(server ? { server } : {}) }).map((h: any) => `${h.id.split("__")[1]}=${h.score.toFixed(1)}`).join("  "));
	if (rank !== 0) misses.push(`${rank < 0 ? "MISS" : `#${rank + 1}`}  ${JSON.stringify(query)}${server ? ` (${server})` : ""} → ${hits.slice(0, 3).join(", ")}`);
}
const n = ALL_CASES.length;
console.log(`top1 ${top1}/${n} (${Math.round((100 * top1) / n)}%)  top3 ${top3}/${n} (${Math.round((100 * top3) / n)}%)  MRR ${(mrr / n).toFixed(3)}`);
if (verbose) console.log(misses.join("\n"));
}
