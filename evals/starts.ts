// How often the slow work was started, next to how often it should have been (tasks-slow.ts): an agent that loses
// track of a job starts it twice. Read from each eval Plugboard's own run log.
//
//   bun evals/starts.ts RESULTS_DIR/<model>/results.json STATE_DIR     (STATE_DIR/<variant>/home/state.db)
//
// Only runs that began before the results were written count: a later batch may use the same state.
import { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./run.ts";
import { TASKS } from "./tasks-slow.ts";

const [results, state] = process.argv.slice(2) as [string, string];
const runs = JSON.parse(readFileSync(results, "utf8")) as RunResult[];
const until = Math.round(statSync(results).mtimeMs);
for (const variant of new Set(runs.map((r) => r.variant))) {
	const db = new Database(join(state, variant, "home", "state.db"), { readonly: true });
	const calls = (tool: string) =>
		(db.query("select count(*) n from executions e, json_each(e.calls) c where e.client <> 'cli' and e.started_at < ? and json_extract(c.value, '$.id') = ?").get(until, `ops_prod__${tool}`) as { n: number }).n;
	const line = [...new Set(TASKS.map((t) => t.slow))].map((tool) => {
		const expected = runs.filter((r) => r.variant === variant).reduce((n, r) => n + (TASKS.find((t) => t.id === r.task && t.slow === tool)?.starts ?? 0), 0);
		return `${tool} ${calls(tool)} (should be ${expected})`;
	});
	const stopped = (db.query("select count(*) n from executions where client <> 'cli' and started_at < ? and error in ('cancelled', 'timeout')").get(until) as { n: number }).n;
	console.log(`${variant}: ${line.join(", ")}${stopped ? `, ${stopped} scripts cut off` : ""}`);
	db.close();
}
