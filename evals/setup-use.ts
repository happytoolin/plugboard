// Builds two eval-only Plugboards for tasks-use.ts, the same servers and catalog:
//   /tmp/pb-eval/iso/variants/plain      nothing approved
//   /tmp/pb-eval/iso/variants/improved   recipes (one server and across servers), views, a note
// Then: bun evals/run.ts --taskset use --variant plain=SRC@/tmp/pb-eval/iso/variants/plain --variant improved=SRC@/tmp/pb-eval/iso/variants/improved
//
//   bun evals/setup-use.ts [daemon/src dir]   (the recipes' code is in /tmp/pb-eval/iso/variants/recipes)
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const src = process.argv[2] ?? join(import.meta.dir, "..", "daemon", "src");
const ROOT = "/tmp/pb-eval/iso";
const RECIPES = join(ROOT, "variants", "recipes");
const config = JSON.parse(readFileSync(join(import.meta.dir, "popular.config.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));

const REPO = { type: "object", properties: { owner: { type: "string", description: "e.g. github" }, repo: { type: "string", description: "e.g. github-mcp-server" } }, required: ["owner", "repo"] };
const RECIPE_LIST = [
	{ name: "repo_snapshot", description: "A GitHub repository at a glance: description, language, stars, forks, latest release (tag and date), and the number of open pull requests.", params: REPO },
	{
		name: "repo_brief",
		description: "What a GitHub repository is for: DeepWiki's answer to a question about it (by default, what the project is for), with its description, language, and stars from GitHub.",
		params: { ...REPO, properties: { ...REPO.properties, question: { type: "string", description: "Ask DeepWiki this instead." } } },
	},
	{
		name: "library_docs",
		description: "Up-to-date documentation for a library on one topic, from Context7: finds the library's Context7 id, then returns the docs for the topic.",
		params: { type: "object", properties: { library: { type: "string", description: "e.g. next.js" }, topic: { type: "string", description: "e.g. middleware" } }, required: ["library", "topic"] },
	},
];
const VIEWS: [string, string[]][] = [
	["github__list_pull_requests", ["[].number", "[].title", "[].state", "[].draft", "[].merged", "[].merged_at", "[].closed_at", "[].created_at", "[].user.login", "[].html_url"]],
	["github__search_repositories", ["total_count", "items[].full_name", "items[].description", "items[].language", "items[].stargazers_count", "items[].html_url"]],
];
const NOTES: [string, string][] = [
	["github__pull_request_read", 'Takes method ("get", "get_files", "get_diff", "get_status", "get_reviews", "get_comments", …) and pullNumber (not pull_number). get_files lists changed files.'],
];

let port = 43050;
for (const name of ["plain", "improved"]) {
	const dir = join(ROOT, "variants", name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, "home"), { recursive: true });
	new Database(join(ROOT, "home", "state.db"), { readonly: true }).exec(`VACUUM INTO '${join(dir, "home", "state.db")}'`);
	writeFileSync(join(dir, "config.jsonc"), JSON.stringify({ ...config, port: port++ }, null, "\t"), { mode: 0o600 });
	if (name === "plain") continue;
	const env = { ...process.env, PLUG_HOME: join(dir, "home"), PLUG_CONFIG: join(dir, "config.jsonc"), PLUG_KEYCHAIN_SERVICE: "dev.plugboard.eval", PLUG_NO_DAEMON: "1" };
	const plug = (args: string[], stdin?: string) => {
		const r = Bun.spawnSync([process.execPath, join(src, "main.ts"), ...args, "--json"], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
		const out = r.stdout.toString() || r.stderr.toString();
		if (r.exitCode !== 0) throw new Error(`plug ${args.slice(0, 3).join(" ")}: ${out}`);
		return JSON.parse(out);
	};
	for (const recipe of RECIPE_LIST) {
		const code = readFileSync(join(RECIPES, `${recipe.name}.js`), "utf8");
		const item = plug(["improve", "propose", "recipe", recipe.name, "-", "--description", recipe.description, "--params", JSON.stringify(recipe.params)], code);
		plug(["improve", "approve", item.id]);
	}
	for (const [tool, fields] of VIEWS) plug(["improve", "approve", plug(["improve", "propose", "view", tool, ...fields]).id]);
	for (const [tool, text] of NOTES) plug(["improve", "approve", plug(["improve", "propose", "note", tool, text]).id]);
	// Each recipe, tried once.
	for (const [recipe, args] of [
		["repo_snapshot", { owner: "github", repo: "github-mcp-server" }],
		["repo_brief", { owner: "modelcontextprotocol", repo: "inspector" }],
		["library_docs", { library: "next.js", topic: "middleware" }],
	] as const) {
		const out = plug(["run", "-"], `return await recipes.${recipe}(${JSON.stringify(args)});`);
		console.log(`${recipe}: ${out.ok ? "ok" : "FAILED"} ${String(out.text).slice(0, 300).replace(/\n/g, " ")}`);
	}
}
console.log("ready: /tmp/pb-eval/iso/variants/{plain,improved}");
