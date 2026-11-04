// Summarizes results.json files: per harness and variant, then per task.
//   bun evals/summarize.ts /tmp/pb-eval/results/claude-base [more dirs…] [--tasks]
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const perTask = process.argv.includes("--tasks");
const rows = dirs.flatMap((d) => {
	const f = join(d, "results.json");
	return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as any[]) : [];
});
// --rescore own|popular: grade the saved answers again with the current checks and truth.
const rescore = process.argv.find((a) => a.startsWith("--rescore="))?.split("=")[1];
if (rescore) {
	const { TASKS } = await import(rescore === "use" ? "./tasks-use.ts" : rescore === "popular" ? "./tasks-popular.ts" : "./tasks.ts");
	const truth = JSON.parse(readFileSync(`/tmp/pb-eval/${rescore === "use" ? "truth-use.json" : rescore === "popular" ? "truth-popular.json" : "truth.json"}`, "utf8"));
	for (const r of rows) {
		const task = TASKS.find((t: any) => t.id === r.task);
		try {
			if (task) r.ok = task.check(r.answer, truth[r.task]);
		} catch {
			r.ok = false;
		}
	}
}
const valid = rows.filter((r) => r.inputTokens > 0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? (s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2 : 0;
};

function group(keyOf: (r: any) => string) {
	const groups = new Map<string, any[]>();
	for (const r of valid) groups.set(keyOf(r), [...(groups.get(keyOf(r)) ?? []), r]);
	return [...groups].map(([key, rs]) => {
		const byTool: Record<string, number> = {};
		// A server's own tools (connected directly) count together, as "mcp".
		for (const r of rs) for (const c of r.calls) {
			const tool = c.tool.startsWith("mcp__") ? "mcp" : c.tool;
			byTool[tool] = (byTool[tool] ?? 0) + c.resultTokens / rs.length;
		}
		return {
			key,
			n: rs.length,
			pass: `${Math.round((100 * rs.filter((r) => r.ok).length) / rs.length)}%`,
			turns: +mean(rs.map((r) => r.turns)).toFixed(1),
			"in (mean)": Math.round(mean(rs.map((r) => r.inputTokens))),
			"in (median)": Math.round(median(rs.map((r) => r.inputTokens))),
			out: Math.round(mean(rs.map((r) => r.outputTokens))),
			"$/run": +mean(rs.map((r) => r.costUsd)).toFixed(4),
			calls: +mean(rs.map((r) => r.calls.length)).toFixed(1),
			"result tok by tool": Object.entries(byTool).map(([t, v]) => `${t}:${Math.round(v)}`).join(" "),
			errors: +mean(rs.map((r) => r.calls.filter((c: any) => c.error).length)).toFixed(2),
		};
	});
}
console.table(group((r) => `${r.harness}/${r.variant}`));
if (perTask) console.table(group((r) => `${r.harness}/${r.variant}/${r.task}`).map(({ "result tok by tool": _, ...rest }) => rest));
console.log(`${rows.length - valid.length} runs had provider errors and are left out.`);
