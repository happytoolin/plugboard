import { inferShape } from "./shape.ts";

/**
 * What an agent sees instead of a result too large for its context: the shape, the size of each
 * list, a small sample, and the result_ref to read the rest with a script. The agent then asks for
 * exactly the fields it needs, instead of reading 80,000 tokens to find them.
 */

export const CHARS_PER_TOKEN = 4;

/**
 * JSON for the model: lists one item per line and objects one key per line, two levels deep, and
 * compact below that. Indenting every level (JSON.stringify's `2`) costs a quarter to a third more
 * tokens on real results; this keeps nearly all of the saving and stays easy to scan.
 */
export function modelJson(value: unknown, depth = 0): string {
	if (depth >= 2 || value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
	const pad = " ".repeat(depth);
	if (Array.isArray(value)) return value.length ? `[\n${value.map((item) => `${pad} ${modelJson(item, depth + 1)}`).join(",\n")}\n${pad}]` : "[]";
	// toJSON (dates) and dropped values (undefined, functions) as JSON.stringify has them.
	if (typeof (value as { toJSON?: unknown }).toJSON === "function") return JSON.stringify(value);
	const entries = Object.entries(value).filter(([, item]) => item !== undefined && typeof item !== "function" && typeof item !== "symbol");
	return entries.length ? `{\n${entries.map(([key, item]) => `${pad} ${JSON.stringify(key)}: ${modelJson(item, depth + 1)}`).join(",\n")}\n${pad}}` : "{}";
}

/** Lists in the value and how long they are: "issues: 250 items". Lists inside lists are left out. */
export function arraySizes(value: unknown, path = "", depth = 0, out: string[] = []): string[] {
	if (out.length >= 8 || depth > 3) return out;
	if (Array.isArray(value)) {
		out.push(`${path || "(the result)"}: ${value.length} item${value.length === 1 ? "" : "s"}`);
		return out;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) arraySizes(item, path ? `${path}.${key}` : key, depth + 1, out);
	}
	return out;
}

/** A smaller copy: lists cut to `items`, strings to `chars`, nesting to `depth`. Marks every cut. */
export function sample(value: unknown, items: number, chars: number, depth: number): unknown {
	if (typeof value === "string") return value.length > chars ? `${value.slice(0, chars)}… (+${value.length - chars} chars)` : value;
	if (Array.isArray(value)) {
		if (depth <= 0) return `[${value.length} items]`;
		const head = value.slice(0, items).map((item) => sample(item, items, chars, depth - 1));
		if (value.length > items) head.push(`… ${value.length - items} more`);
		return head;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (depth <= 0) return `{${entries.length} keys}`;
		const kept = entries.slice(0, 40).map(([key, item]) => [key, sample(item, items, chars, depth - 1)]);
		if (entries.length > 40) kept.push(["…", `${entries.length - 40} more keys`]);
		return Object.fromEntries(kept);
	}
	return value;
}

/** The first list in the value, and a few of its items' keys: material for the example script. */
function firstList(value: unknown, path: string[] = [], depth = 0): { path: string[]; keys: string[] } | undefined {
	if (depth > 3) return undefined;
	if (Array.isArray(value)) {
		const item = value.find((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) as Record<string, unknown> | undefined;
		return { path, keys: item ? Object.keys(item).slice(0, 2) : [] };
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const found = firstList(item, [...path, key], depth + 1);
			if (found) return found;
		}
	}
	return undefined;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const access = (base: string, key: string) => (IDENTIFIER.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`);

/** A one-line script that reads part of the value, using its real field names. */
export function exampleScript(value: unknown): string {
	const list = firstList(value);
	if (!list) return "return Object.keys(input)";
	const target = list.path.reduce(access, "input");
	const fields = list.keys.length ? `({ ${list.keys.map((key) => (IDENTIFIER.test(key) ? `${key}: x.${key}` : `${JSON.stringify(key)}: x[${JSON.stringify(key)}]`)).join(", ")} })` : "x";
	return `return ${target}.slice(0, 20).map((x) => ${fields})`;
}

/** How to read the whole value: in a new script, or from any script. */
function howToRead(ref: string, example: string): string {
	return `Read the parts you need with execute: pass input_ref "${ref}" and the script gets the full value as \`input\` (any script can also call \`await loadRef("${ref}")\`). For example:\nexecute({ input_ref: "${ref}", code: ${JSON.stringify(example)} })`;
}

/**
 * The overview of an oversized JSON value, within `maxChars`: shape, list sizes, a sample cut down
 * until it fits, and how to read the rest.
 */
export function jsonOverview(value: unknown, fullChars: number, ref: string, maxChars: number): string {
	const head = `The result is too large to show in full (about ${Math.round(fullChars / CHARS_PER_TOKEN).toLocaleString("en-US")} tokens). It is kept for 30 minutes as ${ref}; here is an overview.`;
	const shape = `Shape: ${inferShape(value)}`;
	const sizes = arraySizes(value);
	const lists = sizes.length ? `Lists: ${sizes.join(", ")}` : "";
	const read = howToRead(ref, exampleScript(value));
	const fixed = [head, shape, lists, read].join("\n\n").length + 20;
	let preview = "";
	// Smaller and smaller samples until one fits next to the rest.
	for (const [items, chars, depth] of [
		[3, 200, 6],
		[2, 120, 5],
		[1, 80, 4],
		[1, 40, 3],
		[1, 20, 2],
	] as const) {
		const text = JSON.stringify(sample(value, items, chars, depth), null, 1);
		if (fixed + text.length <= maxChars) {
			preview = text;
			break;
		}
	}
	return [head, shape, lists, preview ? `Sample (lists cut to a few items, long strings shortened):\n${preview}` : "", read].filter(Boolean).join("\n\n");
}

/** The overview of oversized text: its start and end, the line count, and how to search the rest. */
export function textOverview(text: string, ref: string, maxChars: number, what = "output"): string {
	const lines = text.split("\n").length;
	const example = what === "return value" ? "return typeof input === \"string\" ? input.slice(0, 2000) : Object.keys(input)" : 'return input.split("\\n").filter((line) => /error|warn/i.test(line)).slice(0, 50)';
	const read = `The full ${what} is kept for 30 minutes as ${ref}. ${howToRead(ref, example)}`;
	const room = Math.max(400, maxChars - read.length - 200);
	const head = Math.floor(room * 0.65);
	const tail = Math.floor(room * 0.3);
	const dropped = Math.round((text.length - head - tail) / CHARS_PER_TOKEN);
	return `${text.slice(0, head)}\n\n… ${dropped.toLocaleString("en-US")} tokens truncated (${lines.toLocaleString("en-US")} lines in all) …\n\n${text.slice(-tail)}\n\n${read}`;
}
