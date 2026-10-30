/**
 * Terminal styling for human output. Colors only when stdout is a terminal, never with --json, and
 * never when NO_COLOR is set (FORCE_COLOR turns them on for pipes). The 16 standard colors follow the
 * user's terminal theme. Every color is paired with a symbol or a word, so nothing depends on color.
 */

let enabled = detect();

function detect(): boolean {
	if (process.env.NO_COLOR) return false;
	if (process.env.FORCE_COLOR !== undefined) return process.env.FORCE_COLOR !== "0";
	return Boolean(process.stdout.isTTY) && process.env.TERM !== "dumb";
}

export function setColor(on: boolean): void {
	enabled = on;
}

export function colorOn(): boolean {
	return enabled;
}

const style = (open: number, close: number) => (text: string | number) => {
	const value = String(text);
	return enabled && value ? `\x1b[${open}m${value}\x1b[${close}m` : value;
};

export const c = {
	bold: style(1, 22),
	dim: style(2, 22),
	italic: style(3, 23),
	underline: style(4, 24),
	red: style(31, 39),
	green: style(32, 39),
	yellow: style(33, 39),
	blue: style(34, 39),
	magenta: style(35, 39),
	cyan: style(36, 39),
	gray: style(90, 39),
	brightBlue: style(94, 39),
	brightMagenta: style(95, 39),
	brightCyan: style(96, 39),
	brightYellow: style(93, 39),
};

export const sym = {
	ok: () => c.green("✓"),
	fail: () => c.red("✗"),
	warn: () => c.yellow("!"),
	info: () => c.blue("i"),
	dot: "●",
	ring: "○",
	arrow: "→",
	back: "←",
	bullet: "•",
};

/** One stable color per name (a server, a trace id, a process), so interleaved lines group by eye. */
const PALETTE = [c.cyan, c.magenta, c.blue, c.yellow, c.brightCyan, c.brightMagenta, c.brightBlue, c.brightYellow];
export function hashColor(key: string): (text: string | number) => string {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
	return PALETTE[(hash >>> 0) % PALETTE.length] as (text: string | number) => string;
}

/** A short id (trace, span, execution) in its own color. */
export function shortId(id: string, length = 8): string {
	return hashColor(id)(id.slice(0, length));
}

const ANSI = /\x1b\[[0-9;]*m/g;

export function strip(text: string): string {
	return text.replace(ANSI, "");
}

/** Visible width: ignores color codes, counts wide characters as two. */
export function width(text: string): number {
	return Bun.stringWidth(text);
}

export function padEnd(text: string, size: number): string {
	return text + " ".repeat(Math.max(0, size - width(text)));
}

export function padStart(text: string, size: number): string {
	return " ".repeat(Math.max(0, size - width(text))) + text;
}

/** Cut to `max` visible columns with an ellipsis, keeping color codes intact. */
export function truncate(text: string, max: number): string {
	if (max <= 0) return "";
	if (width(text) <= max) return text;
	let out = "";
	let used = 0;
	let i = 0;
	const sticky = /\x1b\[[0-9;]*m/y;
	while (i < text.length) {
		sticky.lastIndex = i;
		const code = sticky.exec(text);
		if (code) {
			out += code[0];
			i += code[0].length;
			continue;
		}
		const char = String.fromCodePoint(text.codePointAt(i) as number);
		const w = Bun.stringWidth(char);
		if (used + w > max - 1) break;
		out += char;
		used += w;
		i += char.length;
	}
	return `${out}…${enabled ? "\x1b[0m" : ""}`;
}

/** Columns of the terminal, or undefined when output goes to a pipe or file (no truncation). */
export function terminalWidth(): number | undefined {
	if (!process.stdout.isTTY) return process.env.COLUMNS ? Number(process.env.COLUMNS) : undefined;
	return process.stdout.columns || 100;
}

/** 840µs, 12ms, 1.24s, 2m03s, from microseconds. */
export function fmtUs(us: number): string {
	if (!Number.isFinite(us) || us < 0) return "?";
	if (us < 1000) return `${Math.round(us)}µs`;
	if (us < 1_000_000) return `${Math.round(us / 1000)}ms`;
	if (us < 60_000_000) return `${(us / 1_000_000).toFixed(2)}s`;
	const seconds = Math.round(us / 1_000_000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/** A duration colored by how slow it is: dim when quick, yellow from 1 s, red from 10 s. */
export function duration(us: number, open = false): string {
	const text = `${fmtUs(us)}${open ? "+" : ""}`;
	if (open) return c.cyan(text);
	if (us >= 10_000_000) return c.red(text);
	if (us >= 1_000_000) return c.yellow(text);
	if (us < 100_000) return c.dim(text);
	return text;
}

export function plural(count: number, word: string, many = `${word}s`): string {
	return `${count} ${count === 1 ? word : many}`;
}

/** A section title: bold, with an optional dim note. */
export function heading(title: string, note?: string): string {
	return `${c.bold(title)}${note ? `  ${c.dim(note)}` : ""}`;
}

/** `key value` lines with the keys dimmed and aligned. */
export function fields(entries: [string, string | undefined][], indent = ""): string {
	const shown = entries.filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "");
	const size = Math.max(0, ...shown.map(([key]) => width(key)));
	return shown.map(([key, value]) => `${indent}${c.dim(padEnd(key, size))}  ${value}`).join("\n");
}

/** A hint line for what to run next. */
export function hint(text: string): string {
	return c.dim(`${sym.arrow} ${text}`);
}

/** The tool id with its server prefix dimmed: linear__list_issues. */
export function toolId(id: string): string {
	const at = id.indexOf("__");
	return at < 0 ? c.bold(id) : `${c.dim(id.slice(0, at + 2))}${c.bold(id.slice(at + 2))}`;
}

/** Server health as a colored dot and a word. */
export function health(state: string | undefined): string {
	switch (state) {
		case "ok":
			return `${c.green(sym.dot)} ${c.green("connected")}`;
		case "sleeping":
			return `${c.dim(sym.dot)} ${c.dim("idle")}`;
		case "connecting":
			return `${c.cyan(sym.dot)} ${c.cyan("connecting")}`;
		case "needs-auth":
			return `${c.yellow(sym.dot)} ${c.yellow("needs sign-in")}`;
		case "error":
			return `${c.red(sym.dot)} ${c.red("error")}`;
		case "disabled":
			return `${c.dim(sym.ring)} ${c.dim("off")}`;
		default:
			return `${c.dim(sym.ring)} ${c.dim("not checked")}`;
	}
}

/**
 * Help and usage text: headings bold, commands cyan, notes in parentheses dim. Lines indented past
 * the command column continue the description above them.
 */
export function formatHelp(text: string): string {
	if (!enabled) return text;
	const notes = (line: string) => line.replace(/\([^)]*\)/g, (match) => c.dim(match));
	return text
		.split("\n")
		.map((line) => {
			if (!line.trim()) return line;
			if (/^\S/.test(line)) return c.bold(line);
			const entry = /^(\s+)(\S.*?)(\s{2,})(\S.*)$/.exec(line);
			const indent = /^\s*/.exec(line)?.[0].length ?? 0;
			if (indent > 12) return notes(line);
			if (entry) return `${entry[1]}${c.cyan(entry[2] as string)}${entry[3]}${notes(entry[4] as string)}`;
			return line.replace(/^(\s+)(.*)$/, (_, space: string, rest: string) => `${space}${c.cyan(rest)}`);
		})
		.join("\n");
}

/** Animated "working" line on a terminal; a no-op elsewhere. Returns a function that clears it. */
export function spinner(text: string): () => void {
	if (!process.stderr.isTTY || !enabled) return () => undefined;
	const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	let frame = 0;
	const draw = () => process.stderr.write(`\r\x1b[K${c.cyan(frames[frame++ % frames.length] as string)} ${c.dim(text)}`);
	draw();
	const timer = setInterval(draw, 80);
	timer.unref?.();
	return () => {
		clearInterval(timer);
		process.stderr.write("\r\x1b[K");
	};
}
