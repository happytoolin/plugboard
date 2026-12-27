// What wrong names cost in the SQL tasks (tasks-sql.ts), from the runs' transcripts: how many runs hit one, how
// many calls it took until the next query that worked, and how often the agent looked the schema up.
//
//   bun evals/sql-errors.ts RESULTS_DIR     (RESULTS_DIR/<model>/results.json and the transcripts next to it)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./run.ts";

const root = process.argv[2] as string;
const WRONG = /42703|42P01|There is no (?:column|table) /;
const LOOKUP = /information_schema|pg_catalog|pg_attribute|pg_class|pg_tables/i;

interface Step {
	code: string;
	result: string;
}

/** execute and call steps of a transcript, in order, whichever agent wrote it. */
function steps(file: string): Step[] {
	const out: Step[] = [];
	const open = new Map<string, Step>();
	const textOf = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c?.text ?? "").join("\n") : "");
	for (const line of readFileSync(file, "utf8").split("\n")) {
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		const add = (id: string, name: string, input: any) => {
			if (!/(?:^|__)(?:execute|call)$/.test(name)) return;
			const step = { code: String(input?.code ?? JSON.stringify(input?.args ?? {})), result: "" };
			open.set(id, step);
			out.push(step);
		};
		if (e.type === "item.completed" && e.item?.type === "mcp_tool_call") {
			add(e.item.id, e.item.tool, e.item.arguments);
			const step = open.get(e.item.id);
			if (step) step.result = textOf(e.item.result?.content) || String(e.item.error?.message ?? "");
			continue;
		}
		const m = e.message;
		if (!m || !Array.isArray(m.content) || (e.type !== "assistant" && e.type !== "user" && e.type !== "message_end")) continue;
		if (m.role === "toolResult") {
			const step = open.get(m.toolCallId);
			if (step) step.result = textOf(m.content);
		}
		for (const c of m.content) {
			if (c.type === "tool_use" || c.type === "toolCall") add(c.id, c.name, c.input ?? c.arguments);
			if (c.type === "tool_result") {
				const step = open.get(c.tool_use_id);
				if (step) step.result = textOf(c.content);
			}
		}
	}
	return out;
}

const table: Record<string, unknown>[] = [];
for (const model of readdirSync(root).sort()) {
	if (!existsSync(join(root, model, "results.json"))) continue;
	const runs = JSON.parse(readFileSync(join(root, model, "results.json"), "utf8")) as RunResult[];
	for (const variant of new Set(runs.map((r) => r.variant))) {
		let hit = 0, wrong = 0, again = 0, lookedUp = 0, lookedAfter = 0, first = 0;
		const recover: number[] = [];
		const mine = runs.filter((r) => r.variant === variant);
		for (const r of mine) {
			const all = steps(join(root, model, `${model === "glm" || model === "deepseek" ? "pi-direct" : r.harness}-${variant}-${r.task}-${r.rep}.jsonl`));
			const bad = all.map((s) => WRONG.test(s.result));
			if (all.some((s) => LOOKUP.test(s.code))) lookedUp++;
			if (all[0] && LOOKUP.test(all[0].code)) first++;
			const at = bad.indexOf(true);
			if (at < 0) continue;
			hit++;
			wrong += bad.filter(Boolean).length;
			if (bad[at + 1]) again++;
			if (all[at + 1] && LOOKUP.test((all[at + 1] as Step).code)) lookedAfter++;
			const ok = all.findIndex((s, i) => i > at && !bad[i] && !LOOKUP.test(s.code));
			if (ok > 0) recover.push(ok - at);
		}
		table.push({ model, variant, runs: mine.length, "schema looked up first": first, "looked up at all": lookedUp, "runs with a wrong name": hit, "wrong queries": wrong, "then wrong again": again, "then looked up": lookedAfter, "steps to recover": recover.length ? +(recover.reduce((a, b) => a + b, 0) / recover.length).toFixed(2) : "" });
	}
}
console.table(table);
