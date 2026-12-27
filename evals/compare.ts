// Compares variants with the base, per model: the change in each measure, paired by task, with a 95% interval
// (bootstrap over tasks and reps). An interval that spans 0 is noise, whatever the mean says.
//
//   bun evals/compare.ts RESULTS_DIR [--base base] [--tasks]     (RESULTS_DIR/<model>/results.json)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./run.ts";
import { TASKS as OPS_TASKS } from "./tasks-ops.ts";
import { TASKS as SLOW_TASKS } from "./tasks-slow.ts";
import { TASKS as SQL_TASKS } from "./tasks-sql.ts";

const TASKS = [...OPS_TASKS, ...SLOW_TASKS, ...SQL_TASKS];

const argv = process.argv.slice(2);
const root = argv[0] as string;
const baseName = argv.includes("--base") ? (argv[argv.indexOf("--base") + 1] as string) : "base";
const perTask = argv.includes("--tasks");
const DRAWS = 4_000;

const failedScripts = (r: RunResult) => r.calls.filter((c) => c.problem).length;
const MEASURES: [string, (r: RunResult) => number][] = [
	["turns", (r) => r.turns],
	["input", (r) => r.inputTokens],
	["output", (r) => r.outputTokens],
	["wall s", (r) => r.wallMs / 1000],
];
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const draw = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)] as T;

/** The ratio of means over tasks both variants ran, and its interval. */
function change(base: Map<string, RunResult[]>, other: Map<string, RunResult[]>, of: (r: RunResult) => number): string {
	const tasks = [...base.keys()].filter((task) => other.has(task));
	const ratio = (pick: (runs: RunResult[]) => number, chosen: string[]) => mean(chosen.map((t) => pick(other.get(t) as RunResult[]))) / mean(chosen.map((t) => pick(base.get(t) as RunResult[]))) - 1;
	const point = ratio((runs) => mean(runs.map(of)), tasks);
	const draws = Array.from({ length: DRAWS }, () => ratio((runs) => mean(runs.map(() => of(draw(runs)))), tasks.map(() => draw(tasks)))).sort((a, b) => a - b);
	const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(100 * x)}`;
	const [low, high] = [draws[Math.floor(DRAWS * 0.025)] as number, draws[Math.floor(DRAWS * 0.975)] as number];
	return `${pct(point)}% [${pct(low)}, ${pct(high)}]${low > 0 || high < 0 ? " *" : ""}`;
}

const byTask = (runs: RunResult[]) => {
	const groups = new Map<string, RunResult[]>();
	for (const r of runs) groups.set(r.task, [...(groups.get(r.task) ?? []), r]);
	return groups;
};

for (const model of readdirSync(root).sort()) {
	const file = join(root, model, "results.json");
	if (!existsSync(file)) continue;
	const all = JSON.parse(readFileSync(file, "utf8")) as RunResult[];
	const runs = all.filter((r) => r.inputTokens > 0);
	// Graded again with the current checks, so a fixed check applies to saved answers; what changed is shown.
	for (const r of runs) {
		const task = TASKS.find((t) => t.id === r.task);
		const ok = task ? task.check(r.answer, undefined) : r.ok;
		if (ok !== r.ok) console.log(`regraded ${model} ${r.variant} ${r.task} #${r.rep}: ${r.ok ? "pass → fail" : "fail → pass"}`);
		r.ok = ok;
	}
	const variants = [...new Set(runs.map((r) => r.variant))];
	const base = byTask(runs.filter((r) => r.variant === baseName));
	console.log(`\n${model}: ${runs.length} runs${all.length > runs.length ? ` (${all.length - runs.length} provider errors left out)` : ""}`);
	console.table(
		variants.map((variant) => {
			const mine = runs.filter((r) => r.variant === variant);
			return {
				variant,
				pass: `${mine.filter((r) => r.ok).length}/${mine.length}`,
				"failed calls/run": +mean(mine.map(failedScripts)).toFixed(2),
				...Object.fromEntries(MEASURES.map(([name, of]) => [name, variant === baseName ? String(+mean(mine.map(of)).toFixed(1)) : change(base, byTask(mine), of)])),
			};
		}),
	);
	if (perTask) {
		console.table([...base.keys()].map((task) => ({ task, ...Object.fromEntries(variants.map((v) => [v, (byTask(runs.filter((r) => r.variant === v)).get(task) ?? []).map((r) => `${r.ok ? "" : "FAIL "}${r.turns}t`).join(" ")])) })));
	}
}
console.log("\nChanges are against the base, as ratios of means; [95% interval]; * leaves 0 out.");
