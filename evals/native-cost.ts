// What each server's tool list costs an agent connected to it directly (every definition in
// context, every turn), next to Plugboard's fixed cost and its describe for one tool.
//   PLUG_HOME=… PLUG_CONFIG=… bun evals/native-cost.ts [more state dirs…]
import { getEncoding } from "js-tiktoken";

const enc = getEncoding("o200k_base");
const tok = (s: string) => enc.encode(s).length;
const src = `${import.meta.dir}/../daemon/src`;
const { Context } = await import(`${src}/cli/context.ts`);
const { serverInstructions, TOOL_DEFINITIONS } = await import(`${src}/server/mcp.ts`);
const { Catalog } = await import(`${src}/catalog/catalog.ts`);
const { openStateDb } = await import(`${src}/state/db.ts`);

const ctx = new Context(false);
await ctx.config();
const runner = await ctx.runner(false);
const fixed = tok(JSON.stringify(TOOL_DEFINITIONS)) + tok(serverInstructions(ctx.currentConfig(), ctx.catalog));

// Extra catalogs (other state dirs) count toward the native totals, not Plugboard's describe.
const catalogs = [ctx.catalog, ...process.argv.slice(2).map((dir) => new Catalog(openStateDb(`${dir}/state.db`)))];
const rows: Record<string, unknown>[] = [];
let all = 0;
let count = 0;
for (const [i, catalog] of catalogs.entries()) {
	const byServer = new Map<string, any[]>();
	for (const t of catalog.tools()) byServer.set(t.server, [...(byServer.get(t.server) ?? []), t]);
	for (const [server, tools] of byServer) {
		if (server === "plugboard" || server === "recipes") continue;
		// The tools/list entries a client keeps in context: name, description, input schema, annotations.
		const native = tools.reduce((n, t) => n + tok(JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) })), 0);
		const describes = i === 0 ? tools.map((t) => tok(runner.describe([t.id]))).sort((a, b) => a - b) : [];
		all += native;
		count += tools.length;
		rows.push({ server, tools: tools.length, "native tokens": native, "per tool": Math.round(native / tools.length), "describe median": describes.length ? describes[Math.floor(describes.length / 2)] : "" });
	}
}
rows.sort((a, b) => (b["native tokens"] as number) - (a["native tokens"] as number));
console.table(rows);
console.log(`${count} tools: ${all.toLocaleString("en")} tokens connected directly, every turn. Plugboard: ${fixed.toLocaleString("en")} tokens fixed (four tools and instructions).`);
await ctx.close();
