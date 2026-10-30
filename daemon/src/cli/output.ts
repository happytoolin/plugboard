import type { Context } from "./context.ts";
import { c, padEnd, padStart, terminalWidth, truncate, width } from "./style.ts";

/** Print for humans, or the JSON value with `--json` (for agents and scripts). */
export function emit(ctx: Context, human: string | (() => string), json: unknown): void {
	if (ctx.json) console.log(JSON.stringify(json, null, 2));
	else console.log(typeof human === "function" ? human() : human);
}

export interface TableOptions {
	/** Right-align these column indexes (numbers, durations). */
	right?: number[];
	/** Indent every line. */
	indent?: string;
}

/**
 * Aligned columns (by visible width, so colored cells line up), dim headers, and on a terminal the
 * last column is cut to fit the window. The last column is never padded.
 */
export function table(rows: string[][], header?: string[], options: TableOptions = {}): string {
	const all = header ? [header.map((h) => c.dim(h)), ...rows] : rows;
	const widths: number[] = [];
	for (const row of all) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, width(cell))));
	const right = new Set(options.right ?? []);
	const indent = options.indent ?? "";
	const columns = terminalWidth();
	return all
		.map((row) => {
			const line = row
				.map((cell, i) => {
					if (i === row.length - 1 && !right.has(i)) return cell;
					return right.has(i) ? padStart(cell, widths[i] ?? 0) : padEnd(cell, widths[i] ?? 0);
				})
				.join("  ")
				.trimEnd();
			return indent + (columns ? truncate(line, columns - indent.length) : line);
		})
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
