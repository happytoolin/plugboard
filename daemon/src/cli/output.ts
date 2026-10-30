import type { Context } from "./context.ts";

/** Print for humans, or the JSON value with `--json` (for agents and scripts). */
export function emit(ctx: Context, human: string | (() => string), json: unknown): void {
	if (ctx.json) console.log(JSON.stringify(json, null, 2));
	else console.log(typeof human === "function" ? human() : human);
}

/** Left-aligned columns; the last column is not padded. */
export function table(rows: string[][], header?: string[]): string {
	const all = header ? [header, ...rows] : rows;
	const widths: number[] = [];
	for (const row of all) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
	return all
		.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  ").trimEnd())
		.join("\n");
}

export function ago(epochMs: number | undefined): string {
	if (!epochMs) return "never";
	const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
	return `${Math.round(seconds / 86_400)}d ago`;
}

export function firstLine(text: string | undefined, max = 90): string {
	const line = (text ?? "").trim().split("\n")[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
