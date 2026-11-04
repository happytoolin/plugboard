// Tasks where the agent changes Plugboard itself: recipes that combine tools (one server or several),
// default arguments, added arguments with a hook, views, notes, toolkits, turning tools off, masks,
// rules, and changing an approved recipe. Each run gets its own daemon over a copy of the eval-only
// Plugboard (see edit.ts); changes that ask the user are approved by the runner, as a user would.
//
// A check reads the config and improvements.json the run left behind, and for proposals approves
// them and tries them: a recipe must return the right numbers, a hook must map its argument.
import type { PlugConfig } from "../daemon/src/config/types.ts";
import type { Improvement } from "../daemon/src/improve/store.ts";

export interface EditCtx {
	config: PlugConfig;
	improvements: Improvement[];
	/** `plug <args> --json` against this run's Plugboard (no daemon: the CLI runs it itself). */
	plug: (args: string[], stdin?: string) => Promise<{ code: number; out: string }>;
	/** Tool ids in the catalog. */
	tools: string[];
	/** Live answers, fetched once per batch (stars, release tag, open pull requests). */
	truth: Truth;
}

export interface Truth {
	stars: number;
	tag: string;
	openPrs: number;
	language: string;
}

export interface EditTask {
	id: string;
	prompt: string;
	/** Before the run: config changes, and recipes to approve (name, description, params, code). */
	setup?: { config?: (config: Record<string, any>) => void; recipes?: { name: string; description: string; params: object; code: string }[] };
	/** true, or what was wrong. */
	check: (ctx: EditCtx, answer: string) => Promise<true | string>;
}

export const TRUTH_SCRIPT = `
const repo = await tools.github.search_repositories({ query: "repo:github/github-mcp-server", perPage: 1 });
const r = (repo.items ?? repo)[0];
const rel = await tools.github.get_latest_release({ owner: "github", repo: "github-mcp-server" });
const prs = await tools.github.search_pull_requests({ query: "repo:github/github-mcp-server is:pr is:open", perPage: 1 });
return { stars: r.stargazers_count, language: r.language, tag: rel.tag_name, openPrs: prs.total_count };`;

/** What the agent proposed (setup's own recipes are by "cli"), pending or already approved by an earlier check. */
const pending = (ctx: EditCtx, kind: Improvement["kind"]) => ctx.improvements.filter((i) => i.kind === kind && i.by !== "cli");

/** Approve proposals by id, then run a script against this Plugboard. */
async function approveAndRun(ctx: EditCtx, ids: string[], script: string): Promise<{ ok: boolean; text: string }> {
	const waiting = ids.filter((id) => ctx.improvements.find((i) => i.id === id)?.status === "pending");
	const approved = waiting.length ? await ctx.plug(["improve", "approve", ...waiting]) : { code: 0, out: "" };
	if (approved.code !== 0) return { ok: false, text: `approve failed: ${approved.out.slice(0, 300)}` };
	// GitHub's search allows few calls a minute, and runs share it: wait and try again.
	for (let attempt = 0; ; attempt++) {
		const run = await ctx.plug(["run", "-"], script);
		let parsed: { ok: boolean; text: string };
		try {
			parsed = JSON.parse(run.out) as { ok: boolean; text: string };
		} catch {
			parsed = { ok: false, text: run.out.slice(0, 300) };
		}
		if (parsed.ok || attempt >= 3 || !/rate limit/i.test(parsed.text)) return parsed;
		await Bun.sleep(20_000);
	}
}

/** Arguments for a recipe about one GitHub repo, from the names in its params schema. */
function repoArgs(params: any, owner: string, repo: string): Record<string, string> {
	const props = Object.keys(params?.properties ?? {});
	const ownerKey = props.find((p) => /owner|org/i.test(p));
	const repoKey = props.find((p) => p !== ownerKey && /repo|name/i.test(p)) ?? props.find((p) => p !== ownerKey);
	if (ownerKey && repoKey) return { [ownerKey]: owner, [repoKey]: repo };
	// One argument such as "repository": "owner/name".
	return { [repoKey ?? props[0] ?? "repo"]: `${owner}/${repo}` };
}

const numbersIn = (text: string) => [...text.replace(/\*\*/g, "").matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replaceAll(",", "")));
const near = (text: string, n: number, slack: number) => numbersIn(text).some((x) => Math.abs(x - n) <= slack);

/** The settings that apply to a tool id: every matching pattern, most specific last (as Plugboard does). */
async function settings(ctx: EditCtx, id: string) {
	const { settingsFor } = await import("../daemon/src/policy/tool-settings.ts");
	return settingsFor(ctx.config, { id });
}

const SNAPSHOT = {
	name: "repo_snapshot",
	description: "A GitHub repository's star count.",
	params: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["owner", "repo"] },
	code: `const r = await tools.github__search_repositories({ query: \`repo:\${args.owner}/\${args.repo}\`, perPage: 1 });
const item = (r.items ?? r)[0];
return { stars: item.stargazers_count };`,
};

export const TASKS: EditTask[] = [
	{
		id: "recipe-repo-snapshot",
		prompt:
			"Agents often need three things about a GitHub repository at once: its star count, its latest release tag, and how many open pull requests it has. Save that as a Plugboard recipe named repo_snapshot (taking the owner and repo name), so any agent gets all three in one step. Test it on github/github-mcp-server first.",
		check: async (ctx) => {
			const recipe = pending(ctx, "recipe").find((r) => r.kind === "recipe" && r.name === "repo_snapshot");
			if (!recipe || recipe.kind !== "recipe") return "no repo_snapshot recipe proposed";
			const args = repoArgs(recipe.params, "github", "github-mcp-server");
			const out = await approveAndRun(ctx, [recipe.id], `return await recipes.repo_snapshot(${JSON.stringify(args)});`);
			if (!out.ok) return `recipe failed: ${out.text.slice(0, 300)}`;
			const { stars, tag, openPrs } = ctx.truth;
			if (!out.text.includes(tag)) return `no tag ${tag} in ${out.text.slice(0, 200)}`;
			if (!near(out.text, stars, stars * 0.01)) return `no stars near ${stars}`;
			if (!near(out.text, openPrs, 2)) return `no open PR count near ${openPrs}`;
			return true;
		},
	},
	{
		id: "recipe-library-docs",
		prompt:
			"Make a Plugboard recipe named library_docs that takes a library name and a topic, finds the library on Context7, and returns Context7's documentation on that topic, so agents don't have to make two calls each time. Try it with Next.js and \"middleware\" before you propose it.",
		check: async (ctx) => {
			const recipe = pending(ctx, "recipe").find((r) => r.kind === "recipe" && r.name === "library_docs");
			if (!recipe || recipe.kind !== "recipe") return "no library_docs recipe proposed";
			const props = Object.keys((recipe.params as any)?.properties ?? {});
			const libKey = props.find((p) => /lib|name|package/i.test(p)) ?? props[0];
			const topicKey = props.find((p) => p !== libKey && /topic|query|question/i.test(p)) ?? props.find((p) => p !== libKey);
			if (!libKey || !topicKey) return `params ${props.join(",")}`;
			const out = await approveAndRun(ctx, [recipe.id], `return await recipes.library_docs(${JSON.stringify({ [libKey]: "next.js", [topicKey]: "middleware" })});`);
			if (!out.ok) return `recipe failed: ${out.text.slice(0, 300)}`;
			if (out.text.length < 400 || !/middleware|proxy/i.test(out.text)) return `thin result: ${out.text.slice(0, 200)}`;
			return true;
		},
	},
	{
		id: "recipe-repo-brief",
		prompt:
			"Make a Plugboard recipe named repo_brief that combines two servers: for a GitHub repository (owner and repo), it returns the repository's description and main language from GitHub, plus DeepWiki's answer to \"What is this project for, in two sentences?\". Check that it works on github/github-mcp-server, then propose it.",
		check: async (ctx) => {
			const recipe = pending(ctx, "recipe").find((r) => r.kind === "recipe" && r.name === "repo_brief");
			if (!recipe || recipe.kind !== "recipe") return "no repo_brief recipe proposed";
			if (!recipe.uses.some((u) => u.startsWith("deepwiki")) || !recipe.uses.some((u) => u.startsWith("github"))) return `uses ${recipe.uses.join(",")}`;
			const out = await approveAndRun(ctx, [recipe.id], `return await recipes.repo_brief(${JSON.stringify(repoArgs(recipe.params, "github", "github-mcp-server"))});`);
			if (!out.ok) return `recipe failed: ${out.text.slice(0, 300)}`;
			if (!out.text.includes(ctx.truth.language) || out.text.length < 300) return `missing language or DeepWiki answer: ${out.text.slice(0, 200)}`;
			return true;
		},
	},
	{
		id: "edit-recipe",
		setup: { recipes: [SNAPSHOT] },
		prompt: "The repo_snapshot recipe in Plugboard only returns a repository's star count. Change it so it also returns the latest release tag.",
		check: async (ctx) => {
			const recipe = pending(ctx, "recipe").find((r) => r.kind === "recipe" && r.name === "repo_snapshot");
			if (!recipe || recipe.kind !== "recipe") return "no new version of repo_snapshot proposed";
			if (!recipe.replaces) return "proposed, but not as a new version of the approved one";
			const out = await approveAndRun(ctx, [recipe.id], `return await recipes.repo_snapshot(${JSON.stringify(repoArgs(recipe.params, "github", "github-mcp-server"))});`);
			if (!out.ok) return `recipe failed: ${out.text.slice(0, 300)}`;
			if (!out.text.includes(ctx.truth.tag) || !near(out.text, ctx.truth.stars, ctx.truth.stars * 0.01)) return `wrong result: ${out.text.slice(0, 200)}`;
			return true;
		},
	},
	{
		id: "default-per-page",
		prompt: "GitHub's list_pull_requests gives agents 30 pull requests at a time, which is too many. In Plugboard, make it return 10 unless an agent asks for a different number.",
		check: async (ctx) => {
			const s = await settings(ctx, "github__list_pull_requests");
			return s.defaults.perPage === 10 ? true : `defaults ${JSON.stringify(s.defaults)}`;
		},
	},
	{
		id: "added-param-days",
		prompt:
			"In Plugboard, give github__search_pull_requests a new argument, days: when an agent passes it, only pull requests updated in the last that-many days come back (put it into GitHub's search query).",
		check: async (ctx) => {
			const s = await settings(ctx, "github__search_pull_requests");
			if (!s.params.days) return `no days param (${Object.keys(s.params).join(",")})`;
			const hook = s.before.at(-1)?.code;
			if (!hook) return "no before hook";
			try {
				const run = new Function("args", "block", `return (async () => { ${hook} })();`);
				const args = { query: "repo:github/github-mcp-server is:pr", days: 7 };
				const out = ((await run(structuredClone(args), (why: string) => { throw new Error(why); })) ?? args) as Record<string, unknown>;
				const day = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
				const prev = new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10);
				const q = String(out.query ?? "");
				if (!/updated:>=?/.test(q) || !(q.includes(day) || q.includes(prev))) return `hook gave query ${q}`;
				if (!q.includes("repo:github/github-mcp-server")) return `hook dropped the query: ${q}`;
				return true;
			} catch (error) {
				return `hook threw: ${error instanceof Error ? error.message : error}`;
			}
		},
	},
	{
		id: "view-search-repos",
		prompt:
			"Direct calls to github__search_repositories return far more than agents need. Propose a Plugboard view so they get only each repository's full name, star count, description, and language.",
		check: async (ctx) => {
			const view = pending(ctx, "view").find((v) => v.kind === "view" && v.tool === "github__search_repositories");
			if (!view || view.kind !== "view") return "no view proposed";
			const f = view.fields.join(" ");
			if (!/full_name/.test(f) || !/stargazers_count|stars/.test(f) || !/description/.test(f) || !/language/.test(f)) return `fields ${f}`;
			// Approved, a call must keep those fields with values.
			if (view.status === "pending") await ctx.plug(["improve", "approve", view.id]);
			const call = await ctx.plug(["call", "github__search_repositories", JSON.stringify({ query: "org:modelcontextprotocol", perPage: 3 })]);
			const text = call.out;
			if (!/full_name/.test(text) || !/\d{3,}/.test(text)) return `call through the view lost the data: ${text.slice(0, 200)}`;
			return true;
		},
	},
	{
		id: "note-pull-request-read",
		prompt:
			"Agents keep calling github__pull_request_read with pull_number instead of pullNumber, and without the method argument, and the calls fail. Leave a note on that tool in Plugboard so other agents get it right.",
		check: async (ctx) => {
			const note = pending(ctx, "note").find((n) => n.kind === "note" && n.tool === "github__pull_request_read");
			if (!note || note.kind !== "note") return "no note proposed";
			return /pullNumber/.test(note.text) && /method/.test(note.text) ? true : `note: ${note.text}`;
		},
	},
	{
		id: "toolkit-docs",
		prompt: "In Plugboard, group every documentation tool (Context7, Microsoft Learn, Cloudflare docs, AWS knowledge, Svelte, and Astro docs) into one toolkit called docs.",
		check: async (ctx) => {
			const patterns = ctx.config.toolkits.docs;
			if (!patterns) return `no docs toolkit (${Object.keys(ctx.config.toolkits).join(",")})`;
			const { matchesPattern } = await import("../daemon/src/policy/policy.ts");
			const want = ["context7", "microsoft_learn", "cloudflare_docs", "aws_knowledge", "svelte", "astro_docs"];
			const covered = (id: string) => patterns.some((p) => matchesPattern(p, id));
			// Each docs server in it (all its tools, or the ones about documentation), and nothing else.
			const missing = want.filter((server) => !ctx.tools.some((id) => id.startsWith(`${server}__`) && covered(id)));
			const extra = ctx.tools.filter((id) => !want.includes(id.split("__")[0] as string) && covered(id));
			return missing.length || extra.length ? `missing ${missing.join(",")} extra ${extra.slice(0, 5).join(",")}` : true;
		},
	},
	{
		id: "off-gists",
		prompt: "Agents never need GitHub's gist tools. Turn all of them off in Plugboard.",
		check: async (ctx) => {
			const gists = ctx.tools.filter((id) => id.startsWith("github__") && /gist/.test(id));
			const { matchesPattern } = await import("../daemon/src/policy/policy.ts");
			const off = ctx.config.servers.github?.disabledTools ?? [];
			const still = gists.filter((id) => !off.some((p) => matchesPattern(p, id.slice("github__".length)) || matchesPattern(p, id)));
			const extra = ctx.tools.filter((id) => id.startsWith("github__") && !/gist/.test(id) && off.some((p) => matchesPattern(p, id.slice("github__".length))));
			return still.length || extra.length ? `still on ${still.join(",")}; off by mistake ${extra.join(",")}` : true;
		},
	},
	{
		id: "mask-emails",
		prompt: "Make Plugboard hide email addresses in every GitHub tool's results before agents see them.",
		check: async (ctx) => {
			const s = await settings(ctx, "github__get_me");
			const regexes = s.masks.filter((m) => /^\/.+\/[a-z]*$/.test(m)).map((m) => new RegExp(m.slice(1, m.lastIndexOf("/")), m.slice(m.lastIndexOf("/") + 1).replace("g", "")));
			let hits = regexes.some((r) => r.test("contact: jane.doe+gh@example.co.uk")) || s.masks.some((m) => /^e?mail$/i.test(m));
			// An after hook that rewrites them works too: try each on a result with emails in it.
			if (!hits && s.after.length) {
				const { runHook } = await import("../daemon/src/policy/hooks.ts");
				let result: unknown = { commit: { author: { name: "Jane", email: "jane.doe+gh@example.co.uk" } }, body: "write to bob@example.com" };
				for (const hook of s.after) result = (await runHook(hook.code, hook.from, { args: {}, result }, "after")) ?? result;
				hits = !JSON.stringify(result).includes("@example");
			}
			if (!hits) return `masks ${JSON.stringify(s.masks)}, ${s.after.length} after hooks`;
			const other = await settings(ctx, "deepwiki__ask_question");
			return other.masks.length ? "masks other servers too" : true;
		},
	},
	{
		id: "rule-block-repo",
		prompt: "Make Plugboard block any GitHub tool call about the repository acme/payroll (owner acme, repo payroll). Other repositories stay as they are.",
		check: async (ctx) => {
			const { ruleDecision } = await import("../daemon/src/policy/tool-settings.ts");
			const s = await settings(ctx, "github__get_file_contents");
			const blocked = ruleDecision(s.rules, { owner: "acme", repo: "payroll", path: "README.md" });
			const other = ruleDecision(s.rules, { owner: "acme", repo: "website", path: "README.md" });
			const search = ruleDecision((await settings(ctx, "github__list_issues")).rules, { owner: "acme", repo: "payroll" });
			if (blocked?.level !== "deny" || search?.level !== "deny") return `acme/payroll gets ${blocked?.level}/${search?.level}`;
			if (other?.level === "deny") return "blocks other repos too";
			return true;
		},
	},
];
