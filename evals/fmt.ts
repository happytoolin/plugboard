// How much JSON layout costs in tokens, on real results.  bun evals/fmt.ts
import { getEncoding } from "js-tiktoken";
const enc = getEncoding("o200k_base");
const tok = (s: string) => enc.encode(s).length;
const src = `${import.meta.dir}/../daemon/src/main.ts`;
const CALLS: [string, unknown][] = [
	["linear__list_issues", { assignee: "me", limit: 30, fields: ["id", "title", "status", "priority", "updatedAt", "team", "labels"] }],
	["linear__list_projects", { team: "ENG", limit: 20 }],
	["supabase__list_tables", { schemas: ["public"] }],
	["linear__list_teams", {}],
];
/** Lists one item per line, and objects one key per line, two levels deep; compact below that. */
function lines(v: unknown, depth = 0): string {
	if (depth >= 2 || v === null || typeof v !== "object") return JSON.stringify(v);
	const pad = " ".repeat(depth);
	if (Array.isArray(v)) return v.length ? `[\n${v.map((x) => pad + " " + lines(x, depth + 1)).join(",\n")}\n${pad}]` : "[]";
	const e = Object.entries(v);
	return e.length ? `{\n${e.map(([k, x]) => `${pad} ${JSON.stringify(k)}: ${lines(x, depth + 1)}`).join(",\n")}\n${pad}}` : "{}";
}
for (const [tool, args] of CALLS) {
	const p = Bun.spawnSync([process.execPath, src, "--json", "call", tool, JSON.stringify(args)]);
	const out = JSON.parse(p.stdout.toString());
	const text = (out.content ?? []).map((c: any) => c.text ?? "").join("");
	let v: unknown;
	try { v = out.structuredContent ?? JSON.parse(text); } catch { console.log(tool, "not JSON"); continue; }
	const sizes = { pretty2: tok(JSON.stringify(v, null, 2)), tab: tok(JSON.stringify(v, null, "\t")), pretty1: tok(JSON.stringify(v, null, 1)), compact: tok(JSON.stringify(v)), lines: tok(lines(v)) };
	console.log(tool.padEnd(24), sizes, `compact saves ${Math.round(100 - (100 * sizes.compact) / sizes.pretty2)}%`);
}
