// Read-only tasks on popular remote servers (GitHub, docs servers), for the eval-only Plugboard in
// /tmp/pb-eval/iso (see README). Same shape as tasks.ts.
import type { Task } from "./tasks.ts";

const has = (answer: string, ...needles: (string | number)[]) => needles.every((n) => answer.toLowerCase().includes(String(n).toLowerCase()));
const num = (answer: string, n: number) => new RegExp(`(^|[^\\d.,])${n.toLocaleString("en").replaceAll(",", ",?")}(?![\\d])`).test(answer.replace(/\*\*/g, ""));

export const TASKS: Task[] = [
	{
		id: "gh-latest-release",
		prompt: "What is the tag of the latest release of the github/github-mcp-server repository on GitHub?",
		truth: `const r = await tools.github.get_latest_release({ owner: "github", repo: "github-mcp-server" }); return r.tag_name;`,
		check: (a, tag: string) => a.includes(tag),
	},
	{
		id: "gh-first-issue",
		prompt: "Who opened issue #1 in the modelcontextprotocol/modelcontextprotocol GitHub repository, and what was its title?",
		truth: `const r = await tools.github.issue_read({ method: "get", owner: "modelcontextprotocol", repo: "modelcontextprotocol", issue_number: 1 }); const i = r.issue ?? r; return { user: i.user?.login ?? i.user, title: i.title };`,
		check: (a, t: { user: string; title: string }) => has(a, t.user) && has(a, t.title.slice(0, 20)),
	},
	{
		id: "gh-go-version",
		prompt: "Which Go version does the github/github-mcp-server repository require, according to its go.mod file?",
		truth: `const r = await tools.github.get_file_contents({ owner: "github", repo: "github-mcp-server", path: "go.mod" });
return /\\bgo (\\d+\\.\\d+(\\.\\d+)?)/.exec(String(r))[1];`,
		check: (a, v: string) => a.includes(v),
	},
	{
		id: "gh-merged-vs-closed",
		prompt: "Of the 30 most recently closed pull requests in the modelcontextprotocol/typescript-sdk GitHub repository, how many were merged and how many were closed without merging?",
		truth: `const r = await tools.github.list_pull_requests({ owner: "modelcontextprotocol", repo: "typescript-sdk", state: "closed", sort: "updated", direction: "desc", perPage: 30, fields: ["number", "merged", "merged_at", "closed_at"] });
const prs = Array.isArray(r) ? r : r.items ?? r.pull_requests;
const merged = prs.filter((p) => p.merged || p.merged_at).length; return { merged, closed: prs.length - merged, note: "sorted by updated; agents may sort by closed time" };`,
		// Closed-time order and update-time order can differ: accept either answer's numbers adding to 30.
		check: (a) => {
			const ns = [...a.replace(/\*\*/g, "").matchAll(/\b(\d{1,2})\b/g)].map((m) => Number(m[1]));
			return ns.some((x, i) => ns.some((y, j) => i !== j && x + y === 30 && x !== 30 && y !== 30));
		},
	},
	{
		id: "gh-open-prs-count",
		prompt: "How many open pull requests does the modelcontextprotocol/servers GitHub repository have right now?",
		truth: `const r = await tools.github.search_pull_requests({ query: "repo:modelcontextprotocol/servers is:pr is:open", perPage: 1 }); return r.total_count;`,
		check: (a, n: number) => num(a, n) || num(a, n - 1) || num(a, n + 1),
	},
	{
		id: "gh-top-starred-mcp",
		prompt: "On GitHub, which repository in the modelcontextprotocol organization has the most stars, and about how many?",
		truth: `const r = await tools.github.search_repositories({ query: "org:modelcontextprotocol", sort: "stars", order: "desc", perPage: 1, minimal_output: true }); const top = (r.items ?? r)[0]; return { name: top.name ?? top.full_name, stars: top.stargazers_count ?? top.stars };`,
		check: (a, t: { name: string; stars: number }) => {
			// "about 91,800" and "91.8k" are right: any number within 1% of the count.
			const ns = [...a.replace(/\*\*/g, "").matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/gi)].map((m) => Number((m[1] as string).replaceAll(",", "")) * (m[2] ? 1000 : 1));
			return has(a, t.name.split("/").pop() as string) && ns.some((n) => Math.abs(n - t.stars) <= t.stars * 0.01);
		},
	},
	{
		id: "docs-azure-sql-port",
		prompt: "Using Microsoft's documentation, what TCP port do clients use to connect to Azure SQL Database?",
		truth: `return 1433;`,
		check: (a) => a.includes("1433"),
	},
	{
		id: "docs-context7-nextjs",
		prompt: "What is the Context7 library ID for Next.js?",
		truth: `return "/vercel/next.js";`,
		check: (a) => a.includes("/vercel/next.js"),
	},
	{
		id: "docs-deepwiki-language",
		prompt: "Ask DeepWiki: which programming language is the github/github-mcp-server repository written in?",
		truth: `return "Go";`,
		check: (a) => /\bGo(lang)?\b/.test(a),
	},
	{
		id: "hf-llama-license",
		prompt: "On Hugging Face, what license does the model meta-llama/Llama-3.1-8B use?",
		truth: `return "llama3.1";`,
		check: (a) => /llama\s*3\.1/i.test(a) && /licen[cs]e/i.test(a),
	},
];
