// Static probe: what search, describe, and the server instructions cost in tokens, against a copy of
// the real catalog. No upstream calls. Run with:
//   PLUG_HOME=/tmp/pb-eval/home PLUG_CONFIG=/tmp/pb-eval/config.jsonc bun evals/probe.ts [daemonSrcDir]
import { getEncoding } from "js-tiktoken";

const src = process.argv[2] ?? `${import.meta.dir}/../daemon/src`;
const { Context } = await import(`${src}/cli/context.ts`);
const { serverInstructions, TOOL_DEFINITIONS } = await import(`${src}/server/mcp.ts`);

const enc = getEncoding("o200k_base");
const tok = (s: string) => enc.encode(s).length;

const ctx = new Context(false);
await ctx.config();
const runner = await ctx.runner(false);

const QUERIES = [
	"list issues assigned to me",
	"get issue",
	"create issue",
	"search logs",
	"deploy logs",
	"list deployments",
	"error monitors",
	"sql query",
	"take screenshot of page",
	"intercom conversations",
	"feature flags",
	"list projects",
	"comments on issue",
	"traces",
	"",
];

const report: Record<string, unknown>[] = [];
const instr = serverInstructions(ctx.currentConfig(), ctx.catalog);
const defs = JSON.stringify(TOOL_DEFINITIONS);
console.log(`instructions: ${tok(instr)} tok | tool definitions: ${tok(defs)} tok (execute desc ${tok(TOOL_DEFINITIONS[2].description)})`);
let total = 0;
for (const q of QUERIES) {
	const out = await runner.search(q, {});
	const decl = out.indexOf("Declarations of the top");
	const t = tok(out);
	total += t;
	report.push({ query: q || "(empty)", tokens: t, list: tok(decl >= 0 ? out.slice(0, decl) : out), decls: decl >= 0 ? tok(out.slice(decl)) : 0, top: out.split("\n").filter((l) => l.startsWith("- ")).slice(0, 3).map((l) => l.slice(2, l.indexOf("("))) });
}
console.table(report);
console.log(`search total ${total} tok over ${QUERIES.length} queries`);

// describe cost per tool, biggest first
const tools = ctx.catalog.tools();
const sizes = tools.map((t: { id: string }) => ({ id: t.id, tokens: tok(runner.describe([t.id])) })).sort((a, b) => b.tokens - a.tokens);
const per = new Map<string, number[]>();
for (const s of sizes) {
	const server = s.id.split("__")[0];
	per.set(server, [...(per.get(server) ?? []), s.tokens]);
}
console.table([...per].map(([server, v]) => ({ server, tools: v.length, median: v.sort((a, b) => a - b)[Math.floor(v.length / 2)], max: Math.max(...v), sum: v.reduce((a, b) => a + b, 0) })));
console.log("largest describes:", sizes.slice(0, 12));
if (process.env.SHOW) console.log(runner.describe(process.env.SHOW.split(",")));
await ctx.close();
