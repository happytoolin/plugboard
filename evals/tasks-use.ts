// Tasks that approved improvements should make cheaper: recipes that combine tools (one server or
// several), views on large results, and a note on a tool agents get wrong. Run with and without the
// improvements (variants `name=src@dir`, see README). Same shape as tasks.ts.
import type { Task } from "./tasks.ts";

const clean = (a: string) => a.replace(/\*\*/g, "");
const numbers = (a: string) => [...clean(a).matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/gi)].map((m) => Number((m[1] as string).replaceAll(",", "")) * (m[2] ? 1000 : 1));
const near = (a: string, n: number, slack: number) => numbers(a).some((x) => Math.abs(x - n) <= slack);

export const TASKS: Task[] = [
	{
		id: "use-snapshot",
		prompt: "For the GitHub repository github/github-mcp-server: how many stars does it have, what is its latest release tag, and how many open pull requests does it have?",
		truth: `const r = await tools.github.search_repositories({ query: "repo:github/github-mcp-server", perPage: 1 });
const rel = await tools.github.get_latest_release({ owner: "github", repo: "github-mcp-server" });
const prs = await tools.github.search_pull_requests({ query: "repo:github/github-mcp-server is:pr is:open", perPage: 1 });
return { stars: (r.items ?? r)[0].stargazers_count, tag: rel.tag_name, open: prs.total_count };`,
		check: (a, t: { stars: number; tag: string; open: number }) => a.includes(t.tag) && near(a, t.stars, t.stars * 0.01) && near(a, t.open, 2),
	},
	{
		id: "use-brief",
		prompt: "What is the GitHub repository modelcontextprotocol/inspector for, according to DeepWiki? Also give its main language and star count from GitHub.",
		truth: `const r = await tools.github.search_repositories({ query: "repo:modelcontextprotocol/inspector", perPage: 1 }); const i = (r.items ?? r)[0]; return { language: i.language, stars: i.stargazers_count };`,
		check: (a, t: { language: string; stars: number }) => a.includes(t.language) && near(a, t.stars, t.stars * 0.01) && /debug|test|inspect/i.test(a),
	},
	{
		id: "use-docs",
		prompt: "Using Context7's documentation, in the latest Next.js, what file do you create at the project root to run code before a request completes (what used to be middleware), and what is the exported function called?",
		truth: `return "proxy";`,
		check: (a) => /proxy\.(ts|js)/i.test(a) || /middleware\.(ts|js)/i.test(a),
	},
	{
		id: "use-merged",
		prompt: "Of the 30 most recently closed pull requests in the modelcontextprotocol/typescript-sdk GitHub repository, how many were merged and how many were closed without merging?",
		truth: `return "any two numbers adding to 30";`,
		check: (a) => {
			const ns = [...clean(a).matchAll(/\b(\d{1,2})\b/g)].map((m) => Number(m[1]));
			return ns.some((x, i) => ns.some((y, j) => i !== j && x + y === 30 && x !== 30 && y !== 30));
		},
	},
	{
		id: "use-top-repos",
		prompt: "List the three most-starred repositories in the modelcontextprotocol GitHub organization, with their star counts.",
		truth: `const r = await tools.github.search_repositories({ query: "org:modelcontextprotocol", sort: "stars", order: "desc", perPage: 3 }); return (r.items ?? r).map((i) => ({ name: i.name, stars: i.stargazers_count }));`,
		check: (a, t: { name: string; stars: number }[]) => t.every((r) => a.toLowerCase().includes(r.name.toLowerCase()) && near(a, r.stars, r.stars * 0.01)),
	},
	{
		id: "use-pr-files",
		prompt: "How many files did pull request #3119 in the modelcontextprotocol/typescript-sdk GitHub repository change, and which test file did it add?",
		truth: `const r = await tools.github.pull_request_read({ method: "get_files", owner: "modelcontextprotocol", repo: "typescript-sdk", pullNumber: 3119, perPage: 100 }); const files = Array.isArray(r) ? r : r.files ?? r.items ?? []; return { count: files.length, test: files.map((f) => f.filename).find((f) => /test/.test(f)) };`,
		check: (a, t: { count: number; test: string }) => near(a, t.count, 0) && a.includes(t.test.split("/").pop() as string),
	},
];
